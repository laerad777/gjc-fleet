import { posix } from "node:path";

export interface Change {
	readonly id: string;
	readonly paths: readonly string[];
}

export interface Options {
	readonly max_parallel_checks?: number;
	readonly batch_size?: number;
	readonly bisect_attempt_cap?: number;
}

export interface Slot {
	readonly id: string;
	readonly position: number;
}

const dependencyFiles: Record<string, true> = {
	"package.json": true, "package-lock.json": true, "npm-shrinkwrap.json": true, "pnpm-lock.yaml": true,
	"packages.lock.json": true,
};

function dependencyPath(path: string): boolean {
	const file = posix.basename(path);
	return Object.hasOwn(dependencyFiles, file) || /\.lockb?$/.test(file);
}

function integerOption(value: number | undefined, fallback: number, min: number, max: number): number {
	if (value === undefined) return fallback;
	if (typeof value !== "number" || !Number.isFinite(value)) throw new Error("Options must be finite numbers");
	return Math.max(min, Math.min(max, Math.trunc(value)));
}

export function planHarvest(changes: readonly Change[], options: Options = {}) {
	if (!Array.isArray(changes)) throw new Error("changes must be an array");
	const config = {
		max_parallel_checks: integerOption(options.max_parallel_checks, 2, 1, 3),
		batch_size: integerOption(options.batch_size, 3, 1, Number.MAX_SAFE_INTEGER),
		bisect_attempt_cap: integerOption(options.bisect_attempt_cap, 12, 0, Number.MAX_SAFE_INTEGER),
	};
	const ids = new Set<string>();
	const exact = new Map<string, number>();
	const dependencyDirectories = new Map<string, number>();
	const parent = changes.map((_, index) => index);
	function root(index: number): number {
		while (parent[index] !== index) {
			parent[index] = parent[parent[index]];
			index = parent[index];
		}
		return index;
	}
	function connect(keys: Map<string, number>, key: string, index: number) {
		const previous = keys.get(key);
		if (previous === undefined) keys.set(key, index);
		else parent[root(index)] = root(previous);
	}
	for (const [i, change] of changes.entries()) {
		if (!change || typeof change.id !== "string" || !change.id.trim() || ids.has(change.id) || !Array.isArray(change.paths)) {
			throw new Error(`Invalid change or duplicate id at position ${i + 1}`);
		}
		ids.add(change.id);
		for (const path of change.paths) {
			if (typeof path !== "string" || path.includes("\0") || path.split("/").some(part => !part || part === "." || part === "..")) {
				throw new Error(`Invalid Git-relative path at position ${i + 1}`);
			}
			connect(exact, path, i);
			if (dependencyPath(path)) connect(dependencyDirectories, posix.dirname(path), i);
		}
	}
	const groups = new Map<number, Slot[]>();
	for (const [i, { id }] of changes.entries()) {
		const key = root(i);
		let slots = groups.get(key);
		if (!slots) groups.set(key, slots = []);
		slots.push({ id, position: i + 1 });
	}
	return { config, groups: [...groups.values()] };
}

export interface SimulatedFailure {
	readonly id: string;
	readonly reason: string;
}

export interface SlotResult extends Slot {
	readonly status: "passed" | "failed" | "unresolved";
	readonly reason?: string;
}

export interface PlannedCheck {
	readonly group: number;
	readonly kind: "prefix" | "bisect";
	readonly stack: readonly string[];
	readonly status: "passed" | "failed" | "cancelled";
	readonly reason?: string;
}

interface Lane {
	group: number;
	slots: readonly Slot[];
	cursor: number;
	accepted: string[];
	batchSize: number;
	recovery?: { ends: number[]; attempts: number };
}

export function simulateHarvest(changes: readonly Change[], options: Options = {}, failures: readonly SimulatedFailure[] = []) {
	const plan = planHarvest(changes, options);
	const { config, groups } = plan;
	const ids = new Set(changes.map(({ id }) => id));
	const failuresById = new Map<string, string>();
	if (!Array.isArray(failures)) throw new Error("failures must be an array");
	for (const failure of failures) {
		if (!failure || !ids.has(failure.id) || failuresById.has(failure.id) || typeof failure.reason !== "string" || !failure.reason.trim()) {
			throw new Error("Each simulated failure needs a unique queued id and a non-empty reason");
		}
		failuresById.set(failure.id, failure.reason);
	}
	const lanes: Lane[] = groups.map((slots, index) => ({
		group: index + 1, slots, cursor: 0, accepted: [], batchSize: config.batch_size,
	}));
	const waves: PlannedCheck[][] = [];
	const results: SlotResult[] = [];
	function settle(lane: Lane, end: number, status: SlotResult["status"], reason?: string) {
		while (lane.cursor < end) {
			const slot = lane.slots[lane.cursor++];
			results[slot.position - 1] = { ...slot, status, ...(reason ? { reason } : {}) };
			if (status === "passed") lane.accepted.push(slot.id);
		}
	}

	while (true) {
		const active = lanes.filter(lane => {
			if (lane.cursor === lane.slots.length) return false;
			if (lane.recovery && lane.recovery.attempts >= config.bisect_attempt_cap) {
				const unresolvedEnd = lane.recovery.ends[0];
				settle(lane, unresolvedEnd, "unresolved", "bisect_attempt_cap_exhausted");
				settle(lane, lane.slots.length, "unresolved", "blocked_by_unresolved_predecessor");
				return false;
			}
			return true;
		}).sort((a, b) => a.slots[a.cursor].position - b.slots[b.cursor].position);
		if (!active.length) break;

		// Allocate one check per independent lane before allocating spare capacity to speculation.
		const allocations = new Map<Lane, number>();
		let free = config.max_parallel_checks;
		for (let round = 0; free && round < config.max_parallel_checks; round++) {
			for (const lane of active) {
				const limit = lane.recovery ? 1 : Math.min(lane.batchSize, lane.slots.length - lane.cursor);
				if (round >= limit) continue;
				allocations.set(lane, round + 1);
				if (!--free) break;
			}
		}
		const wave: PlannedCheck[] = [];
		for (const [lane, count] of allocations) {
			const recovery = lane.recovery;
			const kind = recovery ? "bisect" : "prefix";
			const start = lane.cursor;
			const batchEnd = recovery ? recovery.ends.pop()! : start + Math.min(lane.batchSize, lane.slots.length - start);
			if (recovery) recovery.attempts++;
			let failed = false;
			// Build checks against the same snapshot, even when earlier checks in the wave settle slots.
			const baseline = lane.accepted.slice();
			for (let i = 1; i <= count; i++) {
				const end = i === count ? batchEnd : start + i;
				const stack = baseline.concat(lane.slots.slice(start, end).map(slot => slot.id));
				if (failed) {
					wave.push({ group: lane.group, kind, stack, status: "cancelled", reason: "failed_predecessor_stack" });
					continue;
				}
				const firstPending = lane.cursor;
				let reason: string | undefined;
				for (let j = firstPending; j < end && reason === undefined; j++) reason = failuresById.get(lane.slots[j].id);
				if (reason === undefined) {
					wave.push({ group: lane.group, kind, stack, status: "passed" });
					settle(lane, end, "passed");
					continue;
				}
				failed = true;
				wave.push({ group: lane.group, kind, stack, status: "failed", reason });
				if (!recovery) lane.batchSize = Math.max(1, Math.floor(lane.batchSize / 2));
				if (end - firstPending === 1) settle(lane, end, "failed", reason);
				else {
					// Push right then left: the next check takes the earlier half first.
					lane.recovery ??= { ends: [], attempts: 0 };
					lane.recovery.ends.push(end, firstPending + Math.floor((end - firstPending) / 2));
				}
			}
			if (lane.recovery?.ends.length === 0) lane.recovery = undefined;
			if (!failed && !recovery && lane.batchSize < config.batch_size) lane.batchSize++;
		}
		waves.push(wave);
	}
	return { ...plan, mode: "simulation" as const, waves, results };
}
