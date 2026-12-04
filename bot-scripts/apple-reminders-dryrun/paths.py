"""Single place for Orca / macmini standard paths.

Override with CLI flags or environment variables. Nothing else in the package
hardcodes these locations.
"""
from __future__ import annotations

import os
from pathlib import Path

# macmini Hermes home for this watcher. Override: APPLE_REMINDERS_HERMES_HOME or --hermes-home.
HERMES_HOME = Path(os.environ.get("APPLE_REMINDERS_HERMES_HOME", str(Path.home() / ".hermes")))

# remindctl binary. Override: REMINDCTL or --remindctl.
REMINDCTL = os.environ.get("REMINDCTL", "/opt/homebrew/bin/remindctl")


def state_path(hermes_home: Path | None = None) -> Path:
    root = hermes_home if hermes_home is not None else HERMES_HOME
    return root / "state" / "apple_reminders_unchecked_watch.json"
