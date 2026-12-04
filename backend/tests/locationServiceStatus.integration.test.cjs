const test = require("node:test");
const assert = require("node:assert/strict");
const { Pool } = require("pg");
const { randomBytes } = require("node:crypto");
const { loadModuleWithMocks } = require("./helpers/loadModuleWithMocks.cjs");
const ledger = require("../src/repositories/resourceLedger");
const mappingRepo = require("../src/repositories/locationServices");
const locationRepo = require("../src/repositories/storeLocations");
const cutover = require("../src/services/serviceLocationCutover");

const databaseUrl = process.env.RESOURCE_LEDGER_TEST_DATABASE_URL;
test("status command is atomic, tenant-scoped and preserves mapping configuration", { skip: !databaseUrl }, async () => {
  const schema = `status_${randomBytes(6).toString("hex")}`;
  const admin = new Pool({ connectionString: databaseUrl });
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = new Pool({ connectionString: databaseUrl, options: `-c search_path=${schema}` });
  try {
    await pool.query(`
      CREATE TABLE tenants (id bigint PRIMARY KEY);
      CREATE TABLE store_locations (
        id bigint PRIMARY KEY, tenant_id bigint NOT NULL REFERENCES tenants(id), slug text NOT NULL, is_active boolean NOT NULL DEFAULT true,
        queue_join_id text, queue_board_id text, queue_board_public boolean, name text, image_url text,
        address_line1 text, address_line2 text, city text, province text, postal_code text, country text,
        contact_email text, contact_phone text, timezone text, payment_method_label text, payment_bank_name text,
        payment_account_display_name text, payment_account_identifier_display text, payment_qr_image_url text, payment_qr_active boolean,
        queue_lifecycle_mode text, queue_type text, customer_self_check_in_enabled boolean, service_timing_enabled boolean,
        is_primary boolean, created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now());
      CREATE TABLE vendor_services (id bigint PRIMARY KEY, tenant_id bigint NOT NULL REFERENCES tenants(id), slug text NOT NULL, is_active boolean NOT NULL);
      CREATE TABLE location_services (
        id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, tenant_id bigint NOT NULL REFERENCES tenants(id), location_id bigint NOT NULL REFERENCES store_locations(id), service_id bigint NOT NULL REFERENCES vendor_services(id),
        capacity integer NOT NULL DEFAULT 1, is_active boolean NOT NULL DEFAULT true, sort_order integer NOT NULL DEFAULT 0, price_amount_cents integer, price_display text,
        group_funded_enabled boolean DEFAULT false, group_funded_min_required_contributors integer, group_funded_max_required_contributors integer, group_funded_default_required_contributors integer,
        group_funded_min_contribution_amount_cents integer, group_funded_max_contribution_amount_cents integer, group_funded_min_deadline_hours integer, group_funded_max_deadline_days integer,
        group_funded_allow_public_campaigns boolean DEFAULT false, created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now(), UNIQUE(location_id,service_id));
      CREATE TABLE resource_ledger_scopes (tenant_id bigint NOT NULL, location_id bigint NOT NULL, revision bigint NOT NULL DEFAULT 0, PRIMARY KEY(tenant_id,location_id));
      INSERT INTO tenants VALUES (1), (2);
      INSERT INTO store_locations(id,tenant_id,slug) VALUES (10,1,'main'), (11,1,'other'), (12,1,'new'), (20,2,'foreign');
      INSERT INTO vendor_services VALUES (2,1,'cut',false), (3,2,'foreign',true);
      INSERT INTO location_services(tenant_id,location_id,service_id,capacity,is_active,sort_order,price_amount_cents,price_display,group_funded_enabled)
      VALUES (1,10,2,7,true,8,4200,'special',true), (1,11,2,4,true,3,5000,'other',false);
    `);
    let authorized = true;
    const serviceRepo = { updateService: async (id, changes, { client }) => {
      const result = await client.query("UPDATE vendor_services SET is_active=$2 WHERE id=$1 RETURNING id::text, is_active", [id, changes.isActive]);
      return { _id: result.rows[0].id, isActive: result.rows[0].is_active };
    } };
    const command = loadModuleWithMocks(require.resolve("../src/services/locationServiceStatusService"), {
      "./serviceDeactivationService": { withCatalogService: (tenant, slug, actorUserId, callback) => ledger.withTenantCatalogTransaction({
        pool, tenantId: tenant._id, actorUserId, authorize: async () => authorized
      }, async (client, branchIds) => {
        const result = await client.query("SELECT id::text,is_active FROM vendor_services WHERE tenant_id=$1 AND slug=$2 FOR UPDATE", [tenant._id, slug]);
        if (!result.rows[0]) throw Object.assign(Error("Service not found"), { statusCode: 404 });
        return callback(client, branchIds, { _id: result.rows[0].id, isActive: result.rows[0].is_active });
      }) },
      "./entitlementAdmissionService": { admit: async () => ({ allowed: true }) },
      "./entitlementResolver": { resolveTenantPolicy: async () => ({}), assertFeature: () => {} },
      "../repositories/vendorServices": serviceRepo,
      "../repositories/storeLocations": locationRepo,
      "../repositories/locationServices": mappingRepo,
      "../repositories/resourceLedger": ledger
    });
    const run = (changes, extra = {}) => command.setLocationServiceStatuses({ _id: "1" }, "cut", changes, { actorUserId: "5", catalogMode: "booking", ...extra });
    await assert.rejects(run([{ locationSlug: "main", isActive: true }, { locationSlug: "MAIN", isActive: false }], { reactivateLegacy: true }), { statusCode: 400, code: "LOCATION_SERVICE_STATUS_INVALID" });
    assert.equal((await pool.query("SELECT is_active FROM vendor_services WHERE id=2")).rows[0].is_active, false, "duplicate resolved locations must fail before legacy normalization");
    assert.equal((await pool.query("SELECT bool_and(is_active) AS active FROM location_services WHERE service_id=2")).rows[0].active, true);
    assert.equal((await pool.query("SELECT count(*)::int AS count FROM resource_ledger_scopes")).rows[0].count, 0, "rejected changes must not advance revisions");
    await assert.rejects(run([{ locationSlug: "main", isActive: true }]), { code: "LEGACY_SERVICE_REACTIVATION_REQUIRED" });
    await assert.rejects(run([{ locationSlug: "main", isActive: true }, { locationSlug: "foreign", isActive: true }], { reactivateLegacy: true }), { statusCode: 404 });
    let rows = (await pool.query("SELECT is_active FROM vendor_services WHERE id=2")).rows;
    assert.equal(rows[0].is_active, false, "failed batch must not reactivate the global service");
    await pool.query(`CREATE FUNCTION reject_enable() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW.location_id=10 AND NEW.is_active THEN RAISE EXCEPTION 'forced failure'; END IF; RETURN NEW; END $$;
      CREATE TRIGGER reject_enable BEFORE UPDATE ON location_services FOR EACH ROW EXECUTE FUNCTION reject_enable();`);
    await assert.rejects(run([{ locationSlug: "main", isActive: true }], { reactivateLegacy: true }), /forced failure/);
    assert.equal((await pool.query("SELECT is_active FROM vendor_services WHERE id=2")).rows[0].is_active, false);
    assert.equal((await pool.query("SELECT bool_and(is_active) AS active FROM location_services WHERE service_id=2")).rows[0].active, true, "normalization must roll back with a failed write");
    await pool.query("DROP TRIGGER reject_enable ON location_services");
    authorized = false;
    await assert.rejects(run([{ locationSlug: "main", isActive: true }], { reactivateLegacy: true }), { statusCode: 403 });
    authorized = true;
    await run([{ locationSlug: "main", isActive: true }], { reactivateLegacy: true });
    rows = (await pool.query("SELECT location_id::text,is_active,capacity,price_amount_cents,price_display,group_funded_enabled FROM location_services WHERE service_id=2 ORDER BY location_id")).rows;
    assert.deepEqual(rows, [
      { location_id: "10", is_active: true, capacity: 7, price_amount_cents: 4200, price_display: "special", group_funded_enabled: true },
      { location_id: "11", is_active: false, capacity: 4, price_amount_cents: 5000, price_display: "other", group_funded_enabled: false }
    ]);
    await Promise.all([run([{ locationSlug: "main", isActive: false }]), run([{ locationSlug: "new", isActive: true }])]);
    rows = (await pool.query("SELECT location_id::text,is_active FROM location_services WHERE service_id=2 ORDER BY location_id")).rows;
    assert.deepEqual(rows, [{ location_id: "10", is_active: false }, { location_id: "11", is_active: false }, { location_id: "12", is_active: true }]);
    assert.equal((await pool.query("SELECT count(*)::int AS count FROM resource_ledger_scopes WHERE tenant_id=1 AND revision>0")).rows[0].count, 3);
    await pool.query("UPDATE vendor_services SET is_active=false WHERE id=2");
    await Promise.all([
      run([{ locationSlug: "main", isActive: true }], { reactivateLegacy: true }),
      run([{ locationSlug: "other", isActive: true }], { reactivateLegacy: true })
    ]);
    rows = (await pool.query("SELECT location_id::text,is_active FROM location_services WHERE service_id=2 ORDER BY location_id")).rows;
    assert.deepEqual(rows, [{ location_id: "10", is_active: true }, { location_id: "11", is_active: true }, { location_id: "12", is_active: false }], "concurrent explicit enables must not re-expose a third location");
    const expected = { isActive: true, locations: [{ locationSlug: "main", isActive: true }] };
    await run([{ locationSlug: "main", isActive: false }], { expected });
    await assert.rejects(run([{ locationSlug: "main", isActive: true }], { expected }), { code: "SERVICE_AVAILABILITY_CONFLICT" });
    assert.equal((await pool.query("SELECT is_active FROM location_services WHERE location_id=10 AND service_id=2")).rows[0].is_active, false, "stale status writes cannot overwrite the committed change");
    const client = await pool.connect();
    try {
      const tenant = { _id: "1" }, service = { _id: "2", isActive: true };
      const snapshot = { isActive: true, locations: [{ locationSlug: "main", isActive: false }, { locationSlug: "other", isActive: true }] };
      const body = { locationServices: [{ locationSlug: "main", isActive: true }, { locationSlug: "other", isActive: true }] };
      assert.equal(await cutover.checkManagedStatus(client, tenant, service, snapshot, body), false);
      await assert.rejects(cutover.checkLegacyStatus(client, tenant, service, { isActive: true, locationServices: body.locationServices }), { code: "SERVICE_AVAILABILITY_CONFLICT" });
      await cutover.checkLegacyStatus(client, tenant, service, { isActive: true, locationServices: snapshot.locations });
      await pool.query("UPDATE location_services SET is_active=false WHERE location_id=11 AND service_id=2");
      await assert.rejects(cutover.checkManagedStatus(client, tenant, service, snapshot, body), { code: "SERVICE_AVAILABILITY_CONFLICT" });
    } finally { client.release(); }
    await pool.query("ALTER TABLE vendor_services ADD COLUMN name text DEFAULT 'before'");
    const editor = loadModuleWithMocks(require.resolve("../src/services/serviceDeactivationService"), {
      "../config/db": { pool },
      "./entitlementAdmissionService": { admit: async () => ({ allowed: true }) },
      "./vendorQueueTransactionService": { readAuthorizedVendorQueueActor: async () => ({}) },
      "../repositories/vendorServices": {
        findServiceByTenantAndSlug: async (tenant, slug, { client }) => {
          const row = (await client.query("SELECT id::text,is_active FROM vendor_services WHERE tenant_id=$1 AND slug=$2 FOR UPDATE", [tenant, slug])).rows[0];
          return row && { _id: row.id, isActive: row.is_active };
        },
        updateService: async (id, data, { client }) => {
          await client.query("UPDATE vendor_services SET is_active=$2,name=$3 WHERE id=$1", [id, data.isActive, data.name]);
          return { _id: id, isActive: data.isActive };
        }
      },
      "../repositories/locationServices": { ...mappingRepo, upsertLocationService: async (mapping, { client }) => {
        await client.query("UPDATE location_services SET is_active=$1 WHERE location_id=$2 AND service_id=$3", [mapping.isActive, mapping.locationId, mapping.serviceId]);
      } },
      "../routes/vendorRouteHelpers": {
        normalizeServicePayload: body => ({ name: body.name, isActive: body.isActive }),
        normalizeLocationServicesPayload: async (body, service, tenant, { client }) => Promise.all(body.locationServices.map(async item => ({
          locationId: (await locationRepo.findLocationByTenantAndSlug(tenant._id, item.locationSlug, { client }))._id, isActive: item.isActive
        })))
      }
    });
    const editExpected = { isActive: true, locations: [{ locationSlug: "main", isActive: false }, { locationSlug: "other", isActive: false }] };
    const editBody = { name: "after", locationServices: [{ locationSlug: "main", isActive: true }, { locationSlug: "other", isActive: true }] };
    await pool.query(`CREATE FUNCTION reject_editor() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.location_id=11 AND NEW.is_active THEN RAISE EXCEPTION 'editor failure'; END IF; RETURN NEW; END $$;
      CREATE TRIGGER reject_editor BEFORE UPDATE ON location_services FOR EACH ROW EXECUTE FUNCTION reject_editor();`);
    await assert.rejects(editor.updateLocationManagedVendorService({ _id: "1" }, "cut", editBody, editExpected, { actorUserId: "5" }), /editor failure/);
    assert.equal((await pool.query("SELECT name FROM vendor_services WHERE id=2")).rows[0].name, "before");
    assert.equal((await pool.query("SELECT bool_or(is_active) AS active FROM location_services WHERE location_id IN (10,11) AND service_id=2")).rows[0].active, false, "failed editor save rolls back all fields and locations");
    await pool.query("DROP TRIGGER reject_editor ON location_services");
    await editor.updateLocationManagedVendorService({ _id: "1" }, "cut", editBody, editExpected, { actorUserId: "5" });
    await assert.rejects(editor.updateLocationManagedVendorService({ _id: "1" }, "cut", editBody, editExpected, { actorUserId: "5" }), { code: "SERVICE_AVAILABILITY_CONFLICT" });
  } finally {
    await pool.end();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  }
});
