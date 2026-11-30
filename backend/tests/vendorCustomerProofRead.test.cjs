require("tsx/cjs");
const test = require("node:test");
const assert = require("node:assert/strict");
const { createHash, randomUUID } = require("node:crypto");
const fs = require("node:fs/promises");
const path = require("node:path");
const {
  createLocalImageStorage,
  localCustomerProofReadConfiguration,
  rootForCustomerProof,
} = require("../src/services/localImageStorage");

const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=",
  "base64",
);

function localEnvironment(databaseName) {
  return {
    NODE_ENV: "development",
    LOCAL_API_PROFILE: "core",
    LOCAL_API_ORIGIN: "http://127.0.0.1:5091",
    LOCAL_IMAGE_STORAGE_ENABLED: "1",
    LOCAL_VENDOR_MEDIA_STORAGE_ENABLED: "1",
    DATABASE_URL: `postgres://local:local@127.0.0.1:55491/${databaseName}`,
    SERVER_URL: "http://127.0.0.1:5091",
  };
}

function proofPool({ databaseName, databaseIdentity, associationMatches = true }) {
  return {
    async connect() {
      return {
        async query(sql, values = []) {
          if (["BEGIN READ ONLY", "COMMIT", "ROLLBACK"].includes(sql)) return { rows: [] };
          if (sql.includes("current_database()")) {
            return {
              rows: [{
                database_name: databaseIdentity?.databaseName ?? databaseName,
                server_address: databaseIdentity?.serverAddress ?? "127.0.0.1",
                server_port: databaseIdentity?.serverPort ?? "55491",
              }],
            };
          }
          if (sql.includes("customer_user_id=$4")) {
            const matches = associationMatches
              && values[0] === "42"
              && values[1] === "7"
              && values[2] === "19"
              && values[3] === "23";
            return {
              rows: matches
                ? [{ tenant_id: "7", location_id: "19", customer_user_id: "23", payment_proof_object_key: "proof/test-object" }]
                : [],
            };
          }
          if (sql.includes("SELECT payment_proof_object_key FROM bookings")) {
            const matches = associationMatches
              && values[0] === "42"
              && values[1] === "7"
              && values[2] === "19";
            return { rows: matches ? [{ payment_proof_object_key: "proof/test-object" }] : [] };
          }
          throw new Error("Unexpected query in proof reader test");
        },
        release() {},
      };
    },
  };
}

test("Vendor proof reader accepts only the guarded 5095 private namespace", async (t) => {
  const databaseName = `getprio_local_pool_demo_surfaces_core_test_${randomUUID().replaceAll("-", "")}`;
  const envKeys = [
    "NODE_ENV",
    "LOCAL_API_PROFILE",
    "LOCAL_API_ORIGIN",
    "LOCAL_IMAGE_STORAGE_ENABLED",
    "LOCAL_VENDOR_MEDIA_STORAGE_ENABLED",
    "LOCAL_POOL_DEMO_ENABLED",
    "DATABASE_URL",
    "SERVER_URL",
  ];
  const previous = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));
  const root = rootForCustomerProof(databaseName);
  const objectKey = "proof/test-object";
  const id = createHash("sha256").update(objectKey).digest("hex").slice(0, 48);
  try {
    Object.assign(process.env, localEnvironment(databaseName));
    delete process.env.LOCAL_POOL_DEMO_ENABLED;
    await fs.mkdir(root, { mode: 0o700 });
    await fs.writeFile(path.join(root, `${id}.image`), png, { mode: 0o600, flag: "wx" });
    await fs.writeFile(path.join(root, `${id}.json`), JSON.stringify({
      id,
      storage: "customer-payment-proof",
      tenantId: "7",
      locationId: "19",
      customerUserId: "23",
      bookingId: "42",
      objectKey,
      visibility: "private",
      contentType: "image/png",
      sizeBytes: png.length,
      digest: createHash("sha256").update(png).digest("hex"),
    }), { mode: 0o600, flag: "wx" });

    const config = localCustomerProofReadConfiguration();
    assert.equal(config.databaseName, databaseName);
    assert.equal(config.publicOrigin, "http://127.0.0.1:5091");

    const storage = createLocalImageStorage({ pool: proofPool({ databaseName }), assertSize: async () => {} });
    const booking = {
      _id: "42",
      tenantId: "7",
      locationId: "19",
      customerUserId: "23",
      paymentProofObjectKey: objectKey,
    };
    const access = await storage.proofAccess(booking);
    const signedUrl = new URL(access);
    assert.equal(signedUrl.origin, "http://127.0.0.1:5091");
    assert.equal(signedUrl.pathname, `/api/local-image-assets/private/${id}`);
    assert.ok(Number(signedUrl.searchParams.get("expires")) <= Date.now() + 300000);
    const image = await storage.read(id, {
      expires: signedUrl.searchParams.get("expires"),
      signature: signedUrl.searchParams.get("signature"),
    });
    assert.deepEqual(image.body, png);
    assert.equal(image.contentType, "image/png");

    await t.test("rejects a mismatched booking association", async () => {
      const wrongAssociation = createLocalImageStorage({
        pool: proofPool({ databaseName, associationMatches: false }),
        assertSize: async () => {},
      });
      await assert.rejects(wrongAssociation.proofAccess(booking), { statusCode: 404 });
    });

    await t.test("rejects proof metadata that does not match the authorized booking", async () => {
      await assert.rejects(storage.proofAccess({ ...booking, tenantId: "8" }), { statusCode: 404 });
    });

    await t.test("rejects a database identity outside loopback core storage", async () => {
      const wrongDatabase = createLocalImageStorage({
        pool: proofPool({ databaseName, databaseIdentity: { serverAddress: "10.0.0.4" } }),
        assertSize: async () => {},
      });
      await assert.rejects(wrongDatabase.proofAccess(booking), { statusCode: 404 });
      const wrongName = createLocalImageStorage({
        pool: proofPool({ databaseName, databaseIdentity: { databaseName: `${databaseName}_other` } }),
        assertSize: async () => {},
      });
      await assert.rejects(wrongName.proofAccess(booking), { statusCode: 404 });
    });

    await t.test("rejects non-local, non-core, and non-5091 reader profiles", () => {
      assert.equal(localCustomerProofReadConfiguration({
        ...localEnvironment(databaseName), LOCAL_API_ORIGIN: "https://vendor.example",
      }), null);
      assert.equal(localCustomerProofReadConfiguration({
        ...localEnvironment(databaseName), LOCAL_API_PROFILE: "sandbox",
      }), null);
      assert.equal(localCustomerProofReadConfiguration({
        ...localEnvironment(databaseName),
        DATABASE_URL: `postgres://local:local@127.0.0.1:55492/${databaseName}`,
      }), null);
      assert.equal(localCustomerProofReadConfiguration({
        ...localEnvironment(databaseName), LOCAL_API_ORIGIN: "http://127.0.0.1:5095",
      }), null);
    });

    await t.test("rejects an expired signed capability", async () => {
      await assert.rejects(storage.read(id, {
        expires: String(Date.now() - 1000),
        signature: signedUrl.searchParams.get("signature"),
      }), { statusCode: 404 });
    });

    await t.test("rejects missing proof bytes", async () => {
      await fs.unlink(path.join(root, `${id}.image`));
      await assert.rejects(storage.proofAccess(booking), { statusCode: 404 });
    });
  } finally {
    await fs.rm(root, { recursive: true, force: true });
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});
