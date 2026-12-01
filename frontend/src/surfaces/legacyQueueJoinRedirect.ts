const joinPath = /^\/join\/[a-z0-9]+(?:-[a-z0-9]+)*(?:\/[a-z0-9]+(?:-[a-z0-9]+)*)?\/?$/i;
const queueJoinId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Carry only recognized queue-link data from an old marketing QR to Customer. */
export function resolveLegacyQueueJoinRedirect(
  currentHref: string,
  marketingOrigin: string,
  customerOrigin: string,
): string | null {
  try {
    // URL() resolves dot segments and backslashes before exposing pathname.
    // Check the original address first so malformed queue paths cannot be
    // interpreted as a different valid queue.
    for (const character of currentHref) {
      const code = character.codePointAt(0) ?? 0;
      if (character === "\\" || character === "%" || code <= 32 || code === 127) return null;
    }
    const rawPath = /^[a-z][a-z\d+.-]*:\/\/[^/?#]+([^?#]*)/i.exec(currentHref)?.[1];
    if (!rawPath || !joinPath.test(rawPath)) return null;

    const current = new URL(currentHref);
    const marketing = new URL(marketingOrigin);
    const customer = new URL(customerOrigin);
    if (
      current.origin !== marketing.origin ||
      current.origin === customer.origin ||
      current.username ||
      current.password ||
      current.hash ||
      current.pathname !== rawPath
    ) return null;

    const path = current.pathname.replace(/\/$/, "");
    if (!current.search) return new URL(path, customer.origin).href;

    const params = current.searchParams;
    const ids = params.getAll("id");
    if (
      params.size !== 2 ||
      params.getAll("source").length !== 1 ||
      params.get("source") !== "qr" ||
      ids.length !== 1 ||
      !queueJoinId.test(ids[0])
    ) return null;

    const query = new URLSearchParams({ source: "qr", id: ids[0] });
    return new URL(`${path}?${query}`, customer.origin).href;
  } catch {
    return null;
  }
}
