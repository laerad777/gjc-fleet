"""Unit tests. No Reminders, no osascript, no network, no clock of the host."""
from __future__ import annotations

import json
import tempfile
import unittest
from datetime import datetime
from pathlib import Path
from zoneinfo import ZoneInfo

import watch

KST = ZoneInfo("Asia/Seoul")
COOLDOWN = 90 * 60


def kst(year: int, month: int, day: int, hour: int, minute: int = 0) -> datetime:
    return datetime(year, month, day, hour, minute, tzinfo=KST)


def item(iid: str, due: datetime, title: str = "할 일") -> dict:
    return {"id": iid, "title": title, "dueDate": due.isoformat(), "isCompleted": False}


class QuietHours(unittest.TestCase):
    def test_night_sends_nothing(self) -> None:
        sender_calls: list[dict] = []
        with tempfile.TemporaryDirectory() as tmp:
            summary = watch.plan(
                [item("r1", kst(2026, 12, 3, 12))],
                now=kst(2026, 12, 4, 1, 0),
                state_file=Path(tmp) / "state.json",
                cooldown_seconds=COOLDOWN,
                send=True,
                sender=sender_calls.append,
            )
        self.assertEqual(summary["sent"], 0)
        self.assertEqual(summary["targets"], [])
        self.assertTrue(summary["quiet_hours"])
        self.assertEqual(sender_calls, [])

    def test_bounds(self) -> None:
        self.assertFalse(watch.in_quiet_hours(kst(2026, 12, 4, 0, 59)))
        self.assertTrue(watch.in_quiet_hours(kst(2026, 12, 4, 1, 0)))
        self.assertTrue(watch.in_quiet_hours(kst(2026, 12, 4, 5, 59)))
        self.assertFalse(watch.in_quiet_hours(kst(2026, 12, 4, 6, 0)))


class Cooldown(unittest.TestCase):
    def test_same_id_second_pass_suppressed(self) -> None:
        sender_calls: list[str] = []
        due = kst(2026, 12, 4, 9)
        first = kst(2026, 12, 4, 10)
        second = kst(2026, 12, 4, 10, 30)
        with tempfile.TemporaryDirectory() as tmp:
            state = Path(tmp) / "state.json"

            def send(row: dict) -> None:
                sender_calls.append(row["id"])

            first_summary = watch.plan(
                [item("same", due)],
                now=first,
                state_file=state,
                cooldown_seconds=COOLDOWN,
                send=True,
                sender=send,
            )
            second_summary = watch.plan(
                [item("same", due)],
                now=second,
                state_file=state,
                cooldown_seconds=COOLDOWN,
                send=True,
                sender=send,
            )
        self.assertEqual(first_summary["sent"], 1)
        self.assertEqual(second_summary["sent"], 0)
        self.assertEqual(second_summary["targets"], [])
        self.assertEqual(sender_calls, ["same"])


class DryRun(unittest.TestCase):
    def test_dry_run_does_not_call_sender(self) -> None:
        sender_calls: list[dict] = []
        with tempfile.TemporaryDirectory() as tmp:
            summary = watch.plan(
                [item("new", kst(2026, 12, 4, 9))],
                now=kst(2026, 12, 4, 10),
                state_file=Path(tmp) / "state.json",
                cooldown_seconds=COOLDOWN,
                send=False,
                sender=sender_calls.append,
            )
            self.assertFalse((Path(tmp) / "state.json").exists())
        self.assertEqual(sender_calls, [])
        self.assertEqual(summary["sent"], 0)
        self.assertEqual([row["id"] for row in summary["targets"]], ["new"])
        self.assertTrue(summary["dry_run"])


class DaytimeSend(unittest.TestCase):
    def test_one_new_item_calls_sender_once(self) -> None:
        sender_calls: list[str] = []
        with tempfile.TemporaryDirectory() as tmp:
            summary = watch.plan(
                [item("fresh", kst(2026, 12, 4, 9), "낮 알림")],
                now=kst(2026, 12, 4, 11),
                state_file=Path(tmp) / "state.json",
                cooldown_seconds=COOLDOWN,
                send=True,
                sender=lambda row: sender_calls.append(row["id"]),
            )
        self.assertEqual(summary["sent"], 1)
        self.assertEqual(sender_calls, ["fresh"])
        self.assertFalse(summary["quiet_hours"])


class Cli(unittest.TestCase):
    def test_default_is_dry_run(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            items_path = Path(tmp) / "items.json"
            items_path.write_text(
                json.dumps([item("cli", kst(2026, 12, 4, 9))]),
                encoding="utf-8",
            )
            calls: list[dict] = []
            rc = watch.main(
                [
                    "--items-json",
                    str(items_path),
                    "--state",
                    str(Path(tmp) / "state.json"),
                    "--now",
                    kst(2026, 12, 4, 12).isoformat(),
                ],
                sender=calls.append,
            )
            self.assertFalse((Path(tmp) / "state.json").exists())
        self.assertEqual(rc, 0)
        self.assertEqual(calls, [])


if __name__ == "__main__":
    unittest.main()
