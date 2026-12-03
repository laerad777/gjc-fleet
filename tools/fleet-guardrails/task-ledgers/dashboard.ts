import type { TaskLedger } from './ledger.ts';
import { STALL_LIMIT } from './ledger.ts';
import { publish } from './storage.ts';

// Safe to copy to the dashboard host: no instructions, owner, artifacts, worktree,
// signal fingerprint, or execution proof. Only the opt-in task IDs and counts.
export async function publishDashboardSnapshot(ledger: TaskLedger, tasks: readonly string[], out: string, now: number) {
	if (!Number.isSafeInteger(now) || now <= 0 || tasks.length > 128) throw new Error('invalid dashboard snapshot bounds');
	const rows = [];
	for (const task of new Set(tasks)) {
		const state = await ledger.current(task);
		if (state.stallSignals.length) rows.push({ task, consecutive: state.stallSignals.length, fenced: state.fence !== null });
	}
	const snapshot = { version: 1, generatedAt: now, limit: STALL_LIMIT, items: rows };
	// Write uniquely named immutable snapshots. The existing approved host transport
	// can atomically install one as task-ledger-stalls.json beside the fleet cache.
	if (!await publish(out, `task-ledger-stalls-${now}.json`, snapshot)) throw new Error('snapshot already exists');
	return snapshot;
}
