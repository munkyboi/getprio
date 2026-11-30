require("tsx/cjs");
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const {
  createLocalImageStorage,
  localImageStorageEnabled,
  localVendorMediaStorageConfiguration,
  rootFor,
} = require("../src/services/localImageStorage");

const databaseName = `getprio_local_pool_demo_surfaces_core_${process.pid}_image_test`;
const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=",
  "base64",
);

test("vendor media local storage is gated to loopback core and persists preview bytes", async (t) => {
  const keys = [
    "NODE_ENV", "LOCAL_API_PROFILE", "LOCAL_API_ORIGIN", "DATABASE_URL",
    "LOCAL_IMAGE_STORAGE_ENABLED", "LOCAL_VENDOR_MEDIA_STORAGE_ENABLED",
  ];
  const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  const root = rootFor(databaseName);
  let rootExisted = true;
  try { await fs.lstat(root); } catch (error) { if (error.code === "ENOENT") rootExisted = false; else throw error; }
  assert.equal(rootExisted, false, "test root must be isolated before it creates files");
  t.after(async () => {
    await fs.rm(root, { recursive: true, force: true });
    for (const key of keys) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  });
  Object.assign(process.env, {
    NODE_ENV: "development",
    LOCAL_API_PROFILE: "core",
    LOCAL_API_ORIGIN: "http://127.0.0.1:5091",
    DATABASE_URL: `postgres://local:local@127.0.0.1:55491/${databaseName}`,
    LOCAL_IMAGE_STORAGE_ENABLED: "1",
    LOCAL_VENDOR_MEDIA_STORAGE_ENABLED: "1",
  });

  assert.deepEqual(localVendorMediaStorageConfiguration(), {
    databaseName,
    publicOrigin: "http://127.0.0.1:5091",
  });
  assert.equal(localImageStorageEnabled(), true, "vendor-media configuration must enable the local image route without pool-demo mode");
  assert.equal(localVendorMediaStorageConfiguration({ ...process.env, NODE_ENV: "production" }), null);
  assert.equal(localVendorMediaStorageConfiguration({ ...process.env, LOCAL_API_ORIGIN: "https://vendor.example" }), null);
  assert.equal(localVendorMediaStorageConfiguration({ ...process.env, LOCAL_API_PROFILE: "sandbox" }), null);
  assert.equal(localVendorMediaStorageConfiguration({ ...process.env, LOCAL_VENDOR_MEDIA_STORAGE_ENABLED: "0" }), null);

  const pool = {
    async connect() {
      return {
        async query(sql, params = []) {
          if (sql.includes("FROM tenants t")) {
            const tenantId = String(params[0]);
            if (tenantId !== "9") return { rows: [] };
            if (params[1] == null) return { rows: [{ tenant_id: "9", location_id: null }] };
            if (String(params[1]) === "11" && (params[2] == null || params[2] === "main")) {
              return { rows: [{ tenant_id: "9", location_id: "11" }] };
            }
            if (sql.includes("SELECT t.id FROM tenants")) return { rows: [] };
          }
          return { rows: [] };
        },
        release() {},
      };
    },
  };
  const storage = createLocalImageStorage({ pool, assertSize: async () => {} });
  const asset = await storage.storeVendorMedia({
    tenant: { _id: "9" },
    location: { _id: "11", slug: "main" },
    contentType: "image/png",
    body: png,
  });
  assert.match(asset.publicUrl, /^http:\/\/127\.0\.0\.1:5091\/api\/local-image-assets\/[a-f0-9]{48}$/u);
  const id = asset.publicUrl.split("/").at(-1);
  assert.deepEqual((await storage.read(id)).body, png);
  assert.equal((await fs.stat(root)).mode & 0o777, 0o700);
  assert.equal((await fs.stat(`${root}/${id}.image`)).mode & 0o777, 0o600);
  assert.equal((await fs.stat(`${root}/${id}.json`)).mode & 0o777, 0o600);
  await assert.rejects(storage.storeVendorMedia({
    tenant: { _id: "9" },
    location: { _id: "99", slug: "elsewhere" },
    contentType: "image/png",
    body: png,
  }), { statusCode: 503 });
  await assert.rejects(storage.storeVendorMedia({
    tenant: { _id: "9" },
    location: { slug: "unresolved" },
    contentType: "image/png",
    body: png,
  }), { statusCode: 503 });
});
