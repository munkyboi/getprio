export function passwordGuidance(value: string) {
  const checks = [
    { label: "At least 8 characters", met: value.length >= 8 },
    { label: "An uppercase letter", met: /[A-Z]/.test(value) },
    { label: "Two numbers", met: (value.match(/[0-9]/g) || []).length >= 2 },
    { label: "A special character", met: /[^A-Za-z0-9]/.test(value) },
  ];
  const metCount = checks.filter((check) => check.met).length;
  return { checks, score: value ? (checks[0].met ? metCount : 1) : 0 };
}
