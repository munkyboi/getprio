"use strict";
const fs = require("node:fs/promises");
const http = require("node:http");
const path = require("node:path");

// Trusted private directory must be provisioned independently before startup.
// Never remove or replace an existing socket; stale socket recovery is an
// explicit operator action after proving the old listener is stopped.
async function startSandboxKeyListener({ directory, groupId, handler, maxConnections = 32, timeoutMs = 5000 }) {
  if (typeof directory !== "string" || !path.isAbsolute(directory) || path.resolve(directory) !== directory ||
      !Number.isInteger(groupId) || groupId < 0 || typeof handler !== "function" ||
      !Number.isSafeInteger(maxConnections) || maxConnections < 1 || maxConnections > 128 ||
      !Number.isSafeInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 30000 ||
      typeof process.geteuid !== "function") throw new Error("Invalid private listener configuration.");
  const uid = process.geteuid();
  try {
    if (await fs.realpath(directory) !== directory) throw new Error("unsafe path");
    const dir = await fs.lstat(directory);
    if (!dir.isDirectory() || dir.uid !== uid || dir.gid !== groupId || (dir.mode & 0o7777) !== 0o710) throw new Error("unsafe directory");
    // A writable ancestor can replace the socket directory; sticky directories
    // owned by root are safe only because the target directory is owner-owned.
    for (let parent = path.dirname(directory); ; parent = path.dirname(parent)) {
      const entry = await fs.lstat(parent);
      if (!entry.isDirectory() || (entry.uid !== 0 && entry.uid !== uid)) throw new Error("unsafe ancestor");
      if ((entry.mode & 0o022) !== 0 && !(entry.uid === 0 && (entry.mode & 0o1000))) throw new Error("writable ancestor");
      if (parent === "/") break;
    }
    const socketPath = path.join(directory, "sandbox-key.sock");
    try { await fs.lstat(socketPath); throw new Error("socket already exists"); }
    catch (err) { if (err.code !== "ENOENT") throw err; }
    const headerTimers = new WeakMap();
    const served = new WeakSet();
    const server = http.createServer({ maxHeaderSize: 4096 }, (req, res) => {
      clearTimeout(headerTimers.get(req.socket));
      if (served.has(req.socket)) { req.socket.destroy(); return; }
      served.add(req.socket);
      res.shouldKeepAlive = false;
      Promise.resolve().then(() => handler(req, res)).catch(() => {
        if (!res.writableEnded && !res.destroyed) { res.writeHead(503); res.end(); }
      });
    });
    server.on("connection", (socket) => {
      // Node's HTTP timeout sweeper is coarse. An absolute deadline prevents
      // partial headers (including trickle traffic) from occupying a slot.
      const timer = setTimeout(() => socket.destroy(), timeoutMs);
      timer.unref();
      headerTimers.set(socket, timer);
      socket.once("close", () => clearTimeout(timer));
    });
    server.maxConnections = maxConnections;
    server.maxHeadersCount = 32;
    server.headersTimeout = timeoutMs;
    server.requestTimeout = timeoutMs;
    server.keepAliveTimeout = 1000;
    await new Promise((resolve, reject) => { server.once("error", reject); server.listen(socketPath, resolve); });
    try {
      // Directory traversal is already restricted to owner/group before bind.
      await fs.chmod(socketPath, 0o600);
      await fs.chown(socketPath, uid, groupId);
      await fs.chmod(socketPath, 0o660);
      const socket = await fs.lstat(socketPath);
      if (!socket.isSocket() || socket.uid !== uid || socket.gid !== groupId || (socket.mode & 0o7777) !== 0o660) throw new Error("unsafe socket");
    } catch (err) {
      await new Promise((resolve) => server.close(resolve));
      throw err;
    }
    return { server, socketPath };
  } catch {
    // Paths and OS errors can include sensitive operational information.
    throw new Error("Private sandbox listener could not start safely.");
  }
}
module.exports = { startSandboxKeyListener };
