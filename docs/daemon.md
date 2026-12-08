# `fleet daemon`: the single owner of periodic work

`bun src/cli.ts --db DB [--local-node-id ID] daemon run [--cycle-ms MS] [--lease-ms MS] [--queue-limit N] [--grace-ms MS]`

`bun src/cli.ts --db DB [--cap MATCHING_CAP] [--read-only] daemon status` (MATCHING_CAP is the `--cap` the agent was installed with, for example `--cap 5`; it may be left out for the default of 2, and a mismatched cap makes the store refuse to open before it reads the lease) (exit 0 alive, 10 not running; 10 is outside the operator exit-code table, where 3 means
`blocked_unknown`)

One supervised loop per Fleet database. While it runs, nothing else needs to poll: the dashboard, scripts and
operators read its published status instead of starting their own observation loops. Every command keeps its
behaviour without the daemon (`poll`, `watch`, `queue reconsider`, `return`, ... are unchanged).

## What one cycle does

The cycle (default 5 s) refreshes a metadata-only scheduling index and dispatches node work through one gate
per node.

- **Index.** `FleetStore.schedulingIndex()` projects scalars only (phase, ids, held, reason, terminal and
  settlement facts, whether a result is stored), extracted by SQLite. No result body, prompt or observation
  evidence reaches the process. After the first full projection, only rows whose task changed since the last
  cycle are projected again. Changes come from `schedulingChanges(cursor)`: every task write commits an audit
  event in the same transaction, and new tasks get a larger rowid. A full rebuild runs every 10 min as a
  backstop.
- **(a) Queue.** Up to `--queue-limit` (default 10, max 100) unattempted queued tasks per pass are re-checked
  with fresh measurements, in rotating order. Each enabled node is measured at most once per pass; a failed
  sample stands for the rest of the pass. Every sample and probe holds only its own node's gate for that one
  call, so a slow or unreachable node does not stop observation or return on other nodes; a node whose sample
  failed, or whose gate stays busy, is not probed. Candidates no node can admit by the fresh sample are deferred with exponential backoff (cycle .. 60 s), and
  no probe or store scan is spent on them. For the others it runs the read-only placement preflight (the one
  `queue reconsider` runs; Coordinator catalog probe, then workspace probe, one call at a time per node) and
  publishes the admissible ones in `status.queue.admissible` (`taskId`, `nodeId`, `checkedAt`); each is
  re-checked after its backoff. **The daemon never reserves or starts a task**: a reservation holds capacity
  and must be followed by a start, and starting sends the task's prompt. The task stays `queued`, holds no
  capacity, and `queue reconsider` places and starts it as before.
- **(b) Observation.** Every observable task is visited round-robin, least recently visited first, with at most
  one observation per task at a time. It goes through `Fleet.inspect(id, {tolerateReadFailure:true})`, the
  existing poll path. Observable means one of:
  - an exact session/turn in preparing, dispatching, active, approval_required, or a non-terminal
    completed_unverified;
  - a read-failure `blocked_unknown`;
  - a receipt-less failed settlement inside its late-receipt window (read-only check, 10 min).

  An observation whose result is identical to the one already applied (same observation digest) writes no
  receipt and no audit row, so a long-lived unchanged task does not grow the store.

  Each node has one in-flight call at a time and a minimum pause between calls: 15 s on win32 (calls take
  30-90 s), 1 s elsewhere. A failed read backs the node off exponentially (5 s .. 300 s); it never marks the
  task unknown, because the tolerant read records an abandoned poll. While a node is backed off after a failed
  call, the next observation first runs a reachability check that writes nothing (the same Coordinator
  connection and tool catalog, then closed); only when it succeeds is a poll issued, so an unreachable node
  adds no `abandoned_poll` row and no task-row rewrite per retry. Unchanged tasks back off 30 s .. 120 s,
  and a change resets the task to 30 s. A slow node delays only its own tasks.

  When a poll was actually issued and `OBSERVATION_UNAVAILABLE` repeats on the same task (reachable node,
  same failed read — for example `transport:execution_query_failed` inside inspect), that task's observation
  interval stretches beyond the ordinary 120 s unchanged max, up to `observeFailureMaxEveryMs` (default 15×
  the unchanged max, 30 min in production). Observation is never stopped permanently and the attempt is never
  completed or replayed; after the second consecutive polled failure the daemon writes a once-per-attempt
  `daemon_note` `observation_repeated_failure_operator_recovery_required` so operators see recovery is needed
  while infrequent polls continue. Reachability-only misses (no poll issued) keep the ordinary unchanged
  ceiling and write no note.
- **(c) Selected custody (opt-in).** Task submission may include
  `"autoCustody": {"paths": ["RESULT.md", "selection.patch"]}`. Paths must be sorted, unique,
  portable exact relative regular-file names under the existing selected-result rules (1..1024;
  no globs, excluded secrets, traversal, aliases or identity marker). The immutable input digest binds
  this instruction at submission, before an attempt exists. It is explicit collection authority, not
  inferred intent from a prompt or a previous failed collection. No field means no automatic collection.

  Only `completed_unverified` or `succeeded` with authoritative terminal success, an exact original
  `terminal_ok` runtime receipt (agent provenance, not cancellation), the bound session/turn/command,
  workspace identity and exclusive original session authority can enter. Live, unknown, failed,
  cancelled, archived/disposed, receipt-less, foreign/unowned and approval-contract attempts are refused.
  Cancellation claims and operator resource release also fence collection. The store rechecks these
  facts in the same transaction as the claim and before saving. An accepted late receipt does not
  bypass the receipt-less settlement refusal.

  One node gate and the existing pacing/lease/rollback rules apply. `Fleet.automaticCustody` calls the
  existing selected `Fleet.result` path with only the submitted paths and **no verifier**. Foreground
  collection of opted-in tasks shares the unique per-attempt `auto-custody` operation claim; it cannot
  change the selector or start a verifier before initial custody. Once saved, existing explicit cached
  verifier upgrades remain operator-driven. Tasks without the field retain existing behavior.
  On opted-in tasks, omitting the selector in foreground `result` (including export/watch callers)
  uses the submitted selection, never full-workspace collection; an explicit different selector is refused.

  Custody candidates share their node's last custody visit time in the least-recently-visited
  ordering: fresh arrivals cannot continually reset custody priority ahead of due observations
  or returns. Eligibility decisions (including refusals) are cached for at most `observeEveryMs`;
  projection changes, change-feed activity (including other tasks' ownership changes), and index
  rebuilds invalidate the cache sooner. Claim and save still recheck authority transactionally.

  The durable claim is made before node contact. Missing files, invalid replies, timeout or a crash
  without saved custody retain it: **no retry, reset, mutation replay or uncertain duplicate**. A successor
  records `custody_claimed_without_saved_manifest_operator_recovery_required_no_replay`; failures also
  have a bounded `custody_failed_CODE_operator_recovery_required` daemon note. Inspect `show`, `events`
  and retained operation evidence; an absent manifest requires operator investigation, not automatic
  re-execution or claim removal. Saved validated custody is authoritative even if the process died before
  writing the operation receipt: cached `result TASK --select ...` and daemon restart do not recollect.
  `custody_saved` logs and the node lane's `inFlight: "custody"` expose successful/in-progress work.
- **(d) Return.** After settlement, `returnResources` runs for a task whose result is collected, whose original
  session authority is recorded, with no cancellation, operator release or node block. The daemon sends at
  most the first idle-only close of an attempt. After an acknowledged close it only re-lists: every outcome
  recorded after that close counts (still listed, listing unavailable, foreign incarnation, liveness unproven,
  busy), and after 3 re-lists it notes `return_needs_operator_relists_exhausted_after_close` and stops.
  Retryable listing outcomes (unavailable, liveness unproven, changed between observations) are retried at
  most 3 times. In every other case it records why, once per task attempt and reason, as a `daemon_note` audit
  event: result not collected, unanswered or refused close, session busy, retries exhausted, and so on.
  Repeated cycles and restarts add nothing.

## Never

The daemon never sends a prompt, answers a question or approval, archives, verifies, dispatches review,
deploys, deletes, collects undeclared outputs, resends anything, or releases a reservation by operator override. Approval-contract
tasks are not observed: their original UI channel belongs to the process that started them.

## Single instance, crash and takeover

The owner lease is a row `daemon:owner` in the existing token-CAS lease table `resource_return_leases`. The key
can never be a node id. The row holds `{owner, pid, host, startedAt, status}`, is renewed every lease/3
(default 30 s lease), and carries the published status (≤ 64 KiB).

- A second `daemon run` is refused (`Another daemon holds the owner lease`, exit 1) while the lease is live.
- If the owner tries to renew or reclaim its lease at or after expiry, the store marks that lease retired.
  The same owner cannot renew, reclaim or release the retired row, even after a restart or a clock rollback.
  Status keeps the original expiry and reports `alive: false`. Reading status alone does not mark a lease
  retired: a wall-clock expiry that no lease writer observed is not recorded.
- A new owner can take over a retired lease even if the clock now shows a time before the original expiry.
  Unless the previous holder is provably dead on this host, takeover of an expired or retired lease is
  followed by a quiet period of one lease before the first node call. A provably dead local holder can
  still be replaced immediately, even before expiry.
- The lease is **not** the effect fence; durable claims are. A close or opted-in collection is claimed (`UNIQUE(attempt_id,kind)`)
  before it is sent, and an unanswered claim is never re-sent, by this daemon or any successor. An
  observation is fenced by the store's poll sequence.
- If renewal fails or the lease is lost, the daemon starts no new call, lets in-flight calls finish, and exits
  with `DAEMON_LEASE_LOST`.
- SIGTERM, SIGINT and SIGHUP stop it gracefully. No new calls start; in-flight calls get `--grace-ms`
  (default 60 s). A clean stop deletes the row only if the daemon still holds it and it is not retired.
  A retired row stays until a successor replaces it. A killed daemon leaves its row to expire.
- **Windows.** Only a console Ctrl+C (SIGINT) in the daemon's own console is a graceful stop. A signal sent by
  another process (`kill`, a service manager's stop) terminates it at once, like a crash: in-flight calls are
  dropped and the lease row stays until it expires (or a successor on the same host sees the pid gone).

**Upgrading a shared DB:** Stop old daemons and upgrade all daemon lease writers for that DB together.
Older versions do not honor the retirement marker.

## Status

`daemon status`, `observability` (key `daemon`, present only while a lease row exists) and the dashboard state
(`/api/state` key `daemon`) all show the same values:

- alive, lease expiry, pid and host;
- cycles, `lastCycleAt`, and whether it is stopping;
- backlog: queued, deferred, observable, due, in flight, awaiting start (reserved by an operator command and
  not started yet), awaiting return;
- queue pass state and the queued tasks admissible now, with their node;
- per node: in-flight call, last success and failure, consecutive failures, next call and backlog.

## Running it as a service (examples; nothing is installed for you)

The Label string in the unit must match the installed LaunchAgent Label exactly.
A dashboard UI process may use a different Label than the daemon example below; always
query the label you intend to manage. Example paths and labels are not a live install.

### Read-only release probe (no restart, no DB)

Before changing a running service tree, identify the process without dumping argv:

```sh
bun scripts/release-probe-readonly.ts --label LABEL [--expect-pid N] [--tree PATH]
```

Reports `SERVICE_PID`, `START`, `CWD`, `LOAD_PATH`, and on-disk `TREE_HEAD` (plain
`.git/HEAD` / `refs/` file reads — not proof of the in-memory load SHA). `LOAD_PATH`
is `unknown` unless an open `src/(cli|daemon|dashboard)*.(ts|js)` file is found.
A matching `TREE_HEAD` alone is not a verified recovery copy.

launchd (`~/Library/LaunchAgents/dev.gjc.fleet-daemon.plist`, `launchctl bootstrap gui/$(id -u) PATH`):

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>Label</key><string>dev.gjc.fleet-daemon</string>
	<key>ProgramArguments</key>
	<array>
		<string>/opt/homebrew/bin/bun</string>
		<string>/Users/YOU/fleet/src/cli.ts</string>
		<string>--db</string><string>/Users/YOU/fleet/.local/fleet.sqlite</string>
		<string>daemon</string><string>run</string>
	</array>
	<key>WorkingDirectory</key><string>/Users/YOU/fleet</string>
	<key>RunAtLoad</key><true/>
	<!-- Restart after a crash or a refused second instance, not after a clean stop. -->
	<key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
	<key>ThrottleInterval</key><integer>30</integer>
	<!-- launchd sends SIGTERM, then SIGKILL after this many seconds: keep it above --grace-ms. -->
	<key>ExitTimeOut</key><integer>90</integer>
	<key>StandardOutPath</key><string>/Users/YOU/Library/Logs/fleet-daemon.log</string>
	<key>StandardErrorPath</key><string>/Users/YOU/Library/Logs/fleet-daemon.err</string>
</dict>
</plist>
```

`bun scripts/launchd-daemon.ts render|install|uninstall` renders, installs or removes the same kind of plist
(`--label` defaults to `com.gjc.fleet.daemon`; install and uninstall are dry runs without `--apply`). Its log files
default to `~/Library/Logs/gjc-fleet/<dir>/daemon.out.log` and `daemon.err.log`, one directory per label, so two
agents on different databases never share a log file. The directory is the label with uppercase letters and "_" escaped (`A` becomes `_a`, `_` becomes `__`) so labels that differ only in case stay distinct on a case-insensitive volume. A name that would exceed 200 bytes (a long label with many capitals) is shortened to its first 150 bytes, `~` and 32 hex characters of the label's SHA-256, which keeps it under the 255-byte filename limit; distinct labels collide only with negligible (2^-128) probability. `--log-dir DIR` overrides the directory. On Windows the default derives from `homedir()` (a drive-letter path the plist cannot use), and `--bun`, `--repo`, `--db` and `--log-dir` are rejected when they use drive-letter paths too, so pass absolute POSIX paths for the target Mac for all four (for example `--log-dir /Users/YOU/Library/Logs/gjc-fleet`) for `render` or `install` to proceed. Windows only renders the plist or previews an install or uninstall (a dry run): `install --apply` and `uninstall --apply` stop with `install_requires_macos` or `uninstall_requires_macos` there, so lint the rendered plist and run the apply on the target Mac. Before `install --apply`, render the plist and lint it: `PLIST="$(mktemp)" && bun scripts/launchd-daemon.ts render --bun "BUN" --repo "REPO" --db "FILE" [--label L] [--log-dir "LOGDIR"] [--cap N] > "$PLIST" && plutil -lint "$PLIST"` should print `OK` (`mktemp` creates a new private file, so the shell never writes through a predictable name in the shared temporary directory; delete it afterwards with `rm -f "$PLIST"`). Replace `BUN`, `REPO` and `FILE` (and `LOGDIR`, when you pass `--log-dir`; it is a different directory from `REPO`) with the same values you pass to `install` (pass the same optional `--label`, `--log-dir` and `--cap` to both commands, and drop the brackets); Do not apply a plist that fails the lint.

Trusted paths: a registered agent gives the Bun binary and the Fleet checkout it names standing permission to run at every login and restart, and apply checks only that Bun is executable and the entry point is readable, not who can change them. Keep both paths, and every directory above them, writable only by you (or root); if another local user can modify or replace them, they can run their code as you at the next login without another apply. The same holds for everything below the checkout root: Bun runs the entry point and every module it loads from the checkout as you, so the checkout's files and subdirectories, and any symlink targets they resolve to (each target and every directory above it, since write permission on a parent directory lets another local user replace the target), must also be writable only by you (or root). Apply does not check them. A preload named in the checkout's bunfig.toml (or in a config file selected with --config) can live outside the checkout and is no symlink target (a relative entry resolves from the agent's working directory, not the config file's directory): Bun runs top-level preloads before the entry point, so each preload file, and every directory above it, must also be writable only by you (or root). If the Bun path is a symlink, launchd runs the resolved target, so the target and every directory above it must also be writable only by you (or root); apply checks only that the target is executable, not who can change it. Apply safety: `--apply` (never a dry run) can write outside `LaunchAgents` and the log directory: it creates the lock file `launchd-apply.lock` in `Library/Application Support/gjc-fleet` under the account's recorded home (one lock per user for the GUI domain, whatever HOME or TMPDIR says, and in a place no other local account can occupy before the first apply) and leaves it in place, even when there is nothing to install or remove. Install also opens an existing database read-only to check its format (when a cleanly closed WAL database cannot be opened read-only, the check copies the main database file into a private `gjc-probe-*` directory under the system temporary directory, probes the copy, and removes it afterwards, so allow room for one copy of the database there); for a database in WAL mode that open can create `<db>-wal` and `<db>-shm` beside it, and they can remain afterwards (it runs only after the overlap checks pass, so a refusal at one of those checks leaves none; a later refusal, such as one of the log files or of a registration, can leave them: make sure no process holds the database open, then delete the empty files). Under the lock, when the database or log directory has no entry whose name changes under a case swap, install also creates and removes a short-lived `.gjc-case-probe` file in that directory (or in its nearest existing ancestor when the directory does not exist yet, so it can sit outside both) to learn whether that volume folds case; if the removal fails it stops with `case_probe_not_removed` and names the file, which you delete by hand before retrying. On a first install (the database absent at the format probe) install refuses with `db_created_during_install` when another process creates the database before bootstrap, since that database picks its own cap and the installed daemon would refuse it on every start, and a database the probe checked is refused with `db_replaced_during_install` when its identity (device, inode, size and modification times) changes before bootstrap: in both cases the cap and format of the database the daemon would open were never checked, so check its cap and format, then run install again. Nothing is awaited between that check and bootstrap, but the probe and the check are not atomic, so keep other Fleet processes that could create or replace the database stopped until install completes. The guard compares the main database file's identity, and a maintenance connection can commit changes (a cap change included) through the WAL without touching that identity: the guard then accepts a database the new daemon refuses on every start, so keep maintenance writers stopped until install completes too, not only processes that create or replace the file. A dry run creates nothing. A lock path that is a symlink, not a regular file, or a hard link to another file is refused (`apply_lock_is_symlink`, `apply_lock_not_regular`, `apply_lock_is_hard_linked`) before its mode is touched. A sibling plist that is not well-formed XML, or whose log, database or executable setting cannot be read, stops install with `sibling_plist_unreadable` instead of being skipped. One `--apply` runs at a time (an OS file lock, so a second one stops with `apply_in_progress`). Reinstalling over a job that is still loaded under the same label is not done for you: `launchctl bootstrap` fails with `Bootstrap failed: 5: Input/output error` and install puts the old plist back, so stop the job first: before the `bootout`, make sure the log directory you will pass (`--log-dir` or the default) has every existing path component owned by you or root, not writable by group or other, and free of any ACL entry that lets another account add or remove entries or manage the directory's security (`writesecurity` or `chown`: apply refuses those too, since either retakes control of the entries) (inspect each component of the directories both log paths resolve through with `/bin/ls -lde`, so the directory's OWN ACL is listed: plain `ls -le` lists only the entries inside it, and an empty operator-owned 0755 directory can still carry such an entry), because `install --apply` refuses it with `log_dir_untrusted` or `log_dir_untrusted_acl` otherwise and the old job would be left stopped, so choose a trusted log location before the `bootout`, not after; then set `LABEL` to the label you are installing, run `launchctl print "gui/$UID/$LABEL"` and confirm the path it names is the plist in `~/Library/LaunchAgents` you are installing (a job loaded from anywhere else is not yours to stop) and that the loaded arguments and relevant settings it shows match the job you intend to replace (a matching path alone does not prove the loaded definition is yours: another manager can have loaded a different definition under the same label and path, and stopping it stops that manager's job; if you cannot identify the loaded service, leave it running and reconcile it with the other manager first), then run `launchctl bootout "gui/$UID/$LABEL"`, then run install again. If `bootstrap` still fails after that `bootout`, install restores the old plist but does not load the old job again. Every recovery command in this document that names a plist means the exact plist path install printed and used: save that target and use it for inspection, restoration and `launchctl bootstrap` (when install ran with a command-local `HOME` override the plist is under that home, so `"$HOME/Library/LaunchAgents/$LABEL.plist"` in the original shell can name a different file, and the reload would miss the restored plist). A failed bootstrap does not prove nothing was registered, so after EVERY failed bootstrap, even when the plist rollback succeeded, run `launchctl print "gui/$UID/$LABEL"` and confirm the path it names is the intended plist before touching it: if the job is loaded and should not run, stop it with `launchctl bootout "gui/$UID/$LABEL"`, and only when it is absent (or you stopped it) check the restored plist and run `launchctl bootstrap "gui/$UID" "$HOME/Library/LaunchAgents/$LABEL.plist"` yourself if the previous agent must run. After a successful `bootstrap` install checks that launchd holds the label from the plist path it published (a confirmed absence rolls the published plist back); it does not compare the loaded command, database or log settings with the plist, so keep other tools from writing the plist while install runs. Install and uninstall never replace, stop or remove a service that launchd reports as loaded from a different plist path, uninstall also refuses when the loaded job's arguments do not match the plist's ProgramArguments (the plist may have been replaced after the job was loaded: stopping the job would stop that other definition), and install refuses to replace a plist that changed after it was read. The loaded-path check and the `bootout` are not atomic: a service's plist could change between the check and the stop, so this is best-effort protection, not a guarantee against a concurrent plist swap. Stop any editor or tool that writes the plist before running uninstall: the verification and the removal are not atomic, so removal of the verified plist is best-effort, and a file swapped in between can be removed without being read. Uninstall removes the verified plist first (which proves delete permission, including under a directory ACL) and then stops the service; a failed stop attempts to restore the plist when the recovery entry still exists (if it disappeared during `bootout`, there is no plist to restore; if verification fails after relinking, an unverified plist may remain at the live path and load at the next login; if the directory no longer allows new entries, the recovery file remains but the live plist is absent, so check the recovery message to see what remains and verify both the live plist and recovery entry before retrying) (the original file is kept as a second name until the stop succeeds, so its ACL survives where the directory allows adding entries; where it does not, uninstall refuses before stopping or removing anything when the service is loaded; a service that launchctl confirms is absent needs no recovery copy, so there only permission to delete the plist is required). An ACL inspection that fails (macOS `ls -le`) refuses an install that would replace an existing plist. A bootstrap that was reported as failed, or an install interrupted after launchd already registered the proposed job, can leave that job registered and its plist on disk, so it may run (and start at the next GUI login) even though install reported a failure or rolled back: where install warns that it could not restore the old plist (for example because the live file's ACL could not be inspected), restore the old copy or remove the proposed plist yourself, then check `launchctl print "gui/$UID/$LABEL"` and `launchctl bootout "gui/$UID/$LABEL"` if it should not run. Replacing a plist atomically without a file ACL keeps the previous bytes only in memory until bootstrap is acknowledged: if the process is terminated before that, they are gone, and a retry treats the proposed plist as its baseline. After a forced termination of a reinstall (SIGKILL, a crash, power loss), the proposed job may already be registered: before you restore the previous plist from your backup, wait until no `launchctl bootstrap` process is running (every recovery step below waits for this the same way before trusting `launchctl print`, and the wait is not spelled out again), run `launchctl print "gui/$UID/$LABEL"` (with `LABEL` set to the installed label), confirm the path it names is the intended plist, and compare the loaded arguments and relevant settings it shows with the job the attempted install rendered (another manager can have loaded a different definition under the same label from the same plist path after the installer died: the matching path alone does not prove the job is yours). If the registration cannot be identified as the attempted install's job, leave it running and reconcile it with the other manager before you restore or bootstrap anything; only when it is identified, run `launchctl bootout "gui/$UID/$LABEL"` if that job should not run. Before restoring, inspect the live plist: another tool can have replaced it after the installer died, and restoring the backup over that replacement destroys it; if the live plist is not the proposed plist the attempted install rendered, or you cannot tell whose it is, reconcile it first and keep it in place. Then restore the previous plist from your backup and verify it (`cmp`), and when the previous agent must run, first make sure the proposed job is no longer loaded (run `launchctl bootout "gui/$UID/$LABEL"` after confirming with `launchctl print` that it is loaded from this plist path, even though the previous agent must keep running: a still-loaded proposed job makes the next bootstrap fail because the label is taken), then load it again with `launchctl bootstrap "gui/$UID" "$HOME/Library/LaunchAgents/$LABEL.plist"`: a reinstall that was stopped before its bootstrap leaves the previous job unloaded until you do, or until the next GUI login. Keep an external backup of the plist (copy it before `--apply` with `cp -p`, which keeps an ACL; check `ls -le` on both the backup and the restored plist, and restore it as a new live file the same way). If the termination came after uninstall created its recovery link but before it removed the live plist, the original plist is intact but the orphaned recovery name keeps its inode multiply linked, and a later install over an ACL-bearing plist refuses until you inspect that dot-file link (a name containing `.plist.uninstall-` next to the plist) and remove it once you know the live plist is the one you want. On a first install (no previous plist), a forced termination after the plist was published but before bootstrap was acknowledged leaves the new plist in `LaunchAgents` and a job that may already be registered: inspect the live plist and compare it with the plist the attempted install rendered (another tool can have replaced it after the installer exited: if it differs, or you cannot tell whose it is, leave it in place and reconcile it before deleting anything); remove it only when it is the plist the attempted install published and the agent should not run, then wait until no `launchctl bootstrap` process is running and check `launchctl print "gui/$UID/$LABEL"` (with `LABEL` set to the installed label): as with an interrupted reinstall, compare the loaded path, arguments and relevant settings it shows with the job the attempted install rendered before stopping anything (another manager can have registered the same label from the same plist path with different arguments; neither the disk file nor the ended bootstrap identifies the definition launchd holds). If the registration cannot be identified as the attempted install's job, leave it running and reconcile it with the other manager; only when it is identified, `launchctl bootout "gui/$UID/$LABEL"` if it is loaded and should not run. The database format check uses the Fleet code of the checkout that runs the installer, not the one `--repo` names: run install from the checkout you pass as `--repo`. The database format check copies the main database file into a private temporary directory (`gjc-probe-*` under the system temporary directory); a forced termination (SIGKILL, a crash, power loss) or an interrupt (SIGINT, SIGTERM, SIGHUP) during that check leaves the copy behind, so once no install is running, remove only a `gjc-probe-*` directory you can identify as the abandoned probe from that run (created while it ran and holding only its private copy); leave an entry you cannot identify in place. A forced termination (SIGKILL, a crash, power loss) after uninstall removed the live plist cannot run the restore; a `launchctl bootout` it started may still be running, so wait until `pgrep -f 'launchctl bootout'` returns nothing before you restore the recovery link or retry uninstall, then check `launchctl print "gui/$UID/$LABEL"` and the live plist (first set `LABEL` to the affected service's label, for example `LABEL=com.gjc.fleet.daemon`, so the `launchctl print` below names it; and if a plist has appeared at the live path since, inspect it and keep it unless it is plainly the original, since restoring the recovery link over it replaces it): the hidden recovery link next to the plist (a dot-file whose name contains `.plist.uninstall-`) can remain without any message naming it, and the service may not start at the next login. Before restoring or retrying, list the LaunchAgents directory including dot-files, inspect that link and `launchctl print "gui/$UID/$LABEL"`, and only then, when the live plist path is absent, restore it with a hard link (set `RECOVERY` to the full path of the inspected dot-file link and `PLIST` to the exact live plist path the interrupted uninstall used — the recovery link sits next to it in the LaunchAgents directory under the home that uninstall recorded, and a command-local `HOME` override makes `"$HOME/Library/LaunchAgents/$LABEL.plist"` in the current shell name a different file — then run `ln "$RECOVERY" "$PLIST"`, never a plain copy, which would lose the original inode and ACL), verify the restored plist, and remove the recovery name, or run uninstall again. An interrupted uninstall puts the plist back when a recovery entry was retained (when the job's plist was already missing or disappeared during bootout there is no plist to restore, and the bootout is still waited out) and says the stop may already have happened; when another plist has appeared in its place in the meantime, that plist is left untouched, the recovery entry is kept if it still exists, and the message names it. That kept-recovery outcome is not a rollback, and neither is the case that needs no stop: when the job turns out to be gone already, or was stopped, but a plist has appeared at the live path in the meantime, uninstall reports that this is not a complete uninstall, leaves the new plist in place, keeps the recovery entry at the named path, and exits 1. Uninstall does not re-read it: an editor that changed the old inode while the stop ran leaves those changes in the recovery entry, so compare its contents with the expected configuration (`cmp` it with your external backup) before restoring anything from it. Nothing is put back or removed in either case; inspect the named recovery file and the new plist before you decide which one should be installed. A rollback is different: it restores the verified original at the live path. A plist whose contents change while the stop runs (for example an editor that still has it open) is not put back either: the changed file stays at the recovery path. Either way, first confirm no `launchctl bootout` process is still running (`pgrep -f 'launchctl bootout'` returns nothing), then (run `LABEL=com.gjc.fleet.daemon`, or your own label, in the same shell) check `launchctl print "gui/$UID/$LABEL"` and the live plist before running uninstall again, and keep a reported recovery file until you know which plist should be installed. Note that an interrupted uninstall can leave a `launchctl bootout` still running in the background: the stop can complete after the check, and a delayed stop can also unload a job that was registered again in the meantime. A check made while a bootout was still running proves nothing: repeat it after the bootout has ended. If in doubt, wait a few seconds and check again. Before running `install --apply` over an existing plist, copy that plist to a location outside `~/Library/LaunchAgents`. When install reports `rollback skipped` because the published plist's ACL could not be inspected, the proposed plist stays in place and can load at the next GUI login; the previous plist's content exists only in memory and is lost when install exits. Before restoring or removing anything, check which file now occupies the live path: a configuration manager can have replaced it after install exited, and this case also covers an install over a previously ACL-free plist, which the later in-place ACL recovery steps do not. Restore the verified copy when the live path is absent or still holds the plist the attempted install published; leave a live file that already matches the copy in place; if the live file matches neither, reconcile it with the other manager before overwriting or removing it. An interrupted install (SIGINT, SIGTERM, SIGHUP) has two outcomes. Before `bootstrap` has returned 0 it rolls the plist back before exiting; once `bootstrap` has returned 0 and the registration check is still pending, the plist stays in place and the interrupt report says the registration is not verified, so a `RunAtLoad` plist can start the daemon at the next login: in both cases check the live plist and `launchctl print "gui/$UID/$LABEL"` before you retry or decide the agent is removed. In the rollback case a plist published by a first install is removed, while a plist that replaced an existing one is put back as it was, so a previous plist with `RunAtLoad` can still load at the next GUI login, exactly as before the install. The interrupt handler does not stop the job: if `launchctl bootstrap` completed before or after the handler ran, the job can stay loaded even though its plist was removed or restored. After an interrupted install, first set `LABEL` to the label you installed (for example `LABEL=com.gjc.fleet.daemon`), then wait until no `launchctl bootstrap` process is running and only then run `launchctl print "gui/$UID/$LABEL"`; if the job is loaded and should not run, first inspect the path in `launchctl print "gui/$UID/$LABEL"` to confirm it is the intended service, then stop it with `launchctl bootout "gui/$UID/$LABEL"`. A `launchctl print` that ran while bootstrap was still running proves nothing: if you checked earlier, check again after bootstrap has ended. The apply lock is released when the installer exits, but an interrupted install can leave its `launchctl bootstrap` running: do not install the counterpart label (or run any other apply) until no `launchctl bootstrap` process remains and `launchctl print` shows the state, because the counterpart check only sees what launchd already holds. When install reports that `bootstrap` returned 0 but launchd does not hold the label, it attempts a rollback and reports its outcome (`restored`, `removed`, `skipped` or `failed`) but never reloads the previous job. Compare the live plist with your backup first. Only when the rollback reports `restored` and the file matches the backup, `launchctl bootstrap` it yourself if that agent must keep running; on `skipped` or `failed` the live file may be a replacement, so reconcile it before you load anything. If an interrupted uninstall's `bootout` completed after you restored the recovery link, restoring does not reload the job: once the plist is restored and verified, `launchctl bootstrap` it yourself if that agent must run. The same holds for an interrupted uninstall: its `launchctl bootout` can still be pending, so do not register the label again (install or any apply) until no `launchctl bootout` process remains, or the delayed stop can unload the replacement and leave its plist on disk; a later apply cannot see that stop. A forced termination after a first install published the plist can also leave a staging hard link (a dot-file whose name contains `.plist.tmp-`) next to it, and a later install over an ACL-bearing plist then refuses with `target_has_other_links`: list the directory including dot-files, check that no installer is running and that the link is orphaned, remove it, and retry. A `launchctl print` that does not answer within 30 seconds is stopped and treated as unknown, not as absent. That 30-second limit applies only to the installer's own registration check: a `launchctl print` you run by hand has no such timer, so treat a manual query that has not answered as unresolved — do not proceed on it; wait for it to answer (or end it) and check the state again before you stop, restore or register anything. When the interruption came before `bootstrap` returned 0 — before it started, or while it was still running, since it can then exit without ever registering the job and leave the previous agent stopped after the rollback — and the previous agent must run, wait until no `launchctl bootstrap` process is running, then check the registration with `launchctl print "gui/$UID/$LABEL"` and verify the live plist against your backup (`cmp`), stop any loaded proposed job (`launchctl bootout "gui/$UID/$LABEL"` once `launchctl print` shows it is loaded from this plist path), restore the verified previous plist only when the live path is absent or holds the plist the attempted install rendered (if the live file is already the verified backup, leave it in place; if it belongs to another manager or you cannot tell whose it is, leave it in place and reconcile it before restoring or loading anything), and then run `launchctl bootstrap "gui/$UID" "$HOME/Library/LaunchAgents/$LABEL.plist"`. An interrupt after bootstrap returned 0 leaves the plist in place and reports an unverified registration: check `launchctl print` before you rely on or remove it. If the previous agent must come back instead, confirm with `launchctl print "gui/$UID/$LABEL"` that the loaded job is the one this install registered (it names the plist in `~/Library/LaunchAgents`), stop it with `launchctl bootout "gui/$UID/$LABEL"` when it is (stopping it alone leaves the proposed plist in place for the next login, so remove that plist as well — but check the live file itself first, as after a forced reinstall: another manager can have replaced it after the installer exited without changing the loaded job, so remove and restore only when the live path is absent or still holds the plist this install rendered, leave a live file that already matches your backup in place, and when you cannot tell whose it is, leave it and reconcile it before restoring or loading anything), then restore the previous plist from your external backup, verify it (`cmp`), and run `launchctl bootstrap "gui/$UID" "$HOME/Library/LaunchAgents/$LABEL.plist"` yourself. If in doubt, wait a few seconds and check again. A plist with a file-specific ACL is rewritten in place so its inode and ACL stay. That in-place rewrite is not atomic: a write or restore failure, or a forced termination (SIGKILL, a crash, power loss) in the middle of it, can leave the live plist with mixed old and new bytes, and this is not limited to the cases where install reports that rollback was skipped. After any failure or termination of an install over an ACL-bearing plist, open the live plist and compare it with your verified external backup (`cmp` the two files; `plutil -lint` alone only proves it is well-formed XML). Before restoring, apply the same ownership check as after a forced reinstall: leave a live file that already matches the backup in place, and restore only when the live file is the plist the attempted install wrote or you have reconciled it with the other manager — restoring over another manager's replacement destroys it (an install that refused before publishing, for example because it found the live file changed, leaves that replacement untouched, so the ACL recovery steps must too). The outcome depends on what the live file is: leave a file that matches the backup in place; restore the backup when you can attribute the live file to this install, including a partial rewrite from a killed in-place write, which matches neither the attempted render nor the backup (a retry needs a readable plist with a matching Label either way); leave a file you cannot attribute to this install or to your backup in place until you establish who wrote it, because restoring over another manager's replacement destroys it. Installing the default label is refused while `dev.gjc.fleet-daemon` (the label used above) has a plist or is loaded, and installing `dev.gjc.fleet-daemon` is refused while the default label does, so the same daemon is not registered twice under the two labels (it does not compare database paths: before you uninstall the blocking agent, set `BLOCKING` to the label named in the error (`dev.gjc.fleet-daemon` or `com.gjc.fleet.daemon`) and check which database it serves with `launchctl print "gui/$UID/$BLOCKING"` and its plist; if that database must stay in service, migrate or keep that agent instead of removing it; keep one agent per database, which the owner lease also enforces): uninstall the label the error names first: `bun scripts/launchd-daemon.ts uninstall --label dev.gjc.fleet-daemon --apply` when installing the default label, or `bun scripts/launchd-daemon.ts uninstall --label com.gjc.fleet.daemon --apply` when installing `dev.gjc.fleet-daemon` or keep using it. Those commands use the current shell's `HOME`; a blocking agent that was installed with a command-local `HOME` override has its plist under THAT home, and the uninstall run with the wrong home sees the job loaded from a different plist path and refuses to stop it. Confirm the blocking agent's origin with `launchctl print "gui/$UID/$BLOCKING"` first, and when the path it names is not under the current home, run the uninstall with the home that resolves to that installation's plist (for example `HOME=/path/of/that/home bun scripts/launchd-daemon.ts uninstall --label dev.gjc.fleet-daemon --apply`); the commands as written cover an agent installed under the normal home. Uninstalling either label warns when the other is still registered.

systemd (`/etc/systemd/system/fleet-daemon.service` or a user unit):

```ini
[Unit]
Description=GJC Fleet daemon (single owner of periodic work)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=fleet
WorkingDirectory=/srv/fleet
ExecStart=/usr/local/bin/bun /srv/fleet/src/cli.ts --db /srv/fleet/.local/fleet.sqlite daemon run
KillSignal=SIGTERM
# Above --grace-ms (default 60 s): in-flight node calls may finish before SIGKILL.
TimeoutStopSec=90
Restart=on-failure
RestartSec=30

[Install]
WantedBy=multi-user.target
```

Run one unit per database. A second unit on the same database is refused by the lease with exit 1. With
`Restart=on-failure` (or launchd `SuccessfulExit=false`) it retries every 30 s and takes over only once the
first lease is gone. Use `Restart=on-abnormal` if a refused duplicate should stay down.

## Plug points for other lanes

- **Stalled-session detection.** It belongs in the observation step (`FleetDaemon.observe`, which only calls
  `Fleet.inspect`). A verdict computed in `Fleet.inspect` is picked up with no daemon change. The visit's
  signature (phase, terminal, turn status, question count) is where "unchanged for N visits" is already
  tracked.
- **Unknown-state reconciliation (session_lost).** `observationKind(row, now)` is the single eligibility rule.
  Make a `blocked_unknown` reason observable there once its reconciliation is a read in `Fleet.inspect`.
- **Poll-fence fix.** The daemon never fences polls itself. It always uses the tolerant `Fleet.inspect`, and
  its one-observation-per-task rule sits above the store's poll sequence, so a fence change in
  `beginObservation`/`observe` applies unchanged.
