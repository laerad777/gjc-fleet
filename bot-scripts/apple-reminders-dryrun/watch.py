#!/usr/bin/env python3
"""Unchecked Apple Reminders re-nudge planner. Deterministic, no LLM.

Default mode is dry-run: print the target list and never call the sender.
Live send exists only behind --send and an injected sender callable so tests
can prove the path without touching Reminders, osascript, or launchd.

Quiet hours are hard: 01:00–06:00 Asia/Seoul never opens the send path,
even with --send. The same reminder id is notified at most once per cooldown,
recorded in a state file.
"""
from __future__ import annotations

import argparse
import json
import os
import sys
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, Iterable
from zoneinfo import ZoneInfo

from paths import REMINDCTL, HERMES_HOME, state_path

KST = ZoneInfo("Asia/Seoul")
QUIET_START_HOUR = 1  # inclusive, Asia/Seoul
QUIET_END_HOUR = 6  # exclusive, Asia/Seoul
DEFAULT_COOLDOWN_SECONDS = 90 * 60

Sender = Callable[[dict[str, Any]], None]


class StateCorrupt(RuntimeError):
    pass


def in_quiet_hours(now: datetime) -> bool:
    """True when the KST wall clock is in [01:00, 06:00). Minutes inside the
    start hour count; 06:00 exactly does not."""
    local = now.astimezone(KST)
    return QUIET_START_HOUR <= local.hour < QUIET_END_HOUR


def item_id(item: dict[str, Any]) -> str:
    for key in ("id", "calendarItemIdentifier", "externalID", "url"):
        val = item.get(key)
        if val:
            return str(val)
    return "fallback:" + "|".join(
        str(item.get(k, "")) for k in ("title", "dueDate", "alarmDate", "listName")
    )


def title_of(item: dict[str, Any]) -> str:
    return str(item.get("title") or item.get("name") or item.get("text") or "")


def is_completed(item: dict[str, Any]) -> bool:
    for key in ("isCompleted", "completed", "done"):
        if key in item:
            return bool(item[key])
    return bool(item.get("completionDate"))


def parse_dt(value: Any) -> datetime | None:
    if value is None or value is False:
        return None
    if isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
        ts = float(value)
        if ts > 10_000_000_000:
            ts /= 1000
        return datetime.fromtimestamp(ts, tz=timezone.utc)
    s = str(value).strip()
    if not s or s.lower() in {"none", "null"}:
        return None
    try:
        dt = datetime.fromisoformat(s.replace("Z", "+00:00"))
    except ValueError:
        dt = None
        for fmt in ("%Y-%m-%d %H:%M:%S", "%Y-%m-%d %H:%M", "%Y-%m-%d"):
            try:
                dt = datetime.strptime(s, fmt)
                if fmt == "%Y-%m-%d":
                    dt = dt.replace(hour=23, minute=59, second=59)
                break
            except ValueError:
                continue
        if dt is None:
            return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=KST)
    return dt.astimezone(timezone.utc)


def trigger_time(item: dict[str, Any]) -> datetime | None:
    candidates = [
        parse_dt(item.get(k)) for k in ("dueDate", "alarmDate", "due", "dueAt", "date")
    ]
    found = [dt for dt in candidates if dt is not None]
    return min(found) if found else None


def load_state(path: Path) -> dict[str, int]:
    """Missing file = first run. Unreadable or malformed = fail closed."""
    try:
        raw = path.read_text()
    except FileNotFoundError:
        return {}
    except OSError as e:
        raise StateCorrupt(f"state unreadable: {e}") from e
    try:
        data = json.loads(raw)
    except ValueError as e:
        raise StateCorrupt(f"state is not valid JSON: {e}") from e
    nudges = data.get("last_nudge") if isinstance(data, dict) else None
    if not isinstance(nudges, dict):
        raise StateCorrupt("state has unexpected shape")
    out: dict[str, int] = {}
    for key, value in nudges.items():
        if not isinstance(key, str) or isinstance(value, bool) or not isinstance(value, int):
            raise StateCorrupt("state has malformed entry")
        out[key] = value
    return out


def save_state(path: Path, last_nudge: dict[str, int]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    tmp = path.with_name(f"{path.name}.{os.getpid()}.tmp")
    payload = json.dumps({"last_nudge": last_nudge}, ensure_ascii=False, indent=2, sort_keys=True)
    try:
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "w") as f:
            f.write(payload)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, path)
        os.chmod(path, 0o600)
    finally:
        if tmp.exists():
            tmp.unlink()


def select_targets(
    items: Iterable[dict[str, Any]],
    last_nudge: dict[str, int],
    now: datetime,
    cooldown_seconds: int,
) -> list[dict[str, Any]]:
    """Due, incomplete reminders whose id is outside the cooldown window.

    Quiet hours yield nothing: the send path must not open."""
    if in_quiet_hours(now):
        return []
    now_epoch = int(now.timestamp())
    chosen: list[tuple[datetime, str, dict[str, Any]]] = []
    seen: set[str] = set()
    for item in items:
        if not isinstance(item, dict) or is_completed(item):
            continue
        iid = item_id(item)
        if iid in seen:
            continue
        seen.add(iid)
        due = trigger_time(item)
        if due is None or due > now:
            continue
        previous = last_nudge.get(iid, 0)
        if now_epoch - previous < cooldown_seconds:
            continue
        chosen.append((due, iid, item))
    chosen.sort(key=lambda row: (row[0], row[1]))
    return [row[2] for row in chosen]


def plan(
    items: Iterable[dict[str, Any]],
    *,
    now: datetime,
    state_file: Path,
    cooldown_seconds: int = DEFAULT_COOLDOWN_SECONDS,
    send: bool = False,
    sender: Sender | None = None,
) -> dict[str, Any]:
    """Decide targets. sender is called only when send=True and the clock is
    outside quiet hours. Dry-run (send=False) never calls sender and never
    writes state."""
    quiet = in_quiet_hours(now)
    if quiet:
        return {"quiet_hours": True, "dry_run": not send, "targets": [], "sent": 0}

    last = load_state(state_file)
    targets = select_targets(items, last, now, cooldown_seconds)
    rows = [{"id": item_id(item), "title": title_of(item)} for item in targets]
    if not send:
        return {"quiet_hours": False, "dry_run": True, "targets": rows, "sent": 0}

    if sender is None:
        raise RuntimeError("send requested without a sender")
    now_epoch = int(now.timestamp())
    sent = 0
    for item in targets:
        sender(item)
        last[item_id(item)] = now_epoch
        save_state(state_file, last)
        sent += 1
    return {"quiet_hours": False, "dry_run": False, "targets": rows, "sent": sent}


def refuse_live_sender(_item: dict[str, Any]) -> None:
    """Stand-in used when --send is passed without an injected sender.

    This package never notifies. A scheduler that wants a real sender must
    inject one in-process; the CLI refuses."""
    raise RuntimeError("live send is disabled in this package")


def parse_args(argv: list[str] | None) -> argparse.Namespace:
    ap = argparse.ArgumentParser(description=__doc__)
    mode = ap.add_mutually_exclusive_group()
    mode.add_argument(
        "--dry-run",
        action="store_true",
        default=True,
        help="print targets only; do not call the sender (default)",
    )
    mode.add_argument(
        "--send",
        action="store_true",
        help="open the send path (still a no-op unless a sender is injected; quiet hours stay closed)",
    )
    ap.add_argument("--state", default=None, help="cooldown state file (default: HERMES_HOME/state/...)")
    ap.add_argument("--hermes-home", default=None, help="override APPLE_REMINDERS_HERMES_HOME")
    ap.add_argument("--remindctl", default=None, help="override REMINDCTL (recorded only; this package never execs it)")
    ap.add_argument("--cooldown-seconds", type=int, default=DEFAULT_COOLDOWN_SECONDS)
    ap.add_argument("--items-json", default=None, help="path to a JSON list of reminder objects (tests / offline)")
    ap.add_argument("--now", default=None, help="ISO timestamp; default is the current time")
    args = ap.parse_args(argv)
    if args.cooldown_seconds < 0:
        ap.error("--cooldown-seconds must be >= 0")
    return args


def load_items(path: str | None) -> list[dict[str, Any]]:
    if path is None:
        return []
    data = json.loads(Path(path).read_text())
    if isinstance(data, dict):
        data = data.get("reminders") or data.get("items") or []
    if not isinstance(data, list):
        raise SystemExit("items JSON must be a list")
    return [row for row in data if isinstance(row, dict)]


def resolve_now(text: str | None) -> datetime:
    if text is None:
        return datetime.now(timezone.utc)
    dt = parse_dt(text)
    if dt is None:
        raise SystemExit(f"unparseable --now: {text}")
    return dt


def main(argv: list[str] | None = None, sender: Sender | None = None) -> int:
    args = parse_args(argv)
    hermes = Path(args.hermes_home) if args.hermes_home else HERMES_HOME
    state_file = Path(args.state) if args.state else state_path(hermes)
    remindctl = args.remindctl or REMINDCTL
    now = resolve_now(args.now)
    items = load_items(args.items_json)
    do_send = bool(args.send)
    summary = plan(
        items,
        now=now,
        state_file=state_file,
        cooldown_seconds=args.cooldown_seconds,
        send=do_send,
        sender=(sender or refuse_live_sender) if do_send else None,
    )
    summary["remindctl"] = remindctl
    print(json.dumps(summary, ensure_ascii=False, sort_keys=True))
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except StateCorrupt as e:
        print(f"aborted (fail-closed, state untouched): {e}", file=sys.stderr)
        raise SystemExit(2)
    except Exception as e:
        print(f"apple reminders dry-run failed: {e}", file=sys.stderr)
        raise SystemExit(1)
