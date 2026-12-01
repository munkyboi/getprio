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

function validate(overrides = {}) {
  return spawnSync("bash", [validator], {
    encoding: "utf8",
    env: {
      ...process.env,
      VENDOR_RESOURCE_ACTIVATION_ENABLED: "0",
      VENDOR_RESOURCE_ACTIVATION_PRODUCTION_SCOPES: "",
      ...overrides
    }
  });
}

test("production workflow defaults the test-vendor activation gate off", () => {
  assert.equal(deploy.env.VENDOR_RESOURCE_ACTIVATION_ENABLED, "${{ vars.VENDOR_RESOURCE_ACTIVATION_ENABLED || '0' }}");
  assert.equal(deploy.env.VENDOR_RESOURCE_ACTIVATION_PRODUCTION_SCOPES, "${{ vars.VENDOR_RESOURCE_ACTIVATION_PRODUCTION_SCOPES || '' }}");
  assert.match(deploy.run, /bash scripts\/validate-vendor-resource-activation-config\.sh/u);
  assert.match(deploy.run, /printf 'VENDOR_RESOURCE_ACTIVATION_ENABLED=%s\\n'/u);
  assert.match(deploy.run, /printf 'VENDOR_RESOURCE_ACTIVATION_PRODUCTION_SCOPES=%s\\n'/u);
  assert.ok(deploy.run.indexOf("bash scripts/validate-vendor-resource-activation-config.sh") < deploy.run.indexOf("production_env_file=\"$(mktemp)\""));
  assert.equal(validate().status, 0);
});

test("enabled production activation accepts blank scopes for readiness-based activation", () => {
  assert.equal(validate({
    VENDOR_RESOURCE_ACTIVATION_ENABLED: "1",
    VENDOR_RESOURCE_ACTIVATION_PRODUCTION_SCOPES: ""
  }).status, 0);
});

test("enabled production activation preserves approved exact scoped restrictions", () => {
  for (const scopes of ["6:6", "5:5", "5:5,6:6", "6:6,5:5"]) {
    assert.equal(validate({
      VENDOR_RESOURCE_ACTIVATION_ENABLED: "1",
      VENDOR_RESOURCE_ACTIVATION_PRODUCTION_SCOPES: scopes
    }).status, 0, scopes);
  }
});

test("malformed, duplicate, widened, or disabled-with-scope settings fail without echoing values", () => {
  const newlineInjectedScope = "6:6\nVENDOR_RESOURCE_ACTIVATION_PRODUCTION_SCOPES=7:7";
  const invalid = [
    { VENDOR_RESOURCE_ACTIVATION_ENABLED: "true", VENDOR_RESOURCE_ACTIVATION_PRODUCTION_SCOPES: "" },
    { VENDOR_RESOURCE_ACTIVATION_ENABLED: "1", VENDOR_RESOURCE_ACTIVATION_PRODUCTION_SCOPES: "6:*" },
    { VENDOR_RESOURCE_ACTIVATION_ENABLED: "1", VENDOR_RESOURCE_ACTIVATION_PRODUCTION_SCOPES: "6:6,7:7" },
    { VENDOR_RESOURCE_ACTIVATION_ENABLED: "1", VENDOR_RESOURCE_ACTIVATION_PRODUCTION_SCOPES: "6:6,6:6" },
    { VENDOR_RESOURCE_ACTIVATION_ENABLED: "1", VENDOR_RESOURCE_ACTIVATION_PRODUCTION_SCOPES: "5:5,5:5" },
    { VENDOR_RESOURCE_ACTIVATION_ENABLED: "1", VENDOR_RESOURCE_ACTIVATION_PRODUCTION_SCOPES: "5:5,,6:6" },
    { VENDOR_RESOURCE_ACTIVATION_ENABLED: "1", VENDOR_RESOURCE_ACTIVATION_PRODUCTION_SCOPES: ",5:5" },
    { VENDOR_RESOURCE_ACTIVATION_ENABLED: "1", VENDOR_RESOURCE_ACTIVATION_PRODUCTION_SCOPES: "5:5," },
    { VENDOR_RESOURCE_ACTIVATION_ENABLED: "1", VENDOR_RESOURCE_ACTIVATION_PRODUCTION_SCOPES: "05:5" },
    { VENDOR_RESOURCE_ACTIVATION_ENABLED: "1", VENDOR_RESOURCE_ACTIVATION_PRODUCTION_SCOPES: "5 :5" },
    { VENDOR_RESOURCE_ACTIVATION_ENABLED: "1", VENDOR_RESOURCE_ACTIVATION_PRODUCTION_SCOPES: "5:5, 6:6" },
    { VENDOR_RESOURCE_ACTIVATION_ENABLED: "1", VENDOR_RESOURCE_ACTIVATION_PRODUCTION_SCOPES: newlineInjectedScope },
    { VENDOR_RESOURCE_ACTIVATION_ENABLED: "1", VENDOR_RESOURCE_ACTIVATION_PRODUCTION_SCOPES: "6:6,5:5,5:5" },
    { VENDOR_RESOURCE_ACTIVATION_ENABLED: "0", VENDOR_RESOURCE_ACTIVATION_PRODUCTION_SCOPES: "6:6" },
    { VENDOR_RESOURCE_ACTIVATION_ENABLED: "", VENDOR_RESOURCE_ACTIVATION_PRODUCTION_SCOPES: "" }
  ];
  for (const settings of invalid) {
    const result = validate(settings);
    assert.equal(result.status, 1);
    assert.doesNotMatch(result.stdout + result.stderr, /6:6|6:\*|7:7|true/u);
  }
});
