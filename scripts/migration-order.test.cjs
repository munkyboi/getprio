const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const {DEPENDENCIES, orderMigrationNames, orderedMigrationFiles} = require('./helpers/migration-order.cjs');

test('unrelated migrations retain lexical order and names are never rewritten', () => {
  const names=['003.sql','001.sql','002.sql'];
  assert.deepEqual(orderMigrationNames(names),['001.sql','002.sql','003.sql']);
  assert.deepEqual(names,['003.sql','001.sql','002.sql']);
});
test('real migration inventory orders every explicit prerequisite before its dependent, including final V4 constraint', () => {
  const directory=path.join(__dirname,'../database/migrations');
  const files=orderedMigrationFiles(directory),names=files.map(file=>path.basename(file));
  assert.equal(names.length,fs.readdirSync(directory).filter(file=>!file.startsWith('._')&&file.endsWith('.sql')).length);
  for(const [name,dependencies] of Object.entries(DEPENDENCIES))for(const dependency of dependencies)assert.ok(names.indexOf(dependency)<names.indexOf(name),`${dependency} precedes ${name}`);
  assert.ok(names.indexOf('20261017_selection_child_execution.sql')<names.indexOf('20261017_queue_service_configuration_v4.sql'));
  const unrelated=names.filter(name=>!Object.hasOwn(DEPENDENCIES,name)&&!Object.values(DEPENDENCIES).flat().includes(name));
  assert.deepEqual(unrelated,[...unrelated].sort());
});
test('ignores macOS AppleDouble sidecars while retaining actual SQL filenames', () => {
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'getprio-migration-sidecar-'));
  try {
    fs.writeFileSync(path.join(directory,'001.sql'),'SELECT 1;');
    fs.writeFileSync(path.join(directory,'._001.sql'),Buffer.from([0,5,22,7]));
    fs.writeFileSync(path.join(directory,'.hidden.sql'),'SELECT 2;');
    assert.deepEqual(orderedMigrationFiles(directory).map(file=>path.basename(file)),['.hidden.sql','001.sql']);
  } finally { fs.rmSync(directory,{recursive:true,force:true}); }
});
test('missing prerequisite, cycle and duplicate names fail before producing an apply order', () => {
  assert.throws(()=>orderMigrationNames(['dependent.sql'],{'dependent.sql':['missing.sql']}),/requires missing file/);
  assert.throws(()=>orderMigrationNames(['a.sql','b.sql'],{'a.sql':['b.sql'],'b.sql':['a.sql']}),/dependency cycle/);
  assert.throws(()=>orderMigrationNames(['a.sql','a.sql']),/Duplicate migration/);
});

test('UTF-16 filename order and tracked Docker manifest match the shared planner', () => {
  assert.deepEqual(orderMigrationNames(['é.sql','a.sql','2.sql','😀.sql','A.sql','10.sql','\uE000.sql','_.sql'], {}),
    ['10.sql','2.sql','A.sql','_.sql','a.sql','é.sql','😀.sql','\uE000.sql']);
  const directory=path.join(__dirname,'../database/migrations');
  assert.equal(fs.readFileSync(path.join(directory,'migration-order.txt'),'utf8'),
    orderedMigrationFiles(directory).map(file=>path.basename(file)).join('\n')+'\n', 'regenerate Docker manifest with the shared dependency planner after adding migrations');
});

test('Vendor activation migration removes only historical disabled check and keeps tracking default untouched',()=>{
 const sql=fs.readFileSync(path.join(__dirname,'../database/migrations/20261025_vendor_resource_activation.sql'),'utf8');
 assert.match(sql,/DROP CONSTRAINT IF EXISTS resource_pools_tracking_disabled_check/);
 assert.doesNotMatch(sql,/UPDATE\s|INSERT\s|SET DEFAULT|DROP TABLE|DROP COLUMN|ADD COLUMN/);
});
