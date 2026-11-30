# Archive transition result

## Scope and baseline

Implemented in the assigned private workspace at base `9c3a1ee4d0c1a3f9e3870667b62f01db89d52693`. No commits, pushes, production DB access/mutations, service changes, or edits to other workspaces. Existing untracked `.fleet-identity.json` was left untouched.

## Delivered behavior

- `FleetStore.archive(id, evidence, actor = "operator")`, `Fleet.archive`, and `task archive ID --evidence FILE`.
- Only `blocked_unknown`, `cancel_unknown`, and `failed` may transition. All other phases refuse. Archived is local administrative state, not an accepted remote observation status.
- Evidence shape: `{capturedAt: ISO timestamp, nodeId: original node ID, sessionList: raw public broker session-list response}`. Requires a successful version-2 all-scope broker result, no warnings/partial/pagination, explicit session liveness and locators, and a capture age from zero to five minutes. This is supplied evidence, not an authenticated remote probe: the caller must supply an honest capture time and correct original-node response.
- Live original sessionId, taskId/attemptId, or task/attempt identifiers in cwd/string-valued locator fields refuse archival. The transition does not kill or cancel sessions.
- Task, operation, receipt and result history are retained. Original phase/reason/result are retained in `archivedFrom`; `archivedAt`, `archiveActor`, `archiveEvidenceDigest` are stored. One audited `archived` event includes digest/time/actor; `released` is appended only when previously held. Identical evidence and actor are idempotent; differing re-archive requests refuse. Exact idempotent replay remains possible after the evidence ages out because it does not perform another transition.
- Late observations/cancellation completion cannot resurrect an archived task. Archived tasks cannot reserve a new attempt.
- Dashboard API separates `tasks` and `archivedTasks`; archived history is not subject to the active task display limit. Archived entries are excluded from trouble/outcome and pipeline reached/in-flight counts. Total task count retains historical rows. The page shows a collapsed archived section with original phase/reason.

## Changed files

Tracked modifications: `README.md`, `src/cli.ts`, `src/contracts.ts`, `src/dashboard-page.ts`, `src/dashboard.ts`, `src/fleet.ts`, `src/store.ts`.

New deliverables: `test/archive.test.ts`, `RESULT.md`, `archive-transition.patch` (patch excludes itself).

Existing unrelated untracked file: `.fleet-identity.json` (not included in the patch).

`src/index.ts` already exports all contract types, so the new evidence type needs no additional export. `src/core.ts` observation validation intentionally remains unchanged: external observations must not request administrative archival. No new dependencies or formatter configuration were introduced.

## Verification and exact exits

Runtime: Bun 1.4.4 (38afee6c8).

- Initial `bun test test/archive.test.ts`: exit 0, 23 passed.
- Intermediate strengthened fixture run: exit 1, 23 failed because the new test fixture used table `events` instead of actual table `audit`. Corrected the fixture; no tests were suppressed.
- `bun test test/archive.test.ts && bun test && bun run build`: exit 1 overall. Focused tests passed (23/23); full suite had 285 pass, 11 skip, 10 fail; chained build did not run.
- Baseline attribution: exported commit `9c3a1ee` into this workspace's ignored `.local/archive-baseline` (not another workspace), then ran `bun test test/operator.test.ts test/sdk-ui.test.ts` there: exit 1, 84 pass, the same 10 failures. Nine operator UI tests reject an existing `approvalContract` input with `Unexpected field`; one sdk-ui cleanup test receives original registration ACK mismatch instead of expected AggregateError. These pre-existing unrelated failures were not hidden or modified.
- Final focused behavior integration: `bun test test/archive.test.ts test/dashboard.test.ts`: exit 0, 35 pass, 0 fail, 191 assertions. Includes temporary SQLite transition/refusal/history/idempotency tests, live matching, stale/partial evidence, CLI and read-only behavior, dashboard API, and execution of the actual page script to verify collapsed history and original reason. No source-regex tests.
- Final complete `bun test`: exit 1, 290 pass, 11 skip, 10 fail, 311 tests, 2725 assertions. Full-suite success is NOT claimed.
- `bun run build`: exit 0; builds index/CLI/node entries into this workspace's `.local/build`.
- `git diff --check`: exit 0.

## Supplied production evidence: expected dispositions only

Read-only evidence directory: `/Volumes/Data/dev/gjc-fleet/.local/archive-evidence-1570349530166202369`. No production rows were archived.

All ten listed rows have an eligible `blocked_unknown` phase. Nine belong to HOMEPC. The supplied HOMEPC broker list shows no live task/session match for those nine:

- `0acdf252-b56e-470b-8dad-2c665b6c8b59`: session `466b2a54-6769-47dd-88dd-f66dff36947a`, explicit `live:false`.
- `fadc367a-63c6-4098-9565-62f3ec0ad909`: session `365d4b3b-9713-41d4-b123-54c7d9438193`, explicit `live:false`; stale active/running fields in the task snapshot do not override this session liveness observation.
- `016baec7-f632-46f8-8f5d-7ba36b1c6cac`: locator-matched session `cdcbe35f-b3fc-4d7d-a78e-98e31210684d`, explicit `live:false`.
- `a2640a80-6e4b-40a5-b10f-b44515e98618`, `6c85cc34-a74b-4eb5-92b3-1409478c7394`, `c8c2f78e-1c5f-4cec-b9db-63efdfff9a3b`, `c3694376-4038-4a03-b1d1-367776feac45`, `bcc3bd74-f534-47ff-b3ba-46712ca56b14`, `0520be72-84a1-447d-be07-c308299818a8`: no task/session match in supplied HOMEPC list.

These nine are candidates only, not current authorization or guaranteed acceptance: the provided files lack the required capture/node wrapper and the reduced task snapshot omits attempt IDs. A genuinely fresh, complete original-node list must also be checked against the retained original attempt identity when actually executing the transition. Do not relabel this historical capture as fresh.

`41341745-50d4-4f39-b9ad-39a8cc2d380d` belongs to `thread-clawhip-local`; HOMEPC evidence cannot establish absence on that different node, so it must remain unchanged pending correct fresh node evidence.
