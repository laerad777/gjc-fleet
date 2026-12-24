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

test("boundedText keeps masking a later assignment after a cookie list", () => {
	const out = boundedText("Cookie: a=hhh888; b=iii999 password=jjj000");
	for (const secret of ["hhh888", "iii999", "jjj000"]) expect(out).not.toContain(secret);
});

test("public export failures inherit the redaction", () => {
	const line = publicExportFailure("task-1", new FleetError("EXPORT_FAILED", `git ssh://u:kkk111@host.example.com/r Basic ${BASIC} Cookie: a=1; b=lll222`));
	for (const secret of ["kkk111", BASIC.slice(0, 12), "lll222"]) expect(line).not.toContain(secret);
});
