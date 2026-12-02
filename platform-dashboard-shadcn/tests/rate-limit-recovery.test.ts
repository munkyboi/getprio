import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"

const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8")
const api = readFileSync(new URL("../src/lib/platform-api.ts", import.meta.url), "utf8")
const page = readFileSync(new URL("../src/components/platform-rate-limit-recovery.tsx", import.meta.url), "utf8")
const backend = readFileSync(new URL("../../backend/src/routes/platformRoutes.js", import.meta.url), "utf8")

test("recovery route bypasses the aggregate-limited dashboard read models", () => {
  assert.match(app, /"Rate limit recovery": "\/rate-limit-recovery"/)
  assert.match(app, /if \(activeRoute === "Rate limit recovery"\) return\s*\n\s*let mounted/)
  assert.ok(app.indexOf('if (activeRoute === "Rate limit recovery") return <div') < app.indexOf("const activeViewer = viewer ||"))
  assert.match(app, /error \? <Alert[^]*?Open rate limit recovery/)
  assert.match(app, /activeRoute === "Settings" && settings \? <div[^]*?Manage API rate limit/)
})

test("recovery actions use the guarded API contract and revision", () => {
  for (const method of ["get", "put", "delete"]) assert.match(backend, new RegExp(`router\\.${method}\\("/rate-limit-recovery"`))
  assert.match(api, /read: \(\) => readPlatformControl<PlatformRateLimitRecoveryStatus>\('\/platform\/rate-limit-recovery'\)/)
  assert.match(api, /'PUT'\)/)
  assert.match(api, /'DELETE'\)/)
  assert.match(page, /status\.revision, reason\.trim\(\)/)
  assert.match(page, /status === 409/)
  assert.match(page, /status === 429/)
  assert.match(page, /status === 403/)
})
