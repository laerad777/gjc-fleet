// Root of a process tree for the deadline tests:
//   bun orphaning-root.ts <pid file> <exit|hang> <descendant lifetime ms> [ignored...]
// Starts a descendant that inherits this process's pipes, records its OS pid (a shell's `$!` is
// not one on Windows), prints "out", then exits or hangs.
import { writeFileSync } from "node:fs";

const [pidFile, root, lifetime] = process.argv.slice(2);
const descendant = Bun.spawn([process.execPath, "-e", `setTimeout(() => {}, ${Number(lifetime)})`], {
	stdin: "ignore",
	stdout: "inherit",
	stderr: "inherit",
	// Windows: Bun ends a child that is not detached when its parent exits. POSIX: stay in the group.
	detached: process.platform === "win32",
});
descendant.unref();
writeFileSync(pidFile!, String(descendant.pid));
process.stdout.write("out\n");
if (root === "hang") setInterval(() => {}, 1000);
