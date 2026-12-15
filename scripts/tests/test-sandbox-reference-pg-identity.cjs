'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const { noReferenceListener,capturePostgres,verifyPostgres }=require('../sandbox-reference-pg-identity.cjs');
function fixture(t) {
  const state={ start:'999', uid:'99', gid:'88', listener:true, ipv6:false, owned:true, denied:false, malformed:false };
  const open=new Map(); let next=30;
  const stat=()=>`123 (postgres) ${['S',...new Array(18).fill('0'),state.start].join(' ')}\n`;
  const status=()=>`Pid:\t123\nUid:\t${new Array(4).fill(state.uid).join('\t')}\nGid:\t${new Array(4).fill(state.gid).join('\t')}\nGroups:\t\nCapInh:\t0\nCapPrm:\t0\nCapEff:\t0\nCapBnd:\t0\nCapAmb:\t0\nNoNewPrivs:\t1\n`;
  const header='sl local_address rem_address st tx_queue rx_queue tr tm->when retrnsmt uid timeout inode\n';
  const row=(address)=>`0: ${address}:D889 00000000:0000 0A 00000000:00000000 00:00000000 00000000 99 0 12345\n`;
  function content(path) {
    if(path==='/proc/123/stat')return stat();
    if(path==='/proc/123/status')return status();
    if(path==='/proc/net/tcp'){ if(state.malformed){return 'bad\n';} return header+(state.listener?row('0100007F'):''); }
    if(path==='/proc/net/tcp6')return header+(state.ipv6?row('00000000000000000000000000000001'):'');
    throw new Error('unexpected fixture path');
  }
  t.mock.method(fs,'openSync',path=>{const fd=next++;open.set(fd,{data:Buffer.from(content(path)),offset:0});return fd;});
  t.mock.method(fs,'readSync',(fd,buffer,offset,length)=>{const item=open.get(fd);const n=Math.min(length,item.data.length-item.offset);item.data.copy(buffer,offset,item.offset,item.offset+n);item.offset+=n;return n;});
  t.mock.method(fs,'closeSync',fd=>open.delete(fd));
  t.mock.method(fs,'readdirSync',()=>['4']);
  t.mock.method(fs,'readlinkSync',path=>{
    if(path==='/proc/123/exe')return '/usr/lib/postgresql/16/bin/postgres';
    if(state.denied)throw Object.assign(new Error('denied'),{code:'EACCES'});
    return state.owned?'socket:[12345]':'socket:[999]';
  });
  return state;
}
test('checks a stable process and its exact loopback listener',t=>{
  fixture(t); const start=capturePostgres(123,99,88); assert.equal(start,'999'); assert.equal(verifyPostgres(123,99,88,start),'999');
});
test('refuses a preexisting listener, malformed network and different identities',t=>{
  const s=fixture(t); assert.equal(noReferenceListener(),false); s.listener=false; assert.equal(noReferenceListener(),true);
  s.malformed=true; assert.throws(()=>noReferenceListener()); s.malformed=false; s.listener=true;
  assert.throws(()=>verifyPostgres(123,99,88,'998')); s.uid='100'; assert.throws(()=>verifyPostgres(123,99,88,'999'));
});
test('refuses unowned, inaccessible or IPv6 listeners',t=>{
  const s=fixture(t); s.owned=false; assert.throws(()=>verifyPostgres(123,99,88,'999')); s.owned=true;
  s.denied=true; assert.throws(()=>verifyPostgres(123,99,88,'999')); s.denied=false;
  s.ipv6=true; assert.throws(()=>verifyPostgres(123,99,88,'999'));
});
