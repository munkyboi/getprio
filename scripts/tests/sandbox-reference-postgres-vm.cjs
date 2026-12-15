'use strict';
// Synthetic guest only; the callback and root identity do not authenticate a host.
const fs=require('node:fs');
const path=require('node:path');
const source=process.argv[2];
const base=process.argv[3];
const {startReferencePostgres}=require(path.join(source,'scripts/sandbox-reference-postgres.cjs'));
const {buildSandboxReference}=require(path.join(source,'scripts/getprio-sandbox-reference.cjs'));
process.chdir('/');
const root=fs.statSync('/',{bigint:true});
let attested=false, marked=false;
const boundary=async()=>true;
(async()=>{
  const result=await startReferencePostgres({operationId:'1'.repeat(64),uid:process.getuid(),gid:process.getgid(),
    rootIdentity:{dev:String(root.dev),ino:String(root.ino)},sandboxClusterFingerprint:'2'.repeat(64),productionClusterFingerprint:'3'.repeat(64),
    verifyBoundary:boundary,attest:async evidence=>{attested=evidence.operationId==='1'.repeat(64) && evidence.pid>0 && !!evidence.startTime;return attested;},
    run:async ({admin,connectTarget,referenceClusterFingerprint})=>{
      if (!attested) throw new Error('Missing synthetic attestation');
      return buildSandboxReference({admin,connectTarget,referenceClusterFingerprint,
        sandboxClusterFingerprint:'2'.repeat(64),productionClusterFingerprint:'3'.repeat(64),
        release:'a'.repeat(40),sourceDigest:'b'.repeat(64),libraryHashes:{btree_gist:'c'.repeat(64),plpgsql:'d'.repeat(64)},
        verifyBoundary:boundary,persistMarker:async()=>{fs.writeFileSync(path.join(base,'pending'),'synthetic',{flag:'wx',mode:0o600});marked=true;return true;}});
    }});
  if (!attested || !marked || result.safeToClear!==false || result.pendingReview!==true || !/^[a-f0-9]{64}$/.test(result.schemaHash)) throw new Error('Invalid result');
  fs.writeFileSync(path.join(base,'result'),'PASS\n',{flag:'wx',mode:0o600});
})().catch(()=>{fs.writeFileSync(path.join(base,'result'),'FAIL\n',{flag:'wx',mode:0o600});process.exitCode=1;});
