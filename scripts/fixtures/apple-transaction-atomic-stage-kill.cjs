'use strict';
const fs=require('node:fs'),path=require('node:path');
const {runtime,transaction}=require('../apple-oauth-runtime-transaction.cjs');
const root=process.argv[2],mode=process.argv[3],target=process.argv[4];
const envFile=path.join(root,'.env'),dumpFile=path.join(root,'dump'),procRoot=path.join(root,'proc'),journal=path.join(root,'journal');
const source='APPLE_CLIENT_ID=old\nSECRET=synthetic\n',dump=JSON.stringify([{name:'getprio-api',APPLE_CLIENT_ID:'old',env:{APPLE_CLIENT_ID:'old',SECRET:'synthetic'}}]);
const env={APPLE_CLIENT_ID:'old',SECRET:'synthetic',HOME:'/root',PATH:'/usr/bin:/bin',PM2_HOME:'/root/.pm2',status:'online'};
const parse=s=>Object.fromEntries(s.split('\n').filter(Boolean).map(line=>{const i=line.indexOf('=');let v=line.slice(i+1);if(v.startsWith('"'))v=JSON.parse(v);return[line.slice(0,i),v]}));
const sha='a'.repeat(40),command=async(file,args)=>file==='/usr/bin/curl'?JSON.stringify({status:'ok',deploymentSha:sha}):args[0]==='jlist'?JSON.stringify([{name:'getprio-api',pid:100,pm2_env:env}]):Promise.reject(Error('unexpected restart'));
if(mode==='crash'){fs.mkdirSync(procRoot);fs.mkdirSync(path.join(procRoot,'100'));fs.writeFileSync(envFile,source,{mode:0o600});fs.writeFileSync(dumpFile,dump,{mode:0o600});fs.writeFileSync(path.join(procRoot,'100/environ'),Object.entries(env).map(([k,v])=>`${k}=${v}`).join('\0'));const rename=fs.renameSync;fs.renameSync=(from,to)=>{if(to===({env:envFile,dump:dumpFile,journal:path.join(journal,'pending.json')})[target] && String(from).includes('.getprio-apple-oauth-tmp'))process.kill(process.pid,'SIGKILL');return rename(from,to)}}
const io=runtime({root:journal,envFile,dumpFile,procRoot,owner:process.getuid(),group:process.getgid(),dotenv:{parse},expectedSha:sha,command,noSignals:true});
(async()=>{if(mode==='crash')await transaction(io);else if(target==='journal'){if(await io.readJournal())process.exitCode=2}else{try{await transaction(io);process.exitCode=3}catch(error){if(!/previous interrupted transaction recovered/.test(error.message))process.exitCode=4}}if(mode!=='crash'&&(fs.readFileSync(envFile,'utf8')!==source||fs.readFileSync(dumpFile,'utf8')!==dump))process.exitCode=5})().catch(()=>{process.exitCode=6});
