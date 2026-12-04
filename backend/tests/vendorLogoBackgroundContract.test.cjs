const test = require("node:test");
const assert = require("node:assert/strict");

const dbPath = require.resolve("../src/config/db");
let storedTheme;
const client = {
  async query(sql, params) {
    if (sql.includes("INSERT INTO public_board_themes")) {
      storedTheme = JSON.parse(params[1]);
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
