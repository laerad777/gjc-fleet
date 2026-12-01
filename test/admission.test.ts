import { expect, test } from "bun:test";
import { DEFAULT_ADMISSION_POLICY, resourceReasons, type ResourceSample } from "../src/admission";
import { parseResourceLine } from "../src/dashboard";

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

test.each([-1, 101])("out-of-range CPU (%i percent) is not an admission measurement", (cpuPct) => {
	expect(resourceReasons("/srv", { ...valid, cpuPct }, 0, now)).toEqual(["resources_unknown"]);
});

test("zero reserves do not make zero-capacity readings valid", () => {
	const policy = { ...DEFAULT_ADMISSION_POLICY, minFreeDiskBytes: 0, minFreeMemBytes: 0 };
	const sample = { ...valid, memTotal: 0, memUsed: 0, disks: [{ path: "/srv", total: 0, used: 0 }] };
	expect(resourceReasons("/srv", sample, 0, now, policy)).toEqual(["resources_unknown", "workspace_disk_unknown"]);
});

test("warming task counts above the unsigned 32-bit range cannot wrap into free headroom", () => {
	expect(resourceReasons("/srv", valid, 2 ** 32 + 1, now)).toEqual(["memory_low"]);
});

const linuxSample = (available: number, balloon: number) => {
	const line = `L 4 1 30 40 4194304 ${available} 2 ${balloon}|16777216 8388608 /srv`;
	return parseResourceLine(line, { idle: 15, total: 20 })!.resources;
};

test.each([[4194305, 0], [-1, 4194304], [3145728, 2097152]])("inconsistent Linux available/balloon counters (%i, %i) cannot manufacture headroom", (available, balloon) => {
	const sample = linuxSample(available, balloon);
	expect(sample.cpuPct).toBe(25); // a bad memory counter does not discard an independent measurement
	expect(resourceReasons("/srv", { ...sample, at: now }, 0, now)).toEqual(["resources_unknown"]);
});

test("a full balloon is reclaimable memory, not process use; admission still discounts it", () => {
	const sample = { ...linuxSample(0, 4194304), at: now };
	expect(sample).toMatchObject({ memTotal: 4 * GiB, memUsed: 0, memReclaimed: 4 * GiB });
	expect(resourceReasons("/srv", sample, 0, now)).toEqual([]); // half-trusted, exactly 2 GiB
	expect(resourceReasons("/srv", sample, 1, now)).toEqual(["memory_low"]);
});
