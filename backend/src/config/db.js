const { Pool } = require("pg");
const env = require("./env");
const { createDatabasePoolConfig } = require("./databaseSsl");
const { isSandboxVerifiedPool } = require("../services/sandboxVerifiedPool");
const isolatedSandbox = process.env.SANDBOX_ISOLATED_RUNTIME === "true";

let activePool;

function getPool() {
  if (!activePool) {
    if (isolatedSandbox) throw new Error("Sandbox database is not bound.");
    activePool = new Pool(createDatabasePoolConfig({
      connectionString: env.databaseUrl,
      enabled: env.databaseSsl,
      ca: env.databaseSslCa,
      caFile: env.databaseSslCaFile
    }));
  }

  return activePool;
}

if (!isolatedSandbox) getPool();

function bindSandboxPool(pool) {
  if (!isolatedSandbox || activePool || !isSandboxVerifiedPool(pool)) throw new Error("Sandbox database binding refused.");
  activePool = pool;
}

async function connectDb() {
  const nextPool = getPool();
  await nextPool.query("SELECT 1");
  return nextPool;
}

async function withTransaction(callback) {
  const client = await getPool().connect();

  try {
    await client.query("BEGIN");
    const result = await callback(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

module.exports = {
  connectDb,
  withTransaction,
  bindSandboxPool,
  get pool() { return getPool(); },
  default: {
    connectDb,
    withTransaction,
    get pool() { return getPool(); }
  }
};
