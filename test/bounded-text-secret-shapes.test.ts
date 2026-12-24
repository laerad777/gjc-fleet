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
