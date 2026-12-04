import type { ReactNode } from "react";
import type { UseFormReturn } from "react-hook-form";
/* Control characters are intentionally rejected in return paths. */
/* eslint-disable no-control-regex */
import { AuthAppLinks } from "../surfaces/AuthAppLinks";
import { currentSurface, safeSurfaceNext } from "../surfaces/surfaceConfig";
import { isVendorLoginContext, vendorPasswordResetRequest } from "../vendor/authContext";
import { useEffect, useId, useLayoutEffect, useState, type FormEvent } from "react";
import { zodResolver } from "@hookform/resolvers/zod";
import { useForm } from "react-hook-form";
import { z } from "zod";
import { LoginPresentation, Alert, Anchor, Button, Paper, Stack, Text, TextInput, Title } from "../vendor/LoginPresentation";
import { Navigate, Link, useLocation, useNavigate, useSearchParams } from "react-router-dom";
import { OtpInputField } from "../components/OtpInputField";
import SocialAuthButtons from "../components/SocialAuthButtons";
import { useAuth } from "../context/AuthContext";
import { getErrorMessage } from "../utils/errors";
import { PasswordGuidance } from "../components/PasswordGuidance";
import { Field, FieldLabel, FieldError } from "../customer/components/shadcn/field";
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupInput } from "../customer/components/shadcn/input-group";
import { Eye, EyeOff } from "lucide-react";

function LoginPasswordField({ label, registration, error, value, isNew = false }: Readonly<{
  label: string;
  registration: ReturnType<UseFormReturn<SignInValues>["register"]> | ReturnType<UseFormReturn<ResetConfirmValues>["register"]>;
  error?: string;
  value?: string;
  isNew?: boolean;
}>) {
  const id = useId();
  const [shown, setShown] = useState(false);
  const helpId = `${id}-help`;
  const errorId = `${id}-error`;
  return <Field className="password-guidance-legacy-field" data-invalid={Boolean(error)}>
    <FieldLabel htmlFor={id}>{label}</FieldLabel>
    {isNew ? <PasswordGuidance id={helpId} value={value || ""} minimumEight /> : null}
    <InputGroup>
      <InputGroupInput {...registration} id={id} type={shown ? "text" : "password"} autoComplete={isNew ? "new-password" : "current-password"} required aria-invalid={Boolean(error)} aria-describedby={[isNew ? helpId : undefined, error ? errorId : undefined].filter(Boolean).join(" ") || undefined} />
      <InputGroupAddon align="inline-end"><InputGroupButton type="button" size="icon-sm" aria-label={shown ? `Hide ${label.toLowerCase()}` : `Show ${label.toLowerCase()}`} aria-pressed={shown} onClick={() => setShown((previous) => !previous)}>{shown ? <EyeOff aria-hidden="true" /> : <Eye aria-hidden="true" />}</InputGroupButton></InputGroupAddon>
    </InputGroup>
    {error ? <FieldError id={errorId}>{error}</FieldError> : null}
  </Field>;
}


function getSafeRedirectPath(value: string | null): string | null {
  if (!value || !value.startsWith("/") || value.startsWith("//")) {
    return null;
  }

  return value;
}

export function readResetLink(href: string): { token: string; cleanPath: string | null } {
  const url = new URL(href);
  const fragment = new URLSearchParams(url.hash.slice(1));
  const token = fragment.get("resetToken") || url.searchParams.get("resetToken") || "";
  if (!token) return { token: "", cleanPath: null };
  url.searchParams.delete("resetToken");
  fragment.delete("resetToken");
  url.hash = fragment.size ? `#${fragment.toString()}` : "";
  return { token, cleanPath: `${url.pathname}${url.search}${url.hash}` };
}

export function resolveVendorNextPath(value: string | null): string {
  const candidate = getSafeRedirectPath(value);
  if (!candidate || /[\\\u0000-\u001f\u007f]/.test(candidate)) return "/dashboard";

  try {
    const url = new URL(candidate, "https://vendor-return.invalid");
    if (url.origin !== "https://vendor-return.invalid" || !isVendorLoginContext(url.pathname)) {
      return "/dashboard";
    }

    let decodedPath = url.pathname;
    for (let pass = 0; pass < 3; pass += 1) {
      const next = decodeURIComponent(decodedPath);
      if (next === decodedPath) break;
      decodedPath = next;
    }
    if (
      /[\\\u0000-\u001f\u007f]/.test(decodedPath) ||
      decodedPath.includes("//") ||
      /(?:^|\/)\.\.?(?:\/|$)/.test(decodedPath) ||
      !isVendorLoginContext(decodedPath)
    ) {
      return "/dashboard";
    }
    return `${url.pathname}${url.search}${url.hash}`;
  } catch {
    return "/dashboard";
  }
}

export function getAuthRegistrationLinks(vendorLogin: boolean): Array<{ label: string; to: string }> {
  return vendorLogin
    ? [{ label: "Create a vendor workspace", to: "/register/vendor" }]
    : [
        { label: "Create a vendor workspace", to: "/register/vendor" },
        { label: "register as a customer", to: "/register/customer" },
      ];
}

const signInSchema = z.object({
  identifier: z.string().trim().min(1, "Enter your email address or username."),
  password: z.string().min(1, "Enter your password.")
});

const resetRequestSchema = z.object({
  email: z.string().trim().email("Enter a valid email address.")
});

const resetConfirmSchema = z.object({
  token: z.string().trim().min(1, "Missing reset token."),
  newPassword: z.string().min(8, "Use at least 8 characters.")
});

type SignInValues = z.infer<typeof signInSchema>;
type ResetRequestValues = z.infer<typeof resetRequestSchema>;
type ResetConfirmValues = z.infer<typeof resetConfirmSchema>;

export interface CustomerLoginPresentationModel {
  resetToken: string; showResetRequest: boolean; vendorResetRequest: boolean; vendorLogin: boolean; nextPath: string | null;
  error: string; resetRequestMessage: string; resetConfirmMessage: string; passwordChanged: boolean; passwordResetSuccess: boolean;
  mfaChallengeToken: string; mfaLoginChallengeToken: string; mfaMethods: Array<"totp" | "recovery" | "email">;
  emailMfaActive: boolean; emailMfaDeliveryTarget: string; emailMfaSent: boolean; emailMfaSending: boolean; mfaSubmitting: boolean;
  mfaCode: string; mfaRecoveryCode: string;
  signInForm: UseFormReturn<SignInValues>; resetRequestForm: UseFormReturn<ResetRequestValues>; resetConfirmForm: UseFormReturn<ResetConfirmValues>;
  handleSignIn: (e?: FormEvent<HTMLFormElement>) => Promise<void>; handlePasswordResetRequest: (e?: FormEvent<HTMLFormElement>) => Promise<void>; handlePasswordResetConfirm: (e?: FormEvent<HTMLFormElement>) => Promise<void>;
  handleMfaVerification: (e?: FormEvent<HTMLFormElement>) => Promise<void>; sendEmailOtp: (token?: string) => Promise<void>; returnToSignIn: () => void;
  setMfaCode: (v: string) => void; setMfaRecoveryCode: (v: string) => void; setError: (v: string) => void; setResetConfirmMessage: (v: string) => void; setResetRequestMessage: (v: string) => void;
  setShowResetRequest: (v: boolean | ((v:boolean)=>boolean)) => void; setEmailMfaActive: (v:boolean)=>void; setMfaChallengeToken:(v:string)=>void;
  setSearchParams: ReturnType<typeof useSearchParams>[1];
}
export default function LoginPage({ renderPresentation, renderLoading }: { renderPresentation?: (model: CustomerLoginPresentationModel) => ReactNode; renderLoading?: () => ReactNode } = {}) {
  const navigate = useNavigate();
  const location = useLocation();
  const [searchParams, setSearchParams] = useSearchParams();
  const { login, loading, oauthLoading, requestPasswordReset, confirmPasswordReset, verifyMfaChallenge, sendEmailMfaCode, user } = useAuth();
  const resetLink = readResetLink(`${window.location.origin}${location.pathname}${location.search}${location.hash}`);
  const resetToken = resetLink.token;
  useLayoutEffect(() => {
    if (!resetLink.cleanPath) return;
    const current = readResetLink(window.location.href);
    if (current.token === resetToken && current.cleanPath) {
      window.history.replaceState(window.history.state, "", current.cleanPath);
    }
  }, [location.key, resetLink.cleanPath, resetToken]);
  const passwordChanged = searchParams.get("passwordChanged") === "1";
  const passwordResetSuccess = searchParams.get("reset") === "success";
  const isVendorSurface = import.meta.env.VITE_APP_SURFACE === "vendor";
  const requestedNextPath = getSafeRedirectPath(searchParams.get("next"));
  const nextPath = isVendorSurface ? resolveVendorNextPath(requestedNextPath) : currentSurface === "customer" ? safeSurfaceNext(requestedNextPath, "customer") : requestedNextPath;
  const vendorLogin = isVendorSurface || (currentSurface !== "customer" && isVendorLoginContext(nextPath));
  const mfaEnrollmentPath = nextPath ? `/dashboard/account?next=${encodeURIComponent(nextPath)}` : "/dashboard/account";
  const [showResetRequest, setShowResetRequest] = useState(false);
  const [error, setError] = useState("");
  const [resetRequestMessage, setResetRequestMessage] = useState("");
  const [resetConfirmMessage, setResetConfirmMessage] = useState("");
  const [mfaChallengeToken, setMfaChallengeToken] = useState("");
  const [mfaLoginChallengeToken, setMfaLoginChallengeToken] = useState("");
  const [mfaMethods, setMfaMethods] = useState<Array<"totp" | "recovery" | "email">>([]);
  const [emailMfaActive, setEmailMfaActive] = useState(false);
  const [emailMfaDeliveryTarget, setEmailMfaDeliveryTarget] = useState("");
  const [emailMfaSent, setEmailMfaSent] = useState(false);
  const [emailMfaSending, setEmailMfaSending] = useState(false);
  const [mfaCode, setMfaCode] = useState("");
  const [mfaRecoveryCode, setMfaRecoveryCode] = useState("");
  const [mfaSubmitting, setMfaSubmitting] = useState(false);

  const signInForm = useForm<SignInValues>({
    resolver: zodResolver(signInSchema),
    defaultValues: { identifier: "", password: "" }
  });
  const resetRequestForm = useForm<ResetRequestValues>({
    resolver: zodResolver(resetRequestSchema),
    defaultValues: { email: "" }
  });
  const resetConfirmForm = useForm<ResetConfirmValues>({
    resolver: zodResolver(resetConfirmSchema),
    defaultValues: { token: resetToken, newPassword: "" }
  });

  useEffect(() => {
    if (user && currentSurface === "customer") {
      navigate(nextPath || "/account/dashboard", { replace: true });
    } else if (user?.tenants?.length) {
      navigate(user.mfaRequired && !user.mfaEnabled ? mfaEnrollmentPath : nextPath || "/dashboard", { replace: true });
    }
  }, [navigate, nextPath, mfaEnrollmentPath, user]);

  useEffect(() => {
    resetConfirmForm.setValue("token", resetToken);
  }, [resetToken, resetConfirmForm]);

  async function sendEmailOtp(challengeToken = mfaLoginChallengeToken) {
    if (!challengeToken || emailMfaSending) return;
    setError("");
    setEmailMfaActive(true);
    setEmailMfaSending(true);
    try {
      const result = await sendEmailMfaCode({ challengeToken });
      setMfaChallengeToken(result.token);
      setEmailMfaDeliveryTarget(result.deliveryTarget);
      setEmailMfaSent(true);
      setMfaCode("");
      setMfaRecoveryCode("");
    } catch (sendError) {
      setEmailMfaSent(false);
      setError(getErrorMessage(sendError));
    } finally {
      setEmailMfaSending(false);
    }
  }

  function returnToSignIn() {
    setMfaChallengeToken("");
    setMfaLoginChallengeToken("");
    setMfaMethods([]);
    setEmailMfaActive(false);
    setEmailMfaDeliveryTarget("");
    setEmailMfaSent(false);
    setMfaCode("");
    setMfaRecoveryCode("");
    setError("");
  }

  const vendorResetRequest = vendorLogin && showResetRequest && !mfaChallengeToken;

  if (loading) {
    if (renderLoading) return renderLoading();
    return <LoginPresentation vendor={vendorLogin} busy={false}><Paper className="finazze-auth-card" p="xl">Loading session...</Paper><AuthAppLinks surface={vendorLogin ? "vendor" : "customer"} /></LoginPresentation>;
  }

  if (user && !user.tenants?.length) {
    return <Navigate to={vendorLogin ? "/register/vendor" : nextPath || "/"} replace />;
  }

  const handleSignIn = signInForm.handleSubmit(async (values) => {
    setError("");
    try {
      const result = await login(values);
      if ("mfaRequired" in result) {
        setMfaChallengeToken(result.challengeToken);
        setMfaLoginChallengeToken(result.challengeToken);
        setMfaMethods(result.methods);
        setEmailMfaActive(false);
        setEmailMfaDeliveryTarget("");
        setEmailMfaSent(false);
        if (result.methods.includes("email") && !result.methods.includes("totp")) {
          void sendEmailOtp(result.challengeToken);
        }
        return;
      }
      navigate(
        currentSurface !== "customer" && result.user.mfaRequired && !result.user.mfaEnabled
          ? mfaEnrollmentPath
          : nextPath || (result.user.tenants.length ? "/dashboard" : "/"),
        { replace: true }
      );
    } catch (submitError) {
      setError(getErrorMessage(submitError));
    }
  });

  async function handleMfaVerification(event?: FormEvent<HTMLFormElement>) {
    event?.preventDefault();
    if (mfaSubmitting) return;
    setError("");
    setMfaSubmitting(true);
    try {
      const result = await verifyMfaChallenge({
        challengeToken: mfaChallengeToken,
        ...(mfaRecoveryCode.trim() && !emailMfaActive ? { recoveryCode: mfaRecoveryCode } : { code: mfaCode }),
        ...(emailMfaActive ? { method: "email" as const } : {})
      });
      navigate(
        currentSurface !== "customer" && result.user.mfaRequired && !result.user.mfaEnabled
          ? mfaEnrollmentPath
          : nextPath || (result.user.tenants.length ? "/dashboard" : "/"),
        { replace: true }
      );
    } catch (submitError) {
      setError(getErrorMessage(submitError));
    } finally {
      setMfaSubmitting(false);
    }
  }

  const handlePasswordResetRequest = resetRequestForm.handleSubmit(async (values) => {
    setError("");
    setResetRequestMessage("");
    try {
      const result = await requestPasswordReset({ ...vendorPasswordResetRequest(values.email, nextPath), ...(currentSurface ? { surface: currentSurface } : {}) });
      setResetRequestMessage(result.message);
    } catch (submitError) {
      setError(getErrorMessage(submitError));
    }
  });

  const handlePasswordResetConfirm = resetConfirmForm.handleSubmit(async (values) => {
    setError("");
    setResetConfirmMessage("");
    try {
      const result = await confirmPasswordReset(values);
      setResetConfirmMessage(result.message);
      signInForm.setValue("password", "");
      setSearchParams(vendorLogin && nextPath ? { reset: "success", next: nextPath } : { reset: "success" });
      resetConfirmForm.reset({ token: "", newPassword: "" });
    } catch (submitError) {
      setError(getErrorMessage(submitError));
    }
  });

  if (renderPresentation) return renderPresentation({ resetToken, showResetRequest, vendorResetRequest, vendorLogin, nextPath, error, resetRequestMessage, resetConfirmMessage, passwordChanged, passwordResetSuccess, mfaChallengeToken, mfaLoginChallengeToken, mfaMethods, emailMfaActive, emailMfaDeliveryTarget, emailMfaSent, emailMfaSending, mfaSubmitting, mfaCode, mfaRecoveryCode, signInForm, resetRequestForm, resetConfirmForm, handleSignIn, handlePasswordResetRequest, handlePasswordResetConfirm, handleMfaVerification, sendEmailOtp, returnToSignIn, setMfaCode, setMfaRecoveryCode, setError, setResetConfirmMessage, setResetRequestMessage, setShowResetRequest, setEmailMfaActive, setMfaChallengeToken, setSearchParams });

  return (
    <LoginPresentation vendor={vendorLogin} busy={signInForm.formState.isSubmitting || resetRequestForm.formState.isSubmitting || resetConfirmForm.formState.isSubmitting || mfaSubmitting || emailMfaSending || oauthLoading}>
    <Paper className="finazze-auth-card" p={{ base: "xl", md: 44 }}>
      <Stack gap="lg">
        <div>
          <Text className="finazze-section-label">{resetToken || vendorResetRequest ? "Reset password" : vendorLogin && mfaChallengeToken ? "Verification" : "Sign in"}</Text>
          <Title order={1}>{resetToken ? "Set a new password." : vendorResetRequest ? "Get a reset link." : vendorLogin && mfaChallengeToken ? "Verify your sign-in." : vendorLogin ? "Sign in to your workspace" : "Access your workspace."}</Title>
          <Text c="dimmed" mt="sm">
            {resetToken
              ? "Choose a new password for your account, then sign back in with the updated credentials."
              : vendorResetRequest ? "Enter your account email to request password reset instructions." : vendorLogin && mfaChallengeToken ? "Choose an available method to confirm your sign-in." : vendorLogin ? "Sign in to manage your business." : "Continue to your vendor dashboard or customer account with your secure Prio session."}
          </Text>
        </div>
        {resetToken ? (
          <form onSubmit={handlePasswordResetConfirm}>
            <Stack gap="md">
              <LoginPasswordField label="New password" isNew registration={resetConfirmForm.register("newPassword")} error={resetConfirmForm.formState.errors.newPassword?.message} value={resetConfirmForm.watch("newPassword")} />
              {error ? <Alert color="red">{error}</Alert> : null}
              {resetConfirmMessage ? <Alert color="teal">{resetConfirmMessage}</Alert> : null}
              <Button className="auth-primary-action" color="dark" loading={resetConfirmForm.formState.isSubmitting} size="lg" type="submit">
                Reset password
              </Button>
              <Anchor
                component="button"
                size="sm"
                type="button"
                onClick={() => {
                  setSearchParams(vendorLogin && nextPath ? { next: nextPath } : {});
                  if (vendorLogin) resetConfirmForm.reset({token:"",newPassword:""});
                  setError("");
                  setResetConfirmMessage("");
                }}
              >
                Back to sign in
              </Anchor>
            </Stack>
          </form>
        ) : (
          <>
            {mfaChallengeToken ? (
              <form onSubmit={handleMfaVerification}>
                <Stack gap="md">
                  <Alert color="blue">
                    {emailMfaActive
                      ? `Enter the six-digit code sent to ${emailMfaDeliveryTarget || "your verified email address"}. It expires in 10 minutes.`
                      : "For your security, confirm the code from your authenticator app. You can use one saved recovery code if your authenticator is unavailable."}
                  </Alert>
                  <OtpInputField
                    vendor={vendorLogin}
                    key={emailMfaActive ? "email-code" : "authenticator-code"}
                    autoFocus
                    label={emailMfaActive ? "Email code" : "Authenticator code"}
                    value={mfaCode}
                    onChange={(value) => { setMfaCode(value); setMfaRecoveryCode(""); }}
                    onVerify={() => handleMfaVerification()}
                    verificationKey={`${mfaChallengeToken}:${emailMfaActive}`}
                    disabled={mfaSubmitting || emailMfaSending}
                  />
                  {!emailMfaActive && mfaMethods.includes("recovery") ? (
                    <TextInput
                      label="Recovery code (optional)"
                      value={mfaRecoveryCode}
                      onChange={(event) => { setMfaRecoveryCode(event.currentTarget.value); setMfaCode(""); }}
                    />
                  ) : null}
                  {error ? <Alert color="red">{error}</Alert> : null}
                  <Button className="auth-primary-action" color="dark" loading={mfaSubmitting} size="lg" type="submit">
                    Confirm and sign in
                  </Button>
                  {mfaMethods.includes("totp") && mfaMethods.includes("email") && !emailMfaActive ? (
                    <Anchor component="button" disabled={emailMfaSending} type="button" onClick={() => void sendEmailOtp()}>
                      {emailMfaSending ? "Sending email OTP..." : "Send email OTP instead"}
                    </Anchor>
                  ) : null}
                  {emailMfaActive ? (
                    <>
                      <Anchor component="button" disabled={emailMfaSending} type="button" onClick={() => void sendEmailOtp()}>
                        {emailMfaSending ? "Sending email OTP..." : emailMfaSent ? "Resend email OTP" : "Send email OTP"}
                      </Anchor>
                      {mfaMethods.includes("totp") ? (
                        <Anchor component="button" type="button" onClick={() => {
                          setEmailMfaActive(false);
                          setMfaChallengeToken(mfaLoginChallengeToken);
                          setMfaCode("");
                          setMfaRecoveryCode("");
                          setError("");
                        }}>
                          Use authenticator app instead
                        </Anchor>
                      ) : null}
                    </>
                  ) : null}
                  <Anchor component="button" type="button" onClick={returnToSignIn}>
                    Return to sign in
                  </Anchor>
                </Stack>
              </form>
            ) : !vendorResetRequest ? <form onSubmit={handleSignIn}>
              <Stack gap="md">
                <TextInput
                  label="Email or username"
                  required
                  autoComplete="username"
                  error={signInForm.formState.errors.identifier?.message}
                  {...signInForm.register("identifier")}
                />
                <LoginPasswordField label="Password" registration={signInForm.register("password")} error={signInForm.formState.errors.password?.message} />
                <Anchor
                  component="button"
                  size="sm"
                  type="button"
                  onClick={() => {
                    setShowResetRequest((current) => !current);
                    setError("");
                    setResetRequestMessage("");
                    const identifier = signInForm.getValues("identifier").trim();
                    resetRequestForm.setValue("email", identifier.includes("@") ? identifier : "");
                  }}
                >
                  Forgot password?
                </Anchor>
                {passwordChanged ? <Alert color="teal">Password updated. Sign in again with your new password.</Alert> : null}
                {passwordResetSuccess ? <Alert color="teal">Password reset complete. Sign in with your new password.</Alert> : null}
                {error ? <Alert color="red">{error}</Alert> : null}
                <Button className="auth-primary-action" color="dark" loading={signInForm.formState.isSubmitting} size="lg" type="submit">
                  Sign in
                </Button>
              </Stack>
            </form> : null}
            {showResetRequest ? (
              <form onSubmit={handlePasswordResetRequest}>
                <Stack gap="md">
                  {vendorResetRequest && error ? <Alert color="red">{error}</Alert> : null}
                  <TextInput
                    label="Reset email"
                    required
                    type="email"
                    error={resetRequestForm.formState.errors.email?.message}
                    {...resetRequestForm.register("email")}
                  />
                  {resetRequestMessage ? <Alert color="teal">{resetRequestMessage}</Alert> : null}
                  <Button className="auth-primary-action" color="gray" loading={resetRequestForm.formState.isSubmitting} size="lg" type="submit" variant="light">
                    Send reset instructions
                  </Button>
                  {vendorLogin ? <Anchor component="button" type="button" onClick={()=>{setShowResetRequest(false);setError("");setResetRequestMessage("");}}>Back to sign in</Anchor> : null}
                </Stack>
              </form>
            ) : null}
            {!vendorLogin || (!vendorResetRequest && !mfaChallengeToken) ? <SocialAuthButtons vendor={vendorLogin} disabled={vendorLogin && (signInForm.formState.isSubmitting || mfaSubmitting || emailMfaSending)} iconOnly intent="login" returnPath={nextPath || undefined} /> : null}
          </>
        )}
        <Text c="dimmed" size="sm">
          {vendorLogin ? "Need a workspace? " : "New here? "}
          {(currentSurface === "customer" ? [{ label: "Create a customer account", to: "/register" }] : getAuthRegistrationLinks(vendorLogin)).map((link, index) => (
            <span key={link.to}>
              {index > 0 ? " or " : null}
              <Anchor component={Link} to={link.to}>{link.label}</Anchor>
            </span>
          ))}.
        </Text>
      </Stack>
    </Paper>
    <AuthAppLinks surface={vendorLogin ? "vendor" : "customer"} /></LoginPresentation>
  );
}
