import { manualHealthTimer } from "./manual-health-timer";

// The ui child also probes the host GJC runtime: refuse every `gjc` spawn here too, same rule as
// test/host-gjc-guard.ts (that guard patches only the parent process; it imports bun:test, so the
// child uses a plain wrapper instead).
const realSpawn = Bun.spawn.bind(Bun);
(Bun as any).spawn = ((cmd: any, options: any) => {
	const argv = Array.isArray(cmd) ? cmd : cmd?.cmd;
	if (Array.isArray(argv) && /^gjc(\.(exe|cmd|bat))?$/i.test(String(argv[0]).split(/[\\/]/).pop()!)) throw new Error("test_refuses_host_gjc");
	return realSpawn(cmd, options);
}) as typeof Bun.spawn;

const timer = manualHealthTimer();
process.on("message", async (message: unknown) => {
	if (message !== "health-test-tick") return;
	try {
		process.send?.(await timer.tick());
	} catch {
		process.send?.({ error: "health_test_tick_failed" });
	}
});
