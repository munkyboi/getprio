require('tsx/cjs');
const test=require('node:test'),assert=require('node:assert/strict');
const {sequentialRequestProgress}=require('../src/vendor/requestDuration.ts');
const start=Date.parse('2026-12-04T08:00:00Z'),iso=n=>new Date(n).toISOString();
function fixture(){
 const child=(id,state)=>({childAttemptId:id,isCurrent:true,state,allocationGroupId:'group',allocationMemberIds:[id]});
 return {contractVersion:4,executionMode:'sequential',sequentialGrouping:'service',state:'in_service',serviceSelections:[
  {resources:[{durationMinutes:30,execution:child('fade','in_service'),extras:[]}]},
  {resources:[{durationMinutes:120,execution:child('remy','waiting'),extras:[]},{durationMinutes:120,execution:child('xavier','waiting'),extras:[]}]}
 ],allocationGroups:[{id:'group',members:[{id:'fade',childAttemptId:'fade',startedAt:iso(start),expectedEndAt:iso(start+30*60000),releasedAt:null}]}]};
}
test('sequential overall progress includes all stages without double-counting concurrent resources',()=>{
 const p=fixture();assert.equal(sequentialRequestProgress(p,start+15*60000),10);
 p.serviceSelections[0].resources[0].execution.state='completed';assert.equal(sequentialRequestProgress(p,start+30*60000),20);
 const second=p.serviceSelections[1].resources;for(const r of second)r.execution.state='in_service';
 p.allocationGroups[0].members.push(...second.map(r=>({id:r.execution.childAttemptId,childAttemptId:r.execution.childAttemptId,startedAt:iso(start+30*60000),expectedEndAt:iso(start+150*60000),releasedAt:null})));
 assert.equal(sequentialRequestProgress(p,start+90*60000),60);
 assert.equal(sequentialRequestProgress(p,start+150*60000),99,'elapsed time alone cannot mark the request complete');
 for(const r of second)r.execution.state='completed';p.state='served';assert.equal(sequentialRequestProgress(p,start+150*60000),100);
});
test('legacy and walk-in plans advance individual resources; grouping must be supplied by the server',()=>{
 const p=fixture();p.sequentialGrouping='resource';p.serviceSelections[0].resources.push({durationMinutes:30,execution:{childAttemptId:'other',isCurrent:true,state:'waiting',allocationGroupId:'group',allocationMemberIds:['other']},extras:[]});
 assert.equal(sequentialRequestProgress(p,start+15*60000),5);p.serviceSelections[0].resources[0].execution.state='completed';assert.equal(sequentialRequestProgress(p,start+30*60000),10);
 delete p.sequentialGrouping;assert.equal(sequentialRequestProgress(p,start+30*60000),null);
});
test('restarted concurrent children or interrupted required extras make the estimate unavailable',()=>{
 const p=fixture();p.serviceSelections[0].resources[0].execution.state='completed';
 const resources=p.serviceSelections[1].resources;for(const r of resources)r.execution.state='in_service';
 p.allocationGroups[0].members.push({id:'remy',childAttemptId:'remy',startedAt:iso(start+30*60000)},{id:'xavier',childAttemptId:'xavier',startedAt:iso(start+90*60000)});
 assert.equal(sequentialRequestProgress(p,start+91*60000),null);
 const q=fixture();q.serviceSelections[0].resources[0].extras.push({extraSelectionId:'x',serviceName:'Extra',execution:{isCurrent:true,state:'interrupted'}});
 assert.equal(sequentialRequestProgress(q,start+60000),null);
 const named=fixture();named.serviceSelections[0].resources[0].extras.push({namedExtraVersion:1,resourceMembers:[{id:'r',name:'R'}],memberExecutions:[{resourceMemberId:'r',execution:{isCurrent:true,state:'interrupted'}}]});
 assert.equal(sequentialRequestProgress(named,start+60000),null);
});
test('unknown or interrupted work never receives a fabricated duration estimate',()=>{
 for(const mutate of [p=>p.serviceSelections[1].resources[0].durationMinutes=0,p=>p.serviceSelections[0].resources[0].execution.state='interrupted',p=>p.allocationGroups[0].members=[],p=>p.serviceSelections[0].resources[0].execution.allocationMemberIds=[],p=>p.executionMode='parallel',p=>p.contractVersion=3]){
  const p=fixture();mutate(p);assert.equal(sequentialRequestProgress(p,start+60000),null);
 }
});
test('actual progress cell shows overall estimate and announces unknown values',()=>{
 const fs=require('node:fs'),ts=require('typescript'),vm=require('node:vm'),React=require('react'),{renderToStaticMarkup}=require('react-dom/server');
 const source=fs.readFileSync('src/vendor/NamedQueueOperations.tsx','utf8'),ast=ts.createSourceFile('ops.tsx',source,ts.ScriptTarget.Latest,true,ts.ScriptKind.TSX);let fn;
 function visit(n){if(ts.isFunctionDeclaration(n)&&n.name?.text==='OverallRequestProgress')fn=n;ts.forEachChild(n,visit)}visit(ast);assert.ok(fn);
 const context={require,exports:{},requestExpectedEnd:()=>null,sequentialRequestProgress};vm.createContext(context);vm.runInContext(ts.transpileModule('exports.render='+fn.getText(ast),{compilerOptions:{module:ts.ModuleKind.CommonJS,jsx:ts.JsxEmit.ReactJSX}}).outputText,context);
 const render=p=>renderToStaticMarkup(React.createElement(context.exports.render,{plan:p,now:start+15*60000,counts:{completed:0,total:3}}));
 const p=fixture();assert.match(render(p),/aria-valuenow="10"/);p.serviceSelections[1].resources[0].durationMinutes=0;const unknown=render(p);assert.match(unknown,/Request completion progress unavailable/);assert.doesNotMatch(unknown,/aria-valuenow=/);
});
