import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { containsProductionApiReference, validateMaterializedSite } from "./release-bundle.mjs";

const root = path.resolve(new URL("..", import.meta.url).pathname);
const sha = "ff497ca2b2e0368a5770cd6097996fce11804da1";

test("production API validation accepts only the configured host and path", () => {
  assert.equal(containsProductionApiReference("https://api.getprio.online/api/auth"), true);
  assert.equal(containsProductionApiReference("https://evil.example/https://api.getprio.online/api"), false);
  assert.equal(containsProductionApiReference("https://api.getprio.online.evil/api"), false);
});

test("a production Platform artifact without the live authentication gate is rejected", async (t) => {
  const output = await fs.mkdtemp(path.join(os.tmpdir(), "getprio-platform-fixture-"));
  t.after(() => fs.rm(output, { recursive: true, force: true }));
  await fs.mkdir(path.join(output, "assets"));
  await fs.writeFile(path.join(output, "index.html"), '<html><head><script src="/assets/index.js"></script></head></html>');
  await fs.writeFile(path.join(output, "assets/index.js"), 'const api = "https://api.getprio.online/api"; const mode = "fixture";');
  await assert.rejects(validateMaterializedSite("platform", output, sha), /missing the live authentication gate/u);
});

test("Customer build requires a Turnstile key for the production API only", () => {
  const loadCustomerConfig = (apiUrl) => spawnSync(process.execPath, [
    "--input-type=module", "-e",
    'import { loadConfigFromFile } from "vite"; await loadConfigFromFile({ command: "build", mode: "production" }, "vite.config.ts");'
  ], {
    cwd: path.join(root, "frontend"),
    env: { ...process.env, VITE_APP_SURFACE: "customer", VITE_API_URL: apiUrl, VITE_TURNSTILE_SITE_KEY: " " },
    encoding: "utf8"
  });
  const production = loadCustomerConfig("https://api.getprio.online/api");
  assert.equal(production.status, 1);
  assert.match(production.stderr, /VITE_TURNSTILE_SITE_KEY is required for the production Customer build/u);
  const local = loadCustomerConfig("http://127.0.0.1:5091/api");
  assert.equal(local.status, 0, local.stderr);
});

function run(stage, env = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["scripts/release-bundle.mjs", "materialize", stage, sha], { cwd: root, env: { ...process.env, ...env } });
    let output = "";
    child.stdout.on("data", (chunk) => { output += chunk; });
    child.stderr.on("data", (chunk) => { output += chunk; });
    child.once("error", reject);
    child.once("exit", (code) => code === 0 ? resolve(output) : reject(new Error(output)));
  });
}

test("materialization preserves developer output and binds production runtime config", async () => {
  const stage = await fs.mkdtemp(path.join(os.tmpdir(), "getprio-release-bundle-test-"));
  const developer = path.join(stage, "developer");
  await fs.mkdir(developer);
  await fs.writeFile(path.join(developer, "sentinel.txt"), "preserve");
  await run(stage, { TURNSTILE_SECRET_KEY: "configured", TURNSTILE_SITE_KEY: "getprio-fixture-public-turnstile-site-key", VITE_PLATFORM_DATA_SOURCE: "fixture" });
  assert.equal(await fs.readFile(path.join(developer, "sentinel.txt"), "utf8"), "preserve");
  for (const site of ["frontend", "customer", "vendor", "platform"]) {
    const files = await fs.readdir(path.join(stage, site), { recursive: true });
    const contents = (await Promise.all(files.map(async (file) => {
      const full = path.join(stage, site, file);
      return (await fs.stat(full)).isFile() ? fs.readFile(full, "utf8").catch(() => "") : "";
    }))).join("\n");
    assert.doesNotMatch(contents, /https?:\/\/(?:127\.0\.0\.1|localhost):(?:5091|5190|5191|5192|5193|5194)/u);
    assert.match(contents, /https:\/\/api\.getprio\.online\/api/u);
    assert.doesNotMatch(contents, /__GETPRIO_TURNSTILE_SITE_KEY__/u);
    if (site === "customer") {
      const html = await fs.readFile(path.join(stage, site, "index.html"), "utf8");
      const entry = html.match(/src="\/(assets\/[^"]+\.js)"/u)?.[1];
      assert.ok(entry, "Customer entry script must exist");
      const script = await fs.readFile(path.join(stage, site, entry), "utf8");
      assert.match(script, /getprio-fixture-public-turnstile-site-key/u);
    }
  }
  const platformAssets = await fs.readdir(path.join(stage, "platform", "assets"));
  const platformScript = (await Promise.all(platformAssets.filter((file) => file.endsWith(".js")).map((file) => fs.readFile(path.join(stage, "platform", "assets", file), "utf8")))).join("\n");
  assert.match(platformScript, /Checking Platform session…/u);
  const script = await fs.readFile(path.join(root, "scripts/release-bundle.mjs"), "utf8");
  assert.match(script, /endsWith\("\.html"\)/u);
  assert.match(script, /VITE_PLATFORM_DATA_SOURCE: "live"/u);
  assert.match(script, /max-old-space-size=4096/u);
  assert.match(script, /missing a usable head for deployment revision metadata/u);
});
