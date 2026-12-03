"""Opt-in #475 dashboard read adapter for the bounded P4 metadata sidecar."""
import json
import os
import re
import stat
import time

MAX_BYTES = 32 * 1024
MAX_AGE_MS = 90_000
FILENAME = 'task-ledger-stalls.json'
TASK = re.compile(r'[a-z0-9][a-z0-9_-]{0,95}')


def read_snapshot(state_dir, now_ms=None):
    if state_dir is None:
        return None
    try:
        fd = os.open(state_dir / FILENAME, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW)
        with os.fdopen(fd, 'rb') as source:
            info = os.fstat(source.fileno())
            if not stat.S_ISREG(info.st_mode) or info.st_uid != os.geteuid() or info.st_mode & 0o077:
                return None
            raw = source.read(MAX_BYTES + 1)
        if len(raw) > MAX_BYTES:
            return None
        doc = json.loads(raw)
    except (OSError, ValueError, RecursionError):
        return None
    return validate_snapshot(doc, now_ms)


def validate_snapshot(doc, now_ms=None):
    if not isinstance(doc, dict) or doc.keys() != {'version', 'generatedAt', 'limit', 'items'}:
        return None
    stamp, items = doc['generatedAt'], doc['items']
    now_ms = time.time_ns() // 1_000_000 if now_ms is None else now_ms
    if (type(doc['version']) is not int or doc['version'] != 1
            or type(doc['limit']) is not int or doc['limit'] != 3
            or type(stamp) is not int or not 0 <= now_ms - stamp <= MAX_AGE_MS
            or not isinstance(items, list) or len(items) > 128):
        return None
    seen = set()
    for item in items:
        if not isinstance(item, dict) or item.keys() != {'task', 'consecutive', 'fenced'}:
            return None
        task, count, fence = item['task'], item['consecutive'], item['fenced']
        if (not isinstance(task, str) or not TASK.fullmatch(task) or task in seen
                or type(count) is not int or not 1 <= count <= 3 or type(fence) is not bool or fence != (count == 3)):
            return None
        seen.add(task)
    return doc


PANEL = b'''<section aria-label="Task stall guardrails">
<h2>Task stall guardrails</h2>
<p id="p4-stalls-status">Waiting for a task ledger snapshot.</p>
<ul id="p4-stalls-list"></ul>
</section>
<script>
(() => {
  const status = document.getElementById('p4-stalls-status');
  const list = document.getElementById('p4-stalls-list');
  async function poll() {
    try {
      const response = await fetch('/task-ledger-stalls', {cache: 'no-store', signal: AbortSignal.timeout(4000)});
      const doc = response.ok ? await response.json() : null;
      if (!doc) throw new Error('unavailable');
      list.replaceChildren(...doc.items.map(item => {
        const row = document.createElement('li');
        row.textContent = `${item.task}: ${item.consecutive}/${doc.limit}${item.fenced ? ' - fenced; coordinator review required' : ''}`;
        return row;
      }));
      status.textContent = doc.items.length ? 'Consecutive stall/replan signals' : 'No active stall streaks in the snapshot.';
    } catch {
      list.replaceChildren();
      status.textContent = 'Task ledger data unavailable or stale.';
    } finally {
      setTimeout(poll, 5000);
    }
  }
  poll();
})();
</script>
'''


def with_panel(html):
    before, marker, after = html.rpartition(b'</body>')
    if not marker:
        raise ValueError('dashboard HTML has no closing body')
    return before + PANEL + marker + after
