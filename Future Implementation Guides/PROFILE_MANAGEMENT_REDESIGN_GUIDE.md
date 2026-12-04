# Profile management design and Next.js verification plan

Research and implementation record, October 28–29, 2026. Revised to follow the owner's designer canvases and explicit translucent-panel direction.

## Implemented application flow

`/profile/settings` now provides Profile, Security and future Preferences sections with the existing Inter, planet/comets, compact typography and translucent surfaces. Both the profile page and Settings use the same wide profile dialog, with a bounded scrolling body, reachable header/footer, field errors, photo preview, server cooldown metadata and an in-memory draft handoff to Security. The legacy oversized sidebar is omitted only on Settings routes.

Next.js owns the security orchestration, validation, account/browser binding, code hashes, rate limits and durable transaction state. The generic profile action rejects email edits; the dedicated email flow verifies the destination, reauthenticates the current password and explicitly commits the existing Django profile PATCH. Password changing uses the existing Django reset-code API: current/new/confirmation fields, a code to the server-derived current address, then the existing reset endpoint. A confirmed password change expires the current access/refresh cookies, both admin-cookie paths and the security binding, then clears private client state and requests sign-in. No Django application or schema change is required.

Security results remain checkable after reload or browser-binding expiry. Email checking only reads back the saved address; it never repeats a PATCH. Password result checking requires the exact proposed password, a stored keyed intent digest and fresh same-account authentication; it never repeats a reset. Seeing the old address does not prove a timed-out write stopped. Unresolved operations remain blocked rather than silently retrying; operational recovery requires confirmation of the upstream outcome before clearing an uncertain record.

### Next-owned database activation

User security has a dedicated Prisma schema at `prisma/userSecurity/userSecurity.schema.prisma` and its own generated client. Its prepared migration creates `AccountSecurityChallenge` and `AccountSecurityAttempt` using **only** `NEON_USER_SECURITY_POOLED_URL` / `NEON_USER_SECURITY_URL`. The runtime has no fallback to the Admin Ops ledger or Django database. The owner has not created this user-security storage yet and explicitly declined applying a migration to Admin Ops. No database creation or migration has been performed.

Once the owner creates and configures the dedicated user-security database, review and apply its migration through the deployment workflow:

```sh
npm run prisma:userSecurity:generate
npx prisma migrate status --schema prisma/userSecurity/userSecurity.schema.prisma
npm run prisma:userSecurity:migrate:deploy
```

Email codes use the existing `CODEX_PRIMARY_MAIL_AGENT_TOKEN`; `ACCOUNT_SECURITY_OTP_SECRET` may provide a dedicated key, with a purpose-scoped `SESSION_SECRET` fallback. Keep the effective key available while unresolved transactions exist; do not rotate it away without reviewing pending intent digests. The application fails closed when storage or delivery is unavailable. Do not prune unresolved `committing` / `uncertain` records as routine cleanup; completed/failed/cancelled records and old rate-limit events can be pruned under an explicit retention policy.

Implementation tests use mocked Django, mail and database dependencies. No real account mutation or email delivery is used for automated verification. The earlier HTML studies remain simulated references; the production UI contains real forms and server handlers.

Verification on October 29: all 113 auth/security tests, full TypeScript, scoped ESLint and the webpack production build pass. The actual React components were also bundled into a temporary isolated UI fixture with mock actions for visual and interaction checks at 1280px, 834px and 320px. Checks covered modal scroll/footer bounds, relative typography, no horizontal overflow, country search and Escape, exact-opener focus return, browser Back/discard handling, draft handoff, code errors, both security flows, pending result checks and sign-in navigation. A doubled-base-font fixture confirmed that editable text scales with the root, with container-based header/footer reflow and bounded discard confirmation on narrow screens. Persistence tests also ensure Admin Ops configuration cannot enable or receive user-security storage. Real email delivery and live credential changes still require an owner-operated integration check after the dedicated database is created and configured.

Compare four profile-management layouts using Codex Christi's existing Inter typography, black translucent panels, white and gray controls, blue actions, and original planet/comet background. The designer's canvases are the visual baseline; the owner explicitly allows different layouts, a compact sidebar and a dedicated settings page. Use Taste and GPT Taste as design-review methods within that identity. Email changing remains a separate transaction inside the editing flow. Next.js can enforce verification and password confirmation before calling the existing Django profile PATCH. Django application code and schema stay unchanged under the current constraint.

The visual studies do not change an account. The application implementation described above supersedes their simulated security actions, and the earlier email-input fix is retained within the controlled editing flow.

### Profile menu checks

The desktop sidebar and mobile drawer render the five profile links with
`ProfileMenuLinks`. The mobile drawer owns its open, close and keyboard behavior.
On November 30, 2026, the five links and ten SVG paths rendered identically
before and after consolidation in both the committed source and the working edits.
The account preview built. The Playwright runner could not open its local server in this session.

To run the existing menu case from the repository root on a Mac with local
Chromium and loopback access, build the synthetic account preview and run

```sh
export ACCOUNT_UI_OUT="$(mktemp -d)"
node --import tsx scripts/ui-review/sitewide/account-build.mjs
ACCOUNT_UI_CASES=profile-menu ACCOUNT_UI_WIDTHS=320,1280 node scripts/ui-review/sitewide/account-check.mjs
```

### Account fixture types

On December 4, 2026, the account preview fixtures adopted the app's action,
profile and wishlist types. `yarn lint`, `yarn tsc --noEmit --incremental false --pretty false`,
and the synthetic account preview build passed. No live accounts were used.

The existing preview runner passed sign-in busy/success, profile save, pending
security changes, email confirmation, and populated/empty wishlist at 320px
and 1280px. The sign-in service-error assertion and the shipping preview's
async layout also failed on unchanged `ba0a68b2`; they remain separate fixture issues.

```sh
export ACCOUNT_UI_OUT="$(mktemp -d)"
node --import tsx scripts/ui-review/sitewide/account-build.mjs
ACCOUNT_UI_CASES=main-signin-busy,main-signin-success,settings-edit-save,settings-pending,settings-email-confirm,wishlist-populated,wishlist-empty ACCOUNT_UI_WIDTHS=320,1280 node scripts/ui-review/sitewide/account-check.mjs
```

## Recommended page and editing model

Use the supplied desktop, tablet and mobile modal canvases as the visual reference. Preserve the typography, portrait, outlined inputs, optional detail rows, white intermediate Next buttons and blue final Save. Compare genuinely different layouts rather than new themes.

The owner's references are the three screenshots supplied October 28 at 2:35:43, 2:37:48 and 2:39:14 AM. They guide the visual composition and state presentation. The separately requested email-verification requirements and unchanged-Django constraint continue to govern behavior; screenshot labels do not establish available SMS services, supported gender values or server cooldown policy.

### Native Lunacy reference

The supplied `Codex Christi_v5.free` was inspected directly as a ZIP archive with JSON layer data. It identifies FREE format version 4, saved by Lunacy 11.6, and contains Components and Page 1. The following measurements come from the actual Page 1 profile modal layers rather than screenshot estimates.

| Reference | Frame ID | Frame size | Horizontal padding | Title and field text |
| --- | --- | --- | --- | --- |
| Desktop modal | `iG_DBYMVVkKXLOy9WoayuA` | 650 × 1292px | 64px | 24px title, 16px labels, 20px values |
| Tablet modal | `maBHgSRqQUOW0y2Rt8yQ6w` | 542 × 1268px | 48px | 24px title, 16px labels, 20px values |
| Mobile modal | `N4h0DMDmqkSsWm2CYpOK9g` | 407 × 1102.6px | 24px | 20px title, 12px labels, 16px values |

These are source-canvas measurements, not the final browser type scale. Following the owner's latest readability review, the selected Settings flow and application use `1.25rem` editor headings, `.875rem` labels/actions, `1rem` editable values and at least `.8125rem` helper text. Typography follows the user's base font size; no fixed root size is imposed. Keep comfortable control targets independently of text size.

All three modal frames use `Inter-Regular` and the near-black fill `FA0D0D0D` in the source format's alpha-first color notation, approximately 98% opacity. Desktop and mobile specify 10px corner radii. The document also contains a shared box-color gradient at 8% opacity and a shared box-blur style with a 30px radius; the modal frame nodes themselves do not explicitly reference a blur effect.

The wider desktop composition and more visible translucent material are intentional refinements to these reference frames, following the owner's request. They should not be described as exact source dimensions or effects. The original `.free` file remains unchanged.

| Section | Information | Editing behavior |
| --- | --- | --- |
| Profile details | Photo, public name, username and bio | Related fields inside the existing editor, explicit Save and Cancel |
| Personal details | Country, date of birth and gender only where the product needs them | Clear privacy labels, optional values, precise clear/remove behavior |
| Contact and links | Email, phone and website, using the designer's expandable rows | Show saved-value summaries; sensitive email changes open a separate guided transaction |
| Preferences | Currency and other supported preferences | Country may suggest currency; do not silently overwrite a deliberate preference |
| Shopping details | Existing shipping address management | Link to the existing shop account surface rather than duplicate ownership |

Prefer coherent editing groups to a pencil/save operation on every field. Replace security-flow contents step by step, with a clear Back action, rather than stacking dialogs. Keep ordinary profile drafts separate from the sensitive email transaction in every layout.

### Earlier connected Settings and profile editing study

The follow-on interactive study combined a dedicated Settings page with the wide profile modal. Profile and Security were persistent destinations; Preferences provided room for future settings without adding fields to the profile form. The study itself uses simulated actions; the implementation record above describes the actual application flow selected afterward.

| Entry point | Focused flow | Return behavior |
| --- | --- | --- |
| Settings → Profile → Edit profile | Wide two-column profile editor; a single column on phones | Save updates the sample summary; Cancel preserves saved data; dirty close requires a decision |
| Profile editor → Account security | Navigate to the Security section | Preserve the profile draft or explicitly confirm its loss; do not silently discard it |
| Settings → Security → Change email | New address, code, current-password confirmation, final review | Replace the focused dialog body between steps; return to Security with the updated sample address only after final confirmation |
| Settings → Security → Change password | Current account password, new password and confirmation | Keep the operation separate from profile saving; return to Security after the explicit password action |
| Forgot password | Separate account-recovery flow | Show the destination and recovery status; do not claim an email was sent in the prototype |

Give dialogs a bounded frame with an independently scrolling body and continuously reachable header and footer. The profile form must not grow indefinitely when security steps open. Keep scrolling and overlays inside the preview scene; the production dialog should use the existing accessible modal primitives and appropriate viewport sizing. Retain the full-page 10px blur beneath dialogs, source panel styling and corrected compact typography.

Password inputs in the study are readonly synthetic samples, with an explicit warning not to enter real credentials. Completion copy states that no password or account data changed. A primary password-change API contract has not been confirmed; its UI is a proposed flow. Verify that contract and its session behavior before implementation. Password policy remains server-owned, and no multi-device sign-out or recovery capability should be invented.

| Study | Layout | Main question to evaluate |
| --- | --- | --- |
| Canvas modal | Closest to the existing centered, roughly 650px reference with paired names and progressive detail rows | Does a polished version of the original meet the need with minimal relearning? |
| Wide modal | Approximately 860–960px on desktop, related fields side by side, one phone column | Does the extra width shorten scanning and scrolling without making security steps awkward? |
| Settings page | Dedicated page with a compact labeled sidebar and section navigation | Does a stable destination make longer profile management and verification easier? |
| Inline profile | Editing groups directly within the profile page, using the same glass surfaces | Does visible profile context improve confidence without competing with unsaved or sensitive state? |

A compact settings sidebar should prioritize useful labels and active state over decorative destinations, collapse to a section picker or top navigation on phones, and omit the oversized advertisement rail while managing the account. The owner subsequently selected the dedicated Settings page with the shared wide profile modal for implementation.

For the wider study, explore an 860–960px desktop modal with two logical field groups, a single comfortable tablet column, and a near-full-width phone editor. Preserve the paired name row while it remains usable. Give dirty forms a reachable save area with keyboard and safe-area clearance, one scrolling body, and no obscured focused fields. Apply the same usability checks to the dedicated and inline page studies. Support 320 CSS pixels without horizontal scrolling, and test 200% zoom and keyboard navigation. These dimensions are design proposals, not fixed requirements. [W3C Reflow](https://www.w3.org/WAI/WCAG21/Understanding/reflow)

## Visual direction from the Jambo Finance Taste bundle

The local reference is `jambo-finance/docs/skills/taste/PROJECT.md`, pinning version 2.0.0 at commit `f624f37a8c650b9cc550253104925efe4c8de246`. Relevant files are `skills/gpt-tasteskill/SKILL.md`, `skills/redesign-skill/SKILL.md`, `skills/soft-skill/SKILL.md`, and `skills/minimalist-skill/SKILL.md`. GPT Taste is a skill in that bundle.

Borrow intentional composition, strong typographic hierarchy, usable spacing, responsive behavior and complete interaction states. The skills supply critique and refinement methods; the designer canvases and Codex Christi supply the design system. The owner's explicit font, palette and translucent-panel choices override the skills' stylistic defaults and font bans. Keep existing icons and framework. Exclude public-page marketing sequences, forced imagery, motion quotas and simulated tool execution from this operational form.

**The visual direction is the existing application's translucent dark theme across all four layouts.** Preserve actual component details as well as the canvas inspiration: the whole-page modal blur, transparent white-outlined inputs, photo-edit affordance, dropdown positioning, subtle separators, panel corners and discard confirmation. Keep enough dark backing beneath labels and fields for stable readability. Do not add new serif headings, brass or ivory accents, architectural motifs, a replacement wordmark or a different settings theme.

| Role | Suggested token |
| --- | --- |
| Font | Existing local Inter variable font in `src/res/fonts/Inter-latin.var.woff2` |
| Canvas and modal backdrop | Existing black profile page; a separate full-page scrim with 1% black and 10px backdrop blur, from `primitives/drawer.tsx` and `EditProfileModal.tsx` |
| Modal editor surface | `#050505` at 95%, 24px panel backdrop blur, 12px corners, no added outer border, `0 25px 60px rgba(0,0,0,.65)` shadow |
| Modal header | Existing near-black at 95%, 24px backdrop blur and white/10 bottom separator |
| Primary text | Existing white |
| Secondary text and outlines | Labels at white/70; `.input` controls have a transparent fill, 1px white border, 4px corners and white/50 placeholders |
| Final action | Existing `#0085FF` blue family |
| Intermediate Next action | White button with dark text, as in the canvas |
| Fields and panel | Compact field corners and approximately 12px panel corners, following the canvas and current implementation |
| Editable controls | Comfortable targets with `1rem` editable values and `.875rem` labels/actions |

The photo control keeps the existing portrait and camera/pencil affordance. Dropdowns float above form content rather than pushing subsequent fields downward. Discard confirmation uses its own darker scrim, rounded glass alert and rose destructive action. Keep the revised readable relative type scale without oversized headings.

Compare all four layouts using the same design language. Decoration should come from translucent layering, the existing portrait and restrained interaction feedback. Keep steps and labels stable. Local feedback around 160–220ms is sufficient. Respect reduced-motion preferences and keep the complete resting UI available immediately. Do not add font, color or theme controls to the study.

### Existing planet and comet background

The owner explicitly retains the planet and comet artwork, composition and visual identity. Reuse `CometsContainer` and `BluePlanetImage` and their existing assets; do not replace them with a generated star field, a new orb, a gradient imitation or different comet artwork.

The comet implementation already uses one CSS transform animation, with the original mobile, tablet and desktop SVGs and a 500-second diagonal drift. Preserve the direction, responsive artwork and restrained speed. The study can refine lifecycle efficiency by pausing motion when hidden or outside the viewport, and maintaining a static reduced-motion state. A longer duration alone does not establish lower rendering cost. Actual application timing changes need a measured visual and rendering comparison.

`BluePlanetImage` already provides the original artwork through AVIF, WebP, PNG and SVG sources. Its existing AVIF is 9,819 bytes; the SVG fallback is 1,881,512 bytes. Retain the optimized picture path and existing top-right crop. Keep the planet static, avoid duplicate image requests and do not load the large SVG directly when a supported smaller original derivative is available.

The current outer modal's 95% black surface and inner section's 80% black combine to approximately 99% opacity, before the header's additional fill. Transparent inner sections can remove this redundant paint layer, but preserve the full-page 10px blur: it is an existing modal affordance, distinct from the panel's 24px material. Keep these layers separate and ordered so the dialog stays sharp while the whole underlying page, including its header, planet and comets, is blurred. Remove the scrim on close; dedicated settings and inline editing do not receive a modal scrim. Check compositing cost before changing the original backdrop treatment. Verify contrast against the real composite rather than adding more opaque layers to compensate.

Current white text on the Save button's `#0085FF` is approximately 3.62:1 contrast. That misses the 4.5:1 threshold for normal-size text. Preserve the blue identity while reviewing the final foreground, text size/weight and action state for accessible contrast; do not silently introduce a different palette. Measure translucent surface contrast against actual composite backgrounds. [W3C Contrast Minimum](https://www.w3.org/WAI/WCAG22/Understanding/contrast-minimum.html)

## Current issues to address during implementation

These are source observations, separate from the proposed new features.

| Issue | Current source | Resulting work |
| --- | --- | --- |
| A 720px editor, nested scrolling, Save at the end of a long list | `src/components/UI/profile/Edit/EditProfileModal.tsx`, `EditModalFields.tsx` | Wider responsive modal with logical groups, reachable actions and fewer hidden controls |
| Desktop navigation grows to 500px and the ad rail to 600px | `src/components/UI/profile/ProfileSidebar.tsx`, `ContentContainer.tsx` | Size the modal from the viewport; if comparing inline editing, allocate its available page width deliberately |
| Website ignores its value prop and starts at `https://` | `src/components/UI/profile/Edit/EditWebsite.tsx` | Controlled saved value and an actual optional empty state |
| “Prefer not to say” sends `none`, but validation accepts only `male` or `female` | `EditGender.tsx`, `src/lib/formSchemas/profile-fields.ts` | Confirm an API-supported unspecified value or omit collection; never present an unsaveable choice |
| Most intentionally cleared text values become `undefined` | `src/stores/editUserProfileStore.ts`, `EditProfileSubmitButton.tsx` | Define untouched versus cleared values and the exact supported removal payload |
| API `next_*_update` fields are discarded | `src/lib/auth/account-data.ts`, `src/lib/types/user-profile/main-user-profile.ts` | Carry read-only editability metadata into fields and show actual next edit dates |
| Broad six-month warning covers fields beyond the named API cooldown metadata | `EditModalFields.tsx` | Confirm backend policy and replace blanket copy with field-specific explanations |
| Errors appear mainly as a first-error toast | `EditProfileSubmitButton.tsx` | Friendly field labels, adjacent messages, focused summary and retained draft |
| Hard-coded flag, follower counts and an invented fallback bio | `src/components/UI/profile/ProfileBanner.tsx` | Real data, explicit visibility and honest empty states |
| Photo picker, hidden disclosures and phone focus need keyboard review | `EditProfilePicture.tsx`, `EditEmail.tsx`, `EditPhoneNumber.module.css` | Native labeled controls, visible focus and disclosure semantics |

Show a neutral saved state when a form is unchanged. Preserve drafts after validation and temporary network failure. Save each section independently, and ask about unsaved edits only when navigation would discard them. Confirm success from server data before updating the displayed saved values.

Use inline errors plus a summary linking to invalid fields, rather than relying on transient toasts. [GOV.UK error summary](https://design-system.service.gov.uk/components/error-summary/)

Allow password managers, full-code paste and OTP autofill. A single logical code input can be styled as six slots without creating six separate typing traps. Aim for 44px practical touch targets; WCAG 2.2 AA specifies a 24px minimum with defined exceptions. [W3C accessible authentication](https://www.w3.org/WAI/WCAG22/Understanding/accessible-authentication-minimum.html), [W3C target size](https://www.w3.org/WAI/WCAG22/Understanding/target-size-minimum.html)

## Feasible Next.js email change flow

The [public API schema](http://5.78.101.86:8282/swagger?format=openapi), retrieved October 28, documents email in `/account/my-profile-update`. It does not document a dedicated email-change challenge or password-proof operation. Next.js can orchestrate its own verification while continuing to use that existing endpoint.

The requested sequence is workable:

1. Read the current account and email on the server. Describe the process and ask for the proposed address.
2. Create a durable pending change and send its code to the new address. The current address remains active.
3. Verify the new inbox code. This step alone does not change the account.
4. Confirm the current Django password, or an already enrolled stronger authenticator where supported. This proof must belong to the same account and pending change.
5. Show the exact change and the new sign-in address. An explicit final action starts the commit.
6. Call the existing Django PATCH, verify the resulting account ID and address, then mark the operation completed and refresh the account UI.

Password confirmation before sending the code is an alternative that reduces unauthorized delivery attempts. Either order must keep both proofs mandatory and current at final authorization. Reauthentication and address verification address different questions. NIST explicitly distinguishes address-validation email codes from authentication; a code sent to a newly supplied inbox is not MFA for the existing account. [NIST SP 800-63B-4](https://pages.nist.gov/800-63-4/sp800-63b.html#out-of-band-authenticators)

Notify the existing inbox about the request and completion. Decide explicitly whether the old address also has to approve. OWASP's password-only email-change flow recommends confirmation from both addresses; its MFA flow uses an old-address notification and new-address confirmation. Losing access to an old inbox therefore needs a separate recovery policy using previously enrolled factors or reviewed assisted recovery. [OWASP Authentication](https://cheatsheetseries.owasp.org/cheatsheets/Authentication_Cheat_Sheet.html#changing-a-users-registered-email-address)

### Existing code to reuse carefully

- Mail transport: `src/lib/zeptomail/sendMailFromPrimaryAgent.ts`.
- Durable code patterns: `src/lib/shop/checkout/checkoutRecovery/recoveryChallenges.ts` and the checkout email-verification implementation. Reuse cryptographic, retry and database patterns; keep account-email purposes and records separate from checkout proof.
- Authenticated account reads and PATCH transport: `src/lib/auth/account-service.ts` and `authenticated-django-fetch.ts`.
- Django login transport: `src/actions/login.ts` demonstrates the existing `/auth/user-login` contract.

Do not call `loginUser` as a password-check helper: it establishes session cookies. Add a server-only credential-proof helper that derives the old email from the authenticated account, calls the existing Django login endpoint, and establishes that the returned credentials refer to the same immutable user UUID. An authenticated profile read using the newly returned bearer is a stronger identity check than trusting a client-supplied email or user ID. Keep proof tokens server-side and do not replace the browser session as an incidental verification side effect.

The login endpoint may issue refresh-token records, update last-login data or apply throttling. Verify its actual side effects with a disposable account before adopting it for this purpose. A Next.js service cannot validate a Django password locally without the Django password verifier; the existing login endpoint is the available online proof mechanism.

### New Next.js responsibilities

Introduce an account-specific challenge record in Next-owned PostgreSQL. Suggested data includes account UUID, original and pending addresses, browser/session binding, purpose, protected code digest, expiry, attempt and resend counters, proof timestamps, version, commit state and delivery state. Never store the password or raw OTP.

Use cryptographically generated codes and a keyed digest, with durable per-account and per-origin abuse controls. Candidate product defaults are a ten-minute code window, sixty-second resend wait and five failed guesses. These numbers need product review; they are not numerical OWASP requirements. Resend must not renew an attacker's guessing allowance. Editing the target address invalidates its proof.

The conceptual operations are start, inspect pending state, resend, verify code, confirm password, commit and cancel. Every operation must establish the signed-in owner and enforce its allowed state transition on the server. Client flags such as `emailVerified: true` carry no authorization. A successful proof authorizes only the specific proposed change. [OWASP Transaction Authorization](https://cheatsheetseries.owasp.org/cheatsheets/Transaction_Authorization_Cheat_Sheet.html)

The general Next.js `updateMyProfile` action must stop accepting an unverified email update when the dedicated flow is introduced. Otherwise a caller can skip the new screens and invoke the old action. Only the verified commit service should send the pending email to Django. Registration OTP and password-reset OTP must remain separate purposes.

Do not persist passwords, OTPs or proof tokens in Zustand persistence or browser storage. Keep sensitive values out of logs and analytics. Use same-origin protection, bounded input, server-owned identity, secure transport and the existing auth-generation protections. Cancellation, logout/account switching and invalidated credentials must not leave usable stale proof.

### Commit and uncertain results

Next's database and Django are separate systems. A single database transaction cannot atomically consume a Next challenge and update the Django account.

Claim the operation durably as committing with a compare-and-set transition and permit one in-flight Next-managed email change per account. Preserve its exact intended change so retries refer to the same operation. Before PATCH, recheck the current server profile and proofs. After PATCH, confirm the returned profile or read back the current account.

If a timeout occurs after submission, show a checking state. Reconcile through authenticated profile reads before considering another mutation. If the new address is already present, complete the local operation. One read showing the old address does not prove the timed-out request has stopped; it could still apply later. Keep the operation unresolved while following an explicit bounded reconciliation/conflict policy, and do not automatically replay the PATCH based on that single read. Never display success merely because an HTTP request resolved. A cleanup error must not lead to replaying a change that Django already saved.

Do not promise other-device logout, universal token revocation, restoration of the old address or a verified flag in Django without an actual supported API contract. Next cannot instantly detect password/session changes made independently in Django without a supported invalidation signal. Recheck the password at final authorization or give its transaction-bound proof a short lifetime, and invalidate all Next-observable changes. Preserve the same user UUID and its existing admin ownership. A Next ledger can truthfully record that Next verified a particular address at a particular time, provided that record is checked against the current server address.

### Security boundary under the unchanged Django constraint

This provides server-enforced verification for this Next.js application, including direct calls to its actions. It cannot change what Django accepts from independent clients. A caller with valid Django credentials can still use the publicly reachable Django API under its current policy. CORS is not an authorization boundary for that case.

If exclusive enforcement across every client becomes necessary, the future options are Django enforcement or infrastructure that genuinely restricts the mutation endpoint to the trusted application. Neither is assumed or changed by this proposal. Current Next session cookies are signed HttpOnly containers; do not describe them as encrypted server-side token storage.

## Implementation sequence

1. Review the four designer-aligned translucent layout studies and settle the field contract: actual edit dates, optional-value semantics and inline errors. Keep current authentication protections. Carry the selected architecture into the application.
2. Add a purpose-specific Next-owned challenge service and durable delivery/attempt records, and verify the existing login endpoint's proof behavior.
3. Close the general Next email-update path, introduce the guided email flow, and implement commit reconciliation with the existing Django PATCH.
4. Add completion notifications, account-state refresh, recovery messaging and the precise supported session policy.
5. Validate the selected visual direction on real desktop and phone layouts before replacing the existing editor.

Acceptance checks should include paste/autofill, empty/reverted fields, keyboard-only photo selection, full-code paste, 320px reflow, zoom, reduced motion, failed mail delivery, expired/wrong codes, resend abuse, skipped steps, wrong account/destination, replay, cancellation races, concurrent requests, account switching, duplicate addresses and an uncertain PATCH result. A direct general Next action call must not bypass the challenge. Tests should distinguish Next's enforcement from Django's unchanged external behavior.
