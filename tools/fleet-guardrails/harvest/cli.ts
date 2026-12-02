import { readFile } from "node:fs/promises";
import { simulateHarvest, type Change, type Options, type SimulatedFailure } from "./harvest.ts";

if (import.meta.main) {
	try {
		const [input, ...extra] = Bun.argv.slice(2);
		if (!input || extra.length) throw new Error("Usage: bun tools/fleet-guardrails/harvest/cli.ts INPUT.json");
		const { changes, options, failures } = JSON.parse(await readFile(input, "utf8")) as {
			changes: Change[];
			options?: Options;
			failures?: SimulatedFailure[];
		};
		console.log(JSON.stringify(simulateHarvest(changes, options, failures), null, 2));
	} catch (error) {
		console.error(error instanceof SyntaxError ? "Invalid JSON input" : error instanceof Error ? error.message : "Unable to plan harvest");
		process.exitCode = 1;
	}
}
