const assert = require("node:assert/strict");
const test = require("node:test");
const fs = require("node:fs");
const path = require("node:path");

const css = fs.readFileSync(path.resolve(__dirname, "../src/pages/LandingPageMotion.css"), "utf8");
const landing = fs.readFileSync(path.resolve(__dirname, "../src/pages/LandingPage.tsx"), "utf8");

function darkRule(selector) {
  const rule = css.split("}").find((part) => part.includes(`html[data-public-theme="dark"] ${selector} {`));
  assert.ok(rule, `Missing dark pricing rule for ${selector}`);
  return rule.slice(rule.lastIndexOf("{") + 1);
}

function hex(rule, property) {
  const match = rule.match(new RegExp(`(?:^|;)\\s*${property}:\\s*(#[0-9a-f]{6})`, "i"));
  assert.ok(match, `Missing ${property} color in ${rule}`);
  return match[1];
}

function luminance(color) {
  const channels = color.slice(1).match(/../g).map((channel) => parseInt(channel, 16) / 255);
  const [red, green, blue] = channels.map((value) => value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
}

function contrast(first, second) {
  const values = [luminance(first), luminance(second)].sort((a, b) => b - a);
  return (values[0] + 0.05) / (values[1] + 0.05);
}

test("dark marketing pricing keeps amounts, checks, and all actions readable", () => {
  const card = darkRule(".lp-page .prio-pricing-card");
  const featured = darkRule(".lp-page .prio-pricing-card-featured");
  const price = darkRule(".lp-page .prio-pricing-card .prio-price");
  const check = darkRule(".lp-page .prio-pricing-card:not(.prio-pricing-card-featured) .mantine-ThemeIcon-root");
  const action = darkRule('.lp-page .prio-pricing-card .mantine-Button-root[data-variant="outline"]');
  const proAction = darkRule('.lp-page .prio-pricing-card-featured .mantine-Button-root[data-variant="filled"]');
  const proActionActive = darkRule('.lp-page .prio-pricing-card-featured .mantine-Button-root[data-variant="filled"]:is(:hover, :focus-visible)');
  for (const background of [hex(card, "background"), hex(featured, "background")]) {
    assert.ok(contrast(hex(price, "color"), background) >= 4.5, "Price needs readable contrast on every card");
    assert.ok(contrast(hex(action, "color"), background) >= 4.5, "Outline action text needs readable contrast");
    assert.ok(contrast(hex(action, "border-color"), background) >= 3, "Outline action border needs visible contrast");
  }
  assert.ok(contrast(hex(check, "color"), hex(check, "background")) >= 4.5, "Check icon needs readable contrast");
  for (const rule of [proAction, proActionActive]) {
    assert.ok(contrast(hex(rule, "color"), hex(rule, "background")) >= 4.5, "Filled Pro action needs readable contrast in every state");
  }
  assert.match(landing, /variant=\{plan\.slug === "pro" \? "filled" : "outline"\}/);
  assert.match(landing, /href=\{appUrl\("vendor", "\/register"\)\}/);
  assert.match(landing, /onClick=\{\(\) => setEnterpriseDialogOpen\(true\)\}/);
});
