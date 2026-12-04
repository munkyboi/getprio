/* Control characters are intentionally rejected in ticket codes. */
/* eslint-disable no-control-regex */
/** Resolve only historical email paths to fixed, configured application origins. */
export function resolveLegacyEmailRedirect(currentHref: string, marketingOrigin: string, customerOrigin: string, vendorOrigin: string): string | null {
  try {
    const rawPath = /^[a-z][a-z\d+.-]*:\/\/[^/?#]+([^?#]*)/i.exec(currentHref)?.[1];
    const current = new URL(currentHref);
    const marketing = new URL(marketingOrigin);
    const customer = new URL(customerOrigin);
    const vendor = new URL(vendorOrigin);
    const validOrigin = (url: URL) => !url.username && !url.password && url.pathname === "/" && !url.search && !url.hash &&
      (url.protocol === "https:" || (url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)));
    if (![marketing, customer, vendor].every(validOrigin)) return null;
    if (!rawPath || rawPath !== current.pathname || /[%\\]/.test(rawPath) || current.origin !== marketing.origin || current.username || current.password) return null;
    const path = current.pathname;
    if (path === "/dashboard") return vendor.origin === current.origin ? null : new URL("/dashboard", vendor.origin).href;
    if (customer.origin === current.origin) return null;
    if (path === "/vendors") return new URL("/vendors", customer.origin).href;
    if (/^\/account\/bookings\/[a-z0-9_-]+\/?$/i.test(path)) return new URL(path, customer.origin).href;
    if (/^\/ticket\/[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\/[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)?\/?$/i.test(path)) {
      const codes = current.searchParams.getAll("ticket");
      if (codes.length !== 1 || !codes[0] || codes[0].length > 128 || /[\u0000-\u001f\u007f]/.test(codes[0])) return null;
      const destination = new URL(path, customer.origin);
      destination.searchParams.set("ticket", codes[0]);
      return destination.href;
    }
    return null;
  } catch { return null; }
}
