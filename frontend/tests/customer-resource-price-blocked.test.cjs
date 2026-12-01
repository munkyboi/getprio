require('tsx/cjs');
require.extensions['.css'] = () => {};

const test = require('node:test');
const assert = require('node:assert/strict');
const React = require('react');
global.React = React;
const {renderToStaticMarkup} = require('react-dom/server');
const {CustomerResourceSelectionView} = require('../src/customer/components/booking/CustomerResourceSelectionView.tsx');

function render(blockedServices) {
  const model = {
    catalog: {
      contractVersion: 4,
      enabled: true,
      resourceServiceSlugs: blockedServices.map(service => service.id),
      blockedServices,
      services: [],
    },
    value: [],
    disabled: false,
    toggleService() {}, selectMembers() {}, updateResource() {}, toggleExtra() {}, updateExtra() {},
  };
  return renderToStaticMarkup(React.createElement(CustomerResourceSelectionView, {model}));
}

test('unconfirmed resource price keeps the service named and gives neutral guidance', () => {
  const html = render([{id: 'court-rental', name: 'Court rental', reasonCode: 'BOOKING_RESOURCE_PRICE_UNCONFIRMED'}]);
  assert.match(html, /Court rental: Booking for this service is temporarily unavailable\. Please contact the vendor\./);
  assert.doesNotMatch(html, /availability setup/);
  assert.doesNotMatch(html, /Select Court rental/);
});

test('other and older blocked reasons retain setup guidance', () => {
  const html = render([
    {id: 'room', name: 'Room rental', reasonCode: 'RESOURCE_SETUP_REQUIRED'},
    {id: 'chair', name: 'Chair rental'},
  ]);
  assert.match(html, /Room rental: This service needs staff, space, or equipment availability setup/);
  assert.match(html, /Chair rental: This service needs staff, space, or equipment availability setup/);
  assert.doesNotMatch(html, /temporarily unavailable/);
});

test('catalog without blocked services shows no unavailable warning', () => {
  const html = render([]);
  assert.doesNotMatch(html, /temporarily unavailable|availability setup/);
});
