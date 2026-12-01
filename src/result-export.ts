/**
 * `export TASK_ID DEST`: the named-file deliverables of a finished task, copied from its ONE collected result to a new
 * hub directory with their SHA-256s.
 *
 * The bytes come only from the task's collected result manifest: the stored one when it exists (no node contact),
 * otherwise the normal `result TASK_ID` collection runs first (authoritative settlement required, read-only on the
 * node, saved once and immutable). A copy therefore can never be taken while the lane is still writing, and every
 * export of a task has the same bytes and the same `manifestDigest` that `tasks`/`show` report.
 *
 * Never a verification and never success: phase, verification state and the stored result are untouched.
 */
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { canonicalJson, demand, digest, FleetError } from "./core";
import { boundedText } from "./execution";
import type { Fleet } from "./fleet";
import { effectiveOperation, exportCompleteness, validateResult, withResultTest } from "./fleet/shared";
import type { OperationIntent } from "./contracts";
import type { ResultManifest, WorkspaceIdentity } from "./workspace";

/** The export's own record, written beside the files; a collected file with this path is refused. */
export const EXPORT_RECORD = "fleet-export.json";
const PATTERN_LIMIT = 64;

export interface ExportOptions {
	/** Bun.Glob patterns over the collected paths (`*` does not cross `/`); none = every collected file. */
	include?: string[];
	/** Each pattern must match at least one collected file; matches are exported even when not included. */
	require?: string[];
}
export interface ExportedFile {
	path: string;
	bytes: number;
	sha256: string;
}
/** Completeness of the exported bytes themselves; independent of test status and operator review. */
export type ExportRecordCompleteness = "complete" | "incomplete" | "unknown";
/**
 * Operator export-review state recorded beside the files.
 * `null` = no incomplete-export review is open or accepted for this task.
 */
export type ExportRecordReview = "required" | "accepted" | null;

export interface ExportRecord {
	schemaVersion: 1;
	taskId: string;
	attemptId: string;
	nodeId: string;
	repoId: string;
	baseCommit: string;
	outputHead: string;
	/** The status inside the collected manifest, never the task's later verification (`result ID` reports that). */
	manifestStatus: ResultManifest["status"];
	/**
	 * Same completeness judgment as `export review`: exclusions-v1 uses the manifest;
	 * legacy-v1 uses observed exclusions on the retained result-test receipt when present,
	 * otherwise `unknown`. Operator acceptance never changes this: an accepted incomplete
	 * export stays `incomplete`.
	 */
	exportCompleteness: ExportRecordCompleteness;
	/**
	 * Whether an incomplete export is awaiting review or was accepted.
	 * Absent review subject ⇒ `null` (complete or never reviewed).
	 */
	exportReview: ExportRecordReview;
	manifestDigest: string;
	patchDigest: string;
	custody?: ResultManifest["custody"];
	source: "stored" | "collected";
	required: string[];
	files: ExportedFile[];
}
export interface ExportSummary {
	ok: true;
	taskId: string;
	dest: string;
	source: ExportRecord["source"];
	manifestDigest: string;
	manifestStatus: ResultManifest["status"];
	exportCompleteness: ExportRecordCompleteness;
	exportReview: ExportRecordReview;
	recordSha256: string;
	custody?: ResultManifest["custody"];
	files: ExportedFile[];
}

/**
 * Export-record completeness: reuse the fleet `exportCompleteness` judgment so
 * legacy manifests with observation evidence are complete/incomplete, not unknown.
 */
export function exportRecordCompleteness(manifest: ResultManifest, operation?: OperationIntent): ExportRecordCompleteness {
	return exportCompleteness(manifest, operation).completeness;
}

/** Map task.result.exportIncomplete into the export-record review vocabulary. */
export function exportRecordReview(result: { exportIncomplete?: { acceptance?: unknown } } | undefined): ExportRecordReview {
	const review = result?.exportIncomplete;
	if (!review) return null;
	return review.acceptance ? "accepted" : "required";
}

const sha256 = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");

function patterns(values: string[] | undefined, flag: string): string[] {
	// A JSON string has a length and iterates per character: refuse it rather than split one glob into characters.
	demand(values === undefined || Array.isArray(values), "INVALID_INPUT", `${flag} patterns must be an array of strings`);
	const list = values ?? [];
	demand(list.length <= PATTERN_LIMIT, "INVALID_INPUT", `At most ${PATTERN_LIMIT} ${flag} patterns`);
	for (const value of list)
		demand(typeof value === "string" && value.length >= 1 && value.length <= 256 && !/[\u0000-\u001f\u007f]/.test(value), "INVALID_INPUT", `${flag} patterns are 1-256 printable characters`);
	// Bun.Glob negates a leading `!`: a negated --require would be satisfied by any other file.
	for (const value of list) demand(!value.startsWith("!"), "INVALID_INPUT", `${flag} patterns never start with ! (no negation)`);
	return [...new Set(list)];
}

/**
 * Move the finished staging directory to DEST. A rename refused because something appeared at DEST after the last
 * check (a concurrent export of the same DEST, or any other writer) is the EXPORT_DEST_EXISTS refusal, never a raw
 * OS error carrying the staging path. Known limits, both only for something created at DEST after the caller's last
 * absent() check (rename has no no-replace form here): on POSIX an EMPTY directory is replaced by the export (a file
 * or a non-empty directory is not); on Windows a FILE is replaced by the export (a directory, empty or not, is not).
 */
export function publishStaging(staging: string, dest: string): void {
	try {
		renameSync(staging, dest);
	} catch (error) {
		if (!absent(dest)) throw new FleetError("EXPORT_DEST_EXISTS", "DEST appeared during the export; nothing was written there");
		throw error;
	}
}
function absent(path: string): boolean {
	try {
		lstatSync(path);
		return false;
	} catch (error) {
		if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return true;
		throw error;
	}
}

/**
 * Validate the request and the destination before anything is read or collected: DEST must not exist and its
 * parent must be an existing directory. Then take the task's one collected manifest, select, check requirements
 * and write everything into a private sibling directory that is renamed to DEST only when complete and re-read.
 */
export async function exportResult(fleet: Fleet, taskId: string, destination: string, options: ExportOptions = {}): Promise<ExportSummary> {
	const include = patterns(options.include, "--include");
	const required = patterns(options.require, "--require");
	const dest = resolve(destination);
	const parent = dirname(dest);
	demand(dest !== parent, "EXPORT_DEST_PARENT", "DEST must be a new directory inside an existing directory");
	demand(absent(dest), "EXPORT_DEST_EXISTS", "DEST already exists; an export never writes into or over an existing path");
	// A link to a directory is followed, as links in every other ancestor are; only a missing parent is a refusal.
	let parentIsDirectory = false;
	try {
		parentIsDirectory = statSync(parent).isDirectory();
	} catch (error) {
		const code = (error as NodeJS.ErrnoException)?.code;
		if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
	}
	demand(parentIsDirectory, "EXPORT_DEST_PARENT", "The parent of DEST must be an existing directory");

	let task = fleet.store.task(taskId);
	demand(task, "TASK_NOT_FOUND", "Task does not exist");
	// Same policy as `result`: a disposed task's result path is closed, stored or not.
	demand(!task.disposition, "ARCHIVED_TASK", "A disposed task is an operator record; its result is never re-collected, tested or verified");
	let source: ExportRecord["source"] = "stored";
	if (task.resultManifest === undefined) {
		// The normal collection with all of its refusals (settlement, receipt, disposition, verifier claims).
		await fleet.result(taskId);
		source = "collected";
		task = fleet.store.task(taskId);
		demand(task?.resultManifest !== undefined, "RESULT_NOT_READY", "No collected result is stored for this task");
	}
	const storedManifest = task!.resultManifest as unknown as ResultManifest;
	// Same effective result + result-test receipt that `export review` uses for completeness.
	const operation = effectiveOperation(task!, fleet.store.getOperation(taskId, "result-test"));
	const manifest = withResultTest(task!, storedManifest, operation);
	// The stored bytes are re-checked against their node-computed SHA-256s and the task's exact workspace identity.
	validateResult(task!.workspace as unknown as WorkspaceIdentity, storedManifest);

	const present = storedManifest.files.filter((file) => !file.deleted);
	const matches = (pattern: string) => {
		const glob = new Bun.Glob(pattern);
		return present.filter((file) => glob.match(file.path));
	};
	const missing = required.filter((pattern) => matches(pattern).length === 0);
	demand(missing.length === 0, "EXPORT_REQUIRED_MISSING", `Required deliverable not in the collected result: ${missing.join(", ")}`);
	const selected = new Set<string>();
	for (const file of include.length ? include.flatMap(matches) : present) selected.add(file.path);
	for (const pattern of required) for (const file of matches(pattern)) selected.add(file.path);
	const files = present.filter((file) => selected.has(file.path)).sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
	const conflict = files.find((file) => file.path.split("/")[0]!.toLowerCase() === EXPORT_RECORD);
	demand(!conflict, "EXPORT_PATH_CONFLICT", `A collected file uses the reserved export record path ${EXPORT_RECORD}`);

	// Completeness follows export-review judgment on the effective result; identity/status/digest stay the stored collected manifest.
	const completeness = exportRecordCompleteness(manifest, operation);
	const review = exportRecordReview(task!.result);
	const record: ExportRecord = {
		schemaVersion: 1,
		taskId: task!.id,
		attemptId: storedManifest.identity.attemptId,
		nodeId: storedManifest.identity.nodeId,
		repoId: task!.input.repoId,
		baseCommit: storedManifest.identity.baseCommit,
		outputHead: storedManifest.outputHead,
		manifestStatus: storedManifest.status,
		exportCompleteness: completeness,
		exportReview: review,
		manifestDigest: digest(storedManifest),
		patchDigest: storedManifest.patchDigest,
		source,
		required,
		files: files.map(({ path, bytes, sha256 }) => ({ path, bytes, sha256 })),
	};
	const recordText = JSON.stringify(JSON.parse(canonicalJson(record)), null, 2) + "\n";

	// Fixed-length name: any DEST name the filesystem accepts also leaves room for the staging directory.
	const staging = mkdtempSync(join(parent, ".fleet-export.partial-"));
	try {
		for (const file of files) {
			const target = join(staging, ...file.path.split("/"));
			mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
			writeFileSync(target, Buffer.from(file.contentBase64, "base64"), { flag: "wx", mode: 0o600 });
		}
		writeFileSync(join(staging, EXPORT_RECORD), recordText, { flag: "wx", mode: 0o600 });
		for (const file of files)
			demand(sha256(readFileSync(join(staging, ...file.path.split("/")))) === file.sha256, "EXPORT_WRITE_MISMATCH", `Written bytes differ from the collected SHA-256: ${file.path}`);
		demand(readFileSync(join(staging, EXPORT_RECORD), "utf8") === recordText, "EXPORT_WRITE_MISMATCH", `Written ${EXPORT_RECORD} differs`);
		demand(absent(dest), "EXPORT_DEST_EXISTS", "DEST appeared during the export; nothing was written there");
		publishStaging(staging, dest);
	} catch (error) {
		rmSync(staging, { recursive: true, force: true });
		throw error;
	}
	return {
		ok: true,
		taskId: task!.id,
		dest,
		source,
		manifestDigest: record.manifestDigest,
		manifestStatus: record.manifestStatus,
		exportCompleteness: record.exportCompleteness,
		exportReview: record.exportReview,
		recordSha256: sha256(recordText),
		...(manifest.custody ? { custody: manifest.custody } : {}),
		files: record.files,
	};
}

const USAGE = "usage_export_TASK_ID_DEST_[--include_GLOB]..._[--require_GLOB]...";

/** Not in boundedText's key lists (src/execution.ts, owned elsewhere): mask `pwd=value` and JSON "pwd" values here. `pwd: /path`, cwd= and pwdfile are left alone. */
const PWD_START = /(?<![A-Za-z0-9_])(?:"pwd"[ \t\r\n]*:|pwd[ \t]*=)[ \t\r\n]*/gi;
const PWD_MARKER_HERE = new RegExp(PWD_START.source, "iy");
/** End index of the value at `from`: a whole string, a whole balanced []/{} (string-aware), or a bare token. Unterminated values run to the end. `topLevel` (only redactPwd's own call) also consumes an unquoted tail after a closing quote, e.g. pwd="prefix"secret; recursive calls keep the closing quote as the end so depth accounting inside []/{} is unchanged. */
function pwdValueEnd(fullText: string, from: number, topLevel = false, limit = fullText.length): number {
	// `limit` is the end of an enclosing quoted secret value (its closing quote): never scan past it, in any branch.
	const text = limit < fullText.length ? fullText.slice(0, limit) : fullText;
	const c = text[from];
	if (c === undefined) return from;
	if (c === '"' || c === "'") {
		for (let i = from + 1; i < text.length; i++) {
			if (text[i] === "\\") i++;
			else if (text[i] === c) {
				let end = i + 1;
				if (topLevel) {
					// Stop at the next pwd marker (as the bracket branch does) so redactPwd resumes and masks it.
					while (end < text.length && !/[\s,;&}\]]/.test(text[end]!)) {
						PWD_MARKER_HERE.lastIndex = end;
						if (PWD_MARKER_HERE.test(text)) break;
						end++;
					}
				}
				return end;
			}
		}
		return text.length;
	}
	if (c === "[" || c === "{") {
		let depth = 0;
		for (let i = from; i < text.length; i++) {
			const d = text[i]!;
			if (d === '"' || d === "'") {
				i = pwdValueEnd(text, i) - 1;
			} else if (d === "[" || d === "{") depth++;
			else if ((d === "]" || d === "}") && --depth === 0) {
				let end = i + 1;
				// No quote parsing here: stop at a delimiter or where another pwd marker starts, so redactPwd resumes and masks it.
				while (end < text.length && !/[\s,;&}]/.test(text[end]!)) {
					PWD_MARKER_HERE.lastIndex = end;
					if (PWD_MARKER_HERE.test(text)) break;
					end++;
				}
				return end;
			}
		}
		return text.length;
	}
	let i = from;
	// Stop at the next pwd marker (also right at `from`, for an empty value) so redactPwd resumes and masks it.
	while (i < text.length && !/[\s,;&}\]]/.test(text[i]!)) {
		PWD_MARKER_HERE.lastIndex = i;
		if (PWD_MARKER_HERE.test(text)) break;
		i++;
	}
	return i;
}
/** Quoted values boundedText redacts as a whole (src/execution.ts): `key=\"...\"` assignments (SECRET_ASSIGNMENT) and `--password \"...\"` style flags (SECRET_FLAG). */
const OTHER_SECRET_QUOTED = /(?:\b(?:token|access[_-]?token|api[_-]?key|apikey|secret|password|passwd|authorization|cookie|session[_-]?key)[ \t]*[=:][ \t]*|(?:--(?:password|passwd|token|api-?key|secret)|-(?:p|t))[ \t]{1,64})(["'])/gi;
/** URL userinfo (src/execution.ts URL_USERINFO): `https://user:pw@`. */
const URL_USERINFO_SPAN = /https?:\/\/[^/\s]+@/gi;
/** Spans a pwd value must not scan past: [from, to). For a quoted value `to` is the closing quote; for URL userinfo it is the `@`, so boundedText still sees the whole userinfo. */
function enclosingQuoteRanges(text: string): { from: number; to: number }[] {
	const ranges: { from: number; to: number }[] = [];
	OTHER_SECRET_QUOTED.lastIndex = 0;
	for (let m = OTHER_SECRET_QUOTED.exec(text); m; m = OTHER_SECRET_QUOTED.exec(text)) {
		const q = m[1]!;
		const from = m.index + m[0].length;
		let to = text.length;
		for (let i = from; i < text.length; i++) {
			if (text[i] === "\\") i++;
			else if (text[i] === q) {
				to = i;
				break;
			}
		}
		ranges.push({ from, to });
		OTHER_SECRET_QUOTED.lastIndex = Math.max(OTHER_SECRET_QUOTED.lastIndex, to + 1);
	}
	URL_USERINFO_SPAN.lastIndex = 0;
	for (let m = URL_USERINFO_SPAN.exec(text); m; m = URL_USERINFO_SPAN.exec(text)) {
		ranges.push({ from: m.index, to: m.index + m[0].length - 1 });
	}
	return ranges;
}
function redactPwd(text: string): string {
	const enclosing = enclosingQuoteRanges(text);
	let out = "";
	let last = 0;
	PWD_START.lastIndex = 0;
	for (let m = PWD_START.exec(text); m; m = PWD_START.exec(text)) {
		const valueAt = m.index + m[0].length;
		const limit = enclosing.find((r) => m!.index >= r.from && m!.index < r.to)?.to ?? text.length;
		const end = pwdValueEnd(text, valueAt, true, limit);
		const json = m[0].startsWith('"');
		out += text.slice(last, m.index) + m[0] + (json ? '"[redacted]"' : "[redacted]");
		last = end;
		PWD_START.lastIndex = end;
		if (end >= text.length) break;
	}
	return out + text.slice(last);
}

/** Public export refusal line: structured code plus redacted, length-capped free text. Mask before capping so the cap still bounds the output and the truncation notice survives. */
export function publicExportFailure(taskId: string, error: FleetError): string {
	return JSON.stringify({ ok: false, taskId, code: error.code, error: boundedText(redactPwd(error.message)) });
}

/** CLI: a Fleet refusal is one JSON line on stdout with its code and exit 1; transport and other errors propagate. */
export async function exportCommand(fleet: Fleet, args: string[]): Promise<number> {
	const [, taskId, dest, ...rest] = args;
	if (!taskId || taskId.startsWith("--") || !dest || dest.startsWith("--")) throw new Error(USAGE);
	const include: string[] = [];
	const require: string[] = [];
	for (let i = 0; i < rest.length; i += 2) {
		const value = rest[i + 1];
		if (value === undefined) throw new Error(USAGE);
		if (rest[i] === "--include") include.push(value);
		else if (rest[i] === "--require") require.push(value);
		else throw new Error(USAGE);
	}
	try {
		console.log(JSON.stringify(await exportResult(fleet, taskId, dest, { include, require }), null, 2));
		return 0;
	} catch (error) {
		if (!(error instanceof FleetError)) throw error;
		console.log(publicExportFailure(taskId, error));
		return 1;
	}
}
