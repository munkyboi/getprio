'use strict';
// Held verifier for a child already confined by an authenticated parent.
// It does not authenticate binaries, namespaces, mount provenance or clearance.
const fs = require('node:fs');
const POSTGRES = '/usr/lib/postgresql/16/bin/postgres';
const PORT = 55433;
const limit = 1024 * 1024;

function readBounded(path) {
  const fd = fs.openSync(path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const buffer = Buffer.alloc(limit + 1); let length = 0;
    while (length < buffer.length) {
      const count = fs.readSync(fd, buffer, length, buffer.length - length, null);
      if (!count) break;
      length += count;
    }
    if (length > limit) throw new Error('Reference process state too large');
    return buffer.subarray(0, length).toString('utf8');
  } finally { fs.closeSync(fd); }
}
function startTime(pid) {
  const text = readBounded(`/proc/${pid}/stat`); const end = text.lastIndexOf(')');
  const values = end < 0 ? [] : text.slice(end + 1).trim().split(/\s+/);
  if (values.length < 20 || !/^\d+$/.test(values[19])) throw new Error('Invalid reference process');
  return values[19];
}
function verifyStatus(pid, uid, gid) {
  const lines = readBounded(`/proc/${pid}/status`).split('\n');
  const field = name => { const matches=lines.filter(line=>line.startsWith(`${name}:`));
    if (matches.length !== 1) { throw new Error('Invalid reference process'); } return matches[0].split(':')[1].trim(); };
  const matchesIds = (name, value) => { const ids=field(name).split(/\s+/); return ids.length === 4 && ids.every(id=>id === String(value)); };
  if (field('Pid') !== String(pid) || !matchesIds('Uid',uid) || !matchesIds('Gid',gid) || field('Groups') !== '' ||
      ['CapInh','CapPrm','CapEff','CapBnd','CapAmb'].some(name=>!/^0+$/.test(field(name))) || field('NoNewPrivs') !== '1') {
    throw new Error('Invalid reference process');
  }
}
function listeners(path) {
  const lines = readBounded(path).split('\n').filter(Boolean);
  if (!lines.length || !lines[0].includes('local_address') || !lines[0].includes('st')) throw new Error('Invalid reference network state');
  const width = path.endsWith('tcp6') ? 32 : 8;
  const entries = lines.slice(1).map(line=>{
    const fields=line.trim().split(/\s+/); const local=fields[1]?.split(':');
    if (fields.length < 10 || local?.length !== 2 || local[0].length !== width || !/^[0-9A-F]+$/.test(local[0]) ||
        !/^[0-9A-F]{4}$/.test(local[1]) || !/^[0-9A-F]{2}$/.test(fields[3]) || !/^\d+$/.test(fields[9])) {
      throw new Error('Invalid reference network state');
    }
    return fields;
  });
  return entries.filter(fields=>fields[3] === '0A' && fields[1].split(':')[1] === PORT.toString(16).toUpperCase().padStart(4,'0'));
}
function noReferenceListener() {
  return listeners('/proc/net/tcp').length === 0 && listeners('/proc/net/tcp6').length === 0;
}
function verifyListener(pid) {
  const matches = listeners('/proc/net/tcp');
  if (matches.length !== 1 || listeners('/proc/net/tcp6').length !== 0 || matches[0][1].split(':')[0] !== '0100007F') throw new Error('Invalid reference listener');
  const expected = `socket:[${matches[0][9]}]`;
  const owned = fs.readdirSync(`/proc/${pid}/fd`).some(fd=>{
    try { return fs.readlinkSync(`/proc/${pid}/fd/${fd}`) === expected; }
    catch (error) { if (error.code === 'ENOENT') { return false; } throw error; }
  });
  if (!owned) throw new Error('Invalid reference listener');
}
function capturePostgres(pid, uid, gid) {
  if (!Number.isSafeInteger(pid) || pid <= 1 || !Number.isSafeInteger(uid) || uid <= 0 || !Number.isSafeInteger(gid) || gid <= 0) throw new Error('Invalid reference process');
  const before = startTime(pid); verifyStatus(pid, uid, gid);
  if (fs.readlinkSync(`/proc/${pid}/exe`) !== POSTGRES || startTime(pid) !== before) throw new Error('Invalid reference process');
  return before;
}
function verifyPostgres(pid, uid, gid, expectedStart) {
  if (typeof expectedStart !== 'string' || !/^\d+$/.test(expectedStart)) throw new Error('Missing reference process identity');
  const before = capturePostgres(pid, uid, gid);
  if (before !== expectedStart) throw new Error('Reference process changed');
  verifyListener(pid);
  if (capturePostgres(pid, uid, gid) !== before) throw new Error('Reference process changed');
  return before;
}
module.exports = { noReferenceListener, capturePostgres, verifyPostgres };
