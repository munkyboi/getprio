import type { ReactNode, FormEvent } from "react";
import type { UseFormReturn } from "react-hook-form";
import { AuthAppLinks } from "../surfaces/AuthAppLinks";
import { currentSurface, safeSurfaceNext } from "../surfaces/surfaceConfig";
import { useEffect, useId, useState } from "react";
import { zodResolver } from "@hookform/resolvers/zod";
import { useForm } from "react-hook-form";
import { z } from "zod";
import { PasswordGuidance } from "../components/PasswordGuidance";
import { Field, FieldLabel, FieldError } from "../customer/components/shadcn/field";
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupInput } from "../customer/components/shadcn/input-group";
import { Eye, EyeOff } from "lucide-react";
import { Alert, Button, Paper, Stack, Text, TextInput, Title } from "@mantine/core";
import { Navigate, useLocation, useNavigate } from "react-router-dom";
import type { RegisterCustomerRequest, UsernameAvailabilityResponse } from "@shared";
import PhilippineMobileInput from "../components/PhilippineMobileInput";
import SignupFieldLabel from "../components/SignupFieldLabel";
import SocialAuthButtons from "../components/SocialAuthButtons";
import { apiRequest } from "../api/client";
import { customerAccountApi } from "../api/customerAccount";
import { useAuth } from "../context/AuthContext";
import { getErrorMessage } from "../utils/errors";
import { buildUsernameFromName, isUsernameFormatValid, normalizeUsernameInput } from "../utils/usernames";

const customerSchema = z.object({
  name: z.string().trim().min(2, "Enter your name."),
  username: z.string().trim().min(3, "Enter a username."),
  email: z.string().trim().email("Enter a valid email address."),
  phone: z.string().trim().optional().or(z.literal("")).refine(
    (value) => !value || /^09\d{9}$/.test(value.replace(/\D/g, "")),
    "Use a Philippine mobile number like (0917) 123-4567."
  ),
  password: z.string().min(8, "Use at least 8 characters.")
});

type CustomerFormValues = z.infer<typeof customerSchema>;

export function LegacyRegistrationPassword({ form }: Readonly<{ form: UseFormReturn<CustomerFormValues> }>) {
  const id = useId();
  const helpId = `${id}-guidance`;
  const errorId = `${id}-error`;
  const [shown, setShown] = useState(false);
  const error = form.formState.errors.password?.message;
  return <Field className="password-guidance-legacy-field" data-invalid={Boolean(error)}>
    <FieldLabel htmlFor={id}>Password</FieldLabel>
    <PasswordGuidance id={helpId} value={form.watch("password") || ""} minimumEight />
    <InputGroup>
      <InputGroupInput id={id} type={shown ? "text" : "password"} autoComplete="new-password" required aria-invalid={Boolean(error)} aria-describedby={[helpId, error ? errorId : undefined].filter(Boolean).join(" ")} {...form.register("password")} />
      <InputGroupAddon align="inline-end"><InputGroupButton type="button" size="icon-sm" aria-label={shown ? "Hide password" : "Show password"} aria-pressed={shown} onClick={() => setShown((value) => !value)}>{shown ? <EyeOff aria-hidden="true" /> : <Eye aria-hidden="true" />}</InputGroupButton></InputGroupAddon>
    </InputGroup>
    {error ? <FieldError id={errorId}>{error}</FieldError> : null}
  </Field>;
}

export interface CustomerRegistrationState {
  prefill?: Partial<RegisterCustomerRequest>;
  redirectTo?: string;
  claimLookupCode?: string;
}

export interface CustomerRegistrationPresentationModel {
  form: UseFormReturn<CustomerFormValues>; handleSubmit: (e?: FormEvent<HTMLFormElement>) => Promise<void>;
  username: string; usernameMessage: string; usernameAvailable: boolean; checkingUsername: boolean; error: string; redirectTo: string;
  setUsernameManuallyEdited: (v:boolean)=>void;
  accountCreated: boolean;
}
export default function RegisterCustomerPage({
  renderPresentation,
  renderLoading,
  inline,
}: Readonly<{
  renderPresentation?: (model: CustomerRegistrationPresentationModel) => ReactNode;
  renderLoading?: () => ReactNode;
  inline?: { state: CustomerRegistrationState; onComplete: () => void };
}> = {}) {
  const location = useLocation();
  const navigate = useNavigate();
  const { loading, registerCustomer, user } = useAuth();
  const registrationState = inline?.state ?? (location.state as CustomerRegistrationState | null);
  const redirectTo = currentSurface === "customer" ? safeSurfaceNext(registrationState?.redirectTo, "customer") : registrationState?.redirectTo || "/";
  const claimLookupCode = registrationState?.claimLookupCode || "";
  const [usernameMessage, setUsernameMessage] = useState("");
  const [usernameAvailable, setUsernameAvailable] = useState(false);
  const [checkingUsername, setCheckingUsername] = useState(false);
  const [usernameManuallyEdited, setUsernameManuallyEdited] = useState(Boolean(registrationState?.prefill?.username));
  const [error, setError] = useState("");
  const [accountCreated, setAccountCreated] = useState(false);

  const form = useForm<CustomerFormValues>({
    resolver: zodResolver(customerSchema),
    defaultValues: {
      name: registrationState?.prefill?.name || "",
      username: registrationState?.prefill?.username || buildUsernameFromName(registrationState?.prefill?.name || ""),
      email: registrationState?.prefill?.email || "",
      phone: registrationState?.prefill?.phone || "",
      password: ""
    }
  });

  const username = form.watch("username");
  const name = form.watch("name");

  useEffect(() => {
    if (!inline && user && (currentSurface === "customer" || !user.tenants?.length)) {
      navigate(redirectTo, { replace: true });
    }
  }, [inline, navigate, redirectTo, user]);

  useEffect(() => {
    const nextUsername = username.trim();
    setUsernameAvailable(false);

    if (!nextUsername) {
      setUsernameMessage("");
      setCheckingUsername(false);
      return undefined;
    }

    if (!isUsernameFormatValid(nextUsername)) {
      setUsernameMessage("Use 3-30 lowercase letters, numbers, or underscores.");
      setCheckingUsername(false);
      return undefined;
    }

    setCheckingUsername(true);
    const controller = new AbortController();
    let isCurrent = true;
    const timeout = window.setTimeout(() => {
      apiRequest<UsernameAvailabilityResponse>(
        `/auth/username-availability?username=${encodeURIComponent(nextUsername)}`,
        { signal: controller.signal }
      )
        .then((response) => {
          if (!isCurrent) {
            return;
          }
          setUsernameAvailable(response.available && response.valid);
          setUsernameMessage(response.message);
        })
        .catch((availabilityError) => {
          if (!isCurrent || (availabilityError instanceof DOMException && availabilityError.name === "AbortError")) {
            return;
          }
          setUsernameAvailable(false);
          setUsernameMessage(getErrorMessage(availabilityError));
        })
        .finally(() => {
          if (isCurrent) {
            setCheckingUsername(false);
          }
        });
    }, 300);

    return () => {
      isCurrent = false;
      window.clearTimeout(timeout);
      controller.abort();
    };
  }, [username]);

  useEffect(() => {
    if (usernameManuallyEdited) {
      return;
    }

    const nextUsername = buildUsernameFromName(name);
    form.setValue("username", nextUsername, { shouldDirty: false, shouldValidate: Boolean(nextUsername) });
  }, [form, name, usernameManuallyEdited]);

  if (loading) {
    if (renderLoading) return renderLoading();
    return <Paper className="finazze-auth-card" p="xl">Loading session...</Paper>;
  }

  if (!inline && user && (currentSurface === "customer" || !user.tenants?.length)) {
    return <Navigate to={redirectTo} replace />;
  }

  const handleSubmit = form.handleSubmit(async (values) => {
    if (inline && (accountCreated || user)) return;
    setError("");
    if (!usernameAvailable) {
      setError(usernameMessage || "Choose an available username before creating your account.");
      return;
    }

    try {
      const authResponse = await registerCustomer({
        ...values,
        phone: values.phone || ""
      });
      if (inline) setAccountCreated(true);
      if (claimLookupCode) {
        await customerAccountApi.claimTicket(authResponse.token || "cookie-session", claimLookupCode);
      }
      if (inline) inline.onComplete();
      else navigate(redirectTo, { replace: true });
    } catch (submitError) {
      setError(getErrorMessage(submitError));
    }
  });

  if (renderPresentation) return renderPresentation({ form, handleSubmit, username, usernameMessage, usernameAvailable, checkingUsername, error, redirectTo, setUsernameManuallyEdited, accountCreated: accountCreated || Boolean(inline && user) });

  return (
    <Paper className="finazze-auth-card finazze-auth-card-wide onboarding-shell" p={{ base: "xl", md: 44 }}>
      <div className="onboarding-layout">
        <Stack gap="lg">
          <div>
            <Text className="finazze-section-label">Your customer account</Text>
            <Title order={1}>Make every booking easier.</Title>
            <Text c="dimmed" mt="sm">
              Save your details once, then book services and join queues faster next time.
            </Text>
          </div>
          <form onSubmit={handleSubmit}>
            <Stack gap="md">
              <TextInput
                label="Name"
                required
                error={form.formState.errors.name?.message}
                {...form.register("name")}
              />
              <TextInput
                description={checkingUsername ? "Checking username..." : usernameMessage}
                error={form.formState.errors.username?.message || (username && usernameMessage && !usernameAvailable ? usernameMessage : undefined)}
                label="Username"
                placeholder="customer_name"
                required
                {...form.register("username", {
                  onChange: (event) => {
                    setUsernameManuallyEdited(true);
                    form.setValue("username", normalizeUsernameInput(event.target.value), { shouldValidate: true });
                  }
                })}
              />
              <TextInput
                label="Email"
                required
                type="email"
                error={form.formState.errors.email?.message}
                {...form.register("email")}
              />
              <PhilippineMobileInput
                label={<SignupFieldLabel label="Phone" tooltip="Add a Philippine mobile number for queue and booking updates." />}
                description=""
                error={form.formState.errors.phone?.message}
                value={form.watch("phone")}
                onChange={(nextValue) => form.setValue("phone", nextValue, { shouldValidate: true })}
              />
              <LegacyRegistrationPassword form={form} />
              {error ? <Alert color="red">{error}</Alert> : null}
              <Button className="auth-primary-action" color="dark" fullWidth loading={form.formState.isSubmitting || checkingUsername} size="lg" type="submit">
                Create account
              </Button>
            </Stack>
          </form>
          <SocialAuthButtons iconOnly intent="register_customer" returnPath={redirectTo} />
          <AuthAppLinks surface="customer" showOwnLogin />
        </Stack>
        <Stack className="onboarding-art-panel" justify="space-between" gap="lg">
          <img
            alt="Illustration of a customer joining a GetPrio queue from a phone"
            className="onboarding-art"
            src="/illustrations/generated/customer-onboarding.png"
          />
          <div>
            <Text className="finazze-section-label">Less waiting, more doing</Text>
            <Title order={2}>Your time, back in your hands.</Title>
            <Text c="dimmed">
              Follow bookings, join queues online, and get an alert when it is nearly your turn.
            </Text>
          </div>
        </Stack>
      </div>
    </Paper>
  );
}
