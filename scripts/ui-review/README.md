# Local UI review

Run these checks from the Codex Christi repository root. They use local React components, the existing styles, Inter and OCR fonts, Playwright, and axe-core. They do not install or download anything.

The [account](#synthetic-account-journey-checks) and [storefront](#storefront-preview-checks)
sections below contain the commands previously listed in `sitewide/account-README.md` and
`sitewide/storefront-README.md` in the November review records.

## Review results

Each checker prints its results directory. A routine run gets a fresh directory under the system
temporary directory. To compare runs or keep evidence for a handoff, set `UI_REVIEW_REPORT_ROOT`
to a directory you want to retain. Use a fresh root for a new review. Reuse the same root and label
when resuming a partial run. The preview build directories use their existing `*_OUT` settings.

Keep the result JSON and the screenshots that establish a baseline, an approval or a failure.
Record the relevant case, width and result in the owning guide. Historical proposals keep their
recorded approval status.

### November 2026 evidence

The local archive `.deploy/reviews/ui-review-history-2026-11.bundle` preserves all 2,773
original report files. On November 30, a restore matched every file's contents and executable
bit. The working collection keeps the approval records, baselines, patches, galleries, recorded
failures and account consolidation inputs. Of the intermediate screenshots, 285 have later
passing captures of the same case and width, and 11 have byte-identical retained captures.
Those 296 screenshots can be viewed in the archive with their original paths.

To browse the complete collection, run this from the repository root. Git restores the evidence
in a fresh temporary directory and prints the path to its review index.

```sh
review_copy=$(mktemp -d) &&
  git clone --quiet --branch evidence ./.deploy/reviews/ui-review-history-2026-11.bundle "$review_copy" &&
  printf '%s\n' "$review_copy/README.md"
```

## Synthetic component previews

```sh
node --import tsx scripts/ui-review/build.mjs
UI_REVIEW_LABEL=after node scripts/ui-review/check.mjs
```

The first command builds an isolated preview in the system temporary directory. The second serves it on a temporary loopback port, checks 320px, 375px, and 1280px layouts, and writes screenshots and findings under `after/` in the results directory. It uses synthetic orders and mocked tracking responses. It checks order navigation, the delivery anchor, busy and copied states, and admin clipboard failure and success. All external browser requests are blocked. It does not add routes to the application or change access rules.

Use `UI_REVIEW_OUT` on both commands to choose another preview directory. Use `UI_REVIEW_LABEL` to keep separate result folders.

## Running local app

With the existing app running on port 3001:

```sh
node scripts/ui-review/check-app.mjs
```

This checks eight public pages at three widths and writes `running-app/` under the results root. It uses a fresh browser context, a synthetic local USD currency cookie, anonymous session responses, and a synthetic confirmation status. Other service calls, form submissions, prefetches, and remote browser requests are blocked. The script does not sign in, visit real order history, submit a payment, or contact a fulfillment service. The mobile menu opens with Enter and closes with Escape, with focus returning to the opener.

A comma-separated `UI_REVIEW_APP_CASES`, such as `home,cart-empty`, checks selected cases and replaces their entries in an existing result file. Omit it for a full final run. Review server-side reads before adding routes; browser request blocking cannot intercept a provider call made inside the local server.

## Synthetic account journey checks

Build a fresh preview after changing UI or shared controls, then run the account page and state matrix.

```sh
ACCOUNT_UI_OUT=/private/tmp/codex-christi-account-final-review node --import tsx scripts/ui-review/sitewide/account-build.mjs
ACCOUNT_UI_OUT=/private/tmp/codex-christi-account-final-review ACCOUNT_UI_LABEL=final ACCOUNT_UI_WIDTHS=320,375,1280 node scripts/ui-review/sitewide/account-check.mjs
```

The first command writes a standalone bundle and the project styles and fonts to the temporary
directory. It renders the real auth, profile/settings, account overview, saved-address and
wishlist components with local navigation, dialogs and footer.
[Account fixtures](sitewide/account-mocks.tsx) supply invented `example.test` data, and
[action stubs](sitewide/account-actions.ts) supply pending and failed responses. Account and
address changes exist only in the preview.

The second command serves the preview on loopback, supplies product-option responses and serves
country flags from the installed icon package. It blocks other external requests. It writes
screenshots, axe WCAG A/AA findings, overflow, errors, action states and modal keyboard checks
under `sitewide/account-final/` in the results root. Use `ACCOUNT_UI_CASES` for comma-separated names
from the [case list](sitewide/account-cases.mjs), `ACCOUNT_UI_WIDTHS` for widths, and
`ACCOUNT_UI_LABEL` for the output folder. Live auth, authorization, provider delivery and
persistence require separate checks.

The recorded width batches are `account-final-320`, `account-final-375` and
`account-final-1280`. Targeted runs are `account-final-recheck`, `account-interactions-final`
and `account-focus-audit`. The focus check keeps the original opener and allows two seconds
after dialog dismissal for that connected element to regain focus.
[Account consolidation](sitewide/account-consolidate.mjs) copies rerun screens and results into
their matching cases, records their source and preserves the initial findings. Unresolved check,
accessibility, runtime, overflow or keyboard findings fail the run. Its recorded
`account-summary.json` covers 117 states across 351 screens.

## Storefront preview checks

Build the storefront preview and run the full page and interaction matrix.

```sh
STOREFRONT_REVIEW_OUT=/private/tmp/codex-christi-storefront-after node --import tsx scripts/ui-review/sitewide/storefront-build.mjs
STOREFRONT_REVIEW_OUT=/private/tmp/codex-christi-storefront-after STOREFRONT_REVIEW_LABEL=after node scripts/ui-review/sitewide/storefront-check.mjs
```

The preview uses real components, synthetic read data and memory-only cart commands. Local
adapters handle Next links, images, dynamic imports and router calls. Four async visual
components consume synchronous fixtures and keep their original view markup. The preview
uses the project's Tailwind configuration, CSS Modules and local Inter, OCR, Nico and Trade fonts.

The checker starts a temporary loopback server, checks 320px, 375px and 1280px by default,
writes to `sitewide/storefront-after/` under the results root and stops the server. Images must
finish loading except in the deliberate failure case. It serves the USA flag from an installed
SVG and blocks other external requests. This run covers rendered UI and local handlers.
Live catalog data, payment, fulfillment, durable storage synchronization, server authorization,
image optimization, metadata and production performance require separate checks.

| Setting | Effect |
| --- | --- |
| `STOREFRONT_REVIEW_WIDTHS=320,375` | Choose viewport widths. |
| `STOREFRONT_REVIEW_CASES=product,cart,wishlist` | Select initial page states. |
| `STOREFRONT_REVIEW_SKIP_INTERACTIONS=1` | Capture initial states only. |
| `STOREFRONT_REVIEW_INTERACTIONS=1` | Include interactions for a selection of cases. |
| `STOREFRONT_REVIEW_DIALOG_ONLY=1` | Check dialog targets, focus and the size chart. |
| `STOREFRONT_REVIEW_NOTIFICATION_ONLY=1` | Check wishlist success and failure notifications. |
| `STOREFRONT_REVIEW_IMAGE_ERROR_ONLY=1` | Check a settled gallery failure and keyboard retry. |
| `STOREFRONT_REVIEW_LABEL` | Choose a distinct result directory. Selected runs replace its JSON. |

## Local dependencies

The scripts use the repository's existing build libraries and axe-core. To select an installed
Playwright package, set `UI_REVIEW_PLAYWRIGHT` to its `index.mjs` path. Otherwise, the
[loader](playwright.mjs) checks the repository package, then the current user's npm cache.
Chromium must already be installed. Missing tools produce an error.

These are local review checks, not a production performance measurement or a complete accessibility audit. Screenshots and fixtures contain synthetic data only.
