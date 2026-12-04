const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');

test('all transactional email actions use their intended surface origins', () => {
  const script = `
    const { bookingEmailTemplate } = require('./src/services/bookingEmailTemplates');
    const { queueLifecycleEmail } = require('./src/services/queueEmailTemplates');
    const { createBrandedEmail, surfaceEmailUrl } = require('./src/services/emailTemplates');
    const { buildTemplateEmail } = require('./src/services/staffAccessResendTemplates');
    const notification = require('./src/services/notificationService');
    const sent = [];
    notification.sendEmail = async item => { sent.push(item); return true; };
    const { sendWelcomeEmail } = require('./src/services/welcomeEmailService');
    (async () => {
      await sendWelcomeEmail({user:{_id:'u',email:'x@example.invalid'}});
      await sendWelcomeEmail({user:{_id:'u',email:'x@example.invalid'},tenant:{_id:'t',name:'Test'}});
      const booking = bookingEmailTemplate({_id:'id 1', customerUserId:'u'});
      const guest = bookingEmailTemplate({_id:'id', customerUserId:null});
      const queue = queueLifecycleEmail({tenant:{slug:'shop',name:'Shop'}, ticket:{lookupCode:'ABC 123',ticketNumber:'A1',status:'waiting'},kind:'joined'});
      const staff = buildTemplateEmail({before:null,after:{active:true,role:'staff'},tenantName:'Shop',memberName:'Test',occurredAt:'2026-01-01'},'staff');
      const footer = createBrandedEmail({subject:'Test', message:'Test'});
      console.log(JSON.stringify({sent,booking,guest,queue,staff,footer,invalid:surfaceEmailUrl('customer','//evil.invalid/x'),missing:surfaceEmailUrl('customer','/vendors',{nodeEnv:'production',appBaseUrl:'https://marketing.example'}),credentials:surfaceEmailUrl('customer','/vendors',{customerAppUrl:'https://user:secret@customer.example'})}));
    })();`;
  const env = { ...process.env, APP_BASE_URL:'https://marketing.example', MARKETING_URL:'https://marketing.example', CUSTOMER_APP_URL:'https://customer.example', VENDOR_APP_URL:'https://vendor.example', CLIENT_URL:'https://customer.example' };
  const result = JSON.parse(execFileSync(process.execPath, ['-e', script], { cwd: require('node:path').join(__dirname, '..'), env, encoding:'utf8' }));
  for (const field of ['html','text']) {
    assert.match(result.sent[0][field], /https:\/\/customer\.example\/vendors/);
    assert.match(result.sent[1][field], /https:\/\/vendor\.example\/dashboard/);
    assert.match(result.queue[field], /https:\/\/customer\.example\/ticket\/shop\?ticket=ABC%20123/);
    assert.match(result.footer[field], /https:\/\/marketing\.example\/contact/);
  }
  assert.equal(result.booking.actionUrl,'https://customer.example/account/bookings/id%201');
  assert.equal(result.guest.actionUrl,'');
  assert.equal(result.staff.resendTemplate.variables.ACTION_URL,'https://vendor.example/dashboard');
  assert.equal(result.invalid,'');
  assert.equal(result.missing,'');
  assert.equal(result.credentials,'');
});
