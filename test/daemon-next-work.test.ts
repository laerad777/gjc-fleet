import { expect, test } from "bun:test";
import { FleetDaemon } from "../src/daemon";
import type { SchedulingRow } from "../src/store";

// The per-lane work pick reads the projection grouped by node. Every replacement of the projection
// (rebuild or change feed) must be seen by the next pick: new rows, removed rows and rows that moved node.
const row = (id: string, nodeId: string): SchedulingRow => ({
	id, nodeId, phase: "active", attemptId: `attempt-${id}`, sessionId: `session-${id}`, turnId: `turn-${id}`,
	held: true, executionTerminal: false, lateReceipt: false, resultStored: false, workspace: true, sdkTransport: true,
});

test("next work follows every projection replacement: added, removed and moved rows, index order, least recently visited", () => {
	const d = new FleetDaemon({ store: {} } as never) as unknown as {
		index: SchedulingRow[];
		visits: Map<string, { lastAt?: number; dueAt: number; interval: number; errors: Set<string>; sameFailureCount: number }>;
		next(nodeId: string, now: number): { kind: string; row: SchedulingRow } | undefined;
	};
	const pick = (nodeId: string) => d.next(nodeId, 1_000)?.row.id;
	d.index = [row("a", "n1"), row("b", "n2"), row("c", "n1")];
	// Never visited: index order within the node; other nodes' rows are not offered.
	expect([pick("n1"), pick("n2"), pick("n3")]).toEqual(["a", "b", undefined]);

	// Change feed: a removed, b moved to n1 (now ahead of c in index order), d added on n2.
	d.index = [row("b", "n1"), row("c", "n1"), row("d", "n2")];
	expect([pick("n1"), pick("n2")]).toEqual(["b", "d"]);

	// Least recently visited first, regardless of index order; a row not yet due is skipped.
	d.visits.set("b", { lastAt: 500, dueAt: 900, interval: 1, errors: new Set(), sameFailureCount: 0 });
	d.visits.set("c", { lastAt: 300, dueAt: 900, interval: 1, errors: new Set(), sameFailureCount: 0 });
	expect(pick("n1")).toBe("c");
	d.visits.get("c")!.dueAt = 2_000;
	expect(pick("n1")).toBe("b");

	// A full rebuild that drops every row of a node leaves that lane without work.
	d.index = [row("d", "n2")];
	expect([pick("n1"), pick("n2")]).toEqual([undefined, "d"]);
});
