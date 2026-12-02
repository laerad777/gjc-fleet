import { expect, test } from "bun:test";
import { resourceReasons, workspaceDisk, type ResourceSample } from "../src/admission";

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
