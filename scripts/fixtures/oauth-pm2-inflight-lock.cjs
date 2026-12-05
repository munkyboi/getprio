'use strict';
// Isolated PM2 process-group test; all paths and credentials are synthetic.
const fs=require('node:fs'),path=require('node:path'),{spawn,spawnSync}=require('node:child_process');
const root=process.argv[2],bin=process.argv[3],helper=process.argv[4],mode=process.argv[5]||'fd';
if(!root||!path.isAbsolute(root)||!path.isAbsolute(bin)||!path.isAbsolute(helper))throw Error('absolute isolated paths required');
const parent=path.dirname(root),info=fs.lstatSync(parent);
if(!path.basename(parent).startsWith('getprio-oauth-proof-')||!info.isDirectory()||info.isSymbolicLink()||info.uid!==process.getuid()||(info.mode&0o077)!==0)throw Error('unsafe test root');
fs.mkdirSync(root,{mode:0o700});const home=path.join(root,'home'),pmhome=path.join(root,'pm2'),lock=path.join(root,'lock','writer.lock');fs.mkdirSync(home,{mode:0o700});
const env={HOME:home,PM2_HOME:pmhome,PATH:'/usr/bin:/bin',SIGNAL_MARKER:path.join(root,'signal')}, app=path.join(root,'app.cjs'),worker=path.join(root,'worker.cjs');
fs.writeFileSync(app,'const fs=require("fs");process.on("SIGINT",()=>{fs.writeFileSync(process.env.SIGNAL_MARKER,"signal");setTimeout(()=>process.exit(0),4000)});setInterval(()=>{},1000)');
fs.writeFileSync(worker,'const fs=require("fs"),{lockedCommand}=require(process.argv[4]);lockedCommand(process.execPath,[process.argv[2],"restart","getprio-api",...(process.argv[5]==="nonleak"?["--update-env"]:[])],{env:{HOME:process.env.HOME,PM2_HOME:process.env.PM2_HOME,PATH:process.env.PATH,SIGNAL_MARKER:process.env.SIGNAL_MARKER}},Number(process.env.GETPRIO_RUNTIME_LOCK_FD),pid=>fs.writeFileSync(process.argv[3],JSON.stringify({worker:process.pid,cli:pid}))).then(()=>process.exit(0)).catch(()=>process.exit(2))');
function pm(args){const r=spawnSync(process.execPath,[bin,...args],{env,encoding:'utf8',timeout:20000});if(r.status!==0)throw Error('synthetic PM2 command failed');return r.stdout}
async function until(test){for(let i=0;i<160;i++){if(test())return;await new Promise(r=>setTimeout(r,50))}throw Error('synthetic PM2 marker timeout')}
function contender(){return spawnSync('/usr/bin/python3',[helper,'--lock-file',lock,'--timeout','1','--','true'],{env,encoding:'utf8',timeout:5000})}
let holder,workerPid,cliPid;
(async()=>{try{
 pm(['start',app,'--name','getprio-api','--kill-timeout','6000']);
 const pidFile=path.join(root,'pids');holder=spawn('/usr/bin/python3',[helper,'--lock-file',lock,'--timeout','10','--',process.execPath,worker,bin,pidFile,path.join(__dirname,'../apple-oauth-runtime-transaction.cjs'),mode],{env,stdio:'ignore'});
 await until(()=>fs.existsSync(pidFile));({worker:workerPid,cli:cliPid}=JSON.parse(fs.readFileSync(pidFile)));
 await until(()=>fs.existsSync(env.SIGNAL_MARKER));if(mode==='nonleak'){await new Promise((resolve,reject)=>{holder.on('error',reject);holder.on('exit',code=>code===0?resolve():reject(Error('clean restart failed')))});const apps=JSON.parse(pm(['jlist'])).filter(x=>x.name==='getprio-api');if(apps.length!==1||Object.hasOwn(apps[0].pm2_env,'GETPRIO_RUNTIME_LOCK_FD'))throw Error('lock metadata leaked into PM2');if(process.env.GETPRIO_PROOF_REAL_PROC==='1'&&fs.readFileSync('/proc/'+apps[0].pid+'/environ','utf8').split('\0').some(x=>x.startsWith('GETPRIO_RUNTIME_LOCK_FD=')))throw Error('lock metadata leaked into process');console.log('real PM2 update-env lock metadata nonleak PASS');return}process.kill(workerPid,'SIGKILL');holder.kill('SIGKILL');
 if(mode==='daemon')process.kill(cliPid,'SIGKILL');else fs.unlinkSync(path.join(root,'lock','operation.pending'));
 if(contender().status===0)throw Error('lock or recovery marker did not fence in-flight PM2');
 if(mode==='daemon'){await new Promise(r=>setTimeout(r,5000));if(contender().status===0)throw Error('interrupted operation marker was cleared');const apps=JSON.parse(pm(['jlist'])).filter(x=>x.name==='getprio-api');if(apps.length!==1||apps[0].pm2_env.status!=='online')throw Error('synthetic PM2 not quiescent');fs.unlinkSync(path.join(root,'lock','operation.pending'))}
 await until(()=>contender().status===0);
 console.log('real PM2 in-flight '+mode+' fencing PASS');
 }finally{if(workerPid)try{process.kill(workerPid,'SIGKILL')}catch(_){}if(cliPid)try{process.kill(cliPid,'SIGKILL')}catch(_){}if(holder&&holder.exitCode===null)holder.kill('SIGKILL');try{pm(['kill'])}catch(_){}}
})().catch(e=>{console.error('isolated in-flight PM2 test failed:',e.message);process.exitCode=1});
