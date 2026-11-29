/**
 * IRIS ↔ Books trust reconciliation, pure read-only business logic.
 * No APIs, filesystem writes, authentication or financial posting.
 * All money amounts must be decimal strings converted to integer cents.
 * Internal data and exported reports must not contain bank account numbers.
 */
export const POOLS = Object.freeze(['BC_RENT_TRUST', 'BC_SECURITY_TRUST', 'AB_RENT_TRUST', 'AB_SECURITY_TRUST']);
const moneyPattern = /^-?(?:0|[1-9]\d*)(?:\.\d{1,2})?$/;
export function cents(value) {
  if (typeof value !== 'string' || !moneyPattern.test(value.trim())) throw new Error('INVALID_MONEY: expected decimal string without currency symbol');
  const sign = value.startsWith('-') ? -1n : 1n;
  const [whole, decimal = ''] = (sign < 0n ? value.slice(1) : value).split('.');
  const result = sign * (BigInt(whole) * 100n + BigInt((decimal + '00').slice(0, 2)));
  if (result > BigInt(Number.MAX_SAFE_INTEGER) || result < -BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('AMOUNT_TOO_LARGE');
  return Number(result);
}
export function dollars(valueCents) { return `${valueCents < 0 ? '-' : ''}${Math.floor(Math.abs(valueCents) / 100)}.${String(Math.abs(valueCents) % 100).padStart(2,'0')}`; }
const datePattern = /^\d{4}-\d{2}-\d{2}$/;
function dateField(value) { if (typeof value !== 'string' || !datePattern.test(value) || Number.isNaN(Date.parse(value + 'T00:00:00Z')) || new Date(value+'T00:00:00Z').toISOString().slice(0, 10) !== value) throw new Error('INVALID_CUTOFF_DATE'); }
function assertPool(value) { if (!POOLS.includes(value)) throw new Error('UNSUPPORTED_POOL'); }
function status(code, explanation, details = {}) { return { code, explanation, ...details }; }

/**
 * Reconcile exactly one legally segregated trust pool at one cutoff.
 * Bank, Books GL and independently produced principal subledger are distinct sources.
 * Raw evidence is required; an aggregate report cannot masquerade as a bank statement.
 * Missing anything => INCOMPLETE; mismatched dates => DATE_MISMATCH, never a variance.
 */
export function reconcilePool(input) {
  if (!input || typeof input !== 'object') throw new Error('INVALID_INPUT');
  assertPool(input.pool);
  dateField(input.cutoff);
  for (const kind of ['bank', 'booksGl', 'subledger']) {
    const src = input[kind];
    if (!src) return status('INCOMPLETE', `Missing ${kind} evidence`, { pool:input.pool, cutoff:input.cutoff });
    dateField(src.asOf);
    if (src.asOf !== input.cutoff) return status('DATE_MISMATCH', `${kind} as-of date does not match cutoff`, { pool:input.pool, cutoff:input.cutoff, source:kind, asOf:src.asOf });
    if (!src.evidenceId || !src.evidenceType || src.amount == null) return status('INCOMPLETE', `Missing ${kind} amount, evidence ID or evidence type`, { pool:input.pool, cutoff:input.cutoff });
  }
  if (input.bank.evidenceType !== 'BANK_STATEMENT' || input.booksGl.evidenceType !== 'BOOKS_GL' || input.subledger.evidenceType !== 'PRINCIPAL_SUBLEDGER') return status('INVALID_EVIDENCE', 'Bank statement, Books GL and independent owner/tenant subledger evidence are required', { pool:input.pool, cutoff:input.cutoff });
  const values = Object.fromEntries(['bank','booksGl','subledger'].map(k=>[k,cents(input[k].amount)]));
  const varianceBankBooks = values.bank - values.booksGl;
  const varianceBooksSubledger = values.booksGl - values.subledger;
  const balanced = varianceBankBooks === 0 && varianceBooksSubledger === 0;
  const approval = input.approval ?? null;
  const approved = Boolean(approval?.preparedBy && approval?.reviewedBy && approval?.approvedBy && approval?.approvedAt && approval.preparedBy !== approval.approvedBy);
  return status(!balanced ? 'OUT_OF_BALANCE' : approved ? 'APPROVED_RECONCILED' : 'BALANCED_UNAPPROVED',
    !balanced ? 'A variance requires investigation' : approved ? 'All three balances match and approval evidence exists' : 'Balances match, but sign-off is absent',
    { pool:input.pool, cutoff:input.cutoff, amountCents:values, varianceCents:{bankVsBooks:varianceBankBooks,booksVsSubledger:varianceBooksSubledger}, evidenceIds:{bank:input.bank.evidenceId,booksGl:input.booksGl.evidenceId,subledger:input.subledger.evidenceId}, approvalStatus:approved?'APPROVED':'PENDING' });
}

/** Compare equal concepts from two reports; this is NOT three-way bank reconciliation. */
export function compareReports(left, right) {
  for(const x of [left,right]) { if (!x) throw new Error('INVALID_REPORT'); dateField(x.asOf); if (!x.reportId || !x.metric || x.amount == null) throw new Error('INCOMPLETE_REPORT'); }
  if (left.asOf !== right.asOf) return status('DATE_MISMATCH', 'Report dates differ');
  if (left.metric !== right.metric) return status('INCOMPARABLE_METRICS', 'Report columns refer to different accounting concepts');
  const differenceCents = cents(left.amount) - cents(right.amount);
  return status(differenceCents === 0 ? 'REPORTS_MATCH' : 'REPORTS_DIFFER',
    differenceCents === 0 ? 'Same-dated report metrics agree; no cash or GL reconciliation proven' : 'Same-dated equivalent report metrics differ',
    { metric:left.metric, asOf:left.asOf, differenceCents, sourceReports:[left.reportId,right.reportId] });
}
