require("tsx/cjs");
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const { createHash, randomUUID } = require("node:crypto");

const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=",
  "base64",
);

test("a guarded Customer upload becomes readable only after its booking records the proof", async (t) => {
  const databaseName = `getprio_local_pool_demo_surfaces_core_test_${randomUUID().replaceAll("-", "")}`;
  const keys = ["NODE_ENV", "LOCAL_API_PROFILE", "LOCAL_API_ORIGIN", "LOCAL_IMAGE_STORAGE_ENABLED",
    "LOCAL_CUSTOMER_PROOF_STORAGE_ENABLED", "LOCAL_VENDOR_MEDIA_STORAGE_ENABLED", "LOCAL_POOL_DEMO_ENABLED",
    "DATABASE_URL", "SERVER_URL"];
  const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  const booking = { _id: "42", tenantId: "7", locationId: "19", customerUserId: "23" };
  const state = { databaseName, serverAddress: "127.0.0.1", associatedObjectKey: null };
  const pool = {
    async connect() {
      return {
        async query(sql, values = []) {
          if (["BEGIN READ ONLY", "COMMIT", "ROLLBACK"].includes(sql)) return { rows: [] };
          if (sql.includes("current_database()")) return { rows: [{ database_name: state.databaseName,
            server_address: state.serverAddress, server_port: "55491" }] };
          if (sql.includes("customer_user_id=$4")) {
            const matches = values[0] === booking._id && values[1] === booking.tenantId
              && values[2] === booking.locationId && values[3] === booking.customerUserId;
            return { rows: matches ? [{ tenant_id: booking.tenantId, location_id: booking.locationId,
              customer_user_id: booking.customerUserId, payment_proof_object_key: state.associatedObjectKey }] : [] };
          }
          if (sql.includes("SELECT payment_proof_object_key FROM bookings")) {
            const matches = values[0] === booking._id && values[1] === booking.tenantId
              && values[2] === booking.locationId;
            return { rows: matches ? [{ payment_proof_object_key: state.associatedObjectKey }] : [] };
          }
          throw new Error(`Unexpected proof storage query: ${sql.slice(0, 40)}`);
        },
        release() {},
      };
    },
  };

  const dbModulePath = require.resolve("../src/config/db");
  const platformModulePath = require.resolve("../src/repositories/platform");
  const policyModulePath = require.resolve("../src/services/imageUploadPolicy");
  const storageModulePath = require.resolve("../src/services/localImageStorage");
  const serviceModulePath = require.resolve("../src/services/paymentProofStorageService");
  const priorDb = require.cache[dbModulePath];
  const priorPlatform = require.cache[platformModulePath];
  const priorPolicy = require.cache[policyModulePath];
  const priorStorage = require.cache[storageModulePath];
  const priorService = require.cache[serviceModulePath];
  let root;
  t.after(async () => {
    if (root) await fs.rm(root, { recursive: true, force: true });
    if (priorDb) require.cache[dbModulePath] = priorDb;
    else delete require.cache[dbModulePath];
    if (priorPlatform) require.cache[platformModulePath] = priorPlatform;
    else delete require.cache[platformModulePath];
    if (priorPolicy) require.cache[policyModulePath] = priorPolicy;
    else delete require.cache[policyModulePath];
    if (priorStorage) require.cache[storageModulePath] = priorStorage;
    else delete require.cache[storageModulePath];
    if (priorService) require.cache[serviceModulePath] = priorService;
    else delete require.cache[serviceModulePath];
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  require.cache[dbModulePath] = { id: dbModulePath, filename: dbModulePath, loaded: true, exports: { pool } };
  require.cache[platformModulePath] = { id: platformModulePath, filename: platformModulePath,
    loaded: true, exports: { getImageUploadLimitKb: async () => 200 } };
  delete require.cache[policyModulePath];
  delete require.cache[storageModulePath];
  delete require.cache[serviceModulePath];

  Object.assign(process.env, {
    NODE_ENV: "test", LOCAL_API_PROFILE: "core", LOCAL_API_ORIGIN: "http://127.0.0.1:5095",
    LOCAL_IMAGE_STORAGE_ENABLED: "1", LOCAL_CUSTOMER_PROOF_STORAGE_ENABLED: "1",
    DATABASE_URL: `postgres://local:local@127.0.0.1:55491/${databaseName}`,
    SERVER_URL: "http://127.0.0.1:5095",
  });
  delete process.env.LOCAL_POOL_DEMO_ENABLED;
  delete process.env.LOCAL_VENDOR_MEDIA_STORAGE_ENABLED;

  const { createLocalImageStorage, localCustomerProofStorageConfiguration } = require("../src/services/localImageStorage");
  root = require("../src/services/localImageStorage").rootForCustomerProof(databaseName);
  await assert.rejects(fs.lstat(root), { code: "ENOENT" });
  const service = require("../src/services/paymentProofStorageService");
  const upload = await service.uploadBinary({ booking,
    body: { fileName: "receipt.png", contentType: "image/png" }, fileBuffer: png });
  const objectKey = upload.proof.objectKey;
  const id = createHash("sha256").update(objectKey).digest("hex").slice(0, 48);
  const metadata = JSON.parse(await fs.readFile(path.join(root, `${id}.json`), "utf8"));
  assert.equal(metadata.storage, "customer-payment-proof");
  assert.equal(metadata.visibility, "private");
  assert.equal(metadata.customerUserId, booking.customerUserId);
  assert.equal(metadata.objectKey, objectKey);
  assert.equal((await fs.stat(path.join(root, `${id}.image`))).mode & 0o777, 0o600);
  assert.equal((await fs.stat(path.join(root, `${id}.json`))).mode & 0o777, 0o600);
  assert.equal((await fs.stat(root)).mode & 0o777, 0o700);

  const writer = createLocalImageStorage({ pool, assertSize: async () => {} });
  const candidate = { booking, objectKey: `payment-proofs/tenants/7/bookings/42/${Date.now()}-aaaaaaaaaaaaaaaaaaaa.png`,
    contentType: "image/png", body: png };
  await assert.rejects(writer.storeCustomerProof({ ...candidate, booking: { ...booking, tenantId: "8" } }), { statusCode: 503 });
  await assert.rejects(writer.storeCustomerProof({ ...candidate, booking: { ...booking, customerUserId: "24" } }), { statusCode: 503 });
  await assert.rejects(writer.storeCustomerProof({ ...candidate, objectKey: candidate.objectKey.replace("bookings/42", "bookings/43") }), { statusCode: 503 });
  state.databaseName = `${databaseName}_other`;
  await assert.rejects(writer.storeCustomerProof(candidate), { statusCode: 503 });
  state.databaseName = databaseName;
  state.serverAddress = "10.0.0.4";
  await assert.rejects(writer.storeCustomerProof(candidate), { statusCode: 503 });
  state.serverAddress = "127.0.0.1";
  assert.equal(localCustomerProofStorageConfiguration({ ...process.env, LOCAL_API_ORIGIN: "http://127.0.0.1:5091" }), null);
  assert.equal(localCustomerProofStorageConfiguration({ ...process.env, LOCAL_CUSTOMER_PROOF_STORAGE_ENABLED: "0" }), null);
  assert.equal(localCustomerProofStorageConfiguration({ ...process.env, LOCAL_API_PROFILE: "sandbox" }), null);
  assert.equal(localCustomerProofStorageConfiguration({ ...process.env, NODE_ENV: "production" }), null);
  process.env.LOCAL_CUSTOMER_PROOF_STORAGE_ENABLED = "0";
  assert.equal(await writer.storeCustomerProof(candidate), null);
  process.env.LOCAL_CUSTOMER_PROOF_STORAGE_ENABLED = "1";

  // Submission persists the returned key; the reader must reject before that association exists.
  Object.assign(process.env, { LOCAL_API_ORIGIN: "http://127.0.0.1:5091",
    LOCAL_VENDOR_MEDIA_STORAGE_ENABLED: "1", SERVER_URL: "http://127.0.0.1:5091" });
  const reader = createLocalImageStorage({ pool, assertSize: async () => {} });
  await assert.rejects(reader.proofAccess({ ...booking, paymentProofObjectKey: objectKey }), { statusCode: 404 });
  state.associatedObjectKey = objectKey;
  const url = new URL(await reader.proofAccess({ ...booking, paymentProofObjectKey: objectKey }));
  assert.equal(url.origin, "http://127.0.0.1:5091");
  const image = await reader.read(id, { expires: url.searchParams.get("expires"), signature: url.searchParams.get("signature") });
  assert.deepEqual(image.body, png);
  await assert.rejects(reader.proofAccess({ ...booking, tenantId: "8", paymentProofObjectKey: objectKey }), { statusCode: 404 });
  await assert.rejects(reader.proofAccess({ ...booking, customerUserId: "24", paymentProofObjectKey: objectKey }), { statusCode: 404 });
  state.associatedObjectKey = "payment-proofs/other";
  await assert.rejects(reader.proofAccess({ ...booking, paymentProofObjectKey: objectKey }), { statusCode: 404 });
});
