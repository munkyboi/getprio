const { EventEmitter } = require('node:events');
const db = require('../config/db');
const maintenance = require('./platformMaintenanceService');

const CHANNEL = 'getprio_platform_maintenance_v1';
const RECOVERY_MS = 20_000;
const RECONNECT_MS = 2_000;
const MAX_CONNECTIONS = 150;
const MAX_CONNECTIONS_PER_IP = 8;
const REJECTION_LOG_INTERVAL_MS = 60_000;

const emitter = new EventEmitter();
emitter.setMaxListeners(MAX_CONNECTIONS);
const connectionsByIp = new Map();
let connections = 0;
let subscribers = 0;
let listenerClient = null;
let connecting = null;
let reconnectTimer = null;
let recoveryTimer = null;
let current = null;
let reading = null;
let readAgain = false;
const lastRejectionLog = { process: -Infinity, network: -Infinity };

function logRejection(scope) {
  const now = Date.now();
  if (now - lastRejectionLog[scope] < REJECTION_LOG_INTERVAL_MS) return;
  lastRejectionLog[scope] = now;
  // Aggregate process counts only; do not log addresses or user information.
  console.warn('[maintenance-stream-capacity]', {
    scope, connections, processLimit: MAX_CONNECTIONS, networkLimit: MAX_CONNECTIONS_PER_IP
  });
}

function publicShape(value) {
  return { revision: String(value.revision), enabled: value.enabled,
    forceScreen: value.forceScreen, message: value.message };
}

function acquire(ip) {
  const key = String(ip || 'unknown');
  if (connections >= MAX_CONNECTIONS) { logRejection('process'); return null; }
  if ((connectionsByIp.get(key) || 0) >= MAX_CONNECTIONS_PER_IP) { logRejection('network'); return null; }
  connections += 1;
  connectionsByIp.set(key, (connectionsByIp.get(key) || 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    connections -= 1;
    const remaining = (connectionsByIp.get(key) || 1) - 1;
    if (remaining) connectionsByIp.set(key, remaining);
    else connectionsByIp.delete(key);
  };
}

async function reconcile() {
  if (!subscribers) return;
  if (reading) { readAgain = true; return reading; }
  reading = readUntilCurrent().finally(() => { reading = null; });
  return reading;
}

async function readUntilCurrent() {
  readAgain = false;
  const next = publicShape(await maintenance.publicStatus());
  if (subscribers && (!current || BigInt(next.revision) > BigInt(current.revision))) {
    current = next;
    emitter.emit('maintenance', next);
  }
  if (readAgain && subscribers) return readUntilCurrent();
}

function reconnectLater() {
  if (!subscribers || reconnectTimer || listenerClient) return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    void connectListener();
  }, RECONNECT_MS);
  reconnectTimer.unref?.();
}

function detach(client) {
  if (listenerClient !== client) return;
  listenerClient = null;
  client.removeListener('notification', onNotification);
  client.removeListener('end', onListenerEnd);
  try { client.release(true); }
  finally { client.removeListener('error', onListenerError); }
  reconnectLater();
}

async function stopListener(client) {
  client.removeListener('notification', onNotification);
  client.removeListener('end', onListenerEnd);
  let damaged = false;
  try { await client.query(`UNLISTEN ${CHANNEL}`); }
  catch { damaged = true; }
  finally {
    try { client.release(damaged); }
    finally { client.removeListener('error', onListenerError); }
  }
}

function onListenerError() { if (listenerClient) detach(listenerClient); }
function onListenerEnd() { if (listenerClient) detach(listenerClient); }

function onNotification(message) {
  if (message.channel !== CHANNEL || !/^[1-9]\d{0,18}$/.test(String(message.payload || ''))) return;
  if (current?.revision === message.payload) return;
  void reconcile().catch(() => {});
}

function connectListener() {
  if (!subscribers || listenerClient || connecting) return connecting;
  connecting = (async () => {
    const client = await db.pool.connect();
    try {
      client.on('notification', onNotification);
      client.on('error', onListenerError);
      client.on('end', onListenerEnd);
      await client.query(`LISTEN ${CHANNEL}`);
      if (!subscribers) {
        await stopListener(client);
        return;
      }
      listenerClient = client;
      // A commit may have happened while LISTEN was disconnected.
      void reconcile().catch(() => {});
    } catch (error) {
      client.removeListener('notification', onNotification);
      client.removeListener('end', onListenerEnd);
      try { client.release(true); }
      finally { client.removeListener('error', onListenerError); }
      throw error;
    }
  })().catch(() => reconnectLater()).finally(() => {
    connecting = null;
    if (subscribers && !listenerClient) reconnectLater();
  });
  return connecting;
}

function subscribe(handler) {
  emitter.on('maintenance', handler);
  subscribers += 1;
  if (subscribers === 1) {
    recoveryTimer = setInterval(() => { void reconcile().catch(() => {}); }, RECOVERY_MS);
    recoveryTimer.unref?.();
  }
  void connectListener();
  let active = true;
  return () => {
    if (!active) return;
    active = false;
    emitter.off('maintenance', handler);
    subscribers -= 1;
    if (subscribers) return;
    if (recoveryTimer) clearInterval(recoveryTimer);
    if (reconnectTimer) clearTimeout(reconnectTimer);
    recoveryTimer = reconnectTimer = null;
    current = null;
    const client = listenerClient;
    if (client) {
      listenerClient = null;
      void stopListener(client);
    }
  };
}

module.exports = { CHANNEL, acquire, subscribe };
