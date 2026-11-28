const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

test("Vendor locations keep management actions without a location theme editor", () => {
  const frontendRoot = path.resolve(__dirname, "..");
  const grid = fs.readFileSync(path.join(frontendRoot, "src", "vendor", "LocationsGrid.tsx"), "utf8");
  const dashboard = fs.readFileSync(path.join(frontendRoot, "src", "pages", "VendorDashboardPage.tsx"), "utf8");

  assert.doesNotMatch(grid, /IconPalette|onTheme|Set up theme/);
  assert.match(grid, /onCheckedChange=\{enabled=>onToggle\(item,enabled\)\}/);
  assert.match(grid, /label=\{`Edit \$\{item\.name\} location`\}/);
  assert.match(grid, /onClick=\{\(\)=>onSelect\(item\.slug\)\}/);
  assert.match(grid, /label=\{`Regenerate queue QR for \$\{item\.name\}`\}/);
  assert.match(dashboard, /<LocationsGrid[\s\S]*?onToggle=\{\(item,enabled\)=>void handleToggleLocationActive\(item,enabled\)\}[\s\S]*?onEdit=\{item=>openLocationDialog\(item\)\}[\s\S]*?onSelect=\{selectConfigurationLocation\}[\s\S]*?onQr=\{item=>void handleRegenerateLocationQueueQr\(item\)\}/);
  assert.doesNotMatch(dashboard, /themeDialogOpen|themeLocation|themeForm|openThemeDialog|renderThemeDialog|renderThemePreview|applyThemeToAllLocations|Setup theme/);
});

test("Vendor business profile keeps shared default logo and background editing", () => {
  const frontendRoot = path.resolve(__dirname, "..");
  const dashboard = fs.readFileSync(path.join(frontendRoot, "src", "pages", "VendorDashboardPage.tsx"), "utf8");

  assert.match(dashboard, /label="Profile background"/);
  assert.match(dashboard, /label="Company logo"/);
  assert.match(dashboard, /uploadBusinessProfileAsset\("background", file\)/);
  assert.match(dashboard, /uploadBusinessProfileAsset\("logo", file\)/);
  assert.match(dashboard, /vendorDashboardOperations\.saveTheme\(token, selectedTenantSlug, "",/);
  assert.match(dashboard, /businessProfileTheme\.logoFit === "cover" \? "0px" : undefined/);
  assert.match(dashboard, /publicBoardThemePresets/);
});
