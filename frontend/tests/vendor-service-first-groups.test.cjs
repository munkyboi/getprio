require('tsx/cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const { serviceRequestGroups } = require('../src/vendor/serviceRequestGroups.ts');
const opts = {services:[{id:'cut',name:'Haircut',extras:[{serviceId:'wash',name:'Wash'}]},{id:'court',name:'Court rental',extras:[]}]};
const named = name => ({id:name,name,serviceId:'cut',poolId:'staff',category:'Staff',assignmentMode:'named',active:true,durationBaseMinutes:30});
const pool = {id:'court-pool',name:'Court rental',serviceId:'court',poolId:'courts',category:'Courts',assignmentMode:'automatic',active:true,durationBaseMinutes:60};
const extra = {id:'wash-pool',name:'Wash',serviceId:'cut',parentServiceId:'cut',extraServiceId:'wash',poolId:'washers',category:'Washers',assignmentMode:'automatic',active:true,durationBaseMinutes:10};
test('groups named members under their service and keeps pooled and direct extra selections distinct',()=>{
 const groups=serviceRequestGroups([named('Remy'),named('Xavier'),pool,extra],opts,'all','');
 assert.deepEqual(groups.map(g=>g.name),['Haircut','Court rental','Wash']);
 assert.deepEqual(groups[0].items.map(i=>i.id),['Remy','Xavier']);
 assert.equal(groups[1].items[0],pool); assert.equal(groups[2].items[0],extra);
});
test('searches service or resource names without adding non-catalog choices',()=>{
 const items=[named('Remy'),named('Xavier'),pool];
 assert.deepEqual(serviceRequestGroups(items,opts,'staff','haircut')[0].items.map(i=>i.id),['Remy','Xavier']);
 assert.deepEqual(serviceRequestGroups(items,opts,'all','xavier')[0].items.map(i=>i.id),['Xavier']);
 assert.equal(serviceRequestGroups(items,opts,'courts','haircut').length,0);
});
