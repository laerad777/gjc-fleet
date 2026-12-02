# Harvest planner

Run `bun tools/fleet-guardrails/harvest/cli.ts INPUT.json` from the repo root. Supply inputs in FIFO order:

```json
{
  "changes": [
    { "id": "pr-1", "paths": ["packages/app/package.json"] },
    { "id": "pr-2", "paths": ["packages/app/bun.lock"] },
    { "id": "pr-3", "paths": ["docs/team.md"] }
  ],
  "options": { "max_parallel_checks": 2, "batch_size": 3, "bisect_attempt_cap": 12 },
  "failures": [{ "id": "pr-2", "reason": "example check failed" }]
}
```

Use Git-relative, `/`-separated paths as emitted by `git diff --name-only -z --no-renames BASE...BRANCH --` (split on NUL, not whitespace; resolve trusted refs first). `--no-renames` includes both sides of a rename. The CLI only reads the JSON file; it does not run Git, checks, or merges. It returns queue groups, speculative waves, and per-slot results; omit `failures` to see the all-pass scenario. Simulation results are not evidence that a real check ran or permission to merge. To classify without simulating, use `planHarvest` from `harvest.ts`.

- Connected components are independent lanes under the path heuristic. Exact file overlap and changes to dependency manifests/lockfiles in the same directory join lanes, including transitively. Lane order and slot positions come from input order, not sorting by PR name.
- All waves share the same check budget (default 2, clamped to 1–3); independent lanes get a check each before spare capacity is used for speculation. Within a lane, a wave checks cumulative prefixes against the same preceding passed stack. The final prefix can cover a larger batch if slots outnumber check capacity. Slot outcomes are settled FIFO inside a lane. A failure cancels longer pending prefixes in that lane; it does not cancel other lanes.
- Batch size starts at the configured maximum (default 3), halves on failed prefix checks, and grows by one per successful prefix wave up to the maximum. Failed multi-slot ranges are bisected left-first against the updated baseline. The cap counts recovery checks per failed range, not the initial speculative checks. On exhaustion the rest of that lane stays unresolved; independent lanes can proceed.
- Roll back to globally sequential checks with `max_parallel_checks: 1, batch_size: 1`. This still checks only within each lane, selecting the next slot across lanes by input position. No plan emits merge operations.

The classifier does not prove semantic independence, detect cross-directory dependency interactions or case-fold filenames, or model transient and interaction-only failures. The simulation uses fixed failures by slot ID; it does not apply patches or consult real CI. Recheck actual branch heads and required checks before an approved merge.

Run `bun test tools/fleet-guardrails/harvest` with model credentials unset. [GitHub Merge Queue measurement](evidence/mq-measurement.md): blocked for the measured personal repositories.
