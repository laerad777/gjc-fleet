# Independent read-only review — CLEAN

## Verdict and recovery eligibility

**CLEAN for the reviewed local correction candidate. No scoped blocking findings remain.** The candidate remained byte-identical between this review's before/after inventories, the P1/P2 gates pass, and real full tests and build pass in an owned isolated snapshot. **Task `19e1b36a-19f0-405b-871d-17f16efc8e66` is eligible for central recovery of these exact reviewed bytes, including intended untracked source/tests.** This report does not perform or authorize production activation, relabel historical effects, or establish remote execution/deployment. No central collection/export was performed.

Candidate:
`/Users/mose/fleet-pilot-1570298978543599708/.local/workspaces/19e1b36a-19f0-405b-871d-17f16efc8e66-dc98685d-c9f3-44cf-a760-1aead633e615`

Reviewer workspace:
`/Users/mose/fleet-pilot-1570298978543599708/.local/workspaces/fc2f7172-11f1-4811-9565-ba49c5e30d92-1a3bb765-9893-48fc-b2ba-3fd4b797423b`

I read the candidate RESULT.md and sibling `ce9c36ad-e22e-45bd-b324-381a01d4876d-994d2b0f-870f-49f5-8115-778e24fc4a73/REVIEW.md`. Review and tests were performed independently here, without delegation to the implementation session. Candidate files were not edited or executed in place. The user's updated original-correction `executionTerminal: true` is supplied operational context, not an independently queried session receipt; this review did not replay, query, or mutate original sessions. Earlier upstream drift documented in RESULT is not erased by this verdict: this verdict binds the correction candidate, not the changing upstream workspace.

## Custody and digest

Candidate HEAD is `9a6510713d5e7727249289374f84c8f0404c782e`; the review binds working-tree bytes, not HEAD alone.

Before and after: **82 reviewable files, identical**. Aggregate is SHA-256 of the sorted compact JSON mapping relative filenames to SHA-256 file hashes:

`88a11f8ac53caddfd59cf088e3bb529c0b7a8df36e939f7c1b159674270afdc9`

Inventory evidence: `candidate-before.json`, `candidate-after.json`, `review-stability.json`. Scope is tracked plus nonignored untracked reviewable files, excluding identity. Git internals, runtime/state directories and secrets are not a claim of this digest. A directory walk additionally confirmed every src/test/scripts file is inventoried, including untracked files; no symlink was present in inventoried inputs. This is endpoint stability, not a continuous filesystem audit.

The 63-file binding for all src/test/scripts files plus package.json and README.md is:

`0bf2e248e6af6c458644a3ca989218ec25a3dd1060dece8df4424f4f8733ef18`

This exactly matches RESULT.md's final-code digest. Every one of those 63 copied files matched the candidate again after testing. Key hashes:

- src/placement-preflight.ts: `fd6cf65e2a22b492885a04575470b96ab8020b8b1003a54237d0eacb9373c476`
- src/fleet.ts: `e1a2b96a8581e10e4bc4d7ab050218c9e5070b037ffc3ef4e57db09640967c57`
- src/dashboard.ts: `96afb783a6a133b16ce0999911fd407eef81a8894744901c369401b6b31ef985`
- scripts/local-backlog.ts: `35a9145867dad2fa54534431eef1836455b11b7e7108ca63feb8a13648bd6c33`

`review-snapshot/` contains owned copies of src/test/scripts, package.json and public license/provenance/docs required for the tests. No candidate identity, .git, .gjc, .local, environment files or production state was copied into the execution snapshot. No installation was needed. Reviewer-only `test/independent-review.test.ts` was added **after** the exact-candidate full-suite run; it is not part of the candidate digest or handoff.

## Finding disposition and actual safety checks

### Prior P1: disabled-node/source broadcast — CLOSED

Locations: `src/placement-preflight.ts:54-67,118-121,180-213,275-282`.

Readiness construction explicitly selects repo/base/package digest and count/availability summaries, never inputPackage, changed paths/content, Git object bytes or authorization reference. Hard exclusions skip both workspace and Coordinator transport. Eligible but nonselected nodes may receive metadata, not source bytes. Receiver rejects extraneous top-level metadata and summary keys. Availability remains explicitly import-unverified/execution-unproven.

Executed candidate regressions:
- `hard-ineligible destinations receive no workspace or Coordinator transport`: disabled and required-node-mismatched destinations leave a process-invocation marker absent.
- `eligible nonselected readiness carries only identity-bound metadata, never source or object bytes`: captures real child stdin, checks the exact metadata structure/config digest and absence of contentBase64, selected filename, authorization reference and every nonempty changed/object payload.
- `authorized source objects prepare a real workspace without any preexisting target repository`: selected preparation still imports authorized source and produces the expected files; readiness itself is not import proof.

Independent reviewer repro: `test/independent-review.test.ts`, first test, creates an authorized package with a private marker and a disabled destination whose two configured transports would capture stdin if invoked. No process invocation occurs; selection is absent and both probe stages report skipped. **Pass.** No external destination receives source.

### Prior P2: route rejection consumes initial verify-test claim — CLOSED

Locations: `src/fleet.ts:1065-1092,1098-1105`; route definition `:282-295`.

Initial verification now calls `requireWorkspaceRoute(task)` **before** `claimOperation(id, "verify-test", ...)`. Cached upgrade likewise checks the route before `claimResultTest`. Historical unknown claims are checked first and not reset. Route restoration therefore recovers a genuine preclaim refusal without converting an unknown dispatched effect into a retry.

Executed candidate regressions prove initial and upgrade missing-route calls persist no verifier claim; restoring explicit local routing executes once, including initial-cache replay after reopen. The unknown-initial-verifier regression executes the real verifier, loses its response, restores/reopens routes, changes argv and still gets TEST_UNKNOWN with exactly one counter line and no result-test bypass.

Independent reviewer repro: second reviewer-only test uses separate controlled SQLite stores for success and lost-ACK cases. Each initial no-route call refuses with REMOTE_WORKSPACE_TRANSPORT_REQUIRED, no claim and no counter. Restored routing returns verified twice with one actual execution in the success case. The lost-ACK case executes once, throws the injected response loss and refuses a fresh routed Fleet with TEST_UNKNOWN. **Pass.** This is controlled local command evidence, not provider settlement.

### Immutable upgrade and unknown-after-send fences — PASS

Inspected `src/fleet.ts:178-200,1027-1126`, `src/store.ts:851-901,932-938` and the result-upgrade/operation-receipts/recovery tests. The collected manifest remains immutable. A separate result-test claim/receipt binds original task/attempt/workspace/manifest and explicit argv; before/after artifact digests must match the retained bytes. Receipt corruption, artifact drift and verifier mutation are rejected. Failure is retained as tests_failed, not success. Unknown original verify-test cannot be bypassed by result-test. Concurrent callers execute once; caller argv mutation cannot change the durable command. Reopen, receipt-before-accept crash, rollback and read-only paths are exercised.

Lost real verifier responses remain quarantined across reopen and alternate argv. Retained collect proof can be recovered without executor redispatch, while Clawhip's historical command state remains unknown/unknown_no_replay. These are at-most-once/no-replay fences, not a guarantee that a crashed command completed.

### Collected, reviewed, verified and deployed semantics — PASS

`scripts/local-backlog.ts:23-29,45-60` and its executed tests keep completed receipts plus CLEAN prose at collected_unverified; empty/missing receipts remain unknown_missing_receipt; in_flight remains unresolved_in_flight; quota-shaped failures remain blocked_quota; c710 remains excluded_no_fix. Reports alone cannot establish integrated source, accepted implementation, verification, runtime settlement or deployment. The separate excluded source-transfer implementation is not present/accepted by this verdict, and no sibling's historical CLEAN label was inherited.

`src/dashboard.ts:633,715,725-751` preserves executionTerminal in task and holding projections. Controlled false/true terminal-proof regressions pass. Provisional completion stays active/unverified; authoritative execution termination is distinct from successful explicit artifact tests. Executed completion-label tests retain the explicit verified-not-deployed distinction. A real passing verifier upgrades the bound local artifact only, not production correctness or activation.

The prior query-diagnostic concern is also addressed in inspected `src/dashboard.ts:348-393`: bounded per-query source/error codes survive, incomplete requests stay unknown rather than zero/idle. Dashboard tests including quota-shaped controlled errors pass in the full suite. This is not a reproduced live quota event. README now describes measured-headroom admission rather than presenting stored cap metadata as enforced limits.

## Executed verification

Bun: `/opt/homebrew/bin/bun`, version **1.4.2**. All commands ran inside the owned `review-snapshot/`; build PATH explicitly included `/opt/homebrew/bin` for the package's nested bun command. No test skips were suppressed.

1. Exact-candidate full suite (before reviewer test addition):

   `/opt/homebrew/bin/bun test test`

   **Exit 0 — 375 pass, 11 skip, 0 fail; 3,617 assertions; 386 tests across 31 files.**

   Evidence: `full-tests-final.log`, `full-tests-final.stderr`.

2. Build of exact candidate source:

   `PATH=/opt/homebrew/bin:$PATH /opt/homebrew/bin/bun run build`

   **Exit 0 — 21 modules bundled; index.js, cli.js, node.js.**

   Evidence: `build-final.log`, `build-final.stderr`. Bundling is not a TypeScript static typecheck.

3. Focused safety tests plus two independent reviewer repros:

   `/opt/homebrew/bin/bun test test/independent-review.test.ts test/result-upgrade.test.ts test/operation-receipts.test.ts test/recovery-regressions.test.ts test/placement-preflight.test.ts test/local-backlog.test.ts`

   **Exit 0 — 52 pass, 0 fail; 302 assertions; six files.**

   Evidence: `focused-tests-final.log`, `focused-tests-final.stderr`; the reviewer-only test source is retained in the snapshot. Log SHA-256 values are in `review-stability.json`.

### Nonpassing setup attempts, not hidden

The first full-suite attempt failed solely because my initial minimal copy omitted public license-inventory.json: 374 pass, 11 skip, 1 fail/1 error, ENOENT in license.test.ts. I copied the candidate's public license/provenance/doc inputs unchanged and reran the entire suite successfully. Evidence: `full-tests.log`, `full-tests.stderr`. This was a reviewer snapshot omission, not a candidate defect.

The first reviewer-only P2 fixture reused one store for two tasks while its controlled Coordinator always returns one fixed session ID. The second task had no executed identity, so observationDigest correctly refused undefined identity (INVALID_INPUT). The initial focused run was 51 pass/1 fail. I separated the controlled stores, without changing candidate code or assertions, and reran all six focused files successfully. Evidence: `focused-tests.log`, `focused-tests.stderr` and the corrected reviewer-only test. Neither failed setup is counted as a candidate failure or claimed as passing evidence.

## Limits and final boundary

No candidate modifications, installs, global config writes, persistent services, production/shared DB mutations, push or central export occurred. Tests necessarily created disposable fixture repositories/SQLite databases and short-lived local protocol/HTTP/subprocess fixtures under test ownership; those are not original sessions or production activation. No live provider/model, remote authentication/durability, quota incident, deployment or native Windows acceptance is established. Eleven Windows-native tests remain skipped. No static typecheck was run.

This independent review clears the prior P1 and P2 local code blockers for the exact stable candidate. **Eligible for central recovery; not production activation or global backlog closure.** Any later source/test change invalidates this byte-bound verdict and requires re-review. Central recovery must preserve the intended untracked files, rather than using a tracked-only diff. Historical upstream drift and excluded transfer work must not be silently merged under this CLEAN label.
