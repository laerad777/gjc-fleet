# P4 task ledgers

Run from the repository root with Bun. Set `FLEET_TASK_LEDGER_ROOT` to override the private local `state/task-ledgers` root. Use a trusted directory on a local filesystem that supports hard links (NTFS on home1). Do not share writer access with workers or edit ledger files by hand.

```sh
bun tools/fleet-guardrails/task-ledgers/cli.ts create task.json
bun tools/fleet-guardrails/task-ledgers/cli.ts observe task-514 observation.json
bun tools/fleet-guardrails/task-ledgers/cli.ts status task-514
bun tools/fleet-guardrails/task-ledgers/cli.ts dashboard-snapshot PRIVATE_OUT task-514
bun test tools/fleet-guardrails/task-ledgers
```

- `create` accepts `{spec:{id,objective,acceptance},initial:{owner,attempt,nextSafeStep}}`. The spec is create-once; `progress/` is a separate, append-only revision sequence. Prepare artifact references before recording substantive progress. Identical initialization is idempotent and does not reset live state. A complete revision is published once, even when two writers race.
- `observe` accepts `{id,kind,attempt,epoch,at}` and, for `kind: "progress"`, `{evidence,artifacts,nextSafeStep}`. Use original stable signal IDs across delivery/replan categories and UTC epoch milliseconds. The coordinator classifies actual substantive progress and provides a stable evidence ID (e.g. a digest-backed verification record); chat, timestamps, replan requests, and another delivery of the same evidence do not qualify. Old attempt/epoch observations are ignored. A retry does not reset the streak.
- The third distinct consecutive stall/replan commits a fence and durable coordinator-review intent (`fence.escalationKey`). A consumer must deduplicate by that key. This tool never sends mail, revokes a lease, changes a live worker, or clears a fence. An existing worker may still be running; a fence is not terminal or quarantine proof.
- A trusted scheduler can call `TaskLedger.reserveRetry()` with a verifier backed by authoritative failure and execution records for the exact prior attempt. Only verified transient failure plus terminal or effective quarantine proof qualifies. Timeout, missing/unknown state, a fence, and a delivery acknowledgement are not proof. Backoff is 5/10/20 seconds from proof availability, with three committed retry reservations total. Only the winning writer receives the fresh attempt plus idempotency key; downstream must use it as a launch idempotency key. Lost/ambiguous launch responses must be reconciled, never replayed as a new launch. There is no production scheduler or messaging adapter enabled by this change.

## #475 Wave 3 dashboard

Canonical service: Oracle loopback `127.0.0.1:18745`, sources in `~/.orca/bots/bot-3/scripts/worker-dashboard-475/`. The staged patch leaves `/snapshot`, SSE, and the unconfigured page unchanged. When explicitly enabled, the page polls a distinct read-only route; the adapter reads only a bounded, private, same-UID JSON sidecar without following symlinks. Missing, invalid, future-dated, and over-90-second-old input is unavailable, not an empty healthy view.

Activation requires the dashboard owner to install `dashboard_hook.py` beside the canonical `server.py`, apply `wave3-dashboard.patch` there after `git apply --check`, and configure `--p4-state-dir` on that service. An approved producer/transport must publish snapshots at a cadence below 90 seconds, preserving private permissions and atomically replacing `task-ledger-stalls.json` in that directory. Transport publishes only opted-in task IDs, counts, fence flags, generation time and version — never full ledgers. Nothing in this topic branch deploys files, configures transport, or restarts a service.

Rollback: remove the optional flag on the next approved dashboard-only rollout; stop sidecar publication. If reverting the code, revert the topic commit and remove only the adapter/patch from the dashboard deployment. Keep the ledger history and evidence. No OCX hub restart is needed by the adapter.

For isolated verification on home1, extract a read-only copy of Oracle's `server.py`, `store.py`, `collect.py`, and `index.html` into a fresh temp directory outside any checkout, then run `python -B tools/fleet-guardrails/task-ledgers/dashboard_canary.py TEMP_DIRECTORY`. The canary applies the patch to a second temporary copy and exercises an ephemeral loopback port and temporary SQLite database, not the live service. On Windows only the Unix file ownership/mode syscall check is substituted; schema and HTTP handler behavior are exercised.
