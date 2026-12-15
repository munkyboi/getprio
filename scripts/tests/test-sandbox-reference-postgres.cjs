'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const {spawnSync}=require('node:child_process');
const {controlId,startReferencePostgres}=require('../sandbox-reference-postgres.cjs');
test('accepts only one well-formed C-locale cluster identifier',()=>{
  assert.equal(controlId('Database system identifier:           123456\n'), '123456');
  for (const value of ['', 'Database system identifier: 0\n', 'Database system identifier: 123\nDatabase system identifier: 456\n']) {
    assert.throws(()=>controlId(value));
  }
});
test('invalid operation refuses before creating data',async t=>{
  let created=false; t.mock.method(fs,'mkdirSync',()=>{created=true;});
  await assert.rejects(startReferencePostgres({operationId:'bad'}),/retain pending/);
  assert.equal(created,false);
});
test('direct execution remains held',()=>{
  const result=spawnSync(process.execPath,[require.resolve('../sandbox-reference-postgres.cjs')],{encoding:'utf8'});
  assert.equal(result.status,1); assert.match(result.stderr,/held/);
});
