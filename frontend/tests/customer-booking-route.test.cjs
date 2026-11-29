require('tsx/cjs');
require.extensions['.css']=()=>{};
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');

test('legacy vendor booking URLs redirect to canonical Customer details and retain query and fragment',()=>{
 const app=fs.readFileSync(path.join(__dirname,'../src/surfaces/CustomerApp.tsx'),'utf8');
 assert.match(app,/export function getCustomerBookingDetailsLocation\(bookingId: string \| undefined, search: string, hash: string\)/);
 assert.match(app,/pathname: bookingId \? `\/lists\/bookings\/\$\{encodeURIComponent\(bookingId\)\}` : "\/lists\/bookings", search, hash/);
 assert.match(app,/return <Navigate replace to=\{getCustomerBookingDetailsLocation\(bookingId, location\.search, location\.hash\)\} \/>/);
 assert.match(app,/<Route path="\/vendors\/:tenantSlug\/bookings\/:bookingId" element=\{<CustomerLegacyBookingRedirect \/>\} \/>/);
 assert.match(app,/<Route path="\/lists\/bookings\/:bookingId" element=\{<CustomerBookingDetailsViewPage \/>\} \/>/);
});

test('successful Customer booking navigates directly to canonical booking details',()=>{
 const page=fs.readFileSync(path.join(__dirname,'../src/pages/BookingRequestPage.tsx'),'utf8');
 assert.match(page,/navigate\(`\/lists\/bookings\/\$\{encodeURIComponent\(booking\.id\)\}`\s*,\s*\{\s*replace:\s*true\s*\}\)/);
 assert.doesNotMatch(page,/navigate\(`\/vendors\/\$\{encodeURIComponent\(booking\.tenantSlug\)\}\/bookings/);
});
