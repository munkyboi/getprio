require("tsx/cjs");
require.extensions[".css"] = () => {};
const test = require("node:test");
const assert = require("node:assert/strict");
const { buildVendorFilterParams, filterVendorProfiles } = require("../src/customer/pages/CustomerExplorePage.tsx");

test("category filters preserve repeated values, search, unrelated intent and legacy links", () => {
  const original = new URLSearchParams("intent=join&category=Dental&search=old");
  const selected = buildVendorFilterParams(original, "  clinic ", ["Dental", "Salon", "Dental"]);
  assert.deepEqual(selected.getAll("category"), ["Dental", "Salon"]);
  assert.equal(selected.get("search"), "clinic");
  assert.equal(selected.get("intent"), "join");
  const cleared = buildVendorFilterParams(selected, "", []);
  assert.equal(cleared.toString(), "intent=join");
  assert.equal(original.get("category"), "Dental");
});

test("empty selection includes all, multiple categories form case-insensitive union", () => {
  const vendors = [{ slug: "a", category: "Dental" }, { slug: "b", category: "Salon" }, { slug: "c", category: "Sport" }];
  assert.equal(filterVendorProfiles(vendors, []).length, 3);
  assert.deepEqual(filterVendorProfiles(vendors, ["dental", "SALON"]).map((item) => item.slug), ["a", "b"]);
  assert.deepEqual(filterVendorProfiles(vendors, ["none"]), []);
});
