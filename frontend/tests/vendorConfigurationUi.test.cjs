require('tsx/cjs');
const test=require('node:test');const assert=require('node:assert/strict');const React=require('react');const {renderToStaticMarkup}=require('react-dom/server');
const render=(component,props)=>renderToStaticMarkup(React.createElement(component,props));
test('resource demand validation requires positive whole units within the selected pool capacity',()=>{
 const {validResourceUnits,hasResourceEdits}=require('../src/components/VendorResourceConfigurationForms.tsx');
 assert.equal(validResourceUnits(1),true);assert.equal(validResourceUnits(100),true);
 for(const value of [0,-1,101,1.5,'','2'])assert.equal(validResourceUnits(value),false);
 assert.equal(validResourceUnits(3,2),false);assert.equal(validResourceUnits(2,2),true);
 const pool={kind:'pool',name:'Courts',initialName:'Courts',capacity:2,initialCapacity:2,version:'revision'};
 assert.equal(hasResourceEdits(pool),false);assert.equal(hasResourceEdits({...pool,capacity:3}),true);
 const requirement={kind:'requirement',existing:true,serviceId:'a',poolId:'b',units:1,initialServiceId:'a',initialPoolId:'b',initialUnits:1,version:'revision'};
 assert.equal(hasResourceEdits(requirement),false);assert.equal(hasResourceEdits({...requirement,poolId:'c'}),true);
});

test('configuration input exposes validation guidance and disabled pending controls',()=>{
 const {ConfigurationScope,ConfigurationInput,ConfigurationCheck}=require('../src/vendor/ConfigurationUi.tsx');
 const html=render(ConfigurationScope,{busy:true,children:[React.createElement(ConfigurationInput,{key:'name',label:'Pool name',error:'Name is required',value:'',onChange(){}}),React.createElement(ConfigurationCheck,{key:'toggle',label:'Enable counter',checked:true,onChange(){}})]});
 assert.match(html,/aria-invalid="true"/);assert.match(html,/aria-describedby=/);assert.match(html,/Name is required/);assert.equal((html.match(/ disabled=""/g)||[]).length,2);
});
test('location save keeps canonical identity and retries hours through the operations client',()=>{
 const source=require('node:fs').readFileSync(require('node:path').join(__dirname,'../src/pages/VendorDashboardPage.tsx'),'utf8');
 assert.match(source,/async function saveLocation\(\)/);assert.match(source,/vendorDashboardOperations\.saveLocation\(/);assert.match(source,/vendorDashboardOperations\.saveLocationHours\(/);assert.match(source,/locationResponse\.location\.slug/);assert.match(source,/catch \(saveError\)/);
});

test('location Booking arrival shares the matched booking entitlement for display and save',()=>{
 const source=require('node:fs').readFileSync(require('node:path').join(__dirname,'../src/pages/VendorDashboardPage.tsx'),'utf8');
 assert.match(source,/const bookingSettingsAllowed = effectiveEntitlementsQuery\.isSuccess && !effectiveEntitlementsQuery\.isPlaceholderData && effectiveEntitlementsQuery\.data\?\.clientTenantSlug === selectedTenantSlug && effectiveEntitlementsQuery\.data\?\.entitlements\?\.serviceBookingAccess === true/);
 const editor=source.slice(source.indexOf('data-location-tab="queue"'),source.indexOf('title="Operating hours"'));
 assert.match(editor,/\{bookingSettingsAllowed && \(\s*<ConfigurationSection\s+title="Booking arrival"[\s\S]*?<\/ConfigurationSection>\s*\)\}\s*<ConfigurationSection\s+title="Service timing"/);
 for (const field of ['customerSelfCheckInEnabled', 'serviceTimingEnabled']) {
  assert.match(editor,new RegExp(String.raw`const checked = event\.currentTarget\.checked;\s*setLocationForm\(\(current\) => \(\{\s*\.\.\.current,\s*${field}: checked`));
 }
 const save=source.slice(source.indexOf('async function saveLocation()'),source.indexOf('const locationResponse = await vendorDashboardOperations.saveLocation('));
 assert.match(save,/\.\.\.\(bookingSettingsAllowed \? \{ customerSelfCheckInEnabled: locationForm\.customerSelfCheckInEnabled \} : \{\}\),\s*serviceTimingEnabled: locationForm\.serviceTimingEnabled/);
});

test('resource requirements cannot save against unavailable service or pool metadata',()=>{
 const {validResourceEditor}=require('../src/components/VendorResourceConfigurationForms.tsx');
 const data={pools:[{id:'pool',capacity:2}],services:[{id:'service',name:'Court'}]};
 const editor={kind:'requirement',existing:true,serviceId:'service',poolId:'pool',units:2};
 assert.equal(validResourceEditor(editor,data),true);
 assert.equal(validResourceEditor({...editor,serviceId:'inactive'},data),false);
 assert.equal(validResourceEditor({...editor,poolId:'removed'},data),false);
 assert.equal(validResourceEditor({...editor,units:3},data),false);
 assert.equal(validResourceEditor(editor),false);
});

test('checkbox guidance is announced through its own description ID and retains external guidance',()=>{
 const {ConfigurationCheck}=require('../src/vendor/ConfigurationUi.tsx');
 const html=render(ConfigurationCheck,{label:'Allow self check-in',description:'Customers can check in fifteen minutes before booking.',checked:true,onChange(){},'aria-describedby':'external-help'});
 const ids=html.match(/aria-describedby="([^"]+)"/)[1].split(' ');
 assert.equal(ids[0],'external-help');assert.equal(ids.length,2);
 assert.ok(html.includes(`id="${ids[1]}"`));assert.match(html,/Customers can check in fifteen minutes/);
 assert.doesNotMatch(render(ConfigurationCheck,{label:'Enable counter',checked:true,onChange(){}}),/aria-describedby=/);
});

test('counter staff search and multi-selection preserve hidden assignments',()=>{
 const {filterCounterStaff,toggleCounterStaff}=require('../src/vendor/CounterStaffAssignments.tsx');
 const staff=[{id:'one',name:'Sam Owner',email:'sam@example.invalid'},{id:'two',name:'Pat Staff',email:'pat@example.invalid'},{id:'three',name:'No Email',email:null}];
 assert.deepEqual(filterCounterStaff(staff,' PAT ').map(member=>member.id),['two']);
 assert.deepEqual(filterCounterStaff(staff,'sam@').map(member=>member.id),['one']);
 assert.equal(filterCounterStaff(staff,'null').length,0);assert.equal(filterCounterStaff(staff,'unmatched').length,0);
 const selected=['one','unavailable-member'];
 assert.deepEqual(toggleCounterStaff(selected,'two',true),['one','unavailable-member','two']);
 assert.deepEqual(toggleCounterStaff([...selected,'two'],'two',false),selected);
 assert.deepEqual(toggleCounterStaff(selected,'one',true),selected);
});

test('canonical location identity is preserved through save and hours update failure',()=>{
 const source=require('node:fs').readFileSync(require('node:path').join(__dirname,'../src/pages/VendorDashboardPage.tsx'),'utf8');
 assert.match(source,/locationResponse\.location\.slug/);assert.match(source,/setSelectedLocationSlug\(hoursResponse\.location\.slug\)/);assert.match(source,/setLocationDialogOpen\(false\)/);assert.match(source,/setError\(getErrorMessage\(saveError\)\)/);
});
