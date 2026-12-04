'use strict';
// Isolated PM2 process-group test; all paths and credentials are synthetic.
const fs=require('node:fs'),path=require('node:path'),{spawn,spawnSync}=require('node:child_process');
const root=process.argv[2],bin=process.argv[3],helper=process.argv[4];
if(!root||!path.isAbsolute(root)||!path.isAbsolute(bin)||!path.isAbsolute(helper))throw Error('absolute isolated paths required');
const parent=path.dirname(root),info=fs.lstatSync(parent);
if(!path.basename(parent).startsWith('getprio-oauth-proof-')||!info.isDirectory()||info.isSymbolicLink()||info.uid!==process.getuid()||(info.mode&0o077)!==0)throw Error('unsafe test root');
fs.mkdirSync(root,{mode:0o700});const home=path.join(root,'home'),pmhome=path.join(root,'pm2'),lock=path.join(root,'lock','writer.lock');fs.mkdirSync(home,{mode:0o700});
const env={HOME:home,PM2_HOME:pmhome,PATH:'/usr/bin:/bin',SIGNAL_MARKER:path.join(root,'signal')}, app=path.join(root,'app.cjs'),worker=path.join(root,'worker.cjs');
fs.writeFileSync(app,'const fs=require("fs");process.on("SIGINT",()=>{fs.writeFileSync(process.env.SIGNAL_MARKER,"signal");setTimeout(()=>process.exit(0),4000)});setInterval(()=>{},1000)');
fs.writeFileSync(worker,'const fs=require("fs"),{execFile}=require("child_process");const p=execFile(process.execPath,[process.argv[2],"restart","getprio-api"],{env:process.env},()=>{});fs.writeFileSync(process.argv[3],JSON.stringify({worker:process.pid,cli:p.pid}));setInterval(()=>{},1000)');
function pm(args){const r=spawnSync(process.execPath,[bin,...args],{env,encoding:'utf8',timeout:20000});if(r.status!==0)throw Error('synthetic PM2 command failed')}
async function until(test){for(let i=0;i<160;i++){if(test())return;await new Promise(r=>setTimeout(r,50))}throw Error('synthetic PM2 marker timeout')}
function contender(){return spawnSync('python3',[helper,'--lock-file',lock,'--timeout','1','--','true'],{env,encoding:'utf8',timeout:5000})}
let holder,workerPid,cliPid;
(async()=>{try{
 pm(['start',app,'--name','getprio-api','--kill-timeout','6000']);
 const pidFile=path.join(root,'pids');holder=spawn('python3',[helper,'--lock-file',lock,'--timeout','10','--',process.execPath,worker,bin,pidFile],{env,stdio:'ignore'});
 await until(()=>fs.existsSync(pidFile));({worker:workerPid,cli:cliPid}=JSON.parse(fs.readFileSync(pidFile)));
 await until(()=>fs.existsSync(env.SIGNAL_MARKER));process.kill(workerPid,'SIGKILL');
 try{process.kill(cliPid,0)}catch(_){throw Error('PM2 CLI did not remain in flight')}
 if(contender().status===0)throw Error('lock released while PM2 CLI remained in flight');
 const exit=await new Promise((resolve,reject)=>{holder.on('error',reject);holder.on('exit',(code,signal)=>resolve({code,signal}));setTimeout(()=>reject(Error('holder did not finish')),15000).unref()});
 if(exit.code===0||contender().status!==0)throw Error('lock did not release after PM2 CLI finished');
 console.log('real PM2 in-flight worker SIGKILL lock PASS');
 }finally{if(workerPid)try{process.kill(workerPid,'SIGKILL')}catch(_){}if(cliPid)try{process.kill(cliPid,'SIGKILL')}catch(_){}if(holder&&holder.exitCode===null)holder.kill('SIGKILL');try{pm(['kill'])}catch(_){}}
})().catch(e=>{console.error('isolated in-flight PM2 test failed:',e.message);process.exitCode=1});
