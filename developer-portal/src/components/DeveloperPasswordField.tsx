import { useId, useState, type ComponentProps } from "react";
import { IconEye, IconEyeOff } from "@tabler/icons-react";
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupInput } from "./ui/input-group";

type Props = Omit<ComponentProps<"input">, "type"> & { label: string };

export function PasswordRequirement({ label, passed }: Readonly<{ label: string; passed: boolean }>) {
  return <li data-complete={passed || undefined} aria-label={`${label}: ${passed ? "met" : "not met"}`}>
    <span aria-hidden="true">{passed ? "✓" : "○"}</span>{label}
  </li>;
}

/** Registry-derived InputGroup composition, styled with Developer palette tokens. */
export function DeveloperPasswordField({ label, id, ...props }: Readonly<Props>) {
  const generatedId = useId();
  const inputId = id || generatedId;
  const [visible, setVisible] = useState(false);
  return <div className="developer-password-control">
    <label id={`${inputId}-label`} htmlFor={inputId}>{label}</label>
    <InputGroup aria-labelledby={`${inputId}-label`}>
      <InputGroupInput {...props} id={inputId} aria-labelledby={`${inputId}-label`} type={visible ? "text" : "password"} />
      <InputGroupAddon align="inline-end">
        <label className="developer-password-addon-focus" htmlFor={inputId}><span className="developer-portal-sr-only">{label}</span></label>
        <InputGroupButton type="button" aria-label={`${visible ? "Hide" : "Show"} ${label.toLowerCase()}`} aria-pressed={visible} onClick={() => setVisible((previous) => !previous)}>
          {visible ? <IconEyeOff size={18} aria-hidden="true" /> : <IconEye size={18} aria-hidden="true" />}
        </InputGroupButton>
      </InputGroupAddon>
    </InputGroup>
  </div>;
}
