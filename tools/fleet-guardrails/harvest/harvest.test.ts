import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";
import { planHarvest, simulateHarvest, type Change } from "./harvest.ts";

const offline = () => { throw new Error("Unexpected network call"); };
const network: { mockRestore(): void }[] = [];
beforeAll(() => {
	network.push(
		spyOn(globalThis, "fetch").mockImplementation(offline),
		spyOn(globalThis, "WebSocket").mockImplementation(offline),
		spyOn(Bun, "connect").mockImplementation(offline),
		spyOn(http, "request").mockImplementation(offline),
		spyOn(http, "get").mockImplementation(offline),
		spyOn(https, "request").mockImplementation(offline),
		spyOn(https, "get").mockImplementation(offline),
		spyOn(net.Socket.prototype, "connect").mockImplementation(offline),
		spyOn(tls, "connect").mockImplementation(offline),
	);
});
afterAll(() => {
	try {
		for (const call of network) expect(call).toHaveBeenCalledTimes(0);
	} finally {
		for (const call of network) call.mockRestore();
	}
});

const change = (id: string, ...paths: string[]): Change => ({ id, paths });
const colocated = (...ids: string[]) => ids.map(id => change(id, "src/shared.ts"));
const bad = [{ id: "bad", reason: "fixture lint failure" }];

test("transitive intersections serialize in FIFO order; disjoint work shares a wave", () => {
	const changes = [change("z", "x.ts"), change("other", "docs/a.md"), change("b", "y.ts"), change("a", "x.ts", "y.ts")];
	const result = simulateHarvest(changes);
	expect(result.groups).toEqual([
		[{ id: "z", position: 1 }, { id: "b", position: 3 }, { id: "a", position: 4 }],
		[{ id: "other", position: 2 }],
	]);
	expect(result.waves[0].map(check => check.stack)).toEqual([["z", "b", "a"], ["other"]]);
	expect(result.results.map(slot => [slot.id, slot.status])).toEqual([
		["z", "passed"], ["other", "passed"], ["b", "passed"], ["a", "passed"],
	]);
});

test("lockfiles and manifests conflict only with dependency files in their directory", () => {
	const plan = planHarvest([
		change("manifest", "pkg/package.json"), change("bun", "pkg/bun.lock"), change("pnpm", "pkg/pnpm-lock.yaml"),
		change("child", "pkg/sub/package-lock.json"), change("source", "pkg/app.ts"),
	]);
	expect(plan.groups.map(group => group.map(slot => slot.id))).toEqual([["manifest", "bun", "pnpm"], ["child"], ["source"]]);
});

test("parallelism defaults to two and clamps to one through three globally", () => {
	const work = [change("a", "a"), change("b", "b"), ...colocated("1", "2", "3")];
	for (const [max, expected] of [[undefined, 2], [-9, 1], [99, 3]] as const) {
		const result = simulateHarvest(work, { max_parallel_checks: max });
		expect(result.config.max_parallel_checks).toBe(expected);
		expect(Math.max(...result.waves.map(wave => wave.length))).toBe(expected);
	}
});

test("a failed prefix cancels longer same-lane stacks and retries without it", () => {
	const result = simulateHarvest(colocated("a", "bad", "c"), { max_parallel_checks: 3 }, bad);
	expect(result.waves[0].map(check => [check.stack, check.status])).toEqual([
		[["a"], "passed"], [["a", "bad"], "failed"], [["a", "bad", "c"], "cancelled"],
	]);
	expect(result.waves[1][0]).toMatchObject({ stack: ["a", "c"], status: "passed" });
	expect(result.results[1]).toMatchObject({ id: "bad", status: "failed", reason: bad[0].reason });
});

test("bisect isolates a bad slot within the cap and shrinks then grows batches", () => {
	const result = simulateHarvest(colocated("a", "b", "bad", "d", "e", "f", "g", "h", "i"), {
		max_parallel_checks: 1, batch_size: 4, bisect_attempt_cap: 4,
	}, bad);
	const checks = result.waves.flat();
	expect(checks.filter(check => check.kind === "bisect").map(check => [check.stack, check.status])).toEqual([
		[["a", "b"], "passed"], [["a", "b", "bad", "d"], "failed"],
		[["a", "b", "bad"], "failed"], [["a", "b", "d"], "passed"],
	]);
	expect(checks.filter(check => check.kind === "prefix").map(check => check.stack.length)).toEqual([4, 5, 8]);
	expect(result.results.filter(slot => slot.status !== "passed")).toEqual([
		{ id: "bad", position: 3, status: "failed", reason: bad[0].reason },
	]);
});

test("cap exhaustion leaves dependent slots unresolved without blocking other lanes", () => {
	const result = simulateHarvest([...colocated("a", "b", "bad", "d", "e"), change("independent", "other.ts")], {
		max_parallel_checks: 2, batch_size: 4, bisect_attempt_cap: 1,
	}, bad);
	expect(result.waves.flat().filter(check => check.kind === "bisect")).toHaveLength(1);
	expect(result.waves[0].find(check => check.group === 2)?.status).toBe("passed");
	expect(result.results.map(slot => [slot.id, slot.reason])).toEqual([
		["a", undefined], ["b", undefined], ["bad", "bisect_attempt_cap_exhausted"],
		["d", "bisect_attempt_cap_exhausted"], ["e", "blocked_by_unresolved_predecessor"], ["independent", undefined],
	]);
});

test("rollback equals a sequential FIFO verifier with independent baselines", () => {
	const changes = [change("a", "shared.ts"), change("b", "other.ts"), ...colocated("bad", "c").map(({ id }) => change(id, "shared.ts"))];
	const result = simulateHarvest(changes, { max_parallel_checks: 1, batch_size: 1 }, bad);
	expect(result.waves).toEqual([
		[{ group: 1, kind: "prefix", stack: ["a"], status: "passed" }],
		[{ group: 2, kind: "prefix", stack: ["b"], status: "passed" }],
		[{ group: 1, kind: "prefix", stack: ["a", "bad"], status: "failed", reason: bad[0].reason }],
		[{ group: 1, kind: "prefix", stack: ["a", "c"], status: "passed" }],
	]);
});

test("path order, repeated paths and failure input order do not change the JSON plan", () => {
	const changes = [change("z", "a", "b"), change("y", "c"), change("x", "c", "b")];
	const failures = [{ id: "z", reason: "lint" }, { id: "y", reason: "test" }];
	const first = simulateHarvest(changes, {}, failures);
	const second = simulateHarvest(changes.map(({ id, paths }) => change(id, ...paths.slice().reverse(), paths[0])), {}, failures.slice().reverse());
	expect(JSON.stringify(second)).toBe(JSON.stringify(first));
	expect(first.results.map(({ id, status }) => [id, status])).toEqual([["z", "failed"], ["y", "failed"], ["x", "passed"]]);
});

test("rejects duplicate IDs, invalid paths, and undeclared failure slots", () => {
	expect(() => planHarvest(colocated("a", "a"))).toThrow("duplicate id");
	expect(() => planHarvest([change("a", "../outside")])).toThrow("Invalid Git-relative path");
	expect(() => simulateHarvest(colocated("a"), {}, bad)).toThrow("unique queued id");
});
