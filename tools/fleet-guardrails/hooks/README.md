# Fleet hook kit (Wave 1)

Local Bun/Git commands only. Nothing installs hooks, removes worktrees, modifies live memory/skills, or makes model requests. Use Bun 1.4+ and Git 2.44+. Examples use `H=tools/fleet-guardrails/hooks` in Bash; use the corresponding paths in PowerShell. Invoke with `bun --no-env-file` and an operator-owned absolute script path in the hook host.

```sh
bun --no-env-file "$H/cli.ts" run completion RECEIPTS SOURCE EVENT_ID RULE_VERSION stderr STATE [MODE]
bun --no-env-file "$H/cli.ts" run prefix RECEIPTS SOURCE EVENT_ID RULE_VERSION json POLICY APPROVAL_OR_DASH
bun --no-env-file "$H/cli.ts" mode "$H/mode.json"
bun --no-env-file "$H/cli.ts" set-mode MODE_FILE enforce 2026-12-09
bun --no-env-file "$H/cli.ts" protect-worktree WORKTREE EXISTING_ARCHIVE_DIR
bun --no-env-file "$H/cli.ts" record-defect DEFECT_LOG DEFECT_ID
bun --no-env-file "$H/cli.ts" validate-rules POLICY
bun --no-env-file "$H/cli.ts" run-fixture "$H/fixtures.json" "$H/rule-versions.json"
```

- **Hook adapter:** Map source and rule version from trusted config and pass a stable, per-delivery event ID (stable across retries, new for a new attempt). Pass argv as separate process arguments, not shell-interpolated hook input. `completion` accepts the host payload with `session_id` and optional `stop_hook_active`; `prefix` expects `{"argv":["sample","write"]}` normalized by the adapter. `stderr` blocks with exit 2; `json` emits a `PreToolUse` deny or a completion `decision:"block"` with exit 0. A prefix `prompt` blocks so the host can route it to a human; it does not auto-approve. Set the host's own launch failure/timeout policy to block, with a deadline longer than the 3s inner check timeout. Roll back completion to observe or disable its hook in the host; prefix without an approval record (`-`) is shadow only.
- **Receipts:** Use a dedicated local JSONL path in an existing operator-owned directory. Each new `(source,event_id,rule_version)` runs one read-only check. Replays log `duplicate` and reuse the saved verdict, including denials. Appends publish via same-directory atomic replacement while preserving all prior bytes; damaged rows are ignored. A busy/interrupted lock fails closed; retry with the same key after the owner finishes. Clear a stale `.lock` directory only after independently proving its owner is gone. Use a new version for config/policy changes; rotate the journal only after the replay/session window closes.
- **Completion:** Default checked-in config is observe (`would-block`, exit 0); `mode` shows `switchedAt` + seven days. Review an actual week of observation before `set-mode`; no timer auto-enables enforcement. State is caller-attested JSON, e.g. `{"session_id":"sample","testEvidence":{"command":"bun test","resultRef":"receipt-1","passed":true},"leftoverPaths":[],"retainedSessions":[]}`. The kit checks record presence and fields, not the referenced test artifacts or filesystem paths. `stop_hook_active:true` or two prior enforced completion blocks in the same source/session permits the next distinct event; observe warnings and retries do not count. Keep state/config/receipts outside worker-writable locations.
- **Worktree protection:** Preflight only. A caller must hold the fleet writer lease from before preflight through any removal. `clean` or `snapshot-verified` are the only successful outcomes. Unpushed means current HEAD ancestry absent from local remote-tracking refs (no fetch); its bundle is self-contained. `dirty.tar` stores porcelain `status.z`, staged `index.patch`, and raw surviving dirty files; status records deletions. Checksums and HEAD are recorded in `snapshot.json`; recheck checksums before recovery. Unsafe/special paths, directory summaries, indexed submodules, configured content filters, oversized dirty files and inspection uncertainty refuse removal. Store archives in an access-restricted directory; they may contain private checkout data. Do not use this as a substitute for a writer lease or general-purpose backup.
- **Rules:** JSON data-only `prefix_rule` array with exact argv tokens (arrays of alternatives allowed), `decision`, `match`, `not_match`; overlapping rules resolve `forbidden > prompt > allow`. This is not a Starlark parser or a shell parser. The policy also has `author`, `rule_version` and `shadowSince`. An operator-owned approval must have `approver`, `rule_version`, `rulesSha256` (from `validate-rules`) and `approvedAt` at least seven days after shadow began and no later than now. Same identity is disallowed. Use canonical actor names from the approval system; the kit does not authenticate identities. Recurrence two emits a proposed memory line → skill/path rule → hook ladder; no promotion is applied.

## Integrity and checks

```sh
bun --no-env-file "$H/cli.ts" verify-manifest "$H/hook-manifest.json" cli.ts
bun --no-env-file "$H/cli.ts" regenerate-manifest "$H/hook-manifest.json" cli.ts completion.ts gate.ts integrity.ts rules.ts storage.ts worktree.ts
bun --no-env-file "$H/offline-test.ts" # runs bun test with model credentials removed
bunx --no-install tsc -p "$H/tsconfig.json"
```

The wrapper verifies its runtime modules on every `run`. The manifest is relative to its parent and regeneration explicitly prints added/removed hashes. Protect the actual verifier/bootstrap, manifest, paths and Git installation with operator-owned permissions. In production, launch an independently trusted verifier **before** executing a repository hook; a writable wrapper cannot prove its own trustworthiness. Run tests with model credentials unset; they install fail-fast network guards and use local-only Git fixtures.
