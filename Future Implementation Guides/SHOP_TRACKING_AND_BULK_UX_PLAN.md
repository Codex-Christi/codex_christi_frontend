# Shop order tracking and bulk orders: UX and implementation plan

Date: 2026-11-24; implementation updated 2026-11-25

Status: Order desk and Parcel Studio implemented locally; live email and deployed acceptance pending

## 1. Outcome and scope

Give guests and signed-in customers a convenient way to find an order and understand what is
happening inside Codex Christi. Payment, order receipt, preparation, required actions, production,
and delivery belong to one journey. Carrier tracking is an optional part of that journey.

Deliver two distinct tracking concepts and two distinct bulk-order concepts in the current dark
shop theme. The bulk page is an honest coming-soon page for a future contact flow. It does not
collect enquiries, promise quotes, or accept orders.

On 2026-11-25, the user approved **Order desk** and **Parcel Studio** as the visual directions.
After the wording reviews, the user explicitly authorized implementing both selected pages,
preserving the color scheme, contrast, and glass panels. Adapt the pages to the existing shared
header, navigation, footer, typography, and theme. Do not redesign those components or rename
their labels for stylistic consistency. Flag only genuine meaning or factual errors for review.

The MVP should reuse the current confirmation page, account history, sessions, and email-code
verification. Keep saved access state, replacement checks, and logout cleanup as narrow access
hardening work. The separate long-lived emailed shortcut and a standalone shortcut-opening page
are deferred from the MVP critical path. Previously approved 90-day/replacement rules remain
recorded for that future feature; its committed offline code is not removed or activated here.

The implementation adds the selected public pages and tracking-only access. Validation sent no
email, created no order, called no payment/fulfillment provider, wrote no database records, and
created/ran no migration. Existing P0.2 deployed E2E and live P0.4 acceptance remain pending.
Local UI and offline checks do not complete deployed P0.5 acceptance.

## 2. Source evidence and implementation checkpoint

The original audit found the gaps below. The selected pages now exist at
[`/shop/track-order`](../src/app/shop/track-order/page.tsx) and
[`/shop/bulk-order`](../src/app/shop/bulk-order/page.tsx). The implementation uses the existing shop
layout, fonts, comets, header, subnav and footer; their design and wording are unchanged.

| Existing piece                                                                                  | What can be reused                                                                                      | Gap to address                                                                                 |
| ----------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| [Shop subnav](../src/components/UI/Shop/ShopSubNav/subNavLinks.ts)                              | Existing Track order(s) and Bulk order(s) destinations                                                  | Tracking and bulk pages now resolve; the future contact page remains absent                    |
| [Domain routing](../src/lib/auth/domain-routing.ts)                                             | `/shop` app paths become root paths on the shop host                                                    | Tracking is now an allowed sign-in return path; hostile/foreign paths remain rejected          |
| [Account history reader](../src/lib/shop/orderHistory/reader.ts)                                | Fresh session, `userId` ownership, limited result pages and sort                                        | New tracking reader shares safe purchase projections; UI filters only the current five-row page |
| [History model](../src/lib/shop/orderHistory/model.ts)                                          | Saved items, captured money, receipt availability, customer references                                  | Tracking now resolves local and displayed references within verified scope                     |
| [History detail page](../src/app/shop/account-overview/order-history/[orderToken]/page.tsx)     | Order detail, receipt, items, saved delivery updates, status link                                       | Public Order desk uses the same saved purchase model; account history remains available        |
| [Confirmation page](../src/app/shop/checkout/confirmation/[orderToken]/page.tsx)                | Existing protected status and `view=details` behavior                                                   | Preserve no ownership claim/cart cleanup and account-switch data clearing                      |
| [Exact recovery](../src/lib/shop/checkout/checkoutRecovery/findEmailRecoveryCheckouts.ts)       | Verified email plus exact local token can recover a resolved paid order                                 | Does not resolve every displayed order-number format                                           |
| [Email-only recovery](../src/lib/shop/checkout/checkoutRecovery/findUnresolvedPaidCheckouts.ts) | Existing unresolved-paid recovery lookup                                                                | Deliberately limited to three unresolved purchases; not a general history lookup               |
| [Guest linking](../src/lib/shop/orderHistory/guestLink.ts)                                      | Bounded lookup pattern for local/displayed references with verified checkout email                      | Reuse lookup only; tracking must not perform its ownership-claim operation                     |
| [Code challenge utility](../src/lib/shop/checkout/checkoutRecovery/recoveryChallenges.ts)       | Hashed, single-use codes; 10-minute expiry, 60-second resend limit, five guesses and serialized updates | Tracking uses a distinct email/reference/browser/viewer scope with no payment authority        |
| [Saved fulfillment projection](../src/lib/shop/checkout/readCustomerFulfillmentMilestone.ts)    | Evidence-based current stage and hold/cancellation checks                                               | Tracking's saved-read adapter adds verified package details without changing the shared reader |

The recovery-summary response includes raw receipt fields and a Django payment-save identifier and
is not reused as a tracking response. The new [tracking reader](../src/lib/shop/orderTracking/reader.ts)
constructs a limited customer response from saved purchase/milestone projections. Raw ledger rows,
addresses, provider responses, receipt storage links and payment-save identifiers stay server-side.

### Local implementation — 2026-11-25

- Order desk supports signed-in purchases and guest email-code access, with or without a full
  order number. The email-only path includes completed paid purchases. The older unresolved-only
  recovery helper remains unchanged and is not used as general tracking history.
- Exact lookup matches the local token or displayed reference inside the verified email scope.
  Ambiguous references are rejected. Reads use at most six rows for a five-row page and two rows for
  an exact match. Names, items/options, dates and paid totals filter only the authorized current
  page, which the UI states explicitly. It does not add a global people/order search.
- The existing OTP store and mail utility serve explicit code requests. Requesting a code does
  not query purchases or reveal an order count. Verification uses a separate purpose and exact/full
  scope. Tests replace mail, data access and receipt signing; no real code was requested during QA.
- Encrypted, HttpOnly `order-tracking-pending` and `order-tracking-access` cookies bind access to
  the checkout-browser nonce and current viewer. Read access expires after 30 minutes, or earlier
  when a signed-in session expires. It grants no payment, ownership-claim or recovery permission.
  Replacement overwrites the browser cookie; logout clears both tracking cookies and the nonce.
- Private UI state and in-flight requests are discarded on account changes, clearing access and
  expiry. Details can shorten the original list deadline. Saved filters/fields do not follow a new
  account. Order data is kept in memory, not browser storage or sensitive query parameters.
- Parcel Studio is the approved coming-soon page, with the real shop link, local checklist/process
  controls, CSS parcel animation, pause/resume and reduced motion. It has no enquiry form or sender.
- Both pages use dark translucent panels, backdrop blur, readable blue/white text, clear focus
  states and a solid dark fallback. No new libraries, separate tracking database or schema changes
  were added. Existing footer placeholder destinations are outside this page implementation.

| API under `/next-api/shop/order-tracking` | Purpose                                                                                 |
| ----------------------------------------- | --------------------------------------------------------------------------------------- |
| `GET /`                                   | Fresh account or verified-email page of saved orders; no private results without access |
| `POST /request`                           | Explicit code request; neutral result and bounded attempts                              |
| `POST /verify`                            | Consume the scoped code and issue short-lived read access                               |
| `DELETE /`                                | Clear tracking access and pending code cookies                                          |
| `GET /[orderToken]`                       | Authorized saved order details                                                          |
| `GET /[orderToken]/receipt`               | Recheck access and use existing private receipt signing                                 |

Account list, detail and receipt requests carry `access=account` so an earlier email grant does not
replace account ownership scope. Mutations require the same origin. Private replies use `no-store`
and vary by Cookie. GET handlers do not call PayPal, Django, Merchize, or fulfillment mutations.

A tracking-specific [saved-data adapter](../src/lib/shop/orderTracking/savedMilestones.ts) reuses
the committed stage/hold/cancellation projector, correlates one limited saved-data query, and
exposes package details only after verified release. This keeps the change independent of other
chats' unfinished history refactors. Unused historical-update placeholders were removed from the
tracking response; the rendered order facts and package view are unchanged.

Initial verification: 48 focused offline tests passed across the new backend/UI/bulk/auth boundaries and
affected existing auth checks. Targeted ESLint, TypeScript and formatting passed. The ordinary
checkout test command now includes the new regression folders. In-app browser checks on port 3001
confirmed the real shared shell, account list/saved details at desktop and 390px, guest data hiding,
the missing-reference explanation, and bulk checklist/pause controls. No receipt download, email
request, order operation, provider refresh, migration or deployment was performed.

The Parcel Studio isolated render additionally passed 12 states at 320/390/768/1280, keyboard
controls and reduced motion. Its primary button contrast was 5.86:1 and secondary text exceeded
5:1 in a conservative translucent-panel check. Order desk additionally passed 44 states at the same
widths, including long names/references, wrong codes, empty/search states, private details, split
packages, unavailable updates and keyboard flow. A narrow item-row issue was corrected so long
titles retain a readable column and prices sit below them. Its primary button contrast was 5.97:1;
secondary text was at least 5.41:1 and links 4.95:1 against the conservative bright-backdrop check.
The isolated render reported blur of 16px for tracking and 18px for bulk; the served bulk CSS needed
the follow-up correction below. Screenshots, synthetic request logs and
results are in `/private/tmp/codex-order-desk-actual-review/` and `/private/tmp/codex-bulk-actual-review/`.

The rendered Order desk copy also passed a contextual language review. Vale/Harper reported only
the synthetic buyers' surnames and “Track package” beside the following package heading; these
were reviewed as proper names and separate controls/sections, not rewritten blindly. The existing
shop wording and the approved Parcel Studio copy were checked in the rendered pages. Shared
footer placeholder links remain a separate follow-up; the existing secondary-nav page links work.

### Panel and pagination follow-up — 2026-11-25

- Removed the extra line above “Track your orders.” The results heading, counts and spacing are
  smaller; mobile search text stays 16px and actions retain 44px tap targets.
- The heading, current-page counts, search and filter sit above a bounded, keyboard-scrollable
  order list. Previous/Next and Page N sit below it. On ordinary mobile and desktop heights, the
  panel fits the viewport with room for the list. Short windows use a taller page layout with the
  list capped at 60% of viewport height, keeping the controls and rows reachable.
- Five orders appear per page. Cursor history stays in browser memory, changes only after a
  successful read and preserves the page on refresh/detail return. Failed reads keep the prior
  page. New verification, changed access/account, expiry or denied access clears the old history.
  Refreshing or revisiting a page uses its fresh next cursor. An empty intermediate guest page
  offers further pages without claiming that all purchase history is empty.
- At desktop widths, the access panel sticks 24px from the top only while its full height fits
  the window. Expanded help and short windows can return it to normal flow; mobile is always in
  normal flow. A tracking-only overflow correction lets viewport sticking work without changing
  the navigation or overflow behavior on other pages.
- Fixed real bulk blur: Next's CSS processing removed the standard declaration when the prefixed
  declaration appeared last. Putting the standard declaration last preserves both. The served
  page now shows blurred comets; panel colors, tint and the dark fallback are unchanged. A test
  runs the installed CSS compiler so the same failure is caught offline.

The follow-up passes 54 focused offline tests, including five new paging/access/structure checks
and the compiled-blur regression. The search test also checks a short screen-reader result count
without announcing every row. TypeScript, targeted ESLint, formatting and the copy review pass;
the copy check's repeated “page” finding concerns separate pagination labels.
In-app checks at 320/390/768/1280px confirmed no horizontal overflow, readable 16px mobile input
text, compact controls, working page navigation, and a bounded list. At 390×844 the list receives
478px of the 810px panel. Desktop keyboard scrolling changed the list offset from 0 to its 202px
limit while heading, filter and pagination coordinates stayed unchanged. The access panel stuck
24px from the top and returned to normal flow when the window became too short. The real bulk
page now computes and paints 18px blur. Live-email and deployed acceptance remain pending.
No emails, orders, provider changes or migrations are part of these checks.

### Footer, receipt and accessibility follow-up — 2026-11-25

- The footer's tracking destination now uses the existing shop link component: `/shop/track-order`
  on localhost and `/track-order` on the shop host. Keyboard navigation from the bulk page reached
  the local tracking page. Other chats' footer label/About edits remain separate.
- Clearing order access now moves focus to the newly enabled email field after the request ends,
  including when clearing fails. Initial page loading does not move focus to that field. Two
  offline tests cover both access-change buttons and preserve the previous focus on initial load.
- An existing signed-in purchase displayed its saved details and receipt action. The in-app
  download controls stalled, so browser download completion is not claimed. A bounded read-only
  check selected only that purchase's saved receipt fields, used the existing validator/signer,
  and retrieved a valid 4,648-byte PDF with HTTP 200. No receipt was generated or changed; no
  signed URL, storage key or customer details were recorded, and no PDF was saved to disk.
- A fresh HTTP request without login cookies received 403 from the same local receipt route,
  with private/no-store caching and no redirect. This is real receipt-access/storage evidence,
  separate from offline fixtures; it does not prove guest email delivery or deployed acceptance.
- Live keyboard checks covered access reset, email-to-order-number Tab order, the missing-reference
  control, bulk disclosure Enter, pause/resume Space, and the footer link. Disclosure focus stayed
  on its button. Live reflow at 640×400 and 320×640 had no horizontal overflow, unnamed main-page
  buttons/links, or missing scroll area. These checks do not establish native zoom or speech.
- Native Codex access was blocked and Brave access was denied by the computer-use tool. The user
  chose to keep native screen-reader checks pending. Actual VoiceOver speech, native 200% zoom,
  physical-device checks and full browser receipt download remain unverified. Do not mark them
  passed from the accessibility tree or responsive screenshots. An enlarged-text fixture could not
  be opened because the browser URL policy blocks local files; it was removed without bypassing
  that restriction. No enlarged-text result is claimed.

All 56 focused offline tests passed, including the 15 tracking UI tests and both new focus
regressions. TypeScript and targeted ESLint passed. The edited footer blocks introduce no formatting
differences; three pre-existing SVG wrapping differences were left unchanged.

The local changes do not send email, create orders, change provider state or run migrations.
P0.2 deployed E2E, live P0.4 and full P0.5 acceptance remain pending. P0.6 was not started in this
follow-up; only the first three authorized tasks were handled.

Source observations include other chats' current working changes. They are findings, not a claim
that those changes are committed, deployed, or owned by this chat.

## 3. Research and design references

| Reference                                                                                                  | Observed pattern                                                                               | Application here                                                                                                    |
| ---------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| [Nike order help](https://www.nike.com/ie/help/a/order-tracking)                                           | Account orders and guest order-number/email entry                                              | Offer two clear entry paths; add this project's existing email verification before private results                  |
| [Apple order help](https://www.apple.com/shop/help/viewing_changing_orders)                                | Order status includes processing and preparation, not only shipment                            | Keep order progress primary and delivery as a later subsection                                                      |
| [Baymard self-service research index](https://baymard.com/research/self-service)                           | Treats guest order tracking, order lists, receipts, and status emails as one self-service area | Connect entry, list, and detail; no paid research findings or conversion claims are assumed                         |
| [GOV.UK email confirmation](https://design-system.service.gov.uk/patterns/confirm-an-email-address/)       | Explain why verification is needed and let users correct their address                         | Clear checkout-email label, edit-address action, accessible code errors                                             |
| [OWASP recovery guidance](https://cheatsheetseries.owasp.org/cheatsheets/Forgot_Password_Cheat_Sheet.html) | Consistent pre-verification responses and bounded recovery                                     | Avoid revealing whether an order/email exists before verification; this adapts recovery guidance to order discovery |
| [W3C pause/stop/hide guidance](https://www.w3.org/WAI/WCAG22/Understanding/pause-stop-hide.html)           | Users need control over persistent moving content                                              | Pause control and reduced-motion fallback on the bulk animation                                                     |

Local visual references:

- `/Users/devsantorz/Documents/Codex Christi_v5.free` and its mobile companion are Lunacy files,
  likely the reference described as “LunarC.” They were read as archives, not changed. The desktop
  preview and component data show layered surfaces, rounded controls, and blue interaction states.
  The tracking button component uses a 20px corner radius and blue `#2576CE`/`#0085FF` states.
- [The shop 404](../src/app/shop/not-found.tsx) and its [cube](../src/components/UI/Shop/404PageComponents/Cube.tsx)
  supply the floating geometric idea. Reuse the sense of depth, not the error message, neon palette,
  or “404” framing on a coming-soon page.
- The workspace's project language review and GPT Taste references inform hierarchy, contrast, responsive
  layout, and distinct compositions. The current dark shop theme is authoritative. Transactional
  tracking stays compact; the bulk placeholder has more visual expression.
  Cinematic scroll-pinning and unrelated marketing sections would slow the main task and are omitted.

These are design inferences, not proof of usability. Interactive comparison and later user testing
remain necessary before claiming that one variant performs better.

### Theme contract: preserve the actual shop

The user confirmed “Match the current dark theme.” The prototypes must use the existing shop
identity, not introduce a new visual brand. Variants differ in layout and interaction.

- [Root typography](../src/app/layout.tsx): local Inter for body text, OCR Extended for the site's
  distinctive display treatment, and Nico Moji where used as an accent. Embed/reuse these assets
  in previews. GPT Taste's generic font preferences do not override the site's actual typography.
- [Shop shell](../src/components/UI/Shop/Nav/Navbar.tsx): the existing shop logo at left, product
  search on desktop, and country/account/cart/wishlist controls on the right. Preserve the
  secondary helper/category navigation and its mobile collapse pattern.
- [Shop subnav](../src/components/UI/Shop/ShopSubNav/index.tsx): Bulk orders and Track orders remain
  recognizable beside the existing categories. Do not substitute an unrelated editorial navbar
  or a newly invented C monogram.
- [Page background](../src/components/UI/general/CometsContainer.tsx): black with the existing
  comet artwork. Glass panels use translucent charcoal, readable white/light text, restrained
  borders, and the shop's blue `#0085FF`/`#2576CE` interaction accents.
- Reuse the actual logo and existing assets across every variant. Distinguish compositions through
  layout and interaction while preserving the same typography, blue palette, and dark surfaces.
  Decorative geometry may echo the 404 cube without obscuring forms or changing page meaning.

## 4. Architecture decision: public entry with shared protected views

| Approach                                                                   | Advantages                                                     | Costs and risks                                                                | Decision                                                     |
| -------------------------------------------------------------------------- | -------------------------------------------------------------- | ------------------------------------------------------------------------------ | ------------------------------------------------------------ |
| Redirect every visitor to Order History                                    | Smallest route change; uses existing owner controls            | Guests meet a sign-in wall; cannot find their guest purchases                  | Useful account shortcut, insufficient as the public solution |
| Public tracking entry with shared readers and existing detail/confirmation | Handles guests and accounts; one order truth and one lifecycle | Requires scoped guest lookup, reference normalization, and a clear return path | Recommended MVP architecture                                 |
| Independent tracking suite/database                                        | Independent screens and search                                 | Duplicates permissions, statuses, recovery, receipts, and maintenance          | Unnecessary for this MVP                                     |

The implemented pages are under `src/app/shop/track-order` and `src/app/shop/bulk-order`.
`CustomShopLink`/host routing keeps public shop URLs as
`/track-order` and `/bulk-order` on the shop host and `/shop/...` on the main/local host.

For signed-in users, show their order list or provide a direct “Your orders” path using the existing
owner-scoped reader. Order desk renders the shared purchase projection through its protected
tracking detail route. Orders needing review link to existing confirmation with `view=details`;
guest customers may need another verification for that separate recovery/correction flow. Tracking
does not expand the read grant into write/recovery authority. Route parameters identify an order;
they never grant access.

```mermaid
flowchart TD
  Entry[Track orders] --> Account[Signed-in account]
  Entry --> Guest[Guest lookup]
  Account --> Owned[Existing owner-scoped history reader]
  Guest --> Code[Verify email used at checkout]
  Code --> Scoped[Bounded lookup inside verified access]
  Owned --> Detail[Shared customer order details]
  Scoped --> Detail
  Detail --> Receipt[Protected receipt]
  Detail --> Progress[Saved payment and preparation states]
  Detail --> Delivery[Delivery updates when available]
```

Do not put email, name, verification code, payment identifiers, or sensitive search values into URL
parameters. Allow only bounded presentation state such as an approved status/sort/tab and opaque
pagination cursor. Clear stale results and abort reads on logout, account change, or new verification.

## 5. What customers can use to find an order

| Information                              | Public entry                                             | After email verification or signed-in ownership                                                |
| ---------------------------------------- | -------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| Full order number/reference              | Accept it as a lookup hint together with checkout email  | Resolve exact local token or displayed order reference within the authorized scope             |
| Email used at checkout                   | Start verification; show no match count or order details | Scope a list to that verified email                                                            |
| Customer/recipient name                  | Never a global lookup or proof of access                 | Optional filter within authorized purchases, using an approved saved name field                |
| Product name, size, color, quantity      | Do not reveal matching orders                            | Filter trusted saved purchase items; do not use the current cart/catalog                       |
| Purchase date/date range                 | Optional hint, not authentication                        | Filter the authorized order list; state whether dates refer to payment or checkout creation    |
| Paid amount and currency                 | Not authentication                                       | Optional refinement; do not total or compare mixed currencies as though they were one currency |
| Order state                              | No private counts before verification                    | Filter verified orders by action needed, active, complete, or refund evidence                  |
| Tracking number                          | Not the main system-order identifier                     | Optional later cross-reference if it exists in verified saved package data                     |
| Phone, postcode, provider transaction id | Do not add as public discovery methods                   | Defer; do not ask for card details, passwords, or private provider identifiers                 |

Eight-character support labels are not unique order keys. Prompt for the full reference shown in
the email. Once verified, an ambiguous reference must show a safe selection or a clear ambiguity
message; never choose an arbitrary record. A bounded `OR` lookup should match the local token and
displayed reference with verified email/owner conditions applied to the entire query, using the
existing guest-link resolver pattern without calling its mutation.

Tracking now filters saved buyer name, reference, items/options, date text and paid total within the
authorized current page. The UI says “Search this page.” The original account-history reader and
unresolved-only recovery are unchanged. All-pages server search, dedicated date ranges and advanced
amount queries remain outside this small implementation; they must not use unbounded JSON scans.

## 6. Guest and account journeys

### Guest with a reference

1. Enter the full order reference and email used at checkout.
2. Request a code through the existing challenge machinery with a tracking-specific scope.
3. Return the same neutral pre-verification response whether an order matches or not. Apply
   consistent timing, per-email/IP limits, resend cooldown, attempt budget, and cancellation.
4. Verify the code server-side. Bind access to the verified email, intended order, current browser,
   and current account/viewer where applicable. A browser `verified` flag proves nothing.
5. Resolve the exact reference inside that scope and open protected details. Expose only customer
   fields and authorized receipt paths. Do not claim the order into an account or clear the cart.

### Guest without a reference

Offer “I don’t have the order number” rather than a dead end. Verify the checkout email first.
Current recovery can show at most three unresolved paid purchases; it cannot serve normal
completed/delivered history. Preserve that recovery behavior.

The new tracking reader lists paid orders across stages, including completed purchases, after a
code requested without a reference is verified. Its 30-minute read grant uses existing encryption,
binds the email scope to the browser/viewer, and is cleared on logout. A code requested with an exact
reference cannot expand into full email history. It does not repurpose payment proof or require
the deferred 90-day shortcut. Offline access/query checks cover those boundaries; real email
delivery acceptance remains pending.

The archived prototype showed the unresolved-only limitation while that was the only existing
reader. The implemented page now explains and uses full verified-email purchase history. Do not
copy the old prototype caveat back into the application.

### Signed-in customer

Use the fresh account session and `userId` ownership. Load only owned purchases on the server;
filter the current limited page in the browser. Offer “Find a guest order” as a separate verified-email path.
Do not silently attach guest purchases or query another customer's orders by changing a URL.

Existing explicit guest-to-account linking can remain available in its current flow; it is not a
side effect of tracking. Account switches must immediately hide prior results while new reads load.

## 7. Order information and states

The main view should answer: which order, what was paid, what happened, whether the customer needs
to act, and when the information was saved or checked. Include full reference/copy action, saved
items/options/quantity, actual captured amount/currency, receipt availability, and a clear status.

Use saved evidence for these stages, only where the current state supports them:

- Payment received: completed capture evidence, not an authorization or browser success message.
- Order received: accepted internal order/handoff evidence; not proof of production.
- Waiting for preparation or sent for preparation: distinguish queueing from verified release.
- In production: provider evidence must support this state.
- Shipment started, tracking available, delivered: package/order evidence must support each claim.
- Action required, under review, fulfillment on hold, refund recorded: distinct exception paths,
  shown beside the journey rather than forced into a made-up percentage.

Do not turn milestone count into “60% complete.” Do not invent arrival dates, countdowns, speed
scores, or carrier maps. A payment/order can need review before any shipment exists.

Delivery appears only when available, grouped by package for split shipments. One delivered
package does not mean every package is delivered. Preserve saved data when refresh is unavailable,
show a checked-at time, and keep explicit refresh separate from ordinary status reads.

Distinguish event time, order-record update time, and fulfillment-last-checked time. Internal
completion and a changed `updatedAt` do not establish production or delivery. Use an explicit
timezone consistently. Missing receipts remain “Receipt is being prepared” only when saved payment
evidence supports it; otherwise use an unavailable state without promising background work.

## 8. Two tracking concepts

| Concept       | Layout and interaction                                                                  | Best fit                                        | Trade-off                                           |
| ------------- | --------------------------------------------------------------------------------------- | ----------------------------------------------- | --------------------------------------------------- |
| Order desk    | Compact lookup/workspace with clear account/guest entry and order summary beside detail | Fast repeat checking; strong desktop efficiency | Needs careful stacking on small screens             |
| Order journal | Guided lookup followed by an editorial order timeline and progressive detail            | Calm first-time use and mobile reading          | Can require more vertical movement for repeat tasks |

Both use the current dark shop canvas, readable light text, the actual shop typography, blue
interaction accents, and charcoal glass depth. They present system progress first. The sample code/results are local simulations; no code
is delivered and no real customer data is loaded. Name-based discovery remains behind verification.

The first design pass compares complete, genuinely different compositions rather than recoloring
one component. Tracking uses short labels, clear focus, and a compact task area. Bulk concepts can
use more expressive geometry without carrying that motion into the transactional timeline.

## 9. Two bulk-order concepts

| Concept         | Visual approach                                                   | Interaction                                              | Production meaning                             |
| --------------- | ----------------------------------------------------------------- | -------------------------------------------------------- | ---------------------------------------------- |
| Parcel studio   | Existing dark shop shell with a suspended translucent parcel/cube | Pause motion; reveal what to prepare                     | Bulk enquiries are coming soon                 |
| Gathering table | A dark glass workshop/grid composition with grouped parcels       | Explore a future enquiry checklist/process; pause motion | Same honest placeholder, different composition |

The actual placeholder should offer a working “Back to shop” link. Since `/shop/contact-us` is
absent, do not point a primary CTA there. Describe “Contact flow coming soon” as status; do not
pretend a disabled form can send, subscribe, reserve stock, or request a quote.

Future contact planning may include name, email, organization, product interest, approximate
quantity, size mix, destination, and an optional required date. These are not collected now. Make
no promises about discounts, minimum quantity, turnaround time, stock, or delivery dates.

Pause persistent animation, honor reduced motion, and use transform/opacity rather than layout
animation. Keep essential text and actions still and accessible. Geometric animation is decorative,
not a loading signal or a promise that a bulk service is processing a request.

## 10. Accessibility and language acceptance

- Readable light text on dark/glass surfaces; target WCAG AA text contrast and distinct control borders.
- Meaning is conveyed with text/icons as well as color. No low-contrast essential labels.
- Keyboard-operable forms, clear focus, labelled fields, announced result/error states, and a
  code input that supports paste and appropriate autocomplete/input mode.
- Return focus sensibly after verification, edits, expanded details, and errors. Keep errors near
  their fields and preserve safe entered values; clear confidential results on access changes.
- No clipping or horizontal page overflow at 320, 390, 768, and 1024 CSS pixels. Check touch target
  separation, long references/names/products, enlarged text, and mobile reading order.
- “Email used at checkout,” “Order number,” “Verify email,” “View order,” and “Your orders” are
  consistent terms. An entered name, current profile email, or order reference does not prove access.
- Do not promise a sent message, live provider refresh, shipment, discount, or quote unless that
  operation and its evidence actually exist. Prototype labels clearly identify sample behavior.

### Parcel Studio wording review — 2026-11-25

The earlier review used the project language-review skill and Vale/Harper on rendered text.
Those checks help with grammar and familiar wording; they do not prove that the page sounds like
Codex Christi. The user wants a stronger editorial pass grounded in the site's themes of creating,
connecting, and community. The existing Home and About pages supply that context, without making
their formal descriptions or every current sentence a model to copy.

The following wording is now applied to the existing Parcel Studio preview only. The application
has not changed:

| Element            | Previous wording                                                                                         | Updated wording or treatment                                                                |
| ------------------ | -------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| Main heading       | Made for more people.                                                                                    | Something for your whole group.                                                             |
| Introduction       | One idea, shared. A contact flow for larger orders is on its way.                                        | Planning something for your team, event or community? Bulk orders are coming soon.          |
| Supporting text    | When it opens, you’ll be able to tell us what you have in mind and share the details in one place.       | For now, browse the shop and note the items, quantities and sizes you have in mind.         |
| Checklist control  | What to prepare                                                                                          | Details to keep handy                                                                       |
| Repeated status    | Contact flow coming soon                                                                                 | Use one clear coming-soon message; remove repeated internal process wording.                |
| Decorative slogans | A simpler conversation, planned. / We’re making space for it. / Thoughtful pieces. Shared possibilities. | “For when enquiries open.” / “A way to get in touch.” / Removed the invented footer slogan. |

Keep **Browse the shop** as the available action. Explain once that bulk requests are not open.
Keep future quantities, sizes, destination, and dates as discussion details, not promises of
availability or delivery. Do not imply a custom-design service merely by asking for “design ideas.”
No active form, email, price, discount, minimum quantity, notification, or launch date is promised.

The illustration's screen-reader label was corrected from “A softly moving white parcel illustration”
to “A decorative parcel illustration.” The description now remains accurate when motion is paused
or reduced. The checklist no longer implies a custom-design service, and the coming-soon message
describes a planned contact form rather than claiming active preparation.

The existing navigation stays as it is. Labels such as “Headwears” and “order(s)” are not a reason
to broaden this work. The initial proposed copy passed the local Vale/Harper check with no findings.
The applied copy was then checked in 12 rendered states at 320, 390, 768, and 1024 pixels, including
the checklist, all three process descriptions, keyboard pause/disclosure, and the local navigation
note. Reduced-motion behavior was checked separately. One long process label was shortened to
“Talk it through” to fit the existing mobile layout. No page/text overflow or runtime errors remained.

Vale/Harper reviewed the rendered text. Its only finding was the existing “Headwears” navigation
label, which was retained under the user's scope. Fingerprints confirmed unchanged styles, headers,
navigation, the unselected Gathering table variant, and both tracking concepts. Evidence is in
`qa/parcel-copy-checks.json`, `qa/parcel-copy-check.mjs`, `qa/parcel-copy-review.txt`, and mobile/desktop
screenshots beside the prototypes. This validates local copy and interactions, not real enquiries,
emails, orders, providers, or application deployment.

### Order desk wording review — 2026-11-25

The same contextual wording review was applied to Order desk after the user asked about it.
Transactional copy stays direct: it helps a customer find an order, understand the email check,
and identify the next available action. It does not need another slogan or an explanation of
internal access rules in every label.

| Previous wording                                    | Updated wording or treatment                                                                                                          |
| --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| Continue securely                                   | Continue                                                                                                                              |
| Your verified orders / Search these verified orders | Your orders / Search your orders                                                                                                      |
| All verified orders                                 | Back to orders                                                                                                                        |
| View receipt                                        | View sample receipt, matching the preview's actual behavior                                                                           |
| verified checkout-email scope                       | Sample orders found with the entered details                                                                                          |
| Preview an edge case                                | Try a sample problem                                                                                                                  |
| For an older order, use its order number            | Explain that email-only lookup covers paid orders still awaiting completion; a completed order needs its order number in this preview |

The code prompt now gives the immediate task and points to the sample code. Sample/no-email
notices, wrong/expired-code messages, saved timestamps, payment/preparation/shipment distinctions,
and receipt disclaimers remain. The revised empty-search helper offers the actual available action
to clear the search and filters. The wider verified-email history reader remains future work;
wording does not remove that gap or claim full guest history is implemented.

The updated preview passed 48 measured states across 320, 390, 768, and 1024 pixels. Checks included
guest/account access, missing/unknown references, wrong/expired sample codes, email-only limits,
search/empty results, receipt/review/delivery details, saved updates when new updates are unavailable,
access reset, keyboard Enter, and reduced motion. No page/text overflow or runtime errors remained.
Styles, headers/navigation, sample order facts, the Order journal markup, and the bulk preview were
unchanged. Shared rendering also preserved Order journal's existing labels in guest/account checks.

Vale/Harper reviewed the rendered text. Nine advisory findings concerned sample names, the correct
product adjective “Everyday,” and adjacent button labels joined by text extraction; these were
reviewed in context and retained. Evidence is in `qa/order-desk-copy-checks.json`,
`qa/order-desk-copy-check.mjs`, `qa/order-desk-copy-review.txt`, and mobile/desktop screenshots beside
the prototypes. Application routes, real verification, emails, orders, providers, and migrations
were not changed or exercised.

## 11. Few-pass implementation order

### Design pass — completed

Complete source/UX audit, compare alternatives, record access boundaries and missing capabilities,
and deliver all four interactive concepts together. The user selected Order desk and Parcel Studio
on 2026-11-25. Both selected previews received wording updates and rendered checks.
The user then explicitly authorized implementing both selected pages. No further design variants
or shared-navigation redesign were requested.

### MVP implementation batch — completed locally

1. Added both public pages within the existing shop shell, and the narrow tracking sign-in return path.
2. Built Order desk and Parcel Studio with the approved dark identity, glass panels and solid fallbacks.
3. Added exact/full-email read scopes, protected list/detail/receipt routes, ambiguity rejection and
   limited pages, using existing purchase projections, code challenges and receipt signing.
4. Added clearly labelled current-page name/reference/item/date/amount filters and status controls.
5. Kept tracking access separate from payment, ownership linking and recovery/correction permissions.
6. Added expiry, account-change/reset cancellation, form-data clearing and logout cookie cleanup.
   Added no standalone database or schema; kept optional 90-day shortcuts inactive.

### One verification and release pass

Focused offline and UI checks are recorded in section 2. Runtime code requests use the existing
mailer only after an explicit form submission; agent QA did not submit that form. Live guest
verification and deployed acceptance need a later approved email check with an existing test
purchase. No new order is needed or authorized. P0.2 deployed E2E, live P0.4 and full P0.5 acceptance
remain pending. Preserve other chats' payment/fulfillment work and shared-file edits.

## 12. Test and edge-case matrix

| Area                 | Required checks                                                                                                                                                                                                                       |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Access               | Unknown/tampered reference, wrong email, pre-verification result/count leakage, account mismatch, changed URL, guest grants granting no payment permission                                                                            |
| Verification         | Wrong/expired/reused code, paste, resend cooldown, attempts exhausted, concurrent verification, different scopes, email correction, inaccessible inbox with no name/phone bypass; use owning account or a later verified support path |
| Reference resolution | Local token, displayed order number, ambiguous duplicate, shortened label, missing reference, resolved purchase, legacy purchase without snapshot                                                                                     |
| Search               | Only authorized rows, pagination with filters, long input, date boundaries/timezones, amount/currency separation, name collisions, loaded-page limits                                                                                 |
| Order facts          | Capture pending/uncertain, paid but receipt unavailable, delayed handoff, action/hold/refund, no production proof, stale saved status                                                                                                 |
| Delivery             | No tracking, label created but not shipped, split packages, partial delivery, stale/unavailable refresh, validated external tracking URLs                                                                                             |
| Lifecycle            | Logout, account switch while reading, cancelled fetch, browser back, expired access, no cart/draft cleanup or ownership claim from viewing                                                                                            |
| Performance          | Bounded queries, cancellation, no unbounded JSON scans, no provider calls or mutations from GET, reuse saved updates, no unnecessary animation dependencies                                                                           |
| Bulk placeholder     | No enquiry/quote/email/stock operation, real back-to-shop destination, honest coming-soon copy, pause and reduced-motion behavior                                                                                                     |
| Responsive UI        | 320/390/768/1024 widths, keyboard/focus, enlarged text, long references, error/loading/empty states, state labels beyond color                                                                                                        |

## 13. What this pass proves and leaves open

Research and source findings justify a reusable public entry, not a new order system. Interactive
prototypes demonstrate proposed UX with sample data. Their behavior does not prove production
authentication, email delivery, broad verified-email search, database behavior, or provider status.

The initial design pass inspected the source design file without modifying it. The later authorized
implementation added local page routes and tracking-only access as recorded in section 2. Payment,
fulfillment processing and other chats' work remain unchanged by this implementation.

The final dark-theme prototypes passed browser checks across 40 measured states at 320, 390, 768,
and 1024 CSS pixels. Checks covered guest verification including a wrong code, native Tab/Enter
use, signed-in preview, private result reset, filtering, journal switching, sample receipt views,
bulk disclosure, Space-key pause, and reduced motion. No page overflow, offscreen controls, or
JavaScript runtime errors were detected. The actual Inter/OCR/Nico font bytes and shop logo were
checked against the source assets. The local preview used installed Lucide icons to supply the
documented host icon global while outside network requests were blocked.

Vale/Harper reviewed the rendered copy. Suggestions for sample names, the product adjective
“Everyday,” the existing “Headwears” category, and a text-extraction join were reviewed in context;
they were not blindly rewritten. This is not a full accessibility audit: manual screen-reader,
physical-device, native design-control persistence, and production access/email tests remain open.

Evidence is saved with the prototypes in this chat's visualization directory: `qa/prototype-checks.json`,
`qa/check-prototypes.mjs`, `qa/copy-review.txt`, and the desktop/mobile screenshots. The two fragments
contain no fetch, XHR, or WebSocket operations and load no real customer records.

The selected pages and scoped tracking reader are implemented locally. Saved receipt retrieval and
unauthenticated denial are checked as recorded in section 2. Remaining acceptance work is live email
verification, full browser receipt download and native/deployed accessibility checks under later
authorization; no order creation or migration is authorized. Broad all-pages search,
custom bulk enquiries and the optional long-lived shortcut remain outside this implementation.
Existing live release gates remain pending. The old prototype tests above are historical design
evidence; section 2 owns the actual application verification record.
