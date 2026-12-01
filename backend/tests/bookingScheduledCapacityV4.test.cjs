const {test}=require('node:test');const assert=require('node:assert/strict');
const {assertIntervalCapacity,readFuturePromises,scheduledIntervals}=require('../src/services/bookingScheduledCapacityV4');
const row=(from,to,units=1,member=null)=>({starts_at:`2026-11-02T${from}:00Z`,ends_at:`2026-11-02T${to}:00Z`,units,resource_member_id:member});
test('half-open adjacent exact member bookings are independent',()=>{
 assert.doesNotThrow(()=>assertIntervalCapacity([row('10:00','11:00',1,'court1')],[row('09:00','10:00',1,'court1'),row('11:00','12:00',1,'court1')],1));
 assert.throws(()=>assertIntervalCapacity([row('10:00','11:00',1,'court1')],[row('10:59','12:00',1,'court1')],2),{code:'BOOKING_RESOURCE_CONFLICT'});
});
test('back-to-back scheduling staggers resources while extras overlap their selected resource',()=>{
 const items=[
  {selectionId:'court-1',serviceSelectionId:'service-1',selectionKind:'resource',durationMinutes:60},
  {selectionId:'addon-1',serviceSelectionId:'service-1',selectionKind:'extra',parentResourceSelectionId:'court-1',durationMinutes:20},
  {selectionId:'court-2',serviceSelectionId:'service-2',selectionKind:'resource',durationMinutes:30},
 ];
 const start='2026-11-02T10:00:00Z';
 const parallel=scheduledIntervals(items,start,'parallel');
 assert.deepEqual(parallel.map(x=>[x.selectionId,x.startsAt.toISOString(),x.endsAt.toISOString()]),[
  ['court-1','2026-11-02T10:00:00.000Z','2026-11-02T11:00:00.000Z'],
  ['addon-1','2026-11-02T10:00:00.000Z','2026-11-02T10:20:00.000Z'],
  ['court-2','2026-11-02T10:00:00.000Z','2026-11-02T10:30:00.000Z'],
 ]);
 const sequential=scheduledIntervals(items,start,'sequential');
 assert.deepEqual(sequential.map(x=>[x.selectionId,x.startsAt.toISOString(),x.endsAt.toISOString()]),[
  ['court-1','2026-11-02T10:00:00.000Z','2026-11-02T11:00:00.000Z'],
  ['addon-1','2026-11-02T10:00:00.000Z','2026-11-02T10:20:00.000Z'],
  ['court-2','2026-11-02T11:00:00.000Z','2026-11-02T11:30:00.000Z'],
 ]);
});
test('back-to-back services group selected members together and reuse a member after the longest leaf ends',()=>{
 const items=[
  {selectionId:'first-a',serviceSelectionId:'first',selectionKind:'resource',durationMinutes:30,bookingScheduleVersion:2},
  {selectionId:'first-b',serviceSelectionId:'first',selectionKind:'resource',durationMinutes:60,bookingScheduleVersion:2},
  {selectionId:'second-a',serviceSelectionId:'second',selectionKind:'resource',durationMinutes:45,bookingScheduleVersion:2},
 ];
 const intervals=scheduledIntervals(items,'2026-11-02T10:00:00Z','sequential');
 assert.deepEqual(intervals.map(({selectionId,startsAt,endsAt})=>[selectionId,startsAt.toISOString(),endsAt.toISOString()]),[
  ['first-a','2026-11-02T10:00:00.000Z','2026-11-02T10:30:00.000Z'],
  ['first-b','2026-11-02T10:00:00.000Z','2026-11-02T11:00:00.000Z'],
  ['second-a','2026-11-02T11:00:00.000Z','2026-11-02T11:45:00.000Z'],
 ]);
 assert.doesNotThrow(()=>assertIntervalCapacity([
  row('10:00','10:30',1,'remy'),row('10:00','11:00',1,'xavier'),row('11:00','11:45',1,'remy'),
 ],[],2));
 const legacy=scheduledIntervals(items.map(({bookingScheduleVersion,...item})=>item),'2026-11-02T10:00:00Z','sequential');
 assert.deepEqual(legacy.map(item=>item.startsAt.toISOString()),[
  '2026-11-02T10:00:00.000Z','2026-11-02T10:30:00.000Z','2026-11-02T11:30:00.000Z',
 ],'unmarked existing booking snapshots retain their original per-resource schedule');
 assert.throws(()=>scheduledIntervals(items.map(({serviceSelectionId,...item})=>item),'2026-11-02T10:00:00Z','sequential'),{code:'INVALID_BOOKING_SCHEDULE'});
 assert.throws(()=>scheduledIntervals([{...items[0],bookingScheduleVersion:1},...items.slice(1)],'2026-11-02T10:00:00Z','sequential'),{code:'INVALID_BOOKING_SCHEDULE'});
});
test('exact different members coexist; anonymous demand cannot prove a named member free',()=>{
 assert.doesNotThrow(()=>assertIntervalCapacity([row('10:00','11:00',1,'court1')],[row('10:00','11:00',1,'court2')],2));
 assert.throws(()=>assertIntervalCapacity([row('10:00','11:00',1,'court1')],[row('10:00','11:00')],3));
});
test('pooled overlapping quantities and extras aggregate, unrelated overload ignored',()=>{
 assert.throws(()=>assertIntervalCapacity([row('10:00','11:00',2),row('10:00','10:30',2)],[row('10:15','12:00',1)],4));
 assert.doesNotThrow(()=>assertIntervalCapacity([row('10:00','11:00',2)],[row('08:00','09:00',100)],2));
 assert.doesNotThrow(()=>assertIntervalCapacity([row('10:00','11:00',2)],[row('09:00','10:00',2),row('11:00','12:00',2)],2));
});
test('future slot may follow projected occupancy but overlapping projection conflicts',()=>{
 assert.doesNotThrow(()=>assertIntervalCapacity([row('12:00','13:00',1,'court1')],[row('09:00','11:00',1,'court1')],1));
 assert.throws(()=>assertIntervalCapacity([row('10:00','11:00',1,'court1')],[row('09:00','12:00',1,'court1')],1));
});
test('invalid intervals and demand fail closed',()=>{
 for(const invalid of [row('12:00','11:00'),{...row('10:00','11:00'),units:0},{...row('10:00','11:00',2,'court1')},{...row('10:00','11:00'),ends_at:'bad'}]) assert.throws(()=>assertIntervalCapacity([invalid],[],4));
});
test('promise SQL binds tenant/location, half-open interval and exact authoritative self ownership',async()=>{
 const calls=[];const client={query:async(sql,values)=>{calls.push({sql,values});return{rows:sql.includes('to_regclass')?[{available:true}]:[]};}};
 await readFuturePromises(client,{tenantId:'7',locationId:'8'},'9',new Date('2026-11-02T10:00:00Z'),new Date('2026-11-02T11:00:00Z'),{ticketId:'10',selectionId:'child'});
 const query=calls.find(call=>call.sql.includes('FROM booking_v4_reservations'));
 assert.match(query.sql,/b\.queue_ticket_id=\$7 AND r\.selection_revision=b\.selection_revision/);
 assert.match(query.sql,/d\.selection_id=r\.selection_id AND d\.plan_revision=p\.revision AND current_d\.selection_id=\$8/);
 assert.match(query.sql,/p\.source='booking' AND p\.contract_version=4 AND p\.booking_id=b\.id AND b\.selection_contract_version=4/);
 assert.match(query.sql,/current_d\.snapshot->>'bookingSelectionRevision'=r\.selection_revision::text/);
 assert.match(query.sql,/COALESCE/);assert.deepEqual(query.values.slice(0,3),['7','8','9']);assert.deepEqual(query.values.slice(5),[null,'10','child',null]);
});
