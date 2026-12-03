"""Run on home1 with a read-only copy of Wave 3 sources; never targets the live server."""
import copy
from http.client import HTTPConnection
import json
import os
from pathlib import Path
import subprocess
from shutil import copyfile
import sys
from tempfile import TemporaryDirectory
from threading import Thread
import time
import unittest
from unittest.mock import patch

import dashboard_hook as hook

SOURCE = Path(sys.argv.pop(1)).resolve() if len(sys.argv) == 2 else None


class DashboardCanary(unittest.TestCase):
    def test_input_validation(self):
        now = 120_000
        doc = {'version': 1, 'limit': 3, 'generatedAt': 30_000,
               'items': [{'task': 'case-1', 'consecutive': 3, 'fenced': True}]}
        self.assertEqual(hook.validate_snapshot(doc, now), doc)
        self.assertIsNone(hook.validate_snapshot(doc, now + 1))
        self.assertIsNone(hook.validate_snapshot(doc, 29_999))
        for invalid in ({'task': '<script>'}, {'fenced': False}, {'consecutive': 4}, {'proof': 'private'}):
            bad = copy.deepcopy(doc)
            bad['items'][0].update(invalid)
            self.assertIsNone(hook.validate_snapshot(bad, now))

    @unittest.skipIf(SOURCE is None, 'pass a fresh isolated copy of the Oracle dashboard sources')
    def test_patched_dashboard_over_loopback(self):
        adapter = Path(__file__).resolve().parent
        temporary = TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        source = Path(temporary.name)
        for name in ('server.py', 'store.py', 'collect.py', 'index.html'):
            copyfile(SOURCE / name, source / name)
        subprocess.run(['git', 'apply', '--check', str(adapter / 'wave3-dashboard.patch')], cwd=source, check=True)
        subprocess.run(['git', 'apply', str(adapter / 'wave3-dashboard.patch')], cwd=source, check=True)
        sys.path.insert(0, str(source))
        self.addCleanup(sys.path.remove, str(source))
        from server import Dashboard, Store

        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            sidecar = root / hook.FILENAME
            doc = {'version': 1, 'limit': 3, 'generatedAt': time.time_ns() // 1_000_000,
                   'items': [{'task': 'canary-task', 'consecutive': 3, 'fenced': True}]}
            sidecar.write_text(json.dumps(doc), encoding='utf-8')
            sidecar.chmod(0o600)
            store = Store(root / 'dashboard.sqlite')
            with Dashboard(0, store, root / 'sse.off') as server:
                thread = Thread(target=server.serve_forever)
                thread.start()
                try:
                    url = f'127.0.0.1:{server.server_port}'

                    def get(path, method='GET', host=url):
                        conn = HTTPConnection('127.0.0.1', server.server_port, timeout=3)
                        try:
                            conn.request(method, path, headers={'Host': host})
                            response = conn.getresponse()
                            return response.status, response.read()
                        finally:
                            conn.close()

                    original = get('/snapshot')
                    self.assertEqual(original[0], 200)
                    self.assertEqual(get('/task-ledger-stalls')[0], 404)
                    self.assertNotIn(b'id="p4-stalls-list"', get('/')[1])
                    server.p4_state_dir = root
                    server.html = hook.with_panel(server.html)
                    if os.name == 'nt':
                        # Windows has no POSIX mode/UID/O_NOFOLLOW. Replace only filesystem
                        # trust enforcement with a read of the private canary fixture.
                        def fixture_read(path):
                            raw = json.loads((path / hook.FILENAME).read_text(encoding='utf-8'))
                            return hook.validate_snapshot(raw)
                        reader = patch.object(hook, 'read_snapshot', fixture_read)
                    else:
                        from contextlib import nullcontext
                        reader = nullcontext()
                    with reader:
                        status, body = get('/task-ledger-stalls')
                        self.assertEqual(status, 200)
                        self.assertEqual(json.loads(body), doc)
                        self.assertEqual(get('/task-ledger-stalls', 'HEAD'), (200, b''))
                        self.assertEqual(get('/task-ledger-stalls', host='outside.invalid')[0], 403)
                        self.assertEqual(get('/task-ledger-stalls', 'POST')[0], 501)
                        snapshot_status, raw = get('/snapshot')
                        self.assertEqual(snapshot_status, original[0])
                        before, after = json.loads(original[1]), json.loads(raw)
                        self.assertGreaterEqual(after.pop('generated_at'), before.pop('generated_at'))
                        self.assertEqual(after, before)
                        self.assertIn(b'id="p4-stalls-list"', get('/')[1])
                        (root / 'sse.off').touch()  # Headless dump waits for page requests to finish.
                        if browser := os.environ.get('P4_CANARY_BROWSER'):
                            dom = subprocess.run([browser, '--headless', '--disable-gpu', '--disable-background-networking',
                                                  f'--user-data-dir={root / "browser"}', '--virtual-time-budget=1800',
                                                  '--dump-dom', f'http://{url}/'], capture_output=True, timeout=20, check=True)
                            self.assertIn(b'<li>canary-task: 3/3 - fenced; coordinator review required</li>', dom.stdout)
                            print('Chromium rendered the fenced task from the read-only endpoint')
                        doc['generatedAt'] -= 90_001
                        sidecar.write_text(json.dumps(doc), encoding='utf-8')
                        self.assertEqual(get('/task-ledger-stalls'), (503, b'null'))
                        print(f'Isolated loopback {url}: disabled=404 enabled=200 stale=503 foreign-host=403 POST=501 snapshot unchanged')
                finally:
                    server.shutdown()
                    thread.join()


if __name__ == '__main__':
    unittest.main(verbosity=2)
