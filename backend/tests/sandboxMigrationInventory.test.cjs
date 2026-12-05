"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { createSandboxMigrationInventory } = require("../src/services/sandboxMigrationInventory");
const counts = { profiles: "1", tickets: "2", ticket_events: "3", operations: "4", webhook_registrations: "5", rate_limits: "6", keys: "7", test_accounts: "8", daily_allowances: "9" };
function makeClient(options = {}) {
  const calls = [];
  let closed = false;
  return { calls, get closed() { return closed; }, connect: async () => {}, end: async () => { closed = true; }, query: async (sql) => { calls.push(sql); if (sql.startsWith("SELECT pg_is_in_recovery")) return { rows: [{ is_replica: !!options.replica }] }; if (sql.startsWith("SELECT\n")) return { rows: [options.invalid ? { ...counts, keys: "-1" } : counts] }; return { rows: [] }; } };
}
test("returns only non-sensitive sandbox counts from a read-only repeatable snapshot", async () => {
  const client = makeClient();
  const result = await createSandboxMigrationInventory({ createClient: () => client })();
  assert.equal(result.profiles, 1);
  assert.equal(result.daily_allowances, 9);
  assert.equal(Object.keys(result).length, 9);
  assert.match(client.calls[0], /REPEATABLE READ READ ONLY/);
  assert.equal(client.calls.at(-1), "COMMIT");
  assert.equal(client.closed, true);
});
test("rejects replica, invalid counts, unavailable clients and reuse without leaking errors", async () => {
  for (const options of [{ replica: true }, { invalid: true }]) {
    const client = makeClient(options);
    await assert.rejects(createSandboxMigrationInventory({ createClient: () => client })(), /unavailable/);
    assert.ok(client.calls.includes("ROLLBACK"));
    assert.equal(client.closed, true);
  }
  const client = makeClient();
  const inventory = createSandboxMigrationInventory({ createClient: () => client });
  await inventory();
  await assert.rejects(inventory(), /unavailable/);
  await assert.rejects(createSandboxMigrationInventory({ createClient: () => { throw new Error("private-secret"); } })(), (error) => !error.message.includes("private-secret"));
});
