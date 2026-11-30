# Reviewed candidate integration package — not deployment

The sibling correction's complete 82-file reviewed working-tree inventory is preserved under `../release-candidate/`, including intended untracked source and tests. Its README is deliberately unchanged. This directory contains packaging-only operational guidance and verification evidence. No new Git repository was initialized; the parent owns integration into the one canonical upstream repository.

## Exact binding

63-file source/test/scripts + package.json + README SHA-256 (sorted compact JSON path-to-SHA256 map):
`0bf2e248e6af6c458644a3ca989218ec25a3dd1060dece8df4424f4f8733ef18`.

82-file original inventory binding:
`88a11f8ac53caddfd59cf088e3bb529c0b7a8df36e939f7c1b159674270afdc9`.

`candidate-before.json`, `candidate-after.json`, `original-code-hashes.json`, `review-stability.json`, and `REVIEW.md` retain independent-review custody. The source candidate's RESULT is retained inside release-candidate; the workspace-root RESULT is this packaging task's result. Receipt and archive hashes are in workspace-root `release-receipt.json`.

## Regression commands

Working directory: `release-candidate`. No install is required. Use Bun >=1.3.0 (tested installed Bun recorded in receipt).

```sh
/opt/homebrew/bin/bun test test
PATH=/opt/homebrew/bin:$PATH /opt/homebrew/bin/bun run build
/opt/homebrew/bin/bun scripts/local-backlog.ts
# Optional focused regression rerun (not a substitute for full tests):
/opt/homebrew/bin/bun test test/placement-preflight.test.ts test/result-upgrade.test.ts test/operation-receipts.test.ts test/recovery-regressions.test.ts test/dashboard-completion-labels.test.ts test/local-backlog.test.ts
```

Recorded commands: commands.json, tests.stdout/stderr, build.stdout/stderr, backlog.stdout/stderr. The standalone backlog command intentionally reports localVerification=unverified_or_failed and independentReview=required: it did not run --verify or ingest the external review. It is conservative historical classification, not the package verification verdict.

## Operational acceptance checklist

- [x] Independent CLEAN review read; before/after inventories identical.
- [x] Exact 63-file digest verified before copying; all 82 input files hash checked; source trees exhaustively inventoried, with symlinks rejected.
- [x] Complete tracked plus intended untracked reviewed bytes copied without source edits.
- [x] Full suite: 375 pass, 11 skip, 0 fail; 3,617 assertions, 386 tests / 31 files.
- [x] Build passed; bundling is not static typechecking.
- [x] Reviewed bytes rechecked after tests/build. Generated build output excluded from release archive.
- [x] No identity, .git, .gjc, runtime state, DB, dependencies, secrets, or separate source-transfer implementation packaged.
- [ ] Parent attaches authenticated central collection receipt. User specified post-collection sequencing, but no central collection receipt is present in the two supplied inventories; independent review establishes eligibility, explicitly not collection. Packaging does not attest that prerequisite.
- [ ] Parent integrates these exact files into canonical upstream, preserving intended untracked additions and reconciling documented upstream drift. No parallel permanent repository, automatic overlay, commit, push, or integration is performed here.
- [ ] Any modified source/test bytes receive renewed review and tests; this CLEAN label is byte-bound.
- [ ] Runtime activation gets separate explicit approval. Do not launch a persistent service or operate production DB from this package.
- [ ] Remote provider/authentication, remote durability, real quota incident, native Windows (11 skips), live SSH/source-transfer, full accessibility, and static typechecking remain separate acceptance gaps.

## Historical disposition — inclusion does not change status

All ten inherited report entries remain `unknown_missing_receipt` in backlog.stdout. No historical task is marked succeeded; local tests verify only this assembled candidate. Task IDs below are report UUIDs, not reconstructed operational receipts.

| Historical task/report | Included or superseded coverage | Still missing / excluded |
| --- | --- | --- |
| 14c56d1e-ad19-4fa8-b405-f4ed643cca8b | onboarding module and tests included | live enrollment/authentication and original receipt |
| 1daf4244-bd34-41a2-b4d3-4b5484dff837 | approval-contract validation and SDK UI cleanup included; earlier missing-runtime verification superseded only for current bytes by full suite | original execution receipt / production outcome |
| 20d489fd-e374-4575-8660-e4f2d2487397 | completion labels and behavior tests included | deployed UI acceptance / original receipt |
| d358536b-d7c7-41cf-972c-e1511029b8d3 | contrast implementation/tests and historical scoped review included | complete accessibility audit and original receipt |
| d7e44342-67b8-41cc-a8ae-39a8831f4266 | CLI/export placement integration and tests included; ten historical full-suite failures do not recur in current full suite | remote provider acceptance and original receipt |
| bdba41cb-346b-4fc3-ba8b-0a4fd70752ff | audit retained as history; current recovery, route, authority, terminal-projection and no-replay coverage included; superseded for exact candidate by independent CLEAN scope | original operational settlement, remote effects and receipt; not global audit closure |
| b72776ea-99b3-46fe-b03a-d97636416608 | source-transfer review report retained as historical evidence only | separate transfer implementation and its lifetime/resource fixes excluded; not accepted by current CLEAN |
| 8e9af74b-5782-4d94-a81b-47380cf8ee50 | empty historical report retained | no task scope, implementation attribution or receipt recoverable |
| a948f4c0-a749-4891-aed8-3be0b60f0841 | empty historical report retained | no task scope, implementation attribution or receipt recoverable |
| c7d2954f-226e-45d5-b7f6-8fe5a6cf4137 | empty historical report retained | no task scope, implementation attribution or receipt recoverable |
| c710 (excluded source transfer) | none; excluded_no_fix | source-transfer implementation remains excluded |
| 19e1b36a-19f0-405b-871d-17f16efc8e66 | readiness nondisclosure, preclaim route validation, diagnostic retention, holding terminal projection, conservative backlog tool, docs and regressions included | central collection receipt and runtime activation not established here |

Historical reports are provenance, not authority to relabel task status. Failed quota receipts remain blocked; in-flight/unknown side effects remain quarantined and must not be replayed.
