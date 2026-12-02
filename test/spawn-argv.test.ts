import { expect, test } from "bun:test";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const fixture = join(import.meta.dir, "fixtures", "spawn-child.ts");
const windows = process.platform === "win32";

async function run(wrapper: string, environment: string, code: number, argv: string[] = []) {
	const dir = await mkdtemp(join(tmpdir(), "fleet spawn argv "));
	try {
		const cwd = await realpath(dir);
		// Bun.spawn inherits the parent's startup environment, so inject synthetic
		// values before the driver starts instead of mutating the test runner's env.
		const driver = Bun.spawn([process.execPath, fixture, wrapper, environment, cwd, String(code), ...argv], {
			env: { FLEET_SPAWN_INHERITED: "from parent", FLEET_SPAWN_OVERRIDE: "parent value" },
			stdout: "pipe",
			stderr: "pipe",
		});
		const [stdout, stderr, driverCode] = await Promise.all([driver.stdout.text(), driver.stderr.text(), driver.exited]);
		expect({ code: driverCode, stderr }).toEqual({ code: 0, stderr: "" });
		const { stdout: report, ...status } = JSON.parse(stdout);
		expect(status).toEqual({ stderr: "", code, exitCode: code, signal: null });
		const { cwd: actualCwd, ...observation } = JSON.parse(report);
		expect(await realpath(actualCwd)).toBe(cwd);
		return observation;
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

for (const wrapper of ["bun", "node"]) {
	test(`${wrapper} spawn passes literal argv and inherits env in a cwd with spaces`, async () => {
		const argv = [
			"", "two words", '"double" and \'single\'', 'quoted\\"tail\\',
			"%FLEET_SPAWN_OVERRIDE%", "$FLEET_SPAWN_OVERRIDE", "caret^ & pipe|",
			"한글 雪 🧪", "long argument ".repeat(900), "",
		];
		expect(await run(wrapper, "inherit", 0, argv)).toEqual({
			argv, inherited: "from parent", override: "parent value",
			mixedCase: windows ? "parent value" : null,
		});
	});

	test(`${wrapper} spawn replaces env and reports a nonzero exit without a signal`, async () => {
		expect(await run(wrapper, "override", 23)).toEqual({
			argv: [], inherited: null, override: "explicit override",
			mixedCase: windows ? "explicit override" : null,
		});
	});

	test(`${wrapper} spawn passes mixed-case env names with platform lookup semantics`, async () => {
		expect(await run(wrapper, "mixed-case", 0)).toEqual({
			argv: [], inherited: null, override: windows ? "mixed override" : null,
			mixedCase: "mixed override",
		});
	});
}
