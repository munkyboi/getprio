const test = require("node:test");
const assert = require("node:assert/strict");

const dbPath = require.resolve("../src/config/db");
let storedTheme;
const client = {
  async query(sql, params) {
    if (sql.includes("INSERT INTO public_board_themes")) {
      const nextTheme = JSON.parse(params[1]);
      if (!params[3] && storedTheme) nextTheme.logoBackgroundColor = storedTheme.logoBackgroundColor || "";
      storedTheme = nextTheme;
      return { rows: [{ id: 1, tenant_id: params[0], location_id: null, theme: storedTheme }] };
    }
    if (sql.includes("location_id IS NULL")) {
      return { rows: storedTheme ? [{ id: 1, tenant_id: params[0], location_id: null, theme: storedTheme }] : [] };
    }
    return { rows: [] };
  }
};
require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: {
  pool: client,
  withTransaction: async (callback) => callback(client)
} };
const themes = require("../src/repositories/publicBoardThemes");

test("logo background accepts canonical alpha colors and preserves legacy appearance", () => {
  assert.equal(themes.normalizeTheme({}).logoBackgroundColor, "");
  for (const color of ["#12345600", "#12345680", "#123456FF"]) {
    assert.equal(themes.normalizeTheme({ logoBackgroundColor: color.toLowerCase() }).logoBackgroundColor, color);
  }
  assert.equal(themes.normalizeTheme({ logoBackgroundColor: "" }).logoBackgroundColor, "");
  for (const invalid of ["#fff", "#123456", "#123456fff", "rgba(0,0,0,1)", "#123456ff; color:red", {}, 42]) {
    assert.equal(themes.normalizeTheme({ logoBackgroundColor: invalid }).logoBackgroundColor, "");
  }
});

test("tenant save, reload and public media projection retain the alpha color", async () => {
  const theme = { logoUrl: "https://example.test/logo.png", logoFit: "cover", logoBackgroundColor: "#a1b2c380" };
  const saved = await themes.saveTheme({ tenantId: 1, theme, userId: 2 });
  assert.equal(saved.theme.logoBackgroundColor, "#A1B2C380");
  assert.equal(storedTheme.logoBackgroundColor, "#A1B2C380");
  const resolved = await themes.getResolvedTheme(1, null, { mediaOnly: true, client });
  assert.equal(resolved.scope, "tenant");
  assert.equal(resolved.theme.logoBackgroundColor, "#A1B2C380");
  assert.equal(resolved.theme.logoUrl, theme.logoUrl);
  assert.equal(resolved.theme.logoFit, "cover");
  storedTheme = { logoUrl: theme.logoUrl };
  assert.equal((await themes.getResolvedTheme(1, null, { mediaOnly: true, client })).theme.logoBackgroundColor, "");
});

test("older saves preserve the color while an explicit empty value clears it", async () => {
  await themes.saveTheme({ tenantId: 1, theme: { logoBackgroundColor: "#AA112280" } });
  const updated = await themes.saveTheme({ tenantId: 1, theme: { heroTitle: "Updated" } });
  assert.equal(updated.theme.logoBackgroundColor, "#AA112280");
  assert.equal(updated.theme.heroTitle, "Updated");
  assert.equal((await themes.saveTheme({ tenantId: 1, theme: { logoBackgroundColor: "" } })).theme.logoBackgroundColor, "");
});

test("PostgreSQL conflict updates preserve omitted color independently per location", { skip: !process.env.LOGO_CONTRACT_TEST_DATABASE_URL }, async () => {
  const { Client } = require("pg");
  const pg = new Client({ connectionString: process.env.LOGO_CONTRACT_TEST_DATABASE_URL });
  await pg.connect();
  const originalQuery = client.query;
  try {
    await pg.query("CREATE TEMP TABLE public_board_themes (id SERIAL PRIMARY KEY, tenant_id INTEGER NOT NULL, location_id INTEGER, theme JSONB, updated_by_user_id INTEGER, created_at TIMESTAMPTZ DEFAULT NOW(), updated_at TIMESTAMPTZ DEFAULT NOW())");
    await pg.query("CREATE UNIQUE INDEX ON public_board_themes (tenant_id) WHERE location_id IS NULL");
    await pg.query("CREATE UNIQUE INDEX ON public_board_themes (location_id) WHERE location_id IS NOT NULL");
    await pg.query("CREATE TEMP TABLE store_locations (id INTEGER PRIMARY KEY, tenant_id INTEGER NOT NULL)");
    await pg.query("INSERT INTO store_locations VALUES (10, 1), (11, 1)");
    client.query = (sql, params) => pg.query(sql, params);
    await themes.saveTheme({ tenantId: 1, theme: { logoBackgroundColor: "#AA112280" } });
    await themes.saveTheme({ tenantId: 1, locationId: 10, theme: { logoBackgroundColor: "#00112200" } });
    await themes.saveTheme({ tenantId: 1, locationId: 11, theme: { logoBackgroundColor: "#334455FF" } });
    const saved = await themes.saveTheme({ tenantId: 1, applyToAllLocations: true, theme: { heroTitle: "Updated" } });
    assert.equal(saved.theme.logoBackgroundColor, "#AA112280");
    const rows = await pg.query("SELECT location_id, theme FROM public_board_themes ORDER BY location_id NULLS FIRST");
    assert.deepEqual(rows.rows.map(row => row.theme.logoBackgroundColor), ["#AA112280", "#00112200", "#334455FF"]);
    await themes.saveTheme({ tenantId: 1, applyToAllLocations: true, theme: { logoBackgroundColor: "" } });
    const cleared = await pg.query("SELECT theme FROM public_board_themes");
    assert.ok(cleared.rows.every(row => row.theme.logoBackgroundColor === ""));
  } finally {
    client.query = originalQuery;
    await pg.end();
  }
});
