import importlib.util
import os
import pathlib
import subprocess
import sys
import tempfile
import time
import unittest

PATH = pathlib.Path(__file__).resolve().parents[1] / 'production-baseline-bootstrap.py'
spec = importlib.util.spec_from_file_location('baseline_bootstrap', PATH)
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


class ChildTests(unittest.TestCase):
    def test_success_and_nonzero(self):
        with tempfile.TemporaryFile() as lock:
            self.assertEqual(module.run_child([sys.executable, '-c', "print('ok')"], b'', lock.fileno(), 3), b'ok\n')
            with self.assertRaisesRegex(ValueError, 'initializer failed'):
                module.run_child([sys.executable, '-c', 'raise SystemExit(3)'], b'', lock.fileno(), 3)

    def test_timeout_stops_descendant_group(self):
        with tempfile.TemporaryDirectory() as root, tempfile.TemporaryFile() as lock:
            sentinel = pathlib.Path(root) / 'unexpected'
            child = "import pathlib,time;time.sleep(1);pathlib.Path(%r).write_text('bad')" % str(sentinel)
            for tail in ('time.sleep(5)', 'pass'):
                parent = "import subprocess,sys,time;subprocess.Popen([sys.executable,'-c',%r]);%s" % (child, tail)
                with self.assertRaises(TimeoutError):
                    module.run_child([sys.executable, '-c', parent], b'', lock.fileno(), 0.2)
                time.sleep(1.2)
                self.assertFalse(sentinel.exists())


if __name__ == '__main__': unittest.main()
