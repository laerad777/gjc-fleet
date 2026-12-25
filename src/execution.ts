import type {
	Json,
	NodeConfig,
	ReceiptlessSettlement,
	SessionAuthority,
} from "./contracts";
import { canonicalJson, demand, digest, FleetError } from "./core";
import { TransportError } from "./rpc";
import { endWindowsTree, hintSshPrompt, isSshTransportCommand, signalProcessGroup, spawnTrusted } from "./spawn";

/**
 * Tokens that may appear in public-SDK argv. Over `ssh`, OpenSSH joins remote
 * argv with spaces into a shell command, so whitespace and shell metacharacters
 * would be interpreted on the node. Same charset as dashboard `gjcBatch`.
 * Covers progress UUID session ids (`[0-9a-f-]{36}`); `@+,~` are not accepted
 * because a joined remote word would still be shell-expanded (`~`) or left
 * ambiguous relative to coordinator identity — refuse rather than guess.
 */
export const SAFE_SDK_ARGV_TOKEN = /^[\w.:/=-]+$/;

/** True when `value` is safe to place in public-SDK argv (including over ssh). */
export function isSafeSdkArgvToken(value: unknown): value is string {
	return typeof value === "string" && SAFE_SDK_ARGV_TOKEN.test(value);
}

/** POSIX single-quote so a compound remote (`cd x && gjc`) stays one `sh -c` word. */
export function posixShellSingleQuote(value: string): string {
	return `'${value.replace(/'/g, `'\"'\"'`)}'`;
}

/**
 * A win32 ssh remote with broker autostart disabled for what `command` makes of its program, in
 * either default shell of the node. Only `cmd /c ...` and a bare program path can be guarded that
 * way; undefined for anything else.
 */
export function win32SshCommand(remote: string, command: (program: string) => string): string | undefined {
	const cmd = /^cmd(?:\.exe)?( \/d)? \/c /i.exec(remote);
	const bare =
		/^[\p{L}\p{N}_][\p{L}\p{M}\p{N}_.:\\/-]*$/u.test(remote) && !/(?:^|[\\/])(?:cmd|powershell|pwsh|wsl)(?:\.exe)?$/i.test(remote);
	if (!cmd && !bare) return undefined;
	const program = remote.slice(cmd?.[0].length ?? 0);
	return `cmd.exe${cmd?.[1] ?? ""} /c "set GJC_SDK_BROKER_AUTOSTART=0&& ${command(program)}"`;
}

const printedRefusals = new Set<string>();
/** Refuses a win32 ssh remote that cannot be guarded, naming once the line to change and how. */
export function demandGuarded(
	guarded: string | undefined,
	code: "SDK_TRANSPORT_UNGUARDED" | "ARCHIVE_TRANSPORT",
	nodeId: string,
	remote: string,
): asserts guarded is string {
	if (guarded !== undefined) return;
	// cmd runs a program path with spaces only in quotes. A path followed by arguments stays as it is:
	// an argument starts at a flag, a `/` or a drive letter. A lone `-` is part of a folder name.
	const spacedPath = /^[a-z]:[\\/][^"&|<>^]* [^"&|<>^]*\.(?:exe|cmd|bat)$/i.test(remote) && !/\.(?:exe|cmd|bat) | (?:-[^ ]|\/|[a-z]:)/i.test(remote);
	const program = spacedPath ? `"${remote}"` : remote;
	const message = `Cannot disable remote broker autostart. In the node file of ${nodeId}, change the last sdkTransport.args entry from ${JSON.stringify(remote)} to ${JSON.stringify(`cmd.exe /c ${program}`)}, then run: node add NODE_FILE`;
	// Only the code crosses the CLI boundary, and a poll keeps the error to itself: print the line here.
	if (!printedRefusals.has(`${code} ${message}`)) {
		printedRefusals.add(`${code} ${message}`);
		console.error(`fleet: ${code}: ${boundedText(message)}`);
	}
	throw new FleetError(code, message);
}

/**
 * `to` is the corrected registration of `from`: both win32 over the same ssh call up to the remote
 * command, which only `to` can guard.
 */
export function correctsSdkTransport(from: NodeConfig, to: NodeConfig): boolean {
	const old = from.sdkTransport;
	const next = to.sdkTransport;
	if (from.os !== "win32" || to.os !== "win32" || !old || !next || !isSshTransportCommand(old.command)) return false;
	const guardable = (args: string[]) => win32SshCommand(args.at(-1) ?? "", (program) => program) !== undefined;
	return (
		old.command === next.command &&
		canonicalJson(old.args.slice(0, -1)) === canonicalJson(next.args.slice(0, -1)) &&
		!guardable(old.args) &&
		guardable(next.args)
	);
}

/**
 * Last ssh argv element: the remote command OpenSSH hands to the node shell.
 * Disables broker autostart for the whole remote (including `cd … && gjc`).
 * A win32 remote that cannot be guarded is refused (`demandGuarded`).
 */
export function buildSshPublicSdkRemote(
	node: Pick<NodeConfig, "id" | "os">,
	remote: string,
	args: string[],
): string {
	const suffix = args.length ? ` ${args.join(" ")}` : "";
	if (node.os === "win32") {
		const guarded = win32SshCommand(remote, (program) => program + suffix);
		demandGuarded(guarded, "SDK_TRANSPORT_UNGUARDED", node.id, remote);
		return guarded;
	}
	return `env GJC_SDK_BROKER_AUTOSTART=0 sh -c ${posixShellSingleQuote(remote + suffix)}`;
}

/** Fresh, exact, unpaginated public session.list for one session id; read-only, attach-only. */
export async function listSession(
	node: NodeConfig,
	sessionId: string,
): Promise<unknown> {
	return publicSdk(
		node,
		[
			"sdk",
			"session",
			"raw",
			"global",
			"--op",
			"session.list",
			"--json-input-stdin",
			"--attach-only",
			"--page",
			"--limit",
			"2",
			"--json",
		],
		{ resolveSessionId: sessionId },
	);
}

/** Capture public authority for persistence before any retirement effect. */
export async function readSessionAuthority(
	node: NodeConfig,
	sessionId: string,
	cwd: string,
): Promise<SessionAuthority> {
	const response: any = await listSession(node, sessionId);
	const result = response?.result;
	demand(
		response?.type === "broker_response" &&
			response.ok === true &&
			Number.isSafeInteger(result?.indexSeq) &&
			result.indexSeq >= 0 &&
			Array.isArray(result.sessions) &&
			result.sessions.length === 1 &&
			response.continuationCursor === undefined &&
			result.continuationCursor === undefined,
		"SESSION_AUTHORITY_REQUIRED",
		"Exact unpaginated public session authority required",
	);
	const row = result.sessions[0];
	demand(
		row?.sessionId === sessionId &&
			row.locator?.cwd === cwd &&
			Number.isSafeInteger(row.endpointGeneration) &&
			row.endpointGeneration > 0 &&
			typeof row.endpointIncarnation === "string" &&
			/^[a-f0-9]{64}$/.test(row.endpointIncarnation) &&
			row.live === true &&
			row.ambiguous === false &&
			row.terminalUncertain === false &&
			row.terminal === false,
		"SESSION_AUTHORITY_REQUIRED",
		"Exact live public session authority required",
	);
	return {
		sessionId: row.sessionId,
		cwd: row.locator.cwd,
		endpointGeneration: row.endpointGeneration,
		endpointIncarnation: row.endpointIncarnation,
	};
}

/** Normal lifecycle close consumes only the previously persisted exact authority.
 * The broker rejects a generation/incarnation mismatch with endpoint_stale before any
 * effect. ifIdle additionally asks the host to refuse with busy unless it can atomically
 * fence an idle host (used for settled-session resource return). */
export async function closeOwnedSession(
	node: NodeConfig,
	authority: SessionAuthority,
	key: string,
	options: { ifIdle?: boolean } = {},
): Promise<unknown> {
	demand(
		typeof authority?.sessionId === "string" &&
			authority.sessionId.length > 0 &&
			typeof authority.cwd === "string" &&
			authority.cwd.length > 0 &&
			Number.isSafeInteger(authority.endpointGeneration) &&
			authority.endpointGeneration > 0 &&
			typeof authority.endpointIncarnation === "string" &&
			/^[a-f0-9]{64}$/.test(authority.endpointIncarnation) &&
			typeof key === "string" &&
			key.length > 0,
		"SESSION_AUTHORITY_REQUIRED",
		"Complete retained session authority and durable close key required",
	);
	return publicSdk(
		node,
		[
			"sdk",
			"session",
			"raw",
			"global",
			"--op",
			"session.close",
			"--idempotency-key",
			key,
			"--json-input-stdin",
			"--attach-only",
			"--json",
		],
		{
			sessionId: authority.sessionId,
			endpointGeneration: authority.endpointGeneration,
			endpointIncarnation: authority.endpointIncarnation,
			...(options.ifIdle === true ? { ifIdle: true } : {}),
		},
		30000,
	);
}

/** Read-only, exact original-command lookup through the configured public SDK CLI. */
export async function readExecution(
	node: NodeConfig,
	sessionId: string,
	commandId: string,
	turnId: string,
): Promise<unknown> {
	const response: any = await publicSdk(
		node,
		[
			"sdk",
			"session",
			"raw",
			"query",
			sessionId,
			"--query",
			"turn.result",
			"--json-input-stdin",
			"--attach-only",
			"--json",
		],
		{ kind: "prompt", commandId, turnId },
	);
	demand(
		response.type === "query_response" &&
			response.ok === true &&
			response.result?.kind === "prompt" &&
			response.result.commandId === commandId &&
			response.result.turnId === turnId,
		"EXECUTION_BINDING",
		"Exact original runtime result required",
	);
	return response.result;
}

/** Public Broker operator route returns {ok,result}, not a filesystem one-shot envelope. */
export async function abortOwnedSession(
	node: NodeConfig,
	sessionId: string,
	key: string,
): Promise<unknown> {
	return publicSdk(
		node,
		[
			"sdk",
			"session",
			"raw",
			"control",
			sessionId,
			"--op",
			"turn.abort",
			"--json-input-stdin",
			"--idempotency-key",
			key,
			"--confirm",
			"--attach-only",
			"--json",
		],
		{ mode: "terminal", scope: "owned", operator: true },
	);
}

async function publicSdk(
	node: NodeConfig,
	args: string[],
	input: unknown,
	timeoutMs = 10000,
): Promise<unknown> {
	const transport = node.sdkTransport;
	demand(
		transport,
		"SDK_TRANSPORT_REQUIRED",
		"Exact execution lookup requires explicit public SDK transport",
	);
	const env = { ...process.env, GJC_SDK_BROKER_AUTOSTART: "0" };
	let argv: string[];
	if (isSshTransportCommand(transport.command)) {
		// OpenSSH joins the remote argv into one shell command; refuse anything that
		// would be reinterpreted, and disable broker autostart on the remote side.
		demand(
			args.every(isSafeSdkArgvToken),
			"UNSAFE_SDK_ARGV",
			"Public SDK argv must be shell-safe over ssh",
		);
		const head = transport.args.slice(0, -1);
		const remote = transport.args.at(-1) ?? "";
		argv = [
			transport.command,
			...head,
			buildSshPublicSdkRemote(node, remote, args),
		];
	} else {
		argv = [transport.command, ...transport.args, ...args];
	}
	using child = (() => {
		try {
			return spawnTrusted(argv, {
				stdin: "pipe",
				stdout: "pipe",
				stderr: "pipe",
				env,
			});
		} catch {
			// A missing or non-executable transport command: nothing was sent.
			throw new TransportError("execution_spawn_failed", "before_send");
		}
	})();
	// Own the transport only. Its exit does not prove a remote turn was aborted.
	let settled = false;
	const readers = new Set<{
		cancel(reason?: unknown): Promise<void>;
		releaseLock(): void;
	}>();
	async function waitForExit(ms: number): Promise<boolean> {
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			return await Promise.race([
				child.exited.then(() => true, () => false),
				new Promise<false>((resolve) => {
					timer = setTimeout(() => resolve(false), ms);
				}),
			]);
		} finally {
			clearTimeout(timer);
		}
	}
	let timer: ReturnType<typeof setTimeout>;
	const deadline = new Promise<never>((_, reject) => {
		timer = setTimeout(() => {
			reject(new TransportError("execution_query_timeout", "unknown"));
		}, timeoutMs);
	});
	async function bounded(stream: ReadableStream<Uint8Array>) {
		const reader = stream.getReader();
		readers.add(reader as { cancel(reason?: unknown): Promise<void>; releaseLock(): void });
		try {
			let size = 0;
			const chunks: Uint8Array[] = [];
			for (;;) {
				const { done, value } = await reader.read();
				if (done) break;
				size += value.length;
				if (size > 1024 * 1024) {
					try { void reader.cancel().catch(() => {}); } catch {}
					throw new TransportError("execution_query_output_limit", "unknown");
				}
				chunks.push(value);
			}
			return new TextDecoder("utf-8", { fatal: true }).decode(
				Buffer.concat(chunks),
			);
		} finally {
			readers.delete(reader);
			reader.releaseLock();
		}
	}
	try {
		const request = JSON.stringify(input);
		try {
			child.stdin.write(request);
			child.stdin.end();
		} catch (error) {
			// Only stdin EPIPE is non-authoritative; stdout and exit still decide.
			if (
				!(error instanceof Error) ||
				(error as { code?: unknown }).code !== "EPIPE"
			) {
				throw error;
			}
		}
		const [stdout, stderr, exit] = await Promise.race([
			Promise.all([bounded(child.stdout), bounded(child.stderr), child.exited]),
			deadline,
		]);
		settled = true;
		if (exit !== 0) hintSshPrompt(argv[0]!, stderr);
		const response: unknown = JSON.parse(stdout);
		if (exit !== 0)
			throw new TransportError(
				"EXECUTION_QUERY_FAILED",
				"unknown",
				"Public SDK execution lookup refused",
				response,
			);
		return response;
	} catch (error) {
		if (error instanceof TransportError) throw error;
		throw new TransportError("invalid_public_sdk_response", "unknown");
	} finally {
		clearTimeout(timer!);
		// cancel() settles pending reads even if the source's cancel hook hangs.
		// Do not await that hook: cleanup itself must stay bounded.
		for (const reader of readers) {
			try { void reader.cancel().catch(() => {}); } catch {}
		}
		// A settled reply means both pipes closed and the root exited: nothing is left to end.
		if (!settled) {
			// Windows: a launcher root killed alone leaves its real program running, so
			// the tree is ended first (the root with it; SIGTERM is then a no-op).
			const tree = endWindowsTree(child);
			if (tree) await tree;
			signalProcessGroup(child, "SIGTERM");
			try { child.kill("SIGTERM"); } catch {}
			const exited = await waitForExit(250);
			// Descendants are force-ended even when the root obeyed SIGTERM or was already gone.
			signalProcessGroup(child, "SIGKILL");
			if (!exited) {
				try { child.kill("SIGKILL"); } catch {}
				if (!(await waitForExit(750)))
					throw new TransportError("execution_query_cleanup_timeout", "unknown");
			}
		}
	}
}

/**
 * Minimum Fleet-clock separation between the two identical observations that
 * prove a receipt-less turn is over. A single read is never sufficient.
 */
export const RECEIPTLESS_CONFIRM_INTERVAL_MS = 60_000;
/**
 * After a receipt-less settlement, `inspect` keeps a read-only check of the exact
 * original command's runtime record for this long (Fleet clock, measured from the
 * confirming poll). The check stops earlier once a late receipt is recorded or the
 * task is archived. Outside the window nothing is read; finality never changes.
 */
export const LATE_RECEIPT_WINDOW_MS = 24 * 60 * 60_000;
/** Upper bound of node-supplied cause text retained by Fleet. */
export const CAUSE_TEXT_LIMIT = 1024;

/** One observation's conclusion that a turn without a receipt is over. */
export interface ReceiptlessEnd {
	kind: ReceiptlessSettlement["kind"];
	receiptState: string;
	/** Digest of every fact the conclusion rests on; both observations must match. */
	fingerprint: string;
	cause: { [key: string]: Json };
	causeText: string;
}

/** Durable per-poll record retained as `evidence.receiptless`. */
export interface ReceiptlessCandidate {
	kind: ReceiptlessSettlement["kind"];
	receiptState: string;
	fingerprint: string;
	firstObservedAt: number;
	firstPoll: number;
	observedAt: number;
	poll: number;
	minIntervalMs: number;
	confirmed: boolean;
	cause: { [key: string]: Json };
	causeText: string;
}

const instant = (value: unknown): value is string =>
	typeof value === "string" &&
	value.trim().length > 0 &&
	Number.isFinite(Date.parse(value));
const label = (value: unknown): value is string =>
	typeof value === "string" && value.trim().length > 0;
// The last four take the rest of the word and a dotted tail: ending at their usual length they could
// cut into a token that an earlier shape masks whole.
const SECRET =
	/(gh[pousr]_[A-Za-z0-9_]{6,}|github_pat_[A-Za-z0-9_]{6,}|sk-[A-Za-z0-9_-]{6,}|(?<![\w-])(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{6,}|(?<![\w-])whsec_[A-Za-z0-9]{6,}|(?<![\w-])SG\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}|(?<![\w-])xox[abprsce]-[A-Za-z0-9-]{6,}|(?<![\w-])xapp-[A-Za-z0-9-]{6,}|AKIA[0-9A-Z]{12,}|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_.-]{8,}|(?:glpat-[\w-]{20}|npm_[A-Za-z0-9]{36}|AIza[\w-]{35}|ASIA[0-9A-Z]{16})[\w-]*(?:\.[\w.-]{8,})?|(?<![\w-])do[po]_v1_[A-Za-z0-9_-]{6,}|(?<![\w-])hvs\.[A-Za-z0-9_-]{6,}|(?<![\w-])ya29\.[A-Za-z0-9_-]{6,}|(?<![\w-])pypi-[A-Za-z0-9_-]{30,}|(?<![\w-])key-[A-Za-z0-9]{32,}(?![A-Za-z0-9])|(?<![\w-])SK[0-9a-fA-F]{32,}(?![0-9a-fA-F])|\b\d{6,12}:[A-Za-z0-9_-]{16,}\b)/g;
/**
 * The inside of a private key block. The BEGIN and END lines stay, so every other rule finds its keys
 * and words around the block where they were. A block that is cut off, or holds a quote or bracket and
 * so is no bare key, is masked to the end of the text.
 */
const PRIVATE_KEY = /(-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----)(?:[^"'[\]{}]*?(?=-----END [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----)|[\s\S]*)/g;
/** A secret word, alone or ending a header or environment name (`x-api-key`, `DB_PASSWORD`). */
const SECRET_KEY = "(?:[A-Za-z0-9]{1,32}[_-]){0,4}(?:token|access[_-]?token|(?:id|refresh|session)[_-]?token|_?auth[_-]?token|api[_-]?key|apikey|secret|secret[_-]?key|client[_-]?secret|(?:secret[_-]?)?access[_-]?key|password|passwd|pass[_-]?phrase|pgpassword|authorization|cookies?|session[_-]?key|x-auth)";
/**
 * Korean key words our texts use as labels (`비밀번호=`, `토큰:`); only a following `=`/`:` makes one a key.
 * `비밀번호` also occurs with bracket or bold marks (`비밀번호(임시):`, `**비밀번호**:`, `[비밀번호]:`).
 */
const KOREAN_PASSWORD_LABEL = `(?:[*_]{1,3}|[\\[(])?비밀 ?번호(?:(?:[*_]{1,3}|[\\])]|\\([^()\\r\\n]{1,32}\\)|\\[[^\\[\\]\\r\\n]{1,32}\\])(?:[*_]{1,3})?)?`;
const KOREAN_WORDS = `(?:${KOREAN_PASSWORD_LABEL}|암호화 ?키|암호 ?키|비밀 ?키|액세스 ?키|API ?키|PIN ?번호|인증 ?번호|인증 ?키|접속 ?키|암호|패스워드|토큰|비번|시크릿)`;
/** Composed, and decomposed (NFD) as some macOS sources write it. */
const KOREAN_SECRET_KEY = `${KOREAN_WORDS}|${KOREAN_WORDS.normalize("NFD")}`;
/** A Korean label whose separator ends a line: marked so assignment redaction does not take the next line. */
const KOREAN_LINE_END = new RegExp(`((?:${KOREAN_SECRET_KEY})["']?[ \\t]*[=:：＝][ \\t]*)\\n`, "gi");
/** Marker cannot occur in input; restored to a newline before assignment redaction and to a space afterward. */
const LINE_END_MARKER = "\u0001";
/** A bare log level on the next line is not the value of a line-ending key. */
const BARE_LOG_LEVEL = /^(?:trace|debug|info|notice|warn|warning|error|err|fatal|critical|crit|alert|emerg|emergency|verbose)$/i;
/**
 * Mark a Korean key whose separator ends its line so assignment redaction does not take the
 * next line, and mask the next line when it holds exactly one word (a value). This follows
 * xmlWrappedValueEnd's one-word rule and stop words, except bare log levels, and leaves a
 * line with several words (`ERROR exit=2`) or a quoted next line for the later rules.
 */
function redactKoreanLineEnds(text: string): string {
	let out = "";
	let last = 0;
	KOREAN_LINE_END.lastIndex = 0;
	for (let match = KOREAN_LINE_END.exec(text); match; match = KOREAN_LINE_END.exec(text)) {
		const afterLine = match.index + match[0].length;
		out += text.slice(last, match.index) + match[1]! + LINE_END_MARKER;
		last = afterLine;
		const quote = match.index > 0 && (text[match.index - 1] === '"' || text[match.index - 1] === "'") ? text[match.index - 1] : "";
		let i = afterLine;
		while (i < text.length && xmlWhitespace(text[i])) i++;
		const wordStart = i;
		if (wordStart >= text.length || text[wordStart] === '"' || text[wordStart] === "'") continue;
		while (i < text.length && !xmlWhitespace(text[i]) && !(quote && (text[i] === "," || text[i] === "}" || text[i] === "]"))) i++;
		const wordEnd = i;
		if (wordEnd === wordStart) continue;
		let j = wordEnd;
		while (text[j] === " " || text[j] === "\t") j++;
		const lineEnd = j >= text.length || text[j] === "\n" || text[j] === "\r" ||
			(quote && (text[j] === "," || text[j] === "}" || text[j] === "]"));
		if (!lineEnd) continue;
		const word = text.slice(wordStart, wordEnd);
		if (XML_WRAP_STOP.test(word) || BARE_LOG_LEVEL.test(word)) continue;
		out += text.slice(afterLine, wordStart) + (quote === '"' ? '"[redacted]"' : "[redacted]");
		last = wordEnd;
		KOREAN_LINE_END.lastIndex = wordEnd;
	}
	return out + text.slice(last);
}
/** Start of a quoted value on the line after a line-ending key; a quoted next-line label (`"비밀번호":`) is not one. */
function nextLineQuotedValue(text: string, lineEnd: number): number {
	let i = lineEnd + 1;
	while (text[i] === " " || text[i] === "\t") i++;
	if (text[i] !== '"' && text[i] !== "'") return -1;
	const end = scanQuotedJson(text, i);
	let j = end;
	while (text[j] === " " || text[j] === "\t") j++;
	if (text[j] === ":" || text[j] === "=" || text[j] === "：" || text[j] === "＝") return -1;
	return i;
}
/**
 * `key=`, `key:` or a quote-wrapped key. The `loose` forms (`'key':`, or two different quote
 * characters) also occur in prose: "failed to parse 'token': token = x". `"key":` is left
 * out: redactJsonSecrets has already masked it.
 */
const SECRET_ASSIGNMENT = new RegExp(`(?:\\b${SECRET_KEY}[ \\t]*[=:]|(?:${KOREAN_SECRET_KEY})[ \\t]*[=:：＝]|(?:["'])(?:${KOREAN_SECRET_KEY})(?:["'])[ \\t]*=|'(?:${KOREAN_SECRET_KEY})'[ \\t]*:|(["'])${SECRET_KEY}\\1[ \\t]*=|(?<loose>'${SECRET_KEY}'[ \\t]*:|(?:'${SECRET_KEY}"|"${SECRET_KEY}')[ \\t]*[=:]))[ \\t]*`, "gi");
/** A comma that begins another assignment with a value ends an unquoted value. */
const ASSIGNMENT_AFTER_COMMA = new RegExp(`,[ \\t]*(?:${SECRET_KEY}[ \\t]*[=:]|(?:${KOREAN_SECRET_KEY})[ \\t]*[=:：＝]|["'](?:${SECRET_KEY}|${KOREAN_SECRET_KEY})["'][ \\t]*=)[ \\t]*(?=[^\\s,;&])`, "iy");
/**
 * End index of a `key=` value at `start`. Quoted values are escape-aware. An unquoted
 * value runs to whitespace, `;` or `&` - commas stay inside the value, so
 * `password=a,b` cannot leave `,b` behind. A token that opens a nested `name="..."`
 * or `name:"..."` quote (pwd=password="first hunter2-secret") extends through the
 * matching close and keeps scanning the same token, so fragments after the close
 * quote (foo="bar"baz) stay covered; stopping early would redact only the prefix
 * and expose the rest. When a quoted value closes and a non-delimiter follows
 * (password="abc"def), the scan continues through the suffix so the tail stays
 * inside the redaction span. Only a comma that starts another assignment with a value
 * (password=a, token = b) ends the value early. Unterminated quotes fail closed to EOS,
 * like the JSON paths, so a redacted key never leaves value bytes behind.
 *
 * `seen` holds, per unquoted position, the number of the scan of this text that went through
 * it (0: none) and `ends` the end each scan found. From the same position every scan finds
 * the same end, so all scans together stay linear even when every value holds more keys.
 */
function scanAssignmentValueEnd(text: string, start: number, seen: Uint32Array, ends: number[]): number {
	let i = start;
	if (text[i] === '"' || text[i] === "'") i = scanQuotedJson(text, i);
	while (i < text.length) {
		if (seen[i]) {
			i = ends[seen[i]!]!;
			break;
		}
		seen[i] = ends.length;
		const c = text[i]!;
		if (/[\s;&]/.test(c)) break;
		if (c === ",") {
			ASSIGNMENT_AFTER_COMMA.lastIndex = i;
			if (ASSIGNMENT_AFTER_COMMA.test(text)) break;
		}
		i++;
		if ((c === "=" || c === ":") && (text[i] === '"' || text[i] === "'")) i = scanQuotedJson(text, i);
	}
	ends.push(i);
	return i;
}
/**
 * Redact every `secret-key=value` span; keys with no value are left untouched. A key inside
 * another key's value is part of that value and is not printed. Its own value is masked too
 * when it begins after the outer value ("token: token = x"), and always when the outer key is
 * `loose`: such a key may be prose, so it never decides that a later key can be skipped.
 */
function redactSecretAssignments(text: string): string {
	let out = "";
	let end = 0;
	/** End of the last value whose inner keys can be skipped. */
	let certain = 0;
	const seen = new Uint32Array(text.length);
	const ends = [0];
	SECRET_ASSIGNMENT.lastIndex = 0;
	for (let match = SECRET_ASSIGNMENT.exec(text); match; match = SECRET_ASSIGNMENT.exec(text)) {
		SECRET_ASSIGNMENT.lastIndex = match.index + 1;
		const rawValueAt = match.index + match[0].length;
		const nested = match.index < certain;
		if (nested && rawValueAt <= certain) continue;
		// A Korean key at the end of a line has no value on that line; only a quoted value on the
		// next line is still taken. Otherwise the next line's word or label belongs to its own rule.
		let valueAt = rawValueAt;
		if (text[valueAt] === "\n") {
			const quotedAt = nextLineQuotedValue(text, valueAt);
			if (quotedAt < 0) continue;
			valueAt = quotedAt;
		}
		// Header objects list values in an array or object, which the value scan would cut at its first space.
		const structured = (text[valueAt] === "[" || text[valueAt] === "{") && (/cookie/i.test(match[0]) || /^.[ \t]{0,8}["']/.test(text.slice(valueAt, valueAt + 10)));
		const valueEnd = structured ? scanJsonContainer(text, valueAt) : scanAssignmentValueEnd(text, valueAt, seen, ends);
		if (valueEnd === valueAt) continue;
		if (match.index >= end) out += text.slice(end, valueAt) + "[redacted]";
		end = Math.max(end, valueEnd);
		if (!nested && match.groups!.loose === undefined) certain = valueEnd;
	}
	return out + text.slice(end);
}
/** Decoded JSON object keys that redact their following value (case-insensitive). */
const SECRET_JSON_KEY_NAME = new RegExp(`^(?:${SECRET_KEY}|${KOREAN_SECRET_KEY})$`, "i");
/** A longer Korean label (`임시비밀번호`) also occurs in quoted prose: only a quoted value shows it is a key. */
const KOREAN_SECRET_KEY_END = new RegExp(`(?:${KOREAN_SECRET_KEY})$`, "i");
const PROSE_WORD = /[^\s,}\]]*/y;
/** Max chars inside a JSON []/{} value (excluding the opening bracket). Overflow fail-closes. */
const JSON_CONTAINER_CHARS = 256;
/** Max JSON strings holding escaped JSON decoded under a JSON key. Overflow stops recursion. */
const JSON_STRING_DEPTH = 8;
/** Max nesting depth for JSON []/{} under a secret key. Overflow fail-closes. */
const JSON_CONTAINER_DEPTH = 32;
/**
 * Local `"key":` spans only (≤256 content chars). Independent matches — no global quote state,
 * so a stray earlier `"` cannot swallow a later secret key.
 */
const SECRET_JSON_KEY_SPAN = /"((?:\\.|[^"\\]){1,256})"([ \t]*:[ \t]*)/g;
const SECRET_LONG_FLAG = "--(?:[a-z0-9]{1,16}[-_]){0,3}(?:password|passwd|token|(?:access|auth|id|refresh|session)[-_]?token|api[-_]?key|apikey|pass[-_]?phrase|secret|secret[-_]?key|client[-_]?secret|(?:secret[-_]?)?access[-_]?key|pgpassword|x-auth)";
const SECRET_FLAG = new RegExp(
	String.raw`(${SECRET_LONG_FLAG}|-(?:p|t))([ \t]{0,64}=[ \t]{0,64}|[ \t]{1,64})(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s]+)`,
	"gi",
);
/** `"name", "value"` in an argument or raw header array. */
const pairOf = (name: string) => new RegExp(String.raw`(["'])(${name})\1([ \t\r\n]{0,64},[ \t\r\n]{0,64})(["'])(?:\\.|(?!\4)[^\\])*(?:\4|$)`, "gi");
const SECRET_PAIR = pairOf(`${SECRET_LONG_FLAG}|-p|(?:proxy-)?authorization|(?:set-)?cookie|x-api-key`);
/** Only beside curl: elsewhere these name no secret (`git push -u`). */
const CURL_PAIR = pairOf("-u|-b|--user|--cookie|--proxy-user|--oauth2-bearer");
const CURL_COMMAND = /\bcurl(?:\.exe)?\b[^\r\n]*/g;
const CURL_SECRET = /(?<=\s)(-[ubU]|--(?:user|cookie|proxy-user|oauth2-bearer)(?![\w-]))([ \t]*=?[ \t]*)(?:"(?:\\.|[^"\\])*(?:"|$)|'[^']*(?:'|$)|[^\s"']+)/g;
const MYSQL_COMMAND = /\b(?:mysql|mariadb)[\w-]*[ \t][^\r\n]*/g;
const MYSQL_PASSWORD = /(?<=\s-p)(?:"[^"]*"|'[^']*'|[^\s"']+)/g;
/** `setx NAME value` and `aws [global options] configure set name value` put the secret after a space. */
const SPACED_SECRET_COMMAND = /\b(?:setx(?:\.exe)?|aws(?:\.exe)?(?:[ \t]+--?[a-z0-9-]+(?:=[^\s]+|[ \t]+[^\s-][^\s]*)?){0,16}[ \t]+configure[ \t]+set)\b[^\r\n]*/gi;
const SPACED_SECRET_ASSIGNMENT = new RegExp(String.raw`(\b${SECRET_KEY}[ \t]{1,16})(?:"(?:\\.|[^"\\])*"|'[^']*'|[^\s]+)`, "gi");
/** OpenSSL `-passin pass:...` / `-passout pass:...`. */
const OPENSSL_PASS = /(\s-pass(?:in|out)[ \t]+)(?:"(?:\\.|[^"\\])*"|'[^']*'|[^\s]+)/gi;
/** `sshpass -p...` names a password flag, not an ssh port. */
const SSHPASS_COMMAND = /\bsshpass(?:\.exe)?\b[^\r\n]*/gi;
const SSHPASS_PASSWORD = /(\s-p[ \t]*)(?:"(?:\\.|[^"\\])*"|'[^']*'|[^\s]+)/g;
/** `SSHPASS=...` is sshpass's own password variable; the command form above only covers `-p`. */
const SSHPASS_ENV = /(\bSSHPASS[ \t]*=[ \t]*)(?:"(?:\\.|[^"\\])*"|'[^']*'|[^\s;&]+)/gi;
/** Digest and AWS4 spread the secret over parameters: the rest of the line goes. */
const AUTH_PARAMETERS = /\b(authorization[ \t]{0,8}[:=][ \t]{0,8}["']?(?:digest|aws4-hmac-sha256)|digest(?=[ \t]+username=))[ \t]+[^\r\n]*/gi;
const AUTH_SCHEME = /\b(authorization[ \t]{0,8}[:=][ \t]{0,8})(?:token|api-?key|oauth|sso-key|key|negotiate)[ \t]+[^\s,;"']+/gi;
/** An Authorization header whose scheme is not handled above: the whole value is a credential. */
const AUTH_HEADER_OTHER_SCHEME = String.raw`(?!["'[{]|(?:bearer|basic|digest|aws4-hmac-sha256|token|api[-_]?key|oauth|sso-key|key|negotiate)\b)[a-z0-9_-]{1,32}[ \t]{1,32}`;
/** A quoted inline header ends at its unescaped closing quote; keeping the quote and dropping the name leaves later fields and assignments alone. */
const AUTH_HEADER_OTHER_QUOTED = new RegExp(String.raw`(["'])\b(?:proxy-)?authorization[ \t]{0,8}:[ \t]{0,8}${AUTH_HEADER_OTHER_SCHEME}(?:[^"'\\\r\n]|\\.)*`, "gi");
const AUTH_HEADER_OTHER = new RegExp(String.raw`\b((?:proxy-)?authorization[ \t]{0,8}:[ \t]{0,8})${AUTH_HEADER_OTHER_SCHEME}[^\r\n]*`, "gi");
/** Secret-named XML elements: markup inside a value is skipped when looking for the matching close. */
const XML_SECRET_NAMES = "password|passwd|pass[-_]?phrase|token|access[-_]?token|(?:id|refresh|session)[-_]?token|api[-_]?key|apikey|secret|secret[-_]?key|client[-_]?secret|(?:secret[-_]?)?access[-_]?key|session[-_]?key|x-auth";
const XML_SECRET_OPEN = new RegExp(String.raw`<(${XML_SECRET_NAMES})(?=[\s>])[^>]{0,255}(?<!\/)>`, "gi");
const xmlWhitespace = (c: string | undefined): boolean => c === " " || c === "\t" || c === "\r" || c === "\n";
/** Case-insensitive comparison of `name` starting at `at` (ASCII case folding is enough for tag names). */
function xmlTagNameEquals(text: string, at: number, name: string): boolean {
	if (at + name.length > text.length) return false;
	for (let k = 0; k < name.length; k++) {
		let c = text.charCodeAt(at + k);
		if (c >= 65 && c <= 90) c += 32;
		let n = name.charCodeAt(k);
		if (n >= 65 && n <= 90) n += 32;
		if (c !== n) return false;
	}
	return true;
}
/** Start index of `</name[ \t\r\n]*>` at or after `from`, skipping CDATA and comments; -1 when absent. */
function findXmlClose(text: string, from: number, name: string): number {
	let i = from;
	const len = text.length;
	let commentCloseAbsent = false;
	let cdataCloseAbsent = false;
	while (i < len) {
		const lt = text.indexOf("<", i);
		if (lt < 0) return -1;
		if (text[lt + 1] === "!") {
			if (!commentCloseAbsent && text.startsWith("<!--", lt)) {
				const end = text.indexOf("-->", lt + 4);
				if (end >= 0) {
					i = end + 3;
					continue;
				}
				commentCloseAbsent = true;
			} else if (!cdataCloseAbsent && text.slice(lt, lt + 9).toUpperCase() === "<![CDATA[") {
				const end = text.indexOf("]]>", lt + 9);
				if (end >= 0) {
					i = end + 3;
					continue;
				}
				cdataCloseAbsent = true;
			}
		}
		if (text[lt + 1] === "/" && xmlTagNameEquals(text, lt + 2, name)) {
			let j = lt + 2 + name.length;
			while (j < len && xmlWhitespace(text[j])) j++;
			if (text[j] === ">") return lt;
		}
		i = lt + 1;
	}
	return -1;
}
function xmlCloseEnd(text: string, start: number, name: string): number {
	let i = start + 2 + name.length;
	while (xmlWhitespace(text[i])) i++;
	return i + 1;
}
/** Closed secret elements keep their close tag; the value between the tags becomes [redacted]. */
function redactXmlClosed(text: string): string {
	let out = "";
	let last = 0;
	const noClose = new Set<string>();
	XML_SECRET_OPEN.lastIndex = 0;
	for (let match = XML_SECRET_OPEN.exec(text); match; match = XML_SECRET_OPEN.exec(text)) {
		const name = match[1]!;
		const key = name.toLowerCase();
		if (noClose.has(key)) continue;
		const openEnd = match.index + match[0].length;
		const closeStart = findXmlClose(text, openEnd, name);
		if (closeStart < 0) {
			noClose.add(key);
			continue;
		}
		if (closeStart === openEnd) continue;
		out += text.slice(last, openEnd) + "[redacted]";
		last = closeStart;
		XML_SECRET_OPEN.lastIndex = xmlCloseEnd(text, closeStart, name);
	}
	return out + text.slice(last);
}
/** A line a later rule reads with the line after it: a secret tag, or a label such as `Cookie:` or `password=`. */
const XML_WRAP_STOP = new RegExp(String.raw`<(?:${XML_SECRET_NAMES})(?![\w-])|:$|^--?[a-z][\w-]*$|(?:${SECRET_KEY}|${KOREAN_SECRET_KEY})["']?=$`, "i");
/** Lines of one word after `end` continue a cut-off value: wrapped base64, a key body, child markup. */
function xmlWrappedValueEnd(text: string, end: number): number {
	while (text[end] === "\n") {
		let i = end + 1;
		while (text[i] === " " || text[i] === "\t") i++;
		const word = i;
		while (i < text.length && !xmlWhitespace(text[i])) i++;
		if (i === word || XML_WRAP_STOP.test(text.slice(word, i))) break;
		while (text[i] === " " || text[i] === "\t") i++;
		if (i < text.length && text[i] !== "\n") break;
		end = i;
	}
	return end;
}
/** Anything that prints as nothing: a line of these holds no value, so the value is further down. */
const XML_BLANK = /[\s\u200b\u2060]/;
/** End of the line an unclosed opening tag masks; with only blanks after the tag, the next non-empty line too. */
function xmlUnclosedMaskEnd(text: string, openEnd: number): number {
	const len = text.length;
	let lineEnd = openEnd;
	while (lineEnd < len && text[lineEnd] !== "\n" && text[lineEnd] !== "\r") lineEnd++;
	let k = openEnd;
	while (k < lineEnd && XML_BLANK.test(text[k]!)) k++;
	if (k < lineEnd) return lineEnd;
	let i = lineEnd;
	while (i < len) {
		while (i < len && (text[i] === "\n" || text[i] === "\r")) i++;
		let e = i;
		while (e < len && text[e] !== "\n" && text[e] !== "\r") e++;
		let s = i;
		while (s < e && XML_BLANK.test(text[s]!)) s++;
		if (s < e) return e;
		i = e;
	}
	return len;
}
/** An opening tag with no matching close later masks to the end of its line (or the next non-empty one). */
function redactXmlUnclosed(text: string): string {
	let out = "";
	let last = 0;
	const noClose = new Set<string>();
	XML_SECRET_OPEN.lastIndex = 0;
	for (let match = XML_SECRET_OPEN.exec(text); match; match = XML_SECRET_OPEN.exec(text)) {
		const name = match[1]!;
		const key = name.toLowerCase();
		const openEnd = match.index + match[0].length;
		if (!noClose.has(key)) {
			if (findXmlClose(text, openEnd, name) >= 0) continue;
			noClose.add(key);
		}
		const maskEnd = xmlWrappedValueEnd(text, xmlUnclosedMaskEnd(text, openEnd));
		if (maskEnd <= openEnd) continue;
		out += text.slice(last, openEnd) + "[redacted]";
		last = maskEnd;
		XML_SECRET_OPEN.lastIndex = maskEnd;
	}
	return out + text.slice(last);
}
/**
 * Known limits (left as is):
 * - D1 remainder: a cut-off element whose remaining value has spaces (child markup such as
 *   `<value type="a">S</value>`, a passphrase, a PuTTY key header) or begins after a blank line
 *   inside it still prints; xmlWrappedValueEnd only continues through contiguous one-word lines.
 * - D3: an unclosed secret tag followed by a comment or CDATA that itself holds a same-named
 *   closed element: noClose is cached per tag name, so the inner closed element is skipped and
 *   its value prints (a secret tag inside a comment).
 */
function redactXmlSecrets(text: string): string {
	return text.includes("<") ? redactXmlUnclosed(redactXmlClosed(text)) : text;
}
const SIGNATURE = /([?&][\w-]{0,32}(?:sig|signature|credential)=|\bSignature=(?=[0-9a-f]{32}))[^&\s"'<>]+/gi;
/** A secret key and its string value inside JSON that is itself a string: the quotes are escaped. */
const ENCODED_JSON_SECRET = new RegExp(String.raw`((\\{1,8}")(?:${SECRET_KEY}|[^"\\\r\n]{0,32}?(?:${KOREAN_SECRET_KEY}))\2[ \t]{0,8}:[ \t]{0,8}\2)[\s\S]*?(?=(?<!\\)\2|$)`, "gi");
// Userinfo is everything between :// and @, under any scheme (includes empty user `https://:pw@`). A
// password may hold `"`, `<` or `>`; without one those end the URL, so a later e-mail address is not
// read as its host.
const URL_USERINFO = /(:\/\/)(?:[^/\s:"<>]*:(?!\d+["<>])[^/\s]+|[^/\s"<>]+)@/g;
// A password written with `/` or a space; `host:port/` is not one.
const URL_PASSWORD_SPACED = /(:\/\/)[^/\s:"<>@[\]]{0,128}:(?!\d*(?:[/?#"<>]|[ \t]|$))[^@\r\n"<>]{1,256}@(?=[\w[])/g;
const BEARER = /\bbearer[ \t]+[A-Za-z0-9._~+/-]+=*/gi;
// Basic credentials are base64("user:password"); the decoded colon tells them from the word in prose.
const BASIC = /\bbasic[ \t]+([A-Za-z0-9+/_-]+={0,2})/gi;
/** Base64 credentials under `auth`/`authorization` (Docker config, raw header), told by the decoded colon. */
const AUTH_BASE64 = /((?:["']?(?:proxy-)?\bauth(?:orization)?["']?[ \t]{0,8}[:=][ \t]{0,8})["']?)([A-Za-z0-9+/_-]+={0,2})/gi;
/** Printable `user:password` after base64 decode; keeps arbitrary `"auth"` values from matching by chance. */
function isBase64Credential(value: string): boolean {
	const decoded = Buffer.from(value, "base64");
	return decoded.length > 0 && decoded.includes(0x3a) &&
		decoded.every((byte) => byte === 0x3a || (byte >= 0x20 && byte <= 0x7e));
}
/** A quoted cookie value; unterminated, it fails closed to the end of the text. */
const COOKIE_QUOTED = String.raw`(?:"(?:\\.|[^"\\]){0,4096}(?:"|$)|'(?:\\.|[^'\\]){0,4096}(?:'|$))`;
const COOKIE_NAME = String.raw`[^;,="'\s]{1,256}=`;
const COOKIE_VALUE = String.raw`${COOKIE_QUOTED}?[^;\s]*`;
/**
 * A secret key whose value is not attached to it (`token: x`, `"token": "x"`, `token = x`). Spelled
 * out in both cases: VALUELESS_COOKIE has no `i` flag.
 */
const DETACHED_SECRET = String.raw`[^;\s]{0,256}?${SECRET_KEY.replace(/\[[^\]]*\]|[a-z]/g, (part) => (part.length > 1 ? part : `[${part}${part.toUpperCase()}]`))}["']?(?:[ \t]*:|[ \t]+=|=[ \t])`;
/**
 * What follows a `;` in a list: an `Expires` date, which has spaces, or `name=value`, or a value. A
 * part holding such a key ends the list: taken as a cookie, the key would go and its value stay, and
 * the assignment scan could no longer find it.
 */
const COOKIE_PART = String.raw`(?:expires=[a-z]{3,9},[ \t][\w :+-]{0,40}GMT,?|(?!${DETACHED_SECRET})(?:${COOKIE_NAME})?${COOKIE_VALUE})`;
/**
 * A `Cookie:` / `Set-Cookie:` list, which the assignment scan would cut at the first separator: it
 * starts with `name=value` or a quoted value (so `cookie: EACCES; path=/x` is not one) and goes on
 * after `;`, or after the `, ` that joins two headers. The second group, the rest of the list, may be
 * empty so that a match never backtracks into its first value and repeated keys stay linear.
 */
const COOKIE_LIST = new RegExp(
	String.raw`\b(cookie[ \t]*[:=][ \t]*)(?:${COOKIE_NAME}${COOKIE_VALUE}|${COOKIE_QUOTED})` +
		String.raw`((?:(?:[ \t]*;[ \t]*|(?<=,)[ \t]+(?=${COOKIE_NAME}))${COOKIE_PART})*)`,
	"gi",
);
/**
 * A cookie list whose first part has no value: empty, a known flag, or anything after the header's
 * own capitalised name, so `cookie: EACCES; path=/x` stays a diagnostic.
 */
const VALUELESS_COOKIE = new RegExp(
	String.raw`((?:Set-)?Cookie:[ \t]{0,8}(?=[^;,="'\s\[]{0,256}[ \t]{0,8};[ \t]{0,8}${COOKIE_NAME})|[Cc]ookie:[ \t]{0,8}(?=(?:HttpOnly|Secure|Partitioned)?[ \t]{0,8};[ \t]{0,8}${COOKIE_NAME}))[^;,="'\s\[]{0,256}(?:[ \t]{0,8};[ \t]{0,8}${COOKIE_PART})+`,
	"g",
);
/** A name a cookie carries beside its own: after a word without a value it proves no list. */
const COOKIE_ATTRIBUTE = String.raw`(?:(?:path|domain|expires|max-age|samesite)=|(?:httponly|secure|partitioned)(?![\w-]))`;
/**
 * The same list in any letter case and also with `=`, when a later pair names a cookie, not only an
 * attribute, so `cookie: EACCES; path=/x` stays a diagnostic.
 */
const VALUELESS_COOKIE_PAIRS = new RegExp(
	String.raw`(cookie[ \t]{0,8}[:=][ \t]{0,8}(?=[^;,="'\s\[]{0,256}[ \t]{0,8};[ \t]{0,8}(?:${COOKIE_ATTRIBUTE}[^;]{0,256};[ \t]{0,8}){0,8}(?!${COOKIE_ATTRIBUTE})${COOKIE_NAME}))[^;,="'\s\[]{0,256}(?:[ \t]{0,8};[ \t]{0,8}${COOKIE_PART})+`,
	"gi",
);
const JSON_SCALAR = /^(true|false|null|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/;

/**
 * End index after a quote/escape-aware JSON string starting at `start` (on the opening quote).
 * If `budget` content chars are exceeded before a close, returns `text.length` (fail-closed).
 */
function scanQuotedJson(text: string, start: number, budget = Infinity): number {
	const quote = text[start]!;
	let i = start + 1;
	let escaped = false;
	let content = 0;
	while (i < text.length) {
		const ch = text[i]!;
		if (escaped) {
			escaped = false;
			i++;
			content++;
			if (content > budget) return text.length;
			continue;
		}
		if (ch === "\\") {
			escaped = true;
			i++;
			content++;
			if (content > budget) return text.length;
			continue;
		}
		if (ch === quote) return i + 1;
		i++;
		content++;
		if (content > budget) return text.length;
	}
	// Unclosed string: fail-closed — consume the remainder.
	return text.length;
}

/**
 * End index after a JSON []/{} value starting at `start`.
 * Quote/escape-aware; depth or length overflow fail-closes by consuming through end of text.
 */
function scanJsonContainer(text: string, start: number): number {
	const open = text[start]!;
	const close = open === "[" ? "]" : "}";
	const stack: string[] = [close];
	let i = start + 1;
	let content = 0;
	let inString: '"' | "'" | null = null;
	let escaped = false;
	while (i < text.length) {
		if (stack.length > JSON_CONTAINER_DEPTH) return text.length;
		const ch = text[i]!;
		if (inString) {
			if (escaped) {
				escaped = false;
				i++;
				content++;
				continue;
			}
			if (ch === "\\") {
				escaped = true;
				i++;
				content++;
				continue;
			}
			if (ch === inString) inString = null;
			i++;
			content++;
			if (content > JSON_CONTAINER_CHARS) return text.length;
			continue;
		}
		if (ch === '"' || ch === "'") {
			inString = ch;
			i++;
			content++;
			if (content > JSON_CONTAINER_CHARS) return text.length;
			continue;
		}
		if (ch === "[" || ch === "{") {
			stack.push(ch === "[" ? "]" : "}");
			i++;
			content++;
			if (content > JSON_CONTAINER_CHARS) return text.length;
			continue;
		}
		if (ch === "]" || ch === "}") {
			if (stack[stack.length - 1] !== ch) return text.length;
			stack.pop();
			i++;
			if (stack.length === 0) return i;
			content++;
			if (content > JSON_CONTAINER_CHARS) return text.length;
			continue;
		}
		i++;
		content++;
		if (content > JSON_CONTAINER_CHARS) return text.length;
	}
	return text.length;
}

/** End index of the JSON value at `start`, or `text.length` when fail-closed. */
function scanJsonValueEnd(text: string, start: number): number {
	if (start >= text.length) return start;
	const ch = text[start]!;
	if (ch === '"' || ch === "'") return scanQuotedJson(text, start);
	if (ch === "[" || ch === "{") return scanJsonContainer(text, start);
	const lit = JSON_SCALAR.exec(text.slice(start));
	if (lit) return start + lit[0].length;
	// Unrecognized value — fail-closed through the next structural delimiter or EOS
	// so `"password":hunter2` cannot leave the bare token after a redacted key.
	let i = start;
	while (i < text.length && text[i] !== "," && text[i] !== "}" && text[i] !== "]") i++;
	return i;
}
/** Decode a JSON string value; a cut-off or invalid outer string decodes its valid prefix so nested keys still mask. */
function decodeJsonStringLenient(raw: string): string | null {
	if (raw.length < 2 || raw[0] !== '"') return null;
	try {
		const parsed = JSON.parse(raw);
		return typeof parsed === "string" ? parsed : null;
	} catch {}
	let out = "";
	for (let i = 1; i < raw.length; i++) {
		const ch = raw[i]!;
		if (ch === '"') return out;
		if (ch !== "\\") {
			out += ch;
			continue;
		}
		const esc = raw[++i];
		if (esc === undefined) break;
		if (esc === '"' || esc === "\\" || esc === "/") out += esc;
		else if (esc === "b") out += "\b";
		else if (esc === "f") out += "\f";
		else if (esc === "n") out += "\n";
		else if (esc === "r") out += "\r";
		else if (esc === "t") out += "\t";
		else if (esc === "u") {
			const hex = raw.slice(i + 1, i + 5);
			if (hex.length < 4 || !/^[0-9a-fA-F]{4}$/.test(hex)) return out;
			out += String.fromCharCode(parseInt(hex, 16));
			i += 4;
		} else return out;
	}
	return out;
}
/**
 * Redact JSON secret keys without global quote pairing.
 * Find local `"…":` spans (short, ≤256), JSON.parse-decode the key (incl. `\uXXXX`),
 * and if it is a secret name, mask its value. Ambiguous/overflow values fail-closed to EOS.
 * A JSON string value that embeds escaped JSON recurses (bounded depth) through the same rules.
 * Stray quotes elsewhere cannot skip a later `"password":` span.
 */
function redactJsonSecrets(text: string, depth = 0): string {
	let out = "";
	let last = 0;
	SECRET_JSON_KEY_SPAN.lastIndex = 0;
	for (let match = SECRET_JSON_KEY_SPAN.exec(text); match; match = SECRET_JSON_KEY_SPAN.exec(text)) {
		let decoded: unknown;
		try {
			decoded = JSON.parse(`"${match[1]}"`);
		} catch {
			continue;
		}
		if (typeof decoded !== "string") continue;
		const keyAt = match.index;
		const sep = match[2]!;
		let valueAt = keyAt + match[0].length;
		if (text[valueAt] === LINE_END_MARKER) {
			const quotedAt = nextLineQuotedValue(text, valueAt);
			if (quotedAt < 0) continue;
			valueAt = quotedAt;
		}
		const quoted = text[valueAt] === '"' || text[valueAt] === "'";
		if (!SECRET_JSON_KEY_NAME.test(decoded) && !(quoted && KOREAN_SECRET_KEY_END.test(decoded))) {
			// Escaped JSON inside a JSON string value: decode, redact with the same rules, re-encode only if changed.
			if (text[valueAt] === '"' && depth < JSON_STRING_DEPTH) {
				const valueEnd = scanQuotedJson(text, valueAt);
				const raw = text.slice(valueAt, valueEnd);
				if (raw.includes('\\"')) {
					const parsed = decodeJsonStringLenient(raw);
					if (parsed !== null) {
						const resume = SECRET_JSON_KEY_SPAN.lastIndex;
						const nested = redactJsonSecrets(parsed, depth + 1);
						SECRET_JSON_KEY_SPAN.lastIndex = resume;
						if (nested !== parsed) {
							out += text.slice(last, valueAt) + JSON.stringify(nested);
							last = valueEnd;
							SECRET_JSON_KEY_SPAN.lastIndex = valueEnd;
							if (valueEnd >= text.length) break;
						}
					}
				}
			}
			continue;
		}
		// Quoted prose (`"암호": 누락`) has no JSON value after a Korean label: take one word, not the rest.
		let valueEnd: number;
		if (!quoted && text[valueAt] !== "[" && text[valueAt] !== "{" && KOREAN_SECRET_KEY_END.test(decoded)) {
			PROSE_WORD.lastIndex = valueAt;
			valueEnd = valueAt + PROSE_WORD.exec(text)![0].length;
		} else valueEnd = scanJsonValueEnd(text, valueAt);
		out += text.slice(last, keyAt) + JSON.stringify(decoded) + sep + '"[redacted]"';
		last = valueEnd;
		SECRET_JSON_KEY_SPAN.lastIndex = valueEnd;
		if (valueEnd >= text.length) break;
	}
	return out + text.slice(last);
}

/**
 * Node-supplied free text is untrusted: strip ANSI/control characters, redact
 * credential-shaped values and cap the length. Codes stay structured elsewhere.
 * Also covers URL userinfo, CLI secret flags, and JSON secret keys (review-found gap).
 */
/** Hangul syllables (and NFD jamo) written as `\uXXXX`, behind any number of backslashes (JSON inside JSON). */
// Starts only at the first backslash of a run: otherwise a long run without `u` costs quadratic time.
const ESCAPED_HANGUL = /(?<!\\)\\+u(a[c-f][0-9a-f]{2}|[bc][0-9a-f]{3}|d[0-6][0-9a-f]{2}|d7(?:[0-9][0-9a-f]|a[0-3])|11[0-9a-f]{2})/gi;

export function boundedText(value: unknown, limit = CAUSE_TEXT_LIMIT): string {
	let text = redactText(value);
	// `json.dumps` escapes Korean labels everywhere: array items, bare strings, prose. Look once more with
	// them readable, and keep that form only if it masks something; other text stays byte-identical.
	const readable = text.replace(ESCAPED_HANGUL, (_m, hex: string) => String.fromCharCode(parseInt(hex, 16)));
	if (readable !== text) {
		const masked = redactText(readable);
		// Not `[redacted]` counts: a later rule can absorb an earlier marker, e.g. a quoted Korean value
		// holding `ghp_…` (masked first) and a tail only the readable pass sees.
		if (masked !== readable) text = masked;
	}
	if (text.length > limit) {
		let cut = limit;
		// Do not split an astral character: drop a high surrogate whose low half is cut off.
		if (cut > 0 && /[\ud800-\udbff]/.test(text[cut - 1]!) && /[\udc00-\udfff]/.test(text[cut]!)) cut--;
		text = text.slice(0, cut) + "…[" + (text.length - cut) + " chars truncated]";
	}
	return text;
}
/** Every masking rule, without the length limit. */
function redactText(value: unknown): string {
	let text = redactXmlSecrets(
		String(value)
			.replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "")
			.replace(/\u001b\][^\u0007\u001b]*(\u0007|\u001b\\)?/g, "")
			.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "")
			// First: the assignment scan would take the BEGIN line's first word and leave the key.
			.replace(PRIVATE_KEY, "$1[redacted]"),
	)
		// Line-bound rules, while lines still end somewhere.
		.replace(AUTH_PARAMETERS, "$1 [redacted]")
		.replace(AUTH_HEADER_OTHER_QUOTED, "$1[redacted]")
		.replace(AUTH_HEADER_OTHER, "$1[redacted]")
		.replace(CURL_COMMAND, (command) => command.replace(CURL_SECRET, "$1$2[redacted]"))
		.replace(MYSQL_COMMAND, (command) => command.replace(MYSQL_PASSWORD, "[redacted]"))
		.replace(SPACED_SECRET_COMMAND, (command) => command.replace(SPACED_SECRET_ASSIGNMENT, "$1[redacted]"))
		.replace(OPENSSL_PASS, "$1[redacted]")
		.replace(SSHPASS_ENV, "$1[redacted]")
		.replace(SSHPASS_COMMAND, (command) => command.replace(SSHPASS_PASSWORD, "$1[redacted]"));

	text = redactKoreanLineEnds(text)
		.replace(/[\t\n]+/g, " ")
		// Collapse runs of spaces once (linear) so secret patterns never backtrack across them.
		.replace(/ {2,}/g, " ")
		.replace(URL_USERINFO, "$1[redacted]@")
		.replace(URL_PASSWORD_SPACED, "$1[redacted]@")
		.replace(ENCODED_JSON_SECRET, "$1[redacted]")
		.replace(SECRET_PAIR, "$1$2$1$3$4[redacted]$4")
		.replace(AUTH_SCHEME, "$1[redacted]")
		.replace(SIGNATURE, "$1[redacted]")
		// Capture flag + separator; emit a fixed redacted token (do not re-search the value).
		.replace(SECRET_FLAG, (_m, flag: string, sep: string) => flag + sep + "[redacted]")
		.replace(BEARER, "Bearer [redacted]")
		.replace(BASIC, (match, credentials: string) => (Buffer.from(credentials, "base64").includes(":") ? "Basic [redacted]" : match))
		.replace(AUTH_BASE64, (match, prefix: string, credentials: string) => (isBase64Credential(credentials) ? prefix + "[redacted]" : match))
		.replace(COOKIE_LIST, (match, key: string, rest: string) => (rest ? key + "[redacted]" : match))
		.replace(VALUELESS_COOKIE, "$1[redacted]")
		.replace(VALUELESS_COOKIE_PAIRS, "$1[redacted]");
	if (/\bcurl\b/.test(text)) text = text.replace(CURL_PAIR, "$1$2$1$3$4[redacted]$4");
	text = redactJsonSecrets(text);
	text = redactSecretAssignments(text.split(LINE_END_MARKER).join("\n")).replace(SECRET, "[redacted]");
	return text.replace(/\n/g, " ").replace(/ {2,}/g, " ");
}
function boundedError(value: unknown): Json {
	if (value === undefined || value === null) return null;
	if (typeof value !== "object")
		return boundedText(value);
	const error = value as Record<string, unknown>;
	const out: { [key: string]: Json } = {};
	for (const key of ["code", "provenance", "phase", "category", "kind", "reason"])
		if (label(error[key])) out[key] = boundedText(error[key], 128);
	if (label(error.message)) out.message = boundedText(error.message);
	return out;
}
const fact = (value: unknown): Json =>
	value === undefined
		? null
		: value === null || ["string", "number", "boolean"].includes(typeof value)
			? (value as Json)
			: digest(value);

/**
 * The single definition of "a turn WITHOUT a command receipt is provably over".
 * Inputs are only the task's exact public read_turn reply and the exact
 * original-command `turn.result` record (already bound by readExecution).
 * Returns null whenever anything is missing, ambiguous or still possibly running;
 * callers then keep today's held behaviour. A non-null result is ONE observation;
 * `confirmReceiptlessEnd` additionally requires a second identical one.
 */
export function receiptlessTurnEnd(
	binding: { sessionId: string; turnId: string },
	publicTurn: any,
	execution: any,
): ReceiptlessEnd | null {
	const turn = publicTurn?.turn;
	const state = publicTurn?.session_state;
	const advisory = publicTurn?.advisory_status;
	const delivery = turn?.delivery;
	if (
		!(
			publicTurn?.ok === true &&
			label(binding.sessionId) &&
			label(binding.turnId) &&
			// Exact task session and exact task turn, never a neighbour's.
			turn?.session_id === binding.sessionId &&
			turn.turn_id === binding.turnId &&
			state?.session_id === binding.sessionId &&
			// Terminal public turn with a completion instant.
			["completed", "failed"].includes(turn.status) &&
			instant(turn.completed_at) &&
			// The prompt was delivered to the runtime and is not waiting in a queue.
			delivery?.prompt_acknowledged === true &&
			delivery.queued === false &&
			label(delivery.runtime_command_id) &&
			label(delivery.runtime_turn_id) &&
			// SDK says nothing streams, no turn is current, the agent loop finished, no tools run.
			advisory?.authority === "sdk" &&
			advisory.is_streaming === false &&
			state.current_turn_id === null &&
			(state.last_turn_id === undefined ||
				state.last_turn_id === null ||
				state.last_turn_id === binding.turnId) &&
			state.activity?.phase === "finished"
		)
	)
		return null;
	const toolCounts = [state.active_tool_count, state.activity?.active_tool_count].filter(
		(count) => count !== undefined,
	);
	if (toolCounts.length === 0 || !toolCounts.every((count) => count === 0))
		return null;
	// The exact original command exists in the runtime but has no receipt. A present
	// receipt belongs to settledExecution; a pending one may still be written.
	if (
		!(
			execution?.kind === "prompt" &&
			execution.commandId === delivery.runtime_command_id &&
			execution.turnId === delivery.runtime_turn_id &&
			["missing", "absent"].includes(execution.receiptState) &&
			["failed", "in_flight"].includes(execution.status)
		)
	)
		return null;
	const failed = turn.status === "failed" || execution.status === "failed";
	if (execution.status === "failed" && execution.outcome?.kind !== "failed")
		return null;
	const ended = ["errored", "ended"].includes(state.state) && instant(state.ended_at);
	// A failed turn needs a session that has itself ended or errored. A completed turn
	// needs the same, or a LIVE SDK view of an idle completed session: a stale/cached
	// view (live false or missing) of a "completed" session never settles.
	if (failed ? !ended : !(ended || (state.state === "completed" && advisory.live === true)))
		return null;
	const kind: ReceiptlessSettlement["kind"] = failed
		? "failed_without_receipt"
		: "ended_without_receipt";
	const outcome = execution.outcome;
	const cause: { [key: string]: Json } = {
		turnStatus: turn.status,
		turnError: boundedError(turn.error),
		executionStatus: execution.status,
		receiptState: execution.receiptState,
		outcome: boundedError(outcome),
		sessionState: state.state,
		sessionError: boundedError(state.error),
	};
	const parts = [
		label(outcome?.message) ? outcome.message : undefined,
		label(outcome?.code)
			? [outcome.code, outcome.provenance, outcome.phase, outcome.category]
					.filter(label)
					.join("/")
			: undefined,
		label(state.error?.message) ? "session: " + state.error.message : undefined,
		label(turn.error?.code) || label(turn.error?.message)
			? "turn: " + [turn.error.code, turn.error.message].filter(label).join(": ")
			: undefined,
	].filter(label);
	const causeText = boundedText(
		(failed ? "" : "turn reported " + turn.status + " but runtime ") +
			(parts.length > 0 ? parts.join("; ") + "; " : "") +
			"no runtime receipt (receiptState=" +
			execution.receiptState +
			", status=" +
			execution.status +
			")",
	);
	// Only the facts the predicate rests on: a per-read field elsewhere in the reply
	// (timestamps, ages) must not prevent two identical conclusions from pairing.
	const fingerprint = digest({
		kind,
		sessionId: binding.sessionId,
		turnId: binding.turnId,
		turn: {
			status: turn.status,
			completedAt: turn.completed_at,
			error: fact(turn.error),
			runtimeCommandId: delivery.runtime_command_id,
			runtimeTurnId: delivery.runtime_turn_id,
			promptAcknowledged: delivery.prompt_acknowledged,
			queued: delivery.queued,
		},
		advisory: {
			authority: advisory.authority,
			isStreaming: advisory.is_streaming,
			live: fact(advisory.live),
		},
		session: {
			state: state.state,
			endedAt: fact(state.ended_at),
			currentTurnId: state.current_turn_id,
			lastTurnId: fact(state.last_turn_id),
			activityPhase: state.activity.phase,
			activeToolCount: fact(state.active_tool_count),
			activityActiveToolCount: fact(state.activity.active_tool_count),
			error: fact(state.error),
		},
		execution: {
			status: execution.status,
			receiptState: execution.receiptState,
			terminalAt: fact(execution.terminalAt),
			outcome: fact(outcome),
		},
	});
	return { kind, receiptState: execution.receiptState, fingerprint, cause, causeText };
}

/**
 * Pair this observation with the previously persisted one. Confirmed only when the
 * immediately preceding APPLIED poll (`lastAppliedPoll`, read after this poll was
 * issued) reached the identical conclusion at least the minimum interval ago on
 * the Fleet clock. Any change, any applied poll in between (including an unknown or
 * failed read) or a clock regression restarts the candidate.
 */
export function confirmReceiptlessEnd(
	previous: unknown,
	current: ReceiptlessEnd,
	poll: number,
	now: number,
	lastAppliedPoll?: number,
): ReceiptlessCandidate {
	const prior = previous as Partial<ReceiptlessCandidate> | undefined;
	const continues =
		prior?.confirmed === false &&
		prior.fingerprint === current.fingerprint &&
		Number.isSafeInteger(prior.firstObservedAt) &&
		Number.isSafeInteger(prior.firstPoll) &&
		Number.isSafeInteger(prior.poll) &&
		prior.poll === lastAppliedPoll &&
		prior.poll! < poll &&
		Number.isSafeInteger(prior.observedAt) &&
		prior.firstObservedAt! <= prior.observedAt! &&
		prior.observedAt! <= now;
	const firstObservedAt = continues ? prior!.firstObservedAt! : now;
	const firstPoll = continues ? prior!.firstPoll! : poll;
	return {
		kind: current.kind,
		receiptState: current.receiptState,
		fingerprint: current.fingerprint,
		firstObservedAt,
		firstPoll,
		observedAt: now,
		poll,
		minIntervalMs: RECEIPTLESS_CONFIRM_INTERVAL_MS,
		confirmed:
			continues && firstPoll < poll && now - firstObservedAt >= RECEIPTLESS_CONFIRM_INTERVAL_MS,
		cause: current.cause,
		causeText: current.causeText,
	};
}

/** Exact binding of a settled receipt-less task's original runtime command. */
export interface LateReceiptBinding {
	sessionId: string;
	turnId: string;
	runtimeCommandId: string;
	runtimeTurnId: string;
}
/** A genuine runtime receipt for the SAME session/turn/command, seen after settlement. */
export interface LateReceiptObservation {
	status: string;
	digest: string;
	terminalAt: number;
	outcome: { [key: string]: Json };
}
/**
 * Read-only conclusion for a settled receipt-less task. Non-null only when the
 * public turn reply is the exact task session/turn still delivered as the exact
 * runtime command, and that exact command now carries a receipt that the normal
 * path (`settledExecution`) would accept. Anything else is not this turn's receipt.
 */
export function lateReceiptObservation(
	binding: LateReceiptBinding,
	publicTurn: any,
	execution: any,
): LateReceiptObservation | null {
	const turn = publicTurn?.turn;
	if (
		!(
			publicTurn?.ok === true &&
			turn?.session_id === binding.sessionId &&
			turn.turn_id === binding.turnId &&
			publicTurn.session_state?.session_id === binding.sessionId &&
			turn.delivery?.runtime_command_id === binding.runtimeCommandId &&
			turn.delivery?.runtime_turn_id === binding.runtimeTurnId &&
			execution?.kind === "prompt" &&
			execution.commandId === binding.runtimeCommandId &&
			execution.turnId === binding.runtimeTurnId &&
			settledExecution(execution)
		)
	)
		return null;
	return {
		status: execution.status,
		digest: digest(execution),
		terminalAt: execution.terminalAt,
		outcome: boundedError(execution.outcome) as { [key: string]: Json },
	};
}

/**
 * Held reason of a turn whose failure was REPORTED (public turn `failed`, runtime record `failed`, a failed
 * runtime outcome or a runtime error object) while nothing proves the turn is over: no durable receipt and
 * no confirmed receipt-less end. The attempt stays held and provisional (`completed_unverified`, not
 * executionTerminal) with this visible reason; it is never counted as failed or as unverified output.
 * Cleared as soon as an observation no longer reports a failure or settles.
 */
export const EXECUTION_FAILURE_REPORTED = "execution_failure_reported_end_unproven";

/**
 * A durable FAILED runtime receipt of the exact original command that the normal path accepts
 * (`settledExecution`), delivered as this turn's acknowledged, dequeued runtime command. The runtime has
 * recorded the command as over and failed; a present receipt is final, so no other receipt can follow.
 * This settles the attempt as `failed` even when the success-oriented terminal predicate (agent_end final
 * response, live idle SDK view) does not hold, because a failed turn typically has no agent_end.
 */
export function failedExecutionReceipt(publicTurn: any, execution: any): boolean {
	const delivery = publicTurn?.turn?.delivery;
	return Boolean(
		execution?.kind === "prompt" &&
			execution.status === "failed" &&
			settledExecution(execution) &&
			delivery?.prompt_acknowledged === true &&
			delivery.queued === false &&
			label(delivery.runtime_command_id) &&
			execution.commandId === delivery.runtime_command_id &&
			label(delivery.runtime_turn_id) &&
			execution.turnId === delivery.runtime_turn_id,
	);
}

/** Some party reported this turn as failed. On its own this proves neither that the turn is over nor its outcome. */
export function failureReported(publicTurn: any, execution: any): boolean {
	const error = execution?.error;
	return (
		publicTurn?.turn?.status === "failed" ||
		execution?.status === "failed" ||
		execution?.outcome?.kind === "failed" ||
		(typeof error === "object" && error !== null && !Array.isArray(error) && Object.keys(error).length > 0)
	);
}

export function settledExecution(value: any): boolean {
	return Boolean(
		value &&
			["terminal_ok", "failed"].includes(value.status) &&
			value.receiptState === "present" &&
			Number.isFinite(value.terminalAt) &&
			value.terminalAt > 0 &&
			value.outcome &&
			(value.status === "terminal_ok"
				? value.outcome.kind === "stopped" &&
					[
						"end_turn",
						"max_tokens",
						"max_turn_requests",
						"refusal",
						"cancelled",
					].includes(value.outcome.reason) &&
					["agent", "client_cancel"].includes(value.outcome.provenance)
				: value.outcome.kind === "failed" &&
					["prompt_failed", "prompt_deadline_exceeded"].includes(
						value.outcome.code,
					) &&
					["agent_failed", "deadline"].includes(value.outcome.provenance) &&
					typeof value.outcome.message === "string" &&
					value.outcome.message.length > 0),
	);
}
