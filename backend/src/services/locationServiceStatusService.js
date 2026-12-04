const catalog = require("./serviceDeactivationService");
const admission = require("./entitlementAdmissionService");
const resolver = require("./entitlementResolver");
const services = require("../repositories/vendorServices");
const locations = require("../repositories/storeLocations");
const mappings = require("../repositories/locationServices");
const { advanceBranchRevisions } = require("../repositories/resourceLedger");

function invalid(message) {
  return Object.assign(new Error(message), { statusCode: 400, code: "LOCATION_SERVICE_STATUS_INVALID" });
}

function validateChanges(changes) {
  if (!Array.isArray(changes) || changes.length === 0) throw invalid("Choose at least one location.");
  const seen = new Set();
  return changes.map(change => {
    if (!change || typeof change !== "object" || Array.isArray(change) ||
        Object.keys(change).some(key => !["locationSlug", "isActive"].includes(key)) ||
        typeof change.locationSlug !== "string" || !change.locationSlug.trim() ||
        typeof change.isActive !== "boolean") throw invalid("Each location needs a location slug and a true or false status.");
    const slug = change.locationSlug.trim();
    if (seen.has(slug)) throw invalid("Each location may appear only once.");
    seen.add(slug);
    return { locationSlug: slug, isActive: change.isActive };
  });
}

/** Internal, unmounted command. Legacy reactivation must be an explicit enable action. */
async function setLocationServiceStatuses(tenant, serviceSlug, changes, options = {}) {
  const entries = validateChanges(changes);
  if (!["queue", "booking"].includes(options.catalogMode)) throw invalid("A queue or booking catalog mode is required.");
  if (options.reactivateLegacy !== undefined && typeof options.reactivateLegacy !== "boolean") throw invalid("reactivateLegacy must be true or false.");

  return catalog.withCatalogService(tenant, serviceSlug, options.actorUserId, async (client, branchIds, service) => {
    if (options.catalogMode === "queue") {
      const policy = await resolver.resolveTenantPolicy(tenant._id, { client, lockPolicy: true, queueTypePolicy: true });
      resolver.assertFeature(policy, "queue");
    }
    await admission.admit({ tenantId: tenant._id, featureKey: options.catalogMode, client, lockPolicy: true });

    const selected = [];
    const resolvedIds = new Set();
    for (const entry of entries) {
      const location = await locations.findLocationByTenantAndSlug(tenant._id, entry.locationSlug, { client });
      if (!location || !location.isActive || !branchIds.includes(String(location._id))) {
        throw Object.assign(new Error("An active location in this business is required."), { statusCode: 404 });
      }
      const locationId = String(location._id);
      if (resolvedIds.has(locationId)) throw invalid("Each location may appear only once.");
      resolvedIds.add(locationId);
      selected.push({ ...entry, locationId });
    }

    const normalizeLegacy = !service.isActive && selected.some(entry => entry.isActive);
    if (normalizeLegacy && options.reactivateLegacy !== true) {
      throw Object.assign(new Error("Explicit service reactivation is required."), { statusCode: 409, code: "LEGACY_SERVICE_REACTIVATION_REQUIRED" });
    }
    let updatedService = service;
    if (normalizeLegacy) {
      await mappings.disableServiceMappings(tenant._id, service._id, { client });
      updatedService = await services.updateService(service._id, { isActive: true }, { client });
    }

    const results = [];
    for (const entry of selected) {
      const current = await mappings.findLocationServiceByLocationAndServiceId(tenant._id, entry.locationId, service._id, { client });
      const mapping = !current && !entry.isActive ? null : await mappings.setLocationServiceActive({
        tenantId: tenant._id, locationId: entry.locationId, serviceId: service._id, isActive: entry.isActive
      }, { client });
      results.push({ locationSlug: entry.locationSlug, locationService: mapping });
    }
    await advanceBranchRevisions(client, String(tenant._id), normalizeLegacy ? branchIds : selected.map(entry => entry.locationId));
    return { service: updatedService, locations: results };
  });
}

module.exports = { setLocationServiceStatuses, validateChanges };
