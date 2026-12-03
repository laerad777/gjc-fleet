import { expect, test } from "bun:test";
import { FleetError } from "../src/core";
import { publicExportFailure } from "../src/result-export";

const failure = (message: string): string =>
	(JSON.parse(publicExportFailure("task-1", new FleetError("EXPORT_REQUIRED_MISSING", message))) as { error: string }).error;

test("publicExportFailure redacts a pwd= assignment like password=/passwd=", () => {
	const text = failure("Required deliverable missing: db cfg pwd=hunter2-secret end");
	expect(text).not.toContain("hunter2");
	expect(text).toContain("[redacted] end");
});

test("publicExportFailure redacts JSON pwd keys and keeps pwd paths/text", () => {
	const text = failure('cfg {"pwd":"hunter2-secret"} ran pwd: /srv/a/pwdfile cwd=/x');
	expect(text).not.toContain("hunter2");
	expect(text).toContain("pwd: /srv/a/pwdfile cwd=/x");
});

test("publicExportFailure masks the entire quoted value of a password= nested inside pwd= (review finding)", () => {
	const text = failure('Required deliverable missing: db cfg pwd=password="first hunter2-secret" end');
	expect(text).not.toContain("hunter2");
	expect(text).not.toContain("first");
	expect(text).toContain("password=[redacted]");
	expect(text).toContain(" end");
});

// `pwd` goes through exactly the machinery that handles `password`, in every shape boundedText knows
// (quoted, bare, JSON containers, URLs, flags, Bearer, enclosing quoted values). A gap there is a gap for both.
const SHAPES = [
	"a pwd=bare-leak b",
	'a pwd="two words-leak" b',
	"a pwd='x y-leak' b",
	'a pwd = "spaced-leak" b',
	"a pwd=Bearer abc123-leak b",
	'cfg {"pwd":"quoted-leak","ok":1} end',
	'cfg {"pwd":["alpha-leak","beta-leak"],"ok":1} end',
	'cfg {"pwd":{"a":"gamma-leak","b":["delta-leak"]}} tail',
	'cfg password="alpha-leak beta-leak pwd=gamma-leak" after-text end',
	"cfg passwd='one-leak two-leak pwd=three-leak' after-text end",
	'cfg password="alpha-leak pwd=" after-text end',
	'cfg pwd="first"pwd="second-leak" end',
	'a pwd=password="first hunter2-leak" b',
	'a pwd=foo="bar"baz-leak b',
	"a pwd=hunter2-leak,extra-leak b",
	'a pwd=x,token:"abc-leak def" end',
	"a pwd=x,token = abc-leak end",
	'a pwd="abc-leak"def-leak end',
	'a pwd=x,"token" = abc-leak end',
	'cfg "pwd" = abc-leak end',
	"cfg 'pwd' = abc-leak end",
	"a pwd=foo='bar baz-leak' b",
	'cfg --password "one-leak two-leak pwd=three-leak" end',
	"cfg https://alice:alpha9-leak@db.example.invalid/path pwd=z-leak end",
	"cfg https://alice:alpha9-pwd=leak@db.example.invalid/path end",
];
for (const shape of SHAPES) {
	test(`publicExportFailure treats pwd exactly like password: ${shape}`, () => {
		expect(failure(shape)).toBe(failure(shape.replace(/\bpwd\b/g, "password")));
	});
}

test("publicExportFailure keeps fragments after a nested close quote inside the value (review finding)", () => {
	const text = failure('cfg password=foo="bar"baz-leak end');
	expect(text).not.toContain("baz-leak");
	expect(text).toContain("password=[redacted] end");
	const multi = failure('cfg password=foo="b c"tail1-leak="d e"tail2-leak end');
	expect(multi).not.toContain("tail1-leak");
	expect(multi).not.toContain("tail2-leak");
	expect(multi).not.toContain("d e");
	expect(multi).toContain("password=[redacted] end");
});

test("publicExportFailure keeps commas inside an unquoted secret value (review finding)", () => {
	const text = failure("cfg password=hunter2-leak,extra-leak end");
	expect(text).not.toContain("hunter2");
	expect(text).not.toContain("extra-leak");
	expect(text).toContain("password=[redacted] end");
	const prose = failure("cfg password=hunter2-leak, which rotated yesterday");
	expect(prose).not.toContain("hunter2");
	expect(prose).toContain(" which rotated yesterday");
});

test("publicExportFailure masks a colon-separated key quoted value after a comma (review finding)", () => {
	const text = failure('cfg password=x,token:"abc-leak def" end');
	expect(text).not.toContain("abc-leak");
	expect(text).not.toContain("def");
	expect(text).toContain("password=[redacted],token:[redacted] end");
});

test("publicExportFailure masks a comma-following assignment independently (review finding)", () => {
	const spaced = failure("cfg password=a,token = hunter2-leak end");
	expect(spaced).not.toContain("hunter2");
	expect(spaced).toContain("token = [redacted]");
	const tight = failure("cfg password=a,token=hunter2-leak end");
	expect(tight).not.toContain("hunter2");
	expect(tight).toContain("token=[redacted]");
});

test("publicExportFailure keeps suffix text after a closed quoted value inside the redaction (review finding)", () => {
	const text = failure('cfg password="abc-leak"def-leak end');
	expect(text).not.toContain("abc-leak");
	expect(text).not.toContain("def-leak");
	expect(text).toContain("password=[redacted] end");
});

test("publicExportFailure masks quote-wrapped pwd assignments, standalone and after a comma (review finding)", () => {
	const standalone = failure('cfg "pwd" = hunter2-leak end');
	expect(standalone).not.toContain("hunter2");
	expect(standalone).toContain('"password" = [redacted]');
	const singleQuoted = failure("cfg 'pwd' = hunter2-leak end");
	expect(singleQuoted).not.toContain("hunter2");
	expect(singleQuoted).toContain("'password' = [redacted]");
	const afterComma = failure('cfg token=a,"pwd" = hunter2-leak end');
	expect(afterComma).not.toContain("hunter2");
	expect(afterComma).toContain('"password" = [redacted]');
	const longerIdentifier = failure('cfg "xpwd" = kept-text end');
	expect(longerIdentifier).toContain("kept-text");
});

test("publicExportFailure aliases pwd across newline and carriage return before = (review finding)", () => {
	const newline = failure("cfg pwd\n= hunter2-leak end");
	expect(newline).not.toContain("hunter2");
	const carriageReturn = failure("cfg pwd\r\n= hunter2-leak end");
	expect(carriageReturn).not.toContain("hunter2");
	const quotedNewline = failure('cfg "pwd"\n= hunter2-leak end');
	expect(quotedNewline).not.toContain("hunter2");
});

test("publicExportFailure masks a quote-wrapped key assignment after a comma (review finding)", () => {
	const text = failure('cfg password=a,"token" = hunter2-leak end');
	expect(text).not.toContain("hunter2");
	expect(text).toContain('"token" = [redacted]');
	expect(text).toContain("password=[redacted],");
});

test("publicExportFailure scans long values with repeated quoted fragments in one pass (review finding)", () => {
	const big = "cfg password=" + 'x=""'.repeat(20000) + "leak end";
	const text = failure(big);
	expect(text).not.toContain("leak");
	expect(text).toContain("password=[redacted]");
});

test("publicExportFailure masks pwd values that password= masks, and keeps surrounding text", () => {
	for (const shape of [
		'a pwd="two words-leak" b',
		'a pwd=password="first hunter2-leak" b',
		"a pwd=foo='bar baz-leak' b",
		"a pwd=Bearer abc123-leak b",
		'cfg {"pwd":["alpha-leak","beta-leak"],"ok":1} end',
		'cfg password="alpha-leak pwd=" after-text end',
		'cfg --password "one-leak two-leak pwd=three-leak" end',
		"cfg https://alice:alpha9-pwd=leak@db.example.invalid/path end",
	]) {
		expect(failure(shape)).not.toContain("leak");
	}
	expect(failure('cfg password="alpha-leak pwd=" after-text end')).toContain("after-text end");
	expect(failure('cfg {"pwd":["alpha-leak","beta-leak"],"ok":1} end')).toContain('"ok":1');
	expect(failure("a pwd=hunter2-secret end")).toContain("[redacted] end");
});

test("publicExportFailure masks a JSON pwd key written with escapes the same as password", () => {
	const escaped = String.raw`cfg {"p\u0077d":"escaped-leak","ok":1} end`;
	expect(failure(escaped)).toBe(failure(String.raw`cfg {"p\u0061ssword":"escaped-leak","ok":1} end`));
});

test("publicExportFailure does not touch cwd=, pwdfile or pwd: paths", () => {
	expect(failure("run pwd: /srv/a cwd=/x pwdfile=/y mypwd=z")).toBe("run pwd: /srv/a cwd=/x pwdfile=/y mypwd=z");
});

test("publicExportFailure keeps the length cap and truncation notice when pwd is masked", () => {
	const text = failure("x".repeat(1000) + ' pwd="' + "hunter2-" + "s".repeat(200) + '" ' + "y".repeat(600));
	expect(text).not.toContain("hunter2");
	expect(text).toContain("chars truncated]");
	expect(text.length).toBeLessThanOrEqual(1024 + 32);
});
