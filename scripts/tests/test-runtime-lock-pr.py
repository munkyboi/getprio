"""Non-production tests for the standalone runtime writer lock."""
import fcntl
import os
import pathlib
import shutil
import signal
import subprocess
import sys
import tempfile
import time
import unittest

HELPER = pathlib.Path(__file__).resolve().parents[1] / 'getprio-runtime-lock.py'

class RuntimeLockPrerequisite(unittest.TestCase):
    def setUp(self):
        self.root = pathlib.Path(tempfile.mkdtemp(prefix='getprio-runtime-pr-'))
        self.lock = self.root / 'private' / 'writer.lock'
        self.wrapper = None
        self.child_pid = None
        self.pid_file = self.root / 'ready'

    def tearDown(self):
        if self.wrapper and self.wrapper.poll() is None:
            self.wrapper.terminate()
            try: self.wrapper.wait(timeout=5)
            except subprocess.TimeoutExpired: self.fail('Supervisor still alive; retain ' + str(self.root))
        if self.wrapper and self.child_pid is None:
            if not self.pid_file.exists(): self.fail('Child identity uncertain; retain ' + str(self.root))
            try: self.child_pid = int(self.pid_file.read_text())
            except (ValueError, OSError): self.fail('Child identity invalid; retain ' + str(self.root))
            if self.child_pid <= 1: self.fail('Child identity invalid; retain ' + str(self.root))
        if self.child_pid:
            deadline = time.monotonic() + 10
            while time.monotonic() < deadline:
                try: os.kill(self.child_pid, 0)
                except ProcessLookupError: break
                time.sleep(.05)
            else: self.fail('Child still alive; retain ' + str(self.root))
        shutil.rmtree(self.root)

    def invoke(self, *cmd, timeout=1):
        return subprocess.run([sys.executable, str(HELPER), '--lock-file', str(self.lock), '--timeout', str(timeout), '--', *cmd], capture_output=True, text=True, timeout=6)

    def test_child_inherits_same_held_lock_and_normal_cleanup(self):
        code = "import fcntl,os; fd=int(os.environ['GETPRIO_RUNTIME_LOCK_FD']); fcntl.flock(fd,fcntl.LOCK_EX|fcntl.LOCK_NB); print('held')"
        result = self.invoke(sys.executable, '-c', code)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('held', result.stdout)
        self.assertFalse((self.lock.parent / 'operation.pending').exists())

    def test_competing_writer_times_out_without_running(self):
        ready = self.pid_file
        code = "import os,pathlib,sys,time; pathlib.Path(sys.argv[1]).write_text(str(os.getpid())); time.sleep(2)"
        self.wrapper = subprocess.Popen([sys.executable, str(HELPER), '--lock-file', str(self.lock), '--timeout', '3', '--', sys.executable, '-c', code, str(ready)], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        deadline = time.monotonic() + 5
        while not ready.exists() and time.monotonic() < deadline: time.sleep(.02)
        self.assertTrue(ready.exists())
        marker = self.root / 'unexpected'
        result = self.invoke(sys.executable, '-c', 'open(%r,"w").close()' % str(marker))
        self.assertNotEqual(result.returncode, 0); self.assertFalse(marker.exists())
        self.assertEqual(self.wrapper.wait(timeout=5), 0)

    def test_stale_marker_refuses_new_child(self):
        self.lock.parent.mkdir(mode=0o700)
        (self.lock.parent / 'operation.pending').write_text('pending')
        marker = self.root / 'unexpected'
        result = self.invoke(sys.executable, '-c', 'open(%r,"w").close()' % str(marker))
        self.assertNotEqual(result.returncode, 0); self.assertFalse(marker.exists())
        self.assertTrue((self.lock.parent / 'operation.pending').exists())

    def test_lock_symlink_is_refused(self):
        self.lock.parent.mkdir(mode=0o700); self.lock.symlink_to(self.root / 'missing')
        result = self.invoke(sys.executable, '-c', 'pass')
        self.assertNotEqual(result.returncode, 0)

    def test_killed_supervisor_keeps_lock_until_owned_child_exits(self):
        ready = self.pid_file
        code = "import os,pathlib,sys,time; pathlib.Path(sys.argv[1]).write_text(str(os.getpid())); time.sleep(2)"
        self.wrapper = subprocess.Popen([sys.executable, str(HELPER), '--lock-file', str(self.lock), '--timeout', '3', '--', sys.executable, '-c', code, str(ready)], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        deadline = time.monotonic() + 5
        while not ready.exists() and time.monotonic() < deadline: time.sleep(.02)
        self.assertTrue(ready.exists()); self.child_pid = int(ready.read_text())
        self.wrapper.send_signal(signal.SIGKILL); self.wrapper.wait(timeout=5)
        with self.lock.open('r+') as probe:
            with self.assertRaises(BlockingIOError): fcntl.flock(probe, fcntl.LOCK_EX | fcntl.LOCK_NB)
        self.assertTrue((self.lock.parent / 'operation.pending').exists())

if __name__ == '__main__': unittest.main()
