# Explicit node onboarding

Owned files only: `src/onboarding.ts`, `test/onboarding.test.ts`, `RESULT.md`. No dependencies added; no CLI/package/export changes. Existing NodeConfig and ReadinessCheck contracts are reused. Fleet SQLite nodes/audit contracts remain unchanged; enrollment adds an atomic `onboarding_hosts` identity table without rewriting legacy nodes.

## Integration

Standalone entrypoint (no cli.ts integration required):

```sh
/opt/homebrew/bin/bun src/onboarding.ts validate registration.json
/opt/homebrew/bin/bun src/onboarding.ts discover registration.json
/opt/homebrew/bin/bun src/onboarding.ts preview registration.json /explicit/existing/fleet.sqlite
/opt/homebrew/bin/bun src/onboarding.ts enroll registration.json /explicit/existing/fleet.sqlite --confirm-enroll
```

Module exports: `validateRegistration`, `probeRegistration`, `discover`, `preview`, `proofBoundaries`, and `Registration`. The owning CLI lane can import these directly. `preview(path, registration)` is read-only by default. Only `{ enroll: true }` permits inventory insertion; existing databases only, never implicitly create one.

Registration JSON contains:

- `node`: complete existing NodeConfig, including explicit OS/architecture, repository allowlist, workspaceRoot, Coordinator transport, workspace/helper transport when applicable, operations and model settings.
- `physicalHostId`: explicit stable physical-machine identity; do not use thread labels or distinct VM names to imply additional capacity.
- `authenticatedTransport: true`: operator attestation that the existing transport uses known credentials and trusted host identity. This is not an authentication bootstrap or independent identity attestation.
- `paths`: absolute target paths named `executable`, `bun`, `git`, `helper`.
- `source`: `repoId` matching node.roots and exact full `baseCommit`.
- `discovery`: explicit absolute `command` and string `args` running this module with `probe` on the target through an existing authenticated transport. For a deliberately local target, command is the exact Bun executable and args are `["/absolute/path/src/onboarding.ts", "probe"]`. Remote deployments must provide their existing authenticated attach-only wrapper; no username or host-key policy is generated.
- `sharedCapacityConfirmed: true` only after reviewing duplicate physical hosts and unclassified legacy nodes reported by preview.

Discover sends a bounded nonce/digest-bound JSON request over stdin. The standalone target `probe` checks paths, runs explicit Bun/Git version subprocesses, verifies canonical Git root/exact base and writable canonical existing workspace, and initializes/lists the configured Coordinator catalog. It does not execute the GJC binary or workspace helper: accessibility is reported as accessibility, never executable readiness. Run discover explicitly; preview/enroll do not silently execute transports. Enrollment is permitted even for offline hosts, but ALWAYS inserts disabled/unreachable/non-SDK-ready/non-model-ready inventory. Discovery is advisory evidence, not an activation gate.

Coordinator catalog availability, authenticated broker/session authority, and model execution are distinct: the latter two remain explicitly unproven. Configured models/profiles are settings only. No execution-ready claim is made, including when a controlled transport reports reachability. Separate existing verification and explicit activation controls remain necessary.

Duplicate identity checks and plain INSERT happen under BEGIN IMMEDIATE. Existing node IDs cannot be overwritten. VM/host shared capacity and legacy identities require confirmation; confirmation is not a scheduler capacity-accounting implementation. Unknown legacy hosts are conservatively flagged rather than guessed. Metadata, node and audit insertion commit together or roll back together.

No username inference, host-key acceptance, secret copying, installs, restarts, global config writes, production DB access, service mutation, agent delegation, commits or pushes were performed. Explicit supplied subprocess commands are a trust boundary: operators must choose read-only attach commands; arbitrary commands cannot be made safe by declaration.

## Verification

Executed using `/opt/homebrew/bin/bun` (reported Bun v1.4.2):

- `bun test test/onboarding.test.ts`: **4 pass, 0 fail, 15 expect() calls**, 55 ms. Actual temporary FleetStore SQLite databases, dry-run inventory immutability, disabled enrollment, existing-node preservation, shared physical-host confirmation, trigger-induced atomic rollback, and real controlled subprocess nonce/digest handling.
- `bun run build`: **success**, 18 modules bundled; index.js 0.27 MB, cli.js 0.29 MB, node.js 77.97 KB.
- `bun build src/onboarding.ts --target=bun --outfile=.local/build/onboarding.js`: **success**, 7 modules, 22.16 KB.
- `bun test test`: **321 pass, 11 skip, 10 fail**, 3,128 expect() calls, 342 tests across 25 files, 37.43 seconds. One sdk-ui cleanup AggregateError assertion fails; nine operator UI tests fail at the existing task-input validation (`Unexpected field`, including the test expecting `Explicit approval backend`). These are outside the owned files and were not changed. This is not a green full-suite result, and no baseline attribution is claimed.

An initial focused run exposed Bun SQLite requiring explicit `readwrite: true` when opening an existing writable database; corrected and rerun successfully. No live remote host, actual broker authentication, model execution, or production enrollment was tested.

