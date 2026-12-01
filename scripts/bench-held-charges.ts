import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { FleetStore } from "../src/store";
import type { HeldCharge } from "../src/admission";

const dir = mkdtempSync(join(tmpdir(), "fleet-held-bench-"));
const path = join(dir, "synthetic.db");
const store = new FleetStore(path);
const db = new Database(path);
try {
	const task = db.query("INSERT INTO tasks VALUES (?, 'fixture', ?, 'fixture', ?)");
	const audit = db.query("INSERT INTO audit(task_id,kind,at,data) VALUES (?,?,?,'{}')");
	const expected = new Map<string, HeldCharge[]>();
	db.transaction(() => {
		for (let i = 0; i < 500; i++) {
			const id = `task-${499 - i}`, nodeId = `node-${i % 3}`, held = i % 5 === 0;
			const sessionId = i % 2 ? `session-${i}` : undefined;
			const at = new Date(Date.UTC(2026, 0, 1) + i * 1000).toISOString();
			task.run(id, id, JSON.stringify({ id, nodeId, held, sessionId, phase: held ? "reserved" : "completed" }));
			audit.run(id, "submitted", at);
			if (i !== 0) {
				audit.run(id, "reserved", i === 5 ? "unknown" : at);
				audit.run(id, "reserved", "2025-01-01T00:00:00Z"); // Older time inserted last.
			}
			if (sessionId) audit.run(id, "started", at);
			if (!held) audit.run(id, "completed", at);
			if (held) {
				const list = expected.get(nodeId) ?? [];
				list.push({ reservedAt: i === 0 || i === 5 ? Infinity : Date.parse(at), started: Boolean(sessionId) });
				expected.set(nodeId, list);
			}
		}
	})();
	assert.deepEqual([...store.heldCharges()], [...expected]);
	const plan = db.query<{ detail: string }, []>("EXPLAIN QUERY PLAN SELECT task_id, MAX(at) AS at FROM audit WHERE kind='reserved' AND task_id IS NOT NULL GROUP BY task_id").all();
	console.log(plan.map(row => row.detail).join("; "));
	for (let round = -1; round < 5; round++) {
		const t = performance.now();
		for (let j = 0; j < 80; j++) store.heldCharges();
		const us = (performance.now() - t) * 1000 / 80;
		if (round >= 0) console.log(`${us.toFixed(2)} us/call`);
		assert.ok(process.resourceUsage().maxRSS < 160 * 1024, "160 MiB RSS limit");
	}
	console.log(`peak RSS ${process.resourceUsage().maxRSS} KiB`);
} finally {
	db.close();
	store.close();
	rmSync(dir, { recursive: true, force: true });
}
