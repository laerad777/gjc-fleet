import { expect, test } from "bun:test";
import { boundedText } from "../src/execution";

test("boundedText redacts URL userinfo including empty username", () => {
	const userPass = boundedText("clone failed https://deploy:S3cr3tPw@git.internal.example.com/org/repo.git");
	expect(userPass).toContain("https://[redacted]@git.internal.example.com/org/repo.git");
	expect(userPass).not.toContain("S3cr3tPw");
	expect(userPass).not.toContain("deploy:");

	const emptyUser = boundedText("fetch https://:pw-only@host.example/path");
	expect(emptyUser).toContain("https://[redacted]@host.example/path");
	expect(emptyUser).not.toContain("pw-only");
});

test("boundedText redacts CLI secret flags including quoted multiword values", () => {
	const bare = boundedText("gjc login --password hunter2-Pa55w0rd! --json");
	expect(bare).toContain("--password [redacted]");
	expect(bare).not.toContain("hunter2");
	expect(bare).not.toContain("Pa55w0rd");

	const quoted = boundedText(`gjc login --password "alpha beta gamma" --json`);
	expect(quoted).toBe(`gjc login --password [redacted] --json`);
	expect(quoted).not.toContain("alpha");
	expect(quoted).not.toContain("beta");
	expect(quoted).not.toContain("gamma");

	const escaped = boundedText(`tool --password "say \\"hi\\" now" done`);
	expect(escaped).toContain("--password [redacted]");
	expect(escaped).not.toContain("say");
	expect(escaped).not.toContain("hi");
});

test("boundedText redacts JSON secret keys with quote-aware containers", () => {
	const scalars = boundedText('agent said {"password":"hunter2","token":"ghp_ABCDEFGHIJKLMNOP"}');
	expect(scalars).toContain('"password":"[redacted]"');
	expect(scalars).toContain('"token":"[redacted]"');
	expect(scalars).not.toContain("hunter2");
	expect(scalars).not.toContain("ghp_ABCDEF");

	const embedded = boundedText('leak {"password":["a]b","c}d"],"ok":1}');
	expect(embedded).toContain('"password":"[redacted]"');
	expect(embedded).toContain('"ok":1');
	expect(embedded).not.toContain("a]b");
	expect(embedded).not.toContain("c}d");

	const escVal = boundedText('x {"password":"say \\"hi\\" now","ok":true}');
	expect(escVal).toContain('"password":"[redacted]"');
	expect(escVal).toContain('"ok":true');
	expect(escVal).not.toContain("say");

	const escKey = boundedText('x {"pas\\"sword":"hunter2-visible","password":"hide-me"}');
	expect(escKey).toContain("hunter2-visible");
	expect(escKey).toContain('"password":"[redacted]"');
	expect(escKey).not.toContain("hide-me");
});

test("boundedText JSON container length is fail-closed at 256 content chars", () => {
	const exact = boundedText(`{"password":[${"a".repeat(256)}],"ok":1}`);
	expect(exact).toContain('"password":"[redacted]"');
	expect(exact).toContain('"ok":1');
	expect(exact).not.toContain("aaa");

	const over = boundedText(`{"password":[${"a".repeat(257)}],"ok":1}`);
	expect(over).toContain('"password":"[redacted]"');
	expect(over).not.toContain('"ok":1');
	expect(over).not.toContain("aaa");
});

test("boundedText JSON depth overflow and bare values fail-closed", () => {
	let nested = "1";
	for (let i = 0; i < 40; i++) nested = `{"n":${nested}}`;
	const deepOut = boundedText(`{"password":${nested},"ok":1}`);
	expect(deepOut).toContain('"password":"[redacted]"');
	expect(deepOut).not.toContain('"ok":1');

	const bare = boundedText('{"password":hunter2-bare,"ok":1}');
	expect(bare).toContain('"password":"[redacted]"');
	expect(bare).not.toContain("hunter2");
	expect(bare).toContain('"ok":1');
});

test("boundedText decodes unicode-escaped JSON secret keys", () => {
	const raw = '{"passwor\\u0064":"hunter2-secret","ok":1}';
	expect(Object.keys(JSON.parse(raw))).toContain("password");
	expect(JSON.parse(raw).password).toBe("hunter2-secret");
	const out = boundedText(raw);
	expect(out).toContain('"password":"[redacted]"');
	expect(out).toContain('"ok":1');
	expect(out).not.toContain("hunter2");
});

test("boundedText JSON scan ignores stray quotes and closed trailing strings", () => {
	const stray = 'note " ahead {"password":"hunter2","ok":1}';
	const strayOut = boundedText(stray);
	expect(strayOut).toContain('"password":"[redacted]"');
	expect(strayOut).toContain('"ok":1');
	expect(strayOut).not.toContain("hunter2");

	expect(boundedText('hello "world"')).toContain('"world"');
	expect(boundedText('hello "world"')).not.toMatch(/^\[redacted\]/);
});

test("boundedText keeps prior assignment and bearer coverage", () => {
	expect(boundedText("password=hunter2")).toBe("password=[redacted]");
	const auth = boundedText("Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig");
	expect(auth).not.toContain("eyJhbGci");
	expect(auth).toContain("[redacted]");
});

test("boundedText stays linear on long whitespace between a secret flag and its value", () => {
	const spaces = " ".repeat(100_000);
	const input = `--password${spaces}hunter2`;
	const start = performance.now();
	const out = boundedText(input);
	expect(performance.now() - start).toBeLessThan(250);
	expect(out).toContain("--password");
	expect(out).toContain("[redacted]");
	expect(out).not.toContain("hunter2");
});

test("boundedText JSON scan stays linear on 40k spans and depth 32/33", () => {
	const flood = '"' + '\\"'.repeat(40_000);
	const floodStart = performance.now();
	const flooded = boundedText(flood + ' {"password":"should-mask","ok":1}');
	expect(performance.now() - floodStart).toBeLessThan(250);
	expect(flooded).not.toContain("should-mask");
	// Structural form on a short stray-quote prefix (long floods are length-capped).
	expect(boundedText('" {"password":"should-mask","ok":1}')).toContain('"password":"[redacted]"');

	const closedNoise = Array.from({ length: 40_000 }, () => '"x"').join(" ");
	const noisyStart = performance.now();
	const noisy = boundedText(closedNoise + ' {"password":"hunter2","ok":1}');
	expect(performance.now() - noisyStart).toBeLessThan(250);
	expect(noisy).not.toContain("hunter2");

	const nest = (depth: number) => {
		let body = "1";
		for (let i = 0; i < depth; i++) body = `{"n":${body}}`;
		return body;
	};
	const at32 = boundedText(`{"password":${nest(32)},"ok":1}`);
	expect(at32).toContain('"password":"[redacted]"');
	expect(at32).toContain('"ok":1');

	const at33 = boundedText(`{"password":${nest(33)},"ok":1}`);
	expect(at33).toContain('"password":"[redacted]"');
	expect(at33).not.toContain('"ok":1');
});

test("boundedText asserts redacted JSON structure under a large limit", () => {
	// Default CAUSE_TEXT_LIMIT truncates long prefixes before structural asserts can land;
	// a large explicit limit keeps the full redacted form visible for review contracts.
	const closedNoise = Array.from({ length: 40_000 }, () => '"x"').join(" ");
	const large = 500_000;
	const out = boundedText(closedNoise + ' {"password":"hunter2","ok":1}', large);
	expect(out.length).toBeLessThan(large);
	expect(out).not.toMatch(/truncated/);
	expect(out).toContain('"password":"[redacted]"');
	expect(out).toContain('"ok":1');
	expect(out).not.toContain("hunter2");

	const flood = '"' + '\\"'.repeat(40_000);
	const flooded = boundedText(flood + ' {"password":"should-mask","ok":1}', large);
	expect(flooded).toContain('"password":"[redacted]"');
	expect(flooded).toContain('"ok":1');
	expect(flooded).not.toContain("should-mask");
});

test("boundedText redacts synthetic API keys and token prefixes without corrupting ordinary hyphenated ids", () => {
	const tokens = [
		"sk-test-DUMMY0000",
		"sk-ant-DUMMY0000",
		"sk_live_DUMMY000000",
		"pk_test_DUMMY000000",
		"ghp_DUMMY0000000",
		"github_pat_DUMMY0000000",
		"glpat-DUMMY0000000",
		"xoxb-DUMMY0000000",
		"AKIAIOSFODNN7DUMMY00",
		"ASIAIOSFODNN7DUMMY00",
		"AIzaSyDUMMY0000DUMMY0000DUMMY00",
		"npm_DUMMY0000000000",
		"pypi-DUMMY0000000000",
		"hf_DUMMY0000000000",
		"SG.DUMMY0000000.DUMMY0000000",
		"eyJhbGciOiJIUzI1NiJ9.eyJ",
	];
	for (const tok of tokens) {
		const out = boundedText(`upstream failed with ${tok} at step 2`);
		expect(out).toBe("upstream failed with [redacted] at step 2");
		expect(out).not.toContain(tok);
	}
	expect(boundedText("task-123456 disk-space-low mask-abcdef")).toBe(
		"task-123456 disk-space-low mask-abcdef",
	);
});

test("boundedText redacts Bearer, Basic, Proxy-Authorization, and Digest auth headers without false-positiving prose", () => {
	const basicCred = Buffer.from("deploy:dummy-pass-0000").toString("base64");
	const authBasic = boundedText(`Authorization: Basic ${basicCred} next`);
	expect(authBasic).toBe("Authorization: [redacted] next");
	expect(authBasic).not.toContain(basicCred);

	const proxyBasic = boundedText(`Proxy-Authorization: Basic ${basicCred} ok`);
	expect(proxyBasic).toBe("Proxy-Authorization: [redacted] ok");
	expect(proxyBasic).not.toContain(basicCred);

	const authToken = boundedText("Authorization: Token dummy-token-0000 ok");
	expect(authToken).toBe("Authorization: [redacted] ok");
	expect(authToken).not.toContain("dummy-token-0000");

	const authDigest = boundedText(
		'Authorization: Digest username="deploy", realm="fleet", response="deadbeef0000" ok',
	);
	expect(authDigest).toBe("Authorization: [redacted] ok");
	expect(authDigest).not.toContain("deadbeef0000");

	const standaloneBasic = boundedText(`header Basic ${basicCred} failed`);
	expect(standaloneBasic).toBe("header Basic [redacted] failed");
	expect(standaloneBasic).not.toContain(basicCred);

	expect(boundedText("Basic validation passed and Basic settings ok")).toBe(
		"Basic validation passed and Basic settings ok",
	);
});

test("boundedText redacts env-var assignments while keeping non-secret metrics untouched", () => {
	const envLine = [
		"OPENAI_API_KEY=sk-test-DUMMY0000",
		"AWS_SECRET_ACCESS_KEY=DUMMYSECRET000000000",
		"GITHUB_TOKEN=DUMMY_TOKEN_0000",
		"DB_PASSWORD=dummy-pass-0000",
		"JWT_SECRET=dummy-jwt-0000",
		"STRIPE_SECRET_KEY=dummy-stripe-0000",
		"SSH_PRIVATE_KEY=dummy-priv-0000",
		"X-API-Key: dummy-hdr-0000",
		"Set-Cookie: session=dummy-cookie-0000; HttpOnly",
	].join(" ");
	const out = boundedText(envLine);
	for (const leak of [
		"sk-test-DUMMY0000",
		"DUMMYSECRET000000000",
		"DUMMY_TOKEN_0000",
		"dummy-pass-0000",
		"dummy-jwt-0000",
		"dummy-stripe-0000",
		"dummy-priv-0000",
		"dummy-hdr-0000",
		"dummy-cookie-0000",
	]) {
		expect(out).not.toContain(leak);
	}
	expect(out).toContain("OPENAI_API_KEY=[redacted]");
	expect(out).toContain("AWS_SECRET_ACCESS_KEY=[redacted]");
	expect(out).toContain("DB_PASSWORD=[redacted]");
	expect(out).toContain("HttpOnly");

	expect(boundedText("max_tokens=4096 token_count=12 key=receiptless idempotency_key=op-1")).toBe(
		"max_tokens=4096 token_count=12 key=receiptless idempotency_key=op-1",
	);
});

test("boundedText redacts JSON-escaped, double-escaped, camelCase, and single-quoted object secrets", () => {
	const singleEsc = boundedText('upstream "{\\"password\\":\\"dummy-pass-0000\\",\\"apiKey\\":\\"dummy-key-0000\\",\\"ok\\":1}"');
	expect(singleEsc).not.toContain("dummy-pass-0000");
	expect(singleEsc).not.toContain("dummy-key-0000");
	expect(singleEsc).toContain('\\"password\\":\\"[redacted]\\"');
	expect(singleEsc).toContain('\\"apiKey\\":\\"[redacted]\\"');
	expect(singleEsc).toContain('\\"ok\\":1');

	const doubleEsc = boundedText('log "{\\\\"token\\\\":\\\\"dummy-tok-0000\\\\",\\\\"ok\\\\":1}"');
	expect(doubleEsc).not.toContain("dummy-tok-0000");
	expect(doubleEsc).toContain('\\\\"token\\\\":\\\\"[redacted]\\\\"');

	const escUnicode = boundedText('log "{\\"passwor\\\\u0064\\":\\"dummy-u-0000\\",\\"ok\\":1}"');
	expect(escUnicode).not.toContain("dummy-u-0000");
	expect(escUnicode).toContain('\\"password\\":\\"[redacted]\\"');

	const unclosedEsc = boundedText('log "{\\"password\\":\\"dummy-unclosed-0000');
	expect(unclosedEsc).not.toContain("dummy-unclosed-0000");

	const singleQuoted = boundedText("{'password': 'dummy-pass-0000', 'client_secret': 'dummy-cs-0000', 'ok': 1}");
	expect(singleQuoted).not.toContain("dummy-pass-0000");
	expect(singleQuoted).not.toContain("dummy-cs-0000");
	expect(singleQuoted).toContain("'password': '[redacted]'");
	expect(singleQuoted).toContain("'client_secret': '[redacted]'");
	expect(singleQuoted).toContain("'ok': 1");

	const camel = boundedText('{"apiKey":"dummy-0000","clientSecret":"dummy-1111","awsSecretAccessKey":"dummy-2222","refreshToken":"dummy-3333","ok":1}');
	for (const leak of ["dummy-0000", "dummy-1111", "dummy-2222", "dummy-3333"]) expect(camel).not.toContain(leak);
	expect(camel).toContain('"ok":1');
});

test("boundedText redacts complete and unterminated multiline PEM private key blocks", () => {
	const pem = [
		"ssh error:",
		"-----BEGIN OPENSSH PRIVATE KEY-----",
		"b3BlbnNzaC1rZXktdjEAAAAADUMMY000000000000=",
		"AAAAE2V2ZXJ5dGhpbmctaXMtZHVtbXk=",
		"-----END OPENSSH PRIVATE KEY-----",
		"done",
	].join("\n");
	const out = boundedText(pem);
	expect(out).toBe("ssh error: [redacted] done");
	expect(out).not.toContain("BEGIN OPENSSH");
	expect(out).not.toContain("DUMMY0000");

	const truncatedPem = "key: -----BEGIN RSA PRIVATE KEY-----\nMIIEDUMMY000000000000";
	const truncOut = boundedText(truncatedPem);
	expect(truncOut).toBe("key: [redacted]");
	expect(truncOut).not.toContain("MIIEDUMMY");
});

test("boundedText redacts URL userinfo across non-HTTP schemes and passwords containing @", () => {
	for (const url of [
		"postgres://admin:dummy-pw-0000@db.example.invalid:5432/app",
		"redis://:dummy-pw-0000@cache.example.invalid:6379/0",
		"amqp://user:dummy-pw-0000@mq.example.invalid/vhost",
		"ssh://deploy:dummy-pw-0000@host.example.invalid/repo",
		"https://user:p@ss-dummy-0000@host.example.invalid/path",
	]) {
		const out = boundedText(`connect ${url} failed`);
		expect(out).not.toContain("dummy-pw-0000");
		expect(out).not.toContain("p@ss-dummy-0000");
		expect(out).toContain("://[redacted]@");
	}
	const adjacentJson = boundedText('{"url":"https://host.example.invalid","contact":"a@example.com"}');
	expect(adjacentJson).toBe('{"url":"https://host.example.invalid","contact":"a@example.com"}');
});

test("boundedText CLI flags handle extended flags, unterminated quotes, suffixes, and leading boundary", () => {
	expect(boundedText("cli --access-token dummy-tok-0000 ok")).toBe("cli --access-token [redacted] ok");
	expect(boundedText('cli --password "dummy-unclosed rest')).toBe("cli --password [redacted]");
	expect(boundedText('cli --password "abc"suffix-0000 ok')).toBe("cli --password [redacted] ok");
	expect(boundedText("cmd foo-t kept-value")).toBe("cmd foo-t kept-value");
});

test("boundedText truncation never exposes mid-token prefixes or splits [redacted] markers", () => {
	// Secret straddling the limit is redacted first; [redacted] itself is not split.
	const straddleSecret = boundedText("prefix sk-test-DUMMY0000 tail", 12);
	expect(straddleSecret).not.toContain("sk-test");
	expect(straddleSecret).not.toContain("DUMMY");
	expect(straddleSecret).not.toContain("[reda");
	expect(straddleSecret).toBe("prefix…[16 chars truncated]");

	// Unrecognized opaque token straddling the limit drops cleanly at the prior whitespace boundary.
	const opaque = boundedText("error: opaque_custom_token_00009999", 15);
	expect(opaque).toBe("error:…[29 chars truncated]");
	expect(opaque).not.toContain("opaque");

	// Split right inside [redacted] at index 0 drops before the marker.
	expect(boundedText("sk-test-DUMMY0000", 5)).toBe("…[10 chars truncated]");

	// Negative or NaN limits never slice from the end or bypass truncation.
	expect(boundedText("secret sk-test-DUMMY0000", -5)).toBe("…[17 chars truncated]");
	expect(boundedText("a ".repeat(600), Number.NaN)).toContain("chars truncated]");
});
