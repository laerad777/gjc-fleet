import { expect, test } from "bun:test";
import { FleetError } from "../src/core";
import { publicExportFailure } from "../src/result-export";

test("publicExportFailure redacts a pwd= assignment like password=/passwd=", () => {
	const line = publicExportFailure(
		"task-1",
		new FleetError("EXPORT_REQUIRED_MISSING", "Required deliverable missing: db cfg pwd=hunter2-secret end"),
	);
	const json = JSON.parse(line) as { ok: false; error: string };
	expect(json.error).toContain("pwd=[redacted]");
	expect(json.error).not.toContain("hunter2");
});

test("publicExportFailure redacts JSON pwd keys and keeps pwd paths/text", () => {
	const line = publicExportFailure(
		"task-1",
		new FleetError("EXPORT_REQUIRED_MISSING", 'cfg {"pwd":"hunter2-secret"} ran pwd: /srv/a/pwdfile cwd=/x'),
	);
	const json = JSON.parse(line) as { ok: false; error: string };
	expect(json.error).not.toContain("hunter2");
	expect(json.error).toContain('"pwd":"[redacted]"');
	expect(json.error).toContain("pwd: /srv/a/pwdfile cwd=/x");
});

const failure = (message: string): string =>
	(JSON.parse(publicExportFailure("task-1", new FleetError("EXPORT_REQUIRED_MISSING", message))) as { error: string }).error;

test("publicExportFailure masks a whole JSON pwd array or object value", () => {
	const arr = failure('cfg {"pwd":["alpha-leak","beta-leak"],"ok":1} end');
	expect(arr).not.toContain("leak");
	expect(arr).toContain('"pwd":"[redacted]"');
	expect(arr).toContain('"ok":1');
	const obj = failure('cfg {"pwd":{"a":"gamma-leak","b":["delta-leak"]}} end');
	expect(obj).not.toContain("leak");
	expect(obj).toContain("end");
});

test("publicExportFailure keeps masking password=/passwd= (quoted and bare) next to pwd=", () => {
	const text = failure("a password=\"two words-leak\" b passwd='x y-leak' c password=bare-leak d pwd=pw-leak e");
	expect(text).not.toContain("leak");
	expect(text).toContain('password=[redacted]');
	expect(text).toContain("passwd=[redacted]");
	expect(text).toContain("pwd=[redacted]");
	const inside = failure('x password="has pwd=inner-leak and more-leak" y');
	expect(inside).not.toContain("leak");
});

test("publicExportFailure masks the tail after a closing bracket in pwd=[...]tail", () => {
	const text = failure("a pwd=[prefix]hunter2-secret b pwd={x}tail-leak c pwd=[a,b] d");
	expect(text).not.toContain("hunter2");
	expect(text).not.toContain("leak");
	expect(text).toContain(" b ");
	expect(text).toContain(" d");
});

test("publicExportFailure skips a quoted string in the tail after pwd=[...] as one unit", () => {
	const quoted = failure('a pwd=[]pwd="first hunter2-secret" z');
	expect(quoted).not.toContain("hunter2");
	expect(quoted).not.toContain("first");
	const bare = failure("a pwd=[prefix]hunter2-secret b");
	expect(bare).toBe("a pwd=[redacted] b");
});

test("publicExportFailure masks a later pwd value after a bracketed pwd value and its closing quote", () => {
	const text = failure('detail="pwd=[x]" pwd="first hunter2-secret" z');
	expect(text).not.toContain("hunter2");
	expect(text).not.toContain("first");
	expect(text).toContain(" z");
	const quotedTail = failure('a pwd=[]pwd="first hunter2-secret" z');
	expect(quotedTail).not.toContain("hunter2");
	expect(quotedTail).toContain(" z");
	expect(failure("a pwd=[prefix]hunter2-secret b")).toBe("a pwd=[redacted] b");
	expect(failure("a pwd={x}tail-leak pwd=[y]more-leak b")).not.toContain("leak");
});

test("publicExportFailure masks the unquoted tail after the closing quote in pwd=\"...\"tail", () => {
	const text = failure('cmd pwd="prefix"hunter2-secret end');
	expect(text).toContain("pwd=[redacted]");
	expect(text).not.toContain("hunter2");
	expect(text).toContain(" end");
	const single = failure("cmd pwd='prefix'hunter2-secret end");
	expect(single).not.toContain("hunter2");
});

test("publicExportFailure keeps nested JSON pwd values masked without eating sibling keys", () => {
	const text = failure('cfg {"pwd":{"a":["x"],"b":"hunter2-secret"}} tail');
	expect(text).not.toContain("hunter2");
	expect(text).toContain('"pwd":"[redacted]"');
	expect(text).toContain(" tail");
});

test("publicExportFailure keeps the length cap and truncation notice when masking crosses the cap", () => {
	const message = "x".repeat(1000) + ' pwd="' + "hunter2-" + "s".repeat(200) + '" ' + "y".repeat(600);
	const text = failure(message);
	expect(text).not.toContain("hunter2");
	expect(text).toContain("pwd=[redacted]");
	expect(text).toContain("chars truncated]");
	expect(text.length).toBeLessThanOrEqual(1024 + 32);
});

test("publicExportFailure masks two consecutive quoted pwd values with no delimiter between them", () => {
	const text = failure('cfg pwd="first"pwd="second part-leak" end');
	expect(text).not.toContain("leak");
	expect(text).not.toContain("second");
	expect(text).toContain(" end");
	const single = failure("cfg pwd='a'pwd='b c-leak' end");
	expect(single).not.toContain("leak");
});

test("publicExportFailure masks a quoted pwd value that follows an empty pwd= assignment", () => {
	const text = failure('cfg pwd= pwd="first hunter2-secret" end');
	expect(text).not.toContain("hunter2");
	expect(text).not.toContain("first");
	expect(text).toContain(" end");
	expect(failure("cfg pwd=  pwd='a b-leak' end")).not.toContain("leak");
});

test("publicExportFailure keeps the closing quote of an enclosing password= value around a pwd= entry", () => {
	const text = failure('cfg password="alpha-leak beta-leak pwd=gamma-leak" after-text end');
	expect(text).not.toContain("leak");
	expect(text).toContain("after-text end");
	const single = failure("cfg passwd='one-leak two-leak pwd=three-leak' after-text end");
	expect(single).not.toContain("leak");
	expect(single).toContain("after-text end");
});

test("publicExportFailure keeps text after an empty pwd= inside an enclosing quoted secret value", () => {
	const text = failure('cfg password="alpha-leak pwd=" after-text end');
	expect(text).not.toContain("leak");
	expect(text).toContain("after-text end");
	const single = failure("cfg passwd='one-leak pwd=' after-text end");
	expect(single).not.toContain("leak");
	expect(single).toContain("after-text end");
	const bracket = failure('cfg password="x-leak pwd=[a, b" after-text end');
	expect(bracket).not.toContain("leak");
	expect(bracket).toContain("after-text end");
});

test("publicExportFailure masks a pwd= entry inside a quoted --password flag value without losing later text", () => {
	const text = failure('run --password "one-A7 two-B8 pwd=three-C9" end');
	expect(text).not.toContain("A7");
	expect(text).not.toContain("B8");
	expect(text).not.toContain("C9");
	expect(text).toContain("end");
	expect(failure("run -p 'x-leak y-leak pwd=' end")).not.toContain("leak");
});

test("publicExportFailure does not let a pwd= value eat the @ of URL userinfo", () => {
	const text = failure("db https://alice:alpha9-pwd=beta9@db.example.invalid/path end");
	expect(text).not.toContain("alice");
	expect(text).not.toContain("alpha9");
	expect(text).not.toContain("beta9");
	expect(text).toContain("db.example.invalid/path end");
	expect(failure("a pwd=hunter2-secret end")).toContain("pwd=[redacted] end");
});
