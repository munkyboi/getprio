const test = require("node:test");
const assert = require("node:assert/strict");
const { Client } = require("pg");
const url = process.env.EXPLORE_CATEGORY_TEST_DATABASE_URL;

test("public category union applies before vendor limit and respects search and visibility", { skip: !url }, async () => {
  const parsed = new URL(url);
  assert.equal(parsed.hostname, "127.0.0.1");
  assert.equal(parsed.pathname, "/getprio_explore_test");
  const client = new Client(url);
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query(`CREATE SCHEMA explore_category_test; SET LOCAL search_path TO explore_category_test;
      CREATE TABLE tenants(id BIGINT, name TEXT, slug TEXT, public_profile_display_name TEXT,
        public_profile_description TEXT, public_profile_category TEXT, public_profile_image_url TEXT,
        business_category_id BIGINT, is_active BOOLEAN, public_profile_enabled BOOLEAN, vendor_approval_status TEXT);
      CREATE TABLE business_category_aliases(category_id BIGINT, label_key TEXT);
      CREATE TABLE store_locations(id BIGINT, tenant_id BIGINT, name TEXT, slug TEXT, city TEXT, province TEXT,
        country TEXT, address_line1 TEXT, address_line2 TEXT, is_primary BOOLEAN, image_url TEXT, is_active BOOLEAN);
      CREATE TABLE store_hours(id BIGINT, location_id BIGINT, weekday INT, opens_at TIME, closes_at TIME, is_closed BOOLEAN);
      INSERT INTO tenants SELECT n, 'A vendor ' || lpad(n::text, 2, '0'), 'a-' || n, '', '', 'Other', '', NULL, true, true, 'approved' FROM generate_series(1,30) n;
      INSERT INTO tenants VALUES (31,'Z Dental','dental','','','  DeNtAl  ','',NULL,true,true,'approved'),
        (32,'Z Salon','salon','','','Salon','',NULL,true,true,'approved'),
        (33,'Z Hidden','hidden','','','Dental','',NULL,true,false,'approved'),
        (34,'Z Dental','dental-west','','','Dental','',NULL,true,true,'approved');`);
    const repo = require("../src/repositories/tenants");
    const unfiltered = await repo.listPublicVendorProfiles({ client });
    assert.equal(unfiltered.length, 24);
    assert.equal(unfiltered.some((vendor) => vendor.slug === "dental"), false);
    const union = await repo.listPublicVendorProfiles({ client, categories: ["dental", "salon"] });
    assert.deepEqual(union.map((vendor) => vendor.slug), ["dental", "dental-west", "salon"]);
    const search = await repo.listPublicVendorProfiles({ client, categories: ["dental", "salon"], search: "salon" });
    assert.deepEqual(search.map((vendor) => vendor.slug), ["salon"]);
    const firstPage = await repo.listPublicVendorProfiles({ client, categories: ["dental", "salon"], limit: 1, pageOffset: 0 });
    assert.deepEqual(firstPage.map(({ slug, _id }) => [slug, _id]), [["dental", "31"], ["dental-west", "34"]]);
    const secondPage = await repo.listPublicVendorProfiles({ client, categories: ["dental", "salon"], limit: 1, pageOffset: 1 });
    assert.deepEqual(secondPage.map((vendor) => vendor.slug), ["dental-west", "salon"]);
    const finalPage = await repo.listPublicVendorProfiles({ client, categories: ["dental", "salon"], limit: 1, pageOffset: 2 });
    assert.deepEqual(finalPage.map((vendor) => vendor.slug), ["salon"]);
    assert.equal(Object.hasOwn(unfiltered[0], "_id"), false);
    assert.equal((await repo.listPublicVendorProfiles({ client, categories: ["x' OR true --"] })).length, 0);
  } finally { await client.query("ROLLBACK"); await client.end(); }
});
