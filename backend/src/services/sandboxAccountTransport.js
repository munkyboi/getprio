"use strict";
const crypto = require("node:crypto");
const http = require("node:http");
const path = require("node:path");
const identifier = /^(?:sb_[a-z0-9]{8}|sb-[a-z0-9]{8}@test\.getprio\.invalid|test-[a-z0-9-]+@sandbox\.invalid)$/;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const number = /^[1-9][0-9]*$/;
function config(token, timeoutMs) {
  if (typeof token !== "string" || !/^[A-Za-z0-9_-]{43,256}$/.test(token) || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1) throw new TypeError("Invalid account transport configuration.");
}
function validIdentity(value) {
  return value === null || (value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).length === 2 &&
    typeof value.projectId === "string" && uuid.test(value.projectId) && typeof value.userId === "string" && number.test(value.userId));
}
function reply(res, status, body) {
  if (res.destroyed || res.writableEnded) return;
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
}
// Must only be mounted on a separately protected Unix socket. Identity lookup
// is not authentication; the caller owns socket permissions and header limits.
function createSandboxAccountHandler({ token, resolve, maxConcurrent = 8, timeoutMs = 3000 } = {}) {
  config(token, timeoutMs);
  if (typeof resolve !== "function" || !Number.isSafeInteger(maxConcurrent) || maxConcurrent < 1) throw new TypeError("Invalid account transport configuration.");
  const expected = crypto.createHash("sha256").update(`Bearer ${token}`).digest();
  let inFlight = 0;
  return async function handle(req, res) {
    if (req.method !== "POST" || req.url !== "/resolve") return reply(res, 404, { error: "Not found." });
    const supplied = req.headers.authorization;
    if (typeof supplied !== "string" || supplied.length > 300 || !crypto.timingSafeEqual(expected, crypto.createHash("sha256").update(supplied).digest())) return reply(res, 401, { error: "Unauthorized." });
    if (inFlight >= maxConcurrent) return reply(res, 503, { error: "Unavailable." });
    inFlight++;
    let timer;
    try {
      const body = await new Promise((done, fail) => {
        let size = 0; const chunks = [];
        timer = setTimeout(() => { req.destroy(); fail(new Error()); }, timeoutMs);
        req.on("data", (chunk) => { size += chunk.length; if (size > 512) { fail(new Error()); req.destroy(); } else chunks.push(chunk); });
        req.on("end", () => done(Buffer.concat(chunks).toString("utf8")));
        req.on("aborted", fail); req.on("error", fail);
      });
      clearTimeout(timer);
      let input; try { input = JSON.parse(body); } catch { return reply(res, 400, { error: "Invalid request." }); }
      if (!input || typeof input !== "object" || Array.isArray(input) || Object.keys(input).length !== 1 || typeof input.identifier !== "string" || !identifier.test(input.identifier)) return reply(res, 400, { error: "Invalid request." });
      let expired = false;
      timer = setTimeout(() => { expired = true; reply(res, 503, { error: "Unavailable." }); }, timeoutMs);
      const result = await resolve(input.identifier);
      if (!expired) {
        if (validIdentity(result)) reply(res, 200, { identity: result });
        else reply(res, 503, { error: "Unavailable." });
      }
    } catch { reply(res, 503, { error: "Unavailable." }); }
    finally { clearTimeout(timer); inFlight--; }
  };
}
function createSandboxAccountClient({ token, socketPath, timeoutMs = 3000 } = {}) {
  config(token, timeoutMs);
  if (typeof socketPath !== "string" || !path.isAbsolute(socketPath) || socketPath.includes("\0")) throw new TypeError("Invalid account transport configuration.");
  return function lookup(value) {
    if (typeof value !== "string" || !identifier.test(value)) return Promise.reject(new Error("Sandbox account authority unavailable."));
    return new Promise((resolve, reject) => {
      const fail = () => reject(new Error("Sandbox account authority unavailable."));
      const req = http.request({ socketPath, path: "/resolve", method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" } }, (res) => {
        let size = 0; const chunks = [];
        res.on("data", (chunk) => { size += chunk.length; if (size > 512) req.destroy(); else chunks.push(chunk); });
        res.on("error", fail); res.on("aborted", fail);
        res.on("end", () => { try { const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")); if (res.statusCode !== 200 || !parsed || Object.keys(parsed).length !== 1 || !Object.hasOwn(parsed, "identity") || !validIdentity(parsed.identity)) return fail(); resolve(parsed.identity); } catch { fail(); } });
      });
      const deadline = setTimeout(() => req.destroy(), timeoutMs);
      req.on("close", () => clearTimeout(deadline)); req.on("error", fail);
      req.end(JSON.stringify({ identifier: value }));
    });
  };
}
module.exports = { createSandboxAccountHandler, createSandboxAccountClient };
