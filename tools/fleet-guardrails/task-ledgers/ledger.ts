import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { join } from 'node:path';
import { identifier, publish, readRecord, taskPath } from './storage.ts';

export const STALL_LIMIT = 3;
export const RETRY_LIMIT = 3;
export const RETRY_BASE_MS = 5_000;
export const RETRY_CAP_MS = 20_000;

export type Spec = { id: string; objective: string; acceptance: readonly string[] };
export type Initial = { owner: string; attempt: string; nextSafeStep: string };
export type Progress = Initial & {
	revision: number;
	epoch: number;
	latestProgressAt: number | null;
	artifacts: string[];
	progressEvidence: string[];
	observationIds: string[];
	stallSignals: string[];
	fence: { signal: string; at: number; escalationKey: string } | null;
	retries: number;
	lastRetry: { attempt: string; reservedAt: number; key: string; proof: string } | null;
};
export type Observation = { id: string; attempt: string; epoch: number; at: number } & (
	| { kind: 'stall' | 'replan' }
	| { kind: 'progress'; evidence: string; artifacts: readonly string[]; nextSafeStep: string }
);
export type Failure = { attempt: string; id: string };
export type Verification = { attempt: string; failure: string; classification: 'transient' | 'permanent' | 'unknown'; failedAt: number } & (
	| { execution: 'ended' | 'quarantined'; proof: string; verifiedAt: number }
	| { execution: 'running' | 'timed_out' | 'unknown' }
);
// The scheduler supplies this from authoritative execution/failure records, not worker self-report.
export type Verify = (task: string, failure: Failure) => Promise<Verification | undefined>;

function nonBlank(value: unknown): value is string {
	return typeof value === 'string' && value.trim().length > 0;
}

function timestamp(value: number): boolean {
	return Number.isSafeInteger(value) && value >= 0;
}

function revisionName(revision: number): string {
	return `${String(revision).padStart(12, '0')}.json`;
}

export class TaskLedger {
	constructor(readonly root: string) {}

	async create(spec: Spec, initial: Initial): Promise<void> {
		const path = taskPath(this.root, spec.id);
		if (!nonBlank(spec.objective) || !Array.isArray(spec.acceptance) || !spec.acceptance.length
			|| !spec.acceptance.every(nonBlank) || !identifier(initial.owner) || !identifier(initial.attempt)
			|| !nonBlank(initial.nextSafeStep)) throw new Error('invalid task specification or initial progress');
		const immutable = { id: spec.id, objective: spec.objective, acceptance: [...spec.acceptance] };
		if (!await publish(path, 'spec.json', immutable)
			&& !isDeepStrictEqual(await readRecord(join(path, 'spec.json')), immutable)) throw new Error('immutable task specification conflict');
		const first: Progress = {
			owner: initial.owner, attempt: initial.attempt, nextSafeStep: initial.nextSafeStep,
			revision: 0, epoch: 0, latestProgressAt: null, artifacts: [], progressEvidence: [], observationIds: [],
			stallSignals: [], fence: null, retries: 0, lastRetry: null,
		};
		const history = join(path, 'progress');
		if (!await publish(history, revisionName(0), first)
			&& !isDeepStrictEqual(await readRecord(join(history, revisionName(0))), first)) throw new Error('initial progress conflict');
	}

	async spec(task: string): Promise<Readonly<Spec>> {
		const record = await readRecord(join(taskPath(this.root, task), 'spec.json')) as Spec | undefined;
		if (record?.id !== task) throw new Error('task specification missing or invalid');
		return Object.freeze({ ...record, acceptance: Object.freeze(record.acceptance) });
	}

	async current(task: string): Promise<Progress> {
		const path = join(taskPath(this.root, task), 'progress');
		let revision = 0;
		let current: Progress | undefined;
		for (;;) {
			const record = await readRecord(join(path, revisionName(revision))) as Progress | undefined;
			if (record === undefined) {
				if (!current) throw new Error('task progress missing');
				return current;
			}
			if (record?.revision !== revision) throw new Error('invalid progress revision');
			current = record;
			revision++;
		}
	}

	async observe(task: string, event: Observation): Promise<{ changed: boolean; state: Progress }> {
		const path = join(taskPath(this.root, task), 'progress');
		if (!identifier(event.id) || !identifier(event.attempt) || !timestamp(event.at) || !timestamp(event.epoch)) {
			throw new Error('invalid observation');
		}
		for (;;) {
			const state = await this.current(task);
			if (event.attempt !== state.attempt || event.epoch !== state.epoch || state.fence
				|| event.at < (state.latestProgressAt ?? 0) || state.observationIds.includes(event.id)) return { changed: false, state };
			const next = { ...state, revision: state.revision + 1, observationIds: [...state.observationIds, event.id] };
			if (event.kind === 'progress') {
				if (!identifier(event.evidence) || !Array.isArray(event.artifacts) || !event.artifacts.every(nonBlank)
					|| !nonBlank(event.nextSafeStep)) throw new Error('invalid substantive progress');
				if (state.progressEvidence.includes(event.evidence)) return { changed: false, state };
				next.epoch++;
				next.latestProgressAt = event.at;
				next.progressEvidence = [...state.progressEvidence, event.evidence];
				next.artifacts = [...new Set([...state.artifacts, ...event.artifacts])];
				next.nextSafeStep = event.nextSafeStep;
				next.stallSignals = [];
			} else {
				if (event.kind !== 'stall' && event.kind !== 'replan') throw new Error('invalid observation kind');
				next.stallSignals = [...state.stallSignals, event.id];
				if (next.stallSignals.length === STALL_LIMIT) {
					next.fence = { signal: event.id, at: event.at, escalationKey: `p4:${task}:${state.epoch}` };
					next.nextSafeStep = 'Coordinator review the fence and preserved evidence; do not relaunch.';
				}
			}
			if (await publish(path, revisionName(next.revision), next)) return { changed: true, state: next };
		}
	}

	// Only the CAS winner receives a permit. A lost response leaves the attempt reserved,
	// not safe to reissue. Do not treat reservation as proof that a launch happened.
	async reserveRetry(task: string, failure: Failure, now: () => number, verify: Verify): Promise<RetryDecision> {
		const path = join(taskPath(this.root, task), 'progress');
		if (!identifier(failure.id) || !identifier(failure.attempt)) throw new Error('invalid failure');
		for (;;) {
			const state = await this.current(task);
			if (state.fence) return { status: 'fenced' };
			if (state.attempt !== failure.attempt) return { status: 'stale' };
			if (state.retries >= RETRY_LIMIT) return { status: 'exhausted' };
			const proof = await verify(task, failure);
			if (!proof || proof.attempt !== failure.attempt || proof.failure !== failure.id
				|| proof.classification !== 'transient' || (proof.execution !== 'ended' && proof.execution !== 'quarantined')
				|| !nonBlank(proof.proof)) return { status: 'unverified' };
			const at = now();
			if (!timestamp(at) || !timestamp(proof.failedAt) || !timestamp(proof.verifiedAt)
				|| proof.verifiedAt < proof.failedAt || proof.verifiedAt > at || proof.failedAt < (state.lastRetry?.reservedAt ?? 0)) {
				return { status: 'unverified' };
			}
			const delay = Math.min(RETRY_CAP_MS, RETRY_BASE_MS * 2 ** state.retries);
			const notBefore = Math.max(proof.failedAt, proof.verifiedAt) + delay;
			if (!timestamp(notBefore)) return { status: 'unverified' };
			if (at < notBefore) return { status: 'backoff', notBefore };
			const retries = state.retries + 1;
			const attempt = randomUUID();
			const key = `p4:${task}:${failure.attempt}:${failure.id}:${retries}`;
			const next = {
				...state, revision: state.revision + 1, attempt, retries,
				lastRetry: { attempt, reservedAt: at, key, proof: proof.proof },
			};
			if (await publish(path, revisionName(next.revision), next)) return { status: 'reserved', attempt, key };
		}
	}
}

export type RetryDecision =
	| { status: 'fenced' | 'stale' | 'exhausted' | 'unverified' }
	| { status: 'backoff'; notBefore: number }
	| { status: 'reserved'; attempt: string; key: string };
