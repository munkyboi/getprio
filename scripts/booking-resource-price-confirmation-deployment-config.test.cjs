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
const envKeys = [
  "BOOKING_RESOURCE_PRICE_CONFIRMATION_ENABLED",
  "BOOKING_RESOURCE_PRICE_CONFIRMATION_SCOPES",
  "BOOKING_SELECTION_V4_ENABLED",
  "BOOKING_SELECTION_V4_PRODUCTION_SCOPES",
  "VENDOR_RESOURCE_ACTIVATION_ENABLED",
  "VENDOR_RESOURCE_ACTIVATION_PRODUCTION_SCOPES",
];

function validate(overrides = {}) {
  const env = { ...process.env };
  for (const key of envKeys) delete env[key];
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  return spawnSync("bash", [validator], { encoding: "utf8", env });
}

function generalResourceMode(priceOverrides = {}) {
  return {
    BOOKING_RESOURCE_PRICE_CONFIRMATION_ENABLED: "1",
    BOOKING_RESOURCE_PRICE_CONFIRMATION_SCOPES: "all_operational_resource",
    BOOKING_SELECTION_V4_ENABLED: "1",
    BOOKING_SELECTION_V4_PRODUCTION_SCOPES: "",
    VENDOR_RESOURCE_ACTIVATION_ENABLED: "1",
    VENDOR_RESOURCE_ACTIVATION_PRODUCTION_SCOPES: "",
    ...priceOverrides,
  };
}

test("price confirmation defaults off and persists all validated mode variables", () => {
  assert.equal(deploy.env.BOOKING_RESOURCE_PRICE_CONFIRMATION_ENABLED,
    "${{ vars.BOOKING_RESOURCE_PRICE_CONFIRMATION_ENABLED || '0' }}");
  assert.equal(deploy.env.BOOKING_RESOURCE_PRICE_CONFIRMATION_SCOPES,
    "${{ vars.BOOKING_RESOURCE_PRICE_CONFIRMATION_SCOPES || '' }}");
  assert.equal(deploy.env.BOOKING_SELECTION_V4_ENABLED,
    "${{ vars.BOOKING_SELECTION_V4_ENABLED || '0' }}");
  assert.equal(deploy.env.BOOKING_SELECTION_V4_PRODUCTION_SCOPES,
    "${{ vars.BOOKING_SELECTION_V4_PRODUCTION_SCOPES || '' }}");
  assert.equal(deploy.env.VENDOR_RESOURCE_ACTIVATION_ENABLED,
    "${{ vars.VENDOR_RESOURCE_ACTIVATION_ENABLED || '0' }}");
  assert.equal(deploy.env.VENDOR_RESOURCE_ACTIVATION_PRODUCTION_SCOPES,
    "${{ vars.VENDOR_RESOURCE_ACTIVATION_PRODUCTION_SCOPES || '' }}");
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

test("all-operational mode requires both readiness gates enabled with explicitly blank scopes", () => {
  assert.equal(validate(generalResourceMode()).status, 0);
  const invalid = [
    { BOOKING_RESOURCE_PRICE_CONFIRMATION_ENABLED: "0" },
    { BOOKING_SELECTION_V4_ENABLED: "0" },
    { BOOKING_SELECTION_V4_PRODUCTION_SCOPES: "5:5" },
    { VENDOR_RESOURCE_ACTIVATION_ENABLED: "0" },
    { VENDOR_RESOURCE_ACTIVATION_PRODUCTION_SCOPES: "6:6" },
    { BOOKING_SELECTION_V4_PRODUCTION_SCOPES: undefined },
    { VENDOR_RESOURCE_ACTIVATION_PRODUCTION_SCOPES: undefined },
    { BOOKING_RESOURCE_PRICE_CONFIRMATION_SCOPES: "all_operational_resource " },
    { BOOKING_RESOURCE_PRICE_CONFIRMATION_SCOPES: "all_operational_resource,88:99" },
  ];
  for (const overrides of invalid) {
    const result = validate(generalResourceMode(overrides));
    assert.equal(result.status, 1);
    assert.doesNotMatch(result.stdout + result.stderr, /all_operational_resource|5:5|6:6/u);
  }
});

test("enabled price confirmation accepts generic canonical numeric pilot lists", () => {
  const sixtyFour = Array.from({ length: 64 }, (_, index) => `${index + 1}:${index + 101}`).join(",");
  for (const scopes of [
    "1:1",
    "5:5,6:6",
    "88:99",
    "9223372036854775807:9223372036854775807",
    sixtyFour,
  ]) {
    const result = validate({
      BOOKING_RESOURCE_PRICE_CONFIRMATION_ENABLED: "1",
      BOOKING_RESOURCE_PRICE_CONFIRMATION_SCOPES: scopes,
    });
    assert.equal(result.status, 0, `${scopes.length} characters: ${result.stderr}`);
  }
});

test("malformed, duplicate, overlong, or injected price scopes fail without echoing values", () => {
  const sixtyFive = Array.from({ length: 65 }, (_, index) => `${index + 1}:${index + 101}`).join(",");
  const over1024 = Array.from({ length: 64 }, (_, index) =>
    `${1000000000000000000n + BigInt(index)}:${1000000000000000100n + BigInt(index)}`).join(",");
  const invalid = [
    "",
    "*",
    "1:1,1:1",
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
    "all_operational_resource,5:5",
    "all_operational_resource\n",
    sixtyFive,
    over1024,
  ];
  for (const scopes of invalid) {
    const result = validate({
      BOOKING_RESOURCE_PRICE_CONFIRMATION_ENABLED: "1",
      BOOKING_RESOURCE_PRICE_CONFIRMATION_SCOPES: scopes,
    });
    assert.equal(result.status, 1);
    assert.doesNotMatch(result.stdout + result.stderr, /BOOKING_RESOURCE_PRICE_CONFIRMATION_ENABLED=0|5:5|6:6|all_operational_resource/u);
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
