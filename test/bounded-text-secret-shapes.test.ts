import { expect, test } from "bun:test";
import { boundedText } from "../src/execution";

// Synthetic credential material only.
const SECRET = "S3cr3tQ7";

test.each([
	`SECRET_KEY=${SECRET}`,
	`FLASK_SECRET_KEY=${SECRET}`,
	`DJANGO_SECRET_KEY=${SECRET}`,
	`{"secret_key":"${SECRET}"}`,
	`{"secretKey":"${SECRET}"}`,
	`{"clientSecret":"${SECRET}"}`,
	`{"SecretAccessKey":"${SECRET}"}`,
	`{"SessionToken":"${SECRET}"}`,
	`{"refreshToken":"${SECRET}"}`,
	`{"idToken":"${SECRET}"}`,
	`{"authToken":"${SECRET}"}`,
	`//registry.npmjs.org/:_authToken=${SECRET}`,
	`PGPASSWORD=${SECRET}`,
	`PASSPHRASE=${SECRET}`,
	`SSH_PASSPHRASE=${SECRET}`,
	`tool --passphrase ${SECRET} x`,
	`tool --api_key ${SECRET} x`,
	`tool --secret-key ${SECRET} x`,
	`tool -p=${SECRET} x`,
	`tool --password = ${SECRET}`,
	`X-Auth: ${SECRET}`,
	`Authorization: NTLM ${SECRET}`,
	`Authorization: Custom ${SECRET}`,
	`Proxy-Authorization: HMAC ${SECRET}`,
])("boundedText masks secret names and header forms: %s", (text) => {
	expect(boundedText(text)).not.toContain(SECRET);
});

test("boundedText masks Bearer credentials", () => {
	expect(boundedText(`Authorization: Bearer ${SECRET}`)).toContain("[redacted]");
	expect(boundedText(`Authorization: Bearer ${SECRET}`)).not.toContain(SECRET);
});

test.each([
	["stripe secret", `sk_live_${"Q7".repeat(12)}`],
	["stripe restricted", `rk_test_${"Q7".repeat(12)}`],
	["stripe webhook", `whsec_${"Q7".repeat(12)}`],
	["sendgrid", `SG.${"Q7".repeat(11)}.${"Q7".repeat(16)}`],
	["slack client", `xoxc-${"Q7".repeat(12)}`],
	["slack app", `xapp-1-${"Q7".repeat(12)}`],
	["digitalocean", `dop_v1_${"ab".repeat(32)}`],
	["vault service", `hvs.${"Q7".repeat(12)}`],
	["google oauth", `ya29.${"Q7".repeat(12)}`],
	["pypi", `pypi-${"Q7".repeat(25)}`],
	["mailgun", `key-${"Q7".repeat(16)}`],
	["twilio", `SK${"ab".repeat(16)}`],
] as const)("boundedText masks a realistic %s token", (_name, token) => {
	const out = boundedText(`push refused for ${token} (403)`);
	expect(out).not.toContain(token.slice(-8));
	expect(out).toContain("[redacted]");
});

test("boundedText masks a Telegram bot token", () => {
	const token = `123456789:AA${"Q7".repeat(15)}`;
	expect(boundedText(`bot ${token} refused`)).not.toContain(token.slice(-8));
});

test.each([
	[`setx GITHUB_TOKEN "${SECRET}"`, SECRET],
	[`aws configure set aws_secret_access_key ${SECRET} --profile x`, "S3cr3tQ7"],
	[`aws --profile x configure set aws_secret_access_key ${SECRET}`, "S3cr3tQ7"],
	[`aws --profile=x --no-verify-ssl configure set aws_secret_access_key ${SECRET}`, "S3cr3tQ7"],
	[`SSHPASS=${SECRET} sshpass -e ssh host`, "S3cr3tQ7"],
	[`openssl rsa -passin pass:${SECRET}`, "pass:"],
	[`openssl rsa -passout pass:${SECRET}`, "pass:"],
	[`sshpass -p${SECRET} ssh host`, "S3cr3tQ7"],
	[`curl --oauth2-bearer ${SECRET} https://h.example`, "S3cr3tQ7"],
	[`<server><password>${SECRET}</password></server>`, "S3cr3tQ7"],
	[`https://h.example/?X-Amz-Credential=${SECRET}&ok=1`, "S3cr3tQ7"],
])("boundedText masks command and serialization shape: %s", (text, secret) => {
	expect(boundedText(text)).not.toContain(secret);
});

test("boundedText masks Docker config and bare auth base64 credentials", () => {
	const base64 = Buffer.from(`user:${SECRET}`).toString("base64");
	for (const text of [`{"auth":"${base64}"}`, `auth: ${base64}`])
		expect(boundedText(text)).not.toContain(base64);
	const longCredentials = Buffer.from(`user:${"p".repeat(300)}${SECRET}`).toString("base64");
	expect(boundedText(`{"auth":"${longCredentials}"}`)).not.toContain(longCredentials);
});

test.each([
	[`curl -H "Authorization: NTLM ${SECRET}" https://h.example`],
	[`curl -H 'Authorization: Custom ${SECRET}' https://h.example`],
	[`"Authorization: HMAC ${SECRET}"`],
	[`{"msg":"Authorization: Custom ${SECRET}","level":"info"}`],
	[`{"msg":"Authorization: NTLM ${SECRET}","level":"info"}`],
])("boundedText masks a quoted Authorization header: %s", (text) => {
	expect(boundedText(text)).not.toContain(SECRET);
});

test("boundedText keeps fields after a quoted Authorization header", () => {
	const out = boundedText(`{"msg":"Authorization: NTLM ${SECRET}","level":"info"}`);
	expect(out).not.toContain(SECRET);
	expect(out).toContain('"level":"info"');
});

test.each([
	[`<password><![CDATA[${SECRET}]]></password>`],
	[`<password><![CDATA[x</password>${SECRET}]]></password>`],
	[`<password><!-- note -->${SECRET}</password>`],
	[`<password><value>${SECRET}</value></password>`],
])("boundedText masks an XML secret element with markup in its value: %s", (text) => {
	expect(boundedText(text)).not.toContain(SECRET);
});

test("boundedText masks a long XML secret element value", () => {
	const text = `<password>${"x".repeat(5000)}${SECRET}</password>`;
	expect(boundedText(text, 8000)).not.toContain(SECRET);
});

test.each([
	"max_tokens=200 next",
	"git push -u origin main",
	"http://localhost:8080/path reported by ops@example.com",
	"tokenizer=bert-base-uncased loaded",
	"secretary: available",
	"The auth flow failed; retry",
	'{"auth":"enabled"}',
	"client-side rendering failed",
	"key-value pair missing",
	"passwordless login enabled",
	"pypi-client package",
	"SG.abc.def note",
	"key-short value",
	"authorization failed to connect",
	"task_test_abcdef",
	"risk_live_abcdef",
	`bipypi-${"Q7".repeat(20)}`,
	"MSG.abcdef.ghijkl",
	"my-hvs.abcdef123456",
	"monkey-0123456789abcdef0123456789abcdef",
	"DISK0123456789abcdef0123456789abcdef",
	"sshpass: command not found",
	"aws s3 ls",
])("boundedText leaves ordinary text alone: %s", (text) => {
	expect(boundedText(text)).toBe(text);
});

test("boundedText masks an unclosed XML secret only to the end of its line", () => {
	const out = boundedText(`<password>${SECRET}mK4p\nERROR exit=2 path=/tmp/a.ts:10`);
	expect(out).not.toContain(`${SECRET}mK4p`);
	expect(out).toBe("<password>[redacted] ERROR exit=2 path=/tmp/a.ts:10");
});

test("boundedText masks an unclosed XML secret on the next line, including a long cut-off value", () => {
	expect(boundedText(`<password>\n${SECRET}`)).toBe("<password>[redacted]");
	const long = `<password>\n${"x".repeat(2000)}${SECRET}`;
	const out = boundedText(long);
	expect(out).not.toContain(SECRET);
	expect(out).not.toContain("xxx");
	expect(out).toBe("<password>[redacted]");
});

test("boundedText masks a closed XML secret element whose value spans lines", () => {
	const out = boundedText(`<password>\n${SECRET}\n</password>`);
	expect(out).not.toContain(SECRET);
	expect(out).toBe("<password>[redacted]</password>");
	expect(boundedText("<password></password>")).toBe("<password></password>");
});

test.each([
	["비밀번호", "="],
	["비밀번호", ": "],
	["비밀번호", " = "],
	["암호", "="],
	["암호", ": "],
	["패스워드", "="],
	["토큰", ": "],
	["인증키", "="],
])("boundedText masks a Korean secret key assignment: %s%s", (key, sep) => {
	const out = boundedText(`${key}${sep}${SECRET}`);
	expect(out).not.toContain(SECRET);
	expect(out).toBe(`${key}${sep}[redacted]`);
});

test("boundedText masks a Korean secret key inside a sentence and keeps the rest", () => {
	const out = boundedText(`오류: 비밀번호=${SECRET} 실패`);
	expect(out).not.toContain(SECRET);
	expect(out).toBe("오류: 비밀번호=[redacted] 실패");
	const json = boundedText(`{"비밀번호":"${SECRET}"}`);
	expect(json).not.toContain(SECRET);
	expect(json).toBe('{"비밀번호":"[redacted]"}');
	const escaped = boundedText(`{"body":"{\\"비밀번호\\":\\"${SECRET}\\"}"}`);
	expect(escaped).not.toContain(SECRET);
	const python = boundedText(`{'비밀번호': '${SECRET}', 'ok': 1}`);
	expect(python).not.toContain(SECRET);
	expect(python).toBe("{'비밀번호': [redacted] 'ok': 1}");
});

test.each([
	"비밀번호를 잊어버렸습니다",
	"비밀번호가 일치하지 않습니다",
	"토큰이 만료되었습니다",
	"암호를 입력하세요",
	"패스워드 변경 완료",
	"인증키가 없습니다",
	"안내: 비밀번호는 abc 입니다",
])("boundedText leaves an ordinary Korean sentence alone: %s", (text) => {
	expect(boundedText(text)).toBe(text);
});

test.each([
	`<secret>AAAA1111\n${SECRET}`,
	`<secret>\nAAAA1111\n${SECRET}\nZz9kLm4P==`,
	`<password><!-- note -->\n${SECRET}`,
	`<password>\n<![CDATA[\n${SECRET}\n]]>`,
	`<password>\n  <value>\n    ${SECRET}\n  </value>`,
	`<secret>\n<password>\n${SECRET}`,
	`<password>\nAAAA\n${SECRET}\n</passwd>`,
])("boundedText masks an unclosed XML secret wrapped over one-word lines: %s", (text) => {
	const out = boundedText(`${text}\nERROR exit=2 path=/tmp/a.ts:10`);
	expect(out).not.toContain(SECRET);
	expect(out).toEndWith(" ERROR exit=2 path=/tmp/a.ts:10");
});

test.each([
	`비밀번호：${SECRET}`,
	`토큰＝${SECRET}`,
	`${"비밀번호: ".normalize("NFD")}${SECRET}`,
	`${'{"암호":"'.normalize("NFD")}${SECRET}"}`,
	`비밀 번호: ${SECRET}`,
	`접속키=${SECRET}`,
	`비밀키=${SECRET}`,
	`인증번호: ${SECRET}`,
	`{"임시비밀번호":"${SECRET}"}`,
	`{"관리자 비밀번호":"${SECRET}"}`,
	`{"body":"{\\"새비밀번호\\":\\"${SECRET}\\"}"}`,
])("boundedText masks further Korean key forms: %s", (text) => {
	expect(boundedText(text)).not.toContain(SECRET);
});

test.each([
	'"잘못된 암호": 다시 시도하세요',
	'{"입력 토큰": 1234, "출력 토큰": 567}',
])("boundedText leaves a longer Korean label without a quoted value alone: %s", (text) => {
	expect(boundedText(text)).toBe(text);
});

test.each(["\u00a0", "\u3000", "\u200b"])("boundedText treats %j after an unclosed secret tag as blank", (blank) => {
	expect(boundedText(`<password>${blank}\n${SECRET}`)).not.toContain(SECRET);
});

test.each([
	`<password>x <!--\n<password>\nmy pass ${SECRET} end\n</password>\n-->`,
	`<secret>AAAA\n<password\n  type="x">\nmy pass ${SECRET}`,
	`<secret>AAAA\nCookie:\nsid=${SECRET}; a=b`,
	`<secret>AAAA\npassword=\n"my ${SECRET}"`,
	`<secret>AAAA\n--password\n"my ${SECRET}"`,
])("boundedText does not let a wrapped value swallow the next secret's label: %s", (text) => {
	expect(boundedText(text)).not.toContain(SECRET);
});

test("boundedText keeps the text after a quoted Korean label that has no quoted value", () => {
	const out = boundedText(`필수 입력 "암호": ${SECRET}\nERROR exit=2 path=/tmp/a.ts:10`);
	expect(out).not.toContain(SECRET);
	expect(out).toEndWith(" ERROR exit=2 path=/tmp/a.ts:10");
});

test.each([
	["비번", ": "],
	["비번", "="],
	["시크릿", ": "],
	["시크릿", "="],
	["액세스 키", ": "],
	["액세스 키", "="],
	["API 키", ": "],
	["API 키", "="],
	["암호키", ": "],
	["암호키", "="],
	["암호화 키", ": "],
	["암호화 키", "="],
	["PIN번호", ": "],
	["PIN번호", "="],
	["api 키", "="],
	["pin번호", ": "],
])("boundedText masks an added Korean secret label when a colon or equals follows: %s%s", (key, sep) => {
	const out = boundedText(`${key}${sep}${SECRET}`);
	expect(out).not.toContain(SECRET);
	expect(out).toBe(`${key}${sep}[redacted]`);
});

test.each([
	`비밀번호(임시): ${SECRET}`,
	`비밀번호[임시]: ${SECRET}`,
	`**비밀번호**: ${SECRET}`,
	`__비밀번호__=${SECRET}`,
	`[비밀번호]: ${SECRET}`,
	`(비밀번호)=${SECRET}`,
	`**비밀번호(임시)**: ${SECRET}`,
	`{"**비밀번호**":"${SECRET}"}`,
	`{"비밀번호(임시)":"${SECRET}"}`,
	`{"API 키":"${SECRET}"}`,
])("boundedText masks a bracket or bold marked 비밀번호 and quoted Korean labels: %s", (text) => {
	expect(boundedText(text)).not.toContain(SECRET);
});

test.each([
	"비번을 잊어버렸습니다",
	"시크릿 모드로 열었습니다",
	"액세스 키가 만료되었습니다",
	"API 키를 발급했습니다",
	"암호키가 없습니다",
	"암호화 키를 교체하세요",
	"PIN번호가 일치하지 않습니다",
	"**비밀번호**를 잊어버렸습니다",
	"비밀번호(임시) 문자를 받지 못했습니다",
	`비번 ${SECRET}`,
	`시크릿 ${SECRET}`,
	`API 키 ${SECRET}`,
	`비밀번호 ${SECRET}`,
	`비번은 ${SECRET}`,
	`시크릿은 ${SECRET}`,
	`PIN번호는 ${SECRET}`,
	`비밀번호는 ${SECRET}`,
])("boundedText leaves an ordinary sentence or blank/particle form alone: %s", (text) => {
	expect(boundedText(text)).toBe(text);
});

test.each(["암호", "비밀번호", "토큰"])("boundedText does not take the following line after a line-ending Korean key: %s", (key) => {
	const next = "ERROR exit=2 path=/tmp/a.ts:10";
	const out = boundedText(`${key}:\n${next}`);
	expect(out).toBe(`${key}: ${next}`);
	expect(boundedText(`${key}:  \n${next}`)).toBe(`${key}: ${next}`);
});

test.each([
	[`암호:\n비밀번호: ${SECRET}`, `암호: 비밀번호: [redacted]`],
	[`암호:\nToken: ${SECRET}`, `암호: Token: [redacted]`],
	[`암호:\n"비밀번호": ${SECRET}`, `암호: "비밀번호": "[redacted]"`],
	[`"암호":\nERROR exit=2`, `"암호": ERROR exit=2`],
	[`"암호":\n"비밀번호": ${SECRET}`, `"암호": "비밀번호": "[redacted]"`],
])("boundedText keeps the next line's label after a line-ending Korean key: %s", (text, expected) => {
	const out = boundedText(text);
	expect(out).toBe(expected);
});

test("boundedText still masks a quoted value on the next line of a line-ending Korean key", () => {
	const out = boundedText(`암호:\n"my ${SECRET}"`);
	expect(out).not.toContain(SECRET);
	expect(out).toBe("암호: [redacted]");
});

test.each([
	["LF", `비밀번호:\n${SECRET}\nERROR exit=2`, "비밀번호: [redacted] ERROR exit=2"],
	["CRLF", `비밀번호:\r\n${SECRET}\r\nERROR exit=2`, "비밀번호: [redacted] ERROR exit=2"],
	["blank line between", `비밀번호:\n\n${SECRET}`, "비밀번호: [redacted]"],
	["value at the end of the text", `비밀번호:\n${SECRET}`, "비밀번호: [redacted]"],
])("boundedText masks a one-word value on the line after a line-ending Korean key (%s)", (_label, text, expected) => {
	expect(boundedText(text)).toBe(expected);
});

test.each(["ERROR", "WARN", "INFO", "DEBUG", "TRACE", "FATAL"])(
	"boundedText leaves a bare log level after a line-ending Korean key: %s",
	(level) => {
		expect(boundedText(`비밀번호:\n${level}`)).toBe(`비밀번호: ${level}`);
	},
);

test("boundedText leaves a multi-word line after a line-ending Korean key", () => {
	expect(boundedText("비밀번호:\nERROR exit=2")).toBe("비밀번호: ERROR exit=2");
});

test.each([
	[
		"escaped Korean key nested in a JSON string value",
		`{"body":"{\\"\\ube44\\ubc00\\ubc88\\ud638\\":\\"${SECRET}\\"}"}`,
	],
	[
		"Python json.dumps default nested JSON",
		`{"body": "{\\"\\\\ube44\\\\ubc00\\\\ubc88\\\\ud638\\": \\"${SECRET}\\"}"}`,
	],
	[
		"doubly nested escaped JSON",
		`{"body": "{\\"inner\\": \\"{\\\\\\"\\\\\\\\ube44\\\\\\\\ubc00\\\\\\\\ubc88\\\\\\\\ud638\\\\\\":\\\\\\"${SECRET}\\\\\\"\\"}"}`,
	],
	[
		"truncated outer JSON string",
		`{"body":"{\\"\\ube44\\ubc00\\ubc88\\ud638\\":\\"${SECRET}`,
	],
	[
		"truncated embedded JSON object",
		`{"body":"{\\"\\ube44\\ubc00\\ubc88\\ud638\\":\\"${SECRET}\\"}`,
	],
	[
		"invalid embedded JSON with trailing items",
		`{"body":"{\\"\\ube44\\ubc00\\ubc88\\ud638\\":\\"${SECRET}\\",,}"}`,
	],
	[
		"invalid embedded JSON with an unquoted value",
		`{"body":"{\\"\\ube44\\ubc00\\ubc88\\ud638\\":${SECRET}}"}`,
	],
	[
		"invalid escape after the embedded value",
		`{"body":"{\\"\\ube44\\ubc00\\ubc88\\ud638\\":\\"${SECRET}\\"\\q}"}`,
	],
])("boundedText masks an escaped nested Korean secret: %s", (_name, text) => {
	const out = boundedText(text);
	expect(out).not.toContain(SECRET);
	expect(out).toContain("[redacted]");
});

test.each([
	`{"body":"{\\"ok\\":\\"hello\\"}"}`,
	`{"body":"{not json \\"\\ube44\\ubc00\\ubc88\\ud638\\" x}"}`,
	`{"msg":"He said \\"hello\\" to me"}`,
	`{"body":"{\\"ok\\":\\"hello\\"`,
])("boundedText leaves secret-free nested JSON byte-identical: %s", (text) => {
	expect(boundedText(text)).toBe(text);
});

const dumps = (value: unknown): string =>
	JSON.stringify(value).replace(/[^\x00-\x7f]/g, (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));

test.each([
	["array of JSON strings", dumps([dumps({ 비밀번호: SECRET })])],
	["array under a key", dumps({ rows: ["x", dumps({ 비밀번호: SECRET })] })],
	["a JSON string by itself", dumps(dumps({ 비밀번호: SECRET }))],
	["prose with a colon", dumps({ text: `비밀번호: ${SECRET}` })],
	["prose with an equals sign", dumps({ text: `say "hi" 비밀번호=${SECRET}` })],
	["a Python dict in a string", dumps({ text: `{'비밀번호': '${SECRET}'}` })],
	["NFD prose with a colon", dumps({ text: `${"비밀번호".normalize("NFD")}: ${SECRET}` })],
	["NFD Python dict in a string", dumps({ text: `{'${"비밀번호".normalize("NFD")}': '${SECRET}'}` })],
])("boundedText masks a \\u-escaped Korean label outside a JSON key: %s", (_name, text) => {
	const out = boundedText(text);
	expect(out).not.toContain(SECRET);
	expect(out).toContain("[redacted]");
});

test("boundedText keeps escaped Korean without a secret byte-identical", () => {
	const text = dumps({ rows: [dumps({ 이름: "홍길동", 상태: "완료" })], text: "배송 완료: 3건" });
	expect(boundedText(text)).toBe(text);
});

test("boundedText keeps escaped NFD Korean without a secret byte-identical", () => {
	const text = dumps({ text: "상태: 완료".normalize("NFD"), note: "홍길동".normalize("NFD") });
	expect(boundedText(text)).toBe(text);
});

test("boundedText takes linear time on a long run of backslashes", () => {
	const start = performance.now();
	boundedText("\\".repeat(200_000));
	expect(performance.now() - start).toBeLessThan(500);
});

test("boundedText masks a readable-pass tail even when it absorbs an earlier marker", () => {
	// First pass masks the token; the readable pass masks the whole quoted value, so the marker count
	// is unchanged and only comparing the readable form keeps the tail hidden.
	const text = dumps({ text: `비밀번호="ghp_${"AB".repeat(6)},${SECRET}"` });
	const out = boundedText(text);
	expect(out).not.toContain(SECRET);
	expect(out).toContain("[redacted]");
});
