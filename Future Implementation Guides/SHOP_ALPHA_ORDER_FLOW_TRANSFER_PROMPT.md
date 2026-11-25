# Shop Alpha Order Flow Transfer Prompt

Use this prompt to continue the pre-alpha implementation in a new Codex task.

---

We are continuing Codex Christi public-alpha shop order-flow work.

First read:

1. `Future Implementation Guides/SHOP_ALPHA_ORDER_FLOW_RELEASE_GUIDE.md`
2. `Future Implementation Guides/PAYPAL_TX_LEDGER_GUIDE.md`
3. `Future Implementation Guides/PAYPAL_WEBHOOK_REGISTRATION_AND_RECOVERY_GUIDE.md`
4. `Future Implementation Guides/MERCHIZE_FULFILLMENT_OPS_GUIDE.md`
5. `Future Implementation Guides/ADMIN_RECOVERY_TOOLING_GUIDE.md`
6. `Future Implementation Guides/SHOP_CHECKOUT_RECOVERY_IMPLEMENTATION_GUIDE.md`

The release guide is canonical for priority and resolved product decisions. The other guides remain
domain references. If an older guide says a different item is "next" or contains an unresolved
decision already resolved by the release guide, follow the release guide.

Current checkpoint: 2026-11-25. The user now prioritizes the [public tracking and bulk-order UX plan](SHOP_TRACKING_AND_BULK_UX_PLAN.md):
two interactive concepts per page, system-order tracking rather than only logistics, and an honest
bulk contact-flow coming-soon page. Match the current dark shop theme fully: actual logo, Inter/OCR/Nico
fonts, black comet background, blue accents, existing header/subnav, and charcoal glass surfaces.
The user selected **Order desk** and **Parcel Studio**, refined their wording, then explicitly
authorized implementing both on 2026-11-25. `/shop/track-order` and `/shop/bulk-order` now exist
locally with dark glass panels and solid fallbacks inside the unchanged shop shell. Tracking has
owner-scoped account reads, exact/full verified-email purchase history including completed orders,
five-row result pages with Previous/Next and Page N, labelled current-page filters, protected details/receipts, expiry and logout
cleanup. Its browser/viewer-bound read grant lasts 30 minutes or less than the active session and
confers no payment or ownership-link authority. The older unresolved-only recovery is unchanged.
The latest panel follow-up passes 54 focused offline tests. It removes the tracking preheading,
compacts the controls, bounds scrolling to the order list, and keeps page controls outside that
scroll area. The desktop access panel sticks only when it fits; mobile remains in normal flow.
The bulk blur fix preserves the standard declaration in Next's compiled CSS, with a regression test.
Earlier checks covered 44 tracking/12 bulk rendered states and targeted lint/type/format checks.
In-app browser checks confirmed the real shared shell and saved account/guest UI. Keep the
current navigation and shared components; flag only genuine meaning/factual errors.
The footer tracking destination now uses the existing shop link, and access reset restores keyboard
focus to the email field. An existing receipt passed a bounded read-only storage check (HTTP 200,
valid PDF); a cookie-free local request was refused with 403. The in-app download controls stalled,
so complete browser download remains unverified. Native screen-reader checks stay pending by the
user's choice; native zoom and physical-device checks are also unverified. Keep these limits distinct
from the passing offline, keyboard and reflow checks in the page plan. No email, order or migration
was performed, and P0.6 was not started by this follow-up.
Reuse existing confirmation/history and verification. Keep
saved-access/replacement/logout hardening narrow. The extra emailed shortcut and separate opening
page are deferred from the MVP critical path; keep their prior code and approved rules recorded,
without activation. Runtime code requests use the existing mailer on explicit submission; agent
checks did not request a real code. Live guest-email/deployed acceptance remain pending. No order,
provider operation, receipt download, migration or deployment was performed.

P0.4 and the shared state picker are committed in `6e97392c`, with
425 recorded offline checks. P0.5's [read-only gap check](SHOP_ALPHA_ORDER_FLOW_RELEASE_GUIDE.md#read-only-gap-check--2026-11-21)
is complete, with 34 focused access/recovery checks. Its first three
[customer-status fixes](SHOP_ALPHA_ORDER_FLOW_RELEASE_GUIDE.md#local-customer-status-implementation--2026-11-21)
passed 442 offline checks. The [preparing-email button fix](SHOP_ALPHA_ORDER_FLOW_RELEASE_GUIDE.md#local-preparing-email-button-fix--2026-11-21)
passed 39 focused offline tests, and a [viewing-link access/storage proposal](SHOP_ALPHA_ORDER_FLOW_RELEASE_GUIDE.md#viewing-link-access-and-storage-proposal--2026-11-21)
is recorded. The user approved the shortcut, fixed 90-day expiry, and replacement that invalidates
the old link and its derived browser access. The [local viewing-link core](SHOP_ALPHA_ORDER_FLOW_RELEASE_GUIDE.md#local-viewing-link-logic--2026-11-22)
implements these rules with injected storage; 64 focused offline tests passed. Durable storage,
live integration, and full P0.5 acceptance remain open. The [offline request flow and prepared
storage connection](SHOP_ALPHA_ORDER_FLOW_RELEASE_GUIDE.md#offline-link-opening-flow-and-storage-review--2026-11-23)
add exchange/renewal/read handling and an injected persistence contract; 98 focused offline tests
passed. These components remain disconnected from app routes, the real ledger client, email
delivery, and the current recovery consumer.
These changes are not deployed. **P0.2 deployed E2E and live P0.4 acceptance remain pending**.
Orders and migrations remain off-limits. The release guide owns the
[current code and verification record](SHOP_ALPHA_ORDER_FLOW_RELEASE_GUIDE.md#3-current-codebase-checkpoint)
and [P0.3 findings](SHOP_ALPHA_ORDER_FLOW_RELEASE_GUIDE.md#p03-document-current-destination-behavior-without-changing-it).
Prior tests and builds apply only to their recorded source checkpoints.

## Product target

UI maintenance is recorded in the release guide's
[UI cleanup checkpoint](SHOP_ALPHA_ORDER_FLOW_RELEASE_GUIDE.md#ui-library-and-shared-component-cleanup--2026-11-21).
Keep Next.js and its lint configuration at the same pinned version. This project uses Tailwind 3
with `tailwind-merge` 2.6.0 and React 19 ref props in the shared components. Preserve the existing
design when updating copied shadcn code. Run `yarn test:ui` for offline checks of styles, refs,
labels, popup placement, keyboard selection, form errors, and calendar selection.
Order creation and migrations remain off-limits; P0.2 deployed E2E remains pending.

Deliver a public alpha. It is not invite-only. Every completed ordinary Codex Christi account signup
is implicitly treated as joining the alpha waitlist. This is a rollout assumption, not a separate
persisted participation state. Small informational notices on the signup page and shop homepage make
alpha status visible while preserving the core registration → OTP → login structure. Incremental
auth enhancements may be scoped separately when they preserve that contract and support the
customer-order path.

The alpha must support a smooth real-customer flow:

- trusted server pricing and order snapshot;
- PayPal capture and reconciliation;
- receipt;
- Django payment save and accepted fulfillment handoff;
- Merchize registration, lookup, readiness, push, and verification;
- secure order confirmation across devices;
- customer/admin notifications;
- state-aware progress/tracking/delivery reconciliation;
- safe admin recovery without payment replay.

## Non-negotiable contracts

- `runPaidFulfillmentProcessing(orderToken)` is the canonical parent orchestrator.
- Never replay PayPal authorization/capture, receipt generation, Django payment save, or an accepted
  Django handoff from fulfillment-only retry.
- A Django `200`/`201`, `success = true`, `data.processing_status = "completed"` response with
  `error_message = "Order created but details not available"` is accepted.
- `orderToken` is the local support/customer reference.
- `djangoPaymentSaveCustomId` is the Django `/orders/process/{custom_id}` path value.
- `merchizeExternalOrderNumber` is the `ORD-...` external number.
- `merchizeOrderId` is `resp.data._id` from external-number lookup.
- Never use Django wrapped `response_data.data._id` as the actionable Merchize id.
- Keep Merchize Ops separate from PayPal payment retry.
- Confirmation status reads must stay side-effect free.
- Use `X-API-KEY` only from the server for Merchize routes proven to support it.
- Do not expose or log secrets, raw PII, provider payloads, customer addresses, or Postman fixtures.

## Resolved alpha decisions

- Preserve the core Django-backed signup, OTP verification, and login flow. Independently justified
  auth improvements or migrations are allowed, but do not couple them to alpha participation or
  mistake them for the current release priority.
- Treat every successful ordinary signup as implicit alpha-waitlist participation. Do not create an
  enrollment table, participation API, acknowledgement record, duplicate reconciliation, or
  email/user linking flow.
- Keep alpha disclosure non-blocking: one small notice on signup and one on the shop homepage. Do
  not add a checkbox, modal, versioned dismissal, or waitlist query-state pipeline.
- No arbitrary small SKU allowlist. `all-variants` membership is storefront identity only. Any
  offered variant can sell only after exact current product-line/catalog reconciliation, price, and
  shipping resolve from trusted server data. Storefront and supplier SKU namespaces remain
  separate. This is an order-integrity check, not a new destination or tax policy.
- Preserve the existing multi-currency checkout and PayPal behavior. The canonical snapshot records
  the exact server-resolved currency and amounts; the alpha is not restricted to USD.
- The current PayPal setup does not provide tax-charging capability. Do not calculate, add, collect,
  or pass a tax amount or tax line to PayPal during the alpha.
- US address `valid` plus exact read-back may auto-push.
- Non-US `other`/`others` plus exact read-back may auto-push, labeled not provider-validated.
- Explicit US invalid or address mismatch pauses before push and notifies customer and admin.
- Customer correction is Next.js-owned. Keep Django at its current intent/payment-save/initial
  fulfillment handoff boundary.
- Require an inline final address/size/variant/quantity acknowledgement before PayPal.
- Codex Christi owns customer emails: payment received, address action, preparing, tracking,
  shipped, and delivered.
- The target for guest cross-device confirmation is an emailed, purpose-bound viewing link with
  code-based renewal and stored replacement/disable controls. Current code uses 30-day browser
  access cookies and email-code recovery, including an exact known resolved paid order.
  Authenticated access uses `userId` ownership. The shortcut's 90-day lifetime and replacement
  behavior were approved (2026-11-22). Its core is implemented offline; live credential issuance
  and durable storage are pending and the extra shortcut is now deferred from the MVP critical
  path (2026-11-24). Use existing confirmation/verification for tracking. Current access cookies
  keep their existing 30-day lifetime.
- Keep capture-route `after(...)` continuation as the explicitly enabled fast trigger; the scanner is
  the durable fallback. PayPal webhooks remain a payment safety net.
- Merchize webhooks are P1. Synchronous API reads plus scheduled polling must make P0 complete.
- Keep the storefront's current destination behavior during canonical-snapshot work. Do not add,
  remove, or redefine destination coverage without separate product direction.
- Refunds, disputes, automated cancellation, arbitrary product/artwork mutations, and full provider
  dashboard parity are out of scope.

## Current state and next action

- P0.1 uses ordinary signup and informational alpha notices; there is no participation subsystem.
- P0.2 seals trusted product, supplier SKU, price, currency, and shipping data in the existing
  `PaypalIntent` ledger. PayPal, payment reconciliation, receipts, and fulfillment use that snapshot.
  Only an all-null snapshot/version/hash triple is legacy. See the
  [ledger checkpoint](PAYPAL_TX_LEDGER_GUIDE.md#p02-canonical-order-ledger-checkpoint) for its contracts.
- Commit `85160428` adds final review, verified email/address binding, stable checkout attempts,
  owner/grant access, recovery controls, and explicit push guards. The latest
  [P0.4 checkpoint](SHOP_ALPHA_ORDER_FLOW_RELEASE_GUIDE.md#p04-make-final-order-acknowledgement-real)
  adds trusted item display/hash binding, saved review checks, renewed original-purchase review,
  and returned-address checks. Full live acceptance and P0.5 remain open; draft terms/privacy
  pages are not approved policy.
- Checkout and saved shipping addresses share a local U.S. state field: full names are shown,
  postal codes are saved, old names/codes load, and other countries keep free text. Changing the
  country clears the previous state, including the saved checkout draft. This does not change
  destination coverage, payment, fulfillment, or shipping prices.
  Use the shared searchable combobox for U.S. states, built from the existing Popover and Command
  components; keep its dark, scrollable menu and keyboard controls. Search accepts names and
  postal codes. Check the local checkout at desktop and phone widths without submitting it.
- Public purchase controls and checkout verify supplier evidence; cart edits can save offline.
  Follow the [cart contract](../src/lib/cart/README.md), not a live-check-on-every-increment assumption.
- The release guide owns [remaining alpha work](SHOP_ALPHA_ORDER_FLOW_RELEASE_GUIDE.md#remaining-alpha-work)
  and [destination/shipping gaps](SHOP_ALPHA_ORDER_FLOW_RELEASE_GUIDE.md#preservation-and-remaining-gaps).
  Do not infer new country restrictions, tax collection, or shipping prices from those observations.
- Full sandbox payment E2E remains stopped: live Django/Merchize downstream processing can create
  a real provider order even with push disabled. Controlled fixtures/staging and renewed direction
  are required before creating any PayPal/Django intent or order, authorizing/capturing, or invoking
  fulfillment/recovery. Historical sandbox evidence is retained in the release checkpoint.

## Required first implementation order

1. Keep P0.2 marked **implementation/offline verification passed; deployed E2E pending**. The
   rounding/cancellation corrections are already committed and verified; do not repeat that work as
   a pending implementation task. No orders or migrations are authorized.
2. Use P0.3's completed [static trace and remaining gaps](SHOP_ALPHA_ORDER_FLOW_RELEASE_GUIDE.md#p03-document-current-destination-behavior-without-changing-it).
   It reconciles current country selection, per-option shipping proof, currency fallback, address
   normalization, verified-address binding, and review/attempt reuse. It changes no eligibility,
   datasets, provider settings, tax behavior, or customer-facing policy. Recheck only affected
   findings when later code changes; do not repeat the completed trace as pending work.
3. Preserve the user's order-creation stop until renewed direction. Establish controlled
   Django/Merchize fixtures or staging before resuming the full deployed sandbox P0.2
   payment/receipt/handoff/recovery acceptance cases. Recheck production migration status read-only
   before any later rollout; deploy only genuinely pending reviewed changes through the normal
   approval flow. Keep release gates unchecked until their deployed evidence exists.
4. Use the recorded P0.4 local fixes and offline results. Keep live acceptance pending, reconcile
   later checkout edits with the same tests, and do not create orders to finish this checkpoint.
5. Preserve P0.5's [first three customer-status fixes](SHOP_ALPHA_ORDER_FLOW_RELEASE_GUIDE.md#local-customer-status-implementation--2026-11-21):
   the public response and explicit progress/receipt flags, local order reference, UTC record-update
   time, clear status wording, receipt access, and details-only/account-switch tests. Missing progress
   flags must not permit clearing an earlier checkout. Ownership, code recovery, and payment
   permissions are unchanged. Preserve the preparing email's protected “View order” link while a
   receipt is pending. Preserve the approved 90-day viewing-link core and its replacement checks
   for old links and derived browser access. Preserve the prepared origin-checked POST flow,
   fixed details URL, capped host-only viewing cookie, verified-renewal contract, read guard, and
   full-record storage comparisons as deferred groundwork. The tracking/bulk pages and scoped full
   verified-email history are now implemented locally, separately from unresolved-only recovery.
   Next complete only later-authorized guest-email/receipt and deployed acceptance checks using an
   existing test purchase; do not create an order or run migrations. Keep saved-access,
   replacement, and logout hardening minimal; do not make optional emailed-shortcut activation a
   tracking dependency. Keep owner/payment `verifyPayPal` behavior separate from viewing-only
   access. Do not force access state into provider/review/outbox JSON to avoid a migration. Keep
   full P0.5 acceptance open and leave other chats' recovery changes untouched.
6. Centralize readiness disposition, US/non-US address policy, and address correction/read-back.
7. Assess current push-configuration guards against their acceptance contract and complete only
   remaining gaps; unset/blank already disables push in the recorded source checkpoint.
8. Implement all six customer milestone outbox events and complete admin escalation.
9. Add state-aware/batched lifecycle polling, global outbox dispatch, and scheduler heartbeat.
10. Replace policy placeholders and execute the staged E2E acceptance program.

Temporary recovery-demo seeding files/commands have been removed. Keep genuine regression tests
and their required support modules. The ordinary `test:storefront` command excludes the
database-provisioning `*.integration.test.ts` fixture; do not run schema tools or delete existing
demo database rows as part of source cleanup.

Do not jump to Merchize webhook implementation until the P0 gates in the release guide pass.

## Scope guard for alpha participation

- Do not interpret "waitlist" as a new account-domain or Next.js-owned data model.
- A "Join waitlist" marketing CTA links to ordinary signup; it does not create a separate query-state
  or registration branch.
- Do not propagate `waitlist`, source, notice-version, or acknowledgement state through signup, OTP,
  or login.
- Do not make alpha disclosure a condition of account creation or authentication.
- Do not add participation persistence, APIs, user linking, deduplication, announcement preferences,
  or associated migrations.
- Keep any future auth hardening or account migration as its own scoped change with its own
  acceptance criteria; it must preserve the core signup → OTP → login contract.
- Keep engineering effort on the minimum viable customer order path: signup, trusted checkout,
  payment, confirmation, production handoff, lifecycle communication, delivery, and safe recovery.

## Scope guard for the canonical order snapshot

- P0.2 changes which data is authoritative; it does not redesign checkout policy.
- Preserve all currently supported checkout and PayPal currencies. Do not impose an alpha-wide
  USD-only rule.
- Preserve current destination coverage during P0.2.
- The current PayPal setup cannot charge tax. Do not calculate, add, collect, or pass a tax amount
  or tax line to PayPal. The canonical monetary snapshot, PayPal purchase unit, and receipt use
  merchandise plus shipping only.
- Rejecting a missing SKU or unsafe fabricated shipping fallback is an order-integrity check, not a
  new destination allowlist.
- Treat storefront `all-variants` rows as identity only. For variants with a `Product` option,
  require one exact current product-line name plus complete option-map match, then require its
  supplier product ID, supplier variant ID, and SKU to match fresh product-scoped catalog evidence.
  For variants without one, require exact current SKU membership from a complete scoped response.
- Keep storefront and supplier IDs/SKUs in separate namespaces. Never substitute, assume equality,
  accept a fuzzy/nearest option, or treat partial provider data as positive sellability evidence.
- Bound each compatibility provider read to 15 seconds. Public purchase controls and authoritative
  checkout/intent verification fail closed. Preserve the [offline cart contract](../src/lib/cart/README.md):
  known selections and quantities can be saved without a live supplier check, confirmed-unavailable
  cart increments are disabled, and unavailable/unverified rows cannot be purchased. Record a per-variant
  incident only for confirmed drift; keep provider outages/timeouts and incomplete/unverified reads
  aggregate. Use the persistent Storefront Data Health queue for admin action; do not add catalog
  email or PayPal-outbox coupling in P0.2.
- Pre-P0.2 compatibility applies only when canonical snapshot, version, and hash are all null.
  Partial, invalid, or mismatched metadata is corruption and must not fall back to cart data.
- Treat any future destination-policy change as separate work requiring explicit product direction,
  acceptance criteria, and rollout planning. Tax support is outside this guide and must not be
  implemented without explicit new direction after the required PayPal capability exists.

## How to begin

1. Run `git status --short` and inspect recent commits.
2. Re-scan the current implementations before editing because other agents may have changed files.
3. Compare the code against the release guide's "Current Codebase Checkpoint."
4. Use the dated release checkpoint and completed P0.3 trace; preserve unrelated working-tree
   changes. Do not run orders or migrations. Controlled downstream fixtures/staging and renewed
   direction are required before full sandbox payment E2E. Scope any remaining implementation
   separately; neither the trace nor implemented controls waive P0.2 deployed acceptance.
5. Before editing, state the exact files and behavior being changed.
6. Use existing patterns, preserve unrelated dirty changes, add risk-proportionate tests, and verify
   migrations against both dev and production branches when schema changes are involved.

Do not broaden scope into refunds, disputes, product changes, cancellation automation, or full
Merchize dashboard parity without asking.
