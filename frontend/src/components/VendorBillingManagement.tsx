import { useState, type FormEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import manualMethods from "../../../shared/manualSubscriptionPayments.json";
import type { ManualSubscriptionPaymentMethod } from "../../../shared/types";
import { apiRequest } from "../api/client";
import { useAccountTask } from "../vendor/AccountPresentation";
import { ConfigurationInput, ConfigurationSelect } from "../vendor/ConfigurationUi";
import { OperationAlert, OperationButton, OperationPanel } from "../vendor/OperationsUi";
import { Badge } from "../vendor/components/ui/badge";
import { ScrollArea } from "../vendor/components/ui/scroll-area";
import { QueueConfirmation, TaskDialog } from "../vendor/TaskDialog";

type Props = {
  tenantSlug: string;
  token: string;
  subscriptionId?: string;
  paidThrough?: Date | string | null;
  activePaidTerm: boolean;
  onChoosePayment: (method: ManualSubscriptionPaymentMethod) => void;
  canRenew: boolean;
};
type Transaction = {
  id: string;
  planSlug: string;
  billingInterval: string | null;
  paymentMethod: ManualSubscriptionPaymentMethod | null;
  status: "paid" | "pending" | "failed" | "canceled" | "expired";
  currency: string;
  amountCents: number;
  createdAt: string;
};
type History = { items: Transaction[]; page: number; hasMore: boolean };
const billingFields = {
  name: { label: "Legal or business name", limit: 160 },
  email: { label: "Billing email", limit: 254 },
  line1: { label: "Address line 1", limit: 160 },
  line2: { label: "Address line 2", limit: 160 },
  city: { label: "City", limit: 100 },
  state: { label: "Province or state", limit: 100 },
  postalCode: { label: "Postal code", limit: 20 },
  country: { label: "Country code (for example, PH)", limit: 2 }
};
type BillingProfile = Partial<Record<keyof typeof billingFields, string>>;
type Transition = {
  id: string;
  from_subscription_id: string;
  status: string;
  to_plan_slug: string;
  effective_at: string;
};
type TransitionPreview = {
  confirmation: { token: string };
  preview: { revision: string; state: Array<{ id: string; current_period_end: string | null }> };
};
const paymentOptions = (Object.entries(manualMethods) as [ManualSubscriptionPaymentMethod, string][])
  .map(([value, label]) => ({ value, label }));
const statusLabels = { paid: "Paid", pending: "Unpaid · Pending", failed: "Unpaid · Failed", expired: "Unpaid · Expired", canceled: "Unpaid · Canceled" };
const planLabels: Record<string, string> = { economical: "Economical", pro: "Pro", enterprise: "Enterprise" };

function dateLabel(value: Date | string) {
  return new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" }).format(new Date(value));
}

function errorMessage(error: unknown, fallback: string) {
  return error instanceof Error ? error.message : fallback;
}

export default function VendorBillingManagement(props: Readonly<Props>) {
  const [method, setMethod] = useState<ManualSubscriptionPaymentMethod>("qrph");
  const basePath = `/billing/tenant/${encodeURIComponent(props.tenantSlug)}`;
  return <>
    <BillingHistory path={basePath} token={props.token} />
    <BillingInformation path={basePath} token={props.token} />
    <OperationPanel className="queue-stack">
      <h3 className="account-panel-title">Payment methods</h3>
      <p className="ops-muted">Choose QR Ph, GCash, GrabPay, or Maya for a one-time subscription payment on PayMongo.</p>
      <ConfigurationSelect label="Payment method" data={paymentOptions} value={method}
        onChange={value => { if (value && Object.hasOwn(manualMethods, value)) setMethod(value as ManualSubscriptionPaymentMethod); }} />
      <div><OperationButton onClick={() => props.onChoosePayment(method)}>{props.canRenew ? "Renew subscription" : "View paid plans"}</OperationButton></div>
    </OperationPanel>
    <Cancellation {...props} path={basePath} />
  </>;
}

function BillingHistory({ path, token }: Readonly<{ path: string; token: string }>) {
  const [page, setPage] = useState(1);
  const [status, setStatus] = useState("all");
  const { data, isPending, error, refetch } = useQuery({
    queryKey: ["vendor", "billing-history", path, token, page, status],
    queryFn: ({ signal }) => apiRequest<History>(`${path}/transactions?page=${page}&status=${status}`, { token, signal }),
    retry: false
  });
  return <OperationPanel className="queue-stack">
    <div className="ops-row ops-between">
      <div><h3 className="account-panel-title">Transaction history</h3><p className="ops-muted">Subscription payments and checkout attempts.</p></div>
      <ConfigurationSelect label="Payment status" data={[{ value: "all", label: "All statuses" }, { value: "paid", label: "Paid" }, { value: "unpaid", label: "Unpaid" }]}
        value={status} onChange={value => { if (value) { setStatus(value); setPage(1); } }} />
    </div>
    {isPending && <p role="status">Loading transactions…</p>}
    {error && <OperationAlert color="red">{error.message} <OperationButton variant="outline" onClick={() => void refetch()}>Retry</OperationButton></OperationAlert>}
    {data && <>
      {data.items.length === 0 ? <p className="ops-muted">No transactions match this filter.</p> : <div className="ops-table"><ScrollArea horizontal className="booking-scroll-area" viewportProps={{ role: "region", "aria-label": "Scroll subscription transactions", tabIndex: 0 }}>
        <table className="ops-data-table" aria-label="Subscription transactions">
          <thead><tr><th scope="col">Initiated</th><th scope="col">Plan</th><th scope="col">Interval</th><th scope="col">Payment method</th><th scope="col">Amount</th><th scope="col">Status</th></tr></thead>
          <tbody>{data.items.map(item => <tr key={item.id}>
            <td data-label="Initiated">{dateLabel(item.createdAt)}</td>
            <td data-label="Plan">{planLabels[item.planSlug] || item.planSlug}</td>
            <td data-label="Interval" className="v:capitalize">{item.billingInterval || "Not recorded"}</td>
            <td data-label="Payment method">{item.paymentMethod ? manualMethods[item.paymentMethod] : "Not recorded"}</td>
            <td data-label="Amount">{new Intl.NumberFormat(undefined, { style: "currency", currency: item.currency }).format(item.amountCents / 100)}</td>
            <td data-label="Status"><Badge variant={item.status === "paid" ? "default" : "outline"}>{statusLabels[item.status]}</Badge></td>
          </tr>)}</tbody>
        </table>
      </ScrollArea></div>}
      <div className="ops-row ops-between">
        <span>Page {page}</span>
        <div className="ops-row">
          <OperationButton variant="outline" disabled={page === 1} onClick={() => setPage(page - 1)}>Previous</OperationButton>
          <OperationButton variant="outline" disabled={!data.hasMore} onClick={() => setPage(page + 1)}>Next</OperationButton>
        </div>
      </div>
    </>}
  </OperationPanel>;
}

function BillingInformation({ path, token }: Readonly<{ path: string; token: string }>) {
  const { data, isPending, error, refetch } = useQuery({
    queryKey: ["vendor", "billing-profile", path, token],
    queryFn: ({ signal }) => apiRequest<{ profile: BillingProfile }>(`${path}/profile`, { token, signal }),
    retry: false
  });
  return <OperationPanel className="queue-stack">
    <div><h3 className="account-panel-title">Billing information</h3><p className="ops-muted">Saved for future subscription checkouts for this workspace.</p></div>
    {isPending && <p role="status">Loading billing information…</p>}
    {error && <OperationAlert color="red">{error.message} <OperationButton variant="outline" onClick={() => void refetch()}>Retry</OperationButton></OperationAlert>}
    {data && <BillingProfileForm path={path} token={token} initialProfile={data.profile} />}
  </OperationPanel>;
}

function BillingProfileForm({ path, token, initialProfile }: Readonly<{ path: string; token: string; initialProfile: BillingProfile }>) {
  const queryClient = useQueryClient();
  const [profile, setProfile] = useState(initialProfile);
  const [savedProfile, setSavedProfile] = useState(initialProfile);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<{ error: boolean; message: string } | null>(null);
  const edited = (Object.keys(billingFields) as Array<keyof BillingProfile>)
    .some(field => (profile[field] || "") !== (savedProfile[field] || ""));
  useAccountTask(busy, edited);
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setFeedback(null);
    try {
      const response = await apiRequest<{ profile: BillingProfile }>(`${path}/profile`, { token, method: "PUT", body: profile });
      queryClient.setQueryData(["vendor", "billing-profile", path, token], response);
      setProfile(response.profile);
      setSavedProfile(response.profile);
      setFeedback({ error: false, message: "Billing information saved." });
    } catch (error) {
      setFeedback({ error: true, message: errorMessage(error, "Billing information could not be saved.") });
    } finally {
      setBusy(false);
    }
  }
  return <form className="queue-stack" data-vendor-draft-ignore onSubmit={save}>
    <div className="v:grid v:gap-4 v:sm:grid-cols-2">
      {(Object.keys(billingFields) as Array<keyof BillingProfile>).map(field => <ConfigurationInput key={field}
        label={billingFields[field].label} maxLength={billingFields[field].limit} type={field === "email" ? "email" : "text"}
        value={profile[field] || ""} disabled={busy} onChange={event => {
          const value = event.currentTarget.value;
          setProfile(current => ({ ...current, [field]: value }));
          setFeedback(null);
        }} />)}
    </div>
    {feedback && (feedback.error ? <OperationAlert color="red">{feedback.message}</OperationAlert> : <p role="status">{feedback.message}</p>)}
    <div><OperationButton type="submit" loading={busy} disabled={busy}>Save billing information</OperationButton></div>
  </form>;
}

function Cancellation({ path, token, activePaidTerm, subscriptionId, paidThrough }: Readonly<Pick<Props, "token" | "activePaidTerm" | "subscriptionId" | "paidThrough"> & { path: string }>) {
  const [reason, setReason] = useState("");
  const [opened, setOpened] = useState(false);
  const [discardOpen, setDiscardOpen] = useState(false);
  const [preview, setPreview] = useState<TransitionPreview | null>(null);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState("");
  const [created, setCreated] = useState<Transition | null>(null);
  const transitionsPath = `${path}/subscription-transitions`;
  const capabilities = useQuery({
    queryKey: ["vendor", "billing-lifecycle", token],
    queryFn: ({ signal }) => apiRequest<{ subscriptionLifecycle: boolean }>("/billing/capabilities", { token, signal }),
    enabled: activePaidTerm,
    retry: false
  });
  const transitions = useQuery({
    queryKey: ["vendor", "billing-transitions", path, token, subscriptionId],
    queryFn: ({ signal }) => apiRequest<{ items: Transition[] }>(transitionsPath, { token, signal }),
    enabled: activePaidTerm && Boolean(capabilities.data?.subscriptionLifecycle),
    retry: false
  });
  const pending = created || transitions.data?.items.find(item =>
    String(item.from_subscription_id) === subscriptionId && ["scheduled", "pending_payment"].includes(item.status));
  const previewDate = preview?.preview.state.find(item => String(item.id) === subscriptionId)?.current_period_end;
  const hasDraft = reason.length > 0 || Boolean(preview);
  useAccountTask(busy, opened && hasDraft);
  function resetCancellation() {
    setDiscardOpen(false);
    setOpened(false);
    setReason("");
    setPreview(null);
    setFailure("");
  }
  function requestClose() {
    if (busy) return;
    if (hasDraft) setDiscardOpen(true);
    else resetCancellation();
  }
  async function next() {
    if (busy || discardOpen || reason.trim().length < 8 || pending) return;
    setBusy(true);
    setFailure("");
    const body = { toPlanSlug: "free", reason: reason.trim() };
    try {
      if (!preview) {
        const result = await apiRequest<TransitionPreview>(`${transitionsPath}/preview`, { token, method: "POST", body });
        if (!result.preview.state.some(item => String(item.id) === subscriptionId && item.current_period_end)) {
          throw new Error("The paid term has changed. Refresh Billing before continuing.");
        }
        setPreview(result);
        return;
      }
      const result = await apiRequest<{ transition: Transition }>(transitionsPath, {
        token, method: "POST", headers: { "X-Transaction-Confirmation": preview.confirmation.token },
        body: { ...body, previewRevision: preview.preview.revision }
      });
      setCreated(result.transition);
      resetCancellation();
      void transitions.refetch();
    } catch (error) {
      setFailure(errorMessage(error, "The plan change could not be scheduled."));
      setPreview(null);
      if (preview) void transitions.refetch();
    } finally {
      setBusy(false);
    }
  }
  if (!activePaidTerm) return null;
  const loadError = capabilities.error || transitions.error;
  return <OperationPanel className="queue-stack">
    <h3 className="account-panel-title">Plan cancellation</h3>
    <p className="ops-muted">Keep your paid features through {paidThrough ? dateLabel(paidThrough) : "the end of the term"}, then move to the Free plan.</p>
    {loadError ? <OperationAlert color="red">{loadError.message} <OperationButton variant="outline" onClick={() => void (capabilities.error ? capabilities.refetch() : transitions.refetch())}>Retry</OperationButton></OperationAlert>
      : pending ? <p role="status">{pending.to_plan_slug === "free" ? "Move to Free scheduled" : "A plan change is already pending"} for {dateLabel(pending.effective_at)}.</p>
      : capabilities.data?.subscriptionLifecycle === false ? <p>Plan cancellation is currently unavailable.</p>
      : transitions.data ? <div><OperationButton variant="outline" onClick={() => setOpened(true)}>Schedule cancellation</OperationButton></div>
      : <p role="status">Checking scheduled plan changes…</p>}
    <TaskDialog opened={opened && !pending} onClose={requestClose} busy={busy} headingEyebrow="BILLING"
      title={preview ? "Confirm move to Free" : "Schedule plan cancellation"}
      description={previewDate ? `The move to Free will be scheduled for ${dateLabel(previewDate)}. Paid features remain available until that date.` : "Your paid features remain available through the current term."}
      footer={<><OperationButton variant="outline" onClick={requestClose} disabled={busy}>Keep current plan</OperationButton>
        <OperationButton onClick={() => void next()} loading={busy} disabled={busy || reason.trim().length < 8}>{preview ? "Confirm cancellation" : "Review cancellation"}</OperationButton></>}>
      <div className="queue-stack">
        <ConfigurationInput label="Reason for cancellation" value={reason} minLength={8} maxLength={500}
          disabled={busy || Boolean(preview)} onChange={event => setReason(event.currentTarget.value)} />
        {failure && <OperationAlert color="red">{failure}</OperationAlert>}
      </div>
    </TaskDialog>
    <QueueConfirmation opened={opened && discardOpen} eyebrow="BILLING"
      title="Discard cancellation draft?" description="Your entered reason will be discarded. Your current plan will stay in place."
      cancelLabel="Keep editing" confirmLabel="Discard draft"
      onClose={() => setDiscardOpen(false)} onConfirm={resetCancellation} />
  </OperationPanel>;
}
