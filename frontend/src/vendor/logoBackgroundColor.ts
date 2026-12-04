/** The empty value retains the existing logo frame background. */
export function normalizeLogoBackgroundColor(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed) return "";
  return /^#[0-9a-f]{8}$/i.test(trimmed) ? trimmed.toUpperCase() : null;
}

export function logoColorParts(value: string) {
  const color = normalizeLogoBackgroundColor(value) || "#FFFFFFFF";
  return {
    rgb: color.slice(0, 7),
    opacity: Math.round(parseInt(color.slice(7, 9), 16) * 100 / 255),
  };
}

export function logoColorWithRgb(value: string, rgb: string): string {
  const previous = normalizeLogoBackgroundColor(value) || "#FFFFFFFF";
  return `${rgb.toUpperCase()}${previous.slice(7, 9)}`;
}

export function logoColorWithOpacity(value: string, opacity: number): string {
  const previous = normalizeLogoBackgroundColor(value) || "#FFFFFFFF";
  const alpha = Math.round(Math.max(0, Math.min(100, opacity)) * 255 / 100)
    .toString(16).padStart(2, "0").toUpperCase();
  return `${previous.slice(0, 7)}${alpha}`;
}
