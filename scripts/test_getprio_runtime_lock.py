import base64
import json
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

    def acknowledge_synthetic_interruption(self):
        result = self.invoke(sys.executable, '-c', 'pass', timeout=3)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('requires operator review', result.stderr)
        (self.lock.parent / 'operation.pending').unlink()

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
        self.acknowledge_synthetic_interruption()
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
        self.acknowledge_synthetic_interruption()
        self.assertEqual(self.invoke(sys.executable, '-c', 'pass', timeout=3).returncode, 0)
        self.assertFalse(stage.exists())

    def test_deploy_merge_sigkill_preserves_live_env_and_cleans_staged_copy(self):
        workflow = HELPER.parent.parent / '.github/workflows/deploy-digitalocean.yml'
        content = workflow.read_text().replace('\n          ', '\n')
        start = content.index('production_patch_file="${RUNTIME_STAGE}/production.env"')
        end = content.index('rm -f "${production_patch_file}"', content.index('mv -f "${production_tmp_file}"', start))
        snippet = content[start:end]
        snippet = snippet.replace('mv -f "${production_tmp_file}" "${production_env_file}"', 'kill -KILL $$\nmv -f "${production_tmp_file}" "${production_env_file}"')
        app = self.base / 'app'
        app.mkdir()
        (app / '.env').write_text('SECRET=old-synthetic\n')
        self.lock.parent.mkdir(mode=0o700)
        stage = self.lock.parent / 'stage.ABC123'
        env = dict(os.environ, DO_APP_DIR=str(app), RUNTIME_STAGE=str(stage))
        # macOS stat differs from GNU stat; both owned directories share a device.
        command = 'set -euo pipefail\numask 077\nmkdir "$RUNTIME_STAGE"\nprintf "SECRET=new-synthetic\\n" > "$RUNTIME_STAGE/production.env"\nstat(){ echo 1; }\n' + snippet
        result = subprocess.run([sys.executable, str(HELPER), '--lock-file', str(self.lock), '--timeout', '3', '--', 'bash', '-c', command], env=env, capture_output=True, text=True, timeout=10)
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual((app / '.env').read_text(), 'SECRET=old-synthetic\n')
        self.assertTrue(any(p.name.startswith('merged.') for p in stage.iterdir()))
        self.acknowledge_synthetic_interruption()
        self.assertEqual(self.invoke(sys.executable, '-c', 'pass', timeout=3).returncode, 0)
        self.assertFalse(stage.exists())

    def test_deploy_rejects_cross_device_before_changing_env(self):
        workflow = HELPER.parent.parent / '.github/workflows/deploy-digitalocean.yml'
        content = workflow.read_text().replace('\n          ', '\n')
        start = content.index('production_patch_file="${RUNTIME_STAGE}/production.env"')
        end = content.index('production_tmp_file="$(mktemp', start)
        app = self.base / 'app'
        app.mkdir()
        (app / '.env').write_text('SECRET=old-synthetic\n')
        env = dict(os.environ, DO_APP_DIR=str(app), RUNTIME_STAGE=str(self.base / 'stage'))
        command = 'stat(){ case "$3" in "$RUNTIME_STAGE") echo 1;; *) echo 2;; esac; }\n' + content[start:end]
        result = subprocess.run(['bash', '-c', command], env=env, capture_output=True, text=True, timeout=5)
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual((app / '.env').read_text(), 'SECRET=old-synthetic\n')

    def test_sandbox_merge_sigkill_is_cleaned_by_next_holder(self):
        workflow = HELPER.parent.parent / '.github/workflows/deploy-sandbox-digitalocean.yml'
        content = workflow.read_text().replace('\n          ', '\n')
        start = content.index('[ "$(stat -c %d /root/getprio-runtime-lock)"')
        end = content.index('trap - EXIT', start)
        snippet = content[start:end].replace('/root/getprio-runtime-lock', str(self.lock.parent))
        snippet = snippet.replace('mv -f "${capture_tmp_file}" .env', 'kill -KILL $$\nmv -f "${capture_tmp_file}" .env')
        app = self.base / 'app'
        app.mkdir()
        (app / '.env').write_text('SECRET=old-synthetic\n')
        env = dict(os.environ, DO_APP_DIR=str(app))
        command = 'set -euo pipefail\nstat(){ echo 1; }\ncd "$DO_APP_DIR"\n' + snippet
        result = subprocess.run([sys.executable, str(HELPER), '--lock-file', str(self.lock), '--timeout', '3', '--', 'bash', '-c', command], env=env, capture_output=True, text=True, timeout=10)
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual((app / '.env').read_text(), 'SECRET=old-synthetic\n')
        self.assertEqual(len(list(self.lock.parent.glob('stage.*'))), 1)
        self.acknowledge_synthetic_interruption()
        self.assertEqual(self.invoke(sys.executable, '-c', 'pass', timeout=3).returncode, 0)
        self.assertEqual(list(self.lock.parent.glob('stage.*')), [])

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

    def test_apple_atomic_cleanup_preserves_unknown_files(self):
        import importlib.util
        spec = importlib.util.spec_from_file_location('getprio_runtime_lock_cleanup', HELPER)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        stage = self.base / 'owned-apple-stage'
        stage.mkdir(mode=0o700)
        valid = stage / ('.env.oauth-' + 'a' * 24)
        valid.write_text('synthetic')
        valid.chmod(0o600)
        unknown = stage / 'unowned'
        unknown.write_text('preserve')
        with self.assertRaisesRegex(ValueError, 'unexpected Apple atomic staging contents'):
            module.cleanup_apple_atomic_stage(str(stage), '.env')
        self.assertTrue(valid.exists())
        self.assertTrue(unknown.exists())
        unknown.unlink()
        module.cleanup_apple_atomic_stage(str(stage), '.env')
        self.assertFalse(stage.exists())

    def test_apple_atomic_cleanup_rejects_stage_symlink(self):
        import importlib.util
        spec = importlib.util.spec_from_file_location('getprio_runtime_lock_symlink', HELPER)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        target = self.base / 'outside'
        target.mkdir()
        (target / ('.env.oauth-' + 'a' * 24)).write_text('preserve')
        stage = self.base / 'apple-stage'
        stage.symlink_to(target)
        with self.assertRaises(OSError):
            module.cleanup_apple_atomic_stage(str(stage), '.env')
        self.assertTrue((target / ('.env.oauth-' + 'a' * 24)).exists())

    def test_exit_status_and_inode_persist(self):
        result = self.invoke(sys.executable, '-c', 'raise SystemExit(23)')
        self.assertEqual(result.returncode, 23)
        inode = self.lock.stat().st_ino
        self.acknowledge_synthetic_interruption()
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
        self.acknowledge_synthetic_interruption()
        self.assertEqual(self.invoke(sys.executable, '-c', 'pass', timeout=3).returncode, 0)

    def test_lock_remains_held_when_node_dies_with_execfile_in_flight(self):
        worker_file = self.base / 'node.pid'
        child_file = self.base / 'exec.pid'
        code = ('const fs=require("fs"),c=require("child_process");'
                'fs.writeFileSync(process.argv[1],String(process.pid));'
                'const child=c.execFile("sleep",["30"]);'
                'fs.writeFileSync(process.argv[2],String(child.pid));setInterval(()=>{},1000)')
        self.holder = subprocess.Popen([sys.executable, str(HELPER), '--lock-file', str(self.lock), '--timeout', '3', '--', 'node', '-e', code, str(worker_file), str(child_file)])
        for _ in range(100):
            if child_file.exists():
                self.child = int(child_file.read_text())
                break
            time.sleep(.02)
        self.assertIsNotNone(self.child)
        os.kill(int(worker_file.read_text()), signal.SIGKILL)
        self.assertNotEqual(self.invoke(sys.executable, '-c', 'pass').returncode, 0)
        os.kill(self.child, signal.SIGKILL)
        self.child = None
        self.holder.wait(timeout=5)
        self.acknowledge_synthetic_interruption()
        self.assertEqual(self.invoke(sys.executable, '-c', 'pass', timeout=3).returncode, 0)

    def test_term_stops_worker_and_releases_lock(self):
        self.hold()
        self.holder.terminate()
        self.holder.wait(timeout=3)
        self.child = None
        self.acknowledge_synthetic_interruption()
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
        self.assertLess(content.index('unset GETPRIO_RUNTIME_LOCK_FD', remote), content.index('pm2 restart getprio-api --update-env', remote))

    def test_sandbox_rejects_production_path_aliases_and_allows_separate_cwd(self):
        workflow = HELPER.parent.parent / '.github/workflows/deploy-sandbox-digitalocean.yml'
        content = workflow.read_text()
        start = content.index("pm2 jlist | node -e '") + len("pm2 jlist | node -e '")
        end = content.index("\n          '", start)
        production = self.base / 'production'
        sandbox = self.base / 'sandbox'
        production.mkdir()
        (production / 'nested').mkdir()
        sandbox.mkdir()
        (sandbox / 'nested').mkdir()
        alias = self.base / 'production-alias'
        alias.symlink_to(production, target_is_directory=True)
        code = 'process.getuid=()=>0;\n' + content[start:end].replace('"/var/www/getprio"', json.dumps(str(production)))
        def check(app_dir, cwd, pm_home='/root/.pm2'):
            entry = [{'name':'getprio-api','pm2_env':{'pm_cwd':str(cwd),'PM2_HOME':pm_home}}]
            env = dict(os.environ, DO_APP_DIR=str(app_dir))
            return subprocess.run(['node','-e',code], input=json.dumps(entry), env=env, capture_output=True, text=True, timeout=5).returncode
        for app_dir in [production, production / 'nested', self.base, pathlib.Path('/'), alias, alias / 'nested']:
            self.assertNotEqual(check(app_dir, production), 0, str(app_dir))
        self.assertEqual(check(sandbox, sandbox / 'nested'), 0)
        self.assertNotEqual(check(sandbox, production), 0)
        self.assertNotEqual(check(sandbox, sandbox, '/other'), 0)

    def test_production_unsets_lock_metadata_before_pm2_update(self):
        workflow = HELPER.parent.parent / '.github/workflows/deploy-digitalocean.yml'
        content = workflow.read_text()
        self.assertLess(content.index('unset GETPRIO_RUNTIME_LOCK_FD'), content.index('pm2 restart getprio-api --update-env'))

if __name__ == '__main__':
    unittest.main()
