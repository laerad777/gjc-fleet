import { expect, test } from "bun:test";
import { resourceReasons, unmeasuredTasks, workspaceDisk, type ResourceSample } from "../src/admission";

const GiB = 1024 ** 3;
const now = 50_000;
const valid: ResourceSample = {
	ok: true,
	at: now,
	cpuPct: 10,
	memTotal: 16 * GiB,
	memUsed: 4 * GiB,
	disks: [{ path: "/srv", total: 100 * GiB, used: 10 * GiB }],
};

test("invalid resource samples do not admit work even when the remaining measurements show headroom", () => {
	const reasons = (sample: ResourceSample) => resourceReasons("/srv/workspaces", sample, 0, now);
	expect(reasons(valid)).toEqual([]);
	const invalid: Array<[string, Partial<ResourceSample>, string]> = [
		["non-finite CPU", { cpuPct: -Infinity }, "resources_unknown"],
		["future receipt", { at: now + 1001 }, "resources_unknown"],
		["memory used exceeds total", { memUsed: 17 * GiB }, "resources_unknown"],
		["non-finite reclaimed memory", { memReclaimed: Infinity }, "resources_unknown"],
		["non-finite disk used", { disks: [{ path: "/srv", total: 100 * GiB, used: -Infinity }] }, "workspace_disk_unknown"],
		["disk used exceeds total", { disks: [{ path: "/srv", total: 100 * GiB, used: 101 * GiB }] }, "workspace_disk_unknown"],
	];
	for (const [label, changes, expected] of invalid) {
		expect([label, reasons({ ...valid, ...changes })]).toEqual([label, [expected]]);
	}
});

test("a disk entry with an empty mount path is not the workspace partition", () => {
	const sample: ResourceSample = { ...valid, disks: [{ path: "", total: 100 * GiB, used: 10 * GiB }] };
	expect(resourceReasons("/srv/workspaces", sample, 0, now)).toEqual(["workspace_disk_unknown"]);
});

test("m6-gj-22: a POSIX mount ending in a literal backslash is a sibling, not an ancestor, of a same-prefix directory", () => {
	const mount = "/vol" + String.fromCharCode(92);
	const disks = [
		{ path: "/", total: 100 * GiB, used: 1 * GiB },
		{ path: mount, total: 99 * GiB, used: 98 * GiB },
	];
	expect(workspaceDisk(mount + "sibling", disks)?.path).toBe("/");
	expect(workspaceDisk(mount + "/child", disks)?.path).toBe(mount);
	expect(workspaceDisk(mount, disks)?.path).toBe(mount);
	// Windows keeps treating either slash direction as a separator.
	expect(workspaceDisk("C:\\vol\\child", [{ path: "C:\\vol/", total: 10 * GiB, used: 0 }])?.path).toBe("C:\\vol/");
	expect(workspaceDisk("C:\\vol\\child", [{ path: "C:\\vol\\", total: 10 * GiB, used: 0 }])?.path).toBe("C:\\vol\\");
	expect(workspaceDisk("C:\\vol2\\child", [{ path: "C:\\vol\\", total: 10 * GiB, used: 0 }])).toBeUndefined();
});

test("negative CPU, malformed disks, empty workspaceRoot, UNC mounts, trailing slashes, and NaN unmeasuredTasks fail closed", () => {
	// Negative CPU must fail closed as resources_unknown rather than admitting.
	expect(resourceReasons("/srv/workspaces", { ...valid, cpuPct: -5 }, 0, now)).toEqual(["resources_unknown"]);
	// Non-array disks and null entries fail closed without throwing.
	expect(resourceReasons("/srv/workspaces", { ...valid, disks: "bad" as unknown as ResourceSample["disks"] }, 0, now)).toEqual(["workspace_disk_unknown"]);
	expect(
		workspaceDisk("/srv/workspaces", [
			null as unknown as NonNullable<ResourceSample["disks"]>[number],
			{ path: "/srv", total: 10 * GiB, used: 0 },
		])?.path,
	).toBe("/srv");
	// Empty workspace root never matches "/".
	expect(workspaceDisk("", [{ path: "/", total: 10 * GiB, used: 0 }])).toBeUndefined();
	expect(workspaceDisk("   ", [{ path: "/", total: 10 * GiB, used: 0 }])).toBeUndefined();
	// Windows UNC paths compare case-insensitively with backslash separator.
	expect(
		workspaceDisk("\\\\FileSrv\\Share\\Workspaces", [{ path: "\\\\filesrv\\share", total: 10 * GiB, used: 0 }])?.path,
	).toBe("\\\\filesrv\\share");
	// Redundant trailing slashes on a parent mount never outrank a deeper child mount.
	expect(
		workspaceDisk("/srv/a/work", [
			{ path: "/srv/////", total: 100 * GiB, used: 0 },
			{ path: "/srv/a", total: 100 * GiB, used: 99 * GiB },
		])?.path,
	).toBe("/srv/a");
	// Non-finite timestamps in unmeasuredTasks count as unmeasured (fail-closed).
	expect(unmeasuredTasks([{ reservedAt: 1000, started: true }], Number.NaN)).toBe(1);
	expect(unmeasuredTasks([{ reservedAt: Number.NaN, started: true }], 2000)).toBe(1);
	expect(unmeasuredTasks([{ reservedAt: 1000, started: true }], 2000)).toBe(0);
});
