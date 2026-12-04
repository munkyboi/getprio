require('tsx/cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const { locationPreferenceKey, requestedLocation, withLocationContext, readLocationPreference, saveLocationPreference } = require('../src/vendor/locationContext.ts');
const { initialQueueLocation } = require('../src/vendor/queueReviewRoute.ts');
const locations = [{slug:'main',isPrimary:true},{slug:'seaside'}];

test('location selection survives navigation and clears the previous request binding', () => {
  const search = withLocationContext('?workspace=operations&request=old&requestLocation=main&filter=waiting', 'salon', 'seaside');
  const params = new URLSearchParams(search);
  assert.equal(params.get('business'), 'salon');
  assert.equal(params.get('location'), 'seaside');
  assert.equal(params.get('filter'), 'waiting');
  assert.equal(params.has('request'), false);
  assert.equal(params.has('requestLocation'), false);
  assert.equal(initialQueueLocation(locations, search), 'seaside');
  assert.equal(initialQueueLocation(locations, '?location=main'), 'main'); // browser back or explicit link
});

test('bound request wins, inaccessible locations fall back to an authorized location', () => {
  assert.equal(requestedLocation('?business=salon&location=main&request=123&requestLocation=seaside', 'salon', 'main'), 'seaside');
  assert.equal(initialQueueLocation(locations, '?location=deleted', 'seaside'), 'seaside');
  assert.equal(initialQueueLocation(locations, '?location=deleted', 'also-deleted'), 'main');
  assert.equal(requestedLocation('?business=other&location=main', 'salon', 'seaside'), 'seaside');
});

test('preferences are scoped by user and business and storage failure is harmless', () => {
  const values = new Map();
  global.window = { localStorage: {getItem: key => values.get(key), setItem: (key, value) => values.set(key, value)} };
  saveLocationPreference('u1', 'salon', 'seaside');
  assert.equal(readLocationPreference('u1', 'salon'), 'seaside');
  assert.equal(readLocationPreference('u2', 'salon'), '');
  assert.equal(readLocationPreference('u1', 'other'), '');
  assert.notEqual(locationPreferenceKey('a:b','c'), locationPreferenceKey('a','b:c'));
  global.window.localStorage = {getItem(){throw Error('blocked')},setItem(){throw Error('blocked')}};
  assert.equal(readLocationPreference('u1', 'salon'), '');
  assert.doesNotThrow(() => saveLocationPreference('u1', 'salon', 'main'));
  delete global.window;
});
