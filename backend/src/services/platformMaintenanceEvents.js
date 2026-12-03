const { EventEmitter } = require('node:events');
const db = require('../config/db');
const maintenance = require('./platformMaintenanceService');

const CHANNEL = 'getprio_platform_maintenance_v1';
const RECOVERY_MS = 20_000;
const RECONNECT_MS = 2_000;
const MAX_CONNECTIONS = 150;
const MAX_CONNECTIONS_PER_IP = 4;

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

function publicShape(value) {
  return { revision: String(value.revision), enabled: value.enabled,
    forceScreen: value.forceScreen, message: value.message };
}

function acquire(ip) {
  const key = String(ip || 'unknown');
  if (connections >= MAX_CONNECTIONS || (connectionsByIp.get(key) || 0) >= MAX_CONNECTIONS_PER_IP) return null;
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
  reading = (async () => {
    do {
      readAgain = false;
      const next = publicShape(await maintenance.publicStatus());
      if (subscribers && (!current || BigInt(next.revision) > BigInt(current.revision))) {
        current = next;
        emitter.emit('maintenance', next);
      }
    } while (readAgain && subscribers);
  })().finally(() => { reading = null; });
  return reading;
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
  client.removeListener('error', onListenerError);
  client.removeListener('end', onListenerEnd);
  client.release(true);
  reconnectLater();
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
        client.removeListener('notification', onNotification);
        client.removeListener('error', onListenerError);
        client.removeListener('end', onListenerEnd);
        await client.query(`UNLISTEN ${CHANNEL}`);
        client.release();
        return;
      }
      listenerClient = client;
      // A commit may have happened while LISTEN was disconnected.
      void reconcile().catch(() => {});
    } catch (error) {
      client.removeListener('notification', onNotification);
      client.removeListener('error', onListenerError);
      client.removeListener('end', onListenerEnd);
      client.release(true);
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
      client.removeListener('notification', onNotification);
      client.removeListener('error', onListenerError);
      client.removeListener('end', onListenerEnd);
      void client.query(`UNLISTEN ${CHANNEL}`).catch(() => {}).finally(() => client.release());
    }
  };
}

module.exports = { CHANNEL, acquire, subscribe };
