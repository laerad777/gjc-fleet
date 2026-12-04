#!/usr/bin/env python3
"""Apple-native unchecked reminder nudger.

Hermes cron runs this script silently. For due/overdue incomplete Apple Reminders,
it re-schedules the reminder's alarm to a near-future time so iPhone/Apple Watch
native Reminders notifications keep nudging the user. Empty stdout means no
Discord/Telegram message is delivered.
"""
from __future__ import annotations

import json
import hashlib
import argparse
import os
import re
import subprocess
import sys
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path
from zoneinfo import ZoneInfo
from typing import Any

REMINDCTL = os.environ.get("REMINDCTL", "/opt/homebrew/bin/remindctl")
STATE_PATH = Path.home() / ".hermes" / "state" / "apple_reminders_unchecked_watch.json"
KST = ZoneInfo("Asia/Seoul")
RENOTIFY_STATE_PATH = Path.home() / "neon-ops" / "mercury" / "state" / "reminders-renotify.json"
RENOTIFY_MAX_PER_DAY = 3
RENOTIFY_MIN_GAP_MINUTES = 90
NOW = datetime.now().astimezone()

# Keep native notification safely in the future to allow iCloud/watch sync.
NUDGE_ALARM_OFFSET_SECONDS = int(os.environ.get("REMINDERS_WATCH_ALARM_OFFSET_SECONDS", "120"))

# Tag-driven intervals. Values are seconds since last Hermes nudge.
# Later intervals get longer to reduce notification fatigue.
POLICIES: dict[str, list[tuple[int, int]]] = {
    "긴급": [(30 * 60, 5 * 60), (2 * 60 * 60, 10 * 60), (10**12, 30 * 60)],
    "중요": [(60 * 60, 15 * 60), (4 * 60 * 60, 30 * 60), (10**12, 60 * 60)],
    "느긋": [(24 * 60 * 60, 2 * 60 * 60), (10**12, 4 * 60 * 60)],
    "기본": [(2 * 60 * 60, 30 * 60), (8 * 60 * 60, 60 * 60), (10**12, 2 * 60 * 60)],
}


def run_remindctl_json(args: list[str]) -> Any:
    p = subprocess.run([REMINDCTL, *args, "--json"], text=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=30)
    if p.returncode != 0:
        raise RuntimeError(f"remindctl {' '.join(args)} failed rc={p.returncode}: {p.stderr.strip() or p.stdout.strip()}")
    out = p.stdout.strip()
    return json.loads(out) if out else []


def run_remindctl_quiet(args: list[str]) -> None:
    p = subprocess.run([REMINDCTL, *args, "--quiet", "--no-input"], text=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=30)
    if p.returncode != 0:
        raise RuntimeError(f"remindctl {' '.join(args)} failed rc={p.returncode}: {p.stderr.strip() or p.stdout.strip()}")


def flatten_items(data: Any) -> list[dict[str, Any]]:
    if isinstance(data, list):
        return [x for x in data if isinstance(x, dict)]
    if isinstance(data, dict):
        for key in ("reminders", "items", "tasks", "data"):
            if isinstance(data.get(key), list):
                return [x for x in data[key] if isinstance(x, dict)]
        items: list[dict[str, Any]] = []
        for v in data.values():
            if isinstance(v, list):
                items.extend(x for x in v if isinstance(x, dict))
            elif isinstance(v, dict):
                items.extend(flatten_items(v))
        return items
    return []


def item_id(item: dict[str, Any]) -> str:
    for key in ("id", "calendarItemIdentifier", "externalID", "url"):
        val = item.get(key)
        if val:
            return str(val)
    return "fallback:" + "|".join(str(item.get(k, "")) for k in ("title", "dueDate", "alarmDate", "listName"))


def title(item: dict[str, Any]) -> str:
    return str(item.get("title") or item.get("name") or item.get("text") or "")


def notes(item: dict[str, Any]) -> str:
    return str(item.get("notes") or item.get("note") or "")


def is_completed(item: dict[str, Any]) -> bool:
    for key in ("isCompleted", "completed", "done"):
        if key in item:
            return bool(item[key])
    return bool(item.get("completionDate"))


def parse_dt(value: Any) -> datetime | None:
    if not value:
        return None
    if isinstance(value, (int, float)):
        ts = float(value)
        if ts > 10_000_000_000:
            ts /= 1000
        return datetime.fromtimestamp(ts, tz=timezone.utc).astimezone()
    s = str(value).strip()
    if not s or s.lower() in {"none", "null"}:
        return None
    try:
        dt = datetime.fromisoformat(s.replace("Z", "+00:00"))
        if dt.tzinfo is None:
            dt = dt.astimezone()
        return dt.astimezone()
    except ValueError:
        pass
    for fmt in ("%Y-%m-%d %H:%M:%S", "%Y-%m-%d %H:%M", "%Y-%m-%d"):
        try:
            dt = datetime.strptime(s, fmt)
            if fmt == "%Y-%m-%d":
                dt = dt.replace(hour=23, minute=59, second=59)
            return dt.astimezone()
        except ValueError:
            continue
    return None


def trigger_time(item: dict[str, Any]) -> datetime | None:
    # Use the earliest original trigger. After Hermes moves alarmDate forward,
    # dueDate usually remains in the past, so the item continues to be eligible
    # until completed.
    candidates = [parse_dt(item.get(k)) for k in ("dueDate", "alarmDate", "due", "dueAt", "date")]
    candidates = [dt for dt in candidates if dt is not None]
    return min(candidates) if candidates else None


def tier(item: dict[str, Any]) -> str:
    text = f"{title(item)}\n{notes(item)}"
    # Accept Korean hashtags and simple bracket markers.
    if re.search(r"(?:#|\[)(긴급)(?:\]|\b|\s|$)", text):
        return "긴급"
    if re.search(r"(?:#|\[)(중요)(?:\]|\b|\s|$)", text):
        return "중요"
    if re.search(r"(?:#|\[)(느긋)(?:\]|\b|\s|$)", text):
        return "느긋"
    return "기본"


def interval_for(item: dict[str, Any], elapsed_after_due: int) -> int:
    policy = POLICIES[tier(item)]
    for upper_bound, interval in policy:
        if elapsed_after_due <= upper_bound:
            return interval
    return policy[-1][1]


class StateCorrupt(RuntimeError):
    pass


def load_state() -> dict[str, Any]:
    """Missing file = first run. Unreadable/invalid file = fail closed (never auto-reset:
    an empty state would make every due item look un-nudged and re-alarm all at once)."""
    try:
        raw = STATE_PATH.read_text()
    except FileNotFoundError:
        return {"last_nudge": {}}
    except OSError as e:
        raise StateCorrupt(f"state unreadable: {e}") from e
    try:
        state = json.loads(raw)
    except ValueError as e:
        raise StateCorrupt(f"state is not valid JSON: {e}") from e
    if not isinstance(state, dict) or not isinstance(state.get("last_nudge", {}), dict):
        raise StateCorrupt("state has unexpected shape")
    state.setdefault("last_nudge", {})
    return state


def save_state(state: dict[str, Any]) -> None:
    """Atomic: write tmp in same dir, fsync, os.replace."""
    STATE_PATH.parent.mkdir(parents=True, exist_ok=True)
    tmp = STATE_PATH.with_name(f"{STATE_PATH.name}.{os.getpid()}.tmp")
    try:
        with open(tmp, "w") as f:
            f.write(json.dumps(state, ensure_ascii=False, indent=2, sort_keys=True))
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, STATE_PATH)
    finally:
        if tmp.exists():
            tmp.unlink()


class RenotifyStateCorrupt(StateCorrupt):
    pass


def hash_item_id(iid: str) -> str:
    """Reminder ids never reach the cap state file in clear text."""
    return hashlib.sha256(("reminders-renotify:" + iid).encode()).hexdigest()


def load_renotify() -> dict[str, Any]:
    """Missing file = first run. Anything unreadable/malformed = fail closed (no edits)."""
    try:
        raw = RENOTIFY_STATE_PATH.read_text()
    except FileNotFoundError:
        return {"version": 1, "items": {}}
    except OSError as e:
        raise RenotifyStateCorrupt(f"renotify state unreadable: {e}") from e
    try:
        data = json.loads(raw)
    except ValueError as e:
        raise RenotifyStateCorrupt(f"renotify state is not valid JSON: {e}") from e
    items = data.get("items") if isinstance(data, dict) else None
    if not isinstance(items, dict):
        raise RenotifyStateCorrupt("renotify state has unexpected shape")
    for h, e in items.items():
        ok = (isinstance(h, str) and isinstance(e, dict) and isinstance(e.get("day"), str)
              and isinstance(e.get("count"), int) and not isinstance(e.get("count"), bool) and e["count"] >= 0
              and isinstance(e.get("last"), int) and not isinstance(e.get("last"), bool))
        if not ok:
            raise RenotifyStateCorrupt("renotify state has malformed entry")
    return {"version": 1, "items": items}


def save_renotify(renotify: dict[str, Any], now_epoch: int) -> None:
    """Atomic 0600 write; entries untouched for >2 days are dropped (gap must survive midnight)."""
    renotify["items"] = {h: e for h, e in renotify["items"].items() if e["last"] >= now_epoch - 2 * 86400}
    RENOTIFY_STATE_PATH.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    tmp = RENOTIFY_STATE_PATH.with_name(f"{RENOTIFY_STATE_PATH.name}.{os.getpid()}.tmp")
    try:
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "w") as f:
            f.write(json.dumps(renotify, indent=2, sort_keys=True))
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, RENOTIFY_STATE_PATH)
        os.chmod(RENOTIFY_STATE_PATH, 0o600)
    finally:
        if tmp.exists():
            tmp.unlink()


def renotify_verdict(entry: dict[str, Any] | None, today_kst: str, now_epoch: int,
                     max_per_day: int, min_gap_s: int) -> str | None:
    """None = may re-notify; 'daily' = KST-day cap reached; 'interval' = too soon after the last one."""
    if entry is None:
        return None
    if entry["day"] == today_kst and entry["count"] >= max_per_day:
        return "daily"
    if now_epoch - entry["last"] < min_gap_s:  # also true when the clock went backwards
        return "interval"
    return None


def record_renotify(renotify: dict[str, Any], h: str, today_kst: str, now_epoch: int) -> None:
    prev = renotify["items"].get(h)
    count = prev["count"] if prev and prev["day"] == today_kst else 0
    renotify["items"][h] = {"day": today_kst, "count": count + 1, "last": now_epoch}


def next_alarm_string(now: datetime | None = None) -> str:
    next_alarm = (now or NOW) + timedelta(seconds=NUDGE_ALARM_OFFSET_SECONDS)
    return next_alarm.strftime("%Y-%m-%d %H:%M")


def in_quiet_hours(now: datetime, start: int, end: int) -> bool:
    """Quiet window [start, end) on the KST wall clock; wraps midnight when start > end."""
    h = now.astimezone(KST).hour
    if start == end:
        return False
    return (start <= h < end) if start < end else (h >= start or h < end)


def item_list_name(item: dict[str, Any]) -> str:
    for key in ("listName", "list", "list_name", "calendarTitle"):
        val = item.get(key)
        if isinstance(val, dict):
            val = val.get("title") or val.get("name")
        if val:
            return str(val)
    return ""


def parse_allowlist(cli_value: str | None) -> set[str] | None:
    """--lists beats REMINDERS_ALLOWLIST. Unset/empty = no filter (every list, legacy behaviour)."""
    raw = cli_value if cli_value is not None else os.environ.get("REMINDERS_ALLOWLIST", "")
    names = {n.strip() for n in raw.split(",") if n.strip()}
    return names or None


def parse_args(argv: list[str] | None) -> argparse.Namespace:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--dry-run", action="store_true", help="no remindctl edit, no state write; print planned actions")
    ap.add_argument("--quiet-start", type=int, default=23, help="KST hour quiet period starts (default 23)")
    ap.add_argument("--quiet-end", type=int, default=8, help="KST hour quiet period ends (default 8)")
    ap.add_argument("--ignore-quiet-hours", action="store_true", help="disable the quiet-hours guard")
    ap.add_argument("--lists", default=None, help='comma-separated list allowlist, e.g. "할일,업무" (env REMINDERS_ALLOWLIST)')
    ap.add_argument("--max-edits", type=int, default=5, help="max alarm edits per run (default 5)")
    ap.add_argument("--max-per-day", type=int, default=RENOTIFY_MAX_PER_DAY, help="max re-notify edits per reminder per KST day (default 3)")
    ap.add_argument("--min-gap-minutes", type=int, default=RENOTIFY_MIN_GAP_MINUTES, help="min minutes between re-notifies of the same reminder (default 90)")
    ap.add_argument("--json", action="store_true", help="print a one-line JSON summary (planned/edited/capped...) on stdout")
    args = ap.parse_args(argv)
    for name in ("quiet_start", "quiet_end"):
        if not 0 <= getattr(args, name) <= 23:
            ap.error(f"--{name.replace('_', '-')} must be 0..23")
    if args.max_edits < 0:
        ap.error("--max-edits must be >= 0")
    return args


def main(argv: list[str] | None = None, now: datetime | None = None) -> int:
    args = parse_args(argv)
    now = now or datetime.now().astimezone()
    if not args.ignore_quiet_hours and in_quiet_hours(now, args.quiet_start, args.quiet_end):
        if args.json:
            print(json.dumps({"quiet_hours": True, "edited": 0, "capped": 0}))
        return 0  # quiet hours: zero reads, zero edits
    allow = parse_allowlist(args.lists)

    state = load_state()  # fail closed before any remindctl call
    renotify = load_renotify()  # fail closed too: corrupt cap state = no edits
    seen: dict[str, dict[str, Any]] = {}
    for view in ("overdue", "today"):
        for item in flatten_items(run_remindctl_json([view])):
            if allow is not None and item_list_name(item) not in allow:
                continue
            seen[item_id(item)] = item

    last_nudge: dict[str, int] = state.setdefault("last_nudge", {})
    # Backward compatibility with the first Discord-output version.
    old_last_alert = state.pop("last_alert", {})
    if isinstance(old_last_alert, dict):
        for k, v in old_last_alert.items():
            last_nudge.setdefault(k, v)

    now_epoch = int(now.timestamp())
    active_due_ids: set[str] = set()
    planned: list[tuple[datetime, str, dict[str, Any]]] = []

    for iid, item in seen.items():
        if is_completed(item):
            last_nudge.pop(iid, None)
            continue

        due_at = trigger_time(item)
        if due_at is None or due_at > now:
            continue

        active_due_ids.add(iid)
        elapsed_after_due = max(0, int((now - due_at).total_seconds()))
        interval = interval_for(item, elapsed_after_due)
        previous = int(last_nudge.get(iid, 0))
        if now_epoch - previous < interval:
            continue
        planned.append((due_at, iid, item))

    planned.sort(key=lambda t: (t[0], t[1]))
    # Per-item re-notify cap (separate hashed state): KST-day max + minimum gap.
    today_kst = now.astimezone(KST).date().isoformat()
    allowed: list[tuple[datetime, str, dict[str, Any]]] = []
    capped_daily = capped_interval = 0
    for entry in planned:
        verdict = renotify_verdict(renotify["items"].get(hash_item_id(entry[1])), today_kst, now_epoch,
                                   args.max_per_day, args.min_gap_minutes * 60)
        if verdict == "daily":
            capped_daily += 1
        elif verdict == "interval":
            capped_interval += 1
        else:
            allowed.append(entry)
    capped = capped_daily + capped_interval
    planned = allowed
    over_cap = planned[args.max_edits:]
    planned = planned[:args.max_edits]
    summary = {"dry_run": args.dry_run, "planned": len(planned), "deferred_max_edits": len(over_cap),
               "capped": capped, "capped_daily": capped_daily, "capped_interval": capped_interval, "edited": 0}

    if args.dry_run:
        if args.json:
            print(json.dumps(summary, ensure_ascii=False, sort_keys=True))
            return 0
        print(f"[dry-run] 대상 {len(planned) + len(over_cap)}건 중 이번 실행 편집 예정 {len(planned)}건 (max-edits={args.max_edits}), edit/state 쓰기 없음")
        for _, iid, item in planned:
            print(f"  - would edit {iid} [{item_list_name(item)}] {title(item)[:40]} -> alarm {next_alarm_string(now)}")
        if over_cap:
            print(f"  (cap 초과 보류 {len(over_cap)}건)")
        print(f"  (재알림 상한 capped={capped}: 일일 {capped_daily}건, 간격 {capped_interval}건)")
        return 0

    for _, iid, _item in planned:
        # Reserve the cap slot BEFORE the edit: a crash/failed edit can only under-notify, never exceed the cap.
        record_renotify(renotify, hash_item_id(iid), today_kst, now_epoch)
        save_renotify(renotify, now_epoch)
        # Native Apple path: move only the alarm, not the due date. Reminders/iCloud
        # should then push to iPhone and Apple Watch according to the user's settings.
        run_remindctl_quiet(["edit", iid, "--alarm", next_alarm_string(now)])
        last_nudge[iid] = now_epoch
        summary["edited"] += 1
        save_state(state)  # per-item atomic checkpoint: a crash never repeats a done edit
    if over_cap:
        print(f"max-edits({args.max_edits}) 도달: {len(over_cap)}건 다음 실행으로 보류", file=sys.stderr)

    # Keep state small. If an item is no longer due/today/overdue, forget it.
    for iid in list(last_nudge.keys()):
        if iid in seen and iid not in active_due_ids:
            last_nudge.pop(iid, None)

    save_state(state)
    if args.json:
        print(json.dumps(summary, ensure_ascii=False, sort_keys=True))
    elif capped:
        print(f"capped={capped}")
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except StateCorrupt as e:
        print(f"Apple Reminders nudge aborted (fail-closed, state untouched): {e}", file=sys.stderr)
        raise SystemExit(2)
    except Exception as e:
        print(f"Apple Reminders native nudge failed: {e}", file=sys.stderr)
        raise SystemExit(1)
