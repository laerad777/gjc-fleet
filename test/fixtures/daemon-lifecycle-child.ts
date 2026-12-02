// Fake daemon child for lifecycle race tests: bun daemon-lifecycle-child.ts DB CONTROL_DIR NAME START_AT
// Waits until START_AT (epoch ms, the barrier shared by every racer), then opens DB (creating it and its
// directory when absent) and claims the daemon owner lease, so racers contend on schema creation and the claim.
// Prints one JSON line per state: {"result":"refused","code"} then exits 0, or {"result":"won","owner","pid"},
// runs the unmodified daemon until CONTROL_DIR/stop exists, stops it twice (stop is idempotent), then prints
// {"result":"stopped","abandoned"} and exits 0. No signal is part of the contract: teardown is the stop file.
// A watchdog exits 3 when the stop file never appears, so a failed test cannot leave a daemon behind.
import { existsSync, writeSync } from "node:fs";
import { join } from "node:path";
import { FleetError } from "../../src/core";
import { FleetDaemon } from "../../src/daemon";
import { Fleet } from "../../src/fleet";
import { FleetStore } from "../../src/store";

const [db, control, name, startAt] = process.argv.slice(2) as [string, string, string, string];
const out = (value: Record<string, unknown>) => writeSync(1, JSON.stringify({ name, ...value }) + "\n");
const barrier = Number(startAt);
while (Date.now() < barrier - 30) await Bun.sleep(5);
while (Date.now() < barrier) { /* spin: racers leave the barrier within a scheduler tick of each other */ }
let store: FleetStore;
let daemon: FleetDaemon;
try {
	store = new FleetStore(db);
	daemon = new FleetDaemon(new Fleet(store), { cycleMs: 20, leaseMs: 4000, graceMs: 1000, nodeGapMs: () => 0 });
	daemon.acquire();
} catch (error) {
	if (!(error instanceof FleetError)) throw error;
	out({ result: "refused", code: error.code });
	process.exit(0);
}
out({ result: "won", owner: daemon.owner, pid: process.pid });
const running = daemon.run();
const watchdog = Date.now() + 60_000;
while (!existsSync(join(control, "stop"))) {
	if (Date.now() > watchdog) {
		out({ result: "watchdog" });
		process.exit(3);
	}
	await Bun.sleep(10);
}
daemon.stop();
daemon.stop();
const { abandoned } = await running;
store.close();
out({ result: "stopped", abandoned });
process.exit(0);
