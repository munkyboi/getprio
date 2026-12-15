'use strict';
// Held protocol adapter. The caller must authenticate the isolated local PG,
// source, library hashes, parent lock and operation marker. It cannot clear a
// marker and is not a standalone deployment entrypoint.
const { createHash } = require('node:crypto');
const { buildSandboxReference } = require('./getprio-sandbox-reference.cjs');
const MAX_FRAME = 65536;
const HEX64 = /^[a-f0-9]{64}$/;
const HEX40 = /^[a-f0-9]{40}$/;
const hex64 = value => typeof value === 'string' && HEX64.test(value);
const hex40 = value => typeof value === 'string' && HEX40.test(value);
const KEYS = ['release', 'sourceDigest', 'sandboxClusterFingerprint', 'productionClusterFingerprint', 'libraryHashes'];
const IDENTITY = `SELECT (pg_catalog.pg_control_system()).system_identifier::text AS cluster_id,
 d.oid::text AS database_id,current_database() AS database_name,pg_catalog.pg_is_in_recovery() AS replica
 FROM pg_catalog.pg_database d WHERE d.datname=current_database()`;

function validRequest(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== KEYS.length ||
      !KEYS.every(key => Object.hasOwn(value, key)) || !hex40(value.release) || !hex64(value.sourceDigest) ||
      !hex64(value.sandboxClusterFingerprint) || !hex64(value.productionClusterFingerprint)) return false;
  const libraries = value.libraryHashes;
  return !!libraries && typeof libraries === 'object' && !Array.isArray(libraries) &&
    Object.keys(libraries).length === 2 && Object.hasOwn(libraries, 'btree_gist') && Object.hasOwn(libraries, 'plpgsql') &&
    hex64(libraries.btree_gist) && hex64(libraries.plpgsql);
}

async function handleFrame(bytes, { operationId, admin, connectTarget, persistMarker, verifyBoundary, build = buildSandboxReference } = {}) {
  try {
    if (!Buffer.isBuffer(bytes) || bytes.length > MAX_FRAME || !hex64(operationId) ||
        !admin || typeof admin.query !== 'function' || typeof connectTarget !== 'function' ||
        typeof persistMarker !== 'function' || typeof verifyBoundary !== 'function' || typeof build !== 'function') throw new Error('Invalid reference request');
    const raw = bytes.toString('utf8');
    if (!Buffer.from(raw, 'utf8').equals(bytes)) throw new Error('Invalid reference request');
    const frame = JSON.parse(raw);
    if (!frame || typeof frame !== 'object' || Array.isArray(frame) || Object.keys(frame).length !== 2 ||
        frame.operationId !== operationId || !Object.hasOwn(frame, 'request') || !validRequest(frame.request) ||
        JSON.stringify(frame) !== raw || await verifyBoundary() !== true) throw new Error('Invalid reference request');
    const identity = await admin.query(IDENTITY);
    const row = identity?.rows?.length === 1 ? identity.rows[0] : null;
    if (!row || typeof row.cluster_id !== 'string' || !/^[1-9]\d*$/.test(row.cluster_id) ||
        typeof row.database_id !== 'string' || !/^[1-9]\d*$/.test(row.database_id) ||
        row.database_name !== 'postgres' || row.replica !== false || await verifyBoundary() !== true) throw new Error('Invalid reference identity');
    const fingerprint = createHash('sha256').update(row.cluster_id).digest('hex');
    if (fingerprint === frame.request.sandboxClusterFingerprint || fingerprint === frame.request.productionClusterFingerprint) throw new Error('Invalid reference identity');
    if (await verifyBoundary() !== true) throw new Error('Invalid reference boundary');
    const result = await build({ admin, connectTarget, persistMarker, verifyBoundary, ...frame.request,
      referenceClusterFingerprint: fingerprint });
    if (await verifyBoundary() !== true) throw new Error('Invalid reference boundary');
    const after = await admin.query(IDENTITY);
    const final = after?.rows?.length === 1 ? after.rows[0] : null;
    if (!result || result.safeToClear !== false || result.pendingReview !== true || !final ||
        final.cluster_id !== row.cluster_id || final.database_id !== row.database_id ||
        final.database_name !== row.database_name || final.replica !== false || await verifyBoundary() !== true) throw new Error('Invalid reference result');
    const reply = Buffer.from(JSON.stringify({ operationId, result }));
    if (reply.length > MAX_FRAME) throw new Error('Invalid reference result');
    return reply;
  } catch {
    throw new Error('Sandbox reference child unavailable; retain pending state.');
  }
}

if (require.main === module) {
  process.stderr.write('Sandbox reference child is held until its authenticated isolated caller is installed.\n');
  process.exitCode = 1;
}
module.exports = { handleFrame, validRequest, MAX_FRAME };
