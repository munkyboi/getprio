#!/usr/bin/env python3
"""Opt-in, synthetic private PostgreSQL integration; retain owned fixtures.

Host identity, trusted closure and Linux fdinfo are substituted; PostgreSQL,
Node child and the merged provisioning core are real. No production data.
"""
import fcntl
import hashlib
import importlib.util
import json
import os
import pathlib
import pwd
import secrets
import shutil
import socket
import subprocess
import tempfile
import unittest
from contextlib import ExitStack
from types import SimpleNamespace
from unittest.mock import patch
from urllib.parse import quote

HERE = pathlib.Path(__file__).resolve()
REPO = HERE.parents[2]
BASE = pathlib.Path(os.environ.get('GETPRIO_PRIVATE_FIXTURE_BASE', '/nonexistent'))
BIN = pathlib.Path(os.environ.get('GETPRIO_FIXTURE_PG_BIN', '/nonexistent'))
DEPENDENCIES = pathlib.Path(os.environ.get('GETPRIO_FIXTURE_DEPS', '/nonexistent'))
NODE = pathlib.Path(shutil.which('node') or '/nonexistent').resolve()
spec = importlib.util.spec_from_file_location('operator', REPO / 'scripts/getprio-sandbox-provision-operator.py')
operator = importlib.util.module_from_spec(spec); spec.loader.exec_module(operator)

@unittest.skipUnless(os.environ.get('GETPRIO_RUN_PRIVATE_PG') == '1' and os.geteuid() != 0, 'private nonroot opt-in required')
class ProvisionRealPG(unittest.TestCase):
    def test_actual_node_and_merged_database_core_on_owned_cluster(self):
        if shutil.disk_usage('/').free < 3 * 1024**3: self.fail('system free space below 3 GiB')
        for name in ('initdb','pg_ctl','psql'):
            self.assertTrue((BIN / name).is_file())
        self.assertTrue(BASE.is_absolute() and BASE.is_dir()); self.assertTrue(DEPENDENCIES.is_absolute() and (DEPENDENCIES / 'pg').is_dir()); self.assertTrue(NODE.is_file())
        if shutil.disk_usage(BASE).free < 1024**3: self.fail('fixture volume free space below 1 GiB')
        os.umask(0o077)
        fixture = pathlib.Path(tempfile.mkdtemp(prefix='getprio-sandbox-operator-pg-', dir=BASE)).resolve()
        socket_dir = pathlib.Path(tempfile.mkdtemp(prefix='gspo-', dir='/tmp')).resolve()
        data = fixture / 'data'; password = secrets.token_hex(24); user = pwd.getpwuid(os.getuid()).pw_name
        pwfile = fixture / 'init-pw'; pwfile.write_text(password + '\n'); pwfile.chmod(0o600)
        with socket.socket() as probe:
            probe.bind(('127.0.0.1',0)); port = probe.getsockname()[1]
        pgpass = fixture / 'pgpass'; pgpass.write_text(f'*:{port}:*:{user}:{password}\n'); pgpass.chmod(0o600)
        env = {'PATH':'/usr/bin:/bin:/opt/homebrew/bin','HOME':str(fixture),'LC_ALL':'C','PGPASSFILE':str(pgpass)}
        def run(name, args, *, check=True):
            return subprocess.run([str(BIN / name), *map(str,args)], env=env, stdin=subprocess.DEVNULL,
                                  stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True, timeout=120, check=check)
        def query(database, sql, host=socket_dir):
            return run('psql',['-X','-q','-A','-t','-v','ON_ERROR_STOP=1','-h',host,'-p',port,'-U',user,'-d',database,'-c',sql]).stdout.strip()
        cluster = None
        def identify(database='postgres'):
            result = query(database,"SELECT current_database() || '|' || current_setting('data_directory') || '|' || COALESCE(inet_server_addr()::text,'unix') || '|' || (pg_control_system()).system_identifier::text")
            name, directory, address, observed = result.split('|')
            self.assertEqual(name,database); self.assertEqual(pathlib.Path(directory).resolve(),data.resolve()); self.assertEqual(address,'unix')
            if cluster is not None: self.assertEqual(observed,cluster)
            return observed
        self.addCleanup(lambda: print('OWNED_FIXTURE_RETAINED',fixture,'SOCKET',socket_dir,flush=True))
        run('initdb',['-D',data,'-A','scram-sha-256','-U',user,'--pwfile',pwfile,'--no-instructions'])
        try:
            run('pg_ctl',['-D',data,'-l',fixture/'log','-o',f"-c listen_addresses=127.0.0.1 -c unix_socket_directories='{socket_dir}' -p {port}",'-w','start'])
            cluster = identify(); self.assertRegex(cluster,r'^[1-9]\d*$')
            identify(); run('psql',['-X','-q','-v','ON_ERROR_STOP=1','-h',socket_dir,'-p',port,'-U',user,'-d','postgres','-c','CREATE DATABASE fixture_production'])
            identify(); run('psql',['-X','-q','-v','ON_ERROR_STOP=1','-h',socket_dir,'-p',port,'-U',user,'-d','postgres','-c','REVOKE CONNECT ON DATABASE fixture_production FROM PUBLIC'])
            identify('fixture_production')
            run('psql',['-X','-q','-v','ON_ERROR_STOP=1','-h',socket_dir,'-p',port,'-U',user,'-d','fixture_production','-c',"CREATE TABLE synthetic_sentinel(value text); INSERT INTO synthetic_sentinel VALUES ('preserved')"])
            prod_oid = query('fixture_production',"SELECT oid::text FROM pg_database WHERE datname=current_database()")
            role_oid = query('fixture_production',"SELECT oid::text FROM pg_roles WHERE rolname=current_user")
            tcp = query('fixture_production',"SELECT current_database() || '|' || current_setting('data_directory') || '|' || inet_server_addr()::text || '|' || (pg_control_system()).system_identifier::text",'127.0.0.1')
            name,directory,address,tcp_cluster = tcp.split('|')
            self.assertEqual((name,pathlib.Path(directory).resolve(),address,tcp_cluster),('fixture_production',data.resolve(),'127.0.0.1/32',cluster))
            checkout = fixture / 'checkout'; checkout.mkdir(); backend = checkout/'backend'; backend.mkdir(); scripts = checkout/'scripts'; scripts.mkdir()
            (backend/'package.json').write_text('{}'); (backend/'src').symlink_to(REPO/'backend/src',target_is_directory=True)
            (backend/'node_modules').symlink_to(DEPENDENCIES,target_is_directory=True)
            (scripts/'getprio-sandbox-provisioner.cjs').symlink_to(REPO/'scripts/getprio-sandbox-provisioner.cjs')
            (scripts/'sandbox-provision-client.cjs').symlink_to(REPO/'scripts/sandbox-provision-client.cjs')
            (scripts/'sandbox-operator-module-guard.cjs').symlink_to(REPO/'scripts/sandbox-operator-module-guard.cjs')
            (scripts/'helpers').symlink_to(REPO/'scripts/helpers',target_is_directory=True)
            (checkout/'database').symlink_to(REPO/'database',target_is_directory=True)
            own_script=scripts/'getprio-sandbox-provision-operator.py'; shutil.copyfile(REPO/'scripts/getprio-sandbox-provision-operator.py',own_script)
            control=fixture/'control'; control.mkdir(); lock=control/'writer.lock'; lock.write_bytes(b''); lock.chmod(0o600)
            pending=control/'operation.pending'; pending.write_bytes(b'fixture pending\n'); pending.chmod(0o600)
            complete=control/'installation.complete'; complete.write_bytes(b'getprio-runtime-lock-v1\n'); complete.chmod(0o600)
            manifest_dir=fixture/'manifest'; manifest_dir.mkdir(); manifest=manifest_dir/'credentials.json'
            authority=f'{quote(user)}:{quote(password)}@127.0.0.1:{port}'
            manifest.write_text(json.dumps({'adminUrl':f'postgres://{authority}/postgres','productionUrl':f'postgres://{authority}/fixture_production','sourceDigest':'a'*64,'release':'b'*40})); manifest.chmod(0o600)
            lock_fd=os.open(lock,os.O_RDWR); fcntl.flock(lock_fd,fcntl.LOCK_EX | fcntl.LOCK_NB)
            prod_db=hashlib.sha256(f'{cluster}:{prod_oid}'.encode()).hexdigest(); prod_role=hashlib.sha256(f'{cluster}:{role_oid}'.encode()).hexdigest()
            actual_run=subprocess.run
            def synthetic_run(args, **kwargs):
                if args[:2] != [str(NODE),'-e']: raise AssertionError('unexpected child')
                self.assertEqual(kwargs['cwd'],checkout); self.assertIn(lock_fd,kwargs['pass_fds'])
                return actual_run([args[0],'--preserve-symlinks',*args[1:]],**kwargs)
            real_read=operator.read_protected
            def private_path(file, is_directory, private=False):
                file=pathlib.Path(file)
                if file == pathlib.Path('/etc/machine-id'): return SimpleNamespace()
                if file == NODE: return os.stat(NODE)
                if fixture not in file.parents and file != fixture: raise AssertionError('unexpected path')
                st=os.lstat(file)
                if st.st_uid != os.getuid() or (is_directory and not file.is_dir()) or (not is_directory and not file.is_file()): raise ValueError('unsafe fixture path')
                return st
            try:
                with ExitStack() as stack:
                    for key,value in {'ROOT':checkout,'LOCK':lock,'PENDING':pending,'MANIFEST':manifest,'NODE':NODE,'__file__':str(own_script),'PROD_DB':prod_db,'PROD_ROLE':prod_role}.items(): stack.enter_context(patch.object(operator,key,value))
                    stack.enter_context(patch.object(operator.os,'geteuid',return_value=0))
                    stack.enter_context(patch.object(operator.sys,'argv',['fixture','--writers-independently-frozen']))
                    stack.enter_context(patch.object(operator,'ancestors',return_value=None))
                    stack.enter_context(patch.object(operator,'protected',side_effect=private_path))
                    stack.enter_context(patch.object(operator,'verify_lock',return_value=(1,2,3,4)))
                    stack.enter_context(patch.object(operator,'closure_digest',return_value='a'*64))
                    stack.enter_context(patch.object(operator,'file_sha256',return_value=operator.NODE_SHA256))
                    stack.enter_context(patch.object(operator,'read_protected',side_effect=lambda p,limit,private=False: b'fixture-machine' if str(p)=='/etc/machine-id' else real_read(p,limit,private)))
                    stack.enter_context(patch.object(operator,'MACHINE_SHA256',hashlib.sha256(b'fixture-machine').hexdigest()))
                    stack.enter_context(patch.object(operator.subprocess,'run',side_effect=synthetic_run))
                    stack.enter_context(patch.dict(os.environ,{'GETPRIO_RUNTIME_LOCK_FD':str(lock_fd)}))
                    self.assertEqual(operator.main(),75)
            finally: os.close(lock_fd)
            receipt=json.loads((manifest.parent/'provision-receipt.json').read_text())
            self.assertEqual(receipt['clusterId'],cluster)
            self.assertEqual(receipt['sandboxId'],query('postgres',"SELECT oid FROM pg_database WHERE datname='getprio_sandbox'"))
            self.assertEqual(receipt['ownerId'],query('postgres',"SELECT oid FROM pg_roles WHERE rolname='getprio_sandbox_owner'"))
            self.assertEqual(receipt['runtimeId'],query('postgres',"SELECT oid FROM pg_roles WHERE rolname='getprio_sandbox_runtime'"))
            self.assertEqual((receipt['markerDev'],receipt['markerIno']),(3,4))
            if os.environ.get('GETPRIO_TEST_SANDBOX_RECOVERY') == '1':
                recovery_js = r"""const {Client}=require('pg');const {verifySandboxRecovery}=require('./scripts/getprio-sandbox-recovery.cjs');let input='';process.stdin.on('data',x=>input+=x);process.stdin.on('end',async()=>{let clients=[];try{const v=JSON.parse(input);clients=['postgres','fixture_production','getprio_sandbox'].map(name=>new Client({...v.config,database:name}));for(const c of clients)await c.connect();const result=await verifySandboxRecovery({admin:clients[0],production:clients[1],target:clients[2],receipt:v.receipt});if(result.safeToClear!==false)throw Error();for(const c of clients)await c.end();process.exit(0)}catch{for(const c of clients)try{await c.end()}catch{}process.exit(1)}});"""
                child_input=json.dumps({'config':{'host':'127.0.0.1','port':port,'user':user,'password':password},'receipt':receipt}).encode()
                result=subprocess.run([str(NODE),'-e',recovery_js],cwd=REPO,input=child_input,env={'PATH':'/usr/bin:/bin','NODE_PATH':str(DEPENDENCIES)},stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,timeout=120)
                self.assertEqual(result.returncode,0,'sandbox recovery verification refused synthetic fixture')
            if os.environ.get('GETPRIO_TEST_SANDBOX_RECOVERY_CHILD') == '1':
                (scripts/'getprio-sandbox-recovery.cjs').symlink_to(REPO/'scripts/getprio-sandbox-recovery.cjs')
                (scripts/'db-verify-schema.sh').symlink_to(REPO/'scripts/db-verify-schema.sh')
                shutil.copyfile(REPO/'scripts/getprio-sandbox-recovery-child.cjs',scripts/'getprio-sandbox-recovery-child.cjs')
                child_input = json.dumps({'adminUrl':f'postgres://{authority}/postgres','productionUrl':f'postgres://{authority}/fixture_production','receipt':receipt}).encode()
                result=subprocess.run([str(NODE),'--preserve-symlinks',str(scripts/'getprio-sandbox-recovery-child.cjs')],cwd=checkout,input=child_input,
                                      env={'PATH':'/usr/bin:/bin','HOME':str(fixture)},stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,timeout=100)
                self.assertEqual((result.returncode,result.stdout),(0,b'verified-hold'))
            self.assertTrue(pending.exists()); self.assertEqual(query('fixture_production','SELECT value FROM synthetic_sentinel'),'preserved')
            self.assertEqual(query('postgres',"SELECT count(*) FROM pg_database WHERE datname='getprio_sandbox'"),'1')
            self.assertEqual(query('postgres',"SELECT count(*) FROM pg_roles WHERE rolname IN ('getprio_sandbox_owner','getprio_sandbox_runtime') AND NOT rolcanlogin"),'2')
        finally:
            status=run('pg_ctl',['-D',data,'status'],check=False)
            if status.returncode != 3:
                self.assertEqual(status.returncode,0,'uncertain cluster status; retained')
                self.assertIsNotNone(cluster,'unverified cluster retained')
                self.assertEqual(identify(),cluster,'cluster identity uncertain; retained')
                run('pg_ctl',['-D',data,'-m','fast','-w','stop'])

if __name__ == '__main__': unittest.main()
