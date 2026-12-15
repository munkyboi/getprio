"""Disposable VM: build independently on a third isolated synthetic PG."""
import fcntl
import hashlib
import json
import os
import pathlib
import runpy
import subprocess

fixture=runpy.run_path(str(pathlib.Path(__file__).with_name('sandbox-schema-evidence-vm.py')))
base=fixture['base']; checkout=fixture['checkout']; expected=fixture['evidence']
cluster=base['base']['base']['sandbox_cluster']; production=base['base']['base']['prod_cluster']
lock=base['lock']; fd=os.open(lock,os.O_RDWR);fcntl.flock(fd,fcntl.LOCK_EX|fcntl.LOCK_NB)
marker=fixture['control']/'synthetic-reference.pending'
runner=r'''const M=require('node:module'),p=require('node:path'),fs=require('node:fs'),crypto=require('node:crypto');
const {Client}=M.createRequire(p.resolve('backend/package.json'))('pg');const {buildSandboxReference}=require('./scripts/getprio-sandbox-reference.cjs');let raw='';
process.stdin.on('data',x=>raw+=x);process.stdin.on('end',async()=>{let admin;try{const v=JSON.parse(raw);
const open=async database=>{const c=new Client({host:'127.0.0.1',port:55433,user:'postgres',database,connectionTimeoutMillis:3000,statement_timeout:30000,query_timeout:31000});await c.connect();return c};
admin=await open('postgres');const cluster=(await admin.query('SELECT (pg_catalog.pg_control_system()).system_identifier::text AS id')).rows[0].id;
const digest=value=>crypto.createHash('sha256').update(value).digest('hex');const reference=digest(cluster);let marked=false;
const boundary=async()=>{const a=fs.fstatSync(v.fd),b=fs.statSync(v.lock);const info=fs.readFileSync('/proc/self/fdinfo/'+v.fd,'utf8');return a.dev===b.dev&&a.ino===b.ino&&/FLOCK\s+ADVISORY\s+WRITE/.test(info)&&(!marked||fs.existsSync(v.marker))};
const mark=async()=>{const f=fs.openSync(v.marker,'wx',0o600);try{fs.writeFileSync(f,'synthetic reference pending');fs.fsyncSync(f)}finally{fs.closeSync(f)}marked=true;return true};
const options={admin,connectTarget:open,persistMarker:mark,verifyBoundary:boundary,release:v.release,sourceDigest:v.sourceDigest,
 referenceClusterFingerprint:reference,sandboxClusterFingerprint:v.sandbox,productionClusterFingerprint:v.production,
 libraryHashes:{btree_gist:'a'.repeat(64),plpgsql:'b'.repeat(64)}};
let refused=false;try{await buildSandboxReference({...options,referenceClusterFingerprint:v.sandbox})}catch{refused=true}
if(!refused||fs.existsSync(v.marker))throw Error();
const result=await buildSandboxReference(options);
if(result.schemaHash!==v.expected||result.safeToClear!==false||result.pendingReview!==true||!fs.existsSync(v.marker))throw Error();
await admin.end();process.stdout.write(result.schemaHash);
}catch{if(admin)try{await admin.end()}catch{}process.exit(1)}});'''
try:
    result=subprocess.run(['/usr/bin/nsenter','-t',os.environ['SYNTHETIC_REFERENCE_PID'],'-n','/usr/bin/node','-e',runner],cwd=checkout,
        env={'PATH':'/usr/bin:/bin','HOME':'/nonexistent'},input=json.dumps({'fd':fd,'lock':str(lock),'marker':str(marker),
        'release':base['config']['release'],'sourceDigest':base['config']['sourceDigest'],
        'sandbox':hashlib.sha256(cluster.encode()).hexdigest(),'production':hashlib.sha256(production.encode()).hexdigest(),
        'expected':expected}).encode(),stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,timeout=180,check=True,pass_fds=(fd,))
    if result.stdout.decode()!=expected or not marker.exists(): raise AssertionError('reference mismatch')
finally: os.close(fd)
print('PASS: third synthetic reference cluster reproduces pinned schema, rejects target collision, retains marker.')
