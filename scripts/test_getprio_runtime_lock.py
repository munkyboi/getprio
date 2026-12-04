import base64
import os
import pathlib
import signal
import subprocess
import sys
import tempfile
import time
import unittest
from unittest import mock

HELPER = pathlib.Path(__file__).with_name('getprio-runtime-lock.py')

class RuntimeLockTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix='getprio-oauth-lock-proof-')
        self.base = pathlib.Path(self.temp.name)
        self.lock = self.base / 'private' / 'writer.lock'
        self.child = None
        self.holder = None

    def tearDown(self):
        if self.holder and self.holder.poll() is None:
            self.holder.kill()
            self.holder.wait()
        if self.child:
            try:
                os.kill(self.child, signal.SIGKILL)
            except ProcessLookupError:
                pass
        self.temp.cleanup()

    def invoke(self, *cmd, timeout=1):
        return subprocess.run([sys.executable, str(HELPER), '--lock-file', str(self.lock), '--timeout', str(timeout), '--', *cmd], capture_output=True, text=True, timeout=6)

    def hold(self):
        marker = self.base / 'child.pid'
        code = 'import os,time; open(%r,"w").write(str(os.getpid())); time.sleep(30)' % str(marker)
        self.holder = subprocess.Popen([sys.executable, str(HELPER), '--lock-file', str(self.lock), '--timeout', '3', '--', sys.executable, '-c', code])
        for _ in range(100):
            if marker.exists():
                self.child = int(marker.read_text())
                return
            time.sleep(.02)
        self.fail('holder failed to start')

    def test_contention_times_out_without_entering(self):
        self.hold()
        marker = self.base / 'entered'
        result = self.invoke(sys.executable, '-c', 'open(%r,"w").close()' % str(marker))
        self.assertNotEqual(result.returncode, 0)
        self.assertFalse(marker.exists())

    def test_killed_wrapper_leaves_child_holding_lock(self):
        self.hold()
        self.holder.kill()
        self.holder.wait()
        self.assertNotEqual(self.invoke(sys.executable, '-c', 'pass').returncode, 0)
        os.kill(self.child, signal.SIGKILL)
        self.child = None
        result = self.invoke(sys.executable, '-c', 'pass', timeout=3)
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_rejects_symlink_lock(self):
        self.lock.parent.mkdir(mode=0o700)
        self.lock.symlink_to(self.base / 'target')
        self.assertNotEqual(self.invoke(sys.executable, '-c', 'pass').returncode, 0)
        self.assertFalse((self.base / 'target').exists())

    def test_privileged_execution_rejects_any_other_lock_path(self):
        import importlib.util
        spec = importlib.util.spec_from_file_location('getprio_runtime_lock', HELPER)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        with mock.patch.object(sys, 'argv', ['lock', '--lock-file', str(self.lock), '--', 'true']), mock.patch.object(os, 'geteuid', return_value=0):
            with self.assertRaisesRegex(ValueError, 'unexpected privileged lock path'):
                module.main()
        self.assertFalse(self.lock.parent.exists())

    def test_crash_staging_removed_only_after_previous_holder_exits(self):
        self.hold()
        stage = self.lock.parent / 'stage.ABC123'
        stage.mkdir(mode=0o700)
        secret = stage / 'production.env'
        secret.write_text('synthetic')
        secret.chmod(0o600)
        self.assertNotEqual(self.invoke(sys.executable, '-c', 'pass').returncode, 0)
        self.assertTrue(secret.exists())
        self.holder.kill()
        self.holder.wait()
        os.kill(self.child, signal.SIGKILL)
        self.child = None
        self.assertEqual(self.invoke(sys.executable, '-c', 'pass', timeout=3).returncode, 0)
        self.assertFalse(stage.exists())

    def test_unexpected_stage_contents_fail_closed(self):
        self.lock.parent.mkdir(mode=0o700)
        stage = self.lock.parent / 'stage.ABC123'
        stage.mkdir(mode=0o700)
        unknown = stage / 'unexpected'
        unknown.write_text('preserve')
        self.assertNotEqual(self.invoke(sys.executable, '-c', 'pass').returncode, 0)
        self.assertTrue(unknown.exists())

    def test_stage_symlink_is_never_followed(self):
        self.lock.parent.mkdir(mode=0o700)
        target = self.base / 'outside'
        target.mkdir()
        (target / 'production.env').write_text('preserve')
        (self.lock.parent / 'stage.ABC123').symlink_to(target)
        self.assertNotEqual(self.invoke(sys.executable, '-c', 'pass').returncode, 0)
        self.assertTrue((target / 'production.env').exists())

    def test_exit_status_and_inode_persist(self):
        result = self.invoke(sys.executable, '-c', 'raise SystemExit(23)')
        self.assertEqual(result.returncode, 23)
        inode = self.lock.stat().st_ino
        self.assertEqual(self.invoke(sys.executable, '-c', 'pass').returncode, 0)
        self.assertEqual(self.lock.stat().st_ino, inode)

    def test_lock_remains_held_by_nested_worker_after_wrapper_and_shell_die(self):
        marker = self.base / 'nested.pid'
        command = 'sleep 30 & echo $! > "$1"; wait'
        self.holder = subprocess.Popen([sys.executable, str(HELPER), '--lock-file', str(self.lock), '--timeout', '3', '--', 'bash', '-c', command, 'worker', str(marker)])
        for _ in range(100):
            if marker.exists():
                self.child = int(marker.read_text())
                break
            time.sleep(.02)
        self.assertIsNotNone(self.child)
        # The shell is in a separate process group; terminate it without the worker.
        shell = os.getpgid(self.child)
        self.holder.kill()
        self.holder.wait()
        os.kill(shell, signal.SIGKILL)
        self.assertNotEqual(self.invoke(sys.executable, '-c', 'pass').returncode, 0)
        os.kill(self.child, signal.SIGKILL)
        self.child = None
        self.assertEqual(self.invoke(sys.executable, '-c', 'pass', timeout=3).returncode, 0)

    def test_term_stops_worker_and_releases_lock(self):
        self.hold()
        self.holder.terminate()
        self.holder.wait(timeout=3)
        self.child = None
        result = self.invoke(sys.executable, '-c', 'pass', timeout=3)
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_deployment_stream_extracts_only_after_lock(self):
        workflow = HELPER.parent.parent / '.github/workflows/deploy-digitalocean.yml'
        content = workflow.read_text().replace('\n          ', '\n')
        start = content.index('tar -C "${runtime_payload_dir}" -cf - production.env deploy.sh | ssh')
        end = content.index('\n\n      - name:', start)
        pipeline = content[start:end].replace('/root/getprio-runtime-lock', str(self.base / 'host-lock'))
        pipeline = pipeline.replace('[ \\\"\\$(id -u)\\\" = 0 ]', 'true')
        payload = self.base / 'payload'
        payload.mkdir()
        (payload / 'production.env').write_text('synthetic\n')
        (payload / 'deploy.sh').write_text('test "$(cat "$RUNTIME_STAGE/production.env")" = synthetic\nprintf pass > "$DO_APP_DIR/result"\n')
        env = dict(os.environ, DO_APP_DIR=str(self.base), DEPLOY_SHA='a' * 40,
                   DEPLOY_BRANCH='main', DO_HOST='dummy', DO_USER='dummy', DO_PORT='22',
                   runtime_payload_dir=str(payload), runtime_lock_encoded=base64.b64encode(HELPER.read_bytes()).decode())
        command = 'set -euo pipefail\nssh(){ local cmd="${@: -1}"; bash -c "$cmd"; }\n' + pipeline
        result = subprocess.run(['bash', '-c', command], env=env, capture_output=True, text=True, timeout=10)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual((self.base / 'result').read_text(), 'pass')

    def test_apple_workflow_uses_same_lock(self):
        workflow = HELPER.parent.parent / '.github/workflows/oauth-apple-runtime.yml'
        line = next(x.strip() for x in workflow.read_text().splitlines() if x.strip().startswith('ssh -i "$key"'))
        synthetic = self.base / 'transaction.cjs'
        synthetic.write_text('require("fs").writeFileSync(process.env.RESULT_FILE,"pass")\n')
        line = line.replace('/root/getprio-runtime-lock/writer.lock', str(self.lock))
        line = line.replace('scripts/apple-oauth-runtime-transaction.cjs', str(synthetic))
        env = dict(os.environ, key='dummy', DO_PORT='22', known='dummy', DO_USER='dummy', DO_HOST='dummy',
                   GITHUB_SHA='a' * 40, RESULT_FILE=str(self.base / 'result'),
                   runtime_lock_encoded=base64.b64encode(HELPER.read_bytes()).decode())
        command = 'set -euo pipefail\nssh(){ local cmd="${@: -1}"; bash -c "$cmd"; }\n' + line
        result = subprocess.run(['bash', '-c', command], env=env, capture_output=True, text=True, timeout=10)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual((self.base / 'result').read_text(), 'pass')

    def test_sandbox_workflow_uses_same_lock_before_remote_work(self):
        workflow = HELPER.parent.parent / '.github/workflows/deploy-sandbox-digitalocean.yml'
        content = workflow.read_text()
        lock = content.index('--lock-file /root/getprio-runtime-lock/writer.lock')
        remote = content.index("<<'REMOTE'", lock)
        identity = content.index('pm2 jlist | node -e', remote)
        first_write = content.index('git fetch origin main', remote)
        self.assertLess(lock, remote)
        self.assertLess(identity, first_write)

if __name__ == '__main__':
    unittest.main()
