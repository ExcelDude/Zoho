/** READ-ONLY contract for Iris rent payment allocation; no Books or bank writes.
 * All monetary amounts use integer CAD cents. Identity and settlement flags must
 * be authenticated upstream; booleans here do not independently verify evidence.
 */
const validId=x=>typeof x==='string'&&x.length>0&&x.length<=256&&/^[A-Za-z0-9:_./|%-]+$/.test(x);
const validCents=x=>Number.isSafeInteger(x)&&x>=0;
const validDate=x=>typeof x==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(x)&&!Number.isNaN(Date.parse(x))&&new Date(x+'T00:00:00Z').toISOString().slice(0,10)===x;
const safe={postingAllowed:false,bankMutationAllowed:false,payoutAllowed:false,booksWriteAllowed:false};
const hold=(issues,details={})=>({status:'HOLD',issues:[...new Set(issues)],allocations:[],unappliedCents:null,...details,...safe});

export function planRentReceipt({receipt,charges=[],priorReceiptIds=[],controls={}}={}) {
 const issues=[];
 if(!receipt||!validId(receipt.receiptId)||!validId(receipt.bankTransactionId)||!validId(receipt.bankAccountId)||!validId(receipt.bankStatementLineId))issues.push('INVALID_RECEIPT_IDENTIFIERS');
 if(!receipt||!validId(receipt.tenantId)||!validId(receipt.leaseId)||!validId(receipt.propertyId)||!validId(receipt.booksCustomerId))issues.push('TENANT_LEASE_BOOKS_ID_MISSING');
 if(!validCents(receipt?.amountCents)||receipt.amountCents===0)issues.push('INVALID_RECEIPT_CENTS');
 if(receipt?.settlementStatus!=='CLEARED'||receipt?.sourceSystem!=='BOOKS_BANK'||!receipt?.booksEvidenceId||!receipt?.bankEvidenceId)issues.push('BANK_RECEIPT_NOT_AUTHENTICATED_CLEARED');
 if(controls.tenantMappingApproved!==true||controls.bankAccountRoleApproved!==true||controls.statementLineVerified!==true||controls.rentChargeSourceApproved!==true)issues.push('AUTHORITY_OR_SOURCE_CONTROL_MISSING');
 if(!Array.isArray(priorReceiptIds)||priorReceiptIds.includes(receipt?.receiptId)||priorReceiptIds.includes(receipt?.bankTransactionId))issues.push('RECEIPT_REPLAY_OR_HISTORY_INVALID');
 if(!Array.isArray(charges))issues.push('CHARGES_COLLECTION_INVALID');
 if(issues.length)return hold(issues,{receiptId:receipt?.receiptId??null});
 const seen=new Set(),sorted=[];
 for(const c of charges){
  if(!validId(c?.chargeId)||seen.has(c.chargeId)){issues.push('DUPLICATE_OR_MISSING_CHARGE_ID');continue}
  seen.add(c.chargeId);
  if(c.tenantId!==receipt.tenantId||c.leaseId!==receipt.leaseId||c.propertyId!==receipt.propertyId)issues.push('CROSS_TENANCY_CHARGE');
  if(!validDate(c.dueDate)||c.status!=='ISSUED'||!validCents(c.outstandingCents)||!validCents(c.originalCents)||c.outstandingCents>c.originalCents)issues.push('CHARGE_STATE_OR_AMOUNT_INVALID');
  if(c.approvedSourceSnapshot!==true)issues.push('CHARGE_SOURCE_UNAPPROVED');
  sorted.push(c);
 }
 if(issues.length)return hold(issues,{receiptId:receipt.receiptId});
 sorted.sort((a,b)=>a.dueDate.localeCompare(b.dueDate)||a.chargeId.localeCompare(b.chargeId));
 const allocations=[];let available=receipt.amountCents,originalDue=0;
 for(const c of sorted){
  originalDue+=c.outstandingCents;
  if(!Number.isSafeInteger(originalDue))return hold(['UNSAFE_CENTS_TOTAL'],{receiptId:receipt.receiptId});
  const applied=Math.min(available,c.outstandingCents);
  if(applied>0)allocations.push({chargeId:c.chargeId,amountCents:applied,tenantId:c.tenantId,leaseId:c.leaseId,propertyId:c.propertyId});
  available-=applied;
 }
 const allocated=receipt.amountCents-available;
 if(!Number.isSafeInteger(allocated)||allocations.reduce((s,a)=>s+a.amountCents,0)!==allocated)return hold(['ALLOCATION_ARITHMETIC_MISMATCH'],{receiptId:receipt.receiptId});
 const warnings=[];
 if(available>0)warnings.push('UNAPPLIED_RENT_FUNDS_REQUIRE_MANUAL_CREDIT_OR_SUSPENSE_REVIEW');
 if(allocated<originalDue)warnings.push('PARTIAL_RECEIPT_OUTSTANDING_CHARGES_REMAIN');
 if(sorted.length===0)warnings.push('NO_APPROVED_CHARGE_TO_APPLY');
 return {status:'REVIEW_ONLY',receiptId:receipt.receiptId,bankTransactionId:receipt.bankTransactionId,
  amountCents:receipt.amountCents,allocatedCents:allocated,unappliedCents:available,
  remainingChargeCents:originalDue-allocated,allocations,warnings,
  immutableSourceRequired:true,bankClearedReadbackRequired:true,trustSubledgerRequired:true,...safe};
}

/** Match a returned payment to a previously cleared, reviewed receipt preview.
 * Never directly posts the reverse entry; independent bank and Books reconciliation
 * and an approved backend original event are still required.
 */
export function planNsfReversal({original,returned,priorReturnIds=[],controls={}}={}) {
 const issues=[];
 if(!original||original.status!=='REVIEW_ONLY'||original.postingAllowed!==false||!validId(original.receiptId)||!validId(original.bankTransactionId)||!validCents(original.amountCents)||original.amountCents===0)issues.push('ORIGINAL_RECEIPT_PREVIEW_INVALID');
 if(!Array.isArray(original?.allocations)||!validCents(original?.allocatedCents)||!validCents(original?.unappliedCents)||original.allocatedCents+original.unappliedCents!==original.amountCents)issues.push('ORIGINAL_ALLOCATION_PROOF_INVALID');
 if(!returned||!validId(returned.returnId)||!validId(returned.bankTransactionId)||!validId(returned.bankStatementLineId)||!returned.bankEvidenceId||!returned.booksEvidenceId)issues.push('RETURN_BANK_EVIDENCE_MISSING');
 if(returned?.originalReceiptId!==original?.receiptId||returned?.originalBankTransactionId!==original?.bankTransactionId||returned?.bankTransactionId===original?.bankTransactionId)issues.push('RETURN_NOT_LINKED_TO_ORIGINAL');
 if(returned?.status!=='RETURNED'||!validCents(returned?.amountCents)||returned.amountCents!==original?.amountCents)issues.push('RETURN_AMOUNT_OR_STATE_MISMATCH');
 if(!Array.isArray(priorReturnIds)||priorReturnIds.includes(returned?.returnId)||priorReturnIds.includes(original?.receiptId))issues.push('RETURN_ALREADY_RECORDED');
 if(controls.originalEventPostedVerified!==true||controls.bankReturnClearedVerified!==true||controls.originalBankRoleApproved!==true||controls.reversalApproved!==true)issues.push('REVERSAL_EVIDENCE_OR_APPROVAL_MISSING');
 if(issues.length)return hold(issues,{originalReceiptId:original?.receiptId??null,returnId:returned?.returnId??null});
 return {status:'REVERSAL_REVIEW_ONLY',originalReceiptId:original.receiptId,returnId:returned.returnId,
  reverseChargeAllocations:original.allocations.map(a=>({...a,amountCents:-a.amountCents})),
  reverseUnappliedCents:original.unappliedCents===0?0:-original.unappliedCents,originalAmountCents:original.amountCents,
  requiresOriginalImmutableEvent:true,requiresNewReversalEvent:true,...safe};
}
