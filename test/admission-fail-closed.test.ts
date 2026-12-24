import { expect, test } from "bun:test";
import { DEFAULT_ADMISSION_POLICY, resourceReasons, type AdmissionPolicy, type ResourceSample } from "../src/admission";

const GiB = 1024 ** 3;
const NOW = 1_800_000_000_000;
/** Exactly at the memory floor with nothing warming: admitted, so any inflated or skipped term shows. */
const sample: ResourceSample = { ok: true, at: NOW, cpuPct: 1, memTotal: 16 * GiB, memUsed: 14 * GiB, disks: [{ path: "/", total: 100 * GiB, used: 0 }] };

type Case = [string, Partial<ResourceSample>, number, number, Partial<AdmissionPolicy>];

test("the baseline sample is admitted", () => {
	expect(resourceReasons("/work", sample, 0, NOW)).toEqual([]);
});

// Each input would otherwise make a comparison false (NaN) or enlarge the headroom, and admit a task.
test.each<Case>([
	["a failed measurement that still carries healthy numbers", { ok: false }, 0, NOW, {}],
	["a negative warming-task count (credits memory)", { memUsed: 15 * GiB }, -1, NOW, {}],
	["a fractional warming-task count", { memUsed: 0 }, 0.5, NOW, {}],
	["a NaN clock (no sample is ever stale)", { at: 0 }, 0, Number.NaN, {}],
	["a NaN sample time (never stale)", { at: Number.NaN }, 0, NOW, {}],
	["a NaN sample age limit", { at: 0 }, 0, NOW, { maxSampleAgeMs: Number.NaN }],
	["a NaN CPU limit", { cpuPct: 100 }, 0, NOW, { maxCpuPct: Number.NaN }],
	["a balloon trust above 1 (credits memory)", { memUsed: 15 * GiB, memReclaimed: 2 * GiB }, 0, NOW, { balloonTrust: 2 }],
	["negative reclaimed memory (credits memory)", { memUsed: 15 * GiB, memReclaimed: -4 * GiB }, 0, NOW, {}],
	["negative used memory (credits memory)", { memUsed: -1 }, 0, NOW, {}],
])("%s is resources_unknown", (_name, patch, warming, now, policy) => {
	expect(resourceReasons("/work", { ...sample, ...patch }, warming, now, { ...DEFAULT_ADMISSION_POLICY, ...policy })).toEqual(["resources_unknown"]);
});

test("a disk total that is not a number is an unknown disk, not free space", () => {
	expect(resourceReasons("/work", { ...sample, disks: [{ path: "/", total: Number.NaN, used: 0 }] }, 0, NOW)).toEqual(["workspace_disk_unknown"]);
});
