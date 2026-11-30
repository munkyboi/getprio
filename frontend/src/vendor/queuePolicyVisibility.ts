/**
 * Queue policy is a setup surface for vendors with the resource capability.
 * Runtime intake/preview opt-ins govern queue operations, not visibility of
 * the policy editor.
 */
export function canShowQueuePolicy(
  setupAllowed: boolean,
  tenantSlug: string,
  locationSlug: string,
): boolean {
  return setupAllowed && Boolean(tenantSlug && locationSlug);
}
