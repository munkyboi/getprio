// Resolve only supported join links. Never fetch a pasted/scanned address.
const joinPath =
  /^\/join\/[a-z0-9]+(?:-[a-z0-9]+)*(?:\/[a-z0-9]+(?:-[a-z0-9]+)*)?\/?$/i;
const queueJoinId = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

export function resolveCustomerJoin(
  value: string,
  currentOrigin: string,
  customerOrigin: string,
): string | null {
  try {
    const trimmed = value.trim();
    if (
      !trimmed ||
      trimmed.startsWith("//") ||
      trimmed.includes("\\") ||
      trimmed.includes("#")
    )
      return null;
    if (!trimmed.startsWith("/") && !/^https?:\/\//i.test(trimmed)) return null;
    const absolutePrefix = trimmed.match(/^https?:\/\/[^/?#]+/i)?.[0];
    const route = absolutePrefix ? trimmed.slice(absolutePrefix.length) : trimmed;
    const [rawPath, rawQuery, extraQuery] = route.split("?");
    if (
      !rawPath ||
      extraQuery !== undefined ||
      (rawQuery !== undefined && !rawQuery)
    )
      return null;
    const url = new URL(trimmed, currentOrigin);
    const customer = new URL(customerOrigin);
    const current = new URL(currentOrigin);
    const localCurrent =
      current.protocol === "http:" &&
      ["localhost", "127.0.0.1", "[::1]"].includes(current.hostname);
    const allowedOrigins = new Set([customer.origin, "https://app.getprio.online"]);
    if (localCurrent) allowedOrigins.add(current.origin);
    if (
      !allowedOrigins.has(url.origin) ||
      ["getprio.online", "www.getprio.online"].includes(url.hostname) ||
      url.username ||
      url.password ||
      url.hash ||
      rawPath !== url.pathname ||
      !joinPath.test(rawPath)
    )
      return null;
    let id: string | undefined;
    if (rawQuery !== undefined) {
      const parts = rawQuery.split("&");
      if (
        parts.length > 2 ||
        new Set(parts.map((part) => part.split("=")[0])).size !== parts.length
      )
        return null;
      for (const part of parts) {
        if (part === "source=qr") continue;
        if (part.startsWith("id=") && queueJoinId.test(part.slice(3)))
          id = part.slice(3).toLowerCase();
        else return null;
      }
      if (!parts.includes("source=qr") || (parts.length === 2 && !id)) return null;
    }
    return (
      rawPath.replace(/\/$/, "") +
      (rawQuery === undefined ? "" : `?source=qr${id ? `&id=${id}` : ""}`)
    );
  } catch {
    return null;
  }
}
