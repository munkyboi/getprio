import importlib.util
import os
import json
import fcntl
import hashlib
import pathlib
import tempfile
import shutil
import socket
import time
import subprocess
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer
import unittest
from unittest import mock

SCRIPT = pathlib.Path(__file__).resolve().parents[1] / 'maintenance-622-bounded.py'
APPLY = pathlib.Path(__file__).resolve().parent / 'fixtures/maintenance-622-synthetic-apply.py'
RECOVER = pathlib.Path(__file__).resolve().parent / 'fixtures/maintenance-622-synthetic-recover.py'
spec = importlib.util.spec_from_file_location('bounded', SCRIPT)
bounded = importlib.util.module_from_spec(spec)
spec.loader.exec_module(bounded)

class BasicTests(unittest.TestCase):
    def test_shared_core_refuses_synthetic_mode_without_fixture_validator(self):
        with tempfile.TemporaryDirectory(prefix='getprio-bounded-rollout-test-') as temp:
            args = mock.Mock(production=False, app_root=pathlib.Path(temp), pm2_home=pathlib.Path(temp))
            with mock.patch.object(bounded.os, 'geteuid', return_value=501):
                with self.assertRaisesRegex(RuntimeError, 'synthetic-only root required'):
                    bounded.execute(args)

    def test_production_entrypoint_rejects_synthetic_mode(self):
        args = mock.Mock(production=False)
        with mock.patch.object(bounded, 'parse_args', return_value=args), \
             mock.patch.object(bounded, 'execute', side_effect=AssertionError('must not execute')):
            with self.assertRaisesRegex(RuntimeError, 'production-only entry point'):
                bounded.main()

    def test_synthetic_entrypoint_rejects_production_mode(self):
        result = subprocess.run(['python3', str(APPLY), '--production', '--app-root', '/tmp', '--candidate-src', '/tmp', '--maintenance', '/tmp', '--pm2', '/bin/true', '--pm2-home', '/tmp', '--expected-executable', '/bin/true', '--expected-args-json', '[]', '--health-url', 'http://127.0.0.1:5000/api/health', '--expected-old', 'x', '--expected-candidate', 'y', '--confirm-frozen', 'all-known-writers-frozen'], capture_output=True, text=True)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('Synthetic fixture stopped', result.stderr)

    def test_health_requires_complete_json_and_expected_revision(self):
        sha = 'a' * 40
        class Handler(BaseHTTPRequestHandler):
            mode = 'valid'
            def do_GET(self):
                payload = json.dumps({'status':'ok', 'deploymentSha':sha}).encode()
                self.send_response(200)
                self.send_header('Content-Length', str(len(payload) + (10 if self.mode == 'truncated' else 0)))
                self.end_headers(); self.wfile.write(payload)
            def log_message(self, *args): pass
        server = HTTPServer(('127.0.0.1', 0), Handler)
        worker = threading.Thread(target=server.serve_forever, daemon=True); worker.start()
        try:
            url = f'http://127.0.0.1:{server.server_port}/api/health'
            self.assertTrue(bounded.healthy(url, expected_sha=sha))
            self.assertFalse(bounded.healthy(url, expected_sha='b' * 40))
            Handler.mode = 'truncated'
            self.assertFalse(bounded.healthy(url, expected_sha=sha))
        finally:
            server.shutdown(); worker.join(); server.server_close()

    def test_health_deadline_does_not_reset_for_trickled_headers(self):
        server = socket.socket(); server.bind(('127.0.0.1', 0)); server.listen(1)
        def trickle():
            conn, _ = server.accept()
            with conn:
                conn.recv(4096)
                for part in (b'HTTP/1.1 200 OK\r\n', b'X: ', b'a', b'b', b'c'):
                    try: conn.sendall(part)
                    except OSError: break
                    time.sleep(.02)
        worker = threading.Thread(target=trickle); worker.start()
        try:
            started = time.monotonic()
            self.assertFalse(bounded.healthy(f'http://127.0.0.1:{server.getsockname()[1]}/api/health', timeout=.05))
            self.assertLess(time.monotonic() - started, .5)
        finally:
            server.close(); worker.join(timeout=2)

    def test_root_effective_config_refuses_interpreter_injection(self):
        with tempfile.TemporaryDirectory() as temp:
            source = pathlib.Path(temp) / 'backend/src/config/env.js'
            source.parent.mkdir(parents=True); source.write_text('')
            with mock.patch.object(bounded.os, 'geteuid', return_value=0), \
                 mock.patch.object(bounded.subprocess, 'run', side_effect=AssertionError('must fail before subprocess')):
                for key in ('NODE_OPTIONS', 'NODE_PATH', 'LD_PRELOAD', 'DYLD_INSERT_LIBRARIES'):
                    with self.subTest(key=key), self.assertRaisesRegex(RuntimeError, 'unsafe inherited interpreter environment'):
                        bounded.validate_effective_config(pathlib.Path(temp), {key:'hostile'})

    def test_root_health_url_is_fixed(self):
        with mock.patch.object(bounded.os, 'geteuid', return_value=0):
            self.assertEqual(bounded.validate_health_url(bounded.PRODUCTION_HEALTH_URL), (5000, '/api/health'))
            with self.assertRaisesRegex(RuntimeError, 'production health identity mismatch'):
                bounded.validate_health_url('http://127.0.0.1:5001/api/health')

    def test_root_pm2_environment_excludes_interpreter_injection(self):
        with mock.patch.object(bounded.os, 'geteuid', return_value=0), \
             mock.patch.dict(bounded.os.environ, {'PATH':'/tmp/hostile', 'NODE_OPTIONS':'--require /tmp/hostile', 'LD_PRELOAD':'/tmp/hostile', 'PM2_HOME':'/root/.pm2'}):
            env = bounded.pm2_environment()
            self.assertEqual(env['PATH'], '/usr/bin:/bin')
            self.assertEqual(env['PM2_HOME'], '/root/.pm2')
            self.assertNotIn('NODE_OPTIONS', env)
            self.assertNotIn('LD_PRELOAD', env)

    def test_root_pm2_uses_pinned_node_not_shebang_path(self):
        with mock.patch.object(bounded.os, 'geteuid', return_value=0), \
             mock.patch.object(bounded, 'trusted_executable', return_value='/trusted/pm2'), \
             mock.patch.object(bounded, 'trusted_tool', return_value='/usr/bin/node'):
            self.assertEqual(bounded.pm2_command('/trusted/pm2', ['jlist']), ['/usr/bin/node', '/trusted/pm2', 'jlist'])
            with self.assertRaisesRegex(RuntimeError, 'executable mismatch'):
                bounded.pm2_command('/other/pm2', ['jlist'])
        with mock.patch.object(bounded.os, 'geteuid', return_value=501):
            self.assertEqual(bounded.pm2_command('/tmp/fake-pm2', ['jlist']), ['/tmp/fake-pm2', 'jlist'])
        with self.assertRaisesRegex(RuntimeError, 'unsupported PM2 operation'):
            bounded.pm2_command('/tmp/fake-pm2', ['delete', 'all'])

    def test_verified_executable_returns_stable_resolved_target(self):
        with tempfile.TemporaryDirectory() as temp:
            root = pathlib.Path(temp)
            first, second, alias = root/'first', root/'second', root/'alias'
            first.write_text('first'); second.write_text('second'); alias.symlink_to(first)
            good = os.stat_result((0o100755, 1, 1, 1, 0, 0, 0, 0, 0, 0))
            with mock.patch.object(bounded.os, 'stat', return_value=good):
                checked = bounded.trusted_executable(alias)
            alias.unlink(); alias.symlink_to(second)
            self.assertEqual(checked, str(first.resolve()))
            self.assertNotEqual(checked, str(alias.resolve()))

    def test_root_tools_ignore_path_and_reject_unsafe_executables(self):
        good = os.stat_result((0o100755, 1, 1, 1, 0, 0, 0, 0, 0, 0))
        unsafe = os.stat_result((0o100777, 1, 1, 1, 0, 0, 0, 0, 0, 0))
        with mock.patch.object(bounded.os, 'geteuid', return_value=0), \
             mock.patch.object(bounded.pathlib.Path, 'resolve', return_value=pathlib.Path('/usr/bin/curl')), \
             mock.patch.object(bounded.os, 'stat', return_value=good), \
             mock.patch.object(bounded.shutil, 'which', side_effect=AssertionError('root PATH must not be used')):
            self.assertEqual(bounded.trusted_tool('curl'), '/usr/bin/curl')
        with mock.patch.object(bounded.os, 'geteuid', return_value=0), \
             mock.patch.object(bounded.pathlib.Path, 'resolve', return_value=pathlib.Path('/usr/bin/curl')), \
             mock.patch.object(bounded.os, 'stat', return_value=unsafe):
            with self.assertRaisesRegex(RuntimeError, 'unsafe system tool'):
                bounded.trusted_tool('curl')
        with self.assertRaisesRegex(RuntimeError, 'unsupported system tool'):
            bounded.trusted_tool('unrecognized')

    def test_production_maintenance_and_candidate_paths_are_anchored(self):
        root = pathlib.Path('/var/www/getprio/backend')
        self.assertEqual(bounded.production_child(root/'.maintenance-622-d252d5ce', '.maintenance-622-'), root/'.maintenance-622-d252d5ce')
        self.assertEqual(bounded.production_child(root/'.candidate-622-d252d5ce', '.candidate-622-'), root/'.candidate-622-d252d5ce')
        for bad in (root/'.maintenance-622-../../outside', root/'.maintenance-622-badname', pathlib.Path('/tmp/.maintenance-622-d252d5ce'), root/'.maintenance-622-1234'):
            with self.subTest(path=bad), self.assertRaisesRegex(RuntimeError, 'production path identity mismatch'):
                bounded.production_child(bad, '.maintenance-622-')

    def test_existing_true_legacy_flag_is_preserved_and_invalid_forms_refused(self):
        flag = b'JWT_SECRET=synthetic-only\nLEGACY_SHARED_SECRET_COMPATIBILITY=true\n'
        self.assertEqual(bounded.preserve_or_add_legacy_flag(flag), flag)
        self.assertEqual(bounded.preserve_or_add_legacy_flag(b'JWT_SECRET=x'), b'JWT_SECRET=x\nLEGACY_SHARED_SECRET_COMPATIBILITY=true\n')
        for value in (b'LEGACY_SHARED_SECRET_COMPATIBILITY=false\n', b'LEGACY_SHARED_SECRET_COMPATIBILITY=true\nLEGACY_SHARED_SECRET_COMPATIBILITY=true\n', b'LEGACY_SHARED_SECRET_COMPATIBILITY=\"true\"\n'):
            with self.subTest(value=value), self.assertRaises(RuntimeError): bounded.preserve_or_add_legacy_flag(value)

    def test_production_and_synthetic_lock_paths_are_shared_with_recovery(self):
        recovery_spec = importlib.util.spec_from_file_location('recovery622', SCRIPT.with_name('maintenance-622-recover.py'))
        recovery = importlib.util.module_from_spec(recovery_spec)
        recovery_spec.loader.exec_module(recovery)
        root = pathlib.Path('/synthetic')
        for implementation in (bounded, recovery.base):
            self.assertEqual(implementation.shared_lock_path(root, True), pathlib.Path('/root/.getprio-maintenance-622.lock'))
            self.assertEqual(implementation.shared_lock_path(root, False), root / '.maintenance-622.lock')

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

class GuardTests(unittest.TestCase):
    def test_effective_config_uses_inherited_override_and_is_silent(self):
        with tempfile.TemporaryDirectory(prefix='getprio-bounded-rollout-test-', dir='/tmp') as temp:
            root = pathlib.Path(temp); config = root / 'backend' / 'src' / 'config'; config.mkdir(parents=True)
            (config / 'env.js').write_text("if(!process.env.LEGACY_SHARED_SECRET_COMPATIBILITY)process.env.LEGACY_SHARED_SECRET_COMPATIBILITY='true';const k='x'.repeat(32);module.exports={jwtSecret:k,csrfSecret:k,mfaEncryptionSecret:k,mfaRecoveryPepper:k,developerApiKeyPepper:k};")
            bounded.validate_effective_config(root, {})
            with self.assertRaisesRegex(RuntimeError, 'effective candidate configuration failed'):
                bounded.validate_effective_config(root, {'LEGACY_SHARED_SECRET_COMPATIBILITY':'false'})
    def test_actual_candidate_config_precedence_synthetic(self):
        candidate = pathlib.Path('/Volumes/Storage0/Projects/getprio/web-app/worktrees/security-legacy-compat-20261205/backend/src/config')
        dependencies = pathlib.Path('/Volumes/Storage0/Projects/getprio/web-app/worktrees/linked-visit-review-account-20261204/node_modules')
        if not candidate.is_dir() or not dependencies.is_dir(): self.skipTest('candidate or private read-only dependencies unavailable')
        comparison = subprocess.run(['git', 'diff', '--quiet', 'acbafa8e398997df081f97daa84928463f9494f1', '--', 'backend/src/config'], cwd=candidate.parents[2], check=False)
        self.assertEqual(comparison.returncode, 0, 'candidate config differs from reviewed parent')
        with tempfile.TemporaryDirectory(prefix='getprio-bounded-rollout-test-', dir='/tmp') as temp:
            root = pathlib.Path(temp); config = root / 'backend' / 'src' / 'config'; config.parent.mkdir(parents=True)
            shutil.copytree(candidate, config); (root / 'node_modules').symlink_to(dependencies, target_is_directory=True)
            (root / '.env').write_text('NODE_ENV=production\nJWT_SECRET=synthetic-legacy-value-at-least-32-characters\nMOBILE_QR_BASE_URL=https://example.invalid\nDEVELOPER_WEBHOOK_ENCRYPTION_KEY=synthetic-webhook-key-at-least-32-characters\nLEGACY_SHARED_SECRET_COMPATIBILITY=true\n')
            bounded.validate_effective_config(root, {})
            with self.assertRaisesRegex(RuntimeError, 'effective candidate configuration failed'):
                bounded.validate_effective_config(root, {'LEGACY_SHARED_SECRET_COMPATIBILITY':'false'})
            (root / 'backend' / '.env.local').write_text('LEGACY_SHARED_SECRET_COMPATIBILITY=true\n')
            bounded.validate_effective_config(root, {'LEGACY_SHARED_SECRET_COMPATIBILITY':'false'})

    def test_health_url_requires_exact_loopback_without_userinfo(self):
        bounded.validate_health_url('http://127.0.0.1:5001/api/health')
        for url in ('http://127.0.0.1:80@example.com/', 'http://user@127.0.0.1:5001/', 'http://127.0.0.1:5001/#fragment', 'https://127.0.0.1:5001/', 'http://127.0.0.1:99999/', 'http://127.0.0.1/', 'http://127.0.0.1:5001/api/other', 'http://127.0.0.1:5001/api/health?x=1'):
            with self.subTest(url=url), self.assertRaises(RuntimeError): bounded.validate_health_url(url)

    def test_health_listener_must_descend_from_pm2_pid(self):
        server = HTTPServer(('127.0.0.1', 0), FakeHealth)
        thread = threading.Thread(target=server.serve_forever, daemon=True); thread.start()
        try:
            url = f'http://127.0.0.1:{server.server_port}/'
            bounded.validate_listener(url, os.getpid())
            with self.assertRaisesRegex(RuntimeError, 'not owned by PM2 API'):
                bounded.validate_listener(url, 99999999)
        finally:
            server.shutdown(); thread.join(); server.server_close()

    def test_waits_for_delayed_process_and_listener_exit(self):
        import time
        with tempfile.TemporaryDirectory(prefix='getprio-bounded-rollout-test-', dir='/tmp') as temp:
            app = pathlib.Path(temp).resolve()
            child = subprocess.Popen(['/bin/sleep', '1'])
            metadata = [{'name':'getprio-api','pm2_env':{'pm_cwd':str(app),'pm_exec_path':'/usr/bin/fake','args':[],'status':'stopped'}}]
            fake = app / 'pm2'
            fake.write_text("#!/bin/sh\nprintf '%s' '%s'\n" % ('%s', json.dumps(metadata))); fake.chmod(0o700)
            server = HTTPServer(('127.0.0.1', 0), FakeHealth)
            thread = threading.Thread(target=server.serve_forever, daemon=True); thread.start()
            def stop_later():
                time.sleep(.5); server.shutdown(); server.server_close(); child.wait()
            stopper = threading.Thread(target=stop_later); stopper.start()
            try:
                started = time.monotonic()
                bounded.wait_for_stopped(str(fake), app, '/usr/bin/fake', [], child.pid, f'http://127.0.0.1:{server.server_port}/', timeout=5)
                self.assertGreaterEqual(time.monotonic() - started, .5)
            finally:
                stopper.join(); thread.join()
                if child.poll() is None: child.kill(); child.wait()

    def test_pm2_executable_and_args_must_match(self):
        with tempfile.TemporaryDirectory(prefix='getprio-bounded-rollout-test-', dir='/tmp') as temp:
            app = pathlib.Path(temp); fake = app / 'pm2'; metadata = [{'name':'getprio-api','pid':os.getpid(),'pm2_env':{'pm_cwd':str(app.resolve()),'pm_exec_path':'/usr/bin/bash','args':['-c','actual'],'status':'online','env':{}}}]
            fake.write_text('#!/bin/sh\nprintf \'%s\' \'%s\'\n' % ('%s', json.dumps(metadata))); fake.chmod(0o700)
            bounded.verify_pm2(str(fake), app.resolve(), '/usr/bin/bash', ['-c', 'actual'])
            with self.assertRaisesRegex(RuntimeError, 'arguments mismatch'):
                bounded.verify_pm2(str(fake), app.resolve(), '/usr/bin/bash', ['-c', 'different'])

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
            config = candidate / 'config'; config.mkdir(); (config / 'env.js').write_text("const f=require('fs');const p=require('path');const t=f.readFileSync(p.resolve(__dirname,'../../../.env'),'utf8');if(t.includes('LEGACY_SHARED_SECRET_COMPATIBILITY=true'))process.env.LEGACY_SHARED_SECRET_COMPATIBILITY='true';const k='x'.repeat(32);module.exports={jwtSecret:k,csrfSecret:k,mfaEncryptionSecret:k,mfaRecoveryPepper:k,developerApiKeyPepper:k};")
            env = app / '.env'; env.write_bytes(b'JWT_SECRET=synthetic-only\n'); env.chmod(0o600)
            pmhome = base / 'pm2'; pmhome.mkdir(); (pmhome / 'dump.pm2').write_text('synthetic dump')
            fake = base / 'fake-pm2'; fake.write_text('#!/bin/sh\nif [ "$1" = jlist ]; then printf \'%s\' \'%s\'; exit 0; fi\n[ "$1" != restart ]\n' % ('%s', json.dumps([{'name':'getprio-api','pid':os.getpid(),'pm2_env':{'pm_cwd':str(app),'pm_exec_path':'/usr/bin/fake','args':['fake'],'env':{},'status':'online'}}]))); fake.chmod(0o700)
            server = HTTPServer(('127.0.0.1', 0), FakeHealth)
            thread = threading.Thread(target=server.serve_forever, daemon=True); thread.start()
            try:
                args = ['python3', str(APPLY), '--app-root', str(app), '--candidate-src', str(candidate), '--maintenance', str(base / 'maintenance'), '--pm2', str(fake), '--expected-executable', '/usr/bin/fake', '--expected-args-json', '[\"fake\"]', '--pm2-home', str(pmhome), '--health-url', f'http://127.0.0.1:{server.server_port}/', '--expected-old', bounded.tree_hash(source), '--expected-candidate', bounded.tree_hash(candidate), '--confirm-frozen', 'all-known-writers-frozen']
                result = subprocess.run(args, text=True, capture_output=True, timeout=30)
                self.assertNotEqual(result.returncode, 0)
                self.assertNotIn('synthetic-only', result.stderr)
                maint = base / 'maintenance'
                self.assertEqual((source / 'app.js').read_text(), 'old')
                self.assertEqual((maint / 'env.before').read_bytes(), b'JWT_SECRET=synthetic-only\n')
                self.assertFalse((maint / 'phase-stopped').exists())
                self.assertTrue(candidate.exists())
            finally:
                server.shutdown(); thread.join(); server.server_close()

class RealPM2Tests(unittest.TestCase):
    def test_shared_lock_rejects_second_cooperating_writer(self):
        if os.geteuid() == 0: self.skipTest('non-root synthetic-only')
        with tempfile.TemporaryDirectory(prefix='getprio-bounded-rollout-test-', dir='/tmp') as temp:
            base = pathlib.Path(temp); app = base / 'app'; app.mkdir(); lock = app / '.maintenance-622.lock'
            fd = os.open(lock, os.O_RDWR | os.O_CREAT, 0o600)
            try:
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                args = ['python3',str(APPLY),'--app-root',str(app),'--candidate-src',str(base/'unused'),'--maintenance',str(base/'maint'),'--pm2','/bin/true','--expected-executable','/bin/true','--expected-args-json','[]','--pm2-home',str(base/'pm2'),'--health-url','http://127.0.0.1:1/','--expected-old','x','--expected-candidate','y','--confirm-frozen','all-known-writers-frozen']
                result = subprocess.run(args,text=True,capture_output=True,timeout=10)
                self.assertNotEqual(result.returncode, 0); self.assertFalse((base/'maint').exists())
            finally: os.close(fd)

    def test_real_isolated_pm2_restart_and_source_swap(self):
        if os.geteuid() == 0: self.skipTest('non-root synthetic-only')
        pm2 = '/tmp/getprio-offline-recovery-prototype-20261205/node_modules/pm2/bin/pm2'
        if not os.path.isfile(pm2): self.skipTest('cached PM2 unavailable')
        import socket, time
        with socket.socket() as sock:
            sock.bind(('127.0.0.1', 0)); port = sock.getsockname()[1]
        with tempfile.TemporaryDirectory(prefix='getprio-bounded-rollout-test-', dir='/tmp') as temp:
            base = pathlib.Path(temp); app = base / 'app'; source = app / 'backend' / 'src'; source.mkdir(parents=True)
            (source / 'app.js').write_text('old'); candidate = base / 'candidate'; candidate.mkdir(); (candidate / 'app.js').write_text('new')
            config = candidate / 'config'; config.mkdir(); (config / 'env.js').write_text("const f=require('fs');const p=require('path');const t=f.readFileSync(p.resolve(__dirname,'../../../.env'),'utf8');if(t.includes('LEGACY_SHARED_SECRET_COMPATIBILITY=true'))process.env.LEGACY_SHARED_SECRET_COMPATIBILITY='true';const k='x'.repeat(32);module.exports={jwtSecret:k,csrfSecret:k,mfaEncryptionSecret:k,mfaRecoveryPepper:k,developerApiKeyPepper:k};")
            envfile = app / '.env'; envfile.write_text('JWT_SECRET=synthetic-only\n'); envfile.chmod(0o600)
            pmhome = base / 'pm2'; pmhome.mkdir(); penv = {**os.environ, 'PM2_HOME': str(pmhome)}
            def pm(*args): return subprocess.run([pm2, *args], cwd=app, env=penv, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=45, check=True)
            try:
                pm('start', '/usr/bin/python3', '--name', 'getprio-api', '--interpreter', 'none', '--', '-m', 'http.server', str(port), '--bind', '127.0.0.1')
                pm('save')
                url = f'http://127.0.0.1:{port}/'
                for _ in range(30):
                    if bounded.healthy(url): break
                    time.sleep(.2)
                self.assertTrue(bounded.healthy(url))
                args = ['python3', str(APPLY), '--app-root', str(app), '--candidate-src', str(candidate), '--maintenance', str(base / 'maint'), '--pm2', pm2, '--expected-executable', '/usr/bin/python3', '--expected-args-json', json.dumps(['-m','http.server',str(port),'--bind','127.0.0.1']), '--pm2-home', str(pmhome), '--health-url', url, '--expected-old', bounded.tree_hash(source), '--expected-candidate', bounded.tree_hash(candidate), '--confirm-frozen', 'all-known-writers-frozen']
                recover = RECOVER
                for stage in ('old-moved','candidate-moved','flag-written'):
                    maint=base/('maint-'+stage);stage_args=args[:];stage_args[stage_args.index(str(base/'maint'))]=str(maint)
                    interrupted=subprocess.run(stage_args,text=True,capture_output=True,timeout=100,env={**os.environ,'GETPRIO_BOUNDED_SYNTHETIC_KILL_AFTER':stage})
                    self.assertEqual(interrupted.returncode,-9)
                    manifest=maint/'manifest.json';manifest_hash=hashlib.sha256(manifest.read_bytes()).hexdigest()
                    recovery_args=['python3',str(recover),'--app-root',str(app),'--maintenance',str(maint),'--manifest-sha256',manifest_hash,'--pm2',pm2,'--expected-executable','/usr/bin/python3','--expected-args-json',json.dumps(['-m','http.server',str(port),'--bind','127.0.0.1']),'--pm2-home',str(pmhome),'--health-url',url,'--confirm-frozen','all-known-writers-frozen','--confirm-quiescent','pm2-daemon-and-rpc-quiescent']
                    bad_args=recovery_args[:];bad_args[bad_args.index(manifest_hash)]='0'*64
                    refused=subprocess.run(bad_args,text=True,capture_output=True,timeout=30)
                    self.assertNotEqual(refused.returncode,0);self.assertFalse((maint/'phase-recovery-restored').exists())
                    if stage == 'flag-written':
                        staged = app / '.env.622-next'
                        staged.write_text('unexpected'); staged.chmod(0o600)
                        refused = subprocess.run(recovery_args,text=True,capture_output=True,timeout=30)
                        self.assertNotEqual(refused.returncode, 0)
                        self.assertEqual(staged.read_text(), 'unexpected')
                        staged.unlink()
                        interrupted_restore = subprocess.run(recovery_args,text=True,capture_output=True,timeout=30,env={**os.environ,'GETPRIO_BOUNDED_SYNTHETIC_KILL_AFTER':'dotenv-staged'})
                        self.assertEqual(interrupted_restore.returncode, -9)
                        self.assertEqual(staged.read_text(), 'JWT_SECRET=synthetic-only\n')
                    result=subprocess.run(recovery_args,text=True,capture_output=True,timeout=30)
                    self.assertEqual(result.returncode,0,result.stderr)
                    self.assertEqual((source/'app.js').read_text(),'old');self.assertEqual(envfile.read_text(),'JWT_SECRET=synthetic-only\n')
                    self.assertTrue((maint/'phase-recovery-restored').exists())
                    if not candidate.exists(): shutil.copytree(maint/'failed-src',candidate)
                existing_flag=b'JWT_SECRET=synthetic-only\nLEGACY_SHARED_SECRET_COMPATIBILITY=true\n'
                envfile.write_bytes(existing_flag); envfile.chmod(0o600)
                success_args=args[:];success_args[success_args.index(str(base/'maint'))]=str(base/'maint-success')
                result=subprocess.run(success_args,text=True,capture_output=True,timeout=100)
                self.assertEqual(result.returncode,0,result.stderr)
                self.assertEqual((source/'app.js').read_text(),'new')
                self.assertEqual((base/'maint-success'/'old-src'/'app.js').read_text(),'old')
                self.assertTrue((base/'maint-success'/'phase-health-ok').exists())
                self.assertEqual(envfile.read_bytes(),existing_flag)
            finally:
                subprocess.run([pm2, 'kill'], cwd=app, env=penv, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=45)

class ActualServerTests(unittest.TestCase):
    @unittest.skipUnless(os.environ.get('GETPRIO_SYNTHETIC_FULL_SERVER') == '1', 'explicit isolated full-server rehearsal only')
    def test_actual_backend_under_bounded_tool(self):
        import socket
        if os.geteuid() == 0: self.skipTest('non-root synthetic-only')
        repo = SCRIPT.parents[1]
        git = subprocess.run(['git','show','d984d6c04e843421b3a090badd88dcdfcf4d8ff6:scripts/fixtures/legacy-actual-server-maintenance.cjs'], cwd=repo, capture_output=True, text=True, check=True)
        fixture = git.stdout.replace('JWT_SECRET=synthetic-legacy-value-at-least-32-characters\\n', 'JWT_SECRET=synthetic-legacy-value-at-least-32-characters\\nLEGACY_SHARED_SECRET_COMPATIBILITY=true\\n')
        ports = []
        for _ in range(2):
            with socket.socket() as sock: sock.bind(('127.0.0.1',0)); ports.append(sock.getsockname()[1])
        if ports[0] == ports[1]: raise RuntimeError('port collision')
        root = f'/tmp/getprio-bounded-rollout-test-full-{os.getpid()}'
        if os.path.lexists(root): raise RuntimeError('fixture root exists')
        fixture = fixture.replace('/tmp/getprio-622-actual-server-20261205',root).replace('62951',str(ports[0])).replace('62952',str(ports[1]))
        fixture = fixture.replace("repo=path.resolve(__dirname,'../..')", 'repo='+json.dumps(str(repo)))
        fixture = fixture.replace('synthetic-actual-server','getprio-api')
        start = fixture.index(" let marker=path.join(root,'operation.pending')")
        end = fixture.rindex('}finally{')
        body = """
 let src=path.join(old,'backend/src'),next=path.join(candidate,'backend/src');
 const py="import importlib.util,sys;s=importlib.util.spec_from_file_location('m',sys.argv[1]);m=importlib.util.module_from_spec(s);s.loader.exec_module(m);print(m.tree_hash(sys.argv[2]));print(m.tree_hash(sys.argv[3]))";
 const helper=path.join(repo,'scripts/maintenance-622-bounded.py'), apply=path.join(repo,'scripts/tests/fixtures/maintenance-622-synthetic-apply.py');
 const hash=run('python3',['-c',py,helper,src,next]).trim().split('\\n');
 const argv=['-p',profile,path.join(old,'node_modules/.bin/tsx'),path.join(old,'backend/src/server.ts')];
 const argsFor=(maint)=>[apply,'--app-root',old,'--candidate-src',next,'--maintenance',maint,'--pm2',pm,'--expected-executable','/usr/bin/sandbox-exec','--expected-args-json',JSON.stringify(argv),'--pm2-home',path.join(root,'pm2'),'--health-url','http://127.0.0.1:%s/api/health','--expected-old',hash[0],'--expected-candidate',hash[1],'--confirm-frozen','all-known-writers-frozen'];
 for(const stage of ['old-moved','candidate-moved','flag-written']){
   const maint=path.join(root,'maint-'+stage);
   const killed=cp.spawnSync('python3',argsFor(maint),{cwd:old,env:{...env,GETPRIO_BOUNDED_SYNTHETIC_KILL_AFTER:stage},timeout:120000,encoding:'utf8'});
   if(killed.signal!=='SIGKILL'||!fs.existsSync(path.join(maint,'phase-prepared')))throw Error('interruption not captured');
   const manifestHash=sha(fs.readFileSync(path.join(maint,'manifest.json')));
   const recover=path.join(repo,'scripts/tests/fixtures/maintenance-622-synthetic-recover.py');
   run('python3',[recover,'--app-root',old,'--maintenance',maint,'--manifest-sha256',manifestHash,'--pm2',pm,'--expected-executable','/usr/bin/sandbox-exec','--expected-args-json',JSON.stringify(argv),'--pm2-home',path.join(root,'pm2'),'--health-url','http://127.0.0.1:%s/api/health','--confirm-frozen','all-known-writers-frozen','--confirm-quiescent','pm2-daemon-and-rpc-quiescent'],{cwd:old,env,timeout:120000});
   if(!fs.existsSync(next))fs.cpSync(path.join(maint,'failed-src'),next,{recursive:true});
   const verified=run('python3',['-c',py,helper,src,next]).trim().split('\\n');if(verified[0]!==hash[0]||verified[1]!==hash[1])throw Error('source restore mismatch');
   if(sha(fs.readFileSync(dot))!==sha(Buffer.from(dummy))||!health())throw Error('actual server recovery failed');
 }
 run('python3',argsFor(path.join(root,'maint')),{cwd:old,env,timeout:120000});
 if(!health())throw Error('actual candidate unhealthy');
 if(!fs.existsSync(path.join(root,'maint','phase-health-ok')))throw Error('missing health marker');
 console.log('PASS synthetic bounded helper with actual server');
 """ % (ports[1],ports[1])
        fixture = fixture[:start] + body + fixture[end:]
        allowed = {k:os.environ[k] for k in ('HOME','USER','PATH','TMPDIR') if k in os.environ}
        allowed.update({'LC_ALL':'C','SYNTHETIC_WRITERS_FROZEN':'all-three-workflows-and-operators'})
        with tempfile.TemporaryDirectory(prefix='getprio-bounded-rollout-harness-', dir='/tmp') as tmp:
            harness=pathlib.Path(tmp)/'harness.cjs';harness.write_text(fixture)
            result=subprocess.run(['node',str(harness)],cwd=repo,env=allowed,capture_output=True,text=True,timeout=360)
            self.assertEqual(result.returncode,0, 'Synthetic harness failed: '+str([line[:200] for line in result.stderr.splitlines() if line.startswith(('Error:', 'SyntaxError:', 'TypeError:'))]))
            self.assertIn('PASS synthetic bounded helper with actual server',result.stdout)

if __name__ == '__main__': unittest.main()
