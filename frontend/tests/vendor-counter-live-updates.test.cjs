require('tsx/cjs');
const test=require('node:test'),assert=require('node:assert/strict');
const {QueryClient,QueryObserver}=require('@tanstack/react-query');
const {refreshCounterRequests,subscribeCounterUpdates}=require('../src/vendor/queueCounterLiveUpdates.ts');
test('counter active plans share the 429 pause and recover one page after the deadline',async()=>{
 const fs=require('node:fs'),path=require('node:path'),ts=require('typescript'),vm=require('node:vm');
 const {ApiError}=require('../src/api/client.ts');
 const {withQueueReadCooldown,queueReadCoolingDown,scheduleQueueAutoPage,queueAutoPageDelay}=require('../src/vendor/queueReadRequest.ts');
 const source=fs.readFileSync(path.resolve(__dirname,'../src/vendor/CounterQueueControls.tsx'),'utf8');
 const ast=ts.createSourceFile('CounterQueueControls.tsx',source,ts.ScriptTarget.Latest,true,ts.ScriptKind.TSX);
 let queryFn;
 function visit(node){if(ts.isVariableDeclaration(node)&&node.name.getText(ast)==='activePlans'){
  const options=node.initializer.arguments[0];queryFn=options.properties.find(property=>property.name?.getText(ast)==='queryFn').initializer;
 }ts.forEachChild(node,visit);}visit(ast);assert.ok(queryFn);
 assert.match(source,/useEffect\(\(\)=>scheduleQueueAutoPage\(\{hasNextPage:activePlans\.hasNextPage/);
 const originalNow=Date.now,originalSchedule=global.setTimeout,originalCancel=global.clearTimeout;
 let now=100_000,timerId=0,calls=0,recovery;const timers=new Map();
 Date.now=()=>now;
 global.setTimeout=(fn,delay)=>{const id=++timerId;timers.set(id,{fn,delay});return id;};
 global.clearTimeout=id=>timers.delete(id);
 const limited=new ApiError('limited',429,{retryAt:105_000});
 const context={exports:{},withQueueReadCooldown,token:'session',tenant:'tenant',location:'main',listQueueSelections:async()=>{calls++;if(calls===1)throw limited;return {plans:[],nextCursor:null};}};
 vm.createContext(context);
 vm.runInContext(ts.transpileModule(`exports.read=${queryFn.getText(ast)}`,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS}}).outputText,context);
 try{
  await assert.rejects(context.exports.read({signal:undefined,pageParam:undefined}),limited);
  assert.equal(queueReadCoolingDown(),true);
  await assert.rejects(context.exports.read({signal:undefined,pageParam:undefined}),limited);
  assert.equal(calls,1,'dependent invalidation must not bypass the pause');
  const page={hasNextPage:true,isPending:false,isFetchingNextPage:false,isFetchNextPageError:true,error:limited};
  const cancel=scheduleQueueAutoPage(page,()=>{recovery=context.exports.read({signal:undefined,pageParam:'second-page'});});
  assert.equal(calls,1);assert.deepEqual([...timers.values()].map(timer=>timer.delay),[5_025]);
  now=105_000;for(const [id,timer] of [...timers]){timers.delete(id);timer.fn();}
  await recovery;assert.equal(calls,2);assert.equal(timers.size,0);cancel();
  assert.equal(queueAutoPageDelay({...page,error:new ApiError('failed',500)}),null);
 }finally{Date.now=originalNow;global.setTimeout=originalSchedule;global.clearTimeout=originalCancel;}
});
test('bounded dependent reconciliation refreshes plan details and conflicts without duplicating counter controls',async()=>{
 const {refreshCounterDependents}=require('../src/vendor/queueCounterLiveUpdates.ts');
 const client=new QueryClient({defaultOptions:{queries:{retry:false,staleTime:Infinity}}});
 const keys=['queue-counter-controls','queue-counter-resource-conflicts','queue-counter-next-plan','queue-counter-next-eligible-plan','queue-counter-request-details'];
 const reads=new Map(keys.map(key=>[key,0]));
 const observers=keys.map(key=>new QueryObserver(client,{queryKey:[key,'session','tenant','location','same-plan'],queryFn:async()=>{const next=reads.get(key)+1;reads.set(key,next);return next;}}));
 const stop=observers.map(observer=>observer.subscribe(()=>{}));
 try{
  await Promise.all(observers.map(observer=>observer.refetch()));
  await refreshCounterDependents(client,'session','tenant','location');
  assert.equal(reads.get('queue-counter-controls'),1);
  for(const key of keys.slice(1))assert.equal(reads.get(key),2,key);
  const source=require('node:fs').readFileSync(require('node:path').resolve(__dirname,'../src/vendor/CounterQueueControls.tsx'),'utf8');
  assert.match(source,/refetchInterval:streamHealthy\?60000:15000/);
  assert.match(source,/setInterval\(reconcile,60000\)/);
 }finally{stop.forEach(fn=>fn());client.clear();}
});
test('authenticated SSE refreshes counter, conflicts and same-ID details on hints; open does not duplicate the initial read',async()=>{
 const original=global.EventSource;let source;
 class Source extends EventTarget {constructor(url,options){super();this.url=url;this.options=options;source=this;}close(){this.closed=true;}}
 global.EventSource=Source;const client=new QueryClient({defaultOptions:{queries:{retry:false,staleTime:Infinity}}});
 const keys=['queue-counter-controls','queue-counter-resource-conflicts','queue-counter-next-plan','queue-counter-next-eligible-plan','queue-counter-request-details'];
 let revision=1;const observers=keys.map(key=>new QueryObserver(client,{queryKey:[key,'session','tenant','location','same-plan'],queryFn:async()=>revision}));
 const stop=observers.map(o=>o.subscribe(()=>{}));await Promise.all(observers.map(o=>o.refetch()));
 let refreshed;const cleanup=subscribeCounterUpdates('/stream',()=>{refreshed=refreshCounterRequests(client,'session','tenant','location');});
 try{assert.equal(source.options.withCredentials,true);revision=2;source.dispatchEvent(new Event('queue-plans-updated'));await refreshed;assert.ok(observers.every(o=>o.getCurrentResult().data===2));revision=3;source.dispatchEvent(new Event('open'));assert.ok(observers.every(o=>o.getCurrentResult().data===2));cleanup();assert.equal(source.closed,true);revision=4;source.dispatchEvent(new Event('queue-plans-updated'));assert.ok(observers.every(o=>o.getCurrentResult().data===2));}finally{cleanup();stop.forEach(fn=>fn());client.clear();global.EventSource=original;}
});
test('a broken stream switches to fallback without an immediate refresh burst',()=>{
 const original=global.EventSource;let source,reads=0;
 class Source extends EventTarget {constructor(){super();source=this;}close(){this.closed=true;}}
 global.EventSource=Source;
 const timers=new Map();let next=0;
 const cleanup=subscribeCounterUpdates('/stream',()=>reads++,{scope:'error-scope',locationId:'location-id',schedule:(fn,delay)=>{const id=++next;timers.set(id,{fn,delay});return id;},cancel:id=>timers.delete(id)});
 try{
  source.dispatchEvent(new MessageEvent('ready',{data:JSON.stringify({locationId:'location-id'})}));
  assert.equal(reads,1);
  source.dispatchEvent(new Event('error'));
  assert.equal(reads,1);
  assert.equal(source.closed,true);
 }finally{cleanup();global.EventSource=original;}
});
test('stream health requires exact authorized ready and is isolated by token/location with gap recovery',()=>{
 const {queueStreamScope,queueStreamHealthy}=require('../src/vendor/queueCounterLiveUpdates.ts');
 const original=global.EventSource;const sources=[];const timers=new Map();let timerId=0,now=0,reads=0;
 class Source extends EventTarget {constructor(){super();this.handlers=new Map();sources.push(this);}addEventListener(n,fn){super.addEventListener(n,fn);this.handlers.set(n,fn);}removeEventListener(n,fn){super.removeEventListener(n,fn);this.handlers.delete(n);}close(){this.closed=true;}}
 global.EventSource=Source;
 const scope=queueStreamScope('session','tenant','location'),other=queueStreamScope('other-session','tenant','location');
 const cleanup=subscribeCounterUpdates('/stream',()=>reads++,{scope,locationId:'location-id',clock:()=>now,schedule:(fn,delay)=>{const id=++timerId;timers.set(id,{fn,delay});return id;},cancel:id=>timers.delete(id)});
 try{
  const first=sources[0];assert.equal(queueStreamHealthy(scope),false);
  first.dispatchEvent(new Event('open'));assert.equal(reads,0);assert.equal(queueStreamHealthy(scope),false);
  first.dispatchEvent(new Event('heartbeat'));assert.equal(queueStreamHealthy(scope),false);
  first.dispatchEvent(new MessageEvent('ready',{data:JSON.stringify({locationId:'other'})}));assert.equal(queueStreamHealthy(scope),false);
  first.dispatchEvent(new MessageEvent('ready',{data:JSON.stringify({locationId:'location-id'})}));assert.equal(queueStreamHealthy(scope),true);assert.equal(queueStreamHealthy(other),false);
  const oldReady=first.handlers.get('ready');const before=reads;
  first.dispatchEvent(new MessageEvent('queue-plans-updated',{data:JSON.stringify({locationId:'other'})}));assert.equal(reads,before);
  first.dispatchEvent(new MessageEvent('queue-plans-updated',{data:JSON.stringify({locationId:'location-id'})}));assert.equal(reads,before+1);
  now=61000;const [id,timer]=[...timers.entries()][0];timers.delete(id);timer.fn();assert.equal(queueStreamHealthy(scope),false);assert.equal(first.closed,true);
  const [retryId,retry]=[...timers.entries()][0];timers.delete(retryId);retry.fn();assert.equal(sources.length,2);
  oldReady(new MessageEvent('ready',{data:JSON.stringify({locationId:'location-id'})}));assert.equal(queueStreamHealthy(scope),false);
  sources[1].dispatchEvent(new MessageEvent('ready',{data:JSON.stringify({locationId:'location-id'})}));assert.equal(queueStreamHealthy(scope),true);
  cleanup();assert.equal(queueStreamHealthy(scope),false);assert.equal(sources[1].closed,true);assert.equal(timers.size,0);
 }finally{cleanup();global.EventSource=original;}
});
test('an hours invalidation during an active read queues one fresh read instead of being lost while polling is suppressed',async()=>{
 const {createCounterReadQueue}=require('../src/vendor/queueCounterLiveUpdates.ts');let reads=0,finish;
 const queue=createCounterReadQueue(()=>{reads++;return new Promise(resolve=>{finish=resolve;});});
 const turn=()=>new Promise(resolve=>setImmediate(resolve));
 queue.update();await turn();assert.equal(reads,1);
 queue.update();queue.update();finish();await turn();assert.equal(reads,2);
 queue.update();queue.dispose();finish();await turn();assert.equal(reads,2);
});

test('authorized heartbeat only tracks liveness; the counter interval owns time-driven freshness',async()=>{
 const original=global.EventSource;let source,reads=0,failed=false,nextReceipt=100,refreshed;
 class Source extends EventTarget {constructor(){super();source=this;this.handlers=new Map();}addEventListener(name,handler){super.addEventListener(name,handler);this.handlers.set(name,handler);}removeEventListener(name,handler){super.removeEventListener(name,handler);}close(){this.closed=true;}}
 global.EventSource=Source;
 const client=new QueryClient({defaultOptions:{queries:{retry:false,staleTime:Infinity}}});
 const observer=new QueryObserver(client,{queryKey:['queue-counter-controls','session','tenant','location'],queryFn:async()=>{reads++;if(failed)throw new Error('read unavailable');return {observedAt:`server-${nextReceipt}`,clientReceivedAt:nextReceipt};}});
 const unsubscribe=observer.subscribe(()=>{});await observer.refetch();
 const cleanup=subscribeCounterUpdates('/stream',()=>{refreshed=refreshCounterRequests(client,'session','tenant','location');},{scope:'heartbeat-test',locationId:'location-id'});
 try{
  source.dispatchEvent(new Event('heartbeat'));assert.equal(reads,1);
  source.dispatchEvent(new MessageEvent('ready',{data:JSON.stringify({locationId:'other'})}));
  source.dispatchEvent(new Event('heartbeat'));assert.equal(reads,1);
  source.dispatchEvent(new MessageEvent('ready',{data:JSON.stringify({locationId:'location-id'})}));await refreshed;assert.equal(reads,2);
  nextReceipt=200;source.dispatchEvent(new Event('heartbeat'));await Promise.resolve();
  assert.equal(reads,2);assert.deepEqual(observer.getCurrentResult().data,{observedAt:'server-100',clientReceivedAt:100});
  failed=true;nextReceipt=300;source.dispatchEvent(new Event('heartbeat'));await Promise.resolve();
  assert.equal(reads,2);assert.equal(observer.getCurrentResult().isError,false);
  const staleHeartbeat=source.handlers.get('heartbeat');cleanup();staleHeartbeat(new Event('heartbeat'));await Promise.resolve();assert.equal(reads,2);
 }finally{cleanup();unsubscribe();client.clear();global.EventSource=original;}
});
