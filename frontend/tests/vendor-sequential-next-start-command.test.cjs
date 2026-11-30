require('tsx/cjs');
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const vm=require('node:vm');
const ts=require('typescript');
const {canStartNextSequentialService}=require('../src/vendor/NamedQueueOperations.tsx');

const source=fs.readFileSync(path.join(__dirname,'../src/vendor/NamedQueuePanel.tsx'),'utf8');
const ast=ts.createSourceFile('NamedQueuePanel.tsx',source,ts.ScriptTarget.Latest,true,ts.ScriptKind.TSX);
let declaration;
function visit(node){if(ts.isFunctionDeclaration(node)&&node.name?.text==='planAction')declaration=node;ts.forEachChild(node,visit);}visit(ast);
assert.ok(declaration);

function commandFor(plan){
 const sent=[],errors=[];
 const context={exports:{},canStartNextSequentialService,counterSlug:'counter',revisions(){return {expectedTicketRevision:'ticket-r',expectedPlanRevision:'plan-r',currentStageId:'stage',expectedStageRevision:'stage-r'};},crypto:{randomUUID(){return 'command-key';}},send(command){sent.push(command);},setError(message){errors.push(message);}};
 vm.createContext(context);
 vm.runInContext(ts.transpileModule('exports.run='+declaration.getText(ast),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText,context);
 context.exports.run(plan,'start');
 return {sent,errors};
}

const base={contractVersion:4,executionMode:'sequential',state:'in_service',id:'request',ticketNumber:'P001',planRevision:'plan-r',currentStage:{attemptId:'attempt'},allowedActions:['start'],resourceWait:{phase:'sequential_next',code:'RESOURCE_CAPACITY_UNAVAILABLE',message:'Court busy.'},reservationGroups:[{id:'stale-hold',state:'protected',planRevision:'old',stageAttemptId:'attempt'}]};

test('next-service retry sends revisions and key without a stale reservation group',()=>{
 const {sent,errors}=commandFor(base);
 assert.equal(errors.length,0);
 assert.equal(sent.length,1);
 assert.equal(sent[0].action,'start');
 assert.equal(sent[0].key,'command-key');
 assert.equal(sent[0].body.expectedPlanRevision,'plan-r');
 assert.equal('reservationGroupId' in sent[0].body,false);
 assert.equal('counterSlug' in sent[0].body,false);
});

test('ordinary Start keeps exact current protection; unauthorized or stale retry fails closed',()=>{
 const initial={...base,state:'called',resourceWait:null,reservationGroups:[{id:'current-hold',state:'protected',planRevision:'plan-r',stageAttemptId:'attempt'}]};
 const normal=commandFor(initial);
 assert.equal(normal.sent.length,1);
 assert.equal(normal.sent[0].body.reservationGroupId,'current-hold');
 assert.equal(commandFor({...base,allowedActions:[]}).sent.length,0);
 assert.match(commandFor({...base,allowedActions:[]}).errors[0],/Refresh/);
 const stale=commandFor({...initial,reservationGroups:base.reservationGroups});
 assert.equal(stale.sent.length,0);
 assert.match(stale.errors[0],/recorded protection/);
});
