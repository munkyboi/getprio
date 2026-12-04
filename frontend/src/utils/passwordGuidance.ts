export function passwordGuidance(value: string) {
  const checks = [
    { label: "At least 8 characters", met: value.length >= 8 },
    { label: "An uppercase letter", met: /[A-Z]/.test(value) },
    { label: "Two numbers", met: (value.match(/\d/g) || []).length >= 2 },
    { label: "A special character", met: /[^A-Za-z0-9]/.test(value) },
  ];
  const metCount = checks.filter((check) => check.met).length;
  let score = 0;
  if (value) score = checks[0].met ? metCount : 1;
  return { checks, score };
}
