# P4 verification evidence

Home1, Windows, Bun 1.4.5 and Python 3.11. Oracle was used only for a read-only copy of dashboard source and bounded HTTP status probes, not for test execution.

```text
bun test tools/fleet-guardrails/task-ledgers
9 pass, 0 fail, 41 expect() calls

bun node_modules/typescript/bin/tsc --noEmit --strict --noUncheckedIndexedAccess --target ESNext --module ESNext --moduleResolution bundler --allowImportingTsExtensions --skipLibCheck --types bun tools/fleet-guardrails/task-ledgers/*.ts
exit 0

python -B tools/fleet-guardrails/task-ledgers/dashboard_canary.py TEMP_DIRECTORY
2 tests, OK
Isolated loopback: disabled=404 enabled=200 stale=503 foreign-host=403 POST=501 snapshot unchanged
Chromium rendered the fenced task from the read-only endpoint
```

The canary patched a disposable copy of the canonical server and used a temporary SQLite database. The Windows canary substituted the POSIX mode/UID/no-symlink filesystem check; it ran the actual response handler and schema validation. No production fence or escalation was issued.

Oracle read-only baseline, dashboard on `127.0.0.1:18745`:

```text
SHA-256 of canonical server.py and home1 canary input:
9b34b05e0dc2b138ac43d2ee27482a9b0d0f79813b02b8ae69b3cf879d4a5563
/                    200
/snapshot            200
/task-ledger-stalls   404 (P4 not deployed)
```

The adapter remains staged in source. Live activation requires approval to install the adapter and change the dashboard service's launch arguments on Oracle, plus a producer/transport for private snapshots. The production scheduler/verifier and coordinator notification consumer were not wired. No production files or worker state changed. Rollback: leave the flag unset; if deployed later, disable the flag and sidecar publication on the dashboard's own rollout path, keeping the ledger history.
