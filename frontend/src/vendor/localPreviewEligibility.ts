/** Explicit local-preview opt-in; never a production resource-readiness assertion. */
export function isLocalPoolPreviewEnabled({dev, localSurfaces, localPoolDemo, hostname}: {
  dev: boolean; localSurfaces?: string; localPoolDemo?: string; hostname: string;
}) {
  return Boolean((dev || localSurfaces === "1") && localPoolDemo === "1" &&
    ["localhost", "127.0.0.1", "[::1]"].includes(hostname));
}

export const localPoolPreviewEnabled = isLocalPoolPreviewEnabled({
  dev: import.meta.env?.DEV === true,
  localSurfaces: import.meta.env?.VITE_LOCAL_SURFACES,
  localPoolDemo: import.meta.env?.VITE_LOCAL_POOL_DEMO,
  hostname: typeof window === "undefined" ? "" : window.location.hostname,
});

type ScopedQueueType = {
  scope: { tenantSlug: string; locationSlug: string };
  type: string;
  capabilities: { resource?: boolean };
};

/** Local previews still require explicit opt-in; deployed intake follows the scoped server policy. */
export function resourceQueueClientEnabled({ hostname, localPreviewEnabled, tenantSlug, locationSlug, queueType }: {
  hostname: string;
  localPreviewEnabled: boolean;
  tenantSlug: string;
  locationSlug: string;
  queueType: ScopedQueueType | null | undefined;
}) {
  if (!hostname || !tenantSlug || !locationSlug ||
    queueType?.scope.tenantSlug !== tenantSlug || queueType.scope.locationSlug !== locationSlug) return false;
  const exactPreviewHost = ["localhost", "127.0.0.1", "[::1]"].includes(hostname);
  if (exactPreviewHost) return localPreviewEnabled;
  if (hostname.endsWith(".localhost") || hostname === "::1" || hostname === "0.0.0.0" || /^127\./.test(hostname)) return false;
  return queueType.type === "resource" && queueType.capabilities.resource === true;
}
