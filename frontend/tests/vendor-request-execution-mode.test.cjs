require('tsx/cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const {namedQueueForm} = require('../src/vendor/namedQueueForm.ts');
const {requestDurationFit} = require('../src/vendor/requestDurationFit.ts');
const {reorderRequestSelection} = require('../src/vendor/NamedQueuePlanDialog.tsx');
const {selectionInputV4} = require('../src/vendor/QueueSelectionFieldsV4.tsx');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');

const policy = {revision:'hours-1',mode:'adjustable',visible:true,baseMinutes:60,minCount:1,maxCount:8,stepCount:1,defaultCount:1};
const hours = {status:'open',timezone:'Asia/Manila',opensAt:'2026-11-30T00:00:00Z',closesAt:'2026-11-30T04:00:00Z',observedAt:'2026-11-30T00:00:00Z',remainingWholeMinutes:240,provisional:true};
const options = {serviceHoursWindow:hours,workflow:{mode:'linear'},services:[{id:'courts',durationPolicy:policy,extras:[]},{id:'coaches',durationPolicy:policy,extras:[]}]};
const resource = (id,count='2') => ({courtSelectionId:id,resourceMemberId:id,resourceQuantity:'1',durationCount:count,durationPolicyRevision:'hours-1',extras:[]});
const rows = () => [
  {serviceSelectionId:'first',serviceId:'courts',courts:[resource('court-1'),resource('court-2')]},
  {serviceSelectionId:'second',serviceId:'coaches',courts:[resource('coach-1')]},
];

test('new V4 and old V3 requests default to parallel; saved V4 choice reopens intact', () => {
  assert.equal(namedQueueForm().executionMode,'parallel');
  const plan = {state:'draft',customer:{name:'A',email:'',phone:''},notes:'',catalogRevision:'rev',serviceSelections:[]};
  assert.equal(namedQueueForm({...plan,contractVersion:3,executionMode:'sequential'}).executionMode,'parallel');
  assert.equal(namedQueueForm({...plan,contractVersion:4,executionMode:'sequential'}).executionMode,'sequential');
});

test('sequential duration sums selected resources and tightens closing bounds', () => {
  const initial=rows();
  const parallel=requestDurationFit(initial,options,0,0,'parallel');
  const sequential=requestDurationFit(initial,options,0,0,'sequential');
  assert.equal(parallel.state,'open');
  assert.equal(parallel.duration,120);
  assert.equal(parallel.countBounds.max,4);
  assert.equal(sequential.state,'open');
  assert.equal(sequential.duration,360);
  assert.equal(sequential.countBounds,null);
  assert.match(sequential.message,/shorter duration/);
  assert.equal(JSON.stringify(initial),JSON.stringify(rows()));
  assert.equal(requestDurationFit(initial,{...options,workflow:{mode:'multi_station',stages:[]}},0,0,'sequential').state,'unknown');
});

test('back-to-back reorder preserves service groups, resource identity, and serialized order', () => {
  const original=rows();
  const within=reorderRequestSelection(original,'first','court-2',-1);
  assert.deepEqual(within[0].courts.map(item=>item.courtSelectionId),['court-2','court-1']);
  const reordered=reorderRequestSelection(within,'second',null,-1);
  const submitted=selectionInputV4(reordered);
  assert.deepEqual(submitted.map(item=>item.serviceSelectionId),['second','first']);
  assert.deepEqual(submitted[1].resources.map(item=>item.resourceSelectionId),['court-2','court-1']);
  assert.deepEqual(original[0].courts.map(item=>item.courtSelectionId),['court-1','court-2']);
  assert.equal(reorderRequestSelection(original,'first','court-1',-1),original);
  assert.equal(reorderRequestSelection(original,'first',null,-1),original);
});

test('V4 draft save sends selected scheduling mode; legacy save omits it', async () => {
  const source=fs.readFileSync(path.join(__dirname,'../src/vendor/NamedQueuePanel.tsx'),'utf8');
  const ast=ts.createSourceFile('NamedQueuePanel.tsx',source,ts.ScriptTarget.Latest,true,ts.ScriptKind.TSX);
  let save;
  function visit(node){if(ts.isFunctionDeclaration(node)&&node.name?.text==='save')save=node;ts.forEachChild(node,visit);}visit(ast);
  assert.ok(save);
  const sent=[];
  const context={editor:{plan:undefined},managementOnly:false,setError(){},selectionInputV4, namedSelectionInput(){return [];},send(command){sent.push(command);},crypto:{randomUUID(){return 'key';}}};
  context.exports={};vm.createContext(context);
  vm.runInContext(ts.transpileModule('exports.save='+save.getText(ast),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText,context);
  const draft={...namedQueueForm(),customerName:'Customer',executionMode:'sequential',selections:rows()};
  await context.exports.save(draft);
  assert.equal(sent[0].body.executionMode,'sequential');
  assert.deepEqual(sent[0].body.serviceSelections.map(item=>item.serviceSelectionId),['first','second']);
  context.editor={plan:{id:'legacy',contractVersion:3,planRevision:2}};
  await context.exports.save(draft);
  assert.equal('executionMode' in sent[1].body,false);
});


test('back-to-back accepts differing valid policies without a common count intersection', () => {
  const fixed = {...policy, revision:'fixed', mode:'fixed',visible:false,minCount:1,maxCount:1,defaultCount:1};
  const longer = {...policy, revision:'longer', minCount:3,maxCount:6,defaultCount:3};
  const choices = {...options,services:[{id:'courts',durationPolicy:fixed,extras:[]},{id:'coaches',durationPolicy:longer,extras:[]}]};
  const selections = [{serviceSelectionId:'a',serviceId:'courts',courts:[{...resource('a','1'),durationPolicyRevision:'fixed'}]},{serviceSelectionId:'b',serviceId:'coaches',courts:[{...resource('b','3'),durationPolicyRevision:'longer'}]}];
  assert.equal(requestDurationFit(selections,choices,0,0,'sequential').state,'open');
  assert.equal(requestDurationFit(selections,choices,0,0,'sequential').duration,240);
  assert.equal(requestDurationFit(selections,choices,0,0,'parallel').state,'open');
  assert.equal(requestDurationFit(selections,choices,0,0,'parallel').duration,180);
  assert.equal(requestDurationFit(selections,choices,0,0,'parallel').countBounds.max,4);
});


test('parallel visible duration bounds ignore a hidden fixed count but retain its total time', () => {
 const hidden={...policy,revision:'fixed',mode:'fixed',visible:false,baseMinutes:60,minCount:1,maxCount:1,defaultCount:1};
 const visible={...policy,revision:'variable',baseMinutes:30,minCount:1,maxCount:8,defaultCount:2};
 const choices={...options,services:[{id:'courts',durationPolicy:hidden,extras:[]},{id:'coaches',durationPolicy:visible,extras:[]}]};
 const selections=[{serviceSelectionId:'a',serviceId:'courts',courts:[{...resource('a','1'),durationPolicyRevision:'fixed'}]},{serviceSelectionId:'b',serviceId:'coaches',courts:[{...resource('b','2'),durationPolicyRevision:'variable'}]}];
 const fit=requestDurationFit(selections,choices,0,0,'parallel'); assert.equal(fit.state,'open');assert.equal(fit.duration,60);assert.equal(fit.countBounds.max,8);
 assert.equal(selectionInputV4(selections)[0].resources[0].durationCount,1);assert.equal(selectionInputV4(selections)[1].resources[0].durationCount,2);
});

test('parallel staged bounds account for hidden fixed durations independently', () => {
 const fixed={...policy,revision:'fixed',mode:'fixed',visible:false,baseMinutes:60,minCount:1,maxCount:1,defaultCount:1};
 const variable={...policy,revision:'variable',baseMinutes:30,minCount:1,maxCount:8,defaultCount:2};
 const window={...hours,closesAt:'2026-11-30T02:00:00Z',remainingWholeMinutes:120};
 const choices={...options,serviceHoursWindow:window,workflow:{mode:'multi_station',stages:[{stageId:'one',serviceIds:['courts']},{stageId:'two',serviceIds:['coaches']}]},services:[{id:'courts',durationPolicy:variable,extras:[]},{id:'coaches',durationPolicy:fixed,extras:[]}]};
 const selections=[{serviceSelectionId:'a',serviceId:'courts',courts:[{...resource('a','2'),durationPolicyRevision:'variable'}]},{serviceSelectionId:'b',serviceId:'coaches',courts:[{...resource('b','1'),durationPolicyRevision:'fixed'}]}];
 const fit=requestDurationFit(selections,choices,0,0,'parallel'); assert.equal(fit.state,'open'); assert.equal(fit.duration,120);assert.equal(fit.countBounds.max,2);assert.equal(fit.maximumMinutes,120);assert.equal(fit.message,undefined);
});
