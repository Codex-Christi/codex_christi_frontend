# Cart behavior

All cart surfaces use `useCartStore`. Components issue commands; they do not write to Django or merge cart arrays themselves.

- `model.ts` validates lines, applies local intent, compares server quantities, and consumes checkout snapshots.
- `repository.ts` stores versioned guest/account documents in IndexedDB transactions, migrates the legacy cart once, and keeps its recovery copy. A renewable database lease coordinates tabs without requiring HTTPS-only Web Locks.
- `controller.ts` serializes commands and synchronization. New edits remain over the last confirmed server snapshot. Storage outages retain commands in memory and display a warning; recovery replays those commands against the stored cart.
- `transport.ts`, `protocol.ts`, and the Next cart handler use only the existing Django cart endpoints. Credentials remain on the server and every request checks account ownership.
- `purchase.ts` exposes purchased quantities only after a completed, reconciled payment and a validated canonical snapshot. Local checkout snapshots and line identities protect later additions and re-added products.

## Rules

Guest quantities are added once on sign-in. Logging out selects a separate guest cart; account caches and pending changes remain with their owner. Remote changes are adopted automatically unless this device also has a competing unsaved edit for the same variant. Those competing quantities require a customer choice on the cart page; other variants can keep syncing.

The warning belongs to the device with the competing edit, rather than every device signed into the account. A clean device can display the saved online quantity without a warning. Visible pages check on focus, reconnection, and entry to the cart. Focused pages check every two minutes while browsing and every 30 seconds in the cart. Visible but unfocused pages check every five minutes while browsing and every minute in the cart. Checkout keeps its 30-second cart sync interval while visible. Hidden tabs pause periodic checks. This works on a local Wi-Fi HTTP address as well as localhost; each browser origin keeps its own session and device cache.

Additive writes with an unknown outcome are never blindly retried. A confirmed write with an interrupted confirmation read can be acknowledged by a later matching read. Existing Django APIs provide no operation IDs or conditional revisions, so a server-side race between independent devices cannot be eliminated by the browser. Detected ambiguity remains visible instead of silently increasing quantities.

Verified with a disposable cart: `add-items` increments quantity, `update-items` sets an absolute quantity, and removing an absent variant succeeds. Checkout always revalidates product availability and charges from canonical server data, regardless of cart synchronization status.

Offline support covers edits to known selections in loaded pages. It does not add an offline site shell. New cart persistence works without Web Crypto; encrypted legacy records that cannot be opened remain intact for recovery.

## Focused checks

From the repository root, run the cart suite with Next.js server support. It
checks the model, repository, transport, controller, purchase cleanup and cart
route using local fixtures. To run one section, add
`--test-name-pattern='cart model'` before the file path or use another section name.

```sh
node --require next/dist/server/node-environment --conditions=react-server --import tsx --test src/lib/cart/cart.test.ts
```

The standalone cart availability checks cover request validation and how
availability results affect checkout. Run them from the same directory.

```sh
node --import tsx --test src/components/UI/Shop/Cart/cartAvailability.test.ts
```

## Responsive cart rows

The full cart adapts to the width of its item list. Product names wrap in full, and
size, color and unit price stay beside the thumbnail. Narrow cards place the
quantity, removal and total below the product details. Wider cards move those
controls beside the details. The narrowest layout uses a named trash button with
a 44 px target. A divider separates items.

While the cart checks item availability and shipping, the saved product rows
stay visible. The order summary shows one status message and only the three
amounts use placeholders. The confirmed prices fill the same spaces and the
checkout action keeps its dimensions when it becomes available. An unavailable
item or a failed check can add the space needed for its warning and next steps.

On December 2, 2026, the fixture browser checks covered available, loading,
unavailable and error states at 320, 375, 768, 1024 and 1440 px. The product
rows, summary, amount rows and checkout action moved by 0 px when the quote
arrived. The isolated preview reported no clipped controls, horizontal overflow,
broken images or runtime errors. Its accessibility scan flagged the existing
feedback link's color contrast. The cart suite above passed 67 tests, and the
availability suite passed eight.

The browser review used a temporary synthetic bundle built with
`node --import tsx scripts/ui-review/sitewide/storefront-build.mjs` from the
repository root. The generated fixture HTML defined `globalThis.__dirname = '/'`
for one bundled dependency. With the same temporary `STOREFRONT_REVIEW_OUT`, run
the cart cases on an isolated local preview:

```sh
STOREFRONT_REVIEW_CASES=cart,cart-loading,cart-unavailable,cart-error \
STOREFRONT_REVIEW_WIDTHS=320,375,768,1024,1440 \
node scripts/ui-review/sitewide/storefront-check.mjs
```
