const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {randomUUID} = require('node:crypto');
const ledger = require('../src/repositories/queueSelectionLedger');
const bookingSelections = require('../src/services/bookingSelectionServiceV4');

const databaseUrl = process.env.RESOURCE_LEDGER_TEST_DATABASE_URL;
const databaseRoot = path.resolve(__dirname, '../../database');

test('linked V4 booking reuses a named member in a later service and releases each reservation',
  {skip: !databaseUrl}, async () => {
    const url = new URL(databaseUrl);
    assert.equal(url.hostname, '127.0.0.1');
    assert.equal(url.pathname, '/getprio_test');
    const {Pool} = require('pg');
    const schema = `booking_linked_${randomUUID().replaceAll('-', '')}`;
    const pool = new Pool({connectionString: databaseUrl, options: `-c search_path=${schema}`, application_name:schema});
    const scope = ['1', '10'];
    async function transaction(fn) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const result = await fn(client);
        await client.query('COMMIT');
        return result;
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      } finally { client.release(); }
    }
    const states = async () => (await pool.query('SELECT selection_id,state FROM booking_v4_reservations ORDER BY selection_id')).rows;
    try {
      await pool.query(`CREATE SCHEMA ${schema}`);
      await pool.query(fs.readFileSync(path.join(databaseRoot, 'init.sql'), 'utf8'));
      const migrations = fs.readFileSync(path.join(databaseRoot, 'migrations/migration-order.txt'), 'utf8').trim().split('\n');
      for (const migration of migrations) {
        await pool.query(fs.readFileSync(path.join(databaseRoot, 'migrations', migration.trim()), 'utf8'));
      }
      const memberA = randomUUID(), memberB = randomUUID();
      const stageId = randomUUID(), stageAttemptId = randomUUID(), draftId = randomUUID();
      const started = new Date(Date.now() + 10*60000), firstEnd = new Date(started.getTime() + 60*60000);
      const finalEnd = new Date(firstEnd.getTime() + 30*60000);
      const first = (id, member, serviceSelectionId, serviceId, durationMinutes) => ({
        selectionId:id, serviceSelectionId, selectionKind:'resource', serviceId:String(serviceId),
        serviceName:'Test service', stageId, bookingId:'401', bookingSelectionRevision:'1', bookingScheduleVersion:2,
        durationMinutes, resourceMemberId:member, resourceMemberRevision:'1', resourceMemberName:'Test member',
        resource:{poolId:'201',poolRevision:1,requirementRevision:1,unitsRequired:1,totalUnits:1},
      });
      const items = [first('first-a',memberA,'service-one',101,60),first('first-b',memberB,'service-one',101,60),
        first('later-a',memberA,'service-two',102,30)];
      const serviceSelections = [
        {serviceSelectionId:'service-one',serviceId:'101',stageId},
        {serviceSelectionId:'service-two',serviceId:'102',stageId},
      ];
      await transaction(async client => {
        await client.query("INSERT INTO users(id,name) VALUES(1,'Test operator')");
        await client.query("INSERT INTO tenants(id,name,slug) VALUES(1,'Test tenant','test-tenant')");
        await client.query("INSERT INTO store_locations(id,tenant_id,name,slug,service_timing_enabled,queue_type) VALUES(10,1,'Test branch','main',TRUE,'resource')");
        await client.query(`INSERT INTO store_hours(location_id,weekday,opens_at,closes_at,is_closed)
          SELECT 10,day,(clock_timestamp() AT TIME ZONE 'Asia/Manila' - interval '10 minutes')::time,
            (clock_timestamp() AT TIME ZONE 'Asia/Manila' - interval '10 minutes')::time,FALSE
          FROM generate_series(0,6) day`);
        await client.query("INSERT INTO vendor_services(id,tenant_id,name,slug,duration_minutes) VALUES(101,1,'First service','first',60),(102,1,'Later service','later',30)");
        await client.query('INSERT INTO location_services(tenant_id,location_id,service_id) VALUES(1,10,101),(1,10,102)');
        await client.query("INSERT INTO location_resource_pools(id,tenant_id,location_id,name,capacity,tracking_enabled) VALUES(201,1,10,'People',2,TRUE)");
        await client.query('INSERT INTO service_resource_requirements(tenant_id,location_id,service_id,pool_id,units_required) VALUES(1,10,101,201,1),(1,10,102,201,1)');
        for (const [member,name] of [[memberA,'A'],[memberB,'B']]) {
          await client.query('INSERT INTO resource_pool_members(id,tenant_id,location_id,pool_id,name) VALUES($1,1,10,201,$2)',[member,name]);
          await client.query("INSERT INTO resource_pool_member_versions(member_id,pool_id,tenant_id,location_id,revision,name,is_active,actor_user_id,actor_role) VALUES($1,201,1,10,1,$2,TRUE,1,'admin')",[member,name]);
        }
        await client.query("INSERT INTO queue_workflow_versions(tenant_id,location_id,revision,mode,stations,stages,actor_role) VALUES(1,10,1,'linear','[]','[]','admin')");
        await client.query("INSERT INTO queue_workflow_configurations(tenant_id,location_id,revision) VALUES(1,10,1)");
        await client.query("INSERT INTO tickets(id,tenant_id,location_id,ticket_number,sequence,date_key,lookup_code,customer_name,queue_date_key,status,join_channel) VALUES(301,1,10,'Q-301',1,'20261202','TEST3011','Test customer','20261202','called','vendor')");
        await client.query("INSERT INTO bookings(id,reference,tenant_id,location_id,service_id,customer_name,scheduled_start_at,scheduled_end_at,status,execution_mode,queue_ticket_id,selection_contract_version,selection_revision,selection_payment_required,checked_in_at) VALUES(401,'BKG-401',1,10,101,'Test customer',$1,$2,'confirmed','sequential',301,4,1,FALSE,clock_timestamp())",[started,finalEnd]);
        const snapshot = {executionMode:'sequential',scheduledStartAt:started.toISOString(),captured:{items}};
        await client.query('INSERT INTO booking_v4_selection_versions(booking_id,revision,tenant_id,location_id,scheduled_start_at,scheduled_end_at,snapshot,actor_user_id) VALUES(401,1,1,10,$1,$2,$3,1)',[started,finalEnd,snapshot]);
        for (const [index,item] of items.entries()) {
          const begins = index === 2 ? firstEnd : started, ends = index === 2 ? finalEnd : firstEnd;
          await client.query(`INSERT INTO booking_v4_selection_leaves(booking_id,selection_revision,selection_id,tenant_id,location_id,service_id,pool_id,resource_member_id,resource_member_revision,units,duration_minutes,starts_at,ends_at,snapshot)
            VALUES(401,1,$1,1,10,$2,201,$3,1,1,$4,$5,$6,$7)`,[item.selectionId,item.serviceId,item.resourceMemberId,item.durationMinutes,begins,ends,item]);
          await client.query(`INSERT INTO booking_v4_reservations(booking_id,selection_revision,selection_id,tenant_id,location_id,pool_id,resource_member_id,units,starts_at,ends_at)
            VALUES(401,1,$1,1,10,201,$2,1,$3,$4)`,[item.selectionId,item.resourceMemberId,begins,ends]);
        }
        await client.query("INSERT INTO queue_plan_drafts(id,tenant_id,location_id,created_by_user_id,state,customer,published_ticket_id,service_selections,selection_contract_version,execution_mode) VALUES($1,1,10,1,'published','{}',301,$2,4,'sequential')",[draftId,JSON.stringify(serviceSelections)]);
        await client.query("INSERT INTO queue_stage_attempts(id,tenant_id,location_id,ticket_id,stage_id,attempt,ordinal,state,label) VALUES($1,1,10,301,$2,1,1,'called','Booked service')",[stageAttemptId,stageId]);
        await client.query("INSERT INTO ticket_service_plans(ticket_id,tenant_id,location_id,source,booking_id,execution_mode,items,contract_version,stage_id,stage_attempt_id,workflow_mode,workflow_configuration_revision,service_selections) VALUES(301,1,10,'booking',401,'sequential',$1,4,$2,$3,'linear',1,$4)",[JSON.stringify(items),stageId,stageAttemptId,JSON.stringify(serviceSelections)]);
        await client.query("INSERT INTO queue_plan_versions(id,draft_id,tenant_id,location_id,ticket_id,revision,workflow_mode,stage_id,lines_snapshot,actor_user_id,reason,workflow_configuration_revision,service_selections) VALUES($1,$2,1,10,301,1,'linear',$3,$4,1,'Booking arrival',1,$5)",[randomUUID(),draftId,stageId,JSON.stringify(items),JSON.stringify(serviceSelections)]);
        const capture = require('../src/repositories/queueSelectionRepository');
        await capture.captureChildren(client,{tenantId:'1',locationId:'10'}, {ticketId:'301',planRevision:'1',captured:{items,serviceSelections},stageAttempts:new Map([[stageId,stageAttemptId]]),firstStageId:stageId});
      });
      const early = await pool.connect();
      try {
        await early.query('BEGIN');
        const linked=await bookingSelections.linkedBooking(early,{tenantId:'1',locationId:'10'},'301');
        const saved=await bookingSelections.current(early,linked);
        assert.equal(new Date(linked.scheduledStartAt).getTime(),new Date(saved.snapshot.scheduledStartAt).getTime());
        await early.query('UPDATE bookings SET checked_in_at=NULL WHERE id=401');
        await assert.rejects(bookingSelections.assertLinkedAdmission(early,{tenantId:'1',locationId:'10'},'301',{required:true}),{code:'BOOKING_NOT_STARTED'});
        await early.query("UPDATE bookings SET checked_in_at=clock_timestamp(),scheduled_start_at=clock_timestamp()+interval '20 minutes' WHERE id=401");
        await assert.rejects(bookingSelections.assertLinkedAdmission(early,{tenantId:'1',locationId:'10'},'301',{required:true}),{code:'BOOKING_RESERVATION_INCONSISTENT'});
        await early.query('UPDATE bookings SET scheduled_start_at=$1 WHERE id=401',[started]);
        await early.query('UPDATE location_services SET is_active=false WHERE location_id=10 AND service_id=101');
        const conflictProjection=require('../src/services/queueResourceConflictProjection');
        const waitingDraft={id:draftId,revision:'1',published_ticket_id:'301'};
        assert.equal(await conflictProjection.readWaitingConflict(early,{tenantId:'1',locationId:'10'},waitingDraft,serviceSelections,{contractVersion:4}),null,'disabled offering does not hide an arrived confirmed booking from dispatch');
        const controls=require('./helpers/loadModuleWithMocks.cjs').loadModuleWithMocks(require.resolve('../src/services/queueCounterControlsService'),{
          '../repositories/tickets':{listReadyWaitingTickets:async()=>[{_id:'301',ticketNumber:'Q-301',status:'waiting',joinChannel:'vendor'}]},
          '../repositories/queuePlanProjection':{read:async()=>({id:draftId,contractVersion:4,state:'waiting',serviceSelections,allowedActions:['call'],resourceWait:null,serviceHoursEligibility:{status:'not_enforced'}})},
          './queueServiceHoursService':{readWindow:async()=>({})}
        });
        const eligible=await controls.findNextEligible(early,{tenantId:'1',locationId:'10'},{queueOpen:true,counter:{id:'1',is_active:true},dateKey:'20261202',window:{}});
        assert.equal(eligible?.ticketId,'301','actual next-eligible selection includes the arrived booking');
        await early.query('SAVEPOINT call_from_waiting');
        await early.query("UPDATE tickets SET status='waiting' WHERE id=301");
        await early.query("UPDATE queue_stage_attempts SET state='waiting' WHERE id=$1",[stageAttemptId]);
        const planRow=(await early.query('SELECT revision::text,ticket_revision::text FROM ticket_service_plans WHERE ticket_id=301')).rows[0];
        const stageRow=(await early.query('SELECT revision::text FROM queue_stage_attempts WHERE id=$1',[stageAttemptId])).rows[0];
        const readTicket=async()=>{const row=(await early.query('SELECT * FROM tickets WHERE id=301')).rows[0];return {_id:'301',tenantId:'1',locationId:'10',status:row.status,dateKey:row.date_key,joinChannel:row.join_channel};};
        const command=require('./helpers/loadModuleWithMocks.cjs').loadModuleWithMocks(require.resolve('../src/services/queuePlanCommandService'),{
          '../config/db':{pool},'../repositories/queuePlanDrafts':{find:async()=>({...waitingDraft,state:'published'})},
          '../repositories/queuePlanProjection':{read:async()=>({id:draftId,planRevision:'1'})},
          '../repositories/queueGroupedLedger':{expireUnstarted:async()=>false},
          '../repositories/tickets':{findTicketByIdForUpdate:readTicket},
          './vendorQueueTransactionService':{withVendorQueueTransaction:async(_options,fn)=>fn(early,{}, {tenantMemberships:[{role:'admin'}]})},
          './queueService':{assertQueueDayOpen:async()=>({businessDate:'2026-12-02'})},
          './queueServiceHoursService':{assertRemainingPlanFits:async()=>{}},
          './counterDispatchService':{claimNext:async()=>{await early.query("UPDATE tickets SET status='called' WHERE id=301");return readTicket();}},
          '../repositories/queueEvents':{createQueueEvent:async()=>({})},'./developerWebhookService':{enqueueQueueEvent:async()=>{}},'./queueEvents':{publish:()=>{}}
        });
        const counterModule=require.resolve('../src/services/queueCounterControlsService'),savedCounter=require.cache[counterModule];
        require.cache[counterModule]={id:counterModule,filename:counterModule,loaded:true,exports:controls};
        try {
          await command.execute({tenant:{_id:'1',slug:'test-tenant'},location:{_id:'10'},actorUserId:'1'},{draftId,action:'call',operationKey:'disabled-offering-call',serviceCounter:{_id:'1'},body:{expectedTicketRevision:planRow.ticket_revision,expectedPlanRevision:planRow.revision,currentStageId:stageId,expectedStageRevision:stageRow.revision,counterSlug:'one',expectedCounterId:'1',dispatchMode:'nextEligible'}});
          assert.equal((await early.query('SELECT status FROM tickets WHERE id=301')).rows[0].status,'called');
        } finally {if(savedCounter)require.cache[counterModule]=savedCounter;else delete require.cache[counterModule];}
        await early.query('ROLLBACK TO SAVEPOINT call_from_waiting');
        await bookingSelections.assertLinkedAdmission(early,{tenantId:'1',locationId:'10'},'301',{required:true});
        await bookingSelections.assertCurrentProtection(early,linked);
        await assert.rejects(bookingSelections.assertCurrentProtection(early,{...linked,status:'pending'}),{code:'BOOKING_RESOURCE_NEEDS_REVIEW'});
        await assert.rejects(bookingSelections.assertFrozenResources(early,linked,saved.snapshot),{code:'BOOKING_RESOURCE_NEEDS_REVIEW'});
        await assert.rejects(bookingSelections.reschedule(early,linked,new Date(started.getTime()+3600000).toISOString(),'1'),{code:'BOOKING_RESOURCE_NEEDS_REVIEW'});
        assert.equal((await early.query('SELECT selection_revision::text FROM bookings WHERE id=401')).rows[0].selection_revision,'1');
        await early.query('UPDATE resource_pool_members SET is_active=false WHERE id=$1',[memberA]);
        assert.equal((await conflictProjection.readWaitingConflict(early,{tenantId:'1',locationId:'10'},waitingDraft,serviceSelections,{contractVersion:4})).code,'BOOKING_RESOURCE_NEEDS_REVIEW');
        await assert.rejects(bookingSelections.assertLinkedAdmission(early,{tenantId:'1',locationId:'10'},'301',{required:true}),{code:'BOOKING_RESOURCE_NEEDS_REVIEW'});
        await early.query('UPDATE resource_pool_members SET is_active=true WHERE id=$1',[memberA]);
        await early.query('SAVEPOINT archived_pool');
        await early.query('UPDATE location_resource_pools SET archived_at=clock_timestamp(),archived_by_user_id=1 WHERE id=201');
        assert.equal((await conflictProjection.readWaitingConflict(early,{tenantId:'1',locationId:'10'},waitingDraft,serviceSelections,{contractVersion:4})).code,'BOOKING_RESOURCE_NEEDS_REVIEW','an archived pool remains unavailable for a disabled offering');
        await early.query('ROLLBACK TO SAVEPOINT archived_pool');
        await early.query('SAVEPOINT missing_offering');
        await early.query('DELETE FROM location_services WHERE location_id=10 AND service_id=101');
        await assert.rejects(bookingSelections.assertCurrentProtection(early,linked),{code:'BOOKING_RESOURCE_NEEDS_REVIEW'});
        assert.equal((await conflictProjection.readWaitingConflict(early,{tenantId:'1',locationId:'10'},waitingDraft,serviceSelections,{contractVersion:4})).code,'BOOKING_RESOURCE_NEEDS_REVIEW');
        await early.query('ROLLBACK TO SAVEPOINT missing_offering');
        await early.query('SAVEPOINT cancel_disabled_offering');
        await bookingSelections.cancel(early,linked,'test_cancellation');
        assert.deepEqual((await early.query('SELECT state FROM booking_v4_reservations WHERE booking_id=401 ORDER BY selection_id')).rows.map(row=>row.state),['released','released','released']);
        await early.query('ROLLBACK TO SAVEPOINT cancel_disabled_offering');
        await early.query('SAVEPOINT invalid_early_release');
        await early.query("UPDATE booking_v4_reservations SET state='released',released_reason='invalid_early_release',resolved_at=clock_timestamp() WHERE booking_id=401 AND selection_id='first-a'");
        await assert.rejects(bookingSelections.assertLinkedAdmission(early,{tenantId:'1',locationId:'10'},'301',{required:true}),{code:'BOOKING_RESERVATION_INCONSISTENT'});
        await early.query('ROLLBACK TO SAVEPOINT invalid_early_release');
        const held=await ledger.reserve(early,scope,'301');
        await bookingSelections.assertLinkedAdmission(early,{tenantId:'1',locationId:'10'},'301',{required:true});
        await ledger.allocate(early,scope,'301',held.reservationGroupId);
        assert.deepEqual((await early.query('SELECT state FROM booking_v4_reservations WHERE booking_id=401 ORDER BY selection_id')).rows.map(row=>row.state),['converted','converted','protected']);
      } finally {await early.query('ROLLBACK');early.release();}
      const outsideStart = new Date(finalEnd.getTime()-15*60000);
      const outsideEnd = new Date(outsideStart.getTime()+5*60000);
      await transaction(async client => {
        await client.query("INSERT INTO bookings(id,reference,tenant_id,location_id,service_id,customer_name,scheduled_start_at,scheduled_end_at,status,execution_mode,selection_contract_version,selection_revision,selection_payment_required) VALUES(499,'BKG-499',1,10,102,'Other customer',$1,$2,'confirmed','parallel',4,1,FALSE)",[outsideStart,outsideEnd]);
        await client.query("INSERT INTO booking_v4_selection_versions(booking_id,revision,tenant_id,location_id,scheduled_start_at,scheduled_end_at,snapshot,actor_user_id) VALUES(499,1,1,10,$1,$2,'{}',1)",[outsideStart,outsideEnd]);
        await client.query(`INSERT INTO booking_v4_selection_leaves(booking_id,selection_revision,selection_id,tenant_id,location_id,service_id,pool_id,resource_member_id,resource_member_revision,units,duration_minutes,starts_at,ends_at,snapshot)
          VALUES(499,1,'other-c',1,10,102,201,$1,1,1,5,$2,$3,'{}')`,[memberA,outsideStart,outsideEnd]);
        await client.query(`INSERT INTO booking_v4_reservations(booking_id,selection_revision,selection_id,tenant_id,location_id,pool_id,resource_member_id,units,starts_at,ends_at)
          VALUES(499,1,'other-c',1,10,201,$1,1,$2,$3)`,[memberA,outsideStart,outsideEnd]);
      });
      await transaction(async client => {
        await client.query('UPDATE location_services SET is_active=false WHERE location_id=10 AND service_id=101');
        const conflict=await require('../src/services/queueResourceConflictProjection').readWaitingConflict(client,{tenantId:'1',locationId:'10'},{id:draftId,revision:'1',published_ticket_id:'301'},serviceSelections,{contractVersion:4});
        assert.equal(conflict?.code,'BOOKING_RESOURCE_CONFLICT','a competing reservation still blocks the disabled-offering booking');
        await client.query('UPDATE location_services SET is_active=true WHERE location_id=10 AND service_id=101');
      });
      await assert.rejects(transaction(client => ledger.reserve(client,scope,'301')),{code:'RESOURCE_CAPACITY_UNAVAILABLE'});
      assert.deepEqual((await states()).map(row=>row.state),['protected','protected','protected','protected']);
      assert.equal((await pool.query('SELECT count(*)::int AS n FROM resource_ledger_reservations WHERE ticket_id=301')).rows[0].n,0);
      await pool.query("UPDATE booking_v4_reservations SET state='released',released_reason='test_conflict_removed',resolved_at=clock_timestamp() WHERE booking_id=499");
      const held = await transaction(client => ledger.reserve(client,scope,'301'));
      assert.deepEqual((await pool.query('SELECT state FROM booking_v4_reservations WHERE booking_id=401 ORDER BY selection_id')).rows.map(row=>row.state),['protected','protected','protected']);
      const startedGroup = await transaction(client => ledger.allocate(client,scope,'301',held.reservationGroupId));
      assert.deepEqual((await pool.query('SELECT state FROM booking_v4_reservations WHERE booking_id=401 ORDER BY selection_id')).rows.map(row=>row.state),['converted','converted','protected']);
      const children = async () => (await pool.query("SELECT id,selection_id,state,revision::text FROM queue_child_attempts WHERE ticket_id=301 AND is_current AND selection_kind='resource'")).rows;
      const child = async id => (await children()).find(row=>row.selection_id===id);
      await transaction(async client => {
        await client.query('SAVEPOINT retry_scenario');
        const interrupted=(await client.query("SELECT id,revision::text FROM queue_child_attempts WHERE ticket_id=301 AND selection_id='first-a' AND is_current")).rows[0];
        await ledger.releaseChild(client,scope,'301',{childAttemptId:interrupted.id,expectedChildRevision:interrupted.revision,allocationGroupId:startedGroup.allocationGroupId,outcome:'terminated',reason:'Test interruption'});
        await bookingSelections.assertLinkedAdmission(client,{tenantId:'1',locationId:'10'},'301',{required:true});
        const retry=(await client.query("SELECT id,revision::text FROM queue_child_attempts WHERE ticket_id=301 AND selection_id='first-a' AND is_current")).rows[0];
        await client.query('SAVEPOINT retry_capacity_wait');
        await assert.rejects(ledger.retryResource(client,scope,'301',{childAttemptId:retry.id,expectedChildRevision:retry.revision,interruptedExtras:[]}),{code:'RESOURCE_CAPACITY_UNAVAILABLE'});
        await client.query('ROLLBACK TO SAVEPOINT retry_capacity_wait');
        await client.query('ROLLBACK TO SAVEPOINT retry_scenario');
      });
      const firstChild = await child('first-a');
      await transaction(client => ledger.releaseChild(client,scope,'301',{childAttemptId:firstChild.id,expectedChildRevision:firstChild.revision,allocationGroupId:startedGroup.allocationGroupId,outcome:'completed'}));
      assert.deepEqual((await pool.query('SELECT state FROM booking_v4_reservations WHERE booking_id=401 ORDER BY selection_id')).rows.map(row=>row.state),['released','converted','protected']);
      await transaction(client => bookingSelections.assertLinkedAdmission(client,{tenantId:'1',locationId:'10'},'301',{required:true}));
      const secondChild = await child('first-b');
      const advanced = await transaction(client => ledger.releaseChild(client,scope,'301',{childAttemptId:secondChild.id,expectedChildRevision:secondChild.revision,allocationGroupId:startedGroup.allocationGroupId,outcome:'completed'}));
      assert.ok(advanced.nextResource,JSON.stringify(advanced));
      assert.deepEqual((await pool.query('SELECT state FROM booking_v4_reservations WHERE booking_id=401 ORDER BY selection_id')).rows.map(row=>row.state),['released','released','converted']);
      await transaction(client => bookingSelections.assertLinkedAdmission(client,{tenantId:'1',locationId:'10'},'301',{required:true}));
      const later = await child('later-a');
      const allocation = (await pool.query('SELECT group_id FROM resource_allocations WHERE child_attempt_id=$1 AND released_at IS NULL',[later.id])).rows[0];
      await transaction(client => ledger.completeAll(client,scope,'301',{allocationGroupId:allocation.group_id}));
      await transaction(async client => {
        await client.query("UPDATE tickets SET status='served',served_at=clock_timestamp() WHERE id=301");
        await bookingSelections.completeLinkedBooking(client,{tenantId:'1',locationId:'10'},'301');
      });
      assert.deepEqual((await pool.query('SELECT state FROM booking_v4_reservations WHERE booking_id=401 ORDER BY selection_id')).rows.map(row=>row.state),['released','released','released']);
      assert.equal((await pool.query('SELECT status FROM bookings WHERE id=401')).rows[0].status,'completed');

      // A corrupted link must not leave half of the queue allocation converted.
      const mismatchedItem = {...first('wrong-a',memberA,'wrong-service',101,60),
        bookingId:'402',stageId:randomUUID()};
      const mismatchedStageAttemptId = randomUUID(), mismatchedDraftId = randomUUID();
      await transaction(async client => {
        await client.query("INSERT INTO tickets(id,tenant_id,location_id,ticket_number,sequence,date_key,lookup_code,customer_name,queue_date_key,status,join_channel) VALUES(302,1,10,'Q-302',2,'20261202','TEST3022','Test customer','20261202','called','vendor')");
        await client.query("INSERT INTO bookings(id,reference,tenant_id,location_id,service_id,customer_name,scheduled_start_at,scheduled_end_at,status,execution_mode,queue_ticket_id,selection_contract_version,selection_revision,selection_payment_required) VALUES(402,'BKG-402',1,10,101,'Test customer',$1,$2,'confirmed','sequential',302,4,1,FALSE)",[started,firstEnd]);
        await client.query('INSERT INTO booking_v4_selection_versions(booking_id,revision,tenant_id,location_id,scheduled_start_at,scheduled_end_at,snapshot,actor_user_id) VALUES(402,1,1,10,$1,$2,$3,1)',[started,firstEnd,{executionMode:'sequential'}]);
        await client.query(`INSERT INTO booking_v4_selection_leaves(booking_id,selection_revision,selection_id,tenant_id,location_id,service_id,pool_id,resource_member_id,resource_member_revision,units,duration_minutes,starts_at,ends_at,snapshot)
          VALUES(402,1,'wrong-a',1,10,101,201,$1,1,1,60,$2,$3,'{}')`,[memberB,started,firstEnd]);
        await client.query(`INSERT INTO booking_v4_reservations(booking_id,selection_revision,selection_id,tenant_id,location_id,pool_id,resource_member_id,units,starts_at,ends_at)
          VALUES(402,1,'wrong-a',1,10,201,$1,1,$2,$3)`,[memberB,started,firstEnd]);
        await client.query("INSERT INTO queue_plan_drafts(id,tenant_id,location_id,created_by_user_id,state,customer,published_ticket_id,service_selections,selection_contract_version,execution_mode) VALUES($1,1,10,1,'published','{}',302,$2,4,'sequential')",[mismatchedDraftId,JSON.stringify([{serviceSelectionId:'wrong-service',serviceId:'101',stageId:mismatchedItem.stageId}])]);
        await client.query("INSERT INTO queue_stage_attempts(id,tenant_id,location_id,ticket_id,stage_id,attempt,ordinal,state,label) VALUES($1,1,10,302,$2,1,1,'called','Booked service')",[mismatchedStageAttemptId,mismatchedItem.stageId]);
        await client.query("INSERT INTO ticket_service_plans(ticket_id,tenant_id,location_id,source,booking_id,execution_mode,items,contract_version,stage_id,stage_attempt_id,workflow_mode,workflow_configuration_revision,service_selections) VALUES(302,1,10,'booking',402,'sequential',$1,4,$2,$3,'linear',1,$4)",[JSON.stringify([mismatchedItem]),mismatchedItem.stageId,mismatchedStageAttemptId,JSON.stringify([{serviceSelectionId:'wrong-service',serviceId:'101',stageId:mismatchedItem.stageId}])]);
        await client.query("INSERT INTO queue_plan_versions(id,draft_id,tenant_id,location_id,ticket_id,revision,workflow_mode,stage_id,lines_snapshot,actor_user_id,reason,workflow_configuration_revision,service_selections) VALUES($1,$2,1,10,302,1,'linear',$3,$4,1,'Booking arrival',1,$5)",[randomUUID(),mismatchedDraftId,mismatchedItem.stageId,JSON.stringify([mismatchedItem]),JSON.stringify([{serviceSelectionId:'wrong-service',serviceId:'101',stageId:mismatchedItem.stageId}])]);
        await require('../src/repositories/queueSelectionRepository').captureChildren(client,{tenantId:'1',locationId:'10'},
          {ticketId:'302',planRevision:'1',captured:{items:[mismatchedItem],serviceSelections:[{serviceSelectionId:'wrong-service',serviceId:'101',stageId:mismatchedItem.stageId}]},
            stageAttempts:new Map([[mismatchedItem.stageId,mismatchedStageAttemptId]]),firstStageId:mismatchedItem.stageId});
      });
      const wrongHold = await transaction(client => ledger.reserve(client,scope,'302'));
      await assert.rejects(transaction(client => ledger.allocate(client,scope,'302',wrongHold.reservationGroupId)),
        {code:'BOOKING_RESERVATION_INCONSISTENT'});
      assert.equal((await pool.query("SELECT state FROM booking_v4_reservations WHERE booking_id=402")).rows[0].state,'protected');
      assert.equal((await pool.query('SELECT count(*)::int AS n FROM resource_allocations WHERE ticket_id=302')).rows[0].n,0);
    } finally {
      await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await pool.end();
    }
  });
