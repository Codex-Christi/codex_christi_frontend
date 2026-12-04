# Shop Alpha Order Flow Release Guide

Last updated: 2026-11-25

Status: **CANONICAL RELEASE PLAN**

This guide is the release-level source of truth for getting the Codex Christi shop from the current
implementation checkpoint to a public alpha in which a real customer can sign up, pay, receive clear
order confirmation, enter fulfillment safely, receive lifecycle updates, and be supported without
payment or provider side effects being replayed.

Every completed Codex Christi account signup is treated as joining the alpha waitlist. "Waitlist" is
a rollout label, not a separate persisted participation state: there is no additional enrollment
record, acknowledgement checkbox, approval step, or user-linking workflow.

The domain guides remain authoritative for their detailed contracts:

- [PayPal transaction ledger](PAYPAL_TX_LEDGER_GUIDE.md)
- [PayPal webhook registration and recovery](PAYPAL_WEBHOOK_REGISTRATION_AND_RECOVERY_GUIDE.md)
- [Merchize fulfillment operations](MERCHIZE_FULFILLMENT_OPS_GUIDE.md)
- [Admin recovery](ADMIN_RECOVERY_TOOLING_GUIDE.md)
- [Customer checkout recovery](SHOP_CHECKOUT_RECOVERY_IMPLEMENTATION_GUIDE.md)

When a domain guide contains an older "next", "imminent", or open-decision section, the priority and
resolved product decisions in this guide take precedence.

## Continuing the shop alpha work

Start with the [current checkpoints](#current-implementation-and-acceptance-status), the
[remaining work](#remaining-alpha-work) and the [release gates](#14-release-gates).
Each checkpoint names its source and outstanding acceptance checks. For Order desk
(`/shop/track-order`) and Parcel Studio (`/shop/bulk-order`), use the
[tracking and bulk-order verification record](SHOP_TRACKING_AND_BULK_UX_PLAN.md#2-source-evidence-and-implementation-checkpoint).

- **Current assignment.** The release chat reviews the work and maintains this guide.
  **Merchize fulfillment Ops -Core** owns the adapters, artwork mapping, readiness checks, push
  and address recovery. The [P0.6 handoff](#read-only-p06-gap-check--2026-11-25) records the
  separate admin-feedback change, the eight open findings and the files each chat may edit.
  The [P0.8 review](#offline-message-and-link-review--2026-11-25) names the email, tracking
  and payment owners for its follow-ups. Run `git status --short` from the repository root to
  see pending work. Check with the owner before editing shared files. Commit only the requested
  work when the user asks.
- **Current test scope.** Use offline checks. Emails, new orders, payment authorization or capture,
  provider or recovery operations, database or schema commands, migrations and deployment require
  renewed user direction. Sandbox payments can create real downstream orders even with push
  disabled. Follow the [live-test boundary](#migration-and-live-test-boundary) before any change
  to this scope. For a later approved read-only check, use an existing authorized test purchase.
  Full browser receipt download, live guest email, native zoom and physical-device checks remain
  open. The user deferred native screen-reader checks. Leave demo rows in place during source cleanup.
  Run `yarn test:ui` from the repository root for shared component behavior. Keep tests that
  provision a database (`*.integration.test.ts`) outside the ordinary storefront run.
- **Shared UI.** Keep the shop logo, Inter/OCR/Nico fonts, black comets, blue accents, header,
  subnavigation and charcoal glass with solid fallbacks. Reuse the shared components and keep
  focused offline checks for them. The [checkpoint](#3-current-codebase-checkpoint) records the
  Next.js, Tailwind and React conventions. Review copy and layouts under [the project
  instructions](../AGENTS.md).
- **Decision boundaries.** Follow the [product decisions](#2-resolved-product-and-architecture-decisions),
  [payment and fulfillment contracts](#4-non-negotiable-safety-invariants) and
  [deferred work](#15-explicitly-deferred). Changes to auth, destination coverage, tax or storage
  require separate product direction. Source cleanup does not authorize schema changes.

---

## 1. Alpha Outcome

The first alpha is public to anyone who completes the ordinary account signup. It is not an
invitation-only buyer program. Preserve the core registration → OTP → login structure. Incremental
auth improvements may be scoped independently, including their own migrations when justified, but
must not be introduced as a waitlist/participation subsystem or divert the release from the
customer-order path. The experience must make alpha status visible without turning signup or
checkout into a test harness:

- a concise, non-blocking alpha notice on the shop homepage;
- a concise, non-blocking alpha notice on the ordinary signup page;
- no admin approval requirement merely to shop;
- no separate alpha checkbox, versioned acknowledgement, participation store, or waitlist
  persistence;
- no test language inside normal payment, fulfillment, or order-status copy;
- no provider jargon exposed to customers.

Alpha is release-ready only when all of the following are true:

1. The server, not the browser cart, owns the amount and line items sent to PayPal.
2. A successful PayPal capture can never be replayed by recovery.
3. An accepted Django fulfillment handoff can never trigger payment-side replay.
4. Every provider push is gated, idempotent, auditable, and verified.
5. Invalid or mismatched addresses stop before push and notify the correct people.
6. Non-US addresses continue without bulk admin intervention when exact provider read-back matches.
7. Customers can securely reopen confirmation across devices.
8. Customers receive the six owned lifecycle messages defined in this guide.
9. Admin can identify the failed stage, data target, customer communication state, and safe next
   action.
10. A scheduled worker can recover transient work and proves that it is healthy.
11. One controlled live order completes from checkout through verified fulfillment and lifecycle
    reconciliation without duplicate payment, duplicate import, or duplicate customer email.

---

## 2. Resolved Product And Architecture Decisions

| Area                    | Alpha decision                                                                                                                                                                                                                                                                                                                                                                                                                             |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Participation           | Every completed ordinary account signup is implicitly part of the alpha waitlist. Do not add a separate enrollment record, acknowledgement, user-linking flow, or invite approval gate.                                                                                                                                                                                                                                                    |
| Alpha disclosure        | Use small informational notices on the signup page and shop homepage. They do not block signup, require dismissal, or create persisted state.                                                                                                                                                                                                                                                                                              |
| Auth evolution          | Preserve the core signup → OTP → login contract. Independently justified auth enhancements are allowed, but they must not be coupled to alpha participation or replace the order-flow priority.                                                                                                                                                                                                                                            |
| Catalog eligibility     | Do not create an arbitrary small hardcoded allowlist. A storefront `all-variants` row proves identity only, not current sellability. A variant may be offered only after exact, unambiguous reconciliation to the current product-line/catalog source, live server price, and current shipping calculation. Storefront and supplier SKU namespaces remain separate. This is an order-integrity check, not a new destination or tax policy. |
| Currency behavior       | Preserve the existing multi-currency checkout and PayPal behavior. P0.2 records the exact server-resolved currency and amounts used for an order; it does not restrict the alpha to USD.                                                                                                                                                                                                                                                   |
| PayPal tax capability   | The current PayPal setup does not provide tax-charging capability. The alpha must not calculate, add, collect, or pass a tax amount or tax line to PayPal.                                                                                                                                                                                                                                                                                 |
| Django scope            | Keep Django at its current boundary: order-intent verification, payment save, and initial Merchize order preparation/handoff. New address, contact, confirmation-access, notification, and lifecycle work is Next.js-owned.                                                                                                                                                                                                                |
| US addresses            | Merchize `valid` plus exact buyer-details read-back may continue automatically. Explicit invalid states stop before push.                                                                                                                                                                                                                                                                                                                  |
| Non-US addresses        | Merchize US validation does not apply. Provider `other`/`others` plus exact buyer-details read-back may continue automatically, labeled "not provider-validated." No routine admin batch approval is required.                                                                                                                                                                                                                             |
| Customer responsibility | Require a clear pre-payment review of address, size, variant, and quantity. Record a versioned acknowledgement. Do not claim that customer acknowledgement removes statutory rights.                                                                                                                                                                                                                                                       |
| Provider push           | `MERCHIZE_FULFILLMENT_PUSH_ENABLED` must be explicitly configured. Missing or invalid configuration fails closed. Every eligible order must eventually be pushed and verified.                                                                                                                                                                                                                                                             |
| Immediate processing    | Keep the capture-route `after(...)` continuation as the fast first-party trigger when explicitly enabled. Treat it as opportunistic, not durable.                                                                                                                                                                                                                                                                                          |
| Durable recovery        | Keep the scheduled PayPal recovery scanner and lifecycle scanner as the durable fallback. The confirmation status route stays read-only.                                                                                                                                                                                                                                                                                                   |
| PayPal webhooks         | Keep the existing verified PayPal webhook path as a payment-event safety net. This is separate from Merchize webhooks.                                                                                                                                                                                                                                                                                                                     |
| Merchize webhooks       | P1. The first alpha uses synchronous reads plus scheduled polling. Webhooks later accelerate the same durable milestone projection.                                                                                                                                                                                                                                                                                                        |
| Customer email owner    | Codex Christi owns customer order emails. Do not depend on or duplicate unconfirmed Merchize buyer emails.                                                                                                                                                                                                                                                                                                                                 |
| Customer milestones     | Payment received, address action required, preparing, tracking available, shipped, and delivered.                                                                                                                                                                                                                                                                                                                                          |
| Guest confirmation      | MVP uses existing signed-in ownership or email-code recovery and protected confirmation. The extra long-lived emailed shortcut is deferred; keep its approved 90-day/replacement rules for later. |
| Destination scope       | P0.2 does not add, remove, or redefine supported destinations. Preserve current checkout behavior. Any later destination-policy change requires separate product direction and implementation scope.                                                                                                                                                                                                                                       |
| Worldwide scope         | Keep the storefront's current destination coverage during canonical-snapshot work. Missing SKU or reproducible shipping data may stop an individual order as a data-integrity failure, but P0.2 must not invent a geographic block.                                                                                                                                                                                                        |
| Broad provider controls | Refunds, disputes, automatic cancellation, product replacement, arbitrary artwork mutation, and full dashboard parity remain outside alpha scope.                                                                                                                                                                                                                                                                                          |

### What "validated catalog" means

It does not mean choosing a tiny list by hand. Merchize can continue returning storefront variants
after their corresponding supplier variant has been removed. A fresh live comparison confirmed
that behavior, so membership in the storefront `all-variants` response is only identity evidence.
It is not positive availability evidence.

The server must prove all of this for the selected variant:

- the product and variant are active;
- the storefront product ID, variant ID, storefront SKU, title, and options resolve as seller-store
  identity without being treated as supplier identity;
- when the storefront variant has a `Product` option, its product-line name plus the complete
  normalized non-Product option map resolves to exactly one variant in the current product-line
  response; that result owns the supplier product/variant identity and supplier SKU;
- when the storefront variant has no `Product` option, the supplier-facing SKU used by that path is
  an exact member of fresh, complete product-scoped supplier evidence, not a partial page or stale
  local snapshot;
- storefront and supplier SKUs are kept in separate fields/namespaces. They may differ and must not
  be equated, copied over one another, or used as an implicit fallback;
- missing, ambiguous, fuzzy/nearest-option, incomplete, or unverified reconciliation fails closed;
- the quantity is valid;
- the current server price is available in the checkout currency under the existing multi-currency
  behavior;
- the current shipping calculation can be reproduced from trusted supplier-SKU/catalog data without an
  unsafe flat fallback;
- the checkout snapshot can be reproduced later for receipt and fulfillment reconciliation.

Current-sellability verification gates public purchase controls, checkout entry, direct checkout,
and PayPal intent creation. Cart commands can save known selections and quantities offline;
the cart UI disables increases for a confirmed unavailable row, while an unverified row can still
be edited. Saving a cart does not prove sellability. Individual compatibility provider reads have
a 15-second timeout. The admin delivery
stream has a separate two-minute caller deadline; shared reads may continue for another customer.
This does not introduce an aggregate deadline for every customer lookup. A timed-out, failed, or incomplete provider
read is `unverified`, never positive availability evidence. A stale cart row remains visible so the
customer can remove it or reduce its quantity; unavailable/unverified rows block checkout and are
never silently substituted or deferred for post-payment adjustment. See the
[cart contract](../src/lib/cart/README.md).

Sellability and canonical-order reads for the base product and `all-variants` are strict `no-store`
provider reads. Retail prices come from that same complete variants response, not the paginated
`variants/search` endpoint. The durable storefront snapshot is display fallback only and never
positive availability evidence. Exact current product-line IDs and SKU must match fresh supplier
product evidence in SQLite. Expired or missing evidence is renewed inline with a bounded
`GET /product/catalog?search=<product SKU prefix>` lookup; a full variant SKU is not a supported
catalog search. Full-catalog generation age no longer blocks individual products. Complete scoped
responses replace their SKU links atomically; incomplete responses never prove removal or availability.
The default evidence TTL is 48 hours (`MERCHIZE_CATALOG_CURRENT_MAX_AGE_HOURS`). Requests share scoped
queries, with bounded concurrency, deadlines, and a short failure cooldown. No cron or `after()` is
needed. A cache write failure may use validated live evidence for that request, never stale proof.
Country-specific supplier shipping bands retain `to_country`; conflicting rates fail closed.

Only confirmed drift or unavailability from complete current evidence creates or updates a
per-variant catalog-data-health incident. Its evidence includes the storefront product/variant IDs,
title, storefront SKU, complete selected options and `Product` option when present, attempted current
supplier mapping/IDs/SKU, failure reason, source/generation timestamps, occurrence count, first/last
seen, and the safe manual action: update the storefront variant to a current product-line item or
remove it. Transient provider failures, timeouts, and incomplete or otherwise unverified evidence
remain aggregate operational health and must not fan out into per-variant incidents or one email per
customer attempt. Confirmed incidents accumulate in the persistent Storefront Data Health admin
queue. P0.2 does not add a catalog email/outbox path; outbound escalation belongs to the separately
scoped notification phase if it is later required.

`/admin/shop/storefront-data-health` is labeled **Storefront Health**. It groups saved option problems
by known storefront product, separately shows temporary check failures, and leads with **Check
Storefront** and per-product **Recheck**. Manual checks force fresh supplier evidence. Search-preview
status compares content rather than observation timestamps. Page refresh, preview rebuild, full
supplier sync, and SKU lookup live under Maintenance; page refresh and full sync no longer run a
hidden duplicate availability audit. The option details route stays unchanged and supports a
`product` filter with pagination; technical IDs and evidence remain collapsed.
Maintenance is the first panel, with storage/sync details folded inside it. The attention list is
capped and keyboard-scrollable. Panels and confirmation dialogs reuse the site's dark glass theme.
`/admin/shop/storefront-data-health/products` is labeled **Delivery Checker**, linked directly from
Maintenance and the admin Shop Ops navigation. It provides thumbnails, delivery-country/name filters,
a needs-review filter, pagination, and per-product **Check Live** actions. A fresh visit uses the
signed-in admin's profile country; an explicit URL country takes precedence, with USA only as the
fallback for a missing/invalid profile country. Country changes immediately re-read SQLite without
an extra Filter click. Name searches submit one local query.
Each complete product verification saves a compact, store-scoped exact supplier-option mapping in
`StorefrontProductCheck.supplierOptionsJson`. The checker combines that mapping with saved scoped
supplier evidence to calculate delivery for any country using checkout's shipping rules. Evidence
and mappings must both be within the configured TTL; stale/missing/mismatched data cannot appear
verified available. Rows show evidence time and validity. A newer failed live check is not hidden
by an older positive preview. These fields remain server-only.

Opening the checker automatically renews missing, stale, legacy, or unverified product evidence,
including products on later pages. Fresh local results appear immediately. Pending rows use
skeletons; each completed result streams into the existing list without a page reload. Country or
name changes start a new scoped check. Pagination and the needs-review toggle retain the same
active check rather than restarting it. All matching products are included before pagination;
the needs-review list/count updates as results arrive.

`POST /admin/shop/storefront-data-health/products/check` keeps the path-scoped admin cookie,
requires same-origin `shop.catalog.refresh` authorization, validates known storefront IDs and the
country, and streams private/no-store newline-delimited JSON. There is one authorization and one
aggregate audit pair per batch, not per product. Requests contain at most 100 products; larger
selections run sequential batches. Each batch has at most four product workers, shares preset and
supplier lookups, and has a two-minute caller deadline. Cancellation settles the caller and closes
the response without waiting for a shared read; offline verification is recorded below. There is no full supplier traversal, cron,
`after()`, or polling loop. Read-only admins see saved results without starting supplier reads.
Stop Checks, country/name navigation, and leaving the page cancel pending work and abort private
provider reads. Already shared supplier reads retain their own bounded deadline so cancellation
cannot abort another customer's checkout lookup. Cancellation does not create availability-failure
records. Retry Remaining only retries unfinished/unverified products; Refresh All and Check Live
explicitly force renewal. Genuine unsupported destinations/mapping problems remain review items,
not automatic retry loops. The old per-product Server Action and repeated router refreshes were
removed. No bulk reseed or manual initial check is required.

Customer option failures use
plain retry/unavailable wording rather than supplier diagnostics. Product options renew when the
customer changes delivery country. Supported options use checkout's existing strict shipping rules;
confirmed missing destination bands offer a country picker, while unavailable evidence remains a
retry state. Destination summaries are display/diagnostic data, never positive checkout proof.
The admin country picker reuses the project's `CountryDropdown`; it does not change the customer's
storefront currency or delivery-country cookie. Country, name, and review filters persist across
pagination.

Deployment requires the additive SQLite schema update and generated client before starting the new
application: `yarn merchize-offline-catalog:generate`, then
`yarn merchize-offline-catalog:db:push`. Keep the existing catalog volume; do not reset or purge it.
The existing Docker `migrate` service already runs generation and `db push` before the app starts;
no extra scheduled job is needed. The commands above are for deployments outside that flow.
The new tables are `SupplierCatalogProductEvidence`, `SupplierCatalogVariantEvidence`, and
`StorefrontProductCheck`, and `StorefrontProductDestinationCheck`, including the nullable
`StorefrontProductCheck.supplierOptionsJson` column. They use the existing local SQLite
database, not a new remote Prisma store.
Normal product/category ISR and metadata source order are unchanged. Per-product demand checks do
not rebuild every search-preview shard or trigger a whole-catalog scan.

---

## 3. Current Codebase Checkpoint

### UI library and shared-component cleanup

Next.js and `eslint-config-next` are pinned together at 16.4.6. Tailwind remains on version 3,
with compatible `tailwind-merge` 2.6.0. `clsx`, `esbuild` and `jsdom` are declared where used.
The shadcn components use React 19 ref props while preserving their exports and visual styles.
Button labels, portal containers, form-context errors, Command descriptions and DayPicker 9
classes were corrected. `components.json` retains the existing `default` design setting.

The cleanup passed isolated package/UI checks, blocked-network checkout/CSS checks, TypeScript,
scoped lint and formatting. Reuse this implementation; package or design upgrades need their own
scope. Live acceptance remains separate from those recorded offline results.

### Implemented and retained

- The PayPal TX ledger owns capture evidence, receipt generation/upload, Django payment save, and
  the Django `/orders/process/{custom_id}` handoff.
- `runPaidFulfillmentProcessing(orderToken)` is the canonical parent orchestrator.
- A Django `200` or `201` response with `success = true`,
  `data.processing_status = "completed"`, and
  `error_message = "Order created but details not available"` is accepted.
- Accepted Django rows continue at Merchize registration/lookup/readiness/push. They do not replay
  capture, receipt generation, Django payment save, or the accepted handoff.
- The PayPal ledger and Merchize Fulfillment Ops database use one `SHOP_OPS_DATA_TARGET`.
- Local production mutation requires explicit opt-in, master-admin confirmation, and an audit
  reason.
- Merchize registration, external-number lookup, detail sync, normalized snapshots, readiness
  checks, push, push verification, admin notifications, customer preparing email, and admin recovery
  controls exist.
- The confirmation status route is read-only.
- A scheduled route runs payment recovery and post-push lifecycle reconciliation.
- Admin and customer outbox rows are durable and manually resendable in implemented recovery
  surfaces.
- The existing Django-backed signup, OTP verification, and login structure remains the account
  entry path.
- Signup and shop-home alpha notices are informational only. Completing ordinary signup is the
  product-level definition of joining the alpha waitlist.

### Current implementation and acceptance status

| Area | Implemented checkpoint | Still open |
| --- | --- | --- |
| Canonical order data | [P0.2](#p02-create-one-canonical-server-order-snapshot) seals the server-resolved order in the existing ledger and reconciles authorization/capture against it. [Catalog eligibility](#what-validated-catalog-means) and the [cart contract](../src/lib/cart/README.md) own availability rules. | Deployed payment → receipt → handoff → recovery acceptance. |
| Money and cancellation | Shared preview/canonical money rounds the unit amount before multiplying quantity and uses currency minor units. Delivery Checker cancellation/deadline closes that caller, suppresses queued/late results and preserves reads shared by another caller. The unused shipping route and demo seeder were removed. | Later deployed acceptance; existing integration fixtures must not run implicitly because they can provision a database. |
| Destination trace | [P0.3](#p03-document-current-destination-behavior-without-changing-it) reconciles existing country, shipping, currency, address and review behavior. | Explicitly scoped policy changes and affected findings after later code edits. The completed trace is not a new task. |
| Final review | [P0.4](#p04-make-final-order-acknowledgement-real), committed in `6e97392c`, includes item/address review binding and the shared state combobox. | Live acknowledgement and returned-address acceptance. |
| Confirmation and tracking | [P0.5](#p05-secure-confirmation-and-cross-device-recovery) and the [tracking/bulk reference](SHOP_TRACKING_AND_BULK_UX_PLAN.md) record the committed customer status, protected access, public pages, receipt checks and current verification. | Live guest email/deployed checks, full browser receipt download and native accessibility checks. Optional long-lived shortcuts remain deferred. |
| Production readiness | The [P0.6 source review](#read-only-p06-gap-check--2026-11-25) separates existing controls, uncommitted fulfillment work and remaining gaps. | Strict response evidence, item/date proof, retry/escalation and correction/receipt decisions owned by fulfillment/recovery. |

Recorded offline evidence includes the 244-test money/cancellation correction, 37 targeted P0.3
checks, the isolated 425-check P0.4 commit review, and the tracking/bulk reference's current 56-check
record. These runs cover different source checkpoints and must not be added together or presented
as tests of the latest shared tree. Old catalog sizes, temporary issue counts and exploratory UI
runs are no longer current status. Git retains the detailed implementation history.

### Migration and live-test boundary

The PayPal ledger's 13-migration history was reported up to date in both development and production
by read-only checks on 2026-10-27. This is dated evidence, not a new database check. One legitimately
applied file had been lost and was restored:

- `20260622190000_add_paypal_ledger_transaction_webhook_bindings` remains the original migration.
- `20260622190331_add_paypal_ledger_transaction_webhook_bindings` repairs PostgreSQL's truncated
  index name to Prisma's expected name. Its restored SQL SHA-256 is
  `2356add3eeef5a0e2c45d179244f99c262c4658590beb55116243f0c7787df3e`.

Do not rewrite either applied migration, alter `_prisma_migrations`, reset a configured ledger or
use `migrate resolve` for this repair. Later authorized deployment preparation must inspect the
selected target's status first; an up-to-date target needs no deployment migration. Any genuinely
new change needs exact SQL and target review. No migration is currently authorized.

The last recorded local configuration used development ledgers and PayPal sandbox, but live
Django/Merchize downstream targets. Push disabled does not prevent creation of a provider order.
Historical create-only checks stopped before authorization/capture and did not verify receipts or
fulfillment. No staging/mock downstream setup was available when the user stopped order creation.
Before resuming any live payment/order testing, establish controlled downstream targets, review the
actual configuration and obtain renewed direction. No PayPal/Django intents or orders, payment
attempts, fulfillment/recovery actions, emails, provider actions or migrations are authorized by the
current source/document reviews. Keep deployed release gates unchecked.

### Remaining alpha work

- Complete the owner's [P0.6 gaps](#read-only-p06-gap-check--2026-11-25) without duplicating existing
  country, artwork or push-verification changes in the shared working tree.
- Check [P0.7](#p07-make-push-policy-fail-closed) against existing guards and deployment settings.
  A disabled push flag does not make sandbox capture safe with live downstream targets.
- Existing customer/admin notices and prepared lifecycle work need the P0.8–P0.10 coverage,
  delivery and scheduling checks. Invalid-US correction notices already exist; do not describe
  all events except preparing as unimplemented or build duplicate senders.
- Review placeholder policy destinations and the Shipping/POD exception wording with the proper
  owner. The tracking footer destination is already fixed.
- Complete scheduler heartbeat/global dispatch and bounded state-aware lifecycle reconciliation
  where the owning chat's latest implementation still lacks them.
- Retain P0.2 deployed E2E, live P0.4 and full P0.5 acceptance as open. Native screen-reader/zoom
  checks and full in-app receipt download remain pending; optional viewing-link activation does
  not block the MVP.

---

## 4. Non-Negotiable Safety Invariants

### Payment

- Never authorize or capture from a scanner, webhook recovery handler, admin fulfillment action, or
  confirmation status route.
- Use a stable PayPal request id derived from `orderToken`.
- Reconcile persisted authorization and completed-capture amount/currency against the immutable
  server order snapshot.
- An authorization or capture mismatch is a money-risk admin incident. Do not push fulfillment.
- The current PayPal setup cannot charge tax. The canonical snapshot, PayPal purchase unit, and
  receipt totals contain merchandise and shipping only; do not add or describe any amount as tax
  collected.

### Django

- `djangoPaymentSaveCustomId` is the `/orders/process/{custom_id}` path value.
- Once payment save is durable, fulfillment-only retry cannot call it again.
- Once the Django fulfillment handoff is accepted, fulfillment-only retry cannot call the handoff
  again.
- The informational accepted `201` contract is success, not failure.

### Merchize identifiers

- `orderToken`: local support/customer reference.
- `djangoPaymentSaveCustomId`: Django process path value.
- `merchizeExternalOrderNumber`: `ORD-...` external number returned through the accepted Django
  response.
- `merchizeOrderId`: `resp.data._id` from external-number lookup.
- Never use the wrapped Django `response_data.data._id` as the actionable Merchize order id.

### Fulfillment

- Keep Merchize operations separate from PayPal retry logic.
- Registration/import, lookup, readiness, push, and push verification are individually resumable.
- A push timeout is ambiguous. Read back provider state before another push attempt.
- Do not treat a successful HTTP push response alone as verified release.
- A blocker cannot reach `POST /order/external/orders/push`.
- Read-only admin page loads never call provider mutation or create sync-attempt rows.

### Notifications

- A webhook, poller, or runner records a normalized milestone; it does not send mail directly.
- Milestone persistence and outbox enqueue are one durable operation where database ownership
  permits it.
- Every event has a stable dedupe key.
- Mail failure never rolls a fulfillment milestone backward.
- Customer messages contain no raw provider payload, internal ids, stack traces, or admin URLs.

---

## 5. Target Flow

```mermaid
flowchart TD
  A["Ordinary account signup (implicit alpha waitlist)"] --> B["Product selection and exact current-sellability gate"]
  B --> C["Cart revalidation, checkout address, and final-order review"]
  C --> D["Server re-resolves supplier variant, currency, and shipping using current checkout rules"]
  D --> E["Django order-intent OTP verified"]
  E --> F["PayPal intent and immutable server order snapshot"]
  F --> G["PayPal approval, authorization, and capture"]
  G --> H["Capture evidence reconciled"]
  H --> I["runPaidFulfillmentProcessing"]
  I --> J["Receipt upload"]
  J --> K["Django payment save"]
  K --> L["Accepted Django fulfillment handoff"]
  L --> M["Merchize register/import"]
  M --> N["External-number lookup and canonical detail"]
  N --> O["Address, product, attention, age, and release gates"]
  O -->|"retryable"| P["Durable scanner retry"]
  O -->|"customer action"| Q["Pause, customer email, admin alert"]
  O -->|"admin action"| R["Pause, admin action"]
  O -->|"ready"| S["Push to fulfillment"]
  S --> T["Read-back push verification"]
  T --> U["Preparing milestone and confirmation projection"]
  U --> V["State-aware progress, invoice, tracking, and issue polling"]
  V --> W["Tracking, shipped, and delivered milestones"]
```

The capture-route `after(...)`, PayPal webhook, scheduled recovery scanner, and admin resume can all
request the same orchestrator. The PayPal processing lease and stage checkpoints determine whether
work actually runs.

---

## 6. P0 Implementation Order

Do these in order. Do not start P1 Merchize webhooks before the P0 release gates pass.

### P0.1 Preserve signup and add lightweight alpha disclosure

1. Keep the core registration, OTP verification, and login architecture unchanged. Separately
   scoped auth hardening is allowed when it preserves this contract and is not coupled to alpha
   participation.
2. Treat every successfully completed ordinary account signup as implicitly joining the alpha
   waitlist. This is a rollout assumption, not a new database entity or account flag.
3. A "Join waitlist" marketing CTA may link directly to the ordinary signup route; it does not need
   a waitlist query parameter or alternate registration branch.
4. Show a small informational notice on the ordinary signup page.
5. Show a small informational notice on the shop homepage.
6. Explain that the shop is in alpha and some features may change or not work fully. On the shop
   notice, also make clear that submitted orders are real and made to order.
7. Do not add a waitlist query-state pipeline, blocking checkbox, dismissible/versioned dialog,
   participation API, dedicated store, duplicate reconciliation, or user-linking workflow.
8. The final checkout address/selection acknowledgement in P0.4 remains a separate, stronger event
   because it applies to a real order.

### P0.2 Create one canonical server order snapshot

Correction checkpoint: shared preview/canonical rounding and admin caller cancellation passed
offline verification in the dated checkpoint above. Previous database,
browser, and sandbox-create evidence is historical. This run creates no orders and runs no
migrations. Full sandbox E2E remains stopped until controlled downstream targets and renewed user
direction exist.
The following remains the acceptance contract.

1. Resolve every storefront product and variant from trusted server data. Treat `all-variants`
   membership as identity input only. Reject explicit inactive/private/deleted/taken-down/unapproved
   product state and explicit inactive/hidden/deleted/draft/retired variant state.
2. Prove current supplier sellability exactly and without substitution:
   - with a `Product` option, require exactly one current product-line variant whose line name and
     complete normalized non-Product option map match, then require that preset's supplier product
     ID, supplier variant ID, and SKU to match fresh product-scoped supplier evidence;
   - without a `Product` option, require exact current SKU membership in a complete scoped response;
   - keep storefront IDs/SKU and supplier IDs/SKU in separate namespaces;
   - fail closed on missing, ambiguous, fuzzy, partial, stale, or unavailable evidence.
3. Bound each compatibility provider read to 15 seconds. Keep public purchase controls and
   authoritative checkout/intent verification fail-closed. Preserve
   [offline cart saves](../src/lib/cart/README.md); a saved row or quantity is not positive supplier
   evidence. Keep stale rows visible/removable and confirmed-unavailable cart increments disabled,
   but never defer an unavailable-variant correction until after authorization or capture.
4. Create/update a per-variant catalog-data-health incident only for confirmed drift or
   unavailability, with the storefront identity/options, attempted supplier mapping, evidence
   source/timestamps, failure reason, occurrence history, and the safe manual action. Provider
   timeouts, outages, incomplete reads, and other unverified evidence stay aggregate and do not
   create an incident flood. Accumulate confirmed incidents in the Storefront Data Health admin
   queue. Keep every open incident reachable through server-side pagination and never present a
   storage failure as a zero-issue state. Do not create a PayPal notification-outbox row, send
   catalog email, emit one alert per click, or create a PayPal intent for the failure.
5. Resolve current unit price and currency server-side while preserving the existing multi-currency
   checkout and PayPal behavior. Do not introduce an alpha-wide USD restriction.
6. Recalculate shipping from trusted supplier SKU/provider/catalog data using the destination behavior
   already implemented by checkout. This is order-data verification, not a new destination policy.
7. Reject missing supplier SKU rows or unsafe shipping fallbacks.
   Bound selector size, line/total quantity, selection count, and provider-request concurrency.
8. Persist an immutable snapshot containing:
   - storefront product/variant identifiers and storefront SKU;
   - resolved supplier product-line/product/variant identifiers and supplier SKU;
   - title and selected options;
   - quantity;
   - server unit price;
   - shipping allocation;
   - currency;
   - subtotal, shipping, and total;
   - destination country/region;
   - snapshot version and hash.
9. Build PayPal purchase units and line items only from this snapshot.
10. Compare both authorization and capture amount/currency to the snapshot before fulfillment. Keep
    the complete chain enforced in webhook, reconciliation, scanner, runner, and admin mutation
    paths.
11. Generate the receipt from the same snapshot, not from mutable browser state.
12. Do not add or remove supported destinations as part of this phase.
13. Do not calculate, add, collect, or pass tax through PayPal. The canonical monetary snapshot,
    PayPal purchase unit, and receipt use merchandise plus shipping only and contain no tax amount
    or tax line.
14. In recovery UI, canonical lines/destination describe the expected order, while any value labeled
    paid comes from actual completed PayPal capture evidence. A difference triggers review and
    disables fulfillment/retry; never relabel the expected total as paid.

### P0.3 Document current destination behavior without changing it

Status: **static read-only trace complete through `eb9794b0`; P0.2 deployed E2E pending**.
The trace includes checkout commit `85160428`. This records
source behavior, not deployment acceptance or later edits. The trace made no application,
configuration, dataset, provider-setting, order, or migration changes.

- Preserve existing destination coverage, currencies, shipping rules, and customer policy.
  Provider documentation alone does not approve country additions or blocks.
- Any destination-policy change needs separate product direction, acceptance criteria, customer
  copy, tests, and rollout planning.
- PayPal tax charging remains unavailable. Provider IOSS/tax metadata is operational evidence,
  not a tax charge. Tax work needs explicit new direction after the required capability exists.

#### What the current code does

Choosing a country requests delivery there; it does not guarantee it. Each selected product option
must have a current supplier identity and usable shipping evidence for that country. The cart can
save selections offline, and checkout checks them again before payment.

| Step                 | Current behavior                                                                                                                                                                                                                                                                                                   | Source                                                                                                                                                                                                                                            |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Country choices      | Uses `country-data-list`, excluding deleted entries, entries without an emoji, and the existing `ioc === 'PRK'` UI filter. It does not use the local supplier-support boolean as its options list.                                                                                                                 | [country picker](../src/components/UI/primitives/country-dropdown.tsx)                                                                                                                                                                            |
| Selected destination | The floating picker updates currency-cookie and checkout country. Product pages use cookie country, then USA. Cart/checkout use cookie, saved checkout country, then USA. The checkout form's controlled picker now synchronizes form, cookie, and saved country; profile hydration preserves an existing country. | [floating picker](../src/components/UI/Shop/Index/CountryDropDownClientFloating.tsx), [cart](../src/components/UI/Shop/Cart/CartMainComponent.tsx), [checkout form](../src/components/UI/Shop/Checkout/UserCheckoutSummary/BasicCheckoutInfo.tsx) |
| Country metadata     | The JSON has 249 countries: 217 with `merchize=true`, 31 false, and one omitted flag (`DMA`). `getCountrySupport` returns the flag, but final-details and PayPal intent do not enforce it. Intent requires a known country with an ISO2 code. This is not an enforced delivery allowlist.                          | [metadata](../src/lib/datasetSearchers/shippingSupportMerchize.ts), [final details](../src/actions/shop/checkout/getOrderFinalDetails.ts), [intent](../src/app/api/paypal/tx-ledger/intent/route.ts)                                              |
| Option eligibility   | Exact current supplier identity comes first. The strict shipping calculator then tests each option. Complete evidence without a usable band means unavailable for that destination; missing or conflicting evidence means not verified.                                                                            | [product verification](../src/lib/merchizeStorefront/productDestinationVerification.ts), [destination verdicts](../src/lib/merchizeStorefront/destinationAvailability.ts)                                                                         |
| Shipping evidence    | Fresh scoped product evidence is cached in existing SQLite, normally for 48 hours (configured range 1–336 hours). Static normalized JSON supplies extras, not positive current supplier identity proof.                                                                                                            | [supplier evidence](../src/lib/merchizeCatalog/currentEvidence.ts), [extras](../src/lib/datasetSearchers/merchize/shipping.data.ts)                                                                                                               |
| Currency             | Country metadata and the existing eurozone set select currency; USD rates have 24-hour revalidation. Missing/failed conversion or unsupported PayPal currency falls back to USD. Supported currencies remain available; HUF/JPY/TWD use zero digits.                                                               | [FX](../src/actions/shop/general/currencyConvert.ts), [money rules](../src/lib/shop/checkout/orderMoney.ts)                                                                                                                                       |
| Address checks       | Delivery and card billing use generic required street, city, state/province, and postal-code fields for every country. New normalization trims text and rejects whitespace-only entries earlier. Country codes are normalized; these checks do not validate delivery to the actual address.                        | [address forms](../src/components/UI/Shop/Checkout/checkoutAddress.ts), [server address binding](../src/lib/shop/checkout/checkoutProof.ts)                                                                                                       |
| Final payment data   | A new attempt normalizes country and resolves a fresh canonical snapshot. A bound retry reuses its sealed snapshot; an existing PayPal order ID is returned without a new supplier quote. PayPal receives ISO2 country/address and canonical merchandise plus shipping, with no tax amount or line.                | [intent](../src/app/api/paypal/tx-ledger/intent/route.ts), [canonical data](../src/lib/paypal/orderSnapshot/merchizeResolver.ts), [PayPal payload](../src/lib/paypal/createPayPalOrderPayload.ts)                                                 |

#### Latest checkout changes reconciled

Commit `85160428` adds checks around the same destination/shipping rules:

- [Checkout](../src/components/UI/Shop/Checkout/ProductCheckout.tsx) keys its preview to country
  and cart selections, suppresses late results, and stops continuation while the current quote is
  missing or the cart has unresolved merge conflicts.
- [Review](../src/components/UI/Shop/Checkout/PaymentSection.tsx) shows recipient, email, address,
  selected options, quantities, and server totals. Changing those inputs invalidates the checkbox.
  The [server review gate](../src/lib/shop/checkout/checkoutReview.ts) requires acknowledgement and
  compares reviewed currency/subtotal/shipping/total with the sealed snapshot. Changed prices
  require another review; browser totals never become authoritative prices.
- [Email proof](../src/lib/shop/checkout/checkoutProof.ts) binds the upstream-verified email to the
  normalized full address and browser. The [intent route](../src/app/api/paypal/tx-ledger/intent/route.ts)
  rejects changed proof, fingerprints selections/contact/address/quote, and binds retries to the
  original attempt. It stores `checkout-review-v1`, acknowledgement time, quote, and fingerprint
  in existing ledger JSON; owner and checkout surface are recorded alongside them.
- A retry with an existing PayPal order preserves the original order and quote. Subsequent commit
  `182b37d6` freshly checks the exact saved supplier identity and availability before unpaid resume
  or authorization, without repricing the snapshot. It does not establish a fresh delivery quote
  or resolve the separate quote-expiry/re-quote contract.
- Current [access checks](../src/lib/shop/checkout/serverAccess.ts) also guard payment/status using
  session ownership or purpose-bound grants. These are P0.4/P0.5 controls, not evidence
  that either later phase or deployed payment E2E has passed.

#### Existing shipping calculation

1. Map the country to its existing zone: USA → US; CAN → ROW; AUS → AU; GBR → GB;
   the existing EU27 set → EU; all other countries → ROW.
2. Within that zone, prefer exact ISO2 tokens in `to_country`, then a `rest…` rate, then a
   missing/`all` country rate. Conflicting selected rates cannot verify delivery.
3. If a valid regional first/additional rate pair is absent, use a valid ROW pair if present.
   Missing both stops the quote; the former invented `$7/$5` fallback is rejected.
4. Charge the first-item rate once per supplier SKU and additional-item rates for further units.
   A valid saved US postal surcharge is added once per SKU on US-zone orders.
5. Apply the existing USD 5-per-unit minimum to overall shipping, allocate shipping back to lines,
   then use shared money rules to convert and round the display/payment quote.

Sources: [zone mapping](../src/lib/datasetSearchers/merchize/dest-map.ts),
[country-specific bands](../src/lib/merchizeCatalog/shippingBands.ts),
[strict calculation](../src/lib/paypal/orderSnapshot/strictShipping.ts).

#### Preservation and remaining gaps

- The same zone mapping, Canada-to-ROW mapping, regional-to-ROW fallback, US surcharge, and USD
  5-per-unit minimum existed before P0.2 (`82c41dee^`). Old final-details also returned the support
  boolean without enforcing it. Do not silently start using that boolean as a country block.
- P0.2 changed proof: missing supplier/shipping data now stops checkout instead of inventing a
  price. Effective option availability can change, without introducing a geographic allowlist.
- The broad picker and local supplier-support flags do not establish a country-by-country
  delivery promise. The 31 false flags and omitted `DMA` flag are metadata gaps, not newly approved
  blocks. Current per-option shipping evidence remains the actual quote gate.
- State/region is stored and forwarded, but is not used to select shipping rates or limit the US
  surcharge. An unused state-surcharge helper does not change this behavior. Required state and
  postal-code fields predate this pass. The later November 21 state-field update validates U.S.
  state choices in checkout and saved shipping addresses; other countries still use free text.
  Form validity and email/address binding do not establish provider address acceptance.
- Shipping-country labels are matched as exact ISO2 tokens, `rest…`, or generic/all. This is not a
  general parser for supplier restrictions. Positive scoped evidence can lag supplier changes by
  the configured TTL (normally 48 hours); static supplemental surcharge data has no live renewal
  in this path. Neither cache freshness nor a valid band proves real-world provider coverage.
- USD fallback is preserved for conversion failure or unsupported PayPal currency. The displayed
  quote, SDK, and snapshot use the resolved currency; the UI does not explain the fallback reason.
- [Product delivery copy](../src/components/UI/Shop/ProductDetails/DeliveryandPaymentsBanner.tsx)
  still advertises a Nigeria-only fee, fixed October/November dates, and a seven-day return
  statement. These are not quote sources and may disagree with checkout. Copy/policy reconciliation
  needs separate scope; this audit does not rewrite delivery/returns policy.
- Current cart behavior allows offline selection/quantity saves, not a live supplier check on every
  increment. [Cart documentation](../src/lib/cart/README.md) owns this contract. Checkout still
  verifies availability and prices.
- Static inspection does not establish current provider coverage, downstream address acceptance,
  authorization/capture, receipts, webhooks, or fulfillment. P0.2 deployed E2E remains pending.

These findings do not approve policy changes or waive P0.2. Payment E2E remains stopped until
controlled downstream fixtures/staging and renewed permission to create orders exist; migrations
remain off-limits.

#### Verification and retained cleanup

The recorded P0.3 pass covered 37 targeted offline checks with live fetch blocked: snapshot/no-tax
shape, strict shipping, country-band conflicts, destination verdicts, currency/rounding, address
normalization and review/proof/attempt helpers. These were fixture/helper checks, not deployed
payment or provider acceptance. Later edits need only the affected source findings rechecked.

Money/cancellation and Delivery Checker controls were verified in their recorded cleanup passes.
The demo seeder, obsolete package/admin examples, unused shipping route and unused local reuse
helper were removed. Country aliases share one index while preserving historical first-match
behavior; money formatters are reused per currency. Genuine integration/regression fixtures remain,
but ordinary storefront suites exclude database-provisioning integration tests. Do not restore the
demo tooling or rerun completed UI checks as new P0.3 tasks. P0.2 deployed E2E remains pending.

### P0.4 Make final-order acknowledgement real

Status, 2026-11-21: **local fixes and offline checks complete; live acceptance pending**.
The P0.4 and state-picker changes are committed in `6e97392c`, based on `a90536f1`.
This is not a deployment. P0.2 deployed E2E remains pending.
Orders, payments, provider changes, and migrations remain off-limits during this verification.

The current local changes close these review gaps:

- The preview uses the existing canonical order resolver and returns customer-safe item details
  with its totals. The final review and summary display those checked titles, every selected
  option, quantities, and unit/line amounts. The full item list appears before the checkbox on
  small screens too; it does not depend on opening the separate summary.
- A stable item hash binds the review to product/variant IDs, titles, options, quantities, amounts,
  and currency. A changed design, size, or title requires another review even if the total stays
  the same. Reordering unchanged rows/options does not invalidate it. Supplier IDs/SKUs and image
  URLs are excluded from this customer-facing projection.
- New intents require the matching item hash and reviewed totals before creating a ledger row or
  PayPal order. Bound retries validate the saved snapshot and review before reuse or retry writes.
  `checkout-review-v2` records the item hash, canonical snapshot hash, time, quote, and request
  fingerprint in existing ledger JSON. Owner and checkout surface remain recorded.
- Reopening an original purchase keeps its GET read-only. A separate POST on the same resume path
  saves the renewed review of that exact purchase before its existing PayPal order can reopen.
  Access, origin, current review key, and a concurrent-change check are required. It creates no new
  purchase and makes no provider call. Missing old acknowledgement can be renewed this way;
  complete v1 records remain compatible, while malformed v2 records cannot fall back to v1.
- Authorization and capture check the saved acknowledgement. When PayPal supplies a shipping
  address, reconciliation compares it with the original checked address. A material difference
  pauses capture and fulfillment, stays recorded across later matching replies, and clears the
  browser confirmation with a customer-safe message. No extra provider request is added. The
  authorization response may already represent a payment hold; this check does not claim to
  prevent that hold. Responses that normally omit shipping do not prove an address match.

The country picker also uses its data source's Country type, removing a duplicate type that failed
the current TypeScript check. Its country choices and filters are unchanged.

Checkout Contact & delivery and the saved shipping address editor now share a local U.S. state
field. It uses a searchable combobox built from the existing Popover and Command components,
with a dark, scrollable menu and keyboard controls. Users can search by state name or postal code.
It displays full names and saves postal codes such as `CA`; existing saved names and codes load
correctly. The local list retains all states, DC, and the existing postal territories/military
regions. Other countries keep free text. Country changes clear the old state in both the form and
the saved checkout draft, and profile autofill does not import a state from another country.
Saved-address server validation applies the same normalization. These form changes do not alter
payment, fulfillment, destination coverage, or shipping prices. Focused offline checks cover both
real form components, legacy values, submitted codes, invalid U.S. entries, and country changes.
The open menu was checked on the local test copy at port 3001 at 1280 × 720 and 390 × 844;
it stayed within the screen. Name/code search and keyboard selection worked. No checkout or
saved-address form was submitted during those browser checks. The subsequent
[UI cleanup checkpoint](#ui-library-and-shared-component-cleanup--2026-11-21) records the corrected
library pairing and shared-component changes.

An earlier broader run passed 393 offline tests with live `fetch` blocked. Coverage includes real React
rendering with sample data and an injected payment control; changed item facts, payment gating,
saved review validation, renewed original review, retry races, address differences, and existing
payment/receipt/recovery checks. The searchable combobox then passed 19 focused offline form/state
tests, whole-workspace TypeScript, and scoped ESLint. Its checks include partial names, postal
codes, no matches, Escape, keyboard choices, labels, and forwarded focus. No integration fixture
or schema command was run.

The in-app browser reached Contact & delivery with a populated cart at
`http://localhost:3001/shop/checkout`. The `/en/shop/checkout` path returned 404; localhost's checked
route is `/shop/checkout`. Full review interaction used offline sample data, not a live order.
Responsive payment/review checks, real PayPal replies, and deployed payment-to-fulfillment behavior
remain unverified. P0.2 deployed E2E and the live release checklist below stay unchecked.

Commit verification, 2026-11-21: 425 offline checks passed in a separate copy containing only this
chat's P0.4 and state-picker changes: 372 checkout, 37 canonical-snapshot, 12 shared-UI, and 4
generated-CSS checks. Requests and sockets were blocked. The prepared copy used a frozen lockfile
installation with setup scripts disabled. TypeScript, scoped lint, formatting, and diff checks
also passed. Concurrent recovery, profile, fulfillment, and deployment changes were excluded.

The final address comparison recognizes equivalent U.S. names and codes, including older saved
values such as `California` and returned values such as `CA`. Different or missing states still
stop the comparison. Six route tests also confirm that missing, malformed, or changed saved
reviews stop authorization/capture with no payment calls or ledger writes. No real orders,
provider actions, schema commands, or migrations ran during these checks.

Checkout Contact & delivery and the saved address editor share a searchable local U.S. state
combobox. It displays full names, stores postal codes, recognizes older saved names/codes, retains
existing territories/military regions, and keeps free text for other countries. Changing country
clears the old state in both form and saved draft; autofill cannot import another country's state.
Server validation uses the same normalization. Country coverage and payment/fulfillment behavior
are unchanged.

The isolated commit review passed 425 offline checks, including both real forms, legacy state
values, country changes, review hash binding and route refusal of missing/malformed/changed reviews.
Missing or different PayPal states stop address comparison; equivalent full names/postal codes
match. The menu was checked at desktop/mobile sizes. Source formatting, lint and TypeScript passed.
Live review/PayPal replies and deployed payment-to-fulfillment acceptance remain pending; no order
or provider action is authorized by this record.

Implementation references: [preview](../src/actions/shop/checkout/getOrderFinalDetails.ts),
[review lines/hash](../src/lib/shop/checkout/checkoutReviewLines.ts),
[review UI](../src/components/UI/Shop/Checkout/PaymentSection.tsx),
[saved review checks](../src/lib/shop/checkout/checkoutReview.ts),
[original review](../src/lib/shop/checkout/originalCheckoutServer.ts),
[PayPal address comparison](../src/lib/paypal/txLedger/payPalReviewAddress.ts).

The acceptance contract remains:

Before PayPal controls become active, show the exact:

- recipient;
- fulfillment contact email;
- address;
- product/variant;
- size;
- color/design;
- quantity;
- final server total.

Require a checkbox such as:

> I reviewed the delivery address and made-to-order selections shown above.

Persist:

- policy version;
- acknowledgement timestamp;
- checkout surface;
- user id when present;
- a PII-safe fingerprint of the rendered address and selection snapshot.

Do not put a disruptive modal on every checkout. Use the inline gate, with a modal only when a user
attempts to pay without acknowledging or when PayPal returns a materially different address.

### P0.5 Secure confirmation and cross-device recovery

Status: **the local MVP paths are implemented; live guest-email and deployed acceptance remain
open**. The approved Order desk and Parcel Studio pages are committed in `33066f66`, with panel
refinements in `bdeb11e6` and footer/focus fixes in `5d6b060e`. The
[tracking/bulk reference](SHOP_TRACKING_AND_BULK_UX_PLAN.md) owns their source/API details and the
current verification record. Do not repeat the prototype, wording, footer, pagination or receipt
storage work as pending implementation.

#### Current MVP behavior

- Confirmation/status responses use one customer-safe type, local order references, fixed UTC
  record-update times and explicit `receiptReady`, `paymentSaved` and `paymentProgressed` flags.
  Internal event/error fields and the Django payment-save identifier are not public status data.
  A missing progress flag must not permit clearing an earlier checkout. Paid wording requires
  completed-capture evidence; expected money is not evidence of payment.
- Existing [checkout access](../src/lib/shop/checkout/checkoutProof.ts) retains its separate status
  and payment modes, order/owner binding and 30-day maximum. The signed-in owner remains an
  independent access path. Existing verified recovery/correction permissions are unchanged.
  [Tracking access](../src/lib/shop/orderTracking/access.ts) is a separate read-only browser/viewer
  grant, limited to 30 minutes or the earlier session expiry. It grants no payment, address-change,
  order-claiming or cart/draft-cleanup authority. Details-only GETs remain free of those mutations.
- Existing checkout-email recovery uses hashed, single-use ten-minute codes, a 60-second resend
  cooldown, three active challenges and five attempts. A known reference can recover a paid
  resolved order. Its email-only recovery list remains unresolved-only; the separate public
  tracking reader supports full paid email history after verification. Names and references alone
  do not establish ownership.
- Receipt routes recheck access, return private/no-store responses, validate the stored receipt
  reference and sign a 60-second download. Details-only confirmation reads make no ownership claim
  or cart/draft changes. Account changes, expiry and logout clear the corresponding private state.
- The preparing email's protected **View order** button remains available while the receipt is
  pending. It uses the existing confirmation URL with `view=details`; it does not issue the optional
  long-lived credential described below. Its local fix is implemented, not a task to repeat.
- The new pages preserve the existing dark shell, navigation, contrast and glass panels. Bulk
  enquiries remain an honest coming-soon page, with no sender or submission flow.

Implementation sources: [public status mapping](../src/lib/shop/checkout/customerOrderStatus.ts),
[confirmation view](../src/components/UI/Shop/Checkout/CheckoutConfirmationView.tsx),
[access guard](../src/lib/shop/checkout/serverAccess.ts),
[code recovery](../src/lib/shop/checkout/checkoutRecovery/recoveryChallenges.ts),
[receipt route](../src/app/api/shop/orders/[orderToken]/receipt/route.ts), and
[email templates](../src/lib/shop/email/templates.ts). Genuine response/access/receipt/UI regression
checks remain in their source test files. Production, shipment and delivery wording must continue
using verified saved lifecycle evidence rather than internal ledger completion.

#### Remaining acceptance

Use the [feature verification record](SHOP_TRACKING_AND_BULK_UX_PLAN.md) for the completed 56 offline
checks, existing-receipt storage retrieval and cookie-free receipt denial. Complete only later
approved live guest-email/deployed checks, full browser receipt download and native accessibility
checks. Receipt storage success does not establish browser download or email delivery. P0.2
and live P0.4 remain open; no new order, provider action or migration is authorized.

#### Deferred viewing-link groundwork

The optional emailed shortcut is **outside the MVP critical path and inactive**. Keep its tested
core as recorded groundwork; no live route, browser opening page, database connection, delivery
worker or durable access table has been activated. Existing protected confirmation/verification
remains the MVP route. The approved rules must survive any later cleanup or activation:

- A link expires 90 days after issuance. Its derived browser access expires at the earlier of
  30 days or the link's expiry. Visits, polling and delivery retries never extend either lifetime.
  Replacement invalidates the old link and all browser access derived from it, across devices.
- Issue only against trusted completed-capture evidence. Status-only access must never authorize
  payment, checkout resumption, address correction, ownership linking or cart/draft cleanup.
  Existing owner and email-code recovery remain separate when a viewing generation is disabled.
- Protect purpose, local order, key/version, issued/expiry dates and a random 32-byte generation.
  Store no contact, payment-provider or fulfillment-provider identifiers in the credential.
  The core uses separate `checkout/order-view` and `checkout/order-view-browser` encryption purposes.
- Each status/receipt read must check the current generation, dates, owner/viewer binding and
  disabling state in durable storage. Missing storage fails closed; checking the link signature
  alone is insufficient. Replacement and disabling both need fresh owner step-up or bound
  checkout-email verification.
- Keep one current access record per order in the existing PayPal ledger database. Its explicit
  fields cover `orderToken`, owner binding, generation, format/key version, fixed issued/expiry dates
  and disabling state. Initial insertion and replacements require atomic full-record comparison;
  concurrent changes cannot leave two current generations or overwrite a later disabling.
  Queue retries retain the intended generation and skip superseded work. The outbox, short-lived
  code table and unrelated provider/review JSON are not access-storage substitutes.
- The prepared exchange/renewal factory accepts bounded POST bodies only from the configured
  trusted site origin. Host/forwarding headers and same-site sibling origins cannot establish
  that trust. GET/HEAD cannot issue, renew, disable or claim access. Renewal consumes one
  order/owner/viewer/generation-bound verification result. Success exposes only a fixed local
  `view=details` URL, not credentials.
- Derived cookies are distinct, host-only, HttpOnly and SameSite=Lax, with Secure/`__Host-` on HTTPS;
  loopback HTTP is explicitly limited. Expiry comes from verified grant metadata, not a new
  Max-Age. At most three viewing cookies remain. Current payment/proof/code grants are unchanged.
- Prepared reads accept GET only, recheck the order/session/access record, reject callback cookies
  and query strings, and return private/no-store/no-referrer/nosniff replies with fixed errors.
  Existing owner/payment `verifyPayPal` behavior must remain outside this viewing-only path.
- A future opening page must remove any URL-fragment credential before analytics/external content,
  require an explicit safe exchange, and avoid credentials in logs, errors or email click tracking.
  Fragment/email-client compatibility still needs acceptance; the current protected email button
  carries no viewing credential.

The [checkout suite](../src/lib/shop/checkout/checkout.test.ts) covers the
[access rules](../src/lib/shop/checkout/orderViewingAccess.ts),
[request flow](../src/lib/shop/checkout/orderViewingFlow.ts) and
[injected store](../src/lib/shop/checkout/orderViewingStore.ts) in the named sections
`order viewing access`, `order viewing flow` and `order viewing store`.
The store has no generated-client or connection import. A future real delegate must select the
complete record, preserve millisecond dates, reject malformed rows and support conditional writes;
a type cast must not hide incompatibility.

Later activation would require durable-model review, real delegate compilation/atomicity checks,
real single-use verification integration, status/receipt guards, viewing-cookie logout cleanup,
opening-page and transport checks, and separately approved delivery. Do not prepare or run a
migration merely because this offline adapter exists. The dated proposal and repeated intermediate
test totals were consolidated here; Git and the regression files retain their implementation history.

#### Read-only gap check — 2026-11-21

Status: **the initial source trace is complete; its first three fixes are implemented locally**.
The full P0.5 contract is not complete. The initial audit baseline was `6e97392c` and changed guides
only. The implementation checkpoint below records the later code changes. P0.2 deployed E2E and
live P0.4 acceptance remain pending.

Already implemented:

- [Access grants](../src/lib/shop/checkout/checkoutProof.ts) are encrypted, purpose-bound browser
  cookies with a 30-day expiry. They check the exact order and owner; a status grant cannot pay.
  The [access guard](../src/lib/shop/checkout/serverAccess.ts) also accepts the signed-in order
  owner. [Logout](../src/lib/auth/logout-cookies.ts) clears checkout access, proof, and browser
  cookies; guest access surviving actual logout is not a confirmed gap.
- [Email recovery codes](../src/lib/shop/checkout/checkoutRecovery/recoveryChallenges.ts) are
  hashed, single-use, valid for 10 minutes, and protected by a 60-second resend cooldown, three
  active challenges, five attempts, and serialized updates. A known order reference plus its
  verified checkout email can recover any order with completed capture evidence, including a
  resolved order. [Email-only discovery](../src/lib/shop/checkout/checkoutRecovery/findEmailRecoveryCheckouts.ts)
  returns unresolved orders. Do not describe all recovery as limited to unresolved orders.
- [Verification](../src/app/api/shop/checkout/recovery/verify/route.ts) issues status access rather
  than payment permission. For an account-owned order, a different signed-in viewer who proves
  the checkout email receives access bound to that viewer; this does not transfer ownership.
  [Guest-order linking](../src/lib/shop/orderHistory/guestLink.ts) is a separate explicit operation
  requiring a fresh session and scoped code before conditionally claiming an unowned paid order.
- [Receipt reads](../src/app/api/shop/orders/[orderToken]/receipt/route.ts) recheck access, use
  private/no-store responses, validate the stored receipt reference, and sign a download lasting
  60 seconds. They do not claim ownership or grant payment access. The confirmation page's
  [`view=details`](../src/app/shop/checkout/confirmation/[orderToken]/page.tsx) path suppresses
  ownership claims and cart/draft cleanup, and hides an earlier account's payload after switching
  accounts.
- The [status response](../src/app/api/paypal/tx-ledger/payments/[orderToken]/status/route.ts)
  already lists its fields explicitly. It does not return a full ledger row, contact details, or
  street address. Raw provider errors are replaced with fixed customer messages, and the paid
  amount requires completed capture evidence. A missing response allowlist or exposed full
  address is not an established bug.

Gaps recorded before the local fixes below:

1. The [preparing-email link](../src/lib/shop/email/templates.ts) is an ordinary protected
   confirmation URL with `view=details`. It contains no contact details or provider identifier,
   but it is not the proposed signed viewing credential. At the audit baseline it was omitted
   when no receipt was available; the local email-button fix below removes that restriction.
   Styled templates do not establish the full viewing-link contract or all six
   P0.8 notification triggers.
2. Browser grants have expiry but no issued-at field, viewing-token version, or implemented
   per-order replacement/disable check. The [audited ledger schema](../prisma/shop/paypal/paypalTXLedger.schema.prisma)
   has no dedicated viewing-token hash/version/revocation record. Its short-lived recovery-code
   table and email-outbox payload are not an implemented durable viewing-link store. Storage
   design remains open; this trace does not prove that a migration is necessary. The guide's
   90-day lifetime remains a recommendation, not a change to the existing 30-day cookies.
3. At `6e97392c`, the status response included `lastEventType`, `error.code`, and
   `djangoPaymentSaveCustomId`. The client used the Django value for the completed-order reference
   and receipt-readiness inference. The local fixes replace those uses before removing the fields.
   Contact/street fields remain omitted; a masked confirmation-details summary is a separate
   page-detail choice rather than a repair for a proven address leak.
4. The confirmation view covered payment, receipt, handoff, manual review, and refund outcomes,
   but did not display the returned `updatedAt`. That record-update time is now displayed locally.
   Full production/tracking/shipped/delivered/cancelled evidence remains P0.10 work. Internal
   completion does not establish shipment or delivery.

Implementation order and remaining scope, without orders or migrations:

1. **Implemented locally:** [customer status mapping](../src/lib/shop/checkout/customerOrderStatus.ts)
   and its consumers share one public response type. Internal event/error codes and the Django
   payment-save ID no longer leave the status response. The existing local order reference and
   explicit `receiptReady`, `paymentSaved`, and `paymentProgressed` flags replace their uses.
   Progress or uncertain saved evidence does not prove payment. A separate-checkout choice requires
   explicit `paymentProgressed: false`; missing flags cannot clear the earlier purchase.
   For older browser clients, an intent with saved activity or uncertain evidence is returned
   as public `pending`, so removed internal fields cannot make it appear untouched. The stored
   ledger status and server payment/recovery decisions are unchanged.
2. **Implemented locally:** [confirmation wording and update time](../src/components/UI/Shop/Checkout/CheckoutConfirmationView.tsx)
   use saved facts and the local reference. “Last updated” is a fixed UTC record timestamp, omitted
   without access/data or for invalid dates. Paid delays, manual review, refunds, and confirmed
   internal processing have distinct wording. No production, shipment, or delivery is inferred.
3. **Implemented locally:** existing response/receipt tests were extended, with focused rendered
   view/page checks. They cover internal/nested field exclusion, valid paid evidence, missing
   progress flags, expired/tampered/wrong-purpose/order receipt access, and an unpaid receipt.
   The actual details page makes no ownership claim or cart/draft cleanup, and hides old paid
   data immediately on account switch, including while the next response is pending.
4. **Proposal recorded; implementation pending:** use the [viewing-link access and storage proposal](#viewing-link-access-and-storage-proposal--2026-11-21)
   for issuance, redemption, expiry, renewal, replacement, and disabling. The email-button fix below
   offers “View order” without a receipt using the existing protected link. It does not issue the
   proposed credential, send an email, or change notification triggers. Do not repurpose
   provider-response JSON, review JSON, or email-outbox payloads as access storage merely to avoid
   a migration.

The other checkout chat's uncommitted optional `verifyPayPal`/`paypalRecoveryState` lookup and
payment-resume work were inspected only to separate ownership. They are not P0.5 acceptance
evidence. Coordinate any later shared status-route changes with that owner. Merchize readiness,
full notification triggers, and full lifecycle evidence stay with P0.6–P0.10 and their owners.

Initial audit verification: 34 existing proof, recovery-code/policy/summary, and guest-link tests passed with
fetch, HTTP(S), sockets, TLS, and DNS blocked. They used in-memory or mocked dependencies. This is
focused offline evidence, not live confirmation, email delivery, viewing-token revocation, or
full P0.5 acceptance. No real emails, orders, payment/provider actions, schema commands, or
migrations ran. That initial read-only pass edited no application code or other chats' work.

#### Local customer-status implementation — 2026-11-21

The first three fixes above were prepared against `6e97392c`. The status response is rebuilt from
approved fields, including nested cart/error data; raw contact details, PayPal/Django identifiers,
event names, and error codes are excluded. The cart variant keys needed for existing cart cleanup
remain. Receipt readiness comes from checked download fields rather than
the presence of a Django ID. Payment-received wording still requires completed capture evidence.
No viewing-token, access-storage, database, authorization/capture, fulfillment, or notification-trigger
change is included.

Verification passed in an isolated copy containing only this chat's changes: 389 checkout checks,
37 canonical-snapshot checks, 12 shared-UI checks, and 4 generated-CSS checks (442 total). Requests,
sockets, TLS, HTTP(S), and DNS were blocked. The copy used a frozen-lockfile installation with
setup scripts disabled. TypeScript, scoped ESLint, formatting, and diff checks passed. No real
emails, orders, provider actions, schema commands, or migrations ran. No demo route or new test
dependency was added.

The optional PayPal recovery lookup and its state type remain the other chat's work. They were
preserved in shared working files and excluded from this commit candidate and its acceptance
claims. Changes to the shared status response, client mapper, and separate-checkout guard were
prepared separately so those unfinished changes are not committed by this chat. Full P0.5,
P0.2 deployed E2E, and live P0.4 acceptance remain pending.

#### Local preparing-email button fix — 2026-11-21

The [preparing-email template](../src/lib/shop/email/templates.ts) now always offers the existing
protected confirmation URL with `view=details`. Its label is “View order” while the receipt is
unavailable and “View order & receipt” when it is ready. Both HTML and plain text retain the
notice that viewing may require access verification. The link contains only the encoded local
order reference and the details-view option; it is not an emailed access credential.

The change affects rendering only. Recipient selection, sending, notification triggers, payment
evidence, receipt authorization, and order ownership stay with their existing callers. No new
preview route, fixture file, dependency, or database field is added.

Verification: 39 focused offline tests passed: 8 email-rendering tests and 31 existing proof,
recovery, and guest-link tests. The new pending-receipt assertion fails against the old renderer
and passes with the fix. Checks used an isolated source copy over `bed79421`, existing local
dependencies, and existing generated type files copied read-only. TypeScript, scoped ESLint,
source formatting, guide-link, and diff checks passed. Fetch, HTTP(S), sockets, TLS, and DNS were
blocked for the tests. No emails, orders, provider actions, schema commands, or migrations ran.
Full P0.5, P0.2 deployed E2E, and live P0.4 acceptance remain pending.

#### Viewing-link access and storage proposal — 2026-11-21

**Proposal only:** these rules describe the next implementation; they do not change current
30-day browser grants or issue a new kind of link. The button fix above works with current access.
Final lifetime and storage approval remain open. No schema or migration file is part of this work.

Access rules:

- Issue a viewing credential only after saved completed-capture evidence exists. A PayPal status
  label, accepted handoff, or ready receipt alone does not prove payment. Receipt preparation or a
  fulfillment delay must not prevent a paid customer from viewing status.
- Protect purpose (`order-view`), local `orderToken`, issued-at, expiry, token-format version,
  signing-key identifier, and a random generation identifier against alteration. Use at least
  32 random bytes for the generation. Include no email, name, address, PayPal id, or provider id.
  Reuse the existing server cryptography with a separate purpose if it meets this envelope/key
  contract; a new token library is not required by this proposal. Signing secrets stay outside
  the database and client bundle.
- Grant status and authorized receipt viewing only. The credential must never authorize payment,
  checkout resumption, address changes, order claiming, or cart/draft cleanup. Retain `view=details`
  and the existing signed-in owner path. Binding a link-derived cookie to the current owner/viewer
  must preserve account-switch and guest-linking protections. Anyone holding a forwarded link can
  use its viewing permission until expiry or disabling; explain that in the future email copy.
- Recommend 90 days from issuance for the emailed credential, subject to confirmation. A cookie
  derived from it should expire no later than the earlier of 30 days or the credential's expiry.
  Page visits, polling, and delivery retries must not extend either lifetime.
- Missing or expired access offers the existing checkout-email code flow. For a known paid order,
  successful verification may issue a replacement even when fulfillment is resolved. Email-only
  order discovery keeps its existing unresolved-order limit. No order details are returned before
  access is verified.

Recommended storage: one dedicated current viewing-access record per order in the **existing
PayPal ledger database**, rather than a separate database or a provider JSON field. Proposed
fields and their purpose:

| Stored value                         | Purpose                                                           |
| ------------------------------------ | ----------------------------------------------------------------- |
| Unique `orderToken`                  | Bind one current record to the local order                        |
| Random `generationId`                | Match the current link and its derived browser cookies            |
| `formatVersion`, `keyId`             | Validate the expected envelope and select an allowed server key   |
| `issuedAt`, `expiresAt`              | Enforce fixed dates independently of browser state                |
| `ownerIdAtIssue`                     | Reject a stale binding after an order-owner change                |
| `disabledAt`, fixed `disabledReason` | Stop access from this generation without deleting payment history |
| `createdAt`, `updatedAt`             | Record when access state changed                                  |

The generation identifier is not a usable credential without its valid cryptographic protection.
The record need not store a raw emailed credential. Delivery work can reconstruct an envelope for
the same stored generation and expiry; retries must not replace it or start a fresh lifetime.
The email outbox may reference the intended generation, but it is not the access authority.
Recovery-code rows remain short-lived code records. The current audited schema has no record with
this contract; a dedicated model/columns change would require a later reviewed migration. Do not
add or run one under the current restrictions, or hide the state in unrelated JSON to avoid it.

Replacement and disabling:

- One generation may be current per order. Multiple devices may use it until it expires. An
  explicit renewal/replacement invalidates the previous generation on every device; include this
  consequence in the final product decision.
- Serialize initial issuance and replacement with a transaction or conditional update. Concurrent
  requests must not leave two current generations. Tie replacement and queued delivery together
  so a failed send can retry the intended generation, without holding a database transaction open
  during sending. Skip a superseded generation before dispatch; an email already in flight may
  still arrive later, but its old credential must fail the current-generation access check.
- Check generation, dates, owner binding, and disabled state on **every status and receipt read**,
  including reads made with a cookie derived from a link. Reject link-derived access if its
  storage is unavailable; do not fall back to accepting the signature alone. Checking only the
  emailed URL would leave previously issued cookies usable after replacement.
- Keep link-derived viewing cookies distinguishable from current payment and email-code grants.
  Disabling this link does not disable signed-in ownership or freeze future email-code recovery.
  Freezing all recovery would be a separate policy, not an implied effect of link replacement.
  Existing payment grants and current code-recovery behavior remain unchanged by this proposal.

Proposed link opening: use a small same-origin landing page, preferably with the credential in the
URL fragment so it is not sent in ordinary server request URLs. Require an explicit same-origin
POST, with origin checks and no cross-origin access, to exchange it for a view-only HttpOnly cookie.
Opening a GET must not consume, renew, replace, disable, or claim anything; email link scanners must
not invalidate customer access. Remove the credential from browser history before loading analytics
or external content, then open a fixed clean local details URL. Use private/no-store and no-referrer
responses. Do not log the credential, expose it in errors, or put it through email click tracking.
Fragment delivery and email-client compatibility still need acceptance checks before choosing the
final transport. The ordinary protected button added above does not carry a credential.

Before implementation, confirm the 90-day lifetime, one-generation replacement behavior, link
transport, and reviewed storage change. Then implement and test issuance/redemption/renewal with
fake storage and blocked networking before connecting live routes or email delivery. The future
offline matrix must cover absent/expired/altered/wrong-purpose/wrong-order credentials, date
boundaries, owner/account changes, replaced/disabled links **and derived cookies**, failed storage,
concurrent renewal, delivery retries, and read-only receipt access. These future credential checks
are a plan, not tests passed by the email-button change. Real cross-device delivery/access and full
P0.5 acceptance remain pending.

### P0.6 Complete pre-push readiness and address policy

Use the following automatic policy:

| Condition                                                                              | Result                                                                |
| -------------------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| US `valid`, exact provider read-back, products ready, no attention, age gate clear     | Push automatically                                                    |
| Non-US `other`/`others`, exact read-back, products ready, no attention, age gate clear | Push automatically and label not provider-validated                   |
| US explicit invalid status                                                             | Pause, customer address email, admin alert                            |
| Provider/ledger address mismatch                                                       | Pause, customer correction email, admin alert                         |
| Validation pending or provider indexing lag                                            | Retry with bounded backoff; alert only after threshold                |
| Product/template mapping missing                                                       | Pause for admin; do not ask customer to solve provider mapping        |
| Required artwork missing for an artwork-set order                                      | Pause for admin                                                       |
| Template/catalog order with a mapped SKU and no standalone artwork fields              | Do not invent an artwork blocker                                      |
| Provider issue/attention blocker                                                       | Pause and alert admin                                                 |
| Order older than provider automatic-release window                                     | Require audited manual release after all other gates pass             |
| Push disabled by config                                                                | Record paused state and alert admin; never report fulfillment success |

Address correction sequence:

1. Verify customer or master admin.
2. Save a separate effective fulfillment address; preserve original payment evidence.
3. Update Merchize buyer details through the server-only adapter.
4. Read buyer details back from Merchize.
5. Require exact normalized match.
6. Re-read validation state.
7. Regenerate/update customer-facing receipt evidence where the current receipt is intended to show
   the effective fulfillment address.
8. Continue automatically for US `valid` or non-US `other`/`others`.
9. A still-invalid US address requires master-admin mark-valid and release with reason.

#### Read-only P0.6 gap check — 2026-11-25

Status: **offline review complete; P0.6 implementation and deployed acceptance remain incomplete**.
The reviewed committed checkpoint is `f40495ed`, including Ops commits `2c879767` and `1098f792`
and this chat's admin-feedback fix `95eb400f`. Working-tree fulfillment/recovery changes were
reviewed separately. The latest **Merchize fulfillment Ops -Core** checkpoint also identifies
incomplete provider replies as an open release-safety gap.

Nine focused timeline tests passed against an isolated copy of the committed source, with network
access blocked. Readiness/retry/correction cases below were inspected, not executed. Only guides
were changed in this review. No emails, orders, provider actions, database commands or migrations
were performed. Offline results do not establish deployed acceptance.

The policy table and correction sequence above remain the acceptance contract. This review does
not change country coverage, prices, tax behavior, admin permissions or provider settings.

**Completed Ops changes reviewed**

| Commit | What works locally | Limit |
| --- | --- | --- |
| `2c879767` | Paid Order Recovery projects saved provider dates, known history labels and matched package progress through the [admin timeline](../src/lib/merchizeFulfillmentOps/adminProviderTimeline.ts). Pending events and estimates do not become completed events; conflicting or duplicate package references are suppressed. | This reads saved evidence. It does not fix the readiness classifier or prove a real production release. |
| `1098f792` | Account Order History and Order desk share [buyer shipment progress](../src/components/UI/Shop/GlobalShopComponents/BuyerShipmentProgress.tsx). Tracking numbers are visible without an accordion. The [delivery timeline](../src/lib/shop/orderHistory/deliveryTimeline.ts) shows confirmed production, shipment and delivery milestones when their evidence is present. It keeps estimates separate and excludes supplier payment/import details. Saved reads retain account/email access checks and require release evidence before exposing packages. | No page-load provider call was added. Full deployed access, release and tracking acceptance remain pending. |

All five [admin timeline tests](../src/lib/merchizeFulfillmentOps/fulfillmentFundingLifecycle.test.ts)
and four [buyer timeline tests](../src/lib/shop/orderHistory/orderHistory.test.ts) passed in
that committed-source copy. They cover pending timestamps, matched order/package references,
duplicates, holds, unsafe fields and incomplete delivery. Ops separately recorded 61 tests and a
TypeScript check against its staged snapshot before `1098f792`; this review did not repeat that
larger suite. No new rendered checks were run. These timeline checks do not cover the readiness
gaps below.

**What is already in place**

| Area | Source evidence and limit |
| --- | --- |
| Shared release checks | The [worker](../src/lib/paypal/txLedger/runPaidFulfillmentProcessing.ts) calls the [readiness reader](../src/lib/merchizeFulfillmentOps/runMerchizeProductionReadinessChecks.ts) before automatic/manual release. Its normal completion path requires a separate push-verification result. The early verified-state write described below still needs attention. |
| Address comparison | [Address normalization/comparison](../src/lib/merchizeFulfillmentOps/addressCorrectionVerification.ts) checks line 1, line 2, city, state, postal code and country against the effective saved fulfillment address. [Correction](../src/lib/merchizeFulfillmentOps/applyMerchizeFulfillmentAddressCorrection.ts) updates buyer details and reads them back. Customer-correction retries avoid repeating the POST when the saved correction already matches; ordinary admin edits do not use that shortcut. |
| Payment evidence stays separate | The [customer correction route](../src/app/api/shop/checkout/[orderToken]/correct-address/route.ts) verifies access and saves separate override/audit fields. It preserves the original shipping/payment snapshots. The worker rechecks readiness on the later recovery pass. |
| Invalid-US customer action | The worker already queues admin and customer notices together for an invalid US address with exact read-back, no earlier correction and no release. The [customer outbox](../src/lib/paypal/txLedger/customerNotificationOutbox.ts) rechecks eligibility and limits automatic delivery attempts to three, with a 15-minute delay. No notices were sent by this review. |
| Product/artwork blockers | The [classifier](../src/lib/merchizeFulfillmentOps/productionReadiness.ts) detects explicit unavailable/unmapped direct items and provider attention. [Artwork preparation](../src/lib/merchizeFulfillmentOps/catalogImportArtwork.ts) checks selected variants and artwork sources. Empty standalone upload fields alone do not prove missing artwork; an explicit no-artwork-required flag remains a valid exception. Missing-response and complete-item comparison gaps are separate below. |
| Manual safeguards | [Admin actions](../src/app/admin/(dashboard)/shop/paid-order-recovery/actions.ts) require master-admin password confirmation, reason and audit for manual release/mark-valid exceptions. Release reruns the normal worker checks; mark-valid reads the saved address back and reruns readiness without pushing. Ordinary address editing currently has a different permission boundary, noted below. |
| Disabled push and older orders | The committed push setting prevents automatic push when missing, blank or false, and rejects invalid values. Disabled outcomes are recorded as attention/skipped rather than completed. A usable provider date older than seven days requires manual release. Missing-date handling remains a gap. |
| Some retries are bounded | [Provider indexing](../src/lib/merchizeFulfillmentOps/syncMerchizeFulfillmentOrder.ts) has 1.5/3-second local waits and escalation after four pending runs or ten minutes. The [customer correction grace](../src/lib/shop/checkout/customerAddressCorrection.ts) is five minutes for a still-invalid corrected US address. These bounds do not cover every readiness-pending case. |

**Uncommitted protections remain with Ops**

Current uncommitted edits add country/status matching, stop undocumented `ignore`/`ignored`
statuses from acting as approval, block missing address comparison, tighten explicit missing-artwork
handling for mapped catalog items, and preserve unconfirmed push evidence. The readiness,
push/verification, worker, admin and related test changes are prepared local work, not a deployed
result. They are still outside the committed checkpoint above. Do not implement these protections
again or include those edits in this chat's changes. Check their final committed form and focused
tests before treating them as completed.

**Remaining gaps and smallest follow-ups**

| Gap | Source finding | Owner and safe next step |
| --- | --- | --- |
| Failed/missing replies can look clear | `merchizeClient.ts:197–225` checks HTTP status and JSON parsing, but not the successful response's shape. The item reader can reduce missing/unfamiliar data to an empty list; `productionReadiness.ts:433–440` treats a failed attention body with no array as no attention. | **Merchize fulfillment Ops -Core:** add offline cases for failed, empty and unfamiliar replies, then require usable evidence before declaring a gate clear. This is a source-confirmed missing guard, not evidence that Merchize returned those replies or that a live release occurred. |
| Readiness can save verification too early | Readiness's `getDataRecord` accepts nested data from a `success:false` body. Its push classifier can call that `already_pushed`; `runMerchizeProductionReadinessChecks.ts:254–257` then saves `pushVerifiedAt`. The working-tree [verification helper](../src/lib/merchizeFulfillmentOps/verifyMerchizeFulfillmentPush.ts) rejects failed responses, but that guard is uncommitted and its focused test is untracked. Readiness still uses different rules. | **Fulfillment owner:** share strict release-evidence rules and add an offline failed-response readiness case. The separate verifier does not remove the earlier saved-state inconsistency. |
| Complete item matching is not established | Readiness receives an expected buyer address, but no expected order-item/SKU/quantity list. It detects explicit item failures rather than proving every saved order line has a matching provider line. | **Fulfillment owner, with the checkout snapshot owner:** test missing, extra and changed item lines against the existing canonical snapshot. Reuse trusted saved order data; keep this separate from the fresh-checkout option audit. |
| Missing age evidence passes the age gate | `productionReadiness.ts:459–462` uses age zero when both provider dates are missing or invalid. The seven-day rule therefore has no age evidence in that case. | **Fulfillment owner:** add missing/invalid-date fixtures and define the blocked/manual-review result before treating the age check as passed. No new release window was selected here. |
| Retry and escalation rules are incomplete | The worker's `!readinessCheck.ok` branch does not use its `retryable` flag. General pending checks return to `payment_saved`; the scanner's minimum row age is not a per-order readiness attempt limit or increasing delay. A continuing address `pending` result also bypasses the five-minute still-invalid correction grace. The scanner already queues generic recovery alerts; the worker's unexpected-error catch saves error state and throws without its own failure-specific admin outbox entry. | **Fulfillment/recovery owner:** complete the shared retry/stop/escalation rules. Preserve existing indexing, correction-grace and email limits and the scanner's alerts. Its uncommitted eligibility changes add no general readiness retry ceiling. Do not build another scheduler or sender. |
| Mismatch intervention differs from the guide | The customer notice/form supports one invalid-US correction attempt. `customerAddressCorrection.ts:22–23` and its tests exclude provider/ledger mismatch; that currently goes to admin attention. The policy table above also promises customer action for mismatch. | **Fulfillment/recovery owner:** resolve the intended mismatch action and recipient before extending the existing flow. Preserve current country coverage and access rules; this review does not authorize a broader correction form. |
| Corrected-receipt paths differ | Customer correction requires and retains the old receipt; the worker generates only a missing receipt. Admin correction refreshes the effective-address receipt. | **Fulfillment/receipt owner:** settle which address the customer receipt should display, then add a narrow refresh checkpoint if needed without replaying payment or Django stages. |
| Admin permission wording needs agreement | The correction sequence above names a master admin, while ordinary correction uses `shop.recovery.run`; master step-up is used for invalid-address/manual-release exceptions and local production access. | **Fulfillment/recovery owner:** reconcile the existing permission contract before changing roles. This source review neither broadens nor tightens access. |

The reviewed readiness tests cover explicit product failures, artwork exemptions
and missing artwork, address normalization/read-back, safe correction retry, invalid-US notice
eligibility, mismatch exclusion, five-minute grace, older-order release and push configuration.
No searched cases establish failed/missing item or attention reply guards, complete item comparison,
missing-date age handling or a general readiness attempt limit. Those remain source/coverage findings,
not results from the nine timeline tests. None of these remaining P0.6 gaps was closed by the two
reviewed Ops commits.

**Admin address feedback — completed locally**

The [feedback helper](../src/lib/merchizeFulfillmentOps/addressCorrectionFeedback.ts) now keeps a saved
address correction separate from production readiness. A failed or missing check returns a warning:
the correction and receipt were updated, but readiness could not be confirmed. It points to the
existing **Refresh Merchize state** action. Only a successful, ready result says readiness passed;
it does not claim production release. Initial-import feedback and blocked-order reasons remain.
Permissions, correction/receipt processing and release rules are unchanged.

All seven [offline regression tests](../src/lib/merchizeFulfillmentOps/fulfillmentFundingLifecycle.test.ts)
passed, including the real form's warning message, closing and refresh behavior with a mocked server
action, captured toast calls and blocked network access. TypeScript, scoped ESLint and formatting checks passed.
The test is included in `test:checkout`. Vale/Harper copy review flagged only the correct name
“Merchize”; its spelling was retained. These checks did not verify the live screen. The admin action
was not submitted: it would change provider and saved order data. This local fix does not clear
deployed acceptance.

**Ownership and next pass**

The fulfillment chat owns the provider adapter, readiness/push rules, provider-side address recovery
and its separate launch mapping/artwork audit. This review did not repeat that option audit or its
reported unresolved-option count. Saved-attempt reuse remains with the checkout/fulfillment owners,
rather than being folded into this P0.6 pass.

Subsequent commit `182b37d6` adds an availability check before resuming an unpaid checkout through
`requireSavedCheckoutAvailability`. That owner's committed fix is not an outstanding P0.6 task.
The newer checkout-resume commit `f40495ed` is also separate from the remaining readiness work.
Deployed behavior was not checked.

The smallest next implementation batch is offline coverage and narrow guards for failed/missing
readiness evidence, consistent release verification and missing dates, owned by the fulfillment
chat. Retry/escalation and correction/receipt decisions follow within that owner's existing work.
The user authorized this chat's feedback fix separately from the earlier guide-only source review.
**Merchize fulfillment Ops -Core** confirmed the shared-file boundary: this chat owns the feedback
helper/test, its `test:checkout` entry, and only the import/final response in
`savePaidOrderFulfillmentAddressOverrideAction`. The remaining Ops-owned findings were forwarded to
that chat for offline code, tests and guide work. This follow-up reviewed its completed commits and
updated the release, transfer and tracking guides only. Ops code and its already-dirty guide were
left untouched. Do not start another readiness implementation here. No emails, orders, provider
actions or migrations are authorized.

P0.6 remains open. P0.2 deployed E2E, live P0.4, full P0.5, native accessibility and full browser
receipt download checks remain pending. Optional long-lived viewing links, broad search and bulk
enquiries remain deferred. Completing this static trace does not clear any live release gate.

### P0.7 Make push policy fail closed

The existing guards already refuse automatic push for missing/blank/false settings and reject
invalid values. Assess the remaining acceptance contract before changing that implementation;
missing settings are currently recorded as disabled rather than a distinct configuration error.
The target contract for `MERCHIZE_FULFILLMENT_PUSH_ENABLED` remains:

- `true`: eligible orders may push.
- `false`: registration/readiness may run, push is paused, admin is notified.
- missing/blank/invalid: configuration error; do not push.

Production deploy must set the value explicitly. A manual override requires:

- master-admin step-up;
- reason;
- visible data-target badge;
- exact order reference;
- re-run of all current readiness checks;
- audit record;
- push acknowledgement and independent read-back verification.

### P0.8 Complete customer and admin notifications

Customer milestones:

| Milestone               | Trigger                                                   | Dedupe key                                           |
| ----------------------- | --------------------------------------------------------- | ---------------------------------------------------- |
| Payment received        | Reconciled successful capture                             | `payment_received:{orderToken}`                      |
| Address action required | Durable customer-action blocker                           | `address_action:{orderToken}:{blockerVersion}`       |
| Preparing               | Push independently verified                               | `preparing:{orderToken}`                             |
| Tracking available      | First usable package tracking number/URL                  | `tracking:{orderToken}:{packageId}:{trackingNumber}` |
| Shipped                 | First durable shipped transition per package/order policy | `shipped:{orderToken}:{packageId}`                   |
| Delivered               | Durable delivered transition                              | `delivered:{orderToken}`                             |

Rules:

- A tracking refresh with no new customer-visible milestone does not enqueue email.
- Multi-package orders may send one tracking message per package, but one order must not send
  repeated identical shipment notices.
- Failed email remains in outbox with bounded retry and manual resend.
- Customer action email links to the secure confirmation/correction capability, not admin.
- Payment received can be sent before provider push; preparing only after verified push.

Admin notifications:

- money mismatch or uncertain capture;
- receipt/Django stage failure after payment;
- explicit address blocker or provider read-back mismatch;
- product/template/artwork/attention blocker;
- age/manual-release gate;
- push disabled;
- ambiguous or failed push verification;
- repeated lifecycle sync failure;
- customer email retry exhaustion;
- scanner/outbox heartbeat stale.

#### Offline message and link review — 2026-11-25

Status: **bounded review complete; P0.8 implementation and live acceptance remain open**.
Reviewed order received, address action, production, tracking available, shipment and delivery.
The source checkpoint is `c80cd2a3` plus Ops's working edits. Only the tracking-ready text is new
in the reviewed [templates](../src/lib/shop/email/templates.ts); the other five builders already
exist in HEAD. The expanded [fake-data fixtures](../src/lib/shop/email/fixtures.ts) are also
uncommitted. Ops code, templates, sending functions and its working guide were left untouched.

The existing [preview script](../scripts/preview-shop-emails.ts) generated local HTML/plain-text
examples from a frozen copy of those files, using `.example.test` origins. Six messages passed
24 Chromium checks: 320/600px, with images and in the generated no-image version. Headings,
paragraphs, branding and fallback links remained readable with no horizontal overflow. All six
order buttons were keyboard-focusable, with measured text contrast of **4.74:1**. Screenshots at
both widths were inspected. This is browser-preview evidence, not Gmail/Outlook, screen-reader or
live email acceptance.

Six pure link checks also confirmed the configured fake shop origin, literal encoded order token,
fixed `view=details` query and no URL fragment or embedded credentials. HTML buttons, fallback
links and plain text used the same customer confirmation destination. No link was followed to the
application. Vale/Harper review flagged only “production” across the production heading/body
boundary; the repetition was intentional. Existing verification, preparing-email, escaping and
receipt-pending fixes were preserved rather than reopened or counted as new work.

**What the messages get right**

- Order/payment received does not claim production release. Address action says not to pay again,
  requires verified access and warns against replying with an address.
- Tracking available does not mean the carrier has the package. Shipment says “at least part” of
  the order; the delivery producer requires matching completed order/package evidence.
- Links contain the local order reference and viewing mode, not payment/provider IDs, storage
  URLs, access credentials or authority to change an order. The destination's access checks and
  separate correction POST remain in place; this was checked in source, not through live requests.

**Remaining gaps and smallest follow-ups**

| Finding | Evidence and limit | Owner and next step |
| --- | --- | --- |
| Same-event messages are hard to distinguish across orders | All six message cases produced identical subjects for two different fake orders. No labelled local order reference appears outside the raw URL. Preparing already has a support-reference field and is separate completed work. | **Message owner, after coordinating the shared template file with Ops:** add a readable local order reference to these messages and a useful subject distinction. Use fake orders with a shared prefix in focused checks; never substitute provider/payment IDs. |
| Missing references are not rejected by these builders | All six message cases accepted empty and whitespace references in 12 pure probes. Trusted callers currently use ledger order tokens; this is a missing boundary/coverage case, not proof that a broken email was sent. | **Message owner:** add a small shared nonempty-reference guard and focused cases alongside the reference-display change. Preserve literal encoding and the fixed query. |
| Guest tracking promise and destination do not line up directly | Tracking/shipment messages link to confirmation and promise tracking details. The [status route](../src/app/api/paypal/tx-ledger/payments/[orderToken]/status/route.ts) includes package details only for account ownership, and the [confirmation page](../src/app/shop/checkout/confirmation/[orderToken]/page.tsx) gates tracking/history actions the same way. A verified guest must separately find Order desk and verify there. | **Confirmation/tracking owner with Ops:** make the existing protected tracking route discoverable from this journey, or align the message/link with that route. Preserve separate access verification; do not share grants or create another opening page. Security is intact; this is a navigation/copy gap. |
| A queued lifecycle message can become stale before dispatch | The [producer](../src/lib/merchizeFulfillmentOps/notifyMerchizeLifecycle.ts) checks current saved milestones, release, holds and cancellation. The [sender](../src/lib/paypal/txLedger/customerNotificationOutbox.ts) rechecks payment, recipient and ledger completion, but not current lifecycle/hold/cancellation/package evidence. Address notices already have their own correction-state recheck. Neither function was invoked. | **Ops:** add focused delayed-send/state-change cases and decide which stale notices to suppress using saved evidence. Preserve existing claims, uncertain-delivery protection and retry limits; do not add provider reads to email links. |
| “Order received” does not yet cover capture alone | Its [worker enqueue](../src/lib/paypal/txLedger/runPaidFulfillmentProcessing.ts) happens after an accepted Django fulfillment handoff. A captured order stalled earlier can lack this notice. The wording is accurate when sent, but the P0.8 capture-trigger requirement is still open. | **Payment/notification owner with Ops:** review the existing capture checkpoint and durable notification entry before adding the missing coverage. Do not build a second sender or replay payment/handoff work. |
| Address button could name the task more clearly | The body explains correction and verification, while the button says **View your order**. | **Optional wording follow-up:** consider **Review delivery address**, keeping the same protected destination and verification. This is polish, not a release-safety finding. |

The smallest later code batch is the coordinated local-reference display and missing-reference
guard, with offline checks. The guest journey belongs with the confirmation/tracking owner;
send-time eligibility and capture-stage coverage stay with Ops and the payment owner. This review
does not complete the wider notification-trigger, per-package deduplication, retry or scheduling
audit. No new sender, scheduler, viewing grant or schema change is proposed. No emails, orders,
provider actions or migrations were performed; P0.2 deployed E2E and P0.6 live acceptance stay open.

### P0.9 Harden scheduled processing and request budgets

The existing authenticated scheduled route remains the orchestrator for:

- stuck post-payment recovery;
- post-push lifecycle reconciliation;
- bounded customer/admin outbox dispatch;
- scheduler heartbeat.

Add:

- one persisted run row with start, finish, target, counts, status, and redacted error;
- overlap prevention;
- per-stage retry and maximum attempt policy;
- one global pending-outbox batch, not only per-order incidental sends;
- admin health summary showing last success and last failure.

Provider request policy:

- use batch endpoints whenever contract-tested;
- do not fetch tickets/history on every healthy scan;
- do not refetch immutable canonical detail after the order is terminal;
- use increasing intervals as the order ages;
- stop normal polling at delivered/cancelled terminal state;
- allow an explicit admin refresh without changing the normal schedule.

### P0.10 Add the customer lifecycle projection

Persist and expose normalized state:

- payment received;
- provider order registered;
- action required;
- preparing;
- in production;
- shipment started;
- tracking available;
- delivered;
- cancelled/refunded where applicable.

The customer page should show:

- support reference;
- paid total/currency;
- receipt;
- current plain-language state;
- last meaningful update;
- package tracking when available;
- required customer action;
- no raw provider ids or internal error codes.

---

## 7. Merchize Synchronous Endpoint Plan

Use the server-only adapter and `X-API-KEY` for routes already proven to accept the stable API key.
Never expose the key to the browser. Contract-test each route against a non-customer fixture before
making it an automatic production dependency.

### Official external-order endpoints

| Stage                | Method and endpoint                                | Use                                                                    | Normal cadence                            |
| -------------------- | -------------------------------------------------- | ---------------------------------------------------------------------- | ----------------------------------------- |
| Import catalog order | `POST /order/external/orders/catalog`              | Register the accepted Django/provider order when this path owns import | Once/idempotent                           |
| Canonical detail     | `GET /order/external/orders/order-detail`          | External-number lookup and detail                                      | Registration/readiness, then exceptions   |
| Batch detail         | `POST /order/external/orders/list-orders-detail`   | Reconcile multiple rows                                                | Batch scanner                             |
| Push                 | `POST /order/external/orders/push`                 | Release one ready order                                                | Once, then verify                         |
| Hold/resume          | `POST /order/external/orders/update-order-status`  | Guarded admin provider control                                         | Manual only for alpha                     |
| Cancel               | `POST /order/external/orders/cancel`               | Provider cancellation                                                  | Deferred, not an automatic alpha action   |
| Progress             | `GET /order/external/orders/order-progress`        | Production and delivery milestones                                     | State-aware polling                       |
| Batch progress       | `POST /order/external/orders/list-orders-progress` | Efficient lifecycle polling                                            | Preferred after contract test             |
| Tracking             | `GET /order/external/orders/tracking`              | Package/tracking snapshot                                              | After shipment-related progress           |
| Batch tracking       | `POST /order/external/orders/list-orders-tracking` | Efficient tracking refresh                                             | Preferred for shipping rows               |
| Invoice              | `GET /order/external/orders/order-invoice`         | Fulfillment cost/payment snapshot                                      | After push and when invoice should mature |
| Batch invoice        | `POST /order/external/orders/list-orders-invoice`  | Efficient cost reconciliation                                          | Periodic/admin                            |
| Tickets              | `POST /order/external/orders/list-orders-ticket`   | Issue/support evidence                                                 | Exception/admin refresh                   |
| Artwork-set import   | `POST /order/import/artworks`                      | Orders explicitly created from artwork sets                            | Only for that order type                  |

Identifier preference:

1. use provider `code` when known;
2. otherwise use `external_number = merchizeExternalOrderNumber`;
3. include `identifier` only when required to disambiguate duplicate external numbers.

The documented batch progress response appears inconsistent with its request description. Do not
depend on it in production until a fixture contract test proves its actual shape. Fall back to the
single-order progress endpoint when the batch response is ambiguous.

### Address and diagnostic routes

The following provider dashboard routes are already represented in the adapter but are not all part
of the public external-order documentation:

| Method and endpoint                                            | Purpose                                               |
| -------------------------------------------------------------- | ----------------------------------------------------- |
| `GET /order/orders/{merchizeOrderId}`                          | In-depth order, validation status, and provider flags |
| `GET /order/orders/{merchizeOrderId}/buyerdetails`             | Exact stored buyer-detail read-back                   |
| `POST /order/orders/{merchizeOrderId}/buyerdetails`            | Correct address/contact in Merchize                   |
| `GET /order/orders/{merchizeOrderId}/address-suggestion`       | Provider suggestion evidence                          |
| `POST /order/orders/{merchizeOrderId}/mark-valid-address`      | Master-admin address override                         |
| `GET /order/orders/{merchizeOrderId}/histories`                | Provider history evidence                             |
| `GET /order/get-order-progress/{merchizeOrderId}`              | Dashboard progress detail                             |
| `GET /order/orders/{merchizeOrderId}/require-attention`        | Provider attention evidence                           |
| `GET /order/orders/{merchizeOrderId}/send-to-fulfillment-date` | Age/manual-release evidence                           |

Policy:

- server-only;
- API-key authentication only after explicit contract proof;
- redact request/response logging;
- no automatic worker around a route that requires dashboard/session auth;
- address mutation requires read-back;
- mark-valid is master-admin only;
- internal endpoint failure cannot be reinterpreted as a valid address.

### State-aware polling profiles

| Provider state                     | Calls                                                    |
| ---------------------------------- | -------------------------------------------------------- |
| Registered, pre-push               | Detail/readiness only                                    |
| Push verified, awaiting production | Batch progress; invoice only when due                    |
| In production                      | Batch progress; tracking only after shipment signal      |
| Shipment started                   | Tracking at a bounded interval; progress less frequently |
| Delivered                          | One terminal reconciliation, then stop                   |
| Attention/exception                | Detail plus targeted ticket/history/attention evidence   |

---

## 8. P1 Merchize Webhook Plan

Merchize webhooks are not required for the minimum synchronous alpha. They are an acceleration and
reconciliation layer after P0 is stable.

The current integration UI exposes registration, simulator, delivery logs, enable/disable, endpoint,
event selection, and a separate secret-key control. No registered webhook rows were visible during
the 2026-07-27 inspection. Secret values were not read or copied.

Documented event types:

1. `ORDER.CREATED`
2. `ORDER.CHANGED.TRACKING`
3. `ORDER.CHANGED.SHIPMENT`
4. `ORDER.CHANGED.PROGRESS`
5. `ORDER.CHANGED.PROGRESS_STATUS`
6. `ORDER.PAYMENT.TRANSACTION_FEE`
7. `ORDER.PAYMENT.FULFILLMENT_COST`
8. `ORDER.PAYMENT.FULFILLMENT_COST_PAID`
9. `ORDER.PAYMENT.REFUND`
10. `ORDER.PAYMENT.SURCHARGE`
11. `ORDER.ISSUE.UPDATED`
12. `ORDER.INVALID.ADDRESS`
13. `ORDER.IMPORTER.ERROR`

The registration UI showed 12 selectable events and did not visibly include
`ORDER.CHANGED.PROGRESS_STATUS`. Treat that mismatch as a provider contract question, not an
invented event subscription.

P1 implementation:

1. Manually register one stable HTTPS endpoint in the Merchize integration UI.
2. Store the provider secret server-side.
3. Verify the raw request before JSON normalization.
4. Persist an immutable delivery with provider event id/hash, event type, received time, signature
   status, correlation result, and redacted processing result.
5. ACK duplicates idempotently.
6. Correlate using provider order id/code and external number; never guess by customer PII.
7. Project the event into the same normalized milestone tables used by polling.
8. Enqueue outbox rows from the normalized milestone, never directly from the HTTP handler.
9. Keep polling as gap repair for missed, delayed, unsupported, or malformed webhook deliveries.
10. Add simulator fixtures with fake PII only.

Priority subscriptions:

- `ORDER.INVALID.ADDRESS`
- `ORDER.IMPORTER.ERROR`
- `ORDER.ISSUE.UPDATED`
- `ORDER.CHANGED.PROGRESS`
- `ORDER.CHANGED.SHIPMENT`
- `ORDER.CHANGED.TRACKING`
- `ORDER.CREATED`

Payment/cost events are admin reconciliation signals. They do not change PayPal payment truth.

---

## 9. Data Changes Required

Exact model ownership should follow the existing database boundaries, but the release needs these
durable concepts:

### Signup and alpha disclosure

No new user/account or alpha-enrollment data model is required. Ordinary successful signup is
implicitly considered waitlist participation for rollout purposes. The signup and shop-home notices
are static informational UI and do not create acknowledgement or preference state.

### PayPal TX ledger

- immutable canonical server order snapshot and hash;
- captured amount/currency reconciliation result;
- checkout policy version and acknowledgement;
- address/selection fingerprint;
- order-view capability version/revocation state;
- original payment email remains immutable;
- verified `fulfillmentContactEmailOverride` remains separate.

### Merchize Fulfillment Ops

- normalized provider order/item snapshots;
- address validation scope/status and exact read-back result;
- production gate evidence;
- push acknowledgement and independent verification;
- package progress/tracking;
- invoice/cost snapshots;
- issue/ticket summaries;
- next scheduled sync time and terminal state.

### Admin Ops or generic job ledger

- scheduled-run heartbeat;
- outbox-dispatch run;
- admin mutation audit;
- alert recipient configuration and delivery history.

Do not add cross-database foreign keys. Use indexed correlation keys:

- `orderToken`;
- `djangoPaymentSaveCustomId`;
- `merchizeExternalOrderNumber`;
- `merchizeOrderId`;
- PayPal order/capture ids where applicable.

---

## 10. Admin Alpha Operations

The paid-order recovery detail should answer, without loading raw JSON by default:

- Is payment captured and reconciled?
- Is receipt durable?
- Is Django payment save complete?
- Was the Django fulfillment handoff accepted?
- Was the provider order found?
- Does provider address exactly match the effective ledger address?
- Is validation `valid`, explicit invalid, pending, or non-US/not validated?
- Are products/template mappings ready?
- Is standalone artwork actually required for this order type?
- Is provider attention present?
- Is the order past the automatic-release age?
- Was push acknowledged and independently verified?
- What customer/admin notifications were enqueued, sent, failed, resent, or suppressed?
- What is the safe next action?

High-risk controls:

- correct address/contact;
- mark address valid;
- release an age-gated order;
- override push-disabled configuration;
- hold/resume;
- future cancel/refund.

All require reason capture, audit, target display, and appropriate step-up. Master-only actions cannot
be delegated merely by showing the button to another admin.

Add operational views for:

- scanner and outbox heartbeat;
- pending customer action;
- pending admin action;
- repeated provider sync failures;
- tracking email failures;
- production data accessed from non-production runtime.

---

## 11. Customer Policy And Copy Requirements

Create real linked pages for:

- Terms of Use;
- Privacy and Security;
- Refund/Returns and Made-to-Order Policy;
- Shipping and POD Policy;
- Payment Protection.

The terms, refund, and shipping pages should explain:

- made-to-order production begins quickly;
- customer-selected size, color, design, quantity, and delivery address must be reviewed;
- buyer-error returns/reships may not be available;
- address changes may become impossible after production;
- international recipients may owe import duties where not prepaid;
- supported destinations can change;
- defective, damaged, misdescribed, or incorrectly fulfilled orders retain applicable remedies;
- nothing in the policy removes non-waivable consumer rights.

Privacy should explain only data handling, including payment/provider sharing, operational email,
retention, and order-access links. Do not place return exclusions in the privacy policy.

Before release, policy copy should receive jurisdiction-aware review. This guide is an engineering
contract, not legal advice.

Provider references:

- [Merchize US address validation](https://merchize.com/helpdesk/verify-us-shipping-address/)
- [Merchize shipping countries](https://merchize.com/helpdesk/shipping-countries/)
- [Merchize API documents](https://seller.merchize.com/a/api-documents)

---

## 12. Environment Contract

Do not store values in this guide. Required names are grouped by ownership.

### Release and origins

```bash
NEXT_PUBLIC_SITE_URL=
NEXT_PUBLIC_SHOP_SITE_URL=
```

### Shop Ops target

```bash
SHOP_OPS_DATA_TARGET=prod
SHOP_OPS_ALLOW_LOCAL_PRODUCTION_MUTATIONS=false
```

### PayPal

```bash
PAYPAL_PAYMENT_MODE=live
PAYPAL_TX_LEDGER_ENABLE_CAPTURE_ROUTE_RUNNER=true
PAYPAL_TX_LEDGER_RECOVERY_SCANNER_ENABLED=true
PAYPAL_TX_LEDGER_RECOVERY_SCANNER_MIN_AGE_MINUTES=
PAYPAL_TX_LEDGER_RECOVERY_SCANNER_BATCH_SIZE=
PAYPAL_TX_LEDGER_RECOVERY_SCANNER_SECRET=
PAYPAL_WEBHOOK_SIGNATURE_VERIFICATION=required
```

Use the existing mode-specific PayPal credentials and webhook ids. Never put server secrets in
`NEXT_PUBLIC_*`.

### Merchize

```bash
MERCHIZE_API_KEY=
MERCHIZE_BASE_URL=
MERCHIZE_STORE_ID=
MERCHIZE_FULFILLMENT_PUSH_ENABLED=true
```

`MERCHIZE_ACCESS_TOKEN`/`MERCHIZE_TOKEN` are not the preferred automatic-worker credential when the
stable API key supports the required endpoint.

### Databases

```bash
PAYPAL_TX_LEDGER_NEON_POOLED_DB_STRING=
MERCHIZE_FULFILLMENT_OPS_NEON_POOLED_DB_STRING=
```

Keep dev equivalents in development only. Admin Ops configuration remains in its existing section.

### Mail

```bash
CODEX_PRIMARY_MAIL_AGENT_TOKEN=
ORDER_RECOVERY_ADMIN_EMAILS=
```

The database recipient groups remain authoritative; `ORDER_RECOVERY_ADMIN_EMAILS` is bootstrap or
emergency fallback only.

---

## 13. E2E Acceptance Program

### Stage A: automated and provider-fixture tests

Required tests:

- canonical price/cart mismatch rejection;
- stale `all-variants` membership absent from the current product line cannot be added to cart or
  reach PayPal;
- exact `Product`-option/current-line mapping, ambiguity rejection, no-Product exact current-catalog
  SKU membership, and incomplete-catalog fail-closed behavior;
- storefront and supplier SKUs remain distinct through snapshot, receipt, and fulfillment mapping;
- confirmed catalog drift creates one per-variant incident with retained actionable evidence;
- provider timeouts/outages and incomplete or otherwise unverified reads fail closed, remain
  aggregate, and do not create a per-variant incident or notification flood;
- confirmed incidents accumulate in the detailed Storefront Data Health queue without creating a
  PayPal notification-outbox row or catalog email;
- published audit sets above 100 products are globally deduped/sorted, scanned in sequential chunks
  of at most 100 without multiplying the four-worker limit, and return aggregate counts, results,
  and product errors for every chunk;
- amount/currency capture reconciliation;
- preservation of the existing supported-currency behavior;
- no tax amount or tax line in PayPal purchase units;
- accepted Django informational `201`;
- duplicate Django/provider registration;
- provider indexing lag;
- lease collision and repeated trigger;
- push disabled;
- US valid, US invalid, pending, non-US other, and provider address mismatch;
- template SKU order without standalone artwork;
- artwork-set order with missing required artwork;
- age/manual-release gate;
- ambiguous push and read-back verification;
- outbox dedupe, retry, manual resend, and exhaustion;
- guest capability expiry/rotation and authenticated ownership;
- batch endpoint malformed response and per-order fallback;
- terminal lifecycle polling stop.

### Stage B: local UI with dev ledgers

1. Use `SHOP_OPS_DATA_TARGET=dev`.
2. Keep live PayPal credentials and production provider mutations unavailable. Verify Django and
   Merchize fixture/staging targets as well as the ledger and PayPal mode. Push disabled only pauses
   production release; it does not prevent initial provider order creation by webhook/scanner work.
3. Complete the ordinary signup and OTP flow unchanged; verify the signup and shop-home alpha
   notices without expecting a separate enrollment or acknowledgement row.
4. With a controlled, confirmed stale-variant fixture, verify public add-to-cart is disabled/prevented,
   an injected cart row remains visible/removable, confirmed-unavailable increments are disabled,
   and unavailable/unverified rows cannot check out. Offline cart saves remain possible. Verify no
   PayPal intent is created, and repeated observations update one actionable catalog-data-health
   incident.
5. Simulate the 15-second compatibility timeout and transient/incomplete provider evidence. Verify
   each entry point fails closed as `unverified`, no per-variant incident flood is created, and
   confirmed incidents accumulate only in the Storefront Data Health queue without PayPal-outbox or
   catalog-email side effects.
6. Exercise checkout acknowledgement and the existing shipping-validation behavior. Do not expect
   P0.2 to introduce new destination rules or PayPal tax charging.
7. Use PayPal sandbox for payment paths. With live downstream targets, limit smoke tests to order
   creation; authorization/capture and recovery require controlled downstream fixtures or staging.
8. Verify confirmation access on the same device, a private window, and a second device/email link.
9. Simulate each blocker and confirm customer/admin copy and outbox rows.
10. Run cron dry-run, then a controlled dev scan.
11. Verify admin evidence and audit entries.

### Stage C: deployed sandbox

1. Use a stable HTTPS deployment with sandbox PayPal mode.
2. Use production-shaped infrastructure but development ledgers and controlled Django/Merchize
   fixtures or staging. Confirm every automatic runner's target before capture.
3. Verify PayPal webhook signature and duplicate delivery behavior.
4. Close the browser immediately after capture and verify the scanner completes the order.
5. Disable the capture-route runner for one test and prove webhook/scanner recovery.
6. Turn off the local tunnel; the stable deployed listener remains the intended target.

### Stage D: controlled live-provider canary with push disabled

1. Target production ledgers from the production deployment.
2. Set `MERCHIZE_FULFILLMENT_PUSH_ENABLED=false`.
3. Use a real, deliverable address and the lowest-risk validated product.
4. Complete one real payment with an approved, explicit budget.
5. Verify capture, amount, receipt, Django save, accepted handoff, provider registration, lookup,
   readiness, paused push, admin alert, and customer payment email.
6. Confirm the customer page says payment received/order under review, not fulfilled.
7. Correct any evidence before using the master-admin release.
8. Re-run readiness, release once, verify push by read-back, and verify preparing email.

This stage prevents unintended provider production while validating real payment. It does not make a
live transaction literally cost-free; use an owner-approved canary budget.

### Stage E: final live happy paths

Run:

1. one US address that Merchize marks `valid`;
2. one supported non-US address expected to return `other`/`others`;
3. one controlled US invalid-address flow that pauses before push and is corrected;
4. one guest cross-device confirmation flow;
5. one authenticated order-history/confirmation flow;
6. one customer email retry/resend test;
7. one lifecycle run through tracking, shipped, and delivered using either the canary order or a
   production-safe provider fixture.

For every run, reconcile:

- one PayPal capture;
- one immutable server snapshot;
- one receipt version for the effective order;
- one accepted Django payment/handoff checkpoint;
- one provider order;
- at most one verified push;
- expected notification dedupe keys;
- no PII in logs;
- correct dev/prod target in audit.

---

## 14. Release Gates

### P0 code gates

Keep gates unchecked until the relevant repository, migration, sandbox, and E2E verification has
actually completed. P0.2 implementation presence alone does not mark a release gate passed.

- [ ] Ordinary signup/OTP/login behavior remains intact and the two lightweight alpha notices render
      without blocking authentication.
- [ ] Canonical server snapshot owns PayPal amount/line items. Local repository verification passed;
      current automated/build checks and sandbox creation smoke passed. Full deployed sandbox/E2E
      remains pending and order creation is stopped by user direction. All 13 PayPal migrations are
      up to date in development and production as of 2026-10-27.
- [ ] Authorization or capture amount/currency mismatch blocks fulfillment. Local repository
      verification passed; deployed sandbox/E2E verification remains pending.
- [ ] Existing supported-currency behavior remains intact; alpha is not restricted to USD.
      The shared preview/canonical rounding correction passed offline verification; deployed
      sandbox/E2E verification remains pending.
- [ ] PayPal purchase units contain no tax amount or tax line, and the order is not represented as
      having collected tax. Local automated/build verification passed; deployed sandbox/E2E
      verification remains pending.
- [ ] Missing supplier SKU/current mapping or an unsafe shipping fallback cannot enter checkout or
      authorize payment, without redefining destination policy. Local correction and verification
      passed; deployed sandbox/E2E verification remains pending.
- [ ] Product/variant availability and resolver budgets prevent unavailable inventory or an
      unbounded public selector request from entering the cart or reaching PayPal/provider work.
      The caller cancellation/stream-deadline correction passed offline verification; deployed
      sandbox/E2E verification remains pending.
- [ ] Recovery surfaces show actual captured money as paid, keep canonical total as expected order
      value, and disable mutations on a full-chain mismatch. Local automated/build verification
      passed; deployed sandbox/E2E verification remains pending.
- [ ] Final address/selection acknowledgement persists.
- [ ] Confirmation requires ownership or a valid viewing capability.
- [ ] Push env is explicit and fail-closed.
- [ ] US/non-US readiness policy is covered by tests.
- [ ] Address correction reads back and revalidates before resume.
- [ ] Six customer milestones have durable dedupe/outbox behavior.
- [ ] Global pending outbox dispatch and heartbeat exist.
- [ ] Lifecycle polling is state-aware and terminal.
- [ ] Real policy routes replace footer placeholders.

### P0 operational gates

- [x] Dev and production migration histories were both up to date with all 13 migrations in
      read-only checks on 2026-10-27. No migration is authorized or needed for the offline correction.
- [ ] Production target badge and local mutation lock are verified.
- [ ] PayPal live signature verification is required.
- [ ] Provider API key is server-only.
- [ ] Admin recipients and customer sender are verified.
- [ ] Cron last-success alert is operational.
- [ ] No registered Merchize webhook is assumed for alpha correctness.
- [ ] Live canary budget and rollback/support owner are named.

### Exit decision

Public alpha can open only when every P0 gate passes. P1 webhooks may remain incomplete if polling,
heartbeats, notifications, and lifecycle reconciliation satisfy the acceptance program.

---

## 15. Explicitly Deferred

- automated Merchize webhook ingestion until P1;
- refunds, disputes, chargebacks, and automated cancellation;
- product replacement and arbitrary variant/artwork mutation;
- full Merchize dashboard parity;
- customer self-service mark-valid;
- bulk admin mark-valid as a routine non-US workflow;
- broad Django modernization;
- promotional email campaigns beyond alpha operational announcements;
- real-time SSE/pub-sub order updates until polling load proves the need.

---

## 16. Order History: Django Contract Review

Read-only review of the [live Swagger UI](http://5.78.101.86:8282/swagger) and its
[OpenAPI schema](http://5.78.101.86:8282/swagger?format=openapi), compared with the local checkout
code on 2026-10-27. No authenticated requests, order creation, payment, retry, or backend writes
were performed. Schema declarations do not prove the deployed database's retention or behavior.

### What the API supplies

The documented order operations are all POST: `/orders/intent`, `/orders/intent/resend-otp`,
`/orders/intent/verify`, `/orders/order-payment`, `/orders/process/{custom_id}`, and
`/orders/{id}/retry`. There is no documented customer order-list/detail GET, ownership filter,
or paginated order-history response. An undocumented backend capability remains possible.

| Stage              | Documented response                                                                                                               | Already retained locally                                                                                 |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| Intent             | UUID `id`, human `order_id`, OTP state, customer/address fields, timestamps                                                       | `PaypalIntent.djangoOrderIntentUuid`, `djangoOrderIntentOrderId`, proof/request JSON                     |
| Payment save       | UUID `id`, `custom_id`, nullable `user`, intent links, PayPal IDs, string amount, `payment_data`, payment status, timestamps      | `djangoPaymentSaveCustomId`, `djangoPaymentSaveResponsePayload`, original capture/authorization payloads |
| Processing         | UUID `id`, intent/payment links, provider identifiers, `processing_status`, request/response JSON, error, retry count, timestamps | `merchizeFulfillmentProcessingId`, fulfillment request/response payloads, provider ID/code fields        |
| Supplier follow-up | Merchize detail, progress, tracking, and operational history reads                                                                | Separate Fulfillment Ops rows correlated by `orderToken`, with per-operation sync timestamps             |

These are different identifiers. The PayPal purchase-unit `customId` is the local `orderToken`;
the payment save's returned `custom_id` addresses Django processing; `order_id` is the human
intent reference. The actual Merchize platform ID is resolved from the supplier's external-number
lookup, not assumed to be Django's processing UUID or a nested ID in its wrapped response.

The current ledger is already Prisma-backed PostgreSQL, separate from the storefront's local
SQLite catalog. `canonicalOrderSnapshot` preserves purchased titles, selected options, image,
quantity, seller/supplier identifiers, and decimal-string merchandise/shipping/total amounts.
A missing Django history GET therefore does not prevent history for purchases retained here.

### Implemented Read-Only Account History

1. Authenticate on the server and paginate ledger purchases by `userId === session.userID`.
   Include captured-but-unresolved purchases and completed/refunded purchases, not every abandoned
   intent. The supplied `(userId, createdAt, id)` index supports stable pagination; deploy its
   migration through the normal reviewed database release process, not during verification.
2. Render the saved canonical purchase details and verified capture evidence/receipt. Distinguish
   expected order value from actual captured money; never reconstruct old prices from today's catalog.
3. The account order-detail page reads saved Fulfillment Ops rows by the owned `orderToken`.
   These databases are separate. Missing enrichment must not hide a paid purchase. Listing pages
   do not issue per-order enrichment queries.
4. Return a customer-safe projection, not raw payment/provider JSON, with private/no-store caching.
   Keep read-only status/history access separate from payment authorization and ownership changes.
5. Show fulfillment status with its last progress/tracking sync time. Local ledger `completed`
   means the verified post-payment/fulfillment workflow completed, not that the parcel was delivered.
   Check split-package aggregation before presenting one overall delivery label.

Do not use `isCustomerProtectionVisible` as the history filter: it intentionally excludes resolved
purchases. Use ledger ownership, not submitted email or a possibly stale recovery projection.
Guest recovery/status access alone does not assign account ownership; retain the existing
authenticated, capability-checked claim flow and never silently claim by email match.

This uses no new database or order table. It will not recover purchases made outside
this storefront or lost ledger rows. All-null legacy snapshot envelopes may recover item names,
quantities, and unit prices from the original saved PayPal items, never today's catalog. Partially
populated or damaged canonical envelopes do not gain that fallback. Unavailable fields remain explicit.
Existing snapshots are not an immutable event-by-event timeline; that
would require a separate event/audit design. A successful upstream operation with a lost reply or
checkpoint needs reconciliation, not a blind POST replay. A history read must not restart payment
or fulfillment. History GETs make no supplier calls. No cron, `after()`, or lifecycle scheduler is
added; the separate, explicit tracking command below reads the supplier on request.

Routes and maintenance:

- `/shop/account-overview/order-history`: 20 records per page, keyset pagination by date and ID,
  and All Purchases/Refunds Recorded filters. No fabricated ongoing, delivered, or return counts.
- `/shop/account-overview/order-history/[orderToken]`: account-owned, read-only purchase details;
  no checkout-confirmation/cart cleanup or recovery mutations. Supplier shipment references retain
  their saved progress/tracking labels and sync time, not an invented whole-order delivery status.
- `/next-api/shop/account/orders/[orderToken]/receipt`: authenticated ownership check followed by
  a private/no-store redirect to a fresh 60-second R2 S3 download URL. It resolves only the owned
  row's known receipt object, not a caller-supplied URL, bucket, or key.
- `/next-api/shop/orders/[orderToken]/receipt`: the same download for the existing account-owner
  or verified guest checkout-access policy. Reading it does not claim the order or mint payment
  grants. Durable confirmation-page links can reverify access after old grants expire.
- `/admin/shop/paid-order-recovery/[orderToken]/receipt`: unlocked, scoped support/admin access,
  excluding viewer roles, with an admin audit entry. Keep this path under `/admin` so the admin
  session cookie is sent; do not widen that cookie's path.
- `src/lib/shop/orderHistory/`: server-authenticated data access and customer-safe projections.
  The client owner boundary hides prior results on logout/account switching. Account routes remain
  request-rendered and noindex; public shop/product/category ISR is unchanged.
- The header refresh reloads saved data only. "Check tracking" is an explicit owner-authorized
  same-origin POST to `/next-api/shop/account/orders/[orderToken]/tracking`; it never retries payment
  or fulfillment. It reserves one database-backed refresh per order per minute, across tabs and
  workers. It reads only external progress and tracking for at most five saved supplier references
  (normally one reference/two reads), never invoices, catalog creation, or production push.
- `/next-api/shop/account/orders/link`: a signed-in user can explicitly link one past guest order
  using its full reference and checkout email. Send-code does not query order existence. The OTP
  scope binds account, email, reference, and purpose; existing expiry, cooldown and attempt limits
  apply. Claim uses compare-and-set `userId: null` and cannot move an already owned purchase.
  It adds no checkout grant, cart cleanup, Django write, or payment/fulfillment action.
- `20261028000000_add_account_order_history_index`: index-only migration; no migration is applied
  as part of local verification. Regenerating the Prisma client is unnecessary for this index-only change.

Tracking adapters distinguish the parsed response snapshot (`merchizeTrackingPayload`) from its
lossy `deliveryStatus` summary. Only supported snapshot fields reach the customer projection.
All displayed packages must have explicit delivery evidence and verified package-count coverage
before saying the whole shipment is delivered. Unknown shapes stay unavailable; `fulfilled`,
tracking-number creation, internal progress `done`, and ledger `completed` do not prove delivery.
Carrier links are HTTPS and restricted to recognized tracking domains.

External progress/tracking snapshots carry a local `_nextFetchedAt` stamp, written with the
matching response. Internal-progress success no longer updates `lastProgressSyncAt`; failed reads
never refresh a displayed source's time. Legacy external-progress times without matching stamped
evidence show "Not yet checked" rather than presenting the old shared timestamp as trustworthy.
Paid dates come from completed capture timestamps; older missing dates say "Checkout started".

### Receipt Storage And Rollout

This pass reuses the existing R2 bucket, credentials, and objects. It does not provision storage,
copy historical files, change permissions, alter billing, or require a second bucket. Signing a
URL is a local operation; downloading still uses the existing storage service's normal GET.
New receipt filenames are opaque UUIDs without names/emails. Audited regeneration reuses an
existing opaque filename. New ledger links are protected application endpoints, not permanent
public PDF URLs; customer emails retain the protected order-reference page instead of an expiring
download. Native browser attachment downloads avoid CORS-dependent PDF buffering in checkout.

**Deployment prerequisite, not performed here:** the existing receipt bucket's public custom
domain and any `r2.dev` public access must be disabled (or otherwise protected) before claiming
that all PDFs are private. Signing cannot revoke an old public URL. Both exposure paths must be
reviewed, because they are independent. This access change needs the operator's approval and may
break historical direct PDF links; protected application links will continue to work with
credentials permitting `GetObject`. No paid WAF feature or new storage service is introduced.
See Cloudflare's [public bucket](https://developers.cloudflare.com/r2/buckets/public-buckets/)
and [presigned URL](https://developers.cloudflare.com/r2/api/s3/presigned-urls/) documentation.

Verify owner/foreign/anonymous access, staff scope and unlock expiry, the signed URL's 60-second
expiry, guest-code reuse across accounts/references, failed-source timestamps, concurrent refresh
deduplication, and partial-package delivery. Tests use isolated cookies, in-memory claims/storage,
and stubbed supplier/email calls; they do not create real orders, claims, uploads, or messages.
The localhost:3001 sandbox and its disabled processing switches are unchanged.

Verification checkpoint, 2026-10-27: 307 checkout/history tests and 126 storefront tests passed;
the 25 history checks cover package correlation/coverage, guest-code boundaries and claim races,
owner/guest receipt authorization, offline signing, and a mocked existing-bucket upload. Targeted
ESLint, diff checks, and workspace TypeScript passed after concurrent admin edits settled;
no unrelated admin files were changed by this pass. An isolated export of the staged commit also
passed 274 checkout/history tests, 126 storefront tests, and TypeScript using the installed
dependencies and existing ignored catalog Prisma client. The lower test count excludes other
unstaged checkout/Django work. The disposable export was removed after verification.
Earlier local saved-order desktop/mobile checks passed, but the last browser recheck remained
on loading skeletons with repeated aborted Suspense renders on the shared development server.
No restart or build was performed. No successful real tracking response was available in the
configured development data; carrier-shape acceptance remains unverified beyond supported fixture
shapes. No live email, supplier refresh, guest claim, receipt upload/download, or migration was run.

Run `yarn test:checkout`, `yarn test:storefront`, targeted ESLint, and TypeScript without a production
build. The account tests use isolated request cookies and mocked read-only storage/provider responses;
they create no payments, guest claims, or supplier orders. The receipt tests cover anonymous/foreign
accounts and reject unapproved redirect hosts. Check the signed-in local list, refund empty state,
order detail, long references, narrow screens, and the unchanged active cart in the in-app browser.

The signed-in local list, refund empty state, saved-data refresh, and detail page were verified
at desktop and 390px mobile width. Anonymous requests returned a private/no-store sign-in redirect
for history and a private/no-store 401 for receipts, without exposing purchase details. The index
migration remains unapplied. Regression tests stay in the checkout suite; no disposable demo routes
or temporary receipt/database fixtures are shipped with this feature.

### Implemented Payment-Save Validation

`paymentSaveResponse.ts` checks business success, documented success status, payment UUID, nonempty
custom ID, and `recipient_email` before returning a successful result. Recipient, account UUID,
intent UUID/reference, authorization, and PayPal references are checked when echoed. Supported
currency-bearing amount echoes are compared as decimal strings; other documented string formats
are not treated as capture evidence. Nullable/omitted echoes remain compatible. Unknown response fields are retained
server-side; legacy nested request keys such as `orderReceipient` are unchanged. The runner cannot
write `payment_saved` with a missing verified custom ID. Django's custom ID is not assumed to equal
the local token and is encoded as one path segment when passed to fulfillment processing.

Malformed JSON, a business-failure payload inside an HTTP success, missing identifiers, and
mismatched references fail closed. Tests exercise the real action with stubbed API responses;
no live payment POST or supplier order is created. A 409 is not treated as success.

### Django Handoff Review Holds

Both payment save and initial fulfillment processing now reserve a durable `_nextDjangoAttempt`
marker in their existing ledger response JSON before dispatch. This is Next.js-only metadata,
not an upstream field, new table, or migration. The latest attempt records its ID, operation,
start/finish time, outcome, failure code, and available HTTP status. Successful response evidence
and its checkpoint identifier are committed together under the existing processing lease.

- A crash, lost reply, failed checkpoint, 409, server failure, malformed response, or conflicting
  identity requires review. A fresh worker cannot replay that POST through capture, webhook,
  scanner, reconciliation, admin resume, or fulfillment-only retry. Capture is never repeated.
- Preparation failures are `not_sent`. Explicit JSON validation/auth/rate-limit rejections are
  distinguished from unknown outcomes; correcting them may permit another attempt. A business
  failure inside HTTP success is not proof that the upstream operation had no side effects.
- Fulfillment replies require a valid processing UUID, payment custom ID, supported status, and
  matching echoed intent references before becoming checkpoints. Existing accepted informational
  `201` replies remain supported. An uncertain success-shaped reply cannot become provider-sync
  evidence just because it contains `success: true`.
- Recovery projections disable POST retry controls while an outcome needs review. The runner
  independently enforces the same hold; stale UI or a direct admin action cannot bypass it.
  Known legacy Django-stage errors without a durable checkpoint are also held conservatively.
- Transport sends one POST with no-store caching, no redirect following, a 30-second timeout,
  and a 256 KiB response limit. It adds no retries, cron, `after()`, or storefront cache changes.

Review means independently matching the existing Django record and its identifiers before any
audited ledger repair. There is no "ignore hold" button and no automatic 409-to-success shortcut.
Without a Django lookup/idempotency contract, Next.js cannot automatically prove whether an
uncertain write committed. Historical attempts that never left evidence cannot be reconstructed.
Do not clear markers, invent custom IDs, replay processing, or recapture to make the UI green.
No automatic reconciliation or new repair endpoint is provided. Deploy the guarded runner to all
processing workers together; older runners do not enforce these markers and must not run alongside
the new version or be restored while unresolved attempts remain.

The [paid fulfillment and Django handoff suite](../src/lib/paypal/txLedger/djangoHandoff.test.ts) covers
lost replies/checkpoints, restart fencing, mismatched identities, transport limits, and corrected
definite rejections using in-memory storage and stubbed network responses. The real runner and
recovery projection are exercised without live payment, supplier, email, or database writes.

### Contract Gaps To Resolve Before Extending Checkout

- **Validation lengths:** Swagger requires both nonempty names (255), address (255), city/state
  (100), ZIP (20), optional phone (20), and order ID (100). The current intent proxy accepts broader
  generic lengths and treats last name as optional; align validation without truncating data silently.
- **Payment JSON:** `paypal_payload` and nested response objects lack a detailed schema. The current
  body sends nested objects, not double-encoded JSON, and `amountReceived` is a formatted string such
  as `12.34 USD`. That does not prove Django persists every nested field or derives the intended amount.
- **Processing fields:** item `price` is documented as a number and quantity as a positive integer;
  product IDs/SKUs are strings, not necessarily UUIDs. The local canonical money remains decimal
  strings and is validated before conversion for the processing request. Processing items do not
  carry all canonical titles/options/variant identifiers/shipping allocations. Use the local snapshot
  for those details; backend retention of raw nested PayPal data is unverified.
- **Destination and phone:** intent uses ISO3 and fulfillment uses ISO2; Swagger's country strings do
  not establish a normalization rule. The ordinary form-to-intent path does not forward phone, and
  the runner does not provide a customer phone to the fulfillment builder. Confirm the desired
  field mapping and backend storage before changing it.
- **Security and retry:** the schema declares Bearer security plus HMAC headers, while the inspected
  order proxy signs requests without a Bearer header. Deployed requirements were not tested over
  this HTTP documentation host. The retry endpoint's UUID semantics and 409 reconciliation contract
  need clarification; its existence is not a reason to replace checkpoint-aware local retries.

Checkout OTP and account-claim helpers changed separately during this review. Recheck their current
contracts before extending those flows. `intentUuid` is a local proof selector excluded from the
upstream request, not an undocumented field being posted.
