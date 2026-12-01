# Shop order tracking and bulk orders: implementation reference

Last updated: 2026-11-25

Status: Order desk and Parcel Studio are implemented locally. Live guest-email verification,
full browser receipt download and deployed acceptance remain pending.

## 1. Outcome and scope

[Order desk](../src/app/shop/track-order/page.tsx) helps guests and signed-in customers find an order
and understand its progress inside Codex Christi. Payment, preparation, required actions and saved
delivery information belong to the same journey; carrier tracking is one part of it.

[Parcel Studio](../src/app/shop/bulk-order/page.tsx) is the approved bulk-order coming-soon page.
It explains the future contact flow without collecting enquiries or accepting bulk orders.

Both pages use the approved dark shop theme, readable contrast and glass panels. Reuse the existing
header, navigation, footer, logo, fonts and comet background. Do not redesign shared navigation or
rename its labels for stylistic consistency. Flag genuine meaning or factual errors separately.

These pages reuse existing purchase records, sessions, code verification and receipt storage.
They add no tracking database, schema or payment/fulfillment process. Existing confirmation and
account-history screens remain available. Viewing an order does not claim it into an account,
clear a cart or grant permission to change payment, delivery or fulfillment.

## 2. Source evidence and implementation checkpoint

The following files are the runtime authorities. This guide records their boundaries and the
completed checks; the release guide owns release status and the wider order-flow work.

| Area | Source and responsibility |
| --- | --- |
| Tracking UI | [OrderDesk](../src/app/shop/track-order/_components/OrderDesk.tsx), [state hook](../src/app/shop/track-order/_components/useOrderDesk.ts) and [page filters](../src/app/shop/track-order/_components/orderDeskModel.ts) |
| Tracking access/API | [Server handlers](../src/lib/shop/orderTracking/server.ts), [access cookies](../src/lib/shop/orderTracking/access.ts) and [code challenges](../src/lib/shop/orderTracking/challenges.ts) |
| Purchase reads | [Tracking reader](../src/lib/shop/orderTracking/reader.ts), using the existing [history model](../src/lib/shop/orderHistory/model.ts) |
| Saved fulfillment | [Tracking adapter](../src/lib/shop/orderTracking/savedMilestones.ts), using the shared [milestone projector](../src/lib/shop/checkout/readCustomerFulfillmentMilestone.ts) |
| Saved delivery display | [Shared buyer progress](../src/components/UI/Shop/GlobalShopComponents/BuyerShipmentProgress.tsx) and [delivery timeline](../src/lib/shop/orderHistory/deliveryTimeline.ts), reused by Order desk and Account Order History |
| Bulk page | [ParcelStudio](../src/app/shop/bulk-order/ParcelStudio.tsx) and [local styles](../src/app/shop/bulk-order/bulkOrder.module.css) |
| Host routing/logout | [Shop routing](../src/lib/auth/domain-routing.ts) and [logout cookie cleanup](../src/lib/auth/logout-cookies.ts) |

### Verification record

- Earlier page/access checks: all **56 focused offline tests** passed, including 15 tracking UI
  tests, both access-reset focus regressions and the bulk compiled-blur regression. TypeScript and
  targeted ESLint passed.
- Rendered checks at 320/390/768/1280px covered guest/account states, long references and product
  names, code errors, empty/search states, details, split packages, keyboard controls and reduced
  motion. Long mobile item titles and prices now retain a readable column.
- In-app checks confirmed the shared shell, saved account list/details, guest data hiding,
  five-row pagination, bounded list scrolling, conditional sticky access panel and visible bulk
  backdrop blur. Keyboard use covered access reset, fields, disclosures, motion and the footer link.
- Recorded contrast checks met 4.5:1 for normal text and button labels against the tested surfaces,
  including a conservative bright backdrop. Responsive checks found no horizontal overflow.
- A bounded read of one existing saved receipt used the existing validator and signer. Storage
  returned **HTTP 200** and a valid, nonempty **4,648-byte PDF**. No receipt was generated, changed
  or saved to disk; no signed URL, storage key or customer details were recorded.
- An unauthenticated request to the same local receipt route returned **403**, private/no-store
  caching and no redirect. This proves that denial and saved-file retrieval worked in those checks.
- The in-app download controls stalled. Full browser download, native 200% zoom, actual VoiceOver
  speech and physical-device checks remain **pending**. Responsive screenshots and the
  accessibility tree do not establish those results. Live guest code delivery was not tested.

Ops commit `1098f792` now uses the shared buyer progress panel on both tracking pages. Tracking
numbers are visible without opening an accordion, above the timeline on mobile and beside it on
desktop. The buyer timeline shows confirmed production, shipment and delivery milestones when
their evidence is present; supplier payment, import and push history stay out of that timeline.
Missing milestones are omitted. Account History keeps matched future package estimates
separate from actual events; Order desk shows saved order milestones and package tracking without
those estimates. A shipping label is not proof of shipment. Existing private access remains required.

The follow-up offline review at `f40495ed` independently passed nine pure tests against isolated
committed source with network access blocked: five admin timeline cases from `2c879767` and four
buyer delivery cases from `1098f792`. They cover references, duplicates, holds, estimates, pending
timestamps and delivery evidence. Ops recorded 61 tests and TypeScript against its staged snapshot
before the buyer commit; that is separate evidence. This review did not repeat rendered checks or
establish live provider, access, receipt-download or email acceptance. No runtime source was changed.

The recorded checks sent no emails, created no orders, changed no provider state and ran no
migrations. Local tests and UI checks do not establish deployed acceptance. P0.2 deployed E2E,
live P0.4 and full P0.5 acceptance remain pending.

The [P0.6 read-only gap check](SHOP_ALPHA_ORDER_FLOW_RELEASE_GUIDE.md#read-only-p06-gap-check--2026-11-25)
is complete as a source/document review. The release guide records existing readiness/address
controls, remaining evidence/retry/correction gaps and ownership by **Merchize fulfillment Ops -Core**.
It adds no tracking or bulk-page work. P0.6 implementation and the pending live/native checks
remain open. Source observations can include other chats' working changes; they do not establish
that those changes are committed, deployed or owned by this chat.

### Purchase eligibility

Account history and verified tracking both use `purchaseWhere()` in the history model to
select purchase records. Each reader applies its own account or verified-email access rules.
On November 30, 2026, all 18 local fixture cases in these two sections passed. To repeat
the check from the repository root, run

```sh
node --require next/dist/server/node-environment --conditions=react-server --import tsx \
  --test --test-reporter=tap --test-name-pattern='^(order history|tracking reader)$' \
  src/lib/shop/orderHistory/orderHistory.test.ts src/lib/shop/orderTracking/orderTracking.test.ts
```

### Saved shipment checks

Checkout and tracking read the same 17 saved fields and expose the same four package
fields to buyers. Order history shows an estimate only when the package name matches
one shipment and one supplier entry. Run the following from the project root to check
the local fixtures for checkout access, saved tracking and package estimates.

```sh
node --require next/dist/server/node-environment --conditions=react-server --import tsx --test --test-reporter=tap \
  --test-name-pattern='^(delivery timeline|tracking saved milestones|tracking reader|confirmation exposes only verified saved fulfillment milestones after checkout access)$' \
  src/lib/shop/orderHistory/orderHistory.test.ts src/lib/shop/orderTracking/orderTracking.test.ts src/lib/shop/checkout/checkout.test.ts
```

On November 30, 2026, all 17 selected checks passed before and after sharing the shipment logic.

## 3. Research and design references

The current shop and approved pages govern design. Local Lunacy files and the
[shop 404 cube](../src/components/UI/Shop/404PageComponents/Cube.tsx) informed layered surfaces and
the decorative parcel; they are preserved. Research informed choices, not usability or conversion claims.

Useful references: [Nike guest/account order help](https://www.nike.com/ie/help/a/order-tracking),
[Apple order progress](https://www.apple.com/shop/help/viewing_changing_orders),
[Baymard self-service index](https://baymard.com/research/self-service),
[GOV.UK email confirmation](https://design-system.service.gov.uk/patterns/confirm-an-email-address/),
[OWASP recovery guidance](https://cheatsheetseries.owasp.org/cheatsheets/Forgot_Password_Cheat_Sheet.html),
and [W3C pause/stop/hide](https://www.w3.org/WAI/WCAG22/Understanding/pause-stop-hide.html).

## 4. Architecture decision: public entry with shared protected views

Use a public tracking entry with protected shared purchase views. Redirecting everyone to account
history would exclude guests; a separate tracking database would duplicate orders and permissions.
`CustomShopLink` keeps `/shop/track-order` and `/shop/bulk-order` on the main/local host and
`/track-order` and `/bulk-order` on the shop host. The footer uses that existing tracking link.
Tracking is an allowed sign-in return path; foreign or hostile return paths remain rejected.

### Access contract

- Account reads require a fresh session and `userId` ownership. `access=account` on list, detail and
  receipt requests prevents an earlier email grant from replacing account ownership scope.
- Guest access requires the **email used at checkout**. A name, reference, current profile email,
  phone number or postcode does not prove access. A route parameter only identifies an order.
- Code requests reveal no purchase count or matching record and do not query orders. They use the
  existing mail utility only after an explicit request. Request and verification limits apply.
- Codes are hashed, single-use and valid for 10 minutes, with a 60-second resend cooldown and five
  guesses. Their purpose binds the verified email, exact reference or full-email scope, browser
  nonce and current viewer. An exact-reference code cannot expand into full-email history.
- Encrypted, HttpOnly `order-tracking-pending` and `order-tracking-access` cookies store the browser
  grant. Read access lasts 30 minutes, ending earlier if the signed-in session expires. New
  verification replaces the browser cookie. Logout clears both tracking cookies and the nonce.
- Account changes, access reset and expiry hide private data, cancel in-flight reads and clear
  old fields, filters and page history. Detail responses can shorten the current access deadline.
  Order data stays in memory, outside browser storage and sensitive URL parameters.
- The tracking grant permits reads only. Confirmation with `view=details` remains a separate route
  for review/recovery/correction; guests may need its own verification. Tracking does not reuse
  payment proof or call the guest-to-account ownership-claim operation.

### API and data limits

Routes below are under `/next-api/shop/order-tracking`; their [route files](../src/app/api/shop/order-tracking)
delegate to the tracking server handlers.

| Route | Purpose |
| --- | --- |
| `GET /` | Account-owned or verified-email page; no private results without access |
| `POST /request` | Explicit code request with a neutral result and bounded attempts |
| `POST /verify` | Consume the scoped code and issue short-lived read access |
| `DELETE /` | Clear pending-code and tracking-access cookies |
| `GET /[orderToken]` | Authorized saved order details |
| `GET /[orderToken]/receipt` | Recheck access and use existing private receipt signing |

Mutations require the same origin. Private responses use `no-store` and vary by Cookie. GET
handlers do not call PayPal, Django, Merchize or fulfillment mutations. “Refresh” rereads saved
records; it is not a supplier refresh. Receipt reads can redirect to the existing signed storage URL.

List reads select at most six rows to return a five-row page. Exact reads select at most two and
reject ambiguous references. Owner/email conditions apply to the entire query. The saved-data
adapter uses a separate bounded read, correlates saved order identifiers and exposes package
information only after verified release; it does not refresh or change a supplier order.

The customer response contains selected purchase and milestone fields. Raw ledger rows, buyer
addresses, provider responses, receipt storage fields and Django payment-save identifiers stay
server-side. The broader recovery-summary response is not reused as the tracking response.

## 5. What customers can use to find an order

A guest can enter the full order number with the checkout email, or choose **I don't have the order
number** and verify the checkout email alone. Exact lookup matches the local token or displayed
reference inside that scope. Eight-character support labels are not unique lookup keys; ambiguous
references are rejected rather than choosing an arbitrary purchase.

Email-only tracking includes paid purchases across stages, including completed orders. The older
recovery lookup remains limited to three unresolved purchases and is not used as general history.
Guests without inbox access cannot bypass verification with a name, amount or other order detail.

After access is verified, **Search this page** filters saved buyer name, reference, items/options,
date text and paid total on the current authorized page. Status filters use the same loaded rows.
Do not suggest that this is an all-orders search or compare mixed currencies as one total.
Dedicated date-range queries, tracking-number discovery and advanced amount search are deferred.

## 6. Guest and account journeys

1. Guests request and verify a code, with or without an order reference. Signed-in customers load
   their owned purchases and can separately choose **Find a guest order**.
2. The results panel shows five orders per page. Search, status controls and the short announced
   result count sit above the inset scroll area; Previous/Next and Page N stay below it.
3. Cursor history stays in memory. A successful read changes the page; a failed read keeps the
   previous page. Refresh/detail return preserves the page and uses its fresh next cursor.
   New verification, changed access/account, denied access or expiry clears old page history.
4. An empty intermediate guest page can still offer another page. It must not claim that the
   customer's entire purchase history is empty. Filters apply only to the page being shown.
5. Order details show saved facts, items, available packages and a protected receipt action.
   Orders needing review link to the existing confirmation flow without granting write access.

At desktop widths the access panel sticks 24px from the top only when its full height fits.
Expanded help and short windows return it to normal flow; mobile always uses normal flow. The
results list is keyboard-scrollable within a bounded panel. Short windows use a taller page and
cap the list at 60% of viewport height so its controls remain reachable.

## 7. Order information and states

Show the full reference/copy action, saved items/options/quantities, captured amount/currency,
receipt availability, current supported status and when fulfillment was last checked.

**Payment received** requires completed capture evidence. **Order received** requires accepted
internal handoff evidence. Neither proves production. Preparation, production, shipment and
delivery need their own saved evidence. Holds, review, cancellation and refund states remain
distinct; payment history is not erased by a fulfillment cancellation.

Packages appear only when supported by saved release/tracking evidence. A label or tracking number
alone does not prove shipment; one delivered package does not prove complete delivery. External
tracking links use the existing validated projection. Keep saved data when updates are unavailable.

Do not invent progress percentages, arrival dates, carrier maps or background work. Distinguish
payment time, record update time and fulfillment-last-checked time, using a visible timezone.
Internal processing completion or a changed `updatedAt` does not prove production or delivery.
A missing receipt is unavailable unless saved evidence supports a more specific explanation.

## 8. Parcel Studio

The heading **Something for your whole group.** introduces future bulk enquiries for teams,
events and communities. **Browse the shop** is the available action and uses a working shop link.
There is no active form, sender, waitlist, quote request or missing contact-page destination.

The checklist and three process descriptions are local controls. Product interests, quantities,
sizes, destination and dates are details to keep handy for a future conversation, not promises of
availability, custom designs, discounts, minimum quantities, turnaround or delivery dates.

The decorative CSS parcel supports pause/resume and reduced motion. Essential text and actions
stay still. Dark translucent panels use backdrop blur and a dark fallback. Keep the standard
`backdrop-filter` declaration after the prefixed declaration: the installed Next CSS compiler
otherwise removed it. The focused compiler regression protects the actual served blur.

## 9. Accessibility and language acceptance

Keep fields labelled, keyboard controls visible and errors near the relevant input. The code field
supports paste and appropriate autocomplete/input mode. Focus moves to the code field when ready,
to order/list headings after navigation, and back to the email field after clearing access, even
when clearing fails. Initial loading must not steal focus. Disclosure focus stays on its button.

Use short result announcements rather than reading every row. Keep mobile search text at 16px,
actions at least 44px, long references/products readable, and the inset list keyboard-scrollable.
Verify useful states at narrow and desktop widths, including busy, empty, denied and error views.
Meaning must remain clear without color or motion, with readable text over glass and its fallback.

Follow the [language review](../docs/skills/language-review/SKILL.md) and
[project Taste guidance](../docs/skills/taste/PROJECT.md). Use the checkout-email and saved-status
wording consistently. Do not promise a sent email, live refresh, shipment or quote without the
corresponding operation and evidence. Rendered wording has been reviewed; this cleanup changes no UI.

## 10. What remains open

- Live guest email-code delivery and verification using an existing authorized test purchase.
- Full in-app browser receipt download, native 200% zoom, VoiceOver speech, physical-device and
  deployed acceptance. Keep these pending rather than inferring success from offline/UI checks.
- Wider release gates remain in the [release guide](SHOP_ALPHA_ORDER_FLOW_RELEASE_GUIDE.md),
  including the P0.6 ownership and remaining fixes linked above. This page guide does not authorize
  order creation, migrations, email sends or fulfillment changes.
- All-pages server search, bulk enquiry collection and optional long-lived emailed shortcuts are
  deferred. Future shortcuts expire after 90 days; replacing one invalidates the old link and its
  browser access. Existing offline code is not activated or removed by these pages. No extra page is required
  for this MVP. Keep any access hardening within existing confirmation and verification flows.
