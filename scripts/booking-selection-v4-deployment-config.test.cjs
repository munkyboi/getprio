const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const root = path.resolve(__dirname, "..");
const validator = path.join(root, "scripts/validate-booking-selection-v4-config.sh");
const workflow = fs.readFileSync(
  path.join(root, ".github/workflows/deploy-digitalocean.yml"),
  "utf8",
);

function validate(overrides = {}) {
  const env = { ...process.env };
  delete env.BOOKING_SELECTION_V4_ENABLED;
  delete env.BOOKING_SELECTION_V4_PRODUCTION_SCOPES;
  Object.assign(env, overrides);
  return spawnSync("bash", [validator], { encoding: "utf8", env });
}

test("Customer V4 deployment config is disabled by default", () => {
  const result = validate();
  assert.equal(result.status, 0, result.stderr);
});

test("Customer V4 accepts generic readiness mode with an exact blank scope", () => {
  const result = validate({
    BOOKING_SELECTION_V4_ENABLED: "1",
    BOOKING_SELECTION_V4_PRODUCTION_SCOPES: "",
  });
  assert.equal(result.status, 0, result.stderr);
});

test("Customer V4 preserves approved exact restrictive scopes", () => {
  for (const scopes of ["5:5", "6:6", "5:5,6:6", "6:6,5:5"]) {
    const result = validate({
      BOOKING_SELECTION_V4_ENABLED: "1",
      BOOKING_SELECTION_V4_PRODUCTION_SCOPES: scopes,
    });
    assert.equal(result.status, 0, `${scopes}: ${result.stderr}`);
  }
});

test("Customer V4 rejects malformed or unapproved nonblank scopes", () => {
  for (const scopes of [
    "6:7",
    "6:6,6:7",
    "5:5,5:5",
    " 6:6",
    "6:6 ",
    "6:6\n",
    "6:6\r",
    "6:6\nBOOKING_SELECTION_V4_ENABLED=0",
    "*",
    "5:5,6:6,7:7",
  ]) {
    const result = validate({
      BOOKING_SELECTION_V4_ENABLED: "1",
      BOOKING_SELECTION_V4_PRODUCTION_SCOPES: scopes,
    });
    assert.notEqual(result.status, 0, `unexpectedly accepted scope: ${scopes}`);
  }
});

test("Customer V4 rejects a scope when disabled and rejects invalid flags", () => {
  assert.notEqual(
    validate({
      BOOKING_SELECTION_V4_ENABLED: "0",
      BOOKING_SELECTION_V4_PRODUCTION_SCOPES: "6:6",
    }).status,
    0,
  );
  for (const enabled of ["", "true", "2"]) {
    assert.notEqual(
      validate({ BOOKING_SELECTION_V4_ENABLED: enabled }).status,
      0,
    );
  }
});

test("production deployment persists validated V4 variables before PM2 restart", () => {
  assert.ok(
    workflow.includes(
      "BOOKING_SELECTION_V4_ENABLED: ${{ vars.BOOKING_SELECTION_V4_ENABLED || '0' }}",
    ),
  );
  assert.ok(
    workflow.includes(
      "BOOKING_SELECTION_V4_PRODUCTION_SCOPES: ${{ vars.BOOKING_SELECTION_V4_PRODUCTION_SCOPES || '' }}",
    ),
  );
  assert.ok(
    workflow.includes("bash scripts/validate-booking-selection-v4-config.sh"),
  );
  assert.ok(
    workflow.includes(
      "printf 'BOOKING_SELECTION_V4_ENABLED=%s\\n' \"${BOOKING_SELECTION_V4_ENABLED}\"",
    ),
  );
  assert.ok(
    workflow.includes(
      "printf 'BOOKING_SELECTION_V4_PRODUCTION_SCOPES=%s\\n' \"${BOOKING_SELECTION_V4_PRODUCTION_SCOPES}\"",
    ),
  );
  assert.ok(workflow.includes("pm2 restart getprio-api --update-env"));
});
