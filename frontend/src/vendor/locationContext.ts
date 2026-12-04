/** Non-sensitive location preference is scoped to the signed-in user and business. */
export function locationPreferenceKey(userId: string, tenant: string) {
  return `getprio.vendor.location:${encodeURIComponent(userId)}:${encodeURIComponent(tenant)}`;
}

export function readLocationPreference(userId: string, tenant: string): string {
  if (!userId || !tenant) return "";
  try { return window.localStorage.getItem(locationPreferenceKey(userId, tenant)) || ""; } catch { return ""; }
}

export function saveLocationPreference(userId: string, tenant: string, location: string): void {
  if (!userId || !tenant || !location) return;
  try { window.localStorage.setItem(locationPreferenceKey(userId, tenant), location); } catch { /* Optional preference. */ }
}

/** Explicit links apply only to their business; request bindings outrank ordinary location links. */
export function requestedLocation(search: string, tenant: string, preferred = ""): string {
  const params = new URLSearchParams(search);
  const business = params.get("business");
  if (business && business !== tenant) return preferred;
  return (params.get("request") && params.get("requestLocation")) || params.get("location") || preferred;
}

export function withLocationContext(search: string, tenant: string, location: string): string {
  const params = new URLSearchParams(search);
  params.delete("request");
  params.delete("requestLocation");
  params.set("business", tenant);
  params.set("location", location);
  return params.toString();
}

type ServicesTab = "catalog" | "weekly" | "exceptions" | "queue-policy";

/** Route state survives the dashboard remount caused by selecting a location. */
export function initialServicesTab(state: unknown): ServicesTab {
  const tab = state && typeof state === "object" && "vendorServicesTab" in state ? state.vendorServicesTab : null;
  return tab === "weekly" || tab === "exceptions" || tab === "queue-policy" ? tab : "catalog";
}

export function locationNavigationState(state: unknown, tab: ServicesTab, isServices: boolean): Record<string, unknown> {
  const existing = state && typeof state === "object" ? state as Record<string, unknown> : {};
  const { policyReviewTarget: _oldTarget, vendorServicesTab: _oldTab, ...rest } = existing;
  return isServices ? { ...rest, vendorServicesTab: tab } : rest;
}
