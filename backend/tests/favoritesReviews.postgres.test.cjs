const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { Client } = require('pg');
const container = process.env.FAVORITES_REVIEW_TEST_CONTAINER;
const url = process.env.FAVORITES_REVIEW_TEST_DATABASE_URL;

test('favorites ownership, review visibility, stable pagination and masking in PostgreSQL', { skip: !container && !url }, async () => {
  let client;
  if (url) {
    const parsed = new URL(url);
    assert.equal(parsed.pathname, '/getprio_linked_review_test');
    assert.equal(parsed.hostname, '127.0.0.1');
    client = new Client(url);
  } else {
    const entries = JSON.parse(execFileSync('docker', ['inspect', container, '--format', '{{json .Config.Env}}'], { encoding: 'utf8' }));
    const env = Object.fromEntries(entries.map(value => [value.slice(0, value.indexOf('=')), value.slice(value.indexOf('=') + 1)]));
    const port = Number(execFileSync('docker', ['port', container, '5432'], { encoding: 'utf8' }).split('\n')[0].split(':').at(-1));
    client = new Client({ host: '127.0.0.1', port, user: env.POSTGRES_USER, password: env.POSTGRES_PASSWORD, database: env.POSTGRES_DB });
  }
  await client.connect();
  const dbPath = require.resolve('../src/config/db');
  const original = require.cache[dbPath];
  require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: { pool: client } };
  const favorites = require('../src/repositories/favorites');
  const ratings = require('../src/repositories/ratings');
  try {
    await client.query('BEGIN');
    await client.query(`CREATE SCHEMA favorites_review_test_${process.pid}; SET LOCAL search_path TO favorites_review_test_${process.pid}`);
    await client.query(`CREATE TABLE users(id BIGINT PRIMARY KEY, name TEXT, display_name TEXT, deletion_requested_at TIMESTAMPTZ, email TEXT);
      CREATE TABLE tenants(id BIGINT PRIMARY KEY, slug TEXT, name TEXT, public_profile_display_name TEXT, public_profile_category TEXT, is_active BOOLEAN DEFAULT TRUE, public_profile_enabled BOOLEAN DEFAULT TRUE, vendor_approval_status TEXT DEFAULT 'approved');
      CREATE TABLE public_board_themes(tenant_id BIGINT, location_id BIGINT, theme JSONB);
      CREATE TABLE tickets(id BIGINT PRIMARY KEY, tenant_id BIGINT, location_id BIGINT, user_id BIGINT);
      CREATE TABLE bookings(id BIGINT PRIMARY KEY, tenant_id BIGINT, location_id BIGINT, customer_user_id BIGINT, queue_ticket_id BIGINT);
      CREATE TABLE vendor_reviews(id BIGSERIAL PRIMARY KEY, booking_id BIGINT, ticket_id BIGINT, tenant_id BIGINT, customer_user_id BIGINT REFERENCES users(id), stars INTEGER, comment TEXT, vendor_reply TEXT, moderation_status TEXT DEFAULT 'active', created_at TIMESTAMPTZ DEFAULT NOW());
      INSERT INTO users(id,name,display_name) VALUES (1, 'Mark Smith', NULL), (2, 'Jane Doe', NULL);
      INSERT INTO tenants(id,slug,name,public_profile_category) VALUES (1,'clinic','Clinic','Wellness'), (2,'shop','Shop','Retail');`);
    const migration = fs.readFileSync(path.resolve(__dirname, '../../database/migrations/20260905_add_favorites_review_visibility.sql'), 'utf8');
    await client.query(migration); await client.query(migration);
    await favorites.add(1, 'clinic'); await favorites.add(1, 'clinic'); await favorites.add(2, 'clinic');
    assert.equal((await favorites.list(1)).length, 1);
    await favorites.remove(2, 'clinic'); assert.equal((await favorites.list(1)).length, 1); assert.equal((await favorites.list(2)).length, 0);
    await client.query("UPDATE tenants SET is_active = FALSE WHERE id=2"); assert.equal(await favorites.add(1,'shop'), null);
    await client.query("INSERT INTO vendor_reviews(tenant_id, customer_user_id, stars, comment) SELECT 1,1,4,'Review ' || n FROM generate_series(1,12) n");
    const first = await ratings.listPublicVendorReviews(1,5,0); const second = await ratings.listPublicVendorReviews(1,5,5);
    assert.equal(first.length,5); assert.equal(second.length,5); assert.equal(new Set([...first,...second].map(row=>row.id)).size,10);
    assert.equal(first[0].customer_display_name,'Mark S***h');
    assert.equal(await ratings.setReviewVisibility(2, first[0].id, false), null);
    await ratings.setReviewVisibility(1, first[0].id, false);
    assert.equal(await ratings.countPublicVendorReviews(1),11);
    assert.equal((await ratings.getVendorAggregate(1)).count,12);
    assert.equal((await ratings.listPublicVendorReviews(1,20)).some(row=>row.id===first[0].id),false);
    await client.query("UPDATE vendor_reviews SET moderation_status='removed' WHERE id=$1",[first[0].id]);
    await ratings.setReviewVisibility(1, first[0].id, true);
    assert.equal(await ratings.countPublicVendorReviews(1),11);
    assert.equal((await ratings.listVendorReviews(1,20,0)).length,12);
    await client.query(`INSERT INTO tickets VALUES (100,1,10,1),(101,1,10,2);
      INSERT INTO bookings VALUES (200,1,10,1,100),(201,1,10,1,101);
      INSERT INTO vendor_reviews(booking_id,tenant_id,customer_user_id,stars,comment,created_at)
        VALUES (200,1,1,5,'First linked review',NOW()-INTERVAL '2 hours'),
               (201,1,1,4,'Mismatched owner booking',NOW()-INTERVAL '2 hours');
      INSERT INTO vendor_reviews(ticket_id,tenant_id,customer_user_id,stars,comment,created_at)
        VALUES (100,1,1,1,'Later duplicate',NOW()-INTERVAL '1 hour'),
               (101,1,2,2,'Different ticket owner',NOW()-INTERVAL '1 hour');`);
    const publicRows = await ratings.listPublicVendorReviews(1,30);
    assert.equal(publicRows.some(row => row.comment === 'Later duplicate'), false);
    assert.equal(publicRows.some(row => row.comment === 'Different ticket owner'), true);
    assert.equal(await ratings.countPublicVendorReviews(1), 14);
    assert.equal((await ratings.getVendorAggregate(1)).count, 14);
    assert.equal((await ratings.listVendorReviews(1,30,0)).length, 16);
    const firstLinked = publicRows.find(row => row.comment === 'First linked review');
    await ratings.setReviewVisibility(1, firstLinked.id, false);
    assert.equal((await ratings.listPublicVendorReviews(1,30)).some(row => row.comment === 'Later duplicate'), false);

    await client.query(`UPDATE users SET display_name='  Mesa Alias  ', email='mesa@example.invalid' WHERE id=2;
      INSERT INTO users VALUES (3, 'Deleted Fixture Name', 'Deleted Fixture Alias', NOW(), 'deleted@example.invalid');
      INSERT INTO vendor_reviews(tenant_id,customer_user_id,stars,comment,moderation_status,public_visible,created_at) VALUES
        (1,2,5,'First % literal', 'active', TRUE, '2026-12-01T01:00:00Z'),
        (1,2,5,'Second matching public', 'active', TRUE, '2026-12-01T01:00:00Z'),
        (1,2,5,'Third matching hidden', 'active', FALSE, '2026-12-01T01:00:00Z'),
        (1,2,5,'Fourth matching moderated', 'disputed', TRUE, '2026-12-01T01:00:00Z'),
        (1,3,5,'Deleted reviewer comment', 'active', TRUE, '2026-12-01T01:00:00Z'),
        (2,2,5,'Foreign tenant review', 'active', TRUE, '2026-12-01T01:00:00Z');`);

    const filters = { search: 'mesa alias', stars: 5, visibility: 'public', sort: 'oldest' };
    const [firstMatching] = await ratings.listVendorReviews(1,1,0,filters);
    const [secondMatching] = await ratings.listVendorReviews(1,1,1,filters);
    assert.equal(firstMatching.comment, 'First % literal');
    assert.equal(secondMatching.comment, 'Second matching public');
    assert.equal(firstMatching.reviewer_display_name, 'Mesa Alias');
    assert.deepEqual(Object.keys(firstMatching).sort(), ['comment','created_at','id','moderation_status','public_visible','reviewer_display_name','stars']);
    assert.equal((await ratings.listVendorReviews(1,1,0,{...filters,sort:'newest'}))[0].id, secondMatching.id);
    assert.deepEqual((await ratings.listVendorReviews(1,10,0,{...filters,visibility:'hidden'})).map(row=>row.comment), ['Third matching hidden']);
    assert.deepEqual((await ratings.listVendorReviews(1,10,0,{...filters,visibility:'moderated'})).map(row=>row.comment), ['Fourth matching moderated']);
    assert.deepEqual((await ratings.listVendorReviews(1,10,0,{search:'%'})).map(row=>row.comment), ['First % literal']);
    await ratings.setReviewVisibility(1, firstMatching.id, false);
    assert.deepEqual((await ratings.listVendorReviews(1,10,0,filters)).map(row=>row.id), [secondMatching.id]);
    assert.equal((await ratings.listVendorReviews(1,10,0,{search:'Deleted reviewer comment'}))[0].reviewer_display_name, null);
    assert.deepEqual(await ratings.listVendorReviews(1,10,0,{search:'Deleted Fixture Alias'}), []);
    assert.equal((await ratings.listVendorReviews(1,1,0,{search:'Mark Smith'}))[0].reviewer_display_name,'Mark Smith');
    assert.equal((await ratings.listPublicVendorReviews(1,30)).find(row=>row.id===secondMatching.id).customer_display_name, 'Mesa A***s');
  } finally {
    await client.query('ROLLBACK'); await client.end();
    if (original) require.cache[dbPath] = original; else delete require.cache[dbPath];
  }
});
