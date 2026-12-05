"use strict";

const crypto = require("node:crypto");
const http = require("node:http");
const path = require("node:path");
const MAX_BODY = 2048;
const HASH = /^[a-f0-9]{64}$/;
const SANDBOX_KEY = /^gpk_sbx_[A-Za-z0-9_-]{1,128}$/;

function validateToken(token) {
  if (typeof token !== "string" || !/^[A-Za-z0-9_-]{43,256}$/.test(token)) {
    throw new TypeError("A dedicated transport token is required.");
  }
}
// The effective production pepper is provided only in the control plane.
// Match crypto.scryptSync(value, pepper, 32) used by key issuance, while
// preventing unbounded requests from saturating the shared worker pool.
function createSandboxKeyHasher({ pepper, maxConcurrent = 4 }) {
  if (typeof pepper !== "string" || !pepper || !Number.isSafeInteger(maxConcurrent) || maxConcurrent < 1) throw new TypeError("Invalid hash configuration.");
  let running = 0;
  return function hashKey(value) {
    if (typeof value !== "string" || !SANDBOX_KEY.test(value) || running >= maxConcurrent) return Promise.reject(new Error("Sandbox authorization is unavailable."));
    running++;
    return new Promise((resolve, reject) => {
      try {
        crypto.scrypt(value, pepper, 32, (error, derived) => {
          running--;
          if (error) return reject(new Error("Sandbox authorization is unavailable."));
          resolve(derived.toString("hex"));
        });
      } catch {
        running--;
        reject(new Error("Sandbox authorization is unavailable."));
      }
    });
  };
}
function equalToken(left, right) {
  const digest = (value) => crypto.createHash("sha256").update(value).digest();
  return crypto.timingSafeEqual(digest(left), digest(right));
}
function send(res, status, body) {
  if (res.writableEnded || res.destroyed) return;
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
}
function keyResponse(key) {
  if (key === null) return true;
  const strings = (value) => Array.isArray(value) && value.every((v) => typeof v === "string" && v.length > 0);
  return key && typeof key === "object" && !Array.isArray(key) &&
    ["id", "projectId", "createdByUserId"].every((field) => typeof key[field] === "string" && key[field].length > 0) &&
    key.environment === "sandbox" && strings(key.scopes) && strings(key.profileSlugs) &&
    key.profileAccess === (key.profileSlugs.length ? "selected" : "all") &&
    Object.keys(key).every((name) => ["id", "projectId", "createdByUserId", "environment", "scopes", "profileAccess", "profileSlugs"].includes(name));
}

// The caller must bind this handler ONLY to a private, owner-controlled Unix
// domain socket. It must also enforce socket permissions and connection limits.
function createSandboxKeyHandler({ token, hashKey, authorize, maxConcurrent = 8, timeoutMs = 3000 }) {
  validateToken(token);
  if (typeof hashKey !== "function" || typeof authorize !== "function" || !Number.isSafeInteger(maxConcurrent) || maxConcurrent < 1 || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1) throw new TypeError("Invalid handler configuration.");
  let inFlight = 0;
  return async function handle(req, res) {
    if (req.method !== "POST" || req.url !== "/authorize") return send(res, 404, { error: "Not found." });
    const supplied = req.headers.authorization;
    if (typeof supplied !== "string" || supplied.length > 300 || !equalToken(supplied, `Bearer ${token}`)) return send(res, 401, { error: "Unauthorized." });
    if (inFlight >= maxConcurrent) return send(res, 503, { error: "Unavailable." });
    inFlight++;
    let chunks = [];
    let bytes = 0;
    let bodyTimer;
    try {
      const body = await new Promise((resolve, reject) => {
        bodyTimer = setTimeout(() => reject(new Error("timeout")), timeoutMs);
        req.on("data", (chunk) => {
          bytes += chunk.length;
          if (bytes > MAX_BODY) { reject(new Error("too large")); req.destroy(); return; }
          chunks.push(chunk);
        });
        req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
        req.on("error", reject);
        req.on("aborted", () => reject(new Error("aborted")));
      });
      clearTimeout(bodyTimer);
      chunks = [];
      let input;
      try { input = JSON.parse(body); } catch { return send(res, 400, { error: "Invalid request." }); }
      if (!input || typeof input !== "object" || Array.isArray(input) || Object.keys(input).length !== 1 || typeof input.key !== "string" || !SANDBOX_KEY.test(input.key)) return send(res, 400, { error: "Invalid request." });
      // Keep the concurrency slot occupied until the query settles even if the
      // response deadline expires, preventing hung queries from multiplying.
      let queryTimer;
      const result = Promise.resolve().then(() => hashKey(input.key)).then((hash) => {
        if (typeof hash !== "string" || !HASH.test(hash)) throw new Error("Invalid hash.");
        return authorize(hash);
      });
      const deadline = new Promise((resolve) => { queryTimer = setTimeout(() => { send(res, 503, { error: "Unavailable." }); resolve(); }, timeoutMs); });
      await Promise.race([result.then((key) => {
        if (!keyResponse(key)) return send(res, 503, { error: "Unavailable." });
        return send(res, 200, { key });
      }, () => send(res, 503, { error: "Unavailable." })), deadline]);
      clearTimeout(queryTimer);
      await result.catch(() => {});
    } catch {
      send(res, 503, { error: "Unavailable." });
    } finally {
      clearTimeout(bodyTimer);
      inFlight--;
    }
  };
}

function createSandboxKeyClient({ socketPath, token, timeoutMs = 3000 }) {
  validateToken(token);
  if (typeof socketPath !== "string" || !path.isAbsolute(socketPath) || socketPath.includes("\0") || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1) throw new TypeError("Invalid client configuration.");
  return function lookup(key) {
    if (typeof key !== "string" || !SANDBOX_KEY.test(key)) return Promise.reject(new Error("Sandbox authorization is unavailable."));
    return new Promise((resolve, reject) => {
      const fail = () => reject(new Error("Sandbox authorization is unavailable."));
      const req = http.request({ socketPath, path: "/authorize", method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" } }, (res) => {
        const chunks = [];
        let bytes = 0;
        res.on("data", (chunk) => { bytes += chunk.length; if (bytes > MAX_BODY) { req.destroy(); fail(); } else chunks.push(chunk); });
        res.on("error", fail);
        res.on("end", () => {
          try {
            const value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
            if (res.statusCode !== 200 || !value || Object.keys(value).length !== 1 || !Object.hasOwn(value, "key") || !keyResponse(value.key)) return fail();
            resolve(value.key);
          } catch { fail(); }
        });
      });
      const timer = setTimeout(() => { req.destroy(); fail(); }, timeoutMs);
      req.on("close", () => clearTimeout(timer));
      req.on("error", fail);
      req.end(JSON.stringify({ key }));
    });
  };
}
module.exports = { createSandboxKeyHandler, createSandboxKeyClient, createSandboxKeyHasher };
