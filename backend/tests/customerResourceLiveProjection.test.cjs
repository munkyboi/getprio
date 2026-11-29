const { test } = require('node:test');
const assert = require('node:assert/strict');
const EventEmitter = require('node:events');
const { loadModuleWithMocks } = require('./helpers/loadModuleWithMocks.cjs');

test('cross-process queue invalidation reaches only the subscribed tenant and location without customer data',async()=>{
 const previous=process.env.QUEUE_CROSS_PROCESS_EVENTS_ENABLED;
 process.env.QUEUE_CROSS_PROCESS_EVENTS_ENABLED='1';
 const listeners=[];
 const pool={
   connect:async()=>{
     const client=new EventEmitter();
     client.query=async()=>({rows:[]});client.release=()=>{};
     listeners.push(client);return client;
   },
   query:async(_sql,args)=>{
     for(const client of listeners)client.emit('notification',{channel:args[0],payload:args[1]});
     return{rows:[]};
   }
 };
 try{
   const target=require.resolve('../src/services/queueEvents');
   const bus=()=>loadModuleWithMocks(target,{'../config/db':{pool}});
   const publisher=bus(),location19=bus(),location20=bus(),otherTenant=bus();
   const received=[];
   const unsubscribe=[
     location19.subscribe('main',event=>received.push(['19',event]),{locationId:'19'}),
     location20.subscribe('main',event=>received.push(['20',event]),{locationId:'20'}),
     otherTenant.subscribe('other',event=>received.push(['other',event]),{locationId:'19'})
   ];
   await new Promise(resolve=>setImmediate(resolve));
   publisher.publish('main',{customerName:'Private',ticketNumber:'P001'},{locationId:'19'});
   await new Promise(resolve=>setImmediate(resolve));
   assert.deepEqual(received,[['19',{type:'queue-plans-updated',locationId:'19'}]]);
   unsubscribe.forEach(stop=>stop());
 }finally{
   if(previous===undefined)delete process.env.QUEUE_CROSS_PROCESS_EVENTS_ENABLED;
   else process.env.QUEUE_CROSS_PROCESS_EVENTS_ENABLED=previous;
 }
});

test('public resource summary counts only active latest-stage plans with unreleased allocations',async()=>{
 const target=require.resolve('../src/services/queueSnapshotHelpers');
 let query;
 const service=loadModuleWithMocks(target,{'../config/db':{pool:{query:async(sql,args)=>{
   query={sql,args};return{rows:[{active_count:1,request_label:'P001'}]};
 }}}});
 assert.deepEqual(await service.activeResourceService('7','19'),{activeCount:1,requestLabel:'P001'});
 assert.deepEqual(query.args,['7','19']);
 assert.match(query.sql,/a\.id=p\.stage_attempt_id/u);
 assert.match(query.sql,/a\.state='in_service'/u);
 assert.match(query.sql,/r\.released_at IS NULL/u);
 assert.deepEqual(await service.activeResourceService('7',null),{activeCount:0,requestLabel:null});
});

test('public queue metadata exposes only the active count and request label',()=>{
 const {queueMetadata}=require('../src/services/queueBoardProjection');
 const result=queueMetadata({tenant:{slug:'main'},location:{id:'19'},stats:{waitingCount:0,currentTicketNumber:'P001'},
   activeResourceService:{activeCount:1,requestLabel:'P001',customerName:'Private',memberIds:['secret']}});
 assert.deepEqual(result.activeResourceService,{activeCount:1,requestLabel:'P001'});
 assert.equal(result.stats.currentTicketNumber,null);
 assert.equal(result.current,null);
 assert.deepEqual(result.calledTickets,[]);
 assert.ok(!JSON.stringify(result).includes('Private'));
});
