import { afterEach, expect, test } from 'bun:test';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TaskLedger, type Failure, type Observation, type Verification } from './ledger.ts';
import { publishDashboardSnapshot } from './dashboard.ts';

const roots: string[] = [];
const spec = { id: 'case-1', objective: 'Ship P4', acceptance: ['Preserve the evidence'] };
const initial = { owner: 'worker-1', attempt: 'dispatch-1', nextSafeStep: 'Build fixture' };
afterEach(async () => {
	await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});

async function fixture() {
	const root = await mkdtemp(join(tmpdir(), 'p4-ledger-'));
	roots.push(root);
	const ledger = new TaskLedger(root);
	await ledger.create(spec, initial);
	return { root, ledger };
}

function stall(id: string, epoch = 0, at = 100, kind: 'stall' | 'replan' = 'stall'): Observation {
	return { kind, id, epoch, at, attempt: initial.attempt };
}

function verified(failure: Failure, execution: 'ended' | 'quarantined', failedAt: number): Verification {
	return { attempt: failure.attempt, failure: failure.id, execution, classification: 'transient',
		failedAt, verifiedAt: failedAt + 10, proof: 'authoritative-record-21' };
}

test('spec is create-once and live progress never rewrites it', async () => {
	const { ledger, root } = await fixture();
	await ledger.create(spec, initial);
	const path = join(root, spec.id, 'spec.json');
	const before = await readFile(path, 'utf8');
	await expect(ledger.create({ ...spec, acceptance: ['Different'] }, initial)).rejects.toThrow('immutable');
	await expect(ledger.create(spec, { ...initial, owner: 'other' })).rejects.toThrow('initial progress conflict');
	await ledger.observe(spec.id, stall('one'));
	expect(await readFile(path, 'utf8')).toBe(before);
	expect(await ledger.spec(spec.id)).toEqual(spec);
	await expect(ledger.current('../other')).rejects.toThrow('identifier');
});

test('deduplicates by source ID even across categories and fences exactly on the third distinct signal', async () => {
	const { ledger } = await fixture();
	const observe = (event: Observation) => ledger.observe(spec.id, event);
	const concurrent = await Promise.all([observe(stall('one')), observe(stall('one', 0, 100, 'replan'))]);
	expect(concurrent.filter(item => item.changed)).toHaveLength(1);
	expect((await observe(stall('two'))).state.fence).toBeNull();
	const { state } = await observe(stall('three', 0, 103, 'replan'));
	expect(state.stallSignals).toEqual(['one', 'two', 'three']);
	expect(state.fence).toEqual({ signal: 'three', at: 103, escalationKey: 'p4:case-1:0' });
	expect((await observe(stall('four')))).toEqual({ changed: false, state });
	expect(await ledger.reserveRetry(spec.id, { attempt: initial.attempt, id: 'f' }, () => 20_000,
		async () => { throw new Error('must not verify a fenced task'); })).toEqual({ status: 'fenced' });
});

test('only new substantive evidence resets a streak; old epochs cannot replay', async () => {
	const { ledger } = await fixture();
	await ledger.observe(spec.id, stall('one'));
	await ledger.observe(spec.id, stall('two'));
	const progress = { kind: 'progress', id: 'p1', epoch: 0, at: 200, attempt: initial.attempt,
		evidence: 'test-logs-1', artifacts: ['logs/p4.txt'], nextSafeStep: 'Review logs' } as const;
	const { state } = await ledger.observe(spec.id, progress);
	expect(state).toMatchObject({ epoch: 1, latestProgressAt: 200, nextSafeStep: 'Review logs', stallSignals: [] });
	expect((await ledger.observe(spec.id, stall('one'))).changed).toBe(false);
	expect((await ledger.observe(spec.id, stall('old', 1, 199))).changed).toBe(false);
	await ledger.observe(spec.id, stall('fresh', 1, 205));
	expect((await ledger.observe(spec.id, { ...progress, id: 'p2', epoch: 1, at: 210 })).changed).toBe(false);
	expect((await ledger.current(spec.id)).stallSignals).toEqual(['fresh']);
	await ledger.observe(spec.id, { ...progress, id: 'p3', evidence: 'test-logs-2', epoch: 1, at: 211,
		artifacts: ['logs/p4.txt', 'logs/final.txt'] });
	expect(await ledger.current(spec.id)).toMatchObject({ artifacts: ['logs/p4.txt', 'logs/final.txt'], stallSignals: [] });
});

for (const execution of ['timed_out', 'unknown', 'running'] as const) {
	test(`verified transient with ${execution} execution is not a retry permit`, async () => {
		const { ledger } = await fixture();
		const failure = { attempt: initial.attempt, id: 'f1' };
		expect(await ledger.reserveRetry(spec.id, failure, () => 60_000, async () => ({
			attempt: failure.attempt, failure: failure.id, execution, classification: 'transient', failedAt: 1,
		}))).toEqual({ status: 'unverified' });
		expect((await ledger.current(spec.id)).attempt).toBe(initial.attempt);
	});
}

test('rejects missing, mismatched, permanent, blank or stale execution proof', async () => {
	const { ledger } = await fixture();
	const failure = { attempt: initial.attempt, id: 'f1' };
	const proof = verified(failure, 'ended', 100);
	const rejected = [undefined, { ...proof, failure: 'wrong' }, { ...proof, attempt: 'wrong' },
		{ ...proof, proof: ' ' }, { ...proof, classification: 'permanent' as const },
		{ ...proof, verifiedAt: 99 }, { ...proof, verifiedAt: 100_000 }];
	for (const result of rejected) {
		expect(await ledger.reserveRetry(spec.id, failure, () => 60_000, async () => result)).toEqual({ status: 'unverified' });
	}
});

test('terminal and quarantine proof, 5/10/20s exact backoff, single reservation and hard cap', async () => {
	const { ledger, root } = await fixture();
	const peer = new TaskLedger(root);
	await ledger.observe(spec.id, stall('kept'));
	let attempt = initial.attempt;
	let failedAt = 100;
	const keys = new Set<string>();
	for (const [i, delay] of [5_000, 10_000, 20_000].entries()) {
		const failure = { attempt, id: `f${i}` };
		const verify = async () => verified(failure, i === 1 ? 'quarantined' : 'ended', failedAt);
		const edge = failedAt + 10 + delay;
		expect(await ledger.reserveRetry(spec.id, failure, () => edge - 1, verify)).toEqual({ status: 'backoff', notBefore: edge });
		const contenders = await Promise.all([ledger, peer].map(item => item.reserveRetry(spec.id, failure, () => edge, verify)));
		const winner = contenders.find(item => item.status === 'reserved');
		if (!winner) throw new Error('no reservation at the exact edge');
		expect(contenders.map(item => item.status).sort()).toEqual(['reserved', 'stale']);
		keys.add(winner.key);
		attempt = winner.attempt;
		failedAt = edge + 1;
	}
	expect(keys.size).toBe(3);
	expect((await ledger.current(spec.id)).stallSignals).toEqual(['kept']);
	expect(await ledger.reserveRetry(spec.id, { attempt, id: 'fourth' }, () => 500_000,
		async () => { throw new Error('must not verify after cap'); })).toEqual({ status: 'exhausted' });
});

test('dashboard publishes only allowlisted stall data from the durable ledger', async () => {
	const { ledger, root } = await fixture();
	await ledger.observe(spec.id, stall('one'));
	await ledger.observe(spec.id, stall('two'));
	await ledger.observe(spec.id, stall('three'));
	const expected = { version: 1, generatedAt: 300, limit: 3, items: [{ task: spec.id, consecutive: 3, fenced: true }] };
	const out = join(root, 'dashboard');
	await publishDashboardSnapshot(ledger, [spec.id, spec.id], out, 300);
	const file = join(out, 'task-ledger-stalls-300.json');
	expect(JSON.parse(await readFile(file, 'utf8'))).toEqual(expected);
	await expect(publishDashboardSnapshot(ledger, [spec.id], out, 300)).rejects.toThrow('already exists');
});
