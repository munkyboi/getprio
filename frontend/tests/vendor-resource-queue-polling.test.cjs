require('tsx/cjs');
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),ts=require('typescript'),vm=require('node:vm');
function catalogEffect(healthy){
 const source=fs.readFileSync('src/vendor/NamedQueuePanel.tsx','utf8');
 const ast=ts.createSourceFile('panel.tsx',source,ts.ScriptTarget.Latest,true,ts.ScriptKind.TSX);let effect;
 function visit(node){if(ts.isCallExpression(node)&&node.expression.getText(ast)==='useEffect'&&node.arguments[0]?.getText(ast).includes('const refreshCatalog='))effect=node.arguments[0];ts.forEachChild(node,visit)}visit(ast);assert.ok(effect);
 const events=new Map(),intervals=new Map(),reads=[];let next=0,cooling=false;
 const window={setInterval(fn,ms){intervals.set(++next,{fn,ms});return next},clearInterval(id){intervals.delete(id)},addEventListener(type,fn){events.set(type,fn)},removeEventListener(type){events.delete(type)}};
 const document={visibilityState:'visible',addEventListener(type,fn){events.set(type,fn)},removeEventListener(type){events.delete(type)}};
 const context={exports:{},client:{invalidateQueries:({queryKey})=>reads.push(queryKey)},token:'session',tenant:'tenant',location:'main',staffMode:false,streamHealthy:healthy,queueReadCoolingDown:()=>cooling,window,document};vm.createContext(context);
 vm.runInContext(ts.transpileModule(`exports.effect=${effect.getText(ast)}`,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS}}).outputText,context);
 const dispose=context.exports.effect();return {events,intervals,reads,dispose,cool:()=>cooling=true,document};
}
test('catalog avoids duplicate mount and snapshot reads; live hints refresh and fallback is bounded',()=>{
 for(const [healthy,period] of [[true,60000],[false,30000]]){
  const view=catalogEffect(healthy);assert.equal(view.reads.length,0);assert.equal([...view.intervals.values()][0].ms,period);assert.equal(view.events.has('vendor-queue-snapshot-updated'),false);
  const timer=[...view.intervals.values()][0];for(let i=0;i<300000/period;i++)timer.fn();assert.equal(view.reads.length,300000/period*4);
  view.events.get('queue-plans-updated')();assert.equal(view.reads.length,300000/period*4+4);
  view.document.visibilityState='hidden';timer.fn();assert.equal(view.reads.length,300000/period*4+4);
  view.cool();view.events.get('queue-plans-updated')();assert.equal(view.reads.length,300000/period*4+4);
  view.dispose();assert.equal(view.intervals.size,0);assert.equal(view.events.size,0);
 }
});
test('preview shares the existing v4 query and does not start a second poll',()=>{
 const source=fs.readFileSync('src/vendor/RequestPreviewResources.tsx','utf8');assert.match(source,/queryKey:\['queue-options-v4',scope\.token,scope\.tenant,scope\.location\]/);assert.doesNotMatch(source,/refetchInterval/);
});
