# IRIS ↔ ZOHO BOOKS DIRECT EVENT API HANDOFF — V2
**Date:** 2026-11-28
**Authoritative replacement for v1 polling/claim design.** Only two execution platforms: Iris Internal Platform (server/DB/worker) and Zoho Books (native API/workflow/Deluge). No separately hosted bridge service.

## Canonical processing flow
1. **Trigger:** Finance administrator approves TEST_INVOICE_REQUEST inside Iris (later: approved rent/month, fees, bill, deposit, owner payout). Iris app commits immutable snapshot + idempotency key + event into an outbox *in the same database transaction*. UI does not call Zoho directly and does not wait on Zoho network access.
2. **Immediate dispatch:** Iris server-side background worker claims the new outbox record and calls Zoho Books API right away (seconds under normal conditions). Server refreshes a confidential Zoho OAuth access token as required; no browser tokens or arbitrary third-party server.
3. **Books response:** Iris stores the Books invoice ID, HTTP outcome, status and transaction evidence after independent GET/readback. Record and expose result from Iris. On timeout / ambiguous POST, mark UNCERTAIN and independently search + GET before any retry.
4. **Reverse changes:** Zoho Books native workflow → authenticated HTTPS webhook POST to Iris `/api/finance/v2/books/events`. Iris persists idempotent receipt; queues Books GET/readback, only then updates local status. If no reliable Books event is available for a module, use a **Books-native reconciliation scheduler** as fallback (not primary dispatch).
5. **Reconciliation:** Daily audit/periodic limited reconciliation compares Iris event + Books ID/reference + GL/bank evidence; unresolved mismatch enters exception queue and cannot silently post.

**Bookkeeper approval and two-person release rules remain separate.** No actual trust, owner payout, maintenance payments, deposits, or other live accounting entries are authorized by this transport design.

## OAuth client: action for Ash + Facu
Register a **Server-based Application** in Zoho API Console with client name `Iris Internal Platform — Zoho Books Integration`, homepage Iris' approved URL, callback/redirect URI supplied by Facu (must match exactly). Use the Canadian Zoho data center/account: authorize at the **account-region endpoint returned by the Zoho login/authorization flow**, verify `accounts.zohocloud.ca` for Iris CA organization and API host `https://www.zohoapis.ca`. Do not guess an OAuth redirect URI. Have an Iris Books administrator grant consent.
Initially request least privilege `ZohoBooks.invoices.READ,ZohoBooks.invoices.CREATE,ZohoBooks.contacts.READ,ZohoBooks.settings.READ` (add other scopes **only** for approved features). Obtain access token and refresh token via server-side authorization-code grant with offline access, **store encrypted in Iris backend secrets**, refresh server side, never share refresh token/client secret via email, GitHub, Sheet or chat. Protect account scope and organization `110003520057`.
Endpoints:
- `GET {accounts_server}/oauth/v2/auth` (admin consent; browser redirect)
- `POST {accounts_server}/oauth/v2/token` (code exchange or refresh)
- `GET https://www.zohoapis.ca/books/v3/invoices?organization_id=110003520057&search_text=<reference>` (candidate search, not uniqueness proof)
- `GET https://www.zohoapis.ca/books/v3/invoices/{invoice_id}?organization_id=110003520057`
- `POST https://www.zohoapis.ca/books/v3/invoices?organization_id=110003520057` (only specifically approved dedicated test or later accepted production type)
- `GET/POST/PUT https://www.zohoapis.ca/books/v3/contacts[/{id}]?organization_id=110003520057` (phase 2)
Verify invoice field IDs before use: `cf_iris_property_id`, `cf_iris_lease_id`, `cf_iris_tenant_id`, `cf_iris_finance_event_id`; these are *not* unique constraints.

## Iris backend functions with **exact typed inputs/outputs** (all routes are proposed, NOT live)
All JSON APIs enforce service auth, per-organization whitelist, access control, strict validation and UTC timestamps. Never transmit bearer/refresh secrets in request body. Internal money is integer cents. In phase 1, only `TEST_INVOICE_REQUEST` events may be queued, and only preview may run until a **separate one-off operator approval** explicitly enables a synthetic CAD $1 draft. Do not email invoice or collect payment.

### FN-01 `enqueueApprovedFinanceEvent` (Iris internal app service)
**Trigger:** After finance_admin submits *approved* test action, not on a mere field change.
**Input**:
```json
{"schema_version":2,"organization_id":"110003520057","actor_user_id":"<iris_user_uuid>","actor_role":"finance_admin","approval_id":"<approval_uuid>","event_type":"TEST_INVOICE_REQUEST","source_entity_type":"lease","source_entity_id":"<lease_uuid>","property_id":"<property_uuid>","accounting_period":"2027-01","source_version":1,"source_hash":"<sha256_hex>","requested_at":"<ISO-8601-UTC>"}
```
**Output**:
```json
{"event_id":"<event_uuid>","idempotency_key":"test_invoice:<lease_uuid>:2027-01:v1","status":"QUEUED","duplicate":false,"queued_at":"<ISO-8601-UTC>"}
```
**DB:** UNIQUE(organization_id,idempotency_key), UNIQUE(event_id), checksum immutable, queue created atomically alongside approval. Identical replay returns same event `duplicate:true`; changed source hash same key -> 409 CONFLICT/HOLD. Authorize actor, approved source snapshot and test mode.

### FN-02 `dispatchApprovedEventToBooks` (Iris server-side worker, **runs immediately**)
**Trigger:** Committed outbox event. Worker receives only `{"event_id":"<uuid>"}`, then loads authoritative event/source/crosswalk/approval from Iris database.
**Input** (internal):
```json
{"event_id":"<event_uuid>"}
```
**Output** (internal result):
```json
{"event_id":"<event_uuid>","status":"PREVIEW_READY","books_entity":"invoice","books_id":null,"books_reference":"IRIS-TEST-<lease_uuid>-2027-01","attempt":1,"posted":false,"readback_verified":false,"error_code":null}
```
**When one-off $1 test permitted** (not default): call `GET /books/v3/invoices` search reference, then `GET /books/v3/invoices/{id}` to verify existing candidate, reserve durable dispatch state, `POST /books/v3/invoices` with designated synthetic Books customer, dedicated test item, quantity 1, rate 1.00 CAD, `send=false`, reference `IRIS-TEST-<lease_uuid>-2027-01`, no automatic customer email/payment. Then `GET` invoice and verify Books ID, exact reference, customer, item, draft status, synthetic amount, org and Iris finance event ID metadata. Return:
```json
{"event_id":"<event_uuid>","status":"BOOKS_VERIFIED","books_entity":"invoice","books_id":"<numeric_books_invoice_id>","books_reference":"IRIS-TEST-<lease_uuid>-2027-01","attempt":1,"posted":true,"readback_verified":true,"error_code":null}
```
**Hard stop:** if timeout after POST or uncertain result, `status:"UNCERTAIN"`, no blind second POST; operator review and Books GET. **Do not** send actual rent or financial payouts via test handler. Server must enforce unique transaction state and atomic reservation; Books reference search alone is not sufficient uniqueness protection.

### FN-03 `getFinanceEventStatus` (Iris admin UI)
**Route:** `GET /api/finance/v2/events/{event_id}`
**Input:** authenticated role + event UUID.
**Output**:
```json
{"event_id":"<uuid>","status":"QUEUED|PREVIEW_READY|BOOKS_VERIFIED|HOLD|UNCERTAIN","source_entity_id":"<lease_uuid>","books_entity":"invoice","books_id":null,"books_reference":"IRIS-TEST-<lease_uuid>-2027-01","last_error_code":null,"last_synced_at":"<UTC-or-null>","approval_id":"<uuid>","audit_id":"<uuid>"}
```
Only finance-admin/auditor can access; never show success until readback verified.

### FN-04 `receiveBooksWebhook` (Books native workflow → Iris)
**Route:** `POST /api/finance/v2/books/events`
**Input**:
```json
{"schema_version":2,"organization_id":"110003520057","callback_event_id":"<books_generated_id_or_event_uuid>","event_type":"INVOICE_UPDATED","books_entity":"invoice","books_id":"<numeric_books_id>","books_reference":"IRIS-TEST-<lease_uuid>-2027-01","occurred_at":"<ISO-8601-UTC>"}
```
**Output** (HTTP 202):
```json
{"accepted":true,"callback_event_id":"<same>","status":"RECEIVED_UNVERIFIED","requires_readback":true}
```
**Controls:** authenticate bearer or configured Zoho webhook shared secret, validate org/event allowlist, unique event key, stage callback but **never trust payload status alone**. Trigger FN-05 for independent readback. Do not expose shared secrets in client. Configure Books webhook only after this Iris HTTPS endpoint exists and credentials verified.

### FN-05 `reconcileBooksRecord` (Iris backend worker)
**Trigger:** webhook receipt, retry audit or response readback. **Input**:
```json
{"schema_version":2,"organization_id":"110003520057","books_entity":"invoice","books_id":"<numeric_id>","source":"WEBHOOK","callback_event_id":"<event_uuid>"}
```
**Output**:
```json
{"books_id":"<numeric_id>","verification_status":"VERIFIED","iris_event_id":"<event_uuid>","local_status":"BOOKS_VERIFIED","books_status":"draft","books_reference":"IRIS-TEST-<lease_uuid>-2027-01","checked_at":"<UTC>"}
```
Books `GET /books/v3/invoices/{id}`, compare Iris source reference, customer, finance event, total/status; reject mismatch into blocking exception. For paid/voided later events, source of truth is verified Books record; never infer from notification text.

### FN-06 `upsertFinanceException`
**Route:** internal Iris service or `POST /api/finance/v2/exceptions`.
**Input**:
```json
{"schema_version":2,"organization_id":"110003520057","event_id":"<uuid>","reason_code":"BOOKS_TIMEOUT_UNCERTAIN","fingerprint":"<sha256>","severity":"BLOCKING","details_redacted":"Books result unknown"}
```
**Output**:
```json
{"exception_id":"<uuid>","status":"OPEN","duplicate":false,"blocks_posting":true}
```
Deduplicate by fingerprint, immutable evidence and reviewer activity, stop dispatch until reconciled.

### FN-07 `getApprovedContactChanges` (phase 2)
**Route:** `GET /api/finance/v2/contacts/changes?type=owner|tenant|vendor&cursor=<opaque>&limit=100`
**Output**:
```json
{"schema_version":2,"next_cursor":null,"has_more":false,"changes":[{"entity_type":"tenant","source_id":"<uuid>","source_version":3,"operation":"UPSERT","display_name":"Approved Synthetic Tenant","email":"synthetic@example.invalid","status":"active","source_hash":"<sha256>"}]}
```
Server-only minimal authorized contact profile. Iris current read-only `tenants` projection lacks tenant name/email; Iris team must implement protected finance profile projection if needed.

### FN-08 `saveBooksContactLink` (phase 2)
**Route:** `POST /api/finance/v2/contacts/link`
**Input**:
```json
{"schema_version":2,"organization_id":"110003520057","entity_type":"tenant","source_id":"<uuid>","source_version":3,"books_contact_id":"<numeric_books_contact_id>","verified":true,"checked_at":"<UTC>"}
```
**Output**:
```json
{"linked":true,"source_id":"<uuid>","books_contact_id":"<same>","duplicate":false}
```
DB UNIQUE(org,type,source_id), reject mismatched Books identity; no name-only auto-matching.

### FN-09 `getApprovedFinanceRules` (later financial features)
**Route:** `GET /api/finance/v2/approved-rules?lease_id=<uuid>&period=YYYY-MM`
**Output**:
```json
{"schema_version":2,"lease_id":"<uuid>","property_id":"<uuid>","agreement_id":"<uuid>","signed_agreement_verified":false,"billing_policy_id":"<uuid>","management_status":"active","ownership":[{"owner_id":"<uuid>","basis_points":10000}],"approval_status":"HOLD","source_hash":"<sha256>"}
```
Need genuine effective-dated signed/legacy agreement terms and owner allocation; current Iris API agreement records only metadata. HOLD unless independently approved; never guess fees, tax or ownership.

### FN-10 `approveFinanceAction` (Iris internal, segregated approval)
**Input**:
```json
{"schema_version":2,"event_id":"<uuid>","reviewer_user_id":"<uuid>","decision":"APPROVE","action":"AUTHORIZE_SYNTHETIC_TEST_DRAFT","approved_source_hash":"<sha256>","reason":"One controlled draft test"}
```
**Output**:
```json
{"approval_id":"<uuid>","decision":"APPROVED","event_status":"APPROVED_FOR_TEST_DISPATCH","approved_at":"<UTC>"}
```
Reject self-approval for restricted events, enforce immutable source hash and least privilege. Authorizes only nominated synthetic customer/item. Real fee/payout/deposit operations require separate validated controls.

## Production responsibility / scope boundaries
- **Immediate Iris → Books:** contacts, approved rent charge (accounting model pending), expenses/bills, management fees, deposits, statements-related evidence, owner settlements; each has its own approval and tax/trust controls in master tracker. No generic unrestricted POST.
- **Books → Iris:** invoice, payment, bill, credit and refund updates via Books-native workflows/webhooks, with **Iris GET verification**. Exact event types to be validated against Books workflow capabilities.
- **Books-native scheduled jobs:** owner audit, lease readiness, invoice reference duplicate audit, periodic reconciliation only. `iris_finance_event_dispatch_v1` (Books function ID `242438000000102001`) **must remain disabled**; no scheduled polling as the main dispatcher.
- **Prior v1 proposal (PR #16):** Iris claim API / Books daily pull **SUPERSEDED**. Prior external bridge PR #15 is code-only reference, not deployment.
- **No separate container, Render service, Supabase Edge Function or other third location.** Worker lives in Iris application backend; Books workflows live in Books.

## Immediate Iris team delivery checklist
1. Confirm Iris backend OAuth redirect URI and HTTPS hostname; build server token exchange/refresh, encrypt token store, enforce Books org `110003520057`.
2. Implement FN-01, FN-02, FN-03, FN-04, FN-05, FN-06 on **Iris staging only**; add DB constraints, outbox worker and audit. FN-10 required before turning on even one draft POST.
3. Run harmless GET invoice health check with least-privilege token, confirm Canadian Books organization; no posting in smoke test.
4. Books admin configures native event webhook once Iris HTTPS receiver exists. For first round trip, Iris event → preview, then designated $1 test draft only after approval; Books event → Iris callback → independent GET verification. Test duplicate and timeout recovery.
5. Only thereafter add other source functions FN-07–09 and transaction-specific ledger workflows, accountant/Managing Broker-approved.

## Useful official documentation
- OAuth: https://www.zoho.com/books/api/v3/oauth/
- Server-based app: https://www.zoho.com/developer/oauth/web-server-apps/overview.html
- Books invoices: https://www.zoho.com/books/api/v3/invoices/
- Books outgoing webhooks: https://www.zoho.com/ca/books/kb/automation/create-webhook.html

**All payloads above are proposed Iris-owned contracts. None of the /api/finance/v2 paths exist yet in Iris.**
