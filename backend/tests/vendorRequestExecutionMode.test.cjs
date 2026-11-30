const test = require('node:test');
const assert = require('node:assert/strict');
const drafts = require('../src/repositories/queuePlanDrafts');

const scope = {tenantId:'1',locationId:'10',actorUserId:'2',actorRole:'owner'};
const base = {contractVersion:4,serviceSelections:[],customer:{name:'Test'},notes:'',catalogRevision:'a'.repeat(64)};

test('V4 draft mode defaults to parallel and rejects unsupported or legacy modes',()=>{
  assert.equal(drafts.validateDraft(base).executionMode,'parallel');
  assert.equal(drafts.validateDraft({...base,executionMode:'sequential'}).executionMode,'sequential');
  for(const mode of ['serial','',null,4])assert.throws(()=>drafts.validateDraft({...base,executionMode:mode}),{code:'INVALID_PLAN'});
  assert.throws(()=>drafts.validateDraft({lines:[],executionMode:'sequential'}),{code:'INVALID_PLAN'});
});

test('V4 draft create/update persist mode and hydrate the saved value',async()=>{
  let saved;
  const client={query:async(sql,args)=>{
    if(sql.includes('SELECT payload_hash,result'))return {rows:[]};
    if(sql.includes('INSERT INTO queue_plan_drafts')){
      assert.match(sql,/execution_mode/u);
      saved={id:'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa',revision:'1',state:'draft',customer:{name:'Test'},
        lines:[],notes:'',catalog_revision:base.catalogRevision,service_selections:[],selection_contract_version:4,
        execution_mode:args[10],updated_at:new Date()};
      return {rows:[saved]};
    }
    if(sql.includes('SELECT id,revision::text,state,customer'))return {rows:[saved]};
    if(sql.includes('UPDATE queue_plan_drafts SET')){
      assert.match(sql,/execution_mode=\$9/u);
      saved={...saved,revision:'2',execution_mode:args[8]};return {rows:[saved]};
    }
    return {rows:[]};
  }};
  const created=await drafts.command(client,scope,{operationKey:'create-mode',action:'create',body:{...base,executionMode:'sequential'}});
  assert.equal(created.plan.executionMode,'sequential');
  const updated=await drafts.command(client,scope,{operationKey:'update-mode',action:'update',draftId:saved.id,
    body:{expectedPlanRevision:'1',executionMode:'parallel'}});
  assert.equal(updated.plan.executionMode,'parallel');
  assert.equal(saved.execution_mode,'parallel');
  assert.equal(drafts.dto({...saved,execution_mode:null}).executionMode,'parallel');
});
