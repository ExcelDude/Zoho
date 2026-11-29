# Zoho Books independent implementation work — 2026-11-28
No separate integration service. Production execution: Iris backend (event/OAuth/worker) ↔ Zoho Books (native REST API + workflows). Financial writes remain disabled until accountant/Managing Broker approval.

## Verified LIVE Books organization: 110003520057 (CA, CAD)
Read-only connector checks on 2026-11-28:
- 70 chart-of-account records returned. Mandatory drafted account codes identified: 2110 Rent Trust Liability — Owners, 2115 Unidentified Rent Trust Receipts, 2120 Security Deposit Trust Liability — Tenants, 2125 Pet Deposit Trust Liability — Tenants, 2130 Deposit Interest Payable, 2135 Unidentified Deposit Trust Receipts, 2160 Management Fees Due to Iris — Trust, 2170 Nonresident Rent Withholding Payable, 4100 Property Management Fee Revenue.
- Four bank ledger accounts named only **Current Account**; cannot determine which is Operating, Rent Trust, Deposit Trust or remaining account from available names. Do not infer from order/IDs. Bank feed, deposits, disbursements and automated posting **BLOCKED** pending Nico/MJ's reviewed masked-account mapping, bank balance reconciliation and trust segregation evidence.
- Items: only two active: management fee item ID `242438000000032035` and placement/onboarding fee item ID `242438000000031090`. No dedicated **synthetic $1 TEST invoice item** is present. Do not use a live service fee item for initial test unless approved accounting controls and test treatment.
- Books custom fields verified via `list_custom_fields` (simple variant incorrectly returned empty and was not relied upon):
  - Invoice: `cf_iris_property_id` ID `242438000000031046`, `cf_iris_lease_id` ID `242438000000032024`, `cf_iris_tenant_id` ID `242438000000031048`, `cf_iris_finance_event_id` ID `242438000000032026`
  - Bill: `cf_iris_property_id` ID `242438000000032028`, `cf_iris_maintenance_id` ID `242438000000031050`, `cf_iris_finance_event_id` ID `242438000000032030`
  - Expense: `cf_iris_property_id` ID `242438000000031052`, `cf_iris_maintenance_id` ID `242438000000032032`, `cf_iris_finance_event_id` ID `242438000000031054`
  - Contact: `cf_iris_source_entity_id` ID `242438000000032020`, `cf_iris_source_entity_type` ID `242438000000031042`.
- **Important:** Books custom fields currently do not enforce uniqueness. Only Iris outbox/DB source keys and readback provide transaction duplicate protection.

## Existing active Books daily schedules (live)
- Test Schedule (dry-run only) `242438000000071036`
- IRIS Books Contact Audit `242438000000071039`
- IRIS Owner Sync `242438000000071042` (source script `writeEnabled = false`)
- IRIS - Lease Billing Readiness `242438000000071139` (read-only)
- IRIS - January Billing Preview `242438000000071142` (read-only fixed 2027-01)

History: execution-history API returned successful runs for the daily audit/preview functions over Nov 23–27. A successful scheduler run is **not** proof of finance completeness or correct accounting.

## Newly saved Books-native custom functions
- `iris_invoice_duplicate_audit`, ID `242438000000101002`: scans invoice references for `IRIS-RENT-` / `IRIS-TEST-` potential duplicates; read-only. **Saved, not executed/scheduled**.
- `iris_finance_event_dispatch_v1`, ID `242438000000102001`: **disabled** V1 stub, never use to dispatch invoices. Books-side polling architecture superseded by **immediate Iris REST outbound V2**. **Saved, not executed/scheduled**.
- `iris_books_config_preflight_v1`, ID `242438000000101005`: read-only chart-of-accounts and item presence check (does NOT verify trust bank identities). **Saved, not executed/scheduled**, so no real execution result can yet be claimed.

## Work that can proceed in Books immediately
1. Prepare native **webhook** mappings for invoice/credit/payment/bill events, but DO NOT activate workflow until Facu provides authenticated, reachable Iris endpoint; Books native webhooks list currently empty.
2. Review accounting policy, approve GL codes, trust-bank roles, GST setup, period locking and separate responsibility/approval matrix with MJ/Nico. No direct Books ledger or bank changes until signed.
3. Finance test customer and synthetic test item selection/creation require explicit test treatment approval. Then one authorized CAD $1 draft, no sending/collecting, verified readback, with cleanup.
4. Maintain read-only existing scheduler scripts and remove obsolete V1 dispatcher only after change-control review; no blind deletes.

## Blockers for future work
- Iris staging OAuth redirect URL not yet supplied; no OAuth backend client or refresh token configured by Tesiphon; must not claim live connectivity.
- Iris cannot yet execute immediate BOOKS POST with persistent idempotency. Iris team owns this implementation under [Direct API V2](./IRIS_DIRECT_BOOKS_REALTIME_V2.md).
- Trust bank account identities and opening/reconciled positions unapproved.
- Owner/legal agreement/proration tax model not signed off.
- Books webhook URL/secret not yet provided by Iris.

**No Books invoices, payments, bills, deposits, bank transfers, owner payouts or trust journals were created in this work round.**
