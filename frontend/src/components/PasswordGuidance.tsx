import { Progress } from "@vendor/components/ui/progress";
import { passwordGuidance } from "../utils/passwordGuidance";
import "./password-guidance.css";

/** Guidance is advisory; each form retains its own validation and server policy. */
export function PasswordGuidance({ value, id, minimumEight = false }: Readonly<{ value: string; id: string; minimumEight?: boolean }>) {
  const { checks, score } = passwordGuidance(value);
  const strength = value ? ["", "Weak", "Fair", "Good", "Strong"][score] || "Weak" : "Not entered";
  return <div id={id} className="password-guidance">
    <div className="password-guidance-heading"><span>Password strength estimate</span><strong>{strength}</strong></div>
    <Progress value={score * 25} aria-label="Password strength" aria-valuetext={strength} />
    <p>{minimumEight ? "At least 8 characters are required. For a stronger password, consider the other suggestions:" : "For a stronger password, consider:"}</p>
    <ul>{checks.map((check, index) => <li key={check.label}><span aria-hidden="true">{value && check.met ? "✓" : "○"}</span><span>{check.label}{minimumEight && index === 0 ? " (required)" : ""}{value ? check.met ? " — met" : " — not yet met" : ""}</span></li>)}</ul>
  </div>;
}
