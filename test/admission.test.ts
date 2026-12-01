import { expect, test } from "bun:test";
import { DEFAULT_ADMISSION_POLICY, resourceReasons, type ResourceSample } from "../src/admission";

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

test("admission allows exactly the memory floor after balloon and warming-task charges", () => {
	const policy = { ...DEFAULT_ADMISSION_POLICY, balloonTrust: 0.25, taskMemReserveBytes: 50, minFreeMemBytes: 200 };
	const sample = {
		ok: true, at: 1000, cpuPct: 0,
		memTotal: 1000, memUsed: 400, memReclaimed: 400,
		disks: [{ path: "/", total: 1024 ** 4, used: 0 }],
	};
	// Of 600 free bytes, 300 are untrusted and two warming tasks reserve another 100.
	expect(resourceReasons("/workspace", sample, 2, sample.at, policy)).toEqual([]);
	expect(resourceReasons("/workspace", { ...sample, memUsed: 401 }, 2, sample.at, policy)).toEqual(["memory_low"]);
});
