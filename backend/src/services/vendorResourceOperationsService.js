// Authenticated read-only projection of real ledger state; no fixture activation or repair.
const {readAuthorizedVendorQueueActor} = require('./vendorQueueTransactionService');
const {buildCounterDispatch} = require('./counterDispatchService');
const permissions = require('./permissions');
const {getDateKey} = require('./queueHelpers');
const {waitingPriorityOrder, bookingCallNotReady, startedResourceServicePredicate} = require('./queueDispatchRules');
function fail(message,statusCode){throw Object.assign(new Error(message),{statusCode});}
function bounded(rows,limit){if(rows.length>limit)fail('Vendor resource inventory exceeds its bounded read. No partial snapshot returned.',409);return rows;}
const iso=column=>`to_char(${column} AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
async function authorize(client,scope){
 const active=(await client.query(`SELECT l.id FROM store_locations l JOIN tenants t ON t.id=l.tenant_id
  WHERE t.id=$1 AND l.id=$2 AND t.is_active=TRUE AND l.is_active=TRUE`,[scope.tenantId,scope.locationId])).rows[0];
 if(!active)fail('Active location not found.',404);
 const actor=await readAuthorizedVendorQueueActor(client,scope,'tenant.queue.read');
 if(!actor)fail('Resource operation is not authorized.',403);
 return actor;
}
async function readInventory(client, scope, location, actor) {
  const values = [scope.tenantId, scope.locationId];
  const observation = (await client.query(`SELECT ${iso('transaction_timestamp()')} AS as_of,
    COALESCE((SELECT revision::text FROM resource_ledger_scopes WHERE tenant_id=$1 AND location_id=$2), '0') AS revision`, values)).rows[0];
  
  const pools = bounded((await client.query(`SELECT id::text,name,capacity,tracking_enabled,revision,
    to_jsonb(location_resource_pools)->>'archived_at' AS archived_at
    FROM location_resource_pools WHERE tenant_id=$1 AND location_id=$2 ORDER BY id LIMIT 51`, values)).rows, 50);
  const allocations = bounded((await client.query(`SELECT a.id::text,a.pool_id::text,a.ticket_id::text,a.units,
    ${iso('a.started_at')} AS started_at, ${iso('a.expected_end_at')} AS expected_end_at,
    a.expected_end_at <= transaction_timestamp() AS overdue,w.ticket_number,w.status,
    w.service_started_at IS NOT NULL AND w.service_ended_at IS NULL AS timing_active
    FROM resource_allocations a LEFT JOIN tickets w ON (w.id,w.tenant_id,w.location_id)=(a.ticket_id,a.tenant_id,a.location_id)
    WHERE a.tenant_id=$1 AND a.location_id=$2 AND a.released_at IS NULL ORDER BY a.id LIMIT 1001`, values)).rows, 1000);
  const reservations = bounded((await client.query(`SELECT r.id::text,r.pool_id::text,r.ticket_id::text,r.units,
    r.starts_at <= transaction_timestamp() AND r.ends_at > transaction_timestamp() AS protects_now,
    r.ends_at <= transaction_timestamp() OR g.expires_at <= transaction_timestamp() AS protection_expired,
    (r.ends_at <= r.starts_at OR (r.group_id IS NOT NULL AND
      (g.id IS NULL OR g.expires_at IS NULL OR g.state IS DISTINCT FROM 'protected'
        OR jsonb_typeof(g.expected_members) IS DISTINCT FROM 'array'
        OR jsonb_array_length(CASE WHEN jsonb_typeof(g.expected_members)='array' THEN g.expected_members ELSE '[]'::jsonb END) <> (
        SELECT count(*) FROM resource_ledger_reservations siblings
        WHERE siblings.tenant_id=r.tenant_id AND siblings.location_id=r.location_id
          AND siblings.group_id=r.group_id AND siblings.state='protected')
        OR NOT EXISTS(SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(g.expected_members)='array' THEN g.expected_members ELSE '[]'::jsonb END) member
          WHERE member->>'reservationId'=r.id::text AND member->>'lineId'=r.line_id
            AND member->>'childAttemptId' IS NOT DISTINCT FROM to_jsonb(r)->>'child_attempt_id')))) AS protection_inconsistent
    FROM resource_ledger_reservations r LEFT JOIN queue_reservation_groups g
      ON (g.id,g.tenant_id,g.location_id)=(r.group_id,r.tenant_id,r.location_id)
    WHERE r.tenant_id=$1 AND r.location_id=$2 AND r.state='protected'
    ORDER BY r.id LIMIT 1001`, values)).rows, 1000);
  // Confirmed booking promises remain real demand independently of intake flags.
  // Deduplicate only an exact authoritative Queue hold, as scheduled-capacity admission does.
  const bookingSchema = (await client.query("SELECT to_regclass(format('%I.booking_v4_reservations',current_schema())) IS NOT NULL AS available")).rows[0];
  if (bookingSchema?.available === true) {
    const promises = bounded((await client.query(`SELECT r.id::text,r.pool_id::text,b.queue_ticket_id::text AS ticket_id,r.units,
      r.starts_at <= transaction_timestamp() AND r.ends_at > transaction_timestamp() AS protects_now,
      r.ends_at <= transaction_timestamp() AS protection_expired,
      (r.ends_at <= r.starts_at OR b.id IS NULL OR r.selection_revision IS DISTINCT FROM b.selection_revision) AS protection_inconsistent
      FROM booking_v4_reservations r LEFT JOIN bookings b ON (b.id,b.tenant_id,b.location_id)=(r.booking_id,r.tenant_id,r.location_id)
      WHERE r.tenant_id=$1 AND r.location_id=$2 AND r.state='protected'
      AND NOT EXISTS(SELECT 1 FROM resource_ledger_reservations held
        JOIN queue_selection_definitions d ON(d.ticket_id,d.plan_revision,d.selection_id)=(held.ticket_id,held.child_plan_revision,held.line_id)
        WHERE held.tenant_id=r.tenant_id AND held.location_id=r.location_id AND held.ticket_id=b.queue_ticket_id
          AND held.line_id=r.selection_id AND held.pool_id=r.pool_id AND held.units=r.units
          AND held.resource_member_id IS NOT DISTINCT FROM r.resource_member_id AND held.state='protected'
          AND held.starts_at<=GREATEST(r.starts_at,transaction_timestamp()) AND held.ends_at>=LEAST(r.ends_at,transaction_timestamp()+interval '1 microsecond')
          AND d.snapshot->>'bookingId'=r.booking_id::text AND d.snapshot->>'bookingSelectionRevision'=r.selection_revision::text)
      ORDER BY r.id LIMIT 1001`, values)).rows,1000);
    reservations.push(...promises.map(row=>({...row,id:`booking-v4:${row.id}`})));
  }
  const tickets = bounded((await client.query(`SELECT w.id::text,w.ticket_number,w.status,w.current_queue_day_id::text,w.service_counter_id::text,
    w.queue_date_key,w.pending_carry_over_since IS NOT NULL AS pending_carry_over,
    ${iso('w.service_started_at')} AS service_started_at,${iso('w.service_ended_at')} AS service_ended_at,
    ${startedResourceServicePredicate('w')} AS dispatch_service_started,
    p.source AS plan_source,to_jsonb(p)->>'contract_version' AS plan_contract_version,to_jsonb(p)->>'workflow_mode' AS workflow_mode,to_jsonb(w)->>'queue_execution_type' AS queue_execution_type,p.items->0->>'serviceId' AS service_id,p.items->0->>'serviceName' AS service_name,
    p.items->0->>'durationMinutes' AS duration_minutes,
    p.items->0->'resource'->>'poolId' AS captured_pool_id,
    p.items->0->'resource'->>'unitsRequired' AS captured_units,
    p.items->0->'resource'->>'known' AS resource_known,
    jsonb_array_length(p.items) AS plan_item_count
    FROM tickets w LEFT JOIN ticket_service_plans p ON (p.ticket_id,p.tenant_id,p.location_id)=(w.id,w.tenant_id,w.location_id)
    WHERE w.tenant_id=$1 AND w.location_id=$2 AND (w.status IN ('waiting','called')
      OR (w.service_started_at IS NOT NULL AND w.service_ended_at IS NULL))
    ORDER BY ${waitingPriorityOrder('w.')},w.id LIMIT 1001`, values)).rows, 1000);
  const poolIds = new Set(pools.map(pool => pool.id));
  const allocatedTickets = new Set(allocations.map(allocation => allocation.ticket_id));
  const protectedTickets = new Set(reservations.map(reservation => reservation.ticket_id).filter(Boolean));
  const issues = [];
  for (const allocation of allocations) {
    if (!poolIds.has(allocation.pool_id) || !allocation.ticket_number || !allocation.timing_active) {
      issues.push({ code: 'allocation_requires_reconciliation', allocationId: allocation.id, poolId: poolIds.has(allocation.pool_id) ? allocation.pool_id : undefined });
    }
  }
  for (const reservation of reservations) {
    if (!poolIds.has(reservation.pool_id)) issues.push({ code: 'reservation_requires_reconciliation', reservationId: reservation.id });
    if (reservation.protection_expired) issues.push({code:'protection_expired',reservationId:reservation.id,poolId:poolIds.has(reservation.pool_id)?reservation.pool_id:undefined});
    if (reservation.protection_inconsistent) issues.push({code:'protection_inconsistent',reservationId:reservation.id,poolId:poolIds.has(reservation.pool_id)?reservation.pool_id:undefined});
  }
  const poolRows = pools.map(pool => {
    const held = allocations.filter(row => row.pool_id === pool.id);
    const allocatedUnits = held.reduce((sum, row) => sum + row.units, 0);
    const protectedUnitsNow = reservations.filter(row => row.pool_id === pool.id && row.protects_now).reduce((sum, row) => sum + row.units, 0);
    const overCapacity = allocatedUnits + protectedUnitsNow > pool.capacity;
    if (overCapacity) issues.push({ code: 'pool_over_capacity', poolId: pool.id });
    return { id: pool.id, name: pool.name, capacity: pool.capacity, revision: String(pool.revision),
      trackingEnabled: pool.tracking_enabled, allocatedUnits, protectedUnitsNow,
      availableUnits: Math.max(0, pool.capacity - allocatedUnits - protectedUnitsNow),
      overdueUnits: held.filter(row => row.overdue).reduce((sum, row) => sum + row.units, 0), overCapacity };
  });
  const work = tickets.map(row => {
    const parentTimingActive = row.service_started_at !== null && row.service_ended_at === null;
    // A multi-station parent may be between stages with no current occupancy.
    // Its workflow timing is projected only by the dedicated v2 plan boundary.
    const timingActive = ['3','4'].includes(row.plan_contract_version)||(row.plan_contract_version==='2'&&row.workflow_mode==='multi_station')
      ? allocatedTickets.has(row.id):parentTimingActive;
    // Queue-day closure can terminalize an old, unallocated service without
    // ending its historical timing. It does not consume present pool capacity.
    const terminalLegacyTiming = row.status === 'unserved'
      && (row.plan_contract_version === null || row.plan_contract_version === '1')
      && (row.queue_execution_type === null || row.queue_execution_type === 'simple')
      && !protectedTickets.has(row.id);
    if (timingActive && !allocatedTickets.has(row.id) && !terminalLegacyTiming)
      issues.push({ code: 'active_timing_without_allocation', ticketId: row.id });
    return { id: row.id, ticketNumber: row.ticket_number, status: row.status,
      serviceCounterId: row.service_counter_id, queueDayId: row.current_queue_day_id, queueDateKey: row.queue_date_key, pendingCarryOver: row.pending_carry_over,
      timingActive, serviceStartedAt: row.service_started_at,
      planContractVersion:['2','3','4'].includes(row.plan_contract_version)?Number(row.plan_contract_version):1,
      plan: row.plan_source && !['2','3','4'].includes(row.plan_contract_version) ? { source: row.plan_source, itemCount: row.plan_item_count,
        serviceId: row.service_id, serviceName: row.service_name,
        durationMinutes: row.duration_minutes === null ? null : Number(row.duration_minutes),
        poolId: row.captured_pool_id, unitsRequired: row.captured_units === null ? null : Number(row.captured_units),
        resourceKnown: row.resource_known === 'true' } : null };
  });
  const called = work.filter(row => row.status === 'called' && !allocatedTickets.has(row.id));
  const day = (await client.query(`SELECT id::text,business_date::text,version::text,
    current_closes_at > transaction_timestamp() AS before_deadline
    FROM queue_days WHERE tenant_id=$1 AND location_id=$2 AND state='open'
    ORDER BY business_date DESC,id DESC LIMIT 1`, values)).rows[0];
  const dateKey = location.queue_lifecycle_mode === 'enforced' && day
    ? day.business_date.replaceAll('-', '') : getDateKey(new Date(observation.as_of), location.timezone || 'Asia/Manila');
  const closure = (await client.query(`SELECT EXISTS(SELECT 1 FROM queue_day_closures
    WHERE tenant_id=$1 AND location_id=$2 AND queue_date_key=$3 AND reopened_at IS NULL) AS closed`, [...values,dateKey])).rows[0].closed;
  const queueOpen = !closure && (location.queue_lifecycle_mode !== 'enforced' || Boolean(day?.before_deadline));
  const readyWaitingCount = (await client.query(`SELECT count(*)::int AS count FROM tickets w
    WHERE w.tenant_id=$1 AND w.location_id=$2 AND w.status='waiting' AND w.date_key=$3
      AND NOT ${bookingCallNotReady('w', true)}`, [...values,dateKey])).rows[0].count;
  const counters = bounded((await client.query(`SELECT id::text AS "_id",slug,name,is_active AS "isActive"
    FROM service_counters WHERE tenant_id=$1 AND location_id=$2 ORDER BY id LIMIT 101`, values)).rows,100);
  const canOperate = permissions.userHasPermission(actor, 'tenant.queue.operate', {tenantId:scope.tenantId});
  // Keep inventory's sessions/work lists unchanged. Dispatch advice shares the
  // repository's started + live scoped allocation predicate with real claims.
  const dispatchCalled = tickets.filter(row => row.status==='called' && !row.dispatch_service_started);
  const counterDispatch = buildCounterDispatch(counters,dispatchCalled.map(row => ({
    id:row.id,serviceCounterId:row.service_counter_id
  })),readyWaitingCount,queueOpen).map(lane => {
    if (!canOperate || issues.length) return {...lane,canCallNext:false,blockReason:canOperate?'RESOURCE_RECONCILIATION_REQUIRED':'QUEUE_OPERATION_NOT_AUTHORIZED'};
    return lane;
  });
  const qualityPools = poolRows.map(pool => {
    const source = pools.find(row => row.id === pool.id);
    return {...pool, archivedAt:source.archived_at || null,
      ...require('./localResourceAvailabilityQuality').quality(source, issues)};
  });
  const result = { contractVersion: 'vendor-resource-operations-v1',
    scope: { tenantId: scope.tenantId, locationId: scope.locationId }, asOf: observation.as_of,
    ledgerRevision: observation.revision, forecastReadiness: 'not_evaluated',
    // Point-in-time free units are NOT admission permission over a service duration.
    availabilityMeaning: 'observed_now_only_start_command_is_authoritative',
    queueDay: {id:day?.id || null,version:day?.version || null,dateKey,open:queueOpen},
    readyWaitingCount,counterDispatch, dispatchAdviceOnly:true,
    pools: qualityPools, waiting: work.filter(row => row.status === 'waiting' && !row.timingActive),
    called,
    activeSessions: allocations.map(row => ({ id: row.id, ticketId: row.ticket_id, ticketNumber: row.ticket_number,
      poolId: row.pool_id, units: row.units, startedAt: row.started_at, expectedEndAt: row.expected_end_at, overdue: row.overdue })),
    reconciliation: { required: issues.length > 0, issues } };
  if (Buffer.byteLength(JSON.stringify(result)) > 512 * 1024) fail('Vendor resource snapshot exceeds its byte bound.', 409);
  return result;
}

function createVendorResourceOperationsReader({pool}){
 return async function read({tenantSlug,locationSlug,actorUserId}){
  if(typeof tenantSlug!=='string'||!tenantSlug.trim()||tenantSlug.length>160||typeof locationSlug!=='string'||!locationSlug.trim()||locationSlug.length>160||! /^[1-9]\d{0,18}$/u.test(String(actorUserId)))fail('Invalid Vendor resource scope.',400);
  const client=await pool.connect();
  try{
   await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
   await client.query("SET LOCAL statement_timeout='2000ms'; SET LOCAL search_path=public,pg_catalog");
   const location=(await client.query(`SELECT l.id::text AS location_id,t.id::text AS tenant_id,l.queue_lifecycle_mode,l.timezone
    FROM store_locations l JOIN tenants t ON t.id=l.tenant_id WHERE t.slug=$1 AND l.slug=$2 AND t.is_active=TRUE AND l.is_active=TRUE`,[tenantSlug,locationSlug])).rows[0];
   if(!location)fail('Active location not found.',404);
   const scope={tenantId:location.tenant_id,locationId:location.location_id,actorUserId:String(actorUserId)};
   const actor=await authorize(client,scope);
   const result=await readInventory(client,scope,location,actor);
   await client.query('COMMIT');
   // A fresh read rejects access/status revocation during projection, without locking or writing.
   await client.query('BEGIN READ ONLY');
   await client.query("SET LOCAL statement_timeout='2000ms'; SET LOCAL search_path=public,pg_catalog");
   await authorize(client,scope);
   await client.query('COMMIT');
   return result;
  }catch(error){await client.query('ROLLBACK');throw error;}finally{client.release();}
 };
}
module.exports={createVendorResourceOperationsReader};
