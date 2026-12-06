"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { createSandboxIdentityProjection } = require("../src/repositories/sandboxIdentityProjection");
const key = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
const project = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";
const identity = { id: key, projectId: project, createdByUserId: "123", environment: "sandbox", scopes: ["queues:read"], rawKey: "never-copy" };
function fixture(options = {}) {
  const calls = [];
  let released = false;
  const client = { query: async (sql, params) => { calls.push({ sql, params }); if (sql.includes("INSERT INTO sandbox_authorization_projection")) return { rows: options.conflict ? [] : [{ key_id: key }] }; return { rows: [] }; }, release: () => { released = true; } };
  return { calls, client, get released() { return released; } };
}
test("atomically stores non-secret sandbox project, actor and key identities", async () => {
  const f = fixture();
  await createSandboxIdentityProjection({ connect: async () => f.client })(identity);
  assert.equal(f.calls[0].sql, "BEGIN");
  assert.equal(f.calls.at(-1).sql, "COMMIT");
  assert.deepEqual(f.calls[1].params, [project]);
  assert.deepEqual(f.calls[2].params, ["123"]);
  assert.deepEqual(f.calls[3].params, [key, project, "123"]);
  assert.ok(!JSON.stringify(f.calls).includes("never-copy"));
  assert.equal(f.released, true);
});
test("rejects invalid environment, IDs and out-of-range actor before connecting", async () => {
  let calls = 0;
  const save = createSandboxIdentityProjection({ connect: async () => { calls++; return fixture().client; } });
  for (const patch of [{ environment: "production" }, { id: "bad" }, { projectId: "bad" }, { createdByUserId: "0" }, { createdByUserId: "9223372036854775808" }]) await assert.rejects(save({ ...identity, ...patch }), /projection failed/);
  assert.equal(calls, 0);
});
test("rolls back all namespace writes on conflicting key mapping", async () => {
  const f = fixture({ conflict: true });
  await assert.rejects(createSandboxIdentityProjection({ connect: async () => f.client })(identity), /projection failed/);
  assert.equal(f.calls.at(-1).sql, "ROLLBACK");
  assert.equal(f.released, true);
});
test("sanitizes database failures", async () => {
  await assert.rejects(createSandboxIdentityProjection({ connect: async () => { throw new Error("never-copy"); } })(identity), (error) => !error.message.includes("never-copy"));
});

test("discards pooled connection when rollback fails or commit outcome is uncertain", async () => {
  for (const failure of ["BEGIN", "ROLLBACK", "COMMIT"]) {
    let releasedWith;
    const client = { query: async (sql) => {
      if (sql === failure) throw new Error("sensitive failure");
      if (sql.includes("INSERT INTO sandbox_authorization_projection")) return { rows: failure === "ROLLBACK" ? [] : [{ key_id: key }] };
      return { rows: [] };
    }, release: (error) => { releasedWith = error; } };
    await assert.rejects(createSandboxIdentityProjection({ connect: async () => client })(identity), (error) => !error.message.includes("sensitive"));
    assert.ok(releasedWith instanceof Error);
  }
});

test("release failure is sanitized and fails closed", async () => {
  const f = fixture();
  f.client.release = () => { throw new Error("never-copy"); };
  await assert.rejects(createSandboxIdentityProjection({ connect: async () => f.client })(identity), (error) => !error.message.includes("never-copy"));
});
