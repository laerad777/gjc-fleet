# Independent recovery/state correctness audit

**Verdict: BLOCKED — five reproduced correctness defects.** No product fixes were made.

Audited commit: `b67ba007f4025950622564da5b2d9a8eb0577aaa`.
Environment actually used: this separate **Linux x64 host**, `/usr/local/bin/bun` **1.4.4 (38afee6c8)**. All evidence below is local source inspection, existing Bun tests, or explicitly controlled reproductions. **No real model execution, remote-host E2E, live Clawhip/Discord integration, or other-host verification was performed.** Historical live-proof claims in repository documentation are not evidence from this audit.

Scope: Fleet inspect/result semantics; dashboard `completed_unverified`; Clawhip adapter claimed/unknown recovery; node unregister. Only `REVIEW.md` is authored in the worktree. The pre-existing untracked `.fleet-identity.json` was untouched. Temporary SQLite databases, Git fixture repositories, workspaces and subprocesses used by tests/reproductions were local and disposable; reproduction directories were removed. No installed configuration, authentication, installation, service, or product changes; no other agents.

## R1 — P1: same-platform remote nodes silently execute workspace operations on the hub

**Location:** `src/fleet.ts:256-269`; local effects in `src/node.ts:14-131`.

Without `workspaceTransport`, `Fleet.node()` decides that local filesystem execution is safe solely because `node.os === process.platform && node.arch === process.arch`. Those identify platform compatibility, not host identity. A remote Linux/x64 node on this Linux/x64 hub passes. The Coordinator transport is independent and is not consulted before preparing the workspace. The same helper also routes verifier execution and result collection.

**Reproduction actually run:**

1. Create an isolated repository with the existing `repositoryFixture()` helper.
2. Register node `remote-linux`, OS/arch equal to this process, roots/workspaceRoot pointing at that temporary repository/workspace, no `workspaceTransport`, and Coordinator transport `{command: "AUDIT_NO_REMOTE_TRANSPORT", args: []}`. This sentinel represents an unavailable separately configured Coordinator; it does not contact another machine.
3. Submit/admit a task at the fixture's exact base commit; call real `Fleet.start(id)`.
4. Assert that the returned task contains a workspace bearing `nodeId: "remote-linux"` and that its directory exists on this host. The later Coordinator spawn fails, but local preparation has already happened.

Observed:

```json
{"platform":"linux","arch":"x64","nodeId":"remote-linux","localWorkspaceCreated":true,"phase":"blocked_unknown"}
```

**Impact:** a missing remote workspace transport can modify the hub filesystem, run a verifier on the hub, or collect hub files under a remote node identity. Coincidentally matching absolute paths make this particularly dangerous. This reproduction proves the local dispatch defect, not execution on a real remote node.

**Smallest safe fix:** remove OS/arch-based implicit local dispatch. Require an explicit workspace execution route before admission/prepare; using the existing one-shot `workspaceTransport` for local helpers too avoids inventing locality from platform or transport argv. Reject a missing route before creating a prepare intent or workspace. Update local-node setup/callers accordingly. Regression: same-platform node with a remote Coordinator and no workspace route must produce no local workspace or verifier effects.

## R2 — P1: missing runtime command ID bypasses a configured authoritative result query

**Location:** `src/fleet.ts:597-638`, especially `601` and `637`; irreversible shortcut at `537`; result gate at `1004-1008`.

The runtime query runs only when both delivery IDs are strings. If `sdkTransport` is explicitly configured but `runtime_command_id` is absent, the query is skipped. `execution` stays `undefined`, and `(execution === undefined || exactSettlement)` then accepts the weaker metadata branch. Matching sidecar turn labels let that branch set `executionTerminal: true` and release the attempt without an exact runtime result.

This is narrower than claiming all metadata settlement is undocumented: the existing legacy no-SDK path is deliberate. The bug is that **a configured stronger SDK proof requirement is silently skipped when its lookup identity is incomplete**. `UPSTREAM.md:41` says the configured SDK result must bind the original runtime command/turn.

**Reproduction actually run:** real FleetStore/Fleet with an admitted task, recorded `session`/`turn`, and `sdkTransport.command = "AUDIT_MUST_NOT_RUN"`. Inject only Fleet's Coordinator connection, returning:

```js
// read_turn
{
  ok: true,
  turn: {
    session_id: "session", turn_id: "turn", status: "completed",
    final_response: {source: "agent_end"},
    delivery: {
      prompt_acknowledged: true, queued: false,
      runtime_turn_id: "runtime-turn"
      // runtime_command_id deliberately absent
    }
  },
  advisory_status: {authority: "sdk", live: true, is_streaming: false},
  session_state: {session_id: "session", current_turn_id: "turn", state: "completed"}
}
// list_questions
{ok: true, reconciliation: {complete: true}, questions: []}
```

Call `fleet.inspect(id)` twice and count Coordinator reads. Observed:

```json
{"sdkTransportConfigured":true,"runtimeCommandIdMissing":true,"executionReceiptPresent":false,"executionTerminal":true,"held":false,"laterInspectReads":0}
```

**Impact:** the first incomplete snapshot becomes final; subsequent inspection never queries the original execution. Result/test and stop gates can now accept settlement that was never established by the configured authoritative channel.

**Smallest fix:** when `sdkTransport` is configured, require `exactSettlement` regardless of whether the query could be attempted; missing/empty runtime IDs must keep the attempt held. Do not use `execution === undefined` as permission to downgrade authority. Add missing/null/non-string/empty command-ID cases, then verify a later complete exact receipt can still reconcile the original held attempt.

## R3 — P2: unsettled `completed_unverified` is labeled completed and hidden among ended tasks

**Location:** `src/dashboard.ts:581-630,710-735`; `src/dashboard-page.ts:325-328,369-403`.

Fleet intentionally uses `completed_unverified` both for provisional metadata completion (`executionTerminal: false`, held) and settled-but-unverified execution. The dashboard drops `executionTerminal` from its projection, renders both as `완료 · 미검증` (completed · unverified), excludes the provisional task from active/in-flight counts, and `isDone()` moves it into the `종료된 작업` (ended tasks) fold. With only this task present, the main list says there are no ongoing tasks. The folded card's held subtitle still says executing; that contradiction does not repair the completion claim.

**Reproduction actually run:** admit a task, record session/turn, and observe:

```js
{sessionId: "session", turnId: "turn", status: "completed_unverified",
 terminal: false, evidence: {metadataOnly: true}}
```

Use a valid `observationDigest` and event ID, then call real `getDashboardState(store)`. Observed:

```json
{"phase":"completed_unverified","held":true,"executionTerminalProjected":false,"activeTasks":0,"unverifiedOutcome":1,"inFlightTotal":0}
```

Here `executionTerminalProjected: false` means the property is **absent**, not a projected boolean. The visible label/folding consequence was verified from the rendering code, not a browser screenshot. The existing operator test `terminal metadata holds slots until acknowledged nonqueued runtime, live idle SDK and exact terminal session state agree` independently creates this provisional phase for queued/streaming/mismatched metadata.

**Smallest fix:** project the explicit settlement boolean and use it in the label, outcome accounting, pipeline accounting and `isDone()`. Unsettled completion metadata should remain visible as “settlement unconfirmed / still held,” not completed/ended. Reserve “completed · unverified” for terminal execution lacking verification. Do not equate `!held` alone with successful completion. Regression-test both variants and the main-list/fold decision.

## R4 — P1: interrupted inspect claim permanently blocks otherwise valid collection

**Location:** `src/clawhip-control.ts:190-214`, especially the `busy` query at `212` and non-pending return at `203`.

`collectable()` intentionally excludes inspect commands when checking unresolved mutations. The subsequent `busy` query does not: it selects every claimed command for the task. A process interruption after claiming an inspect leaves a durable claimed read. Restart never executes or settles that same claim, so collection is blocked forever by a read-only operation.

**Reproduction actually run:**

1. Use temporary real Fleet/control SQLite and the same injected start pattern as `test/clawhip-control.test.ts`: record original session/turn and let start finish `done`.
2. Inject authoritative terminal observation for that original task.
3. Stage/ingest `inspect` key `interrupted-read`; inject the crash window with `UPDATE commands SET state='claimed' WHERE key='interrupted-read'` **in the disposable control DB only**.
4. Reopen `ClawhipControl`. Stage/ingest a collect with the exact current binding and explicit argv. Staging succeeds.
5. Run collect; then run the original inspect key again.

Observed:

```json
{"interruptedReadState":"claimed","collectState":"pending","error":"Original operation unresolved","collections":0}
```

The original inspect remains claimed; a fresh inspect does not remove it. This is an injected durable crash state, not an actual power-loss experiment.

**Smallest fix:** restrict the `busy` mutation fence to non-inspect commands, matching `collectable()` and the adjacent comment. Keep unresolved start/collect mutations fenced. Add a reopen test for claimed inspect followed by collection; existing interrupted-claim coverage only exercises interrupted **start**.

## R5 — P1: adapter unknown state makes an already durable result unrecoverable through collect

**Location:** `src/clawhip-control.ts:190-194,203,232-235`; existing safe Fleet cache path at `src/fleet.ts:1010-1026`.

A timeout, crash, or exception between Fleet persisting a result and the adapter persisting its receipt leaves `collect` claimed/unknown. Same-key execution only returns that state; every new collect key is rejected by `collectable()`. There is no reconciliation path to return the already validated, durable result even when no verifier or remote operation needs to run. Unknown start likewise permanently disallows collection after later settlement; the reproduced case below needs no judgment about unknown start authority.

**Reproduction actually run:**

1. Start through real Fleet and the existing **controlled Coordinator subprocess**, with a temporary Git repository; the adapter start finishes `done`.
2. Inject an exact terminal observation for the original execution (no model settlement is claimed).
3. Stage/ingest collect with this explicit verifier:

   ```js
   ["/usr/local/bin/bun", "--eval",
    'import {appendFileSync} from "node:fs";appendFileSync("counter.txt","once\\n");console.log("known verifier result")']
   ```

4. Execute through a wrapper that does `await fleet.result(id, argv)` and then throws, simulating loss after the **real test command, manifest persistence and acceptance** have completed.
5. Try the same adapter key, then a new collect key with identical binding/argv. Finally call `fleet.result(id, argv)` directly to prove the cache is usable without rerunning the verifier.

Observed:

```json
{"adapterState":"unknown","persistedManifestStatus":"verified","newKeyError":"Unsettled execution; observation only","directFleetCacheStatus":"verified","verifierRuns":1}
```

**Impact:** the result is not deleted from Fleet's DB, but the adapter collection channel cannot deliver it. This defeats recovery after the exact persist-before-ack crash window. `inspect` remains possible; its command status `done` means the inspection finished, not that the model task succeeded.

**Smallest fix:** add narrowly scoped observation/reconciliation of the original command against a persisted manifest, validating original attempt/session/turn, workspace identity, manifest and verifier argv. Return that retained result without replaying start or verifier, retaining the historical unknown outcome separately. A cache-only path must refuse to fall through to test execution when evidence is absent. Known retained test receipts with only collection outstanding are another safe recovery case, but are not required to fix this proven cached-manifest failure. Do **not** reset unknown commands to pending or generally unblock new mutation keys.

## Focused existing tests actually run

All commands used the requested absolute Bun binary, on this Linux host:

```sh
/usr/local/bin/bun test test/core.test.ts test/execution.test.ts test/operator.test.ts test/clawhip-control.test.ts test/node-unregister.test.ts test/dashboard.test.ts test/dashboard-contrast.test.ts test/storage-faults.test.ts
```

**127 passed, 9 failed, 1,290 expectations, 136 tests across 8 files.** The nine failures are existing UI approval cases in `test/operator.test.ts`, not failures introduced by this documentation-only audit. `validateTaskInput()` rejects `approvalContract` as `Unexpected field` (`src/core.ts:131-142`), before the intended backend/registration/CAS/discovery assertions. The affected cases are explicit UI selection; UI registration; claimed registration recovery; exact CAS; unknown UI answer; incomplete/corrupt/lost discovery; rollback/read-only UI effects. This suite is **not green**. That separate schema defect is recorded as a verification limitation rather than silently broadening this recovery audit into approval implementation.

Isolated reruns:

```sh
/usr/local/bin/bun test test/core.test.ts test/execution.test.ts test/clawhip-control.test.ts test/node-unregister.test.ts test/dashboard.test.ts test/dashboard-contrast.test.ts test/storage-faults.test.ts
```

**78 passed, 0 failed, 879 expectations, 7 files.**

```sh
/usr/local/bin/bun test test/operator.test.ts --test-name-pattern 'missing sidecar turn|terminal metadata holds|known test receipt survives|lost (start|send|read) response|collecting without tests'
```

**7 passed, 0 failed, 51 filtered out, 94 expectations.** Filtering is stated explicitly; this does not erase the nine failures above.

The five additional reproductions were run via `/usr/local/bin/bun --eval "$AUDIT_REPRO"`, with scripts supplied through the environment, assertions enabled, and no new source/test files. They produced the exact JSON summaries quoted above. Existing passing tests mostly establish the current behavior, not absence of these defects: for example, the adapter tests deliberately assert observation-only behavior after unknown outcomes but do not distinguish recoverable durable results from truly unknown side effects.

## Scoped non-findings and limits

- **Node unregister:** no additional blocking defect demonstrated in the requested inventory-only contract. Inspected `src/store.ts:580-610` and ran `test/node-unregister.test.ts`. Disabled-node requirement, live-phase refusal, atomic delete/archive rollback, repeated unregister, preserved task/operation/receipt history, retained unknown holds and original node snapshots, and read-only rejection are covered. Unregister is explicitly **not** a remote fence or task settlement. Fleet continues to use the retained attempt snapshot; removing inventory must not be represented as stopping a remote session.
- **Unknown side-effect replay:** no replay was demonstrated. Existing effect claims and adapter non-pending handling prevent replay across duplicate keys/reopen in the tested cases. R4/R5 are overblocking/recovery defects; fixes must not weaken the unknown-effect fence.
- **Fleet result recovery:** the existing retained-test-receipt collection-failure test passed, as did explicit argv conflict checks. R5 is the adapter preventing access to an existing Fleet recovery capability, not a claim that Fleet always reruns tests or discards manifests.
- **No full-suite or live acceptance claim:** these results do not prove real model completion, remote filesystem locality, remote session retirement, or cross-host durability. Coordinator/protocol responses and the explicitly noted terminal observations were controlled/injected. Actual subprocess evidence is local Bun execution only.

**Release recommendation:** fix R1/R2 before allowing remote routing or authoritative completion claims; fix R3 before representing completion in the dashboard; fix R4/R5 before claiming adapter recovery preserves result delivery. Preserve the no-replay boundary throughout.

