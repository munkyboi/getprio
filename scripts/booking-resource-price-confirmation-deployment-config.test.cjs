const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const yaml = require("js-yaml");

const root = path.resolve(__dirname, "..");
const validator = path.join(root, "scripts/validate-booking-resource-price-confirmation-config.sh");
const workflow = yaml.load(fs.readFileSync(path.join(root, ".github/workflows/deploy-digitalocean.yml"), "utf8"));
const deploy = workflow.jobs.deploy.steps.find((step) => step.id === "deploy-production");

function validate(overrides = {}) {
  const env = { ...process.env };
  delete env.BOOKING_RESOURCE_PRICE_CONFIRMATION_ENABLED;
  delete env.BOOKING_RESOURCE_PRICE_CONFIRMATION_SCOPES;
  Object.assign(env, overrides);
  return spawnSync("bash", [validator], { encoding: "utf8", env });
}

test("price confirmation enforcement defaults off and persists validated variables", () => {
  assert.equal(deploy.env.BOOKING_RESOURCE_PRICE_CONFIRMATION_ENABLED,
    "${{ vars.BOOKING_RESOURCE_PRICE_CONFIRMATION_ENABLED || '0' }}");
  assert.equal(deploy.env.BOOKING_RESOURCE_PRICE_CONFIRMATION_SCOPES,
    "${{ vars.BOOKING_RESOURCE_PRICE_CONFIRMATION_SCOPES || '' }}");
  assert.match(deploy.run, /bash scripts\/validate-booking-resource-price-confirmation-config\.sh/u);
  assert.match(deploy.run, /printf 'BOOKING_RESOURCE_PRICE_CONFIRMATION_ENABLED=%s\\n'/u);
  assert.match(deploy.run, /printf 'BOOKING_RESOURCE_PRICE_CONFIRMATION_SCOPES=%s\\n'/u);
  assert.ok(deploy.run.indexOf("bash scripts/validate-booking-resource-price-confirmation-config.sh")
    < deploy.run.indexOf('production_env_file="$(mktemp)"'));
  assert.equal(validate().status, 0);
  assert.equal(validate({
    BOOKING_RESOURCE_PRICE_CONFIRMATION_ENABLED: "0",
    BOOKING_RESOURCE_PRICE_CONFIRMATION_SCOPES: "",
  }).status, 0);
});

test("enabled price confirmation accepts canonical bounded numeric scope lists", () => {
  for (const scopes of [
    "1:1",
    "5:5,6:6",
    "9223372036854775807:9223372036854775807",
    Array.from({ length: 64 }, (_, index) => `${index + 1}:${index + 1}`).join(","),
  ]) {
    const result = validate({
      BOOKING_RESOURCE_PRICE_CONFIRMATION_ENABLED: "1",
      BOOKING_RESOURCE_PRICE_CONFIRMATION_SCOPES: scopes,
    });
    assert.equal(result.status, 0, `${scopes.length} characters: ${result.stderr}`);
  }
});

test("invalid, duplicate, overlong, or injected scopes fail without echoing values", () => {
  const tooMany = Array.from({ length: 65 }, (_, index) => `${index + 1}:${index + 1}`).join(",");
  const invalid = [
    "",
    "*",
    "5:5,5:5",
    "05:5",
    "0:5",
    "5:0",
    "9223372036854775808:1",
    "1:9223372036854775808",
    "5 :5",
    "5:5 ",
    "5:5, 6:6",
    "5:5\n",
    "5:5\r",
    "5:5\nBOOKING_RESOURCE_PRICE_CONFIRMATION_ENABLED=0",
    "5:5,,6:6",
    ",5:5",
    "5:5,",
    tooMany,
    "1:1,".repeat(300),
  ];
  for (const scopes of invalid) {
    const result = validate({
      BOOKING_RESOURCE_PRICE_CONFIRMATION_ENABLED: "1",
      BOOKING_RESOURCE_PRICE_CONFIRMATION_SCOPES: scopes,
    });
    assert.equal(result.status, 1, `unexpectedly accepted ${JSON.stringify(scopes)}`);
    assert.doesNotMatch(`${result.stdout}${result.stderr}`, /BOOKING_RESOURCE_PRICE_CONFIRMATION_ENABLED=0|5:5|6:6/u);
  }
  for (const enabled of ["", "true", "2", "1\nBOOKING_SELECTION_V4_ENABLED=1"]) {
    assert.equal(validate({
      BOOKING_RESOURCE_PRICE_CONFIRMATION_ENABLED: enabled,
      BOOKING_RESOURCE_PRICE_CONFIRMATION_SCOPES: "1:1",
    }).status, 1);
  }
  assert.equal(validate({
    BOOKING_RESOURCE_PRICE_CONFIRMATION_ENABLED: "0",
    BOOKING_RESOURCE_PRICE_CONFIRMATION_SCOPES: "1:1",
  }).status, 1);
});
