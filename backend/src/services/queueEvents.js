const EventEmitter = require("events");
const { randomUUID } = require("node:crypto");
const { pool } = require("../config/db");

const emitter = new EventEmitter();
emitter.setMaxListeners(100);
const channel = "getprio_queue_invalidation_v1";
const origin = randomUUID();
let subscriptions = 0;
let listenerClient = null;
let connecting = null;
let retryTimer = null;

function crossProcessEnabled() {
  return process.env.QUEUE_CROSS_PROCESS_EVENTS_ENABLED === "1";
}

function validScope(tenantSlug, locationId) {
  return typeof tenantSlug === "string" && /^[a-z0-9-]{1,100}$/u.test(tenantSlug)
    && (locationId === null || /^[1-9]\d{0,18}$/u.test(locationId));
}

function scheduleReconnect() {
  if (retryTimer || !subscriptions || !crossProcessEnabled()) return;
  retryTimer = setTimeout(() => {
    retryTimer = null;
    void connectListener();
  }, 2000);
  retryTimer.unref?.();
}

function detachListener(client) {
  if (listenerClient !== client) return;
  listenerClient = null;
  client.removeAllListeners("notification");
  client.removeAllListeners("error");
  client.removeAllListeners("end");
  client.release(true);
  scheduleReconnect();
}

function onNotification(message) {
  if (message.channel !== channel) return;
  let event;
  try { event = JSON.parse(message.payload); } catch { return; }
  if (!event || typeof event !== "object" || Array.isArray(event)) return;
  if (event.origin === origin || !validScope(event.tenantSlug, event.locationId)) return;
  emitter.emit(eventName(event.tenantSlug),
    { type: "queue-plans-updated", locationId: event.locationId },
    { locationId: event.locationId });
}

function connectListener() {
  if (!crossProcessEnabled() || !subscriptions || listenerClient || connecting) return connecting;
  connecting = (async () => {
    const client = await pool.connect();
    try {
      client.on("notification", onNotification);
      client.on("error", () => detachListener(client));
      client.on("end", () => detachListener(client));
      await client.query(`LISTEN ${channel}`);
      if (!subscriptions) {
        client.removeAllListeners("notification");
        client.removeAllListeners("error");
        client.removeAllListeners("end");
        client.release();
        return;
      }
      listenerClient = client;
    } catch (error) {
      client.removeAllListeners("notification");
      client.removeAllListeners("error");
      client.removeAllListeners("end");
      client.release(true);
      throw error;
    }
  })().catch(() => scheduleReconnect()).finally(() => {
    connecting = null;
    if (subscriptions && !listenerClient) scheduleReconnect();
  });
  return connecting;
}

function eventName(tenantSlug) {
  return `queue:${tenantSlug}`;
}

function subscribe(tenantSlug, handler, options = {}) {
  const name = eventName(tenantSlug);
  const locationId = options.locationId ? String(options.locationId) : null;
  const listener = (payload, eventOptions = {}) => {
    const eventLocationId = eventOptions.locationId ? String(eventOptions.locationId) : null;
    if (locationId && eventLocationId && locationId !== eventLocationId) {
      return;
    }
    handler(payload);
  };
  emitter.on(name, listener);
  subscriptions += 1;
  void connectListener();

  let active = true;
  return () => {
    if (!active) return;
    active = false;
    emitter.off(name, listener);
    subscriptions -= 1;
    if (!subscriptions) {
      if (retryTimer) clearTimeout(retryTimer);
      retryTimer = null;
      const client = listenerClient;
      if (client) {
        listenerClient = null;
        client.removeAllListeners("notification");
        client.removeAllListeners("error");
        client.removeAllListeners("end");
        void client.query(`UNLISTEN ${channel}`).catch(() => {}).finally(() => client.release());
      }
    }
  };
}

function publish(tenantSlug, payload, options = {}) {
  emitter.emit(eventName(tenantSlug), payload, options);
  if (!crossProcessEnabled()) return;
  const locationId = options.locationId == null ? null : String(options.locationId);
  if (!validScope(tenantSlug, locationId)) return;
  const hint = JSON.stringify({ tenantSlug, locationId, origin });
  void pool.query("SELECT pg_notify($1,$2)", [channel, hint])
    .catch(() => console.warn("[queue-invalidation-notify-failed]"));
}

module.exports = {
  subscribe,
  publish
};
