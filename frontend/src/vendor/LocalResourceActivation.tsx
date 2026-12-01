import { useEffect, useRef, useState } from "react";
import type { ResourceConfiguration } from "../components/VendorResourceConfigurationForms";
import { ApiError } from "../api/client";
import {
  prepareResourceActivation,
  submitResourceActivation,
  resourceActivationCapability,
  type ResourceActivationAttempt,
} from "./resourceActivationCommand";
import { Button } from "./components/ui/button";
import { TaskDialog } from "./TaskDialog";

type Props = {
  configuration: ResourceConfiguration | undefined;
  poolId: string;
  tenant: string;
  location: string;
  token: string;
  disabled: boolean;
  visible?: boolean;
  onBusy: (busy: boolean) => void;
  onChanged: (result: ResourceConfiguration) => void;
  onRefresh: () => void;
  onDialogChange?: (opened: boolean) => void;
  onReviewQueuePolicy?: (serviceId: string) => void;
};

export function resourcePolicyBlockGuidance(reasonCode: string): string {
  switch (reasonCode) {
    case "SERVICE_POLICY_NOT_CONFIGURED": return "An explicit queue policy has not been saved for this service at this location.";
    case "NAMED_RESOURCES_UNAVAILABLE": return "Review the named resources assigned to this service and its pool.";
    case "REQUIRED_EXTRA_NOT_READY": return "A required add-on needs its own ready queue policy and resource setup.";
    case "REQUIRED_EXTRA_DURATION_EXCEEDS_PARENT": return "A required add-on lasts longer than this service allows. Review their duration policies.";
    case "INVALID_DURATION_POLICY": return "The saved duration policy needs correction.";
    case "INVALID_SERVICE_POLICY":
    case "UNSUPPORTED_SERVICE_POLICY": return "The saved queue policy needs correction.";
    case "RESOURCE_REQUIREMENT_INVALID": return "Review how many pool units this service requires.";
    case "WORKFLOW_SERVICE_NOT_READY": return "Review this service’s queue workflow assignment.";
    default: return "Review this service’s queue policy and resource setup.";
  }
}

// A rate-limit response is definitive and does not invalidate the resource revision.
// Other client errors may reflect changed setup, so require a refreshed revision.
export function failedRevisionAfterActivationError(cause: ApiError, revision: string): string | null {
  return cause.status === 429 ? null : revision;
}

export function LocalResourceActivation({
  configuration, poolId, tenant, location, token, disabled, visible = true,
  onBusy, onChanged, onRefresh, onDialogChange, onReviewQueuePolicy,
}: Props) {
  const [opened, setOpened] = useState(false);
  const [working, setWorking] = useState(false);
  const [error, setError] = useState("");
  const [uncertain, setUncertain] = useState(false);
  const [failedRevision, setFailedRevision] = useState<string | null>(null);
  const pending = useRef<ResourceActivationAttempt | null>(null);
  function setDialogOpen(value: boolean) {
    setOpened(value);
    onDialogChange?.(value);
  }
  const capability = resourceActivationCapability(configuration);
  const record = capability?.pools.find((pool) => pool.poolId === poolId);
  const name = configuration?.pools?.find((pool) => pool.id === poolId)?.name || "resource pool";
  const allowed = Boolean(
    capability &&
      ["vendor-resource-activation-v1", "local-resource-activation-v1"].includes(capability.capability) &&
      capability.available &&
      record?.status === "ready",
  );
  const currentRevision = `${configuration?.version || ""}:${record?.poolRevision || ""}`;
  const canStart = allowed && failedRevision !== currentRevision;

  useEffect(() => {
    if (!uncertain) return;
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [uncertain]);

  async function activate() {
    if (working || (!pending.current && (disabled || !canStart))) return;
    try {
      if (!pending.current) {
        if (!configuration) return;
        pending.current = prepareResourceActivation(
          configuration, poolId, tenant, location, crypto.randomUUID(),
        );
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Refresh resource setup.");
      return;
    }
    setWorking(true);
    setError("");
    onBusy(true);
    try {
      const result = await submitResourceActivation(token, pending.current);
      pending.current = null;
      setUncertain(false);
      setFailedRevision(null);
      setDialogOpen(false);
      onChanged(result);
      onBusy(false);
    } catch (cause) {
      const unknown = !(cause instanceof ApiError) || cause.status >= 500;
      setUncertain(unknown);
      setError(cause instanceof Error ? cause.message : "Resource tracking could not be enabled.");
      if (!unknown) {
        pending.current = null;
        setFailedRevision(cause instanceof ApiError ? failedRevisionAfterActivationError(cause, currentRevision) : null);
        onBusy(false);
        onRefresh();
      }
    } finally {
      setWorking(false);
    }
  }

  if (!visible && !pending.current) return null;
  const unavailableReason = record?.blockReason?.message ||
    (capability?.available
      ? "Activation details are unavailable. Refresh resources and review this pool."
      : "Resource tracking activation is unavailable for this location. Contact support if your setup is complete.");
  const blockReason: { code: string; message: string; diagnostic?: { reasonCode: string; serviceId: string; serviceName: string } } | null | undefined = record?.blockReason;
  const diagnostic = record?.status === "blocked" && blockReason?.code === "SERVICE_POLICY_SETUP_REQUIRED"
    ? blockReason.diagnostic : undefined;
  const serviceName = diagnostic?.serviceName.trim() || configuration?.services.find((service) => service.id === diagnostic?.serviceId)?.name || "this service";

  return (
    <div className="queue-stack">
      {record?.status === "enabled" && !pending.current ? (
        <p role="status">Resource tracking is active for {name}.</p>
      ) : (
        <>
          {!allowed && !pending.current ? <p className="request-metadata">{unavailableReason}</p> : null}
          {diagnostic && !pending.current ? (
            <div className="queue-stack">
              <p className="request-metadata"><strong>{serviceName}:</strong> {resourcePolicyBlockGuidance(diagnostic.reasonCode)}</p>
              {onReviewQueuePolicy && diagnostic.serviceId.trim() ? (
                <Button type="button" variant="outline" className="v:h-auto v:min-h-11 v:w-full v:min-w-0 v:whitespace-normal v:[overflow-wrap:anywhere] v:py-2.5" disabled={disabled || working || uncertain} onClick={() => onReviewQueuePolicy(diagnostic.serviceId)}>
                  Review {serviceName} queue policy
                </Button>
              ) : null}
            </div>
          ) : null}
          {failedRevision === currentRevision ? <p className="request-metadata">Review refreshed resource settings before trying again.</p> : null}
          <Button
            type="button"
            variant="outline"
            className="v:h-auto v:min-h-11 v:w-full v:min-w-0 v:whitespace-normal v:[overflow-wrap:anywhere] v:py-2.5 v:text-center"
            disabled={working || (!pending.current && (disabled || !canStart))}
            onClick={() => setDialogOpen(true)}
          >
            Enable tracking for {name}
          </Button>
        </>
      )}
      <TaskDialog
        opened={opened}
        busy={working || uncertain}
        onClose={() => { if (!working && !uncertain) setDialogOpen(false); }}
        title={`Enable tracking for ${name}?`}
        description="Confirm how this pool will be used before enabling live resource accounting."
        footer={
          <>
            {!uncertain ? (
              <Button type="button" variant="outline" disabled={working} onClick={() => setDialogOpen(false)}>
                Keep tracking off
              </Button>
            ) : null}
            <Button type="button" disabled={working || (!pending.current && (disabled || !canStart))} onClick={() => void activate()}>
              {working ? "Enabling tracking…" : uncertain ? "Retry same activation" : "Enable resource tracking"}
            </Button>
          </>
        }
      >
        <div className="queue-stack">
          <p>Future requests can reserve units from {name} after tracking is enabled. Existing holds and active work remain protected.</p>
          <p>Activating this pool does not change the selected queue type. Review readiness and choose Resource-based queue separately in Queue settings.</p>
          {error ? <p role="alert">{error}</p> : null}
          {uncertain ? <p role="status">The result is unknown. Retry this same activation before making other setup changes or leaving this page.</p> : null}
        </div>
      </TaskDialog>
    </div>
  );
}
