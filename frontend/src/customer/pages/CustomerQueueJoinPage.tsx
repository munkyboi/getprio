/* eslint-disable react-hooks/refs -- Presentation models forward ref objects to JSX without reading their current values. */
import { useEffect, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { Info } from "lucide-react";
import { useCustomerTheme } from "../CustomerTheme";
import JoinQueuePage, { alternateQueueEntryMessage, type JoinQueuePresentationModel } from "../../pages/JoinQueuePage";
import PaymentReturnPage from "../../pages/PaymentReturnPage";
import { formatDisplayTime } from "../../utils/dates";
import { showCustomerError } from "../../utils/customerNotifications";
import { Alert, Badge, Button, Input } from "../components/ui";
import { StatusBadge } from "../components/account/CustomerPage";
import { BusinessMedia } from "../components/details/BusinessMedia";
import { resolveCustomerBusinessMedia } from "../../utils/vendorTheme";
import { ControlledDrawer } from "../components/details/ControlledDrawer";
import { CustomerOtpField } from "../components/security/CustomerOtpField";
import { Field, FieldLabel } from "../components/shadcn/field";
import { Switch } from "../components/shadcn/switch";
import { Textarea } from "../components/shadcn/textarea";
import CustomerVendorDetailsPage from "./CustomerVendorDetailsPage";

type IssuedTicket = { path: string; state: unknown };

function JoinView({ model: m, issued }: { model: JoinQueuePresentationModel; issued: IssuedTicket | null }) {
  const navigate = useNavigate();
  const [step, setStep] = useState<"confirm" | "details">("confirm");
  const snapshot = m.queueSnapshot;
  const close = () => navigate(m.back, { replace: true, state: { restoreJoinFocus: true } });
  const checkingGuestSession = m.guestSessionCheck === "checking";
  const guestSessionFailed = m.guestSessionCheck === "failed";
  const blocked = m.submitting || m.authLoading || m.queueJoinUnavailable || (m.shouldUseTurnstile && !m.turnstileReady) || Boolean(m.csrfRecovery) || checkingGuestSession || guestSessionFailed;
  const waitingForSecurity = m.shouldUseTurnstile && !m.turnstileReady && !m.queueJoinUnavailable && !m.csrfRecovery && !checkingGuestSession && !guestSessionFailed;
  const actionableLoadError = m.error === "Live queue updates interrupted. Reconnecting…" ? "" : m.error;
  const detailsOpen = step === "details" && !m.otp && !issued;
  const securityError = detailsOpen && waitingForSecurity ? m.turnstileError : "";
  const { submissionError } = m;

  useEffect(() => {
    if (actionableLoadError) showCustomerError(actionableLoadError);
  }, [actionableLoadError]);

  useEffect(() => {
    if (securityError) showCustomerError(securityError, "Security check");
  }, [securityError]);

  useEffect(() => {
    if (submissionError) showCustomerError(submissionError);
  }, [submissionError]);
  useEffect(() => {
    if (guestSessionFailed) showCustomerError("The security session check could not finish. Please try again.", "Security check");
  }, [guestSessionFailed]);

  let joinButtonLabel = m.canSkipOtp ? "Get priority number" : "Send verification code";
  if (m.submitting) joinButtonLabel = m.canSkipOtp ? "Joining…" : "Sending code…";
  else if (m.authLoading || checkingGuestSession) joinButtonLabel = "Checking your session…";
  const reloadPage = () => window.location.reload();
  let detailsAction = <Button key="submit-join-details" form="customer-join-details" type="submit" disabled={blocked}>{joinButtonLabel}</Button>;
  if (m.csrfRecovery === "required" || m.csrfRecovery === "restoring") {
    detailsAction = (
      <Button key="restore-join-session" type="button" disabled={m.csrfRecovery === "restoring"} onClick={() => void m.restoreSecuritySession()}>
        {m.csrfRecovery === "restoring" ? "Restoring security session…" : "Restore security session"}
      </Button>
    );
  } else if (m.csrfRecovery === "refresh-required" || (securityError && !m.turnstileConfigured)) {
    detailsAction = <Button key="refresh-join-page" type="button" onClick={reloadPage}>Refresh page</Button>;
  } else if (guestSessionFailed) {
    detailsAction = <Button key="retry-guest-session" type="button" onClick={m.retryGuestSessionCheck}>Retry session check</Button>;
  } else if (securityError && m.turnstileConfigured) {
    detailsAction = <Button key="retry-join-security" type="button" onClick={m.retryTurnstile}>Retry security check</Button>;
  }
  const alternateEntry = m.alternateEntry && !issued;
  const title = issued ? "You’re in the queue" : alternateEntry ? "Visit this location" : m.otp ? "Verify your email" : step === "confirm" ? "Join queue" : "Your details";
  const footer = issued ? (
    <Button onClick={() => navigate(issued.path, { replace: true, state: issued.state })}>View issued ticket</Button>
  ) : alternateEntry ? (
    <>
      {m.bookingPath ? <Button render={<Link to={m.bookingPath} replace />}>Book services</Button> : null}
      <Button variant={m.bookingPath ? "outline" : "default"} render={<Link to={m.back} replace />}>View vendor</Button>
    </>
  ) : m.otp ? (
    <><Button form="customer-join-otp" type="submit" disabled={m.submitting || m.queueJoinUnavailable || m.otpCode.length !== 6}>{m.submitting ? "Verifying…" : "Verify and join queue"}</Button><Button variant="outline" disabled={m.submitting} onClick={close}>Cancel and return</Button></>
  ) : step === "confirm" ? (
    <><Button key="confirm-queue" type="button" disabled={!snapshot || m.submitting || m.queueJoinUnavailable} onClick={() => setStep("details")}>Continue</Button><Button variant="outline" disabled={m.submitting} onClick={close}>Cancel and return</Button></>
  ) : (
    <>{detailsAction}<Button variant="outline" disabled={m.submitting} onClick={close}>Cancel and return</Button></>
  );

  return <>
    <CustomerVendorDetailsPage />
    <ControlledDrawer title={title} description={`${m.pageTitle}${m.locationName ? ` · ${m.locationName}` : ""}`} open containFocus busy={m.submitting} onOpenChange={(open) => { if (!open) close(); }} footer={footer}>
      {!m.tenantInfo || !snapshot ? (m.error ? <Button type="button" variant="outline" onClick={reloadPage}>Retry loading queue</Button> : <p role="status">Loading queue…</p>) : <div className="customer-join-drawer-content">
        <BusinessMedia variant="join" theme={resolveCustomerBusinessMedia(snapshot.publicBoardTheme?.theme, snapshot.businessProfileTheme?.theme)} name={m.pageTitle} />
        <section className="customer-join-context" aria-label="Selected queue">
          <h3>{m.pageTitle}</h3><p>{m.locationName}</p>
          {m.queueStateBadge.label === "Open" ? (
            <Badge data-intent="success">{m.queueStateBadge.label}</Badge>
          ) : (
            <StatusBadge status={m.queueStateBadge.label} />
          )}
          <div className="customer-join-metrics"><div><span>Waiting</span><strong>{snapshot.stats.waitingCount ?? "Not available"}</strong></div><div><span>Estimated wait</span><strong>{snapshot.stats.estimatedWaitMinutes != null ? `${snapshot.stats.estimatedWaitMinutes} min` : "Not available"}</strong></div>{snapshot.stats.currentTicketNumber ? <div><span>Now serving</span><strong>{snapshot.stats.currentTicketNumber}</strong></div> : null}</div>
        </section>
        {m.queueJoinUnavailable && !issued && !alternateEntry ? <Alert data-intent={m.queueIntakePaused ? "warning" : "error"}><Info /><span>{m.queueStateBadge.message}</span></Alert> : null}
        {m.requiresQueuePayment && !issued && !alternateEntry ? <Alert data-intent="info"><Info /><div><strong>Queue fee: {m.tenantInfo.queueFee.displayAmount}</strong><p>We’ll verify your contact details before opening checkout. Your ticket is issued after payment is confirmed.</p></div></Alert> : null}
        {issued ? <p role="status">Your ticket has been issued. You can view it now.</p> : alternateEntry
          ? <Alert data-intent="info" role="status"><Info /><span>{alternateQueueEntryMessage}</span></Alert>
          : m.otp ? <form id="customer-join-otp" className="customer-page-stack" onSubmit={m.handleVerifyOtp}>
          <p>Enter the code sent to your {m.otp.deliveryChannel} {m.maskedDeliveryTarget}.</p><p>Expires at {formatDisplayTime(m.otp.expiresAt)}.</p>
          <CustomerOtpField label="Verification code" name="otpCode" value={m.otpCode} onChange={m.setOtpCode} onVerify={() => m.handleVerifyOtp()} verificationKey={m.otp.otpId} autoFocus disabled={m.submitting || m.queueJoinUnavailable} required />
          <Button type="button" variant="link" disabled={m.submitting || m.resendSecondsRemaining > 0} onClick={() => void m.resendOtp()}>{m.resendLabel}</Button>
        </form> : step === "confirm" ? <><p>Confirm this branch before joining.</p>{!m.requiresQueuePayment ? <Alert data-intent="info"><Info /><span>No queue entry payment is requested unless checkout is shown.</span></Alert> : null}</> : <form id="customer-join-details" onSubmit={m.handleSubmit} className="customer-page-stack">
          <p>{m.signedInCustomer ? "Your saved details are filled in. Changes here apply to this visit only." : "Enter the details you want on this ticket."}</p>
          <Field><FieldLabel htmlFor="join-name">Name</FieldLabel><Input id="join-name" name="customerName" autoComplete="name" required disabled={m.submitting} value={m.form.customerName} onChange={(e) => m.setForm((f) => ({ ...f, customerName: e.target.value }))} /></Field>
          <Field><FieldLabel htmlFor="join-email">Email</FieldLabel><Input id="join-email" name="customerEmail" type="email" autoComplete="email" required={m.requiresEmail} disabled={m.submitting} value={m.form.customerEmail} onChange={(e) => m.setForm((f) => ({ ...f, customerEmail: e.target.value }))} /></Field>
          <Field><FieldLabel htmlFor="join-phone">Phone</FieldLabel><Input id="join-phone" name="customerPhone" type="tel" autoComplete="tel" required={m.requiresPhone} disabled={m.submitting} value={m.form.customerPhone} onChange={(e) => m.setForm((f) => ({ ...f, customerPhone: e.target.value }))} /></Field>
          <Field><FieldLabel htmlFor="join-notes">Notes</FieldLabel><Textarea id="join-notes" name="notes" disabled={m.submitting} value={m.form.notes} onChange={(e) => m.setForm((f) => ({ ...f, notes: e.target.value }))} /></Field>
          <FieldLabel className="customer-switch-row"><span>Email me when I’m almost next</span><Switch className="customer-switch" checked={m.form.notifyByEmail} disabled={m.submitting} onCheckedChange={(checked) => m.setForm((f) => ({ ...f, notifyByEmail: checked }))} /></FieldLabel>
          {m.shouldUseTurnstile ? <div className="customer-join-security">
            {m.turnstileConfigured ? <div ref={m.turnstileContainerRef} /> : null}
            {waitingForSecurity && !m.submitting && !securityError ? <output>Preparing security check…</output> : null}
          </div> : null}
        </form>}
      </div>}
    </ControlledDrawer>
  </>;
}

export default function CustomerQueueJoinPage() {
  const [issued, setIssued] = useState<IssuedTicket | null>(null);
  const { theme } = useCustomerTheme();
  return <JoinQueuePage enableGuestCsrfRecovery turnstileTheme={theme} onTicketIssued={(path, state) => setIssued({ path, state })} renderPresentation={(model) => <JoinView model={model} issued={issued} />} />;
}

export function CustomerPaymentReturnPage() {
  return <PaymentReturnPage />;
}
