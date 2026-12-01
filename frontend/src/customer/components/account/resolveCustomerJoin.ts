// Resolve only supported join links. Never fetch a pasted/scanned address.
const joinPath =
  /^\/join\/[a-z0-9]+(?:-[a-z0-9]+)*(?:\/[a-z0-9]+(?:-[a-z0-9]+)*)?\/?$/i;
const queueJoinId = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

function splitRawJoinLink(value: string): { path: string; query?: string } | null {
  if (
    !value ||
    value.startsWith("//") ||
    value.includes("\\") ||
    value.includes("#") ||
    (!value.startsWith("/") && !/^https?:\/\//i.test(value))
  ) return null;

  const absolutePrefix = /^https?:\/\/[^/?#]+/i.exec(value)?.[0];
  const route = absolutePrefix ? value.slice(absolutePrefix.length) : value;
  const [path, query, extraQuery] = route.split("?");
  if (!path || extraQuery !== undefined || query === "") return null;
  return { path, query };
}

function isTrustedJoinUrl(url: URL, path: string, current: URL, customer: URL): boolean {
  const localCurrent =
    current.protocol === "http:" &&
    ["localhost", "127.0.0.1", "[::1]"].includes(current.hostname);
  const allowedOrigins = new Set([customer.origin, "https://app.getprio.online"]);
  if (localCurrent) allowedOrigins.add(current.origin);
  return (
    allowedOrigins.has(url.origin) &&
    !["getprio.online", "www.getprio.online"].includes(url.hostname) &&
    !url.username &&
    !url.password &&
    !url.hash &&
    path === url.pathname &&
    joinPath.test(path)
  );
}

function canonicalQrQuery(query: string | undefined): string | null {
  if (query === undefined) return "";
  const fields = query.split("&");
  if (fields.length === 1 && fields[0] === "source=qr") return "?source=qr";
  if (fields.length !== 2 || !fields.includes("source=qr")) return null;
  const idField = fields.find((field) => field.startsWith("id="));
  if (!idField) return null;
  const id = idField.slice(3);
  if (!queueJoinId.test(id)) return null;
  return `?source=qr&id=${id.toLowerCase()}`;
}

export function resolveCustomerJoin(
  value: string,
  currentOrigin: string,
  customerOrigin: string,
): string | null {
  try {
    const trimmed = value.trim();
    const route = splitRawJoinLink(trimmed);
    if (!route) return null;
    const url = new URL(trimmed, currentOrigin);
    const current = new URL(currentOrigin);
    const customer = new URL(customerOrigin);
    if (!isTrustedJoinUrl(url, route.path, current, customer)) return null;
    const query = canonicalQrQuery(route.query);
    if (query === null) return null;
    return route.path.replace(/\/$/, "") + query;
  } catch {
    return null;
  }
}
