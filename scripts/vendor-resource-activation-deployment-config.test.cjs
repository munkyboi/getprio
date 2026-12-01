const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const yaml = require("js-yaml");

const root = path.resolve(__dirname, "..");
const workflow = yaml.load(fs.readFileSync(path.join(root, ".github/workflows/deploy-digitalocean.yml"), "utf8"));
const deploy = workflow.jobs.deploy.steps.find((step) => step.id === "deploy-production");
const validator = path.join(root, "scripts/validate-vendor-resource-activation-config.sh");
const envKeys = ["VENDOR_RESOURCE_ACTIVATION_ENABLED", "VENDOR_RESOURCE_ACTIVATION_PRODUCTION_SCOPES"];

function validate(overrides = {}) {
  const env = { ...process.env };
  for (const key of envKeys) delete env[key];
  Object.assign(env, overrides);
  return spawnSync("bash", [validator], { encoding: "utf8", env });
}

test("production workflow defaults activation off and permits blank readiness mode", () => {
  assert.equal(deploy.env.VENDOR_RESOURCE_ACTIVATION_ENABLED, "${{ vars.VENDOR_RESOURCE_ACTIVATION_ENABLED || '0' }}");
  assert.equal(deploy.env.VENDOR_RESOURCE_ACTIVATION_PRODUCTION_SCOPES, "${{ vars.VENDOR_RESOURCE_ACTIVATION_PRODUCTION_SCOPES || '' }}");
  assert.match(deploy.run, /bash scripts\/validate-vendor-resource-activation-config\.sh/u);
  assert.match(deploy.run, /printf 'VENDOR_RESOURCE_ACTIVATION_ENABLED=%s\\n'/u);
  assert.match(deploy.run, /printf 'VENDOR_RESOURCE_ACTIVATION_PRODUCTION_SCOPES=%s\\n'/u);
  assert.ok(deploy.run.indexOf("bash scripts/validate-vendor-resource-activation-config.sh") < deploy.run.indexOf("production_env_file=\"$(mktemp)\""));
  assert.equal(validate().status, 0);
  assert.equal(validate({ VENDOR_RESOURCE_ACTIVATION_ENABLED: "0", VENDOR_RESOURCE_ACTIVATION_PRODUCTION_SCOPES: "" }).status, 0);
  assert.equal(validate({ VENDOR_RESOURCE_ACTIVATION_ENABLED: "1", VENDOR_RESOURCE_ACTIVATION_PRODUCTION_SCOPES: "" }).status, 0);
});

test("enabled production activation accepts bounded generic numeric scope lists", () => {
  const twenty = Array.from({ length: 20 }, (_, index) => `${index + 1}:${index + 101}`).join(",");
  for (const scopes of ["5:5", "6:6", "5:5,6:6", "6:6,5:5", "6:7", "88:99", "9223372036854775807:1", twenty]) {
    const result = validate({ VENDOR_RESOURCE_ACTIVATION_ENABLED: "1", VENDOR_RESOURCE_ACTIVATION_PRODUCTION_SCOPES: scopes });
    assert.equal(result.status, 0, `${scopes.length} characters: ${result.stderr}`);
  }
});

test("malformed, duplicate, injected, or over-bound activation scopes fail without echoing values", () => {
  const twentyOne = Array.from({ length: 21 }, (_, index) => `${index + 1}:${index + 101}`).join(",");
  const tooLong = `1:1,${"2:2,".repeat(205)}`;
  const invalid = [
    "*", "6:*", "6:6,6:6", "5:5,5:5", "05:5", "0:5", "5:0",
    "9223372036854775808:1", "1:9223372036854775808", "5 :5", "5:5 ", "5:5, 6:6",
    "5:5\n", "5:5\r", "5:5\nVENDOR_RESOURCE_ACTIVATION_ENABLED=0", "5:5,,6:6", ",5:5", "5:5,",
    twentyOne, tooLong,
  ];
  for (const scopes of invalid) {
    const result = validate({ VENDOR_RESOURCE_ACTIVATION_ENABLED: "1", VENDOR_RESOURCE_ACTIVATION_PRODUCTION_SCOPES: scopes });
    assert.equal(result.status, 1);
    assert.doesNotMatch(result.stdout + result.stderr, /5:5|6:6|7:7|true|VENDOR_RESOURCE_ACTIVATION_ENABLED=0/u);
  }
  assert.equal(validate({ VENDOR_RESOURCE_ACTIVATION_ENABLED: "0", VENDOR_RESOURCE_ACTIVATION_PRODUCTION_SCOPES: "5:5" }).status, 1);
  for (const enabled of ["", "true", "2", "1\nVENDOR_RESOURCE_ACTIVATION_ENABLED=0"]) {
    assert.equal(validate({ VENDOR_RESOURCE_ACTIVATION_ENABLED: enabled }).status, 1);
  }
});
