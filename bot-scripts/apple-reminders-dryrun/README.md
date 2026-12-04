# apple-reminders-dryrun

Unchecked Apple Reminders re-nudge planner. Copied from macmini
`~/.hermes/scripts/apple_reminders_unchecked_watch.py` (427 lines) and reduced
to a deterministic dry-run package. No LLM calls.

## What changed from the original

- Quiet hours were 23:00–08:00 KST and could be disabled with
  `--ignore-quiet-hours`. They are now a hard window **01:00–06:00 Asia/Seoul**:
  the send path does not open, and there is no override flag.
- Cooldown lived in two state files (`last_nudge` plus a hashed renotify cap
  with a 90-minute gap and a 3/day cap) and only applied after an edit. One
  state file now records each reminder id; the same id is eligible at most
  once per cooldown.
- `--dry-run` was opt-in and the default path called `remindctl edit` to move
  the alarm. Dry-run is now the default. It prints the target list and does
  not call the sender and does not write state.
- `--send` still does not notify. The CLI has no osascript, shortcuts, or
  remindctl edit path. A sender runs only when injected in-process (tests).
- Standard paths (`~/.hermes`, `/opt/homebrew/bin/remindctl`) live only in
  `paths.py`, overridable via `APPLE_REMINDERS_HERMES_HOME`, `REMINDCTL`,
  `--hermes-home`, `--state`.

## Run

```sh
python3 watch.py --items-json reminders.json --now 2026-12-04T12:00:00+09:00
python3 watch.py --dry-run --items-json reminders.json
python3 -m unittest test_watch.py
```

Do not install the launchd plist, do not `launchctl load`, and do not point
this at a live Reminders store from this package. The plist is a sample only.

## Not done here

No notification was sent. No schedule was activated.
