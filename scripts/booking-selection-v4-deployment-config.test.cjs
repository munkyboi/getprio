const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const root = path.resolve(__dirname, "..");
const validator = path.join(root, "scripts/validate-booking-selection-v4-config.sh");
const workflow = fs.readFileSync(path.join(root, ".github/workflows/deploy-digitalocean.yml"), "utf8");
const envKeys = ["BOOKING_SELECTION_V4_ENABLED", "BOOKING_SELECTION_V4_PRODUCTION_SCOPES"];

function validate(overrides = {}) {
  const env = { ...process.env };
  for (const key of envKeys) delete env[key];
  Object.assign(env, overrides);
  return spawnSync("bash", [validator], { encoding: "utf8", env });
}

test("Customer V4 deployment defaults off and permits explicit readiness-based mode", () => {
  assert.equal(validate().status, 0);
  assert.equal(validate({ BOOKING_SELECTION_V4_ENABLED: "0", BOOKING_SELECTION_V4_PRODUCTION_SCOPES: "" }).status, 0);
  assert.equal(validate({ BOOKING_SELECTION_V4_ENABLED: "1", BOOKING_SELECTION_V4_PRODUCTION_SCOPES: "" }).status, 0);
});

test("Customer V4 accepts generic canonical numeric tenant/location lists", () => {
  const sixtyFour = Array.from({ length: 64 }, (_, index) => `${index + 1}:${index + 101}`).join(",");
  for (const scopes of ["5:5", "6:6", "5:5,6:6", "6:6,5:5", "6:7", "88:99", "9223372036854775807:1", sixtyFour]) {
    const result = validate({ BOOKING_SELECTION_V4_ENABLED: "1", BOOKING_SELECTION_V4_PRODUCTION_SCOPES: scopes });
    assert.equal(result.status, 0, `${scopes.length} characters: ${result.stderr}`);
  }
});

test("Customer V4 rejects malformed, duplicate, injected, or over-bound scopes", () => {
  const sixtyFive = Array.from({ length: 65 }, (_, index) => `${index + 1}:${index + 101}`).join(",");
  const over1024 = Array.from({ length: 64 }, (_, index) =>
    `${1000000000000000000n + BigInt(index)}:${1000000000000000100n + BigInt(index)}`).join(",");
  const invalid = [
    "*", "6:6,6:6", "5:5,5:5", "05:5", "0:5", "5:0",
    "9223372036854775808:1", "1:9223372036854775808", "5 :5", "5:5 ", "5:5, 6:6",
    "5:5\n", "5:5\r", "5:5\nBOOKING_SELECTION_V4_ENABLED=0", "5:5,,6:6", ",5:5", "5:5,",
    sixtyFive, over1024,
  ];
  for (const scopes of invalid) {
    const result = validate({ BOOKING_SELECTION_V4_ENABLED: "1", BOOKING_SELECTION_V4_PRODUCTION_SCOPES: scopes });
    assert.equal(result.status, 1);
    assert.doesNotMatch(result.stdout + result.stderr, /BOOKING_SELECTION_V4_ENABLED=0|5:5|6:6/u);
  }
  assert.equal(validate({ BOOKING_SELECTION_V4_ENABLED: "0", BOOKING_SELECTION_V4_PRODUCTION_SCOPES: "5:5" }).status, 1);
  for (const enabled of ["", "true", "2", "1\nBOOKING_SELECTION_V4_ENABLED=0"]) {
    assert.equal(validate({ BOOKING_SELECTION_V4_ENABLED: enabled }).status, 1);
  }
});

test("production deployment persists validated V4 variables before PM2 restart", () => {
  assert.ok(workflow.includes("BOOKING_SELECTION_V4_ENABLED: ${{ vars.BOOKING_SELECTION_V4_ENABLED || '0' }}"));
  assert.ok(workflow.includes("BOOKING_SELECTION_V4_PRODUCTION_SCOPES: ${{ vars.BOOKING_SELECTION_V4_PRODUCTION_SCOPES || '' }}"));
  assert.ok(workflow.includes("bash scripts/validate-booking-selection-v4-config.sh"));
  assert.ok(workflow.includes("printf 'BOOKING_SELECTION_V4_ENABLED=%s\\n' \"${BOOKING_SELECTION_V4_ENABLED}\""));
  assert.ok(workflow.includes("printf 'BOOKING_SELECTION_V4_PRODUCTION_SCOPES=%s\\n' \"${BOOKING_SELECTION_V4_PRODUCTION_SCOPES}\""));
  assert.ok(workflow.includes("pm2 restart getprio-api --update-env"));
});
