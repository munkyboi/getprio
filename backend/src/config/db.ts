import { Pool, type PoolClient } from "pg";
import env from "./env";
import { createDatabasePoolConfig } from "./databaseSsl";
import { isSandboxVerifiedPool } from "../services/sandboxVerifiedPool.js";
const isolatedSandbox = process.env.SANDBOX_ISOLATED_RUNTIME === "true";

type TransactionCallback<T> = (client: PoolClient) => Promise<T>;

let activePool: Pool | undefined;

function getPool(): Pool {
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

// In sandbox, the named export forwards to the bound wrapper; its object
// identity and instanceof do not match the underlying pool.
export const pool: Pool = isolatedSandbox
  ? new Proxy({} as Pool, {
      get(_target, property) {
        const bound = getPool();
        const value: unknown = Reflect.get(bound, property);
        return typeof value === "function" ? value.bind(bound) : value;
      }
    })
  : getPool();

export function bindSandboxPool(candidate: unknown): void {
  if (!isolatedSandbox || activePool || !isSandboxVerifiedPool(candidate)) throw new Error("Sandbox database binding refused.");
  activePool = candidate as Pool;
}

export async function connectDb(): Promise<Pool> {
  const nextPool = getPool();
  await nextPool.query("SELECT 1");
  return nextPool;
}

export async function withTransaction<T>(callback: TransactionCallback<T>): Promise<T> {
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

const db = {
  connectDb,
  withTransaction,
  get pool() { return getPool(); }
};

export default db;
