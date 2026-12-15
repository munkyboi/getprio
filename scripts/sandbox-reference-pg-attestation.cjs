'use strict';
// Held child-side readiness exchange. Parent must authenticate the server and
// maintain the lock/cgroup; this protocol never authorizes marker clearance.
function requestAttestation(socket, {operationId, pid, startTime, timeoutMs=10000}={}) {
  if (!socket || socket.allowHalfOpen !== true || typeof operationId !== 'string' || !/^[a-f0-9]{64}$/.test(operationId) ||
      !Number.isSafeInteger(pid) || pid <= 1 || pid > 2147483647 || typeof startTime !== 'string' || !/^[1-9]\d{0,19}$/.test(startTime) ||
      !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30000) return Promise.reject(new Error('Reference attestation unavailable.'));
  const payload=Buffer.from(JSON.stringify({operationId,pid,startTime})); const prefix=Buffer.alloc(4); prefix.writeUInt32BE(payload.length);
  return new Promise((resolve,reject)=>{
    let reply=Buffer.alloc(0); let settled=false;
    const timer=setTimeout(fail,timeoutMs);
    function fail(){if(settled)return;settled=true;clearTimeout(timer);socket.destroy();reject(new Error('Reference attestation unavailable.'));}
    socket.on('error',fail);
    socket.on('close',()=>{if(!settled)fail();});
    socket.on('data',chunk=>{if(!Buffer.isBuffer(chunk)||reply.length+chunk.length>1)return fail();reply=Buffer.concat([reply,chunk]);});
    socket.on('end',()=>{if(settled)return;if(reply.length!==1||reply[0]!==0x47)return fail();settled=true;clearTimeout(timer);resolve();});
    socket.end(Buffer.concat([prefix,payload]));
  });
}
module.exports={requestAttestation};
