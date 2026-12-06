import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupInput } from "../shadcn/input-group";
import { ToggleGroup, ToggleGroupItem } from "../shadcn/toggle-group";
import { Field, FieldLabel } from "../shadcn/field";
import { useId, useState } from "react";
import {
  PersonalInfoChildActions,
  PersonalInfoChildDrawer,
  usePersonalInfoCommand,
} from "./PersonalInfoDrawer";
import type { EmailChangePresentationModel } from "../../../components/EmailChangePanel";
import type { PhoneChangePresentationModel } from "../../../components/PhoneChangePanel";
import type { EmailMfaPresentationModel } from "../../../components/EmailMfaSettingsPanel";
import type { AccountDeletionPresentationModel } from "../../../components/AccountDeletionPanel";
import {
  Eye as IconEye,
  EyeOff as IconEyeOff,
  Info as IconInfoCircle,
} from "lucide-react";
import { Alert, Button, Input } from "../ui";
import { ControlledDrawer } from "../details/ControlledDrawer";
import { CustomerDrawerActions } from "../vendor/ResponsiveDrawer";
import { CustomerOtpField } from "./CustomerOtpField";
export function PasswordField({
  label,
  value,
  onChange,
  disabled = false,
  required = false,
  autoComplete = "current-password",
  ariaDescribedBy,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  disabled?: boolean;
  required?: boolean;
  autoComplete?: "current-password" | "new-password";
  ariaDescribedBy?: string;
}) {
  const id = useId();
  const [show, setShow] = useState(false);
  return (
    <Field className="customer-shadcn-field"><FieldLabel htmlFor={id}>
      {label}
    </FieldLabel>
      <InputGroup className="customer-password-input">
        <InputGroupInput
          id={id}
          type={show ? "text" : "password"}
          autoComplete={autoComplete}
          aria-describedby={ariaDescribedBy}
          value={value}
          required={required}
          disabled={disabled}
          onChange={(e) => onChange(e.target.value)}
        />
        <InputGroupAddon align="inline-end"><InputGroupButton
          variant="ghost"
          size="icon-sm"
          style={{ minWidth: 44, minHeight: 44 }}
          type="button"
          aria-pressed={show}
          aria-label={`${show ? "Hide" : "Show"} ${label.toLowerCase()}`}
          onClick={() => setShow(!show)}
        >
          {show ? <IconEyeOff /> : <IconEye />}
        </InputGroupButton></InputGroupAddon>
      </InputGroup>
    </Field>
  );
}
function Messages({ error, success }: { error: string; success?: string }) {
  return (
    <>
      {error ? (
        <Alert data-intent="error">
          <IconInfoCircle />
          {error}
        </Alert>
      ) : null}
      {success ? (
        <Alert data-intent="success">
          <IconInfoCircle />
          {success}
        </Alert>
      ) : null}
    </>
  );
}
function CustomerEmailStartStep({ model: m }: Readonly<{ model: EmailChangePresentationModel }>) {
  return (
    <>
      <p>Current email: {m.currentEmail || "Not set"}</p>
      <Field className="customer-shadcn-field"><FieldLabel className="customer-field">
        New email address
        <Input
          type="email"
          autoComplete="email"
          required
          disabled={m.busy}
          value={m.newEmail}
          onChange={(e) => m.setNewEmail(e.target.value)}
        />
      </FieldLabel></Field>
      <ToggleGroup className="customer-action-row" value={[m.method]} onValueChange={(values) => { const value=values[0]; if (value === "current_email" || value === "mfa") m.setMethod(value); }}>
        <ToggleGroupItem variant="outline" className="customer-button customer-button-outline customer-button-default" value="current_email" disabled={m.busy}>
          I can access my current email
        </ToggleGroupItem>
        <ToggleGroupItem variant="outline" className="customer-button customer-button-outline customer-button-default" value="mfa" disabled={m.busy}>
          I can’t access it
        </ToggleGroupItem>
      </ToggleGroup>
      {m.method === "mfa" ? (
        <>
          <PasswordField
            label="Current password"
            value={m.password}
            onChange={m.setPassword}
            disabled={m.busy}
            required
          />
          <CustomerOtpField
            label="Authenticator code"
            value={m.totpCode}
            onChange={m.setTotpCode}
            disabled={m.busy}
            onVerify={m.startChange}
            autoVerifyEnabled={Boolean(m.newEmail.trim() && m.password)}
            required
          />
        </>
      ) : (
        <Alert data-intent="info">
          <IconInfoCircle />
          We’ll send a one-time code to your current email first.
        </Alert>
      )}
      <PersonalInfoChildActions>
        <Button
          disabled={
            m.busy ||
            !m.newEmail.trim() ||
            (m.method === "mfa" && (!m.password || m.totpCode.length !== 6))
          }
          onClick={() => void m.startChange()}
        >
          {m.busy ? "Sending…" : "Continue"}
        </Button>
      </PersonalInfoChildActions>
    </>
  );
}

function CustomerEmailVerificationStep({ model: m }: Readonly<{ model: EmailChangePresentationModel }>) {
  if (!m.challenge || (m.step !== "current_email" && m.step !== "new_email")) return null;
  const isCurrentEmail = m.step === "current_email";
  const verify = isCurrentEmail ? m.verifyCurrent : m.verifyNew;
  let actionLabel = isCurrentEmail ? "Verify current email" : "Verify new email";
  if (m.busy) actionLabel = "Verifying…";
  return (
    <>
      <p>
        Enter the code sent to {m.challenge.deliveryTarget}. It expires in
        10 minutes.
      </p>
      <CustomerOtpField
        label={isCurrentEmail ? "Current email code" : "New email code"}
        value={m.code}
        onChange={m.setCode}
        disabled={m.busy}
        onVerify={verify}
        verificationKey={`${m.challenge.challengeId}:${isCurrentEmail ? "current" : "new"}`}
      />
      <PersonalInfoChildActions>
        <>
          <Button
            disabled={m.busy || m.code.length !== 6}
            onClick={() => void verify()}
          >
            {actionLabel}
          </Button>
          <Button variant="outline" disabled={m.busy} onClick={m.reset}>
            Cancel
          </Button>
        </>
      </PersonalInfoChildActions>
    </>
  );
}

export function CustomerEmailChangeView({
  model: m,
}: {
  model: EmailChangePresentationModel;
}) {
  const dirty =
    m.step !== "complete" &&
    Boolean(m.newEmail || m.password || m.totpCode || m.code || m.challenge);
  const discard = () => {
    m.reset();
    m.setNewEmail("");
    m.setPassword("");
    m.setTotpCode("");
    m.setCode("");
  };
  usePersonalInfoCommand("email", m.busy, dirty, discard);
  return (
    <PersonalInfoChildDrawer
      title="Change email address"
      description="Your current email stays active until both verification steps are complete."
      trigger="Change email"
      busy={m.busy}
      dirty={dirty}
      onDiscard={discard}
    >
      <section className="customer-page-stack">
        <Messages error={m.error} success={m.success} />
        {m.step === "start" ? <CustomerEmailStartStep model={m} /> : null}
        <CustomerEmailVerificationStep model={m} />
      </section>
    </PersonalInfoChildDrawer>
  );
}
export function CustomerPhoneChangeView({
  model: m,
}: {
  model: PhoneChangePresentationModel;
}) {
  const dirty =
    Boolean(m.newPhone || m.password || m.totpCode || m.code || m.challenge) &&
    (!m.success || m.newPhone.trim() !== (m.currentPhone || "").trim());
  const discard = () => {
    m.reset();
    m.setNewPhone("");
    m.setPassword("");
    m.setTotpCode("");
    m.setCode("");
  };
  usePersonalInfoCommand("phone", m.busy, dirty, discard);
  return (
    <PersonalInfoChildDrawer
      title="Change phone number"
      description="Verify the change with your authenticator or your email and password."
      trigger="Change phone"
      busy={m.busy}
      dirty={dirty}
      onDiscard={discard}
    >
      <section className="customer-page-stack">
      <Messages error={m.error} success={m.success} />
      {!m.challenge ? (
        <>
          <p>Current phone: {m.currentPhone || "Not set"}</p>
          <Field className="customer-shadcn-field"><FieldLabel className="customer-field">
            New phone number
            <Input
              type="tel"
              autoComplete="tel"
              required
              disabled={m.busy}
              value={m.newPhone}
              onChange={(e) => m.setNewPhone(e.target.value)}
            />
          </FieldLabel></Field>
          <ToggleGroup className="customer-action-row" value={[m.method]} onValueChange={(values) => { const value=values[0]; if (value === "totp" || value === "email") m.setMethod(value); }}>
            <ToggleGroupItem variant="outline" className="customer-button customer-button-outline customer-button-default" value="totp" disabled={m.busy}>
              Use authenticator
            </ToggleGroupItem>
            <ToggleGroupItem variant="outline" className="customer-button customer-button-outline customer-button-default" value="email" disabled={m.busy}>
              Use email and password
            </ToggleGroupItem>
          </ToggleGroup>
          {m.method === "totp" ? (
            <CustomerOtpField
              label="Authenticator code"
              value={m.totpCode}
              onChange={m.setTotpCode}
              disabled={m.busy}
              onVerify={m.startChange}
              autoVerifyEnabled={Boolean(m.newPhone.trim())}
            />
          ) : (
            <p>
              We’ll email a code to your current email. Your password is
              required when you confirm it.
            </p>
          )}
          <PersonalInfoChildActions>
            <Button
              disabled={
                m.busy ||
                !m.newPhone.trim() ||
                (m.method === "totp" && m.totpCode.length !== 6)
              }
              onClick={() => void m.startChange()}
            >
              {m.busy ? "Sending…" : "Continue"}
            </Button>
          </PersonalInfoChildActions>
        </>
      ) : (
        <>
          <p>Enter the code sent to {m.challenge.deliveryTarget}.</p>
          <PasswordField
            label="Current password"
            value={m.password}
            onChange={m.setPassword}
            disabled={m.busy}
          />
          <CustomerOtpField
            label="Email verification code"
            value={m.code}
            onChange={m.setCode}
            disabled={m.busy}
            onVerify={m.verifyEmail}
            autoVerifyEnabled={Boolean(m.password)}
            verificationKey={m.challenge.challengeId}
          />
          <PersonalInfoChildActions>
            <>
              <Button
                disabled={m.busy || m.code.length !== 6 || !m.password}
                onClick={() => void m.verifyEmail()}
              >
                {m.busy ? "Verifying…" : "Confirm phone number"}
              </Button>
              <Button variant="outline" disabled={m.busy} onClick={m.reset}>
                Cancel
              </Button>
            </>
          </PersonalInfoChildActions>
        </>
      )}
      </section>
    </PersonalInfoChildDrawer>
  );
}
export function CustomerEmailMfaView({
  model: m,
}: {
  model: EmailMfaPresentationModel;
}) {
  usePersonalInfoCommand(
    "email-mfa",
    m.busy,
    Boolean(m.disableOpened || m.password),
    m.closeDisable,
  );
  return (
    <>
      <section className="customer-security-task">
        <h3>Email verification at sign-in</h3>
        <p>Receive a sign-in code at your verified email address.</p>
        <Messages error={m.error} />
        {m.requiredMethodCannotBeRemoved && m.isEnabled ? (
          <Alert data-intent="info">
            <IconInfoCircle />
            Keep at least one verification method enabled. Set up an
            authenticator before disabling email codes.
          </Alert>
        ) : null}
        <CustomerDrawerActions>{m.isEnabled ? (
          <Button
            variant="outline"
            disabled={m.busy || m.requiredMethodCannotBeRemoved}
            onClick={() => m.setDisableOpened(true)}
          >
            Disable Email OTP
          </Button>
        ) : (
          <Button
            disabled={m.busy || !m.isVerified}
            onClick={() => void m.updateEmailMfa(true)}
          >
            Enable Email OTP
          </Button>
        )}</CustomerDrawerActions>
        {!m.isVerified ? <p>Verify your email address first.</p> : null}
      </section>
      <ControlledDrawer
        title="Disable Email OTP"
        open={m.disableOpened}
        busy={m.busy}
        onOpenChange={(v) => {
          if (!v) m.closeDisable();
        }}
        footer={
          <>
            <Button
              disabled={m.busy || (m.hasPassword && !m.password)}
              onClick={() => void m.updateEmailMfa(false)}
            >
              Disable Email OTP
            </Button>
            <Button variant="outline" disabled={m.busy} onClick={m.closeDisable}>Keep Email OTP</Button>
          </>
        }
      >
        <div className="customer-page-stack">
          <Alert data-intent="warning">
            <IconInfoCircle />
            {m.totpEnabled
              ? "Email codes will stop working. Your authenticator app will stay enabled."
              : "Email codes are your only active sign-in verification method. Disabling them will leave your account without two-step verification."}
          </Alert>
          {m.hasPassword ? (
            <PasswordField
              label="Current password"
              value={m.password}
              onChange={m.setPassword}
              disabled={m.busy}
              required
            />
          ) : (
            <Alert data-intent="info">
              <IconInfoCircle />
              You signed in with a provider. To disable email codes, sign in
              again with that provider if more than five minutes have passed.
            </Alert>
          )}
          <Messages error={m.error} />
        </div>
      </ControlledDrawer>
    </>
  );
}
export function CustomerDeletionView({
  model: m,
}: {
  model: AccountDeletionPresentationModel;
}) {
  usePersonalInfoCommand(
    "delete-account",
    m.preparing || m.submitting,
    Boolean(m.dialogOpen || m.password),
    m.closeDeletion,
  );
  return (
    <>
      <section className="customer-security-task">
        <p>{m.accountDescription}</p>
        <p>{m.activityWarning}</p>
        <Messages error={m.error} />
        <CustomerDrawerActions><Button
          variant="outline"
          disabled={m.preparing || m.submitting}
          onClick={() => void m.prepareRequest()}
        >
          {m.preparing ? "Checking account…" : "Request account deletion"}
        </Button></CustomerDrawerActions>
      </section>
      <ControlledDrawer
        title="Request account deletion"
        open={m.dialogOpen}
        onOpenChange={(v) => {
          if (!v) m.closeDeletion();
        }}
        busy={m.submitting}
        footer={
          <>
            <Button
              disabled={m.submitting || (m.passwordRequired && !m.password)}
              onClick={() => void m.submitRequest()}
            >
              {m.submitting ? "Submitting…" : "Submit deletion request"}
            </Button>
            <Button variant="outline" disabled={m.submitting} onClick={m.closeDeletion}>Keep account</Button>
          </>
        }
      >
        <div className="customer-page-stack">
          <Alert data-intent="warning">
            <IconInfoCircle />
            {m.activityWarning}
          </Alert>
          {m.passwordRequired ? (
            <PasswordField
              label="Current password"
              value={m.password}
              onChange={m.setPassword}
              disabled={m.submitting}
              required
            />
          ) : (
            <Alert data-intent="info">
              <IconInfoCircle />
              You signed in with a provider. If more than five minutes have
              passed, sign in again with that provider before requesting
              deletion.
            </Alert>
          )}
          <Messages error={m.error} />
        </div>
      </ControlledDrawer>
    </>
  );
}
