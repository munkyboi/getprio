'use strict';
// Held one-request transport. Trusted parent/root/server authentication and
// cgroup cleanup remain the caller's responsibility; this cannot clear markers.
const { handleFrame, MAX_FRAME } = require('./sandbox-reference-child.cjs');

function serveSocket(socket, { operationId, dependencies, timeoutMs = 30000, handle = handleFrame } = {}) {
  if (!socket || socket.allowHalfOpen !== true || typeof socket.on !== 'function' || typeof socket.end !== 'function' ||
      !dependencies || typeof dependencies.verifyBoundary !== 'function' || typeof handle !== 'function' ||
      !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120000) {
    return Promise.reject(new Error('Sandbox reference socket unavailable.'));
  }
  return new Promise((resolve, reject) => {
    let incoming = Buffer.alloc(0); let expected; let processing = false; let settled = false;
    const timer = setTimeout(() => fail(), timeoutMs);
    function fail() {
      if (settled) return;
      settled = true; clearTimeout(timer); socket.destroy();
      reject(new Error('Sandbox reference socket unavailable; retain pending state.'));
    }
    socket.on('error', fail);
    socket.on('close', () => { if (!settled) fail(); });
    socket.on('data', chunk => {
      if (settled || processing || !Buffer.isBuffer(chunk) || incoming.length + chunk.length > MAX_FRAME + 4) return fail();
      incoming = Buffer.concat([incoming, chunk]);
      if (expected === undefined && incoming.length >= 4) {
        expected = incoming.readUInt32BE(0);
        if (expected > MAX_FRAME) return fail();
      }
      if (expected !== undefined && incoming.length > expected + 4) return fail();
    });
    socket.on('end', () => {
      if (settled || processing || expected === undefined || incoming.length !== expected + 4) return fail();
      processing = true;
      const verifyBoundary = async () => !settled && !socket.destroyed && await dependencies.verifyBoundary() === true;
      Promise.resolve().then(() => handle(incoming.subarray(4), { ...dependencies, operationId, verifyBoundary })).then(reply => {
        if (settled) return;
        if (socket.destroyed || !Buffer.isBuffer(reply) || reply.length > MAX_FRAME) return fail();
        const prefix = Buffer.alloc(4); prefix.writeUInt32BE(reply.length);
        socket.end(Buffer.concat([prefix, reply]), () => {
          if (settled) return;
          settled = true; clearTimeout(timer); resolve();
        });
      }).catch(fail);
    });
  });
}

if (require.main === module) {
  process.stderr.write('Sandbox reference socket is held until its authenticated caller is installed.\n');
  process.exitCode = 1;
}
module.exports = { serveSocket };
