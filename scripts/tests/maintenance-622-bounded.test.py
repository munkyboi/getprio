import importlib.util
import os
import pathlib
import tempfile
import subprocess
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer
import unittest

SCRIPT = pathlib.Path(__file__).resolve().parents[1] / 'maintenance-622-bounded.py'
spec = importlib.util.spec_from_file_location('bounded', SCRIPT)
bounded = importlib.util.module_from_spec(spec)
spec.loader.exec_module(bounded)

class BasicTests(unittest.TestCase):
    def test_atomic_write_retains_mode_and_content(self):
        with tempfile.TemporaryDirectory(prefix='getprio-bounded-rollout-test-') as root:
            path = pathlib.Path(root) / '.env'
            path.write_bytes(b'FAKE=value\n')
            path.chmod(0o600)
            old, st = bounded.read_regular(path)
            bounded.atomic_write(path, old + b'LEGACY_SHARED_SECRET_COMPATIBILITY=true\n', st)
            self.assertEqual(path.read_bytes(), b'FAKE=value\nLEGACY_SHARED_SECRET_COMPATIBILITY=true\n')
            self.assertEqual(path.stat().st_mode & 0o777, 0o600)
    def test_tree_hash_rejects_symlink(self):
        with tempfile.TemporaryDirectory(prefix='getprio-bounded-rollout-test-') as root:
            path = pathlib.Path(root)
            (path / 'source').write_text('fake')
            (path / 'link').symlink_to(path / 'source')
            with self.assertRaises(RuntimeError): bounded.tree_hash(path)
    def test_exclusive_backup_does_not_overwrite(self):
        with tempfile.TemporaryDirectory(prefix='getprio-bounded-rollout-test-') as root:
            path = pathlib.Path(root) / 'before'
            bounded.write_exclusive(path, b'old')
            with self.assertRaises(FileExistsError): bounded.write_exclusive(path, b'new')
            self.assertEqual(path.read_bytes(), b'old')

class FakeHealth(BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(200); self.end_headers(); self.wfile.write(b'ok')
    def log_message(self, *args): pass

class SequenceTests(unittest.TestCase):
    def test_synthetic_apply_and_restart_failure_retains_before_images(self):
        if os.geteuid() == 0: self.skipTest('fixture must run non-root')
        with tempfile.TemporaryDirectory(prefix='getprio-bounded-rollout-test-', dir='/tmp') as temp:
            base = pathlib.Path(temp)
            app = base / 'app'; source = app / 'backend' / 'src'; source.mkdir(parents=True)
            (source / 'app.js').write_text('old')
            candidate = base / 'candidate'; candidate.mkdir(); (candidate / 'app.js').write_text('new')
            env = app / '.env'; env.write_bytes(b'JWT_SECRET=synthetic-only\n'); env.chmod(0o600)
            pmhome = base / 'pm2'; pmhome.mkdir(); (pmhome / 'dump.pm2').write_text('synthetic dump')
            fake = base / 'fake-pm2'; fake.write_text('#!/bin/sh\n[ "$1" != restart ]\n'); fake.chmod(0o700)
            server = HTTPServer(('127.0.0.1', 0), FakeHealth)
            thread = threading.Thread(target=server.serve_forever, daemon=True); thread.start()
            try:
                args = ['python3', str(SCRIPT), '--app-root', str(app), '--candidate-src', str(candidate), '--maintenance', str(base / 'maintenance'), '--pm2', str(fake), '--pm2-home', str(pmhome), '--health-url', f'http://127.0.0.1:{server.server_port}/', '--expected-old', bounded.tree_hash(source), '--expected-candidate', bounded.tree_hash(candidate), '--confirm-frozen', 'all-known-writers-frozen']
                result = subprocess.run(args, text=True, capture_output=True, timeout=15)
                self.assertNotEqual(result.returncode, 0)
                self.assertNotIn('synthetic-only', result.stderr)
                maint = base / 'maintenance'
                self.assertEqual((maint / 'old-src' / 'app.js').read_text(), 'old')
                self.assertEqual((maint / 'env.before').read_bytes(), b'JWT_SECRET=synthetic-only\n')
                self.assertTrue((maint / 'phase-flag-written').exists())
                self.assertEqual((source / 'app.js').read_text(), 'new')
            finally:
                server.shutdown(); thread.join(); server.server_close()

if __name__ == '__main__': unittest.main()
