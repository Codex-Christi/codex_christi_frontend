# Shop Alpha Order Flow Transfer Prompt

Last updated: 2026-11-25

Use this handoff to continue Codex Christi's public-alpha shop order flow. The goal is the minimum
complete path from ordinary signup through payment, production and delivery, with safe recovery.

## Read first

- [Release guide](SHOP_ALPHA_ORDER_FLOW_RELEASE_GUIDE.md): canonical priorities, product decisions,
  implementation evidence and [release gates](SHOP_ALPHA_ORDER_FLOW_RELEASE_GUIDE.md#14-release-gates).
- [Tracking and bulk-order plan](SHOP_TRACKING_AND_BULK_UX_PLAN.md): current page/access contracts and
  [verification record](SHOP_TRACKING_AND_BULK_UX_PLAN.md#2-source-evidence-and-implementation-checkpoint).
- [PayPal ledger](PAYPAL_TX_LEDGER_GUIDE.md), [webhook/recovery](PAYPAL_WEBHOOK_REGISTRATION_AND_RECOVERY_GUIDE.md),
  [Merchize Ops](MERCHIZE_FULFILLMENT_OPS_GUIDE.md), [admin recovery](ADMIN_RECOVERY_TOOLING_GUIDE.md)
  and [checkout recovery](SHOP_CHECKOUT_RECOVERY_IMPLEMENTATION_GUIDE.md): domain references.
- `AGENTS.md` and the relevant local language/design guidance before editing.

Follow the release guide when an older reference gives a different priority or unresolved decision.
Prior tests and builds prove only their recorded source checkpoint, not deployment or live acceptance.

## Current checkpoint

- P0.1 preserves ordinary signup with small informational alpha notices; no participation subsystem.
- P0.2 stores trusted product, supplier SKU, price, currency and shipping data in the existing
  `PaypalIntent` ledger. Payment, receipts and fulfillment use that canonical snapshot. Rounding and
  cancellation fixes are complete locally; deployed end-to-end acceptance remains pending.
- [P0.3's destination/shipping trace](SHOP_ALPHA_ORDER_FLOW_RELEASE_GUIDE.md#p03-document-current-destination-behavior-without-changing-it)
  is complete. Revisit affected findings only when later code changes; do not restart it as pending work.
- [P0.4](SHOP_ALPHA_ORDER_FLOW_RELEASE_GUIDE.md#p04-make-final-order-acknowledgement-real) includes trusted
  final-review display/hash binding, verified address/email binding, stable attempts, renewed review
  and returned-address checks. Live acceptance remains pending; draft terms/privacy are not approved policy.
- Checkout and saved shipping addresses share a searchable U.S. state combobox: full names appear,
  two-letter codes are saved, old names/codes load, and other countries retain free text. Country
  changes clear stale state values, including the checkout draft.
- [P0.5](SHOP_ALPHA_ORDER_FLOW_RELEASE_GUIDE.md#p05-secure-confirmation-and-cross-device-recovery) has local
  customer-status fixes, protected receipts, clear progress flags, a local order reference, UTC record
  update time and the preparing email's protected **View order** link when a receipt is pending.
  Details-only access, account changes and missing progress flags must not clear an earlier checkout.
- **Order desk** (`/shop/track-order`) and **Parcel Studio** (`/shop/bulk-order`) are implemented locally.
  Tracking covers saved system-order progress, not only delivery. It uses account ownership or exact/full
  verified-email paid history, including completed orders, with five-row pages and labelled current-page
  filters. Private details/receipts, expiry, account-change cancellation, logout cleanup and keyboard
  focus reset are in place. Bulk orders remains a coming-soon page; it sends no enquiry or quote.
- Ops commits `2c879767` and `1098f792` add saved admin/package timelines and shared buyer tracking
  on Order desk and Account Order History. Tracking numbers appear without an accordion; confirmed
  production/shipping events remain separate from estimates. Buyer views exclude supplier payment
  and import details. These commits do not close P0.6's readiness gaps.
- Local UI, offline, keyboard and reflow evidence is recorded in the UX plan. The footer link and focus
  fixes are complete. An existing receipt passed a bounded read-only PDF retrieval check and unauthenticated
  access was refused; the browser's full download flow remains unverified. Do not repeat completed checks
  as new implementation tasks.
- P0.6's read-only source review is complete; the phase and deployed acceptance remain open. The
  later admin-feedback fix is complete locally: failed/missing readiness checks warn after a saved
  correction; only a successful ready check reports readiness passed. Seven offline tests passed,
  including the real form with a mocked action, captured toast calls and blocked network access.
  TypeScript, scoped lint and formatting passed. No live admin action was submitted.
- The follow-up offline review used committed checkpoint `f40495ed` and inspected Ops's working
  edits separately. Nine focused admin/buyer timeline tests passed against isolated committed source
  with network access blocked. The failed/missing-reply, release-verification, item-comparison,
  date, retry and correction-policy gaps below remain open. Only guides changed in this review.

## Current limits and pending acceptance

**Do not send emails, create orders, authorize/capture payments, invoke provider or fulfillment/recovery
operations, run database/schema commands or migrations, or deploy without renewed user direction.**
Keep the offline suites separate from any database-provisioning integration fixture.

P0.2 deployed E2E, live P0.4 and full P0.5 acceptance remain pending. PayPal sandbox processing can
reach the live Django/Merchize backend and create a real order even when production push is disabled.
Controlled fixtures/staging and renewed direction are required before resuming that flow.

Live guest-email verification, full browser receipt download, native zoom and physical-device checks
remain open. Native screen-reader checks are pending by the user's choice. Use an existing authorized
test purchase for later approved read-only acceptance; a new order is not required.

## Non-negotiable contracts

- `runPaidFulfillmentProcessing(orderToken)` is the canonical parent orchestrator. Fulfillment-only
  retries never replay PayPal authorization/capture, receipt generation, Django payment save or an
  accepted Django handoff. Keep Merchize Ops separate from payment retry.
- Accept Django `200`/`201`, `success = true`, `data.processing_status = "completed"` even when
  `error_message = "Order created but details not available"`.
- Keep identifiers distinct: `orderToken` is the local support/customer reference;
  `djangoPaymentSaveCustomId` is the `/orders/process/{custom_id}` path value;
  `merchizeExternalOrderNumber` is the external `ORD-...` number;
  `merchizeOrderId` comes from external-number lookup's `resp.data._id`. Never substitute Django's
  wrapped `response_data.data._id` as the actionable Merchize ID.
- Confirmation/status GETs remain side-effect free. Tracking's browser/viewer-bound read grant lasts
  at most 30 minutes or the active session; it grants no payment, ownership-link or correction authority.
  Existing unresolved-only recovery stays separate. Owner access requires the session `userId`.
- Existing checkout recovery uses email codes and its current 30-day browser access. Keep owner/payment
  `verifyPayPal` behavior separate from viewing access; do not change these lifetimes to match tracking.
- The optional purpose-bound emailed shortcut and separate opening page are deferred. Preserve the
  inactive offline core: fixed 90-day expiry; replacement invalidates the old link and derived browser
  access; origin-checked POST exchange/renewal, fixed details URL, host-only cookie capped at 30 days
  and link expiry, read guard and full-record storage comparisons. Durable storage/live issuance remain
  unconnected. Do not activate it as an MVP dependency
  or hide access state in provider/review/outbox JSON to avoid a migration.
- Capture-route `after(...)` is the explicitly enabled fast trigger; the scanner is the durable fallback.
  PayPal webhooks remain a payment safety net. Merchize webhooks are P1; synchronous reads and polling
  must support P0 without them.
- Use `X-API-KEY` only server-side on proven supported Merchize routes. Never expose or log secrets,
  raw personal data, customer addresses, provider payloads or Postman fixtures.

## Product and order-integrity decisions

- The alpha is public. Successful ordinary signup implicitly joins it; preserve signup → OTP → login.
  Do not add participation persistence/APIs, enrollment, acknowledgements, deduplication, email/user
  linking or announcement preferences. A waitlist CTA leads to ordinary signup without propagated
  source/version/waitlist state. Keep one non-blocking notice on signup and one on the shop homepage;
  no checkbox, modal or authentication condition. Any future auth work is a separate scoped change.
- Preserve current destination coverage, shipping behavior, supported currencies and PayPal behavior.
  Do not impose USD-only checkout. The current PayPal setup cannot charge tax: merchandise plus
  shipping only; no calculated/collected tax, tax line or tax amount passed to PayPal.
- Storefront `all-variants` membership proves identity, not sellability. No arbitrary small SKU allowlist.
  A `Product` option requires one exact current product-line name and full option-map match, then matching
  supplier product ID, variant ID and SKU from fresh scoped catalog evidence. Other variants require exact
  SKU membership in a complete scoped reply. Keep storefront/supplier namespaces separate; no fuzzy match,
  ID substitution or approval from partial data. Bound each compatibility read to 15 seconds.
- Public purchase/authoritative checkout gates fail closed. Follow the [offline cart contract](../src/lib/cart/README.md):
  known selections/quantities may save offline; confirmed-unavailable increments are disabled; unavailable
  or unverified rows cannot be purchased. Record per-variant drift only when confirmed, and aggregate
  outages/timeouts/incomplete reads. Use Storefront Data Health; no catalog-email or PayPal-outbox coupling.
- Only an all-null canonical snapshot/version/hash triple is legacy. Partial, invalid or mismatched
  metadata is corruption and must not fall back to browser cart data.
- Require final address/size/variant/quantity acknowledgement before PayPal. Missing SKU or fabricated
  shipping fallback is an integrity failure, not permission to invent destination or tax policy.
- Target release policy: US `valid` or non-US `other`/`others` requires exact effective-address read-back
  and all other readiness gates. Label non-US evidence as not provider-validated. US invalid or address
  mismatch pauses release; the guide requires customer/admin intervention. Current mismatch behavior
  falls short of that contract, as noted below. Customer correction stays Next.js-owned; Django keeps
  its intent/payment-save/initial-handoff boundary and original payment evidence remains intact.
- Codex Christi owns payment-received, address-action, preparing, tracking, shipped and delivered emails.
  Review existing triggers and prepared lifecycle work before adding any missing notification coverage.
- Preserve the current dark shop: logo, Inter/OCR/Nico fonts, black comets, blue accents, header/subnav
  and charcoal glass with solid fallbacks. Reuse shared components; flag genuine meaning errors without
  redesigning navigation. Keep Next.js/lint versions aligned, Tailwind 3 with `tailwind-merge` 2.6.0, and
  React 19 ref props. Use focused offline UI checks for shared-component changes.

## P0.6 ownership and next work

Use the [current P0.6 findings](SHOP_ALPHA_ORDER_FLOW_RELEASE_GUIDE.md#p06-complete-pre-push-readiness-and-address-policy).
**Merchize fulfillment Ops -Core** owns provider adapters, readiness/push, address recovery and its
mapping/artwork audit. Country/read-back/artwork/push-evidence protections include uncommitted local
work. Inspect current differences; do not duplicate, revert or commit another chat's changes. Source
presence, a prepared local edit, a committed change and deployed acceptance are different claims.

| Remaining gap | Smallest follow-up with the owner |
| --- | --- |
| Failed/missing provider replies can appear clear | Require usable item/attention evidence and add focused offline cases. |
| Readiness can save push verification from a failed envelope | Share strict release-evidence rules with the independent verification helper. |
| Complete saved/provider item matching is unproven | Compare missing/extra/changed SKU and quantity lines against the trusted snapshot with the checkout owner. |
| Missing/invalid provider dates pass as age zero | Define and test blocked/manual review; do not select a new release window. |
| Readiness retries/escalation are incomplete | Respect retryability and bound retries; preserve existing indexing, correction-grace, email-attempt limits and generic scanner alerts. Those alerts do not provide failure-specific escalation for every worker error. |
| Mismatch action differs from the guide | Agree on recipient/action before broadening one-attempt invalid-US self-service or country coverage. |
| Customer correction retains the old receipt | Settle the intended receipt address and add a narrow checkpoint if needed, without payment/Django replay. |
| Address-edit role wording differs from the contract | Reconcile `shop.recovery.run` with master-admin wording; retain password/reason/audit safeguards for invalid-address/manual-release exceptions. |

Start with the fulfillment owner's offline failed/missing-evidence, release-verification and date
guards. Keep retry/escalation and correction/receipt decisions in that owner's existing work. The
user-authorized handoff sent these findings to **Merchize fulfillment Ops -Core** for offline work.
It confirmed that this chat owns only the feedback helper/test, its `test:checkout` entry and the
import/final response in `savePaidOrderFulfillmentAddressOverrideAction`. Do not include the Ops
chat's other edits or guide in this chat's commit. Permissions, provider settings and the live-action
limits above remain unchanged.

This chat's remaining role is independent review and guide upkeep as Ops closes these gaps. The
reviewed timeline commits and admin-feedback fix are complete locally; they are not evidence that
readiness work or deployed acceptance is complete. Leave Ops code and its working guide untouched.

After P0.6, follow the release guide for remaining push-setting gaps, notification triggers, bounded
scheduled/lifecycle processing, approved policy text and staged acceptance. Do not jump to P1 webhooks.
Refunds, disputes, automated cancellation, arbitrary product/artwork changes, broad all-pages search,
custom bulk enquiries and full provider-dashboard parity remain outside this scope.

## Working rules

1. Inspect `git status --short`, recent commits, current implementations and affected guide findings.
   Preserve unrelated edits; name the files and behavior before editing. Commit only this chat's work
   when explicitly requested.
2. Use existing patterns and risk-proportionate offline checks. `yarn test:ui` covers shared UI behavior;
   ordinary `test:storefront` excludes database-provisioning `*.integration.test.ts`. Read script effects
   before running them. Tests/builds alone do not clear live release gates.
3. Temporary recovery-demo seed files/commands are removed. Keep genuine regression tests/support
   modules. Do not delete demo database rows or run schema tools as source cleanup.
4. Keep any future auth, destination, tax or storage/schema change separately scoped with explicit
   product direction and approval. The current live-action and migration bans still apply.
