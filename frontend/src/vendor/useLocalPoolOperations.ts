import { queueReadRequest, queueReadCoolingDown, queueReadCooldownDelay } from "./queueReadRequest";
import { localPoolPreviewEnabled } from "./localPreviewEligibility";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { queueStreamScope, useQueueStreamHealthy } from "./queueCounterLiveUpdates";
import { ApiError } from "../api/client";
import { resourceDashboardModel, type VendorResourceOperations } from "./resourceDashboardModel";

export const localPoolDemoClientEnabled = localPoolPreviewEnabled;

export function useLocalPoolOperations(token: string | null, tenantSlug: string, locationSlug: string, enabled: boolean) {
  const client = useQueryClient();
  const streamHealthy = useQueueStreamHealthy(queueStreamScope(token || "", tenantSlug, locationSlug));
  useEffect(() => {
    if (!enabled || !token || !tenantSlug || !locationSlug) return;
    const refresh = () => {
      if (!queueReadCoolingDown()) void client.invalidateQueries({queryKey: ["local-pool-operations", token, tenantSlug, locationSlug]});
    };
    window.addEventListener("queue-plans-updated", refresh);
    return () => window.removeEventListener("queue-plans-updated", refresh);
  }, [client, enabled, token, tenantSlug, locationSlug]);
  return useQuery({
    queryKey: ["local-pool-operations", token, tenantSlug, locationSlug],
    enabled: Boolean(enabled && token && tenantSlug && locationSlug),
    queryFn: async ({signal}) => {
      const data = await queueReadRequest<VendorResourceOperations>(`/vendor/tenant/${encodeURIComponent(tenantSlug)}/locations/${encodeURIComponent(locationSlug)}/resource-operations/snapshot`, {token: token || "",signal});
      resourceDashboardModel(data, {tenantSlug, locationSlug, tenantId:data.scope?.tenantId, locationId:data.scope?.locationId});
      return data;
    },
    retry: false,
    refetchOnWindowFocus: false,
    refetchIntervalInBackground: false,
    refetchInterval: query => query.state.error instanceof ApiError && query.state.error.status === 404 ? false : queueReadCoolingDown() ? Math.max(10000, queueReadCooldownDelay() + 25) : streamHealthy ? 60000 : 15000,
  });
}
