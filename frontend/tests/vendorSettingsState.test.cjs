require("tsx/cjs");
const test = require("node:test");
const assert = require("node:assert/strict");
const {
  queueSettingsPayload,
  tenantSettingsFromSnapshot,
} = require("../src/vendor/settingsState.ts");

test("queue-only settings updates omit owner profile fields but retain all intake flags", () => {
  const current = {
    name: "Business",
    businessCategoryId: "category",
    publicProfileCategory: "Sports",
    publicProfileDisplayName: "Public business",
    publicProfileDescription: "Description",
    queuePrefix: "Q",
    averageServiceMinutes: 15,
    notificationThreshold: 3,
    autoPauseEnabled: true,
    autoPauseThreshold: 20,
    autoResumeEnabled: true,
    autoResumeVacancyPercent: 25,
  };
  const request = queueSettingsPayload(current);
  for (const key of [
    "name",
    "businessCategoryId",
    "publicProfileCategory",
    "publicProfileDisplayName",
    "publicProfileDescription",
  ])
    assert.equal(Object.hasOwn(request, key), false);
  assert.deepEqual(request, {
    queuePrefix: "Q",
    averageServiceMinutes: 15,
    notificationThreshold: 3,
    autoPauseEnabled: true,
    autoPauseThreshold: 20,
    autoResumeEnabled: true,
    autoResumeVacancyPercent: 25,
  });
  assert.equal(
    queueSettingsPayload({
      ...current,
      autoPauseEnabled: false,
      autoResumeEnabled: false,
    }).autoResumeEnabled,
    false,
  );
});

test("saved settings snapshots preserve explicit disabled intake state and existing defaults", () => {
  const settings = tenantSettingsFromSnapshot({
    name: "Business",
    queuePrefix: "Q",
    averageServiceMinutes: 15,
    notificationThreshold: 3,
    autoPauseEnabled: false,
    autoPauseThreshold: null,
    autoResumeEnabled: false,
    autoResumeVacancyPercent: null,
  });
  assert.equal(settings.autoPauseEnabled, false);
  assert.equal(settings.autoResumeEnabled, false);
  assert.equal(settings.autoPauseThreshold, 20);
  assert.equal(settings.autoResumeVacancyPercent, 20);
  assert.equal(settings.publicProfileDisplayName, "");
  assert.equal(settings.businessCategoryId, null);
});

test("Business profile and Queue preferences capture control values before deferred state updates", () => {
  const { readFileSync } = require("node:fs");
  const { join } = require("node:path");
  const { runInNewContext } = require("node:vm");
  const ts = require("typescript");
  const path = join(__dirname, "../src/pages/VendorDashboardPage.tsx");
  const ast = ts.createSourceFile(path, readFileSync(path, "utf8"), ts.ScriptTarget.Latest, true);
  const handlers = new Map();

  function visit(node) {
    if (ts.isJsxSelfClosingElement(node) && ["ConfigurationInput", "ConfigurationCheck"].includes(node.tagName.getText(ast))) {
      const attributes = node.attributes.properties.filter(ts.isJsxAttribute);
      const name = attributes.find((attribute) => attribute.name.getText(ast) === "name")?.initializer;
      const change = attributes.find((attribute) => attribute.name.getText(ast) === "onChange")?.initializer;
      if (name && ts.isStringLiteral(name) && change && ts.isJsxExpression(change)) {
        handlers.set(name.text, change.expression?.getText(ast));
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(ast);

  for (const [name, input, expected] of [
    ["businessName", { value: "New name" }, { name: "New name" }],
    ["publicProfileDisplayName", { value: "Public name" }, { publicProfileDisplayName: "Public name" }],
    ["queuePrefix", { value: "abc" }, { queuePrefix: "ABC" }],
    ["autoPauseEnabled", { checked: false }, { autoPauseEnabled: false, autoPauseThreshold: "", autoResumeEnabled: false, autoResumeVacancyPercent: "" }],
    ["autoResumeEnabled", { checked: true }, { autoResumeEnabled: true, autoResumeVacancyPercent: 20 }],
  ]) {
    assert.ok(handlers.get(name), `Missing change handler for ${name}`);
    let applyUpdate;
    const handler = runInNewContext(handlers.get(name), { setSettings: (update) => { applyUpdate = update; } });
    const event = { currentTarget: input };
    handler(event);
    event.currentTarget = null;

    assert.deepEqual({ ...applyUpdate({ name: "Original name" }) }, { name: "Original name", ...expected });
  }
});
