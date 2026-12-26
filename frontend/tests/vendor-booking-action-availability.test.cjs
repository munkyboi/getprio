require('tsx/cjs');
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {bookingActionAvailability}=require('../src/vendor/booking/bookingActionAvailability.ts');
const booking=(patch={})=>({status:'pending',paymentStatus:'paid',serviceManualPaymentRequired:true,paymentVerifiedAt:null,paymentProof:null,checkedInAt:null,linkedTicket:null,noShowAt:null,expiredAt:null,...patch});
test('admin actions respect booking lifecycle and payment',()=>{
 for(const status of ['canceled','completed','missed']) assert.deepEqual(bookingActionAvailability(booking({status}),true),{canCancel:false,canReschedule:false,canConfirm:false,canReviewPayment:false});
 for(const field of ['checkedInAt','linkedTicket','noShowAt','expiredAt']) assert.equal(bookingActionAvailability(booking({[field]:'present'}),true).canCancel,false);
 assert.deepEqual(bookingActionAvailability(booking(),true),{canCancel:true,canReschedule:true,canConfirm:true,canReviewPayment:false});
 assert.deepEqual(bookingActionAvailability(booking({paymentStatus:'pending',paymentProof:{}}),true),{canCancel:true,canReschedule:false,canConfirm:false,canReviewPayment:true});
 for(const status of ['confirmed','rescheduled']) { const a=bookingActionAvailability(booking({status}),true); assert.equal(a.canCancel,true); assert.equal(a.canReschedule,true); assert.equal(a.canConfirm,false); }
 assert.deepEqual(bookingActionAvailability(booking(),false),{canCancel:false,canReschedule:false,canConfirm:false,canReviewPayment:false});
});
