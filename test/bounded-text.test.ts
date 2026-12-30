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

test("boundedText masks Basic credentials in authorization assignments", () => {
	expect(boundedText("Authorization: Basic dXNlcjpzZWNyZXQ= tail")).toBe("Authorization: [redacted] tail");
	expect(boundedText(`{'authorization': bAsIc dXNlcjpzZWNyZXQ=, 'ok': 1}`)).not.toContain("dXNlcjpzZWNyZXQ");
	expect(boundedText("Basic explanation")).toBe("Basic explanation");
});

test("boundedText masks assignment containers through the matching closing bracket", () => {
	expect(boundedText(`{'cookie': ['one', 'sensitive-second-value'], 'ok': 1}`)).toBe("{'cookie': [redacted], 'ok': 1}");
	expect(boundedText(`{cookie: {nested: ['one\\' ]', 'sensitive-second-value']}, ok: 1}`)).toBe("{cookie: [redacted], ok: 1}");
	expect(boundedText(`cookie=['one', {nested: 'unclosed'} tail`)).toBe("cookie=[redacted]");
	expect(boundedText(`cookie=['one']sensitive-suffix tail`)).toBe("cookie=[redacted] tail");
	expect(boundedText(`cookie=['${"\\\\".repeat(130)}', 'secret'] tail`)).toBe("cookie=[redacted]");
});

test("boundedText scans a 40k-unit no-dot JWT prefix run only once", () => {
	const noise = "eyJ".repeat(40_000);
	const jwt = "eyJhbGciOiJIUzI1NiJ9.payload.signature";
	const input = `${noise} ${jwt};${jwt}`;
	const start = performance.now();
	expect(boundedText(input, input.length)).toBe(`${noise} [redacted];[redacted]`);
	expect(performance.now() - start).toBeLessThan(250);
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
	const flooded = boundedText(flood + ' {"password":"should-mask","ok":1}', flood.length + 100);
	expect(performance.now() - floodStart).toBeLessThan(250);
	expect(flooded).toBe(flood + ' {"password":"[redacted]","ok":1}');

	const closedNoise = Array.from({ length: 40_000 }, () => '"x"').join(" ");
	const noisyStart = performance.now();
	const noisy = boundedText(closedNoise + ' {"password":"hunter2","ok":1}', closedNoise.length + 100);
	expect(performance.now() - noisyStart).toBeLessThan(250);
	expect(noisy).toBe(closedNoise + ' {"password":"[redacted]","ok":1}');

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

test("boundedText masks a mixed-quote-wrapped key assignment after a comma (pre-existing hole)", () => {
	const text = boundedText(`cfg password=a,"token' = hunter2-secret end`);
	expect(text).not.toContain("hunter2");
	expect(text).toContain("password=[redacted]");
});

test("boundedText masks an assignment whose key follows a completed quoted value (pre-existing hole)", () => {
	expect(boundedText(`cfg password="abc"token = hunter2-secret end`)).toBe("cfg password=[redacted] end");
});

test("boundedText masks a quoted-key assignment after punctuation at a comma boundary (pre-existing hole)", () => {
	expect(boundedText(`cfg password=a,."token" = hunter2-secret end`)).toBe("cfg password=[redacted] end");
});

test("boundedText still masks nested and repeated assignments whole", () => {
	const nested = boundedText(`cfg password=password="first hunter2-secret" end`);
	expect(nested).not.toContain("hunter2");
	expect(nested).not.toContain("first");
	const repeated = boundedText(`cfg password=token=hunter2-secret end`);
	expect(repeated).not.toContain("hunter2");
});

test("boundedText assignment scan stays one pass with key-boundary detection", () => {
	const big = "cfg password=" + 'x=""'.repeat(20000) + "leak end";
	expect(boundedText(big)).toBe("cfg password=[redacted] end");
});

test("boundedText keeps an assignment-shaped value inside the outer redaction span", () => {
	// "token= end" alone masks "end", so it stays masked inside another value too.
	expect(boundedText(`cfg password=token= end`)).toBe("cfg password=[redacted]");
	const text = boundedText(`cfg password=token=hunter2-secret end`);
	expect(text).not.toContain("hunter2");
	expect(text).not.toContain("token=");
});

test("boundedText keeps a trailing empty assignment inside the outer redaction span", () => {
	expect(boundedText(`cfg password=abc-token=`)).toBe("cfg password=[redacted]");
	expect(boundedText(`cfg password=a,token=`)).toBe("cfg password=[redacted]");
	expect(boundedText(`cfg password=a,"token"=`)).toBe("cfg password=[redacted]");
});

test("boundedText masks a following assignment whose value is nonempty", () => {
	expect(boundedText(`cfg password=abc-token=hunter2-secret end`)).toBe("cfg password=[redacted] end");
	const quoted = boundedText(`cfg password=a,"token" = hunter2-secret end`);
	expect(quoted).not.toContain("hunter2");
	expect(quoted).toContain('"token" = [redacted]');
});

test("boundedText keeps an empty assignment before a ; or & delimiter inside the outer span", () => {
	expect(boundedText(`cfg password=x-token=; next`)).toBe("cfg password=[redacted]; next");
	expect(boundedText(`cfg password=x-token=& next`)).toBe("cfg password=[redacted]& next");
	expect(boundedText(`cfg password=a,token=; next`)).toBe("cfg password=[redacted]; next");
	expect(boundedText(`cfg password=a,"token"=; next`)).toBe("cfg password=[redacted]; next");
});

test("boundedText covers an ambiguous key-shaped fragment inside a value", () => {
	expect(boundedText(`cfg password=abc-token=xyz end`)).toBe("cfg password=[redacted] end");
	expect(boundedText(`cfg password=a-token=b-secret=c end`)).toBe("cfg password=[redacted] end");
});

test("boundedText masks the value of a quote-wrapped key that directly follows another value", () => {
	expect(boundedText(`cfg password=abc"token" = hunter2-secret end`)).toBe("cfg password=[redacted] end");
	const chained = boundedText(`"password"="a",.'token' = 'b'c'secret' ='hunter2-secret'`);
	expect(chained).not.toContain("hunter2");
});

test("boundedText masks single-quoted keys with a colon (Python and JavaScript object dumps)", () => {
	expect(boundedText(`config {'password': 'hunter2-secret', 'port': 5432}`)).toBe("config {'password': [redacted] 'port': 5432}");
	expect(boundedText(`{'user':'app','token':'hunter2-secret'}`)).toBe("{'user':'app','token':[redacted]");
	expect(boundedText(`{"password":"hunter2-secret","ok":1}`)).toBe('{"password":"[redacted]","ok":1}');
});

test("boundedText masks a value whose key directly follows another key", () => {
	expect(boundedText("failed to parse 'token': token = abc123")).toBe("failed to parse 'token': [redacted]");
	expect(boundedText("invalid field 'password': password: hunter2")).toBe("invalid field 'password': [redacted]");
	expect(boundedText("KeyError 'password': token: hunter2 at line 3")).toBe("KeyError 'password': [redacted] at line 3");
	expect(boundedText("invalid token: token = abc123")).toBe("invalid token: [redacted]");
	expect(boundedText("api_key = [cookie: secret = hunter2")).toBe("api_key = [redacted]");
});

test("boundedText masks an assignment that starts inside another key's quoted value", () => {
	// The quotes pair differently for the two keys; both values have to be covered.
	expect(boundedText(`'token':'a password="b' hunter2" end`)).toBe("'token':[redacted] end");
});

test("boundedText assignment scan stays linear when every value holds more keys", () => {
	for (const unit of ["token=", `token="`, `token='password="`, "'token':", "token=,", "token: "]) {
		const start = performance.now();
		const input = unit.repeat(40_000) + "hunter2";
		const out = boundedText(input, input.length + 100);
		expect(out).not.toContain("hunter2");
		expect(out.endsWith("[redacted]")).toBe(true);
		expect(performance.now() - start).toBeLessThan(1000);
	}
});
