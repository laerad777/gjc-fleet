// The switch-on reconsider pass must stop the same way as the switch-off pass (src/index.ts reconsiderQueue)
// when a started reservation is refused: NODE_NOT_ADMISSIBLE keeps the attempt held, and a definite create
// refusal stops the pass so later candidates stay queued.
import { afterEach, expect, spyOn, test } from "bun:test";
import { FleetError } from "../src/core";
import { Fleet } from "../src/fleet";
import { reconsiderQueue } from "../src/index";
import { headroom } from "./admission-fixture";
import { access, approval, clocked, fleetFixture, cleanup, makeStable } from "./fixtures/node-health";

afterEach(cleanup);

async function gatedQueue() {
	const f = await fleetFixture();
	f.store.putNode(await f.node("A"));
	const { h, clock } = clocked(f.path);
	makeStable(h, clock, ["A"]);
	clock.now += 30_000;
	f.store.submit({ ...f.input, key: "one" });
	f.store.submit({ ...f.input, key: "two" });
	h.setSelectionGating(true, approval);
	const resources = headroom(["A"], 10);
	return { f, h, run: (fleet: Fleet) => reconsiderQueue(fleet, async () => resources.samples, { nodeHealth: access(h, resources) }) };
}

test("switch on: a node that stopped being admissible at start keeps the attempt held and the pass returns", async () => {
	const { f, run } = await gatedQueue();
	const fleet = new Fleet(f.store);
	const start = spyOn(fleet, "start").mockRejectedValue(new FleetError("NODE_NOT_ADMISSIBLE", "not admissible"));
	const out = await run(fleet);
	expect(start).toHaveBeenCalledTimes(1);
	expect(out).toHaveLength(1);
	expect(out[0]!.held).toBe(true);
});

test("switch on: a definite create refusal stops the pass; the other candidate stays queued", async () => {
	const { f, run } = await gatedQueue();
	const fleet = new Fleet(f.store);
	const start = spyOn(fleet, "start").mockImplementation(async (id: string) => ({ ...f.store.task(id)!, phase: "failed", result: { status: "failed", evidence: { createRefusal: { code: "tool_refused:spawn_failed" } }, executionTerminal: true, verified: false } }) as any);
	const out = await run(fleet);
	expect(start).toHaveBeenCalledTimes(1);
	expect(out).toHaveLength(1);
});
