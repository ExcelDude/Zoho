import { cents, dollars, reconcilePool } from './reconciliation.mjs';
/**
 * Requires a complete list of dated, supported bank reconciling items.
 * No posting or auto-classification: only an adjusted bank total for trust QA.
 */
export function reconcileAdjustedTrust(input) {
  const bank = input?.bank;
  if (!bank || !bank.asOf || !bank.evidenceId || bank.evidenceType !== 'BANK_STATEMENT' || bank.adjustmentsComplete !== true || !Array.isArray(bank.adjustments)) return {code:'INCOMPLETE',explanation:'Bank statement and signed-off complete adjustment inventory required'};
  let adjusted = cents(bank.amount);
  const seen = new Set();
  for(const a of bank.adjustments) {
    if (!a.evidenceId || !a.itemId || !a.asOf || a.asOf !== input.cutoff || seen.has(a.itemId)) return {code:'INVALID_ADJUSTMENT', explanation:'Each reconciling item needs unique ID, same cutoff date and evidence'};
    if (!['DEPOSIT_IN_TRANSIT','OUTSTANDING_PAYMENT'].includes(a.type)) return {code:'INVALID_ADJUSTMENT', explanation:'Unsupported adjustment type'};
    const amt = cents(a.amount);
    if (amt < 0) return {code:'INVALID_ADJUSTMENT', explanation:'Adjustment amount must be positive; sign comes from type'};
    seen.add(a.itemId);
    adjusted += (a.type === 'DEPOSIT_IN_TRANSIT' ? amt : -amt);
  }
  const outcome = reconcilePool({...input,bank:{...bank,amount:dollars(adjusted)}});
  return {...outcome,unadjustedBankCents:cents(bank.amount),adjustedBankCents:adjusted,adjustmentCount:bank.adjustments.length};
}
