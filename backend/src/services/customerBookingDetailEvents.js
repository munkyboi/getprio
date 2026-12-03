const db = require('../config/db');

const CHANNEL = 'getprio_customer_booking_detail_v1';
const RECOVERY_MS = 15_000;
const RECONNECT_MS = 2_000;
const MAX_CONNECTIONS = 150;
const MAX_CONNECTIONS_PER_IP = 4;
const MAX_CONNECTIONS_PER_USER = 4;
const MAX_RECOVERIES_PER_TICK = 10;

const subscriptions = new Map();
const connectionsByIp = new Map();
const connectionsByUser = new Map();
const inFlightReads = new Map();
let connections = 0;
let listenerClient = null;
let connecting = null;
let reconnectTimer = null;
let recoveryTimer = null;

function validBookingId(value) {
  return typeof value === 'string' && /^[1-9]\d{0,18}$/.test(value)
    && BigInt(value) <= 9223372036854775807n;
}

function acquire(ip, userId) {
  const address = String(ip || 'unknown');
  const user = String(userId || 'unknown');
  if (connections >= MAX_CONNECTIONS || (connectionsByIp.get(address) || 0) >= MAX_CONNECTIONS_PER_IP
    || (connectionsByUser.get(user) || 0) >= MAX_CONNECTIONS_PER_USER) return null;
  connections++;
  connectionsByIp.set(address, (connectionsByIp.get(address) || 0) + 1);
  connectionsByUser.set(user, (connectionsByUser.get(user) || 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    connections--;
    for (const [map, key] of [[connectionsByIp, address], [connectionsByUser, user]]) {
      const remaining = (map.get(key) || 1) - 1;
      if (remaining) map.set(key, remaining);
      else map.delete(key);
    }
  };
}

function notify(bookingId) {
  const entry = subscriptions.get(String(bookingId));
  if (!entry) return;
  for (const handler of entry.handlers) handler();
}

function recoverDue() {
  const now = Date.now();
  let recovered = 0;
  for (const [bookingId, entry] of subscriptions) {
    if (entry.nextRecoveryAt > now) continue;
    entry.nextRecoveryAt = now + RECOVERY_MS;
    notify(bookingId);
    if (++recovered >= MAX_RECOVERIES_PER_TICK) break;
  }
}

function onNotification(message) {
  if (message.channel === CHANNEL && validBookingId(message.payload)) notify(message.payload);
}

function reconnectLater() {
  if (!subscriptions.size || reconnectTimer || listenerClient) return;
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

function onListenerError() { if (listenerClient) detach(listenerClient); }
function onListenerEnd() { if (listenerClient) detach(listenerClient); }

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

function connectListener() {
  if (!subscriptions.size || listenerClient || connecting) return connecting;
  connecting = (async () => {
    const client = await db.pool.connect();
    try {
      client.on('notification', onNotification);
      client.on('error', onListenerError);
      client.on('end', onListenerEnd);
      await client.query(`LISTEN ${CHANNEL}`);
      if (!subscriptions.size) {
        await stopListener(client);
        return;
      }
      listenerClient = client;
      // Recover commits before LISTEN, with at most ten distinct booking reads per tick.
      for (const entry of subscriptions.values()) entry.nextRecoveryAt = Date.now();
    } catch (error) {
      client.removeListener('notification', onNotification);
      client.removeListener('end', onListenerEnd);
      try { client.release(true); }
      finally { client.removeListener('error', onListenerError); }
      throw error;
    }
  })().catch(() => reconnectLater()).finally(() => {
    connecting = null;
    if (subscriptions.size && !listenerClient) reconnectLater();
  });
  return connecting;
}

function subscribe(bookingId, handler) {
  const id = String(bookingId);
  if (!validBookingId(id)) throw new Error('Invalid booking identifier.');
  let entry = subscriptions.get(id);
  if (!entry) {
    entry = { handlers: new Set(), nextRecoveryAt: Date.now() + RECOVERY_MS };
    subscriptions.set(id, entry);
  }
  entry.handlers.add(handler);
  if (!recoveryTimer) {
    recoveryTimer = setInterval(recoverDue, 1000);
    recoveryTimer.unref?.();
  }
  void connectListener();
  let active = true;
  return () => {
    if (!active) return;
    active = false;
    entry.handlers.delete(handler);
    if (!entry.handlers.size) subscriptions.delete(id);
    if (subscriptions.size) return;
    clearInterval(recoveryTimer);
    clearTimeout(reconnectTimer);
    recoveryTimer = reconnectTimer = null;
    if (listenerClient) {
      const client = listenerClient;
      listenerClient = null;
      void stopListener(client);
    }
  };
}

function coalesceRead(bookingId, loader) {
  const id = String(bookingId);
  if (inFlightReads.has(id)) return inFlightReads.get(id);
  const read = Promise.resolve().then(loader).finally(() => inFlightReads.delete(id));
  inFlightReads.set(id, read);
  return read;
}

module.exports = { CHANNEL, RECOVERY_MS, acquire, subscribe, coalesceRead };
