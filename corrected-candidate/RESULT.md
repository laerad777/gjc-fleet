# Isolated correction result — locally verified; production backlog remains unresolved

## Ownership and custody

Correction workspace (all execution and edits):
`/Users/mose/fleet-pilot-1570298978543599708/.local/workspaces/19e1b36a-19f0-405b-871d-17f16efc8e66-dc98685d-c9f3-44cf-a760-1aead633e615`

Read-only source snapshot:
`/Users/mose/fleet-pilot-1570298978543599708/.local/workspaces/9cf90f03-64c8-4eb8-b6ea-339680f71621-c5eb6fe9-c9bb-4e7f-ad0d-225f4d931938`

Independent prior review read:
`/Users/mose/fleet-pilot-1570298978543599708/.local/workspaces/ce9c36ad-e22e-45bd-b324-381a01d4876d-994d2b0f-870f-49f5-8115-778e24fc4a73/REVIEW.md`

This is new correction ownership, not a restart or replay of the original session. No original session/API/database was queried or modified. No production DB writes, installations, pushes, central exports, or persistent service starts were issued. Full tests create disposable fixture repositories/databases and short-lived local test HTTP/subprocess fixtures. Own `.fleet-identity.json` was preserved; no identities were copied.

The initial snapshot included all 80 reviewable files, including untracked source/tests and reports. `.git`, `.gjc`, `.local`, node_modules, and filenames containing identity were excluded. Copy inputs rejected symlinks. Source hashes matched before and after copying, and copied bytes matched the inventory. Evidence: `snapshot-evidence.json`, SHA-256 `853f12bd9e271bc826c7eb8577c9a570b0d164695e097f86cc7c05df3e78d59d`.

**Important stability limitation:** the source subsequently changed externally. The later read-only endpoint check found changes to src/dashboard-page.ts, src/dashboard.ts, src/fleet.ts, src/index.ts, src/placement-preflight.ts, test/dashboard-completion-labels.test.ts, test/placement-preflight.test.ts, and test/result-upgrade.test.ts. Exact before/after hashes are in `.local/correction-evidence/source-endpoint.json`. No source writes were issued by this owner, and inspected owned/source files have distinct inodes. Continued original stability cannot be certified. Later source changes were not merged into this correction. An early red-test setup accidentally read the later source version and passed; it is not counted as reproduction evidence. The corrected red tests use hash-matched initial-snapshot source bytes instead. No attempt was made to restore or otherwise alter the externally changing source.

## Working corrections

1. **P1 readiness source disclosure:** explicit metadata-only request construction replaces inputPackage broadcast. Digest/count-only summaries are derived after local content/authorization validation. Hard-ineligible nodes, including disabled and required-node mismatches, receive neither workspace nor Coordinator probes. Eligible nonselected nodes receive no changed-file/object content or authorization reference. The explicitly selected prepare path retains authorized source delivery. Readiness still means availability/import-unverified, not successful import or execution.
2. **P2 initial verifier claim poisoning:** initial verification requires a valid workspace route before claiming verify-test. Missing route leaves no new claim; restoring the correct route verifies once. Historical unknown verify-test claims remain quarantined and are never reset. Cached result-test immutable-artifact upgrade, argv binding, before/after digests, concurrency, rollback, crash recovery and unknown-effect no-replay fences remain covered.
3. **P2 diagnostic loss:** session request queries retain bounded per-source failure codes, including quota-shaped errors, malformed/missing data, subprocess failures and thrown queries. Incomplete requests do not become zero counts or idle/working proof. A successful session-list observation remains independently successful; requestErrors explain the unknown request state. No live provider quota incident was reproduced.
4. **P2 stale docs:** README now describes measured-headroom admission and stored cap metadata, not unenforced concurrency limits as safety caps.
5. **Review-discovered P3:** holding entries copy the already projected executionTerminal flag rather than reading an absent nested result. Regression distinguishes both false and true retained holding proof.
6. **Runnable local-only backlog evidence:** `scripts/local-backlog.ts` inventories untracked files too, refuses symlinks, conservatively classifies report/receipt evidence, and optionally runs local tests/build with absolute Bun. It never writes a Fleet database or relabels production rows. This is a local evidence generator, not a sandbox for arbitrary candidate code and not authenticated production attestation.

Changed correction files relative to the snapshot: README.md; src/placement-preflight.ts; src/fleet.ts; src/dashboard.ts; test/placement-preflight.test.ts; test/result-upgrade.test.ts; test/dashboard.test.ts; test/recovery-regressions.test.ts. Added scripts/local-backlog.ts, test/local-backlog.test.ts and snapshot-evidence.json. This RESULT replaces the inherited historical consolidation RESULT; that original remains untouched in the source workspace. No formatter is configured or installed.

## Reproductions and final executed verification

All commands below ran in the correction workspace using `/opt/homebrew/bin/bun` (reported 1.4.2 / 744846f84).

Hash-matched original source plus new regression tests, under owned `.local/correction-red/`:

- `/opt/homebrew/bin/bun test ./.local/correction-red/test/result-upgrade.test.ts --test-name-pattern 'route cannot consume the initial'`: **0 pass, 1 fail**, 14 filtered, 2 assertions. Original incorrectly persisted a verify-test claim after pre-dispatch route refusal.
- `/opt/homebrew/bin/bun test ./.local/correction-red/test/placement-preflight.test.ts --test-name-pattern 'hard-ineligible destinations|eligible nonselected readiness'`: **0 pass, 2 fail**, 18 filtered, 5 assertions. Original executed hard-ineligible transport and sent full source/object package instead of metadata.
- Logs: `.local/correction-evidence/route-red.stdout`, `.stderr`, `source-red.stdout`, `.stderr`. Fleet source reconstruction was checked against the initial inventory hash; unchanged preflight base was extracted with git show and checked against its initial inventory hash.

Fixed focused safety run:
`/opt/homebrew/bin/bun test test/result-upgrade.test.ts test/recovery-regressions.test.ts test/operation-receipts.test.ts`: **29 pass, 0 fail, 192 assertions** (before final P3 assertion).

Final end-to-end evidence-tool invocation:
`/opt/homebrew/bin/bun scripts/local-backlog.ts --verify > .local/correction-evidence/backlog-verified.json`

It executed:
- `/opt/homebrew/bin/bun test test`: **375 pass, 11 skip, 0 fail; 3,617 assertions; 386 tests across 31 files**.
- `/opt/homebrew/bin/bun run build`: **exit 0**, 21 bundled modules, index/CLI/node entrypoints. PATH included /opt/homebrew/bin so the package's nested bun build resolves locally.
- Inventory stable across both commands; localVerification = passed_local_only; productionStatus = unchanged_unknown. Earlier standalone full tests/build also passed, but this final receipt supersedes them.
- `git diff --check`: passed. No static typecheck, live model/provider, remote-host or native Windows acceptance is claimed. Eleven skipped Windows-native tests are not Windows evidence.

Full command output, hashes and inventory are embedded in `.local/correction-evidence/backlog-verified.json`. Supplemental standalone logs and command hashes: `.local/correction-evidence/commands.json`, tests.stdout/stderr and build.stdout/stderr. The full-root digest in the tool receipt predates this final RESULT update; code hashes below remain the tested bytes.

## Exact final code binding

`.local/correction-evidence/final-code-hashes.json` contains SHA-256 for every src/test/scripts file plus package.json and README.md, including new/untracked files. SHA-256 of that mapping serialized as sorted compact JSON:
`0bf2e248e6af6c458644a3ca989218ec25a3dd1060dece8df4424f4f8733ef18`

Key SHA-256 values:
- src/placement-preflight.ts: `fd6cf65e2a22b492885a04575470b96ab8020b8b1003a54237d0eacb9373c476`
- src/fleet.ts: `e1a2b96a8581e10e4bc4d7ab050218c9e5070b037ffc3ef4e57db09640967c57`
- src/dashboard.ts: `96afb783a6a133b16ce0999911fd407eef81a8894744901c369401b6b31ef985`
- scripts/local-backlog.ts: `35a9145867dad2fa54534431eef1836455b11b7e7108ca63feb8a13648bd6c33`
- README.md: `74003881d49e513003e3eaa3063f2c8d9805a540cb9acb77c2790fcb465ff1d3`

## Running local backlog classification

From this workspace:

```sh
/opt/homebrew/bin/bun scripts/local-backlog.ts
/opt/homebrew/bin/bun scripts/local-backlog.ts --verify
/opt/homebrew/bin/bun scripts/local-backlog.ts --receipts=.local/receipts.json
```

Optional receipts JSON maps report filenames to local evidence objects such as `{ "status": "failed", "failureCode": "provider_quota_429" }`. No receipt is fetched from production. Failed quota evidence remains blocked_quota; c710 is excluded_no_fix; empty/missing receipts are unknown_missing_receipt; in_flight stays unresolved_in_flight. Even completed receipts plus CLEAN prose remain collected_unverified. All collected reports currently lack structured execution receipts here, so none is promoted to success. Report artifact existence is never CLEAN. The excluded c710 source-transfer workspace was not copied or inspected. Separate unintegrated source-transfer work remains excluded, as the prior independent review requires.

## Independent review and remaining blockers

An independent read-only architect review was requested and completed on this node: `agent://3-CorrectionReview`. It inspected the four changed behavioral/tool modules and relevant tests, found no scoped blockers, identified the P3 projection issue above, then confirmed that correction and the empty-receipt classification regression. Final delta recommendation: APPROVE, findings empty. The reviewer did not execute tests and did not review store internals, external runtime behavior or production state. This is not the parent's separate Fleet reviewer or a global CLEAN label.

Remaining blockers to central recovery / production closure:
- Parent must dispatch a separate Fleet reviewer against these exact candidate bytes before any central recovery/export.
- Original receipt remains operationally unresolved/in_flight; accepted followup queue/movement was not established. No original task replay or production relabel occurred.
- External source drift prevents a claim of continued original snapshot stability; reconcile ownership outside this correction before combining later changes.
- Missing/empty receipts remain unknown; actual failed quota runs remain blocked. No live provider quota diagnosis is inferred from empty reports or launcher failures.
- Excluded source-transfer c710 contains no creditable fix; separately reported unintegrated transfer bounds/lifetime work is not accepted here.
- Production settlement/deployment, remote durability, provider execution and native Windows acceptance remain unverified.

Disposition: requested local code defects are repaired with red/green evidence and full-suite/build proof. Production backlog is conservatively classified, not falsely closed.
