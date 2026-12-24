import { expect, test } from "bun:test";
import { FleetError } from "../src/core";
import { boundedText } from "../src/execution";
import { publicExportFailure } from "../src/result-export";

// Synthetic credentials only.
const BASIC = Buffer.from("synthetic-user:synthetic-pass").toString("base64");

test("boundedText redacts URL userinfo for non-HTTP schemes", () => {
	for (const scheme of ["ssh", "git+ssh", "postgres", "redis", "ftp", "amqps"]) {
		const out = boundedText(`connect ${scheme}://deploy:S3cr3tPw@db.example.com/x failed`);
		expect(out).toBe(`connect ${scheme}://[redacted]@db.example.com/x failed`);
	}
});

test("boundedText redacts Basic credentials with and without the header name", () => {
	for (const text of [`Authorization: Basic ${BASIC}`, `proxy sent Basic ${BASIC} upstream`, `{"authorization":"Basic ${BASIC}"}`, `basic ${BASIC.replace(/=+$/, "")}`])
		expect(boundedText(text)).not.toContain(BASIC.slice(0, 12));
});

test("boundedText leaves prose after the word basic", () => {
	const text = "basic authentication failed; Basic validation of input";
	expect(boundedText(text)).toBe(text);
});

test("boundedText redacts every Cookie and Set-Cookie pair", () => {
	const request = boundedText("request failed, Cookie: sid=aaa111; csrf=bbb222; theme=ccc333 status 401");
	expect(request).toBe("request failed, Cookie: [redacted] status 401");
	const response = boundedText("Set-Cookie: a=ddd444; Path=/; refresh=eee555\nnext line stays");
	expect(response).toBe("Set-Cookie: [redacted] next line stays");
	const assigned = boundedText("cookie=sid=fff666;csrf=ggg777");
	expect(assigned).not.toContain("ggg777");
	expect(assigned).not.toContain("fff666");
	// A quoted value with spaces stays whole for the quote-aware scan.
	expect(boundedText('cookie: "a=1; b=mmm 333; c=nnn444" end')).toBe("cookie: [redacted] end");
});

test.each([
	"Cookie: a=1 ; b=S3CRET",
	`{"set-cookie":"sid=S3CRET"}`,
	`{"set-cookie":"a=1; Path=/; b=S3CRET"}`,
	`{"set-cookie":["a=1; Path=/","b=S3CRET; Path=/"]}`,
	"{ 'set-cookie': [ 'a=1; Path=/', 'b=S3CRET; Path=/' ] }",
	"headers: { cookie: [ 'a=1', 'b=S3CRET' ] }",
	"set-cookie: a=1; Path=/, b=S3CRET; Path=/",
	"set-cookie: a=1, b=S3CRET",
	"set-cookie: a=1; Expires=Wed, 21 Oct 2026 07:28:00 GMT, b=S3CRET",
	`Cookie: a="x y"; b=S3CRET`,
	`Cookie: "a"; b=S3CRET`,
	"cookie='a'; b=S3CRET",
	`Cookie: a=1; b="x S3CRET`,
	"'cookie': 'a=1; b=S3CRET'",
])("boundedText masks every cookie form: %s", (text) => {
	expect(boundedText(text)).not.toContain("S3CRET");
});

// Small letters and `=` hide a list exactly as the capital header form does, its following pairs too.
test.each([
	["cookie: flag; sid=S3CRET", "cookie: [redacted]"],
	["set-cookie: flag; sid=S3CRET", "set-cookie: [redacted]"],
	["Cookie=flag; sid=S3CRET", "Cookie=[redacted]"],
	["cookie=flag; sid=S3CRET", "cookie=[redacted]"],
	["Cookie : flag; sid=S3CRET", "Cookie : [redacted]"],
	["cookie: flag; Path=/; HttpOnly; sid=S3CRET", "cookie: [redacted]"],
	["cookie: flag; Expires=Wed, 21 Oct 2026 07:28:00 GMT; sid=S3CRET", "cookie: [redacted]"],
	["cookie=missing; node=alpha; exit=7", "cookie=[redacted]"],
])("boundedText masks a cookie list without a first value: %s", (text, expected) => {
	expect(boundedText(text)).toBe(expected);
});

test.each([
	["Failed to set cookie: EACCES; path=/var/lib/x", "Failed to set cookie: [redacted]; path=/var/lib/x"],
	["cookie=missing; Path=/var/lib/x; Secure", "cookie=[redacted]; Path=/var/lib/x; Secure"],
	[`{"repo":"ssh://host","email":"x@example.com"}`, `{"repo":"ssh://host","email":"x@example.com"}`],
	["remote ssh://host<admin@example.com> refused", "remote ssh://host<admin@example.com> refused"],
])("boundedText keeps the diagnostics around a secret: %s", (text, expected) => {
	expect(boundedText(text)).toBe(expected);
});

// A list must not take a later key and leave its value behind.
test.each(["cookie: a=b", "cookie: flag; a=b", "Cookie: flag; a=b", "cookie=missing; node=alpha"])(
	"boundedText masks the value of a secret key that follows `%s`",
	(list) => {
		for (const rest of ["token: S3CRET", "token = S3CRET", "token= S3CRET", '"token": "S3CRET"', '{"password": "S3CRET"}', "x-api-key: S3CRET", "Authorization: S3CRET", "X-API-KEY: S3CRET"])
			expect(boundedText(`${list}; ${rest}`)).not.toContain("S3CRET");
	},
);

test("boundedText keeps masking a later assignment after a cookie list", () => {
	const out = boundedText("Cookie: a=hhh888; b=iii999 password=jjj000");
	for (const secret of ["hhh888", "iii999", "jjj000"]) expect(out).not.toContain(secret);
});

test("public export failures inherit the redaction", () => {
	const line = publicExportFailure("task-1", new FleetError("EXPORT_FAILED", `git ssh://u:kkk111@host.example.com/r Basic ${BASIC} Cookie: a=1; b=lll222`));
	for (const secret of ["kkk111", BASIC.slice(0, 12), "lll222"]) expect(line).not.toContain(secret);
});

test.each([
	// A password with a quote or angle bracket, a slash or a space is still userinfo.
	`https://u:pa"S3CRET@h.example.com/x`,
	"https://u:pa<S3CRET@h.example.com/x",
	"https://u:pa>S3CRET@h.example.com/x",
	"postgres://u:pa/S3CRET@h.example.com/db",
	"postgres://u:pa S3CRET@h.example.com/db",
	// A cookie list whose first part has no value.
	"Cookie: flag; sid=S3CRET",
	"Set-Cookie: HttpOnly; sid=S3CRET",
	"Cookie: ; sid=S3CRET",
	// Authorization schemes and signatures.
	"Authorization: token S3CRET",
	"Authorization: ApiKey S3CRET",
	'Authorization: Digest username="u", realm="r", response="S3CRET"',
	'Digest username="u", response="S3CRET"',
	"Authorization: AWS4-HMAC-SHA256 Credential=c, SignedHeaders=host, Signature=S3CRET",
	"https://h.example/blob?sv=1&sig=S3CRET",
	// Header and environment names around a secret word.
	'{"x-api-key":"S3CRET"}',
	'{"proxy-authorization":"S3CRET"}',
	"DB_PASSWORD=S3CRET",
	"GITHUB_TOKEN=S3CRET",
	"AWS_SECRET_ACCESS_KEY=S3CRET",
	// Command lines and argument arrays.
	"curl -b sid=S3CRET https://h.example",
	'curl --cookie "sid=S3CRET" https://h.example',
	"curl -u deploy:S3CRET https://h.example",
	'["curl","-u","deploy:S3CRET"]',
	"tool --client-secret S3CRET",
	"mysql -u root -pS3CRET db",
	'["--password","S3CRET"]',
	// Structures.
	String.raw`{"body":"{\"cookie\":\"sid=S3CRET\"}"}`,
	'["Authorization","Bearer-less S3CRET","Cookie","sid=S3CRET"]',
	"cookies: {sid: S3CRET}",
	"apikey: [ 'S3CRET' ]",
])("boundedText masks: %s", (text) => {
	expect(boundedText(text)).not.toContain("S3CRET");
});

// Built at run time so no scanner reads the fixtures as credentials.
test.each([
	["glpat-", 20],
	["npm_", 36],
	["AIza", 35],
	["ASIA", 16],
] as const)("boundedText masks a bare %s token of the usual length", (prefix, length) => {
	const token = prefix + "Q7".repeat(length).slice(0, length);
	expect(boundedText(`push refused for ${token} (403)`)).toBe("push refused for [redacted] (403)");
	const short = `see ${token.slice(0, -1)} here`;
	expect(boundedText(short)).toBe(short);
	// A JSON web token glued on is still masked whole.
	expect(boundedText(`${token}eyJhbGciOiJ9.c3ludGhldGljLXBheWxvYWQ`)).toBe("[redacted]");
});

const BEGIN = (kind: string) => `-----BEGIN ${kind}-----`;
const END = (kind: string) => `-----END ${kind}-----`;
const BODY = "c3ludGhldGljLWtleS1ib2R5\nbm90LWEtcmVhbC1rZXk=";

test.each(["PRIVATE KEY", "RSA PRIVATE KEY", "EC PRIVATE KEY", "OPENSSH PRIVATE KEY", "ENCRYPTED PRIVATE KEY", "PGP PRIVATE KEY BLOCK"])(
	"boundedText masks a %s block and keeps what follows it",
	(kind) => {
		for (const before of ["load failed: ", "secret: ", "password=", "Cookie: a=b; "]) {
			const out = boundedText(`${before}${BEGIN(kind)}\n${BODY}\n${END(kind)}\nexit 1`);
			expect(out).not.toContain("c3ludGhl");
			expect(out).not.toContain("bm90LWEt");
			expect(out).toEndWith(`${END(kind)} exit 1`);
		}
	},
);

test("boundedText masks a private key inside a JSON string", () => {
	const key = JSON.stringify(`${BEGIN("PRIVATE KEY")}\n${BODY}\n${END("PRIVATE KEY")}\n`);
	expect(boundedText(`{"private_key":${key},"type":"service_account"}`)).toBe(
		String.raw`{"private_key":"-----BEGIN PRIVATE KEY-----[redacted]-----END PRIVATE KEY-----\n","type":"service_account"}`,
	);
});

// A flag or key before the block must not reach past it.
test.each(["-p ", "--token ", "password: ", "token="])("boundedText masks a value glued to a key block that follows `%s`", (before) => {
	const block = `${BEGIN("PRIVATE KEY")} c3ludGhldGlj ${END("PRIVATE KEY")}`;
	for (const after of ["password: S3CRET", "--token S3CRET", "Authorization: S3CRET"])
		expect(boundedText(`${before}${block}${after}`)).not.toContain("S3CRET");
});

test.each([
	`${BEGIN("RSA PRIVATE KEY")}\n${BODY}`,
	`${BEGIN("PRIVATE KEY")}\\n${BODY}…[900 chars truncated]`,
	`${BEGIN("PRIVATE KEY")}\n[log] ${BODY}\n${END("PRIVATE KEY")}`,
	`${BEGIN("PRIVATE KEY")} token: " ${END("PRIVATE KEY")} ${BODY}"`,
])("boundedText masks to the end of the text a key block that is cut off or not bare: %s", (block) => {
	expect(boundedText(`read ${block}`)).toBe(`read ${block.slice(0, block.indexOf("KEY-----") + 8)}[redacted]`);
});

test("boundedText leaves a public key and a certificate", () => {
	for (const kind of ["PUBLIC KEY", "CERTIFICATE"]) {
		const text = `${BEGIN(kind)} c3ludGhldGlj ${END(kind)}`;
		expect(boundedText(text)).toBe(text);
	}
});

test.each([
	"http://localhost:8080/path reported by ops@example.com",
	"git push -u origin main",
	"curl --cookie-jar jar.txt https://h.example",
	"mysql -h db.example failed",
	"max_tokens=200 next",
])("boundedText leaves diagnostics alone: %s", (text) => {
	expect(boundedText(text)).toBe(text);
});
