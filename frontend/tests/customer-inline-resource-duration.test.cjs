require('tsx/cjs');
require.extensions['.css'] = () => {};

const test = require('node:test');
const assert = require('node:assert/strict');
const React = require('react');
global.React = React;
const { renderToStaticMarkup } = require('react-dom/server');
const { CustomerResourceSelectionView } = require('../src/customer/components/booking/CustomerResourceSelectionView.tsx');

const duration = { baseMinutes: 60, minCount: 1, maxCount: 8, stepCount: 1, defaultCount: 1, visible: true, version: 'a'.repeat(64) };
const resource = (id, member, count, extras = []) => ({ resourceSelectionId: id, resourceMemberId: member, quantity: 1, durationCount: count, durationVersion: duration.version, extras });
const namedService = { id: 'court', slug: 'court', name: 'Court rental', assignment: 'named', resourceReady: true, quantityMax: 1, duration, resources: [
  { id: 'court-1', name: 'Court 1', enabled: true },
  { id: 'court-2', name: 'Court 2', enabled: true },
], extras: [] };
const model = (service, resources) => ({
  catalog: { services: [service], enabled: true },
  value: [{ serviceSelectionId: 'selection', serviceId: service.id, resources }],
  disabled: false,
  executionMode: 'parallel',
  isMemberOccupied() { return false; },
  toggleService() {}, selectMembers() {}, updateResource() {}, toggleExtra() {}, updateExtra() {},
});
const render = (service, resources) => renderToStaticMarkup(React.createElement(CustomerResourceSelectionView, { model: model(service, resources) }));

test('selected named courts show duration beside their own choice without duplicate leaves', () => {
  const html = render(namedService, [resource('first', 'court-1', 3)]);
  assert.match(html, /customer-resource-member-row[\s\S]*Court 1[\s\S]*Court 1 duration count[\s\S]*180 minutes total/);
  assert.match(html, /Court 2/);
  assert.equal((html.match(/customer-resource-duration/g) || []).length, 1);
  assert.doesNotMatch(html, /customer-resource-leaf/);
  assert.match(html, /aria-label="Increase Court 1 duration count"/);
  assert.doesNotMatch(html, /aria-label="Increase Court 2 duration count"/);
});

test('two selected courts retain separate accessible controls and fixed duration stays hidden', () => {
  const html = render(namedService, [resource('first', 'court-1', 3), resource('second', 'court-2', 1)]);
  assert.match(html, /aria-label="Increase Court 1 duration count"/);
  assert.match(html, /aria-label="Increase Court 2 duration count"/);
  assert.match(html, /180 minutes total/);
  assert.match(html, /60 minutes total/);
  const fixed = render({ ...namedService, duration: { ...duration, maxCount: 1 } }, [resource('first', 'court-1', 1)]);
  assert.doesNotMatch(fixed, /customer-resource-duration/);
});

test('a simultaneous duplicate names the affected choice beside its selection', () => {
  const presentation = model(namedService, [resource('first', 'court-1', 1)]);
  presentation.conflictingMemberIds = new Set(['court-1']);
  const html = renderToStaticMarkup(React.createElement(CustomerResourceSelectionView, { model: presentation }));
  assert.match(html, /Court 1 is assigned more than once at the same time/);
  assert.match(html, /role="alert"/);
  assert.doesNotMatch(html, /Court 2 is assigned more than once/);
});

test('occupied members show why they cannot be added while checked members remain removable', () => {
  const presentation = model(namedService, [resource('first', 'court-1', 1)]);
  presentation.isMemberOccupied = (_, id) => id === 'court-2';
  const html = renderToStaticMarkup(React.createElement(CustomerResourceSelectionView, { model: presentation }));
  assert.match(html, /Court 2 · Already selected for a simultaneous service/);
  assert.match(html, /disabled[^>]*>[\s\S]*Court 2 · Already selected/);
  assert.match(html, /checked[^>]*>[\s\S]*Court 1/);
  const sequential = { ...presentation, executionMode: 'sequential' };
  const sequentialHtml = renderToStaticMarkup(React.createElement(CustomerResourceSelectionView, { model: sequential }));
  assert.match(sequentialHtml, /Court 2 · Already selected in this service/);
});

test('named add-on choices use the same occupancy rule', () => {
  const extra = { ...namedService, id: 'extra', slug: 'extra', name: 'Equipment', resources: [
    { id: 'court-1', name: 'Court 1', enabled: true }, { id: 'court-2', name: 'Court 2', enabled: true },
  ] };
  const service = { ...namedService, extras: [{ serviceId: 'extra', required: true }] };
  const selection = resource('first', 'court-1', 1, [{ extraSelectionId: 'extra-choice', serviceId: 'extra', quantity: 1, durationCount: 1, durationVersion: duration.version, resourceMemberIds: ['court-2'] }]);
  const presentation = model(service, [selection]);
  presentation.catalog.services.push(extra);
  presentation.isMemberOccupied = (_, id) => id === 'court-1' || id === 'court-2';
  const html = renderToStaticMarkup(React.createElement(CustomerResourceSelectionView, { model: presentation }));
  assert.match(html, /Court 1 · Already selected for a simultaneous service/);
  assert.match(html, /checked[^>]*>[\s\S]*Court 2/);
});

test('named extras remain associated with the selected member below the choices', () => {
  const extra = { id: 'shoes', slug: 'shoes', name: 'Shoe rental', assignment: 'automatic', resourceReady: true, quantityMax: 1, duration, resources: [], extras: [] };
  const service = { ...namedService, extras: [{ serviceId: 'shoes', required: false }] };
  const presentation = model(service, [resource('first', 'court-1', 2)]);
  presentation.catalog.services.push(extra);
  const html = renderToStaticMarkup(React.createElement(CustomerResourceSelectionView, { model: presentation }));
  assert.match(html, /customer-resource-member-row[\s\S]*120 minutes total/);
  assert.match(html, /customer-resource-leaf[\s\S]*Court 1[\s\S]*Shoe rental/);
  assert.equal((html.match(/customer-resource-duration/g) || []).length, 1);
});

test('inline controls retain their bounds, disabled state, and button semantics', () => {
  const presentation = model(namedService, [resource('first', 'court-1', 8)]);
  presentation.disabled = true;
  const html = renderToStaticMarkup(React.createElement(CustomerResourceSelectionView, { model: presentation }));
  assert.match(html, /aria-label="Increase Court 1 duration count"[^>]*disabled/);
  assert.match(html, /aria-label="Decrease Court 1 duration count"[^>]*disabled/);
  assert.match(html, /type="button"[^>]*aria-label="Increase Court 1 duration count"/);
  assert.match(html, /<output aria-label="Court 1 duration count">8<\/output>/);
});

test('automatic assignment retains its original quantity and duration controls', () => {
  const automatic = { ...namedService, assignment: 'automatic', resources: [] };
  const html = render(automatic, [resource('first', undefined, 2)]);
  assert.match(html, /customer-resource-leaf/);
  assert.match(html, /aria-label="Increase Quantity"/);
  assert.match(html, /aria-label="Increase Duration count"/);
});
