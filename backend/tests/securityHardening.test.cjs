const test = require("node:test");
const assert = require("node:assert/strict");

test("password policy requires at least eight characters and preserves complexity", () => {
  const { assertValidPassword } = require("../src/services/passwordValidation");
  assert.doesNotThrow(() => assertValidPassword("Strong!12"));
  assert.throws(() => assertValidPassword("Short!1"), { code: "PASSWORD_INVALID", statusCode: 400 });
});

test("request logs remove OAuth and password-reset query values", () => {
  const { requestLogPath } = require("../src/middleware/requestLogPath");
  assert.equal(requestLogPath("/api/auth/oauth/google/callback?code=secret&state=secret"), "/api/auth/oauth/google/callback");
  assert.equal(requestLogPath("/api/auth/password-reset/confirm?token=secret"), "/api/auth/password-reset/confirm");
  assert.equal(requestLogPath("/api/public/queue?locationId=10"), "/api/public/queue?locationId=10");
});

test("unexpected errors expose only a generic response and correlation id", () => {
  const errorHandler = require("../src/middleware/errorHandler");
  const body = {};
  const response = {
    status(code) { this.statusCode = code; return this; },
    json(value) { body.value = value; return this; },
    setHeader() {}
  };
  errorHandler(Object.assign(new Error("database password leaked"), { statusCode: 500, code: "DB_FAILURE" }),
    { method: "GET", originalUrl: "/api/health", context: { correlationId: "corr-1" } }, response, () => {});
  assert.equal(response.statusCode, 500);
  assert.equal(body.value.message, "Internal server error.");
  assert.equal(body.value.correlationId, "corr-1");
  assert.equal(body.value.code, "DB_FAILURE");
});
