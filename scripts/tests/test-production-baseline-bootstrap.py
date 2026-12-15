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
            fd = lock.fileno()
            self.assertEqual(module.run_child([sys.executable, '-c', "print('ok')"], b'', fd, 3), b'ok\n')
            with self.assertRaisesRegex(ValueError, 'initializer failed'):
                module.run_child([sys.executable, '-c', 'raise SystemExit(3)'], b'', fd, 3)

    def test_marker_is_new_private_and_identity_checked(self):
        with tempfile.TemporaryDirectory() as root:
            directory = os.open(root, os.O_RDONLY | os.O_DIRECTORY)
            try:
                identity = module.create_marker(directory, os.geteuid())
                with self.assertRaises(FileExistsError): module.create_marker(directory, os.geteuid())
                with self.assertRaisesRegex(ValueError, 'changed'): module.remove_marker(directory, (0, 0), os.geteuid())
                module.remove_marker(directory, identity, os.geteuid())
                self.assertFalse((pathlib.Path(root) / module.MARKER_NAME).exists())
            finally: os.close(directory)

    def test_timeout_stops_descendant_group(self):
        with tempfile.TemporaryDirectory() as root, tempfile.TemporaryFile() as lock:
            sentinel = pathlib.Path(root) / 'unexpected'
            fd = lock.fileno()
            child = "import pathlib,time;time.sleep(1);pathlib.Path(%r).write_text('bad')" % str(sentinel)
            for tail in ('time.sleep(5)', 'pass'):
                parent = "import subprocess,sys,time;subprocess.Popen([sys.executable,'-c',%r]);%s" % (child, tail)
                with self.assertRaises(TimeoutError):
                    module.run_child([sys.executable, '-c', parent], b'', fd, 0.2)
                time.sleep(1.2)
                self.assertFalse(sentinel.exists())


if __name__ == '__main__': unittest.main()
