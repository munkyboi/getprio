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

async function resolveLocations(client, tenantId, branchIds, entries) {
  const resolvedIds = new Set();
  return entries.reduce(async (previous, entry) => {
    const selected = await previous;
    const location = await locations.findLocationByTenantAndSlug(tenantId, entry.locationSlug, { client });
    if (!location || !location.isActive || !branchIds.includes(String(location._id))) {
      throw Object.assign(new Error("An active location in this business is required."), { statusCode: 404 });
    }
    const locationId = String(location._id);
    if (resolvedIds.has(locationId)) throw invalid("Each location may appear only once.");
    resolvedIds.add(locationId);
    selected.push({ ...entry, locationId });
    return selected;
  }, Promise.resolve([]));
}

async function applyStatuses(client, tenantId, serviceId, selected) {
  return selected.reduce(async (previous, entry) => {
    const results = await previous;
    const current = await mappings.findLocationServiceByLocationAndServiceId(tenantId, entry.locationId, serviceId, { client });
    const mapping = !current && !entry.isActive ? null : await mappings.setLocationServiceActive({
      tenantId, locationId: entry.locationId, serviceId, isActive: entry.isActive
    }, { client });
    results.push({ locationSlug: entry.locationSlug, locationService: mapping });
    return results;
  }, Promise.resolve([]));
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

    const selected = await resolveLocations(client, tenant._id, branchIds, entries);

    if (options.expected) {
      if (typeof options.expected.isActive !== 'boolean' || options.expected.isActive !== service.isActive || !Array.isArray(options.expected.locations) || options.expected.locations.length !== selected.length) {
        throw Object.assign(new Error('Service availability changed. Reload before saving.'), { statusCode: 409, code: 'SERVICE_AVAILABILITY_CONFLICT' });
      }
      for (let i = 0; i < selected.length; i++) {
        const current = await mappings.findLocationServiceByLocationAndServiceId(tenant._id, selected[i].locationId, service._id, { client });
        if (options.expected.locations[i]?.locationSlug !== selected[i].locationSlug || options.expected.locations[i]?.isActive !== (current ? current.isActive : null)) {
          throw Object.assign(new Error('Service availability changed. Reload before saving.'), { statusCode: 409, code: 'SERVICE_AVAILABILITY_CONFLICT' });
        }
      }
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

    const results = await applyStatuses(client, tenant._id, service._id, selected);
    await advanceBranchRevisions(client, String(tenant._id), normalizeLegacy ? branchIds : selected.map(entry => entry.locationId));
    return { service: updatedService, locations: results };
  });
}

module.exports = { setLocationServiceStatuses, validateChanges };
