import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"

const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8")
const api = readFileSync(new URL("../src/lib/platform-api.ts", import.meta.url), "utf8")
const page = readFileSync(new URL("../src/components/platform-rate-limit-recovery.tsx", import.meta.url), "utf8")
const backend = readFileSync(new URL("../../backend/src/routes/platformRoutes.js", import.meta.url), "utf8")

test("recovery route bypasses the aggregate-limited dashboard read models", () => {
  assert.match(app, /"Rate limit recovery": "\/rate-limit-recovery"/)
  assert.match(app, /if \(isRecoveryRoute\) return\s*\n\s*let mounted/)
  assert.match(app, /\[isRecoveryRoute, authStatus, refreshToken, usersPage, usersSearch\]/)
  assert.doesNotMatch(app, /\[activeRoute, authStatus, refreshToken/)
  assert.ok(app.indexOf('if (isRecoveryRoute) return <TooltipProvider>') < app.indexOf("const activeViewer = viewer ||"))
  assert.match(app, /if \(isRecoveryRoute\) return <TooltipProvider>[^]*?<SidebarProvider defaultOpen>[^]*?<PlatformSidebar[^]*?viewer=\{viewer\}[^]*?<SidebarInset[^]*?<PlatformRateLimitRecovery/)
  assert.match(app, /viewer \? navGroups\.map[^]*?<SidebarGroupLabel>Recovery<\/SidebarGroupLabel>/)
  assert.match(app, /viewer\?\.user\.displayName \?\? "Platform session"/)
  assert.match(app, /const activeViewer = viewer \|\| \(!usesLiveData \? \{ user: \{ id: "fixture"/)
  assert.match(app, /if \(usesLiveData && !viewer\) \{[^]*?Loading Platform navigation/)
  assert.match(app, /else if \(error\) \{[^]*?Open rate limit recovery/)
  assert.match(app, /else if \(activeRoute === "Settings" && settings\) mainContent = <div[^]*?Manage API rate limit/)
})

test("recovery actions use the guarded API contract and revision", () => {
  for (const method of ["get", "put", "delete"]) assert.match(backend, new RegExp(`router\\.${method}\\("/rate-limit-recovery"`))
  assert.match(api, /read: \(\) => readPlatformControl<PlatformRateLimitRecoveryStatus>\('\/platform\/rate-limit-recovery'\)/)
  assert.match(api, /'PUT'\)/)
  assert.match(api, /'DELETE'\)/)
  assert.match(page, /const normalizedReason = reason\.replace\(\/\\s\+\/g, " "\)\.trim\(\)/)
  assert.match(page, /status\.revision, normalizedReason/)
  assert.match(page, /status === 409/)
  assert.match(page, /status === 429/)
  assert.match(page, /status === 403/)
  assert.match(page, /className="grid min-w-0 items-start gap-5 xl:grid-cols-2"/)
})
