const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../src/customer/pages/CustomerVendorDetailsPage.tsx'), 'utf8');
const ast = ts.createSourceFile('vendor.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const declaration = ast.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === 'getCustomerQueueCardMetrics');
assert.ok(declaration, 'Customer queue metrics selector must exist');
const js = ts.transpileModule(declaration.getText(ast), { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText;
const box = { exports: {} };
vm.runInNewContext(js, box);
const metrics = box.exports.getCustomerQueueCardMetrics;
const queue = (queueType, activeResourceService) => ({
  location: { queueType },
  stats: { waitingCount: 0, estimatedWaitMinutes: 0, currentTicketNumber: null },
  activeResourceService,
});

test('resource queue shows one current request without treating it as a FIFO ticket', () => {
  const one = metrics(queue('resource', { activeCount: 1, requestLabel: 'P001' }));
  assert.equal(one.resourceQueue, true);
  assert.equal(one.inService, 'P001');
  assert.equal(metrics(queue('resource', { activeCount: 1, requestLabel: null })).inService, '1 service');
});

test('resource queue distinguishes idle, multiple active, and unavailable projections', () => {
  assert.equal(metrics(queue('resource', { activeCount: 0, requestLabel: null })).inService, 'None right now');
  assert.equal(metrics(queue('resource', { activeCount: 3, requestLabel: null })).inService, '3 services');
  assert.equal(metrics(queue('resource', undefined)).inService, 'Unavailable');
  assert.equal(metrics(queue('resource', { activeCount: -1, requestLabel: null })).inService, 'Unavailable');
});

test('simple and workflow queues keep their existing ticket metrics', () => {
  assert.equal(metrics(queue('simple', { activeCount: 1, requestLabel: 'P001' })).resourceQueue, false);
  assert.equal(metrics(queue('workflow', { activeCount: 1, requestLabel: 'P001' })).resourceQueue, false);
  assert.match(source, /queueMetrics\?\.resourceQueue \? \([\s\S]*In service now[\s\S]*\) : \([\s\S]*Estimated wait[\s\S]*Currently serving/);
  assert.match(source, /Waiting in line/);
  assert.match(source, /This location is accepting service requests\./);
  assert.doesNotMatch(source, /Resource appointments|Choose resources/);
});
