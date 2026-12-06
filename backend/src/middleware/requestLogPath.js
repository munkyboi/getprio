function requestLogPath(value) {
  const url = String(value || "/");
  const path = url.split("?")[0];
  // Private resource selectors/search terms belong in protected request bodies.
  // Also redact queries from old clients and rejected attempts on these routes.
  if (/^\/(?:api\/(?:v1\/)?)?(?:platform\/resource-inventory|auth\/oauth|auth\/password-reset)(?:\/|$)/i.test(path))
    return path;
  if (/[?&](?:token|code|state|resetToken|access_token|refresh_token)=/i.test(url)) return path;
  return url;
}
module.exports = { requestLogPath };
