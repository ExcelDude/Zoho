import assert from 'node:assert/strict';
import {planRentReceipt,planNsfReversal} from './rent_receipt_allocation_preview.mjs';

const controls={tenantMappingApproved:true,bankAccountRoleApproved:true,statementLineVerified:true,rentChargeSourceApproved:true};
const receipt={receiptId:'REC1',bankTransactionId:'BANK1',bankAccountId:'RENT-TRUST',
 bankStatementLineId:'LINE1',tenantId:'T1',leaseId:'L1',propertyId:'P1',booksCustomerId:'C1',
 amountCents:300000,settlementStatus:'CLEARED',sourceSystem:'BOOKS_BANK',
 booksEvidenceId:'BOOKS1',bankEvidenceId:'STATEMENT1'};
const charge=(id,due,outstanding=300000)=>({chargeId:id,tenantId:'T1',leaseId:'L1',propertyId:'P1',
 dueDate:due,status:'ISSUED',outstandingCents:outstanding,originalCents:outstanding,approvedSourceSnapshot:true});
const run=(r=receipt,charges=[charge('JAN','2027-01-01')],extra={})=>
 planRentReceipt({receipt:r,charges,controls,...extra});
const exact=run();
assert.equal(exact.status,'REVIEW_ONLY');
assert.equal(exact.allocatedCents,300000);
assert.equal(exact.unappliedCents,0);
assert.equal(exact.allocations[0].amountCents,300000);
assert.equal(exact.postingAllowed,false);
assert.equal(exact.booksWriteAllowed,false);

const partial=run({...receipt,amountCents:120000});
assert.equal(partial.status,'REVIEW_ONLY');
assert.equal(partial.allocatedCents,120000);
assert.equal(partial.remainingChargeCents,180000);
assert(partial.warnings.includes('PARTIAL_RECEIPT_OUTSTANDING_CHARGES_REMAIN'));

const over=run({...receipt,amountCents:350000});
assert.equal(over.status,'REVIEW_ONLY');
assert.equal(over.unappliedCents,50000);
assert(over.warnings.includes('UNAPPLIED_RENT_FUNDS_REQUIRE_MANUAL_CREDIT_OR_SUSPENSE_REVIEW'));

const split=run({...receipt,amountCents:450000},[charge('FEB','2027-02-01',300000),charge('JAN','2027-01-01',300000)]);
assert.deepEqual(split.allocations.map(a=>[a.chargeId,a.amountCents]),[['JAN',300000],['FEB',150000]]);
assert.equal(split.remainingChargeCents,150000);
assert.equal(run(receipt,[]).status,'REVIEW_ONLY');
assert.equal(run(receipt,[]).unappliedCents,300000);

for(const r of [
 {...receipt,settlementStatus:'PENDING'}, {...receipt,bankEvidenceId:null},
 {...receipt,amountCents:-1},{...receipt,amountCents:1.5},
 {...receipt,sourceSystem:'UNVERIFIED'}, {...receipt,tenantId:null},
 {...receipt,bankStatementLineId:null}
]){
 assert.equal(run(r).status,'HOLD');
}
assert.equal(run(receipt,[charge('DUP','2027-01-01'),charge('DUP','2027-02-01')]).status,'HOLD');
assert.equal(run(receipt,[{...charge('JAN','2027-01-01'),propertyId:'OTHER'}]).status,'HOLD');
assert.equal(run(receipt,[{...charge('JAN','2027-01-01'),approvedSourceSnapshot:false}]).status,'HOLD');
assert.equal(run(receipt,[{...charge('JAN','2027-01-01'),outstandingCents:400000}]).status,'HOLD');
assert.equal(run(receipt,[charge('JAN','2027-01-01')],{priorReceiptIds:['REC1']}).status,'HOLD');
assert.equal(run(receipt,[charge('JAN','2027-01-01')],{controls:{...controls,bankAccountRoleApproved:false}}).status,'HOLD');
assert.equal(run(receipt,[charge('JAN','2027-01-01')],{controls:{...controls,tenantMappingApproved:false}}).status,'HOLD');

const returned={returnId:'NSF1',bankTransactionId:'BANK-RETURN-1',bankStatementLineId:'NSF-LINE',
 originalReceiptId:'REC1',originalBankTransactionId:'BANK1',amountCents:300000,
 status:'RETURNED',bankEvidenceId:'RETURN-STATEMENT',booksEvidenceId:'BOOKS-NSF'};
const reversalControls={originalEventPostedVerified:true,bankReturnClearedVerified:true,originalBankRoleApproved:true,reversalApproved:true};
const reverse=(o=exact,r=returned,extra={})=>planNsfReversal({original:o,returned:r,controls:reversalControls,...extra});
const good=reverse();
assert.equal(good.status,'REVERSAL_REVIEW_ONLY');
assert.deepEqual(good.reverseChargeAllocations.map(x=>x.amountCents),[-300000]);
assert.equal(good.reverseUnappliedCents,0);
assert.equal(good.postingAllowed,false);
assert.equal(reverse(over,{...returned,amountCents:350000}).reverseUnappliedCents,-50000);
for(const r of [
 {...returned,amountCents:299999},
 {...returned,originalReceiptId:'OTHER'},
 {...returned,originalBankTransactionId:'UNKNOWN'},
 {...returned,bankStatementLineId:null},
 {...returned,bankEvidenceId:null},
 {...returned,bankTransactionId:'BANK1'},
 {...returned,status:'PENDING'}
])assert.equal(reverse(exact,r).status,'HOLD');
assert.equal(reverse(exact,returned,{priorReturnIds:['NSF1']}).status,'HOLD');
assert.equal(reverse(exact,returned,{priorReturnIds:['REC1']}).status,'HOLD');
assert.equal(reverse(exact,returned,{controls:{...reversalControls,reversalApproved:false}}).status,'HOLD');
assert.equal(reverse({...exact,amountCents:123}).status,'HOLD');
console.log('Rent receipt allocation and NSF reversal synthetic controls passed; no financial writes');
