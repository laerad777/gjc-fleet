import { once } from "node:events";
import { text } from "node:stream/consumers";
import { spawnTrusted, spawnTrustedNode } from "../../src/spawn";

const [mode, ...args] = process.argv.slice(2);
if (mode === "child") {
	const [code, ...argv] = args;
	console.log(JSON.stringify({
		argv,
		cwd: process.cwd(),
		inherited: process.env.FLEET_SPAWN_INHERITED ?? null,
		override: process.env.FLEET_SPAWN_OVERRIDE ?? null,
		mixedCase: process.env.Fleet_Spawn_Override ?? null,
	}));
	process.exitCode = Number(code);
} else {
	const [environment, cwd, ...childArgs] = args;
	// Omit env entirely for inheritance; an explicit env must replace it.
	const options = environment === "inherit" ? { cwd } : {
		cwd,
		env: environment === "mixed-case"
			? { Fleet_Spawn_Override: "mixed override" }
			: { FLEET_SPAWN_OVERRIDE: "explicit override" },
	};
	const argv = [import.meta.path, "child", ...childArgs];
	if (mode === "bun") {
		const child = spawnTrusted([process.execPath, ...argv], { ...options, stdout: "pipe", stderr: "pipe" });
		const [stdout, stderr, code] = await Promise.all([child.stdout.text(), child.stderr.text(), child.exited]);
		console.log(JSON.stringify({ stdout, stderr, code, exitCode: child.exitCode, signal: child.signalCode }));
	} else if (mode === "node") {
		const child = spawnTrustedNode(process.execPath, argv, options);
		const [stdout, stderr, [code, signal]] = await Promise.all([
			text(child.stdout), text(child.stderr), once(child, "close"),
		]);
		console.log(JSON.stringify({ stdout, stderr, code, exitCode: child.exitCode, signal }));
	} else {
		throw new Error(`Unknown spawn fixture mode: ${mode}`);
	}
}
