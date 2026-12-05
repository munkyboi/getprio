"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "getprio-sandbox-env-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const config = path.join(root, "backend", "src", "config");
  fs.mkdirSync(config, { recursive: true });
  for (const file of ["env.js", "mobileQrBaseUrl.js", "developerWebhookConfig.js", "legacySharedSecretCompatibility.js", "sandboxDistributionLinks.js"]) {
    fs.copyFileSync(path.join(__dirname, "../src/config", file), path.join(config, file));
  }
  for (const file of [".env", ".env.local", "backend/.env", "backend/.env.local"]) {
    fs.writeFileSync(path.join(root, file), "DATABASE_URL=postgres://wrong\nAPI_ENVIRONMENT=production\nFIREBASE_FAKE=ambient\n");
  }
  return path.join(config, "env.js");
}
function run(script, environment) {
  const child = spawnSync(process.execPath, ["-e", `const e=require(${JSON.stringify(script)}); process.stdout.write(JSON.stringify({db:e.databaseUrl, api:e.apiEnvironment, provider:process.env.FIREBASE_FAKE || null}));`], { encoding: "utf8", env: { PATH: process.env.PATH, NODE_PATH: path.dirname(path.dirname(require.resolve("dotenv/package.json"))), ...environment } });
  assert.equal(child.status, 0, child.stderr);
  return JSON.parse(child.stdout);
}
test("isolated sandbox ignores all four ambient dotenv files", (t) => {
  const script = fixture(t);
  const result = run(script, { SANDBOX_ISOLATED_RUNTIME: "true", NODE_ENV: "production", MOBILE_QR_BASE_URL: "https://example.invalid", API_ENVIRONMENT: "sandbox", DATABASE_URL: "postgres://sandbox", DEVELOPER_WEBHOOK_ENCRYPTION_KEY: "f".repeat(40), JWT_SECRET: "a".repeat(40), CSRF_SECRET: "b".repeat(40), MFA_ENCRYPTION_SECRET: "c".repeat(40), MFA_RECOVERY_PEPPER: "d".repeat(40), DEVELOPER_API_KEY_PEPPER: "e".repeat(40) });
  assert.deepEqual(result, { db: "postgres://sandbox", api: "sandbox", provider: null });
});
test("ordinary runtime retains dotenv behavior", (t) => {
  const result = run(fixture(t), { NODE_ENV: "development", API_ENVIRONMENT: "sandbox", DATABASE_URL: "postgres://initial" });
  assert.deepEqual(result, { db: "postgres://wrong", api: "production", provider: "ambient" });
});

test("ambient flag cannot change dotenv precedence during loading", (t) => {
  const script = fixture(t);
  const root = path.resolve(path.dirname(script), "../../..");
  fs.writeFileSync(path.join(root, ".env"), "SANDBOX_ISOLATED_RUNTIME=true\n");
  fs.writeFileSync(path.join(root, "backend/.env.local"), "DATABASE_URL=postgres://last\n");
  const result = run(script, { NODE_ENV: "development" });
  assert.equal(result.db, "postgres://last");
});
