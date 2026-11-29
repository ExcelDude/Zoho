# Iris Internal Platform ↔ Zoho Books: native function contracts (v1)

**Design authority:** Iris finance implementation tracker INT-001–005, SYNC-001–005, RENT-001–005, AP-001–008, FEE-001–005, DEP-001–006, PAY-001–005, REP-001–009.

**Deployment architecture — only two execution systems**:
1. **Iris Internal Platform backend** owns all source-data changes, approval gates, outbox/inbox, finance event IDs, durable idempotency reservation, retries, exception cases, and status shown in owner/admin portal.
2. **Zoho Books** owns all Books API calls and ledger transactions; Deluge scheduled functions poll Iris-approved events over authenticated HTTPS, write to Books only when explicitly enabled, verify by GET, and POST an acknowledgment to Iris. Native Books workflows can notify Iris of subsequent Books changes through authenticated HTTPS webhooks. An independent server/bridge is **not** needed.

The GitHub staging code in PR #15 is a **design/test reference only**, not a deployment destination. Do **not** deploy its external bridge as another service. User's preference is Books + Iris only.

## Existing read-only Iris fields (verified)
- `leases`: id, property_id, tenant_id, start_date, end_date, rent_amount, security_deposit_amount, pet_deposit_amount, status.
- `properties`: id, management_status, unit_number, etc.; use `management_status='active'`, not `is_active` (website display).
- `property_ownership`: id, property_id, owner_id, ownership_percentage. **No effective dates yet**.
- `owner_contacts`: id, name, email, mailing_address.
- `tenants` resource currently gives id, current_status **only**. A safe server-only tenant contact view is needed for Books customer sync.
- `management_agreements` and `workdrive_agreements` are metadata references **not authoritative structured signed fee terms**.
- `maintenance_requests`: id, property_id, vendor_id, estimated_cost, actual_cost, status; most actual costs absent.

## Common API conventions (new endpoints — NOT EXISTING)
Proposed base URL: `/api/finance/v1` on Iris's existing HTTPS backend, **not publicly exposed**. Service-to-service secret managed in Iris server and Zoho Books OAuth/connection vault; no browser token. Required `Authorization: Bearer <server-credential>`; require access logs, rate limiting, and a Books-only scope. Never include secrets in JSON, emails, or Google Sheets.

- All source IDs are canonical Iris UUIDs, money uses **integer CAD cents**, percentages use **integer basis points**. All timestamps UTC ISO 8601. No floats for money.
- Every request includes `schema_version:1` and `organization_id:"110003520057"`. Any wrong org/version, unexpected events, inactive management, missing owner/crosswalk, unapproved agreement, duplicate financial source, or unapproved posting status must fail closed.
- A source event is immutable. `event_id` uniquely identifies a single action; `idempotency_key` unique for business operation, e.g. `rent:<lease_uuid>:2027-01:v1`. DB must enforce uniqueness transactionally.
- Response codes: 200 success/replay; 201 created; 202 pending; 400 invalid schema; 401/403 unauthorized; 404 missing; 409 conflict/claimed; 422 business hold; 500 transient. For callback timeouts or ambiguous Books writes, set UNCERTAIN and require read-back before any retry.

## Functions to implement **inside Iris backend** (exact inputs / outputs)

### IRIS-FN-01: `queueFinanceEvent` — internal portal-triggered function
**Trigger:** Only staff explicitly approving a finance action or an approved scheduled rent run. No automatic transaction creation on arbitrary draft edits.

**Input** (internal function call):
```json
{"schema_version":1,"organization_id":"110003520057","actor_user_id":"<staff_uuid>","actor_role":"finance_admin","action":"TEST_INVOICE_REQUEST","source_entity_type":"lease","source_entity_id":"<lease_uuid>","accounting_period":"2027-01","source_version":1,"approval_id":"<approval_uuid>","source_payload_hash":"<64 lowercase hex>","requested_at":"2026-11-28T18:00:00Z"}
```
**Output** (transactionally persisted):
```json
{"event_id":"<new_event_uuid>","idempotency_key":"test_invoice:<lease_uuid>:2027-01:v1","status":"PENDING","queued_at":"2026-11-28T18:00:00Z","duplicate":false}
```
**Rules:** Enforce role, approval identity, immutable source snapshot and unique key; replay returns original event with `duplicate:true`; conflicting payload under same key → 409 and exception. In the first pilot, `TEST_INVOICE_REQUEST` is the **only** enabled type. All real RENT_CHARGE, RENT_RECEIPT, MGMT_FEE, BILL, TRUST_TRANSFER, DEPOSIT_REFUND, OWNER_PAYOUT must remain disabled until specifically approved.

### IRIS-FN-02: `claimFinanceEvents` — Books scheduled worker requests a small batch
**Endpoint:** `POST /api/finance/v1/events/claim`

**Request:**
```json
{"schema_version":1,"organization_id":"110003520057","worker_id":"zoho_books_primary","event_types":["TEST_INVOICE_REQUEST"],"limit":5}
```
**Response:** `200`
```json
{"schema_version":1,"claim_id":"<claim_uuid>","lease_seconds":120,"events":[{"event_id":"<event_uuid>","event_type":"TEST_INVOICE_REQUEST","idempotency_key":"test_invoice:<lease_uuid>:2027-01:v1","source_version":1,"source_entity_id":"<lease_uuid>","property_id":"<property_uuid>","tenant_id":"<tenant_uuid>","accounting_period":"2027-01","source_payload_hash":"<64 lowercase hex>","books_customer_id":"<approved_TEST_contact_id>","books_item_id":"<approved_TEST_item_id>","currency":"CAD","amount_cents":100,"post_allowed":false,"mode":"PREVIEW","approval_id":"<approval_uuid>","reference_number":"IRIS-TEST-<lease_uuid>-2027-01"}],"has_more":false}
```
**Rules:** Atomically claim with DB row lock; only return events with valid staff approval and allowed test contact/item; no PII in this envelope. `post_allowed:false` **until separately approved** to perform exactly one controlled CAD $1 draft invoice; Books must independently validate against its own allowlist/feature flag. If empty, `events:[]`. Claim expires into UNCERTAIN (not PENDING) if downstream Books POST may have started.

### IRIS-FN-03: `recordBooksResult` — Books → Iris result acknowledgment
**Endpoint:** `POST /api/finance/v1/events/{event_id}/result`

**Request:**
```json
{"schema_version":1,"organization_id":"110003520057","claim_id":"<claim_uuid>","idempotency_key":"test_invoice:<lease_uuid>:2027-01:v1","outcome":"PREVIEW_READY","books_entity":"invoice","books_id":null,"books_reference":"IRIS-TEST-<lease_uuid>-2027-01","books_status":null,"payload_hash":"<64 lowercase hex>","observed_at":"2026-11-28T18:02:00Z","error_code":null}
```
**Output:** `200`
```json
{"event_id":"<event_uuid>","status":"PREVIEW_READY","books_id":null,"accepted":true,"audit_record_id":"<audit_uuid>"}
```
**When approved pilot invoice is actually created:** `outcome:"BOOKS_VERIFIED"`, `books_id:"<numeric_invoice_id>"`, `books_status:"draft"`. Require independent Books read-back by the Books function first. **Never trust an unverified ID.** Reject mismatched claim, org, event, or reference (409/422); retain immutable prior records. Failure statuses: HOLD, UNCERTAIN, FAILED_VALIDATION. No automatic re-create on timeout.

### IRIS-FN-04: `getFinanceEventStatus` — Iris admin UI
**Endpoint:** `GET /api/finance/v1/events/{event_id}`

**Input:** path `event_id=<uuid>`, authenticated finance admin.
**Output:**
```json
{"event_id":"<uuid>","status":"PREVIEW_READY","event_type":"TEST_INVOICE_REQUEST","source_entity_id":"<lease_uuid>","books_entity":"invoice","books_id":null,"books_reference":"IRIS-TEST-<lease_uuid>-2027-01","last_error_code":null,"updated_at":"2026-11-28T18:02:00Z","approval_id":"<uuid>"}
```
**Rules:** Authorize finance role; redact secrets; no unverified success claim; per-event audit history retained. This data powers the Iris admin status panel.

### IRIS-FN-05: `receiveBooksChange` — inbound native Zoho Books workflow webhook
**Endpoint:** `POST /api/finance/v1/books/events`

**Input:**
```json
{"schema_version":1,"organization_id":"110003520057","callback_event_id":"<Books_event_reference_or_generated_uuid>","event_type":"INVOICE_UPDATED","books_entity":"invoice","books_id":"<numeric_invoice_id>","books_reference":"IRIS-TEST-<lease_uuid>-2027-01","books_status":"draft","observed_at":"2026-11-28T18:10:00Z"}
```
**Output:**
```json
{"accepted":true,"status":"RECEIVED_UNVERIFIED","callback_event_id":"<same_id>","requires_readback":true}
```
**Rules:** Authenticate **native Books webhook** using a dedicated shared secret or authenticated connection; do not assume a standard Zoho signature without checking its configured webhook type. Store event uniquely; mark RECEIVED_UNVERIFIED, not a successful payment; trigger Books-side read-back through scheduled function or cross-check via a trusted Books API. Valid events include INVOICE_CREATED, INVOICE_UPDATED, INVOICE_VOIDED, PAYMENT_APPLIED, PAYMENT_REVERSED, BILL_UPDATED (phase-specific allowlist). If webhook delivery unsupported, Books scheduled function polls for changes and calls this endpoint. No bank or trust movement.

### IRIS-FN-06: `listContactChanges` — Iris identity source → Books sync
**Endpoint:** `GET /api/finance/v1/contacts/changes?entity_type=tenant&cursor=<opaque>&limit=100` (also owner or vendor).

**Output:**
```json
{"schema_version":1,"next_cursor":"<opaque_or_null>","has_more":false,"changes":[{"entity_type":"tenant","source_id":"<tenant_uuid>","source_version":4,"operation":"UPSERT","display_name":"Synthetic Tenant","email":"synthetic@example.invalid","status":"active","source_hash":"<64 lowercase hex>"}]}
```
**Rules:** Staff-approved minimal contact data only; never bank info, personal documents, SIN, tenant codes, or portal credentials. Owner source must be `owner_contacts.id`; tenant `tenants.id` currently omits contact names/emails so Iris must expose a private authenticated projection after permissions approval. Cursor must avoid losing changes. No name/email-only linking: existing source ID crosswalk takes precedence.

### IRIS-FN-07: `ackContactSync` — Books → Iris permanent source ID crosswalk
**Endpoint:** `POST /api/finance/v1/contacts/sync-result`

**Input:**
```json
{"schema_version":1,"organization_id":"110003520057","entity_type":"tenant","source_id":"<tenant_uuid>","source_version":4,"source_hash":"<64 lowercase hex>","books_contact_id":"<numeric_contact_id>","result":"VERIFIED","checked_at":"2026-11-28T18:15:00Z"}
```
**Output:**
```json
{"accepted":true,"sync_status":"LINKED","source_id":"<tenant_uuid>","books_contact_id":"<same_id>","created_new_link":true}
```
**Rules:** Enforce UNIQUE(org, entity_type, source_id); prevent same Books contact linked to conflicting source identities unless explicitly reviewed. Repeated identical request must be safe. Books function must read back its own contact before submitting VERIFIED. Never create owners as payout vendors without approved accounting semantics.

### IRIS-FN-08: `getApprovedFinanceRules` — signed fee/ownership/rent rules
**Endpoint:** `GET /api/finance/v1/approved-rules?lease_id=<uuid>&period=2027-01`

**Output (not active until accountant and managing broker approve):**
```json
{"schema_version":1,"lease_id":"<lease_uuid>","property_id":"<property_uuid>","effective_from":"2027-01-01","effective_to":null,"management_status":"active","billing_policy_id":"<uuid>","fee_agreement_id":"<uuid>","agreement_version":"furnished-v4.0","signed_agreement_verified":false,"ownership":[{"owner_id":"<uuid>","basis_points":10000,"owner_books_contact_id":"<numeric_id>"}],"approval_status":"HOLD","approved_by":null,"source_snapshot_hash":"<64 lowercase hex>"}
```
**Rules:** Existing agreement API provides filenames, **not parsed signed terms**; the Iris team must build an audited structured rule store, supporting legacy/special rates and effective dates. Ownership shares sum to 10000 and must be backed by approved legal evidence. If missing, return HOLD; no defaults or guessed fee percent.

### IRIS-FN-09: `createFinanceException` — automated hold / manual review
**Endpoint:** `POST /api/finance/v1/exceptions`

**Input:**
```json
{"schema_version":1,"organization_id":"110003520057","event_id":"<event_uuid>","reason_code":"MISSING_OWNER_CROSSWALK","source_entity_id":"<source_uuid>","fingerprint":"<64 lowercase hex>","severity":"BLOCKING","observed_at":"2026-11-28T18:20:00Z"}
```
**Output:**
```json
{"exception_id":"<uuid>","status":"OPEN","duplicate":false,"blocks_posting":true}
```
**Rules:** Unique fingerprint prevents duplicate alerts; preserve evidence/reviewer/reason; independent user approval required to resolve BLOCKING. No auto-clear when a source row changes unless revalidated.

### IRIS-FN-10: `approveFinanceAction` — segregated approval (for later phases)
**Endpoint:** internal portal action, no publicly writable finance endpoint.

**Input:**
```json
{"schema_version":1,"event_id":"<event_uuid>","action":"AUTHORIZE_TEST_DRAFT","reviewer_user_id":"<finance_reviewer_uuid>","approved_source_hash":"<64 lowercase hex>","decision":"APPROVE","reason":"Controlled connectivity test"}
```
**Output:**
```json
{"approval_id":"<uuid>","decision":"APPROVED","approved_at":"2026-11-28T18:30:00Z","event_status":"APPROVED_FOR_STAGING"}
```
**Rules:** Reviewer cannot approve own restricted posting; verify immutable digest, actor role and source provenance. Later, separate approval chains for management fees, trust transfers, owner payouts, deposit refunds, negative-balance overrides and statement release; no generic finance-admin blanket permission.

## Functions and workflows to own in **Zoho Books**
- **BOOKS-FN-01** `iris_books_contact_audit` — existing active daily scheduler; read-only Books contact crosswalk audit.
- **BOOKS-FN-02** `iris_owner_sync` — existing active daily scheduler, source owner_contacts read and controlled Books contact sync (currently `writeEnabled=false` in script inspected).
- **BOOKS-FN-03** `iris_lease_billing_readiness` — existing active daily scheduler, read-only preflight.
- **BOOKS-FN-04** `iris_january_billing_preview` — existing active daily scheduler, fixed Jan 2027 read-only preview.
- **BOOKS-FN-05** `iris_invoice_duplicate_audit` — saved in Zoho Books 2026-11-28, custom function ID `242438000000101002`; **not attached to scheduler or workflow, not executed**. Scans IRIS-TEST and IRIS-RENT references, reports potential duplicates; no writes.
- **BOOKS-FN-06** `iris_finance_event_dispatch_v1` — saved disabled stub, ID `242438000000102001`; **not attached to scheduler or workflow, not executed**, no Books posting logic. After Iris-FN-02/03 exist, complete the Books Deluge pull/validate/dispatch/result function (start in preview mode), then create controlled scheduler.
- **BOOKS-WF-01** invoice created/updated/voided → authenticated webhook to Iris-FN-05. **Not configured**: need actual destination deployed first.
- **BOOKS-WF-02** payment applied/reversed → Iris-FN-05; **future**.
- **BOOKS-WF-03** bill/expense changed → Iris-FN-05; **future**.
- Management fee, deposit liability, trust transfers, payouts, reconciliation and statement workflows remain **NOT AUTHORIZED** for posting. Build native functions only after approved ledger mapping, sign-offs, bank identities, effective agreements and UAT.

## Phase-1 contract acceptance tests
1. Iris-FN-01 same event sent twice → **one** durable event; change payload under same unique key → CONFLICT/HOLD.
2. Books calls Iris-FN-02 with `event_types:["TEST_INVOICE_REQUEST"]` and gets precisely one claimed synthetic event with CAD 100 cents, post_allowed=false.
3. Books-FN-06 validates response but does not create a Books record; Iris-FN-03 records PREVIEW_READY.
4. Iris-FN-04 returns event status and audit ID, visible to staff.
5. Simulate Books webhook to Iris-FN-05 with invalid credential → 401; with valid credential → RECEIVED_UNVERIFIED, then Books readback reconciles.
6. Approved ONE-TIME synthetic test (separate explicit approval, flag + allowlist) may create **one non-sent draft CAD $1 invoice** to dedicated test customer/item; repeat call returns same Books invoice ID without create.
7. Verify accountant-approved cleanup/void workflow, no actual bank/trust movement and exact final status in Iris.
8. Real rent/fee/deposit/vendor/owner flows remain blocked independently even if connectivity pilot succeeds.

## Critical deployment caveats
- Read-only Iris /api/ash/v1 **does not implement the above write endpoints**.
- No Iris backend write connector is currently available to us. Iris engineering must implement the SQL/permissions/server functions, webhook handler and admin status UI using this contract.
- Zoho Books custom fields are not unique and must **not** be the sole duplicate check.
- Zoho Books native webhook/workflow lists were empty when checked; any webhook creation must follow deployment of a real authenticated Iris URL.
- Original separate-bridge PR #15 stays unmerged as legacy reference. There must be **no standalone production bridge server** under this plan.
