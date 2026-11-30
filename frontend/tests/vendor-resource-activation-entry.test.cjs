require('tsx/cjs');
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),React=require('react');
const {renderToStaticMarkup}=require('react-dom/server');
const {ResourcePoolsGrid}=require('../src/vendor/ResourceConfigurationCards.tsx');
const {LocalResourceActivation}=require('../src/vendor/LocalResourceActivation.tsx');

test('Locations resource cards expose tracking action while queue selection remains separate',()=>{
 const pool={id:'13',name:'Court 1',capacity:4,tracking_enabled:false,archived_at:null};
 const data={version:'config-7',pools:[pool],requirements:[],services:[],resourceActivation:{capability:'vendor-resource-activation-v1',available:true,pools:[{poolId:'13',poolRevision:'2',status:'ready',blockReason:null}]}};
 const html=renderToStaticMarkup(React.createElement(ResourcePoolsGrid,{data,items:data.pools,disabled:false,onEdit(){},activationForPool:id=>React.createElement(LocalResourceActivation,{configuration:data,poolId:id,tenant:'club',location:'mandaue',token:'session',disabled:false,onBusy(){},onChanged(){},onRefresh(){}})}));
 assert.match(html,/Court 1/);
 assert.match(html,/Enable tracking for Court 1/);
 assert.match(html,/Edit Court 1 pool/);
 const page=fs.readFileSync(path.resolve(__dirname,'../src/components/VendorResourceConfiguration.tsx'),'utf8');
 assert.match(page,/activationForPool=\{\(poolId\) => \(/);
 assert.match(page,/queryKey: \["vendor-queue-type", props\.tenantSlug, props\.locationSlug\]/);
 assert.doesNotMatch(page,/saveQueueType|setSelectedQueueType/);
 const action=fs.readFileSync(path.resolve(__dirname,'../src/vendor/LocalResourceActivation.tsx'),'utf8');
 assert.match(action,/Activating this pool does not change the selected queue type/);
 assert.match(action,/Retry same activation/);
});
