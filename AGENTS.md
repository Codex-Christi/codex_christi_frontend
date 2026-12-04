<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->

## Reuse code, tests and guides across chats

- A workstream is a feature or operation that several chats may continue. It
  may own at most one maintained test file and one searchable text reference.
  A new chat, phase or bug fix on the same workstream uses the same files.
  Find the existing suite and guide before creating either file.
- Before writing code, find the function or component that already handles
  the behavior and check its callers. Reuse it, a native API or an installed
  library when it fits. If two callers need different behavior, preserve that
  difference and check both callers when changing shared code.
- Before adding a test, look for the behavior and its setup in the existing
  suites. Extend the closest case or add a named case for a new outcome. Group
  page checks by top-level route, including its child routes, when they share
  setup. Keep each section runnable by name through the existing runner. Use
  the existing integration or browser suite for checks that need it. Keep the
  default storefront run offline and exclude database-provisioning tests from it.
- Workstream checks run on demand. When verifying a feature, select the named
  cases that cover its behavior. Record the exact command, intended environment
  and result in the handoff. Run broader suites when the change needs broader
  verification or the owner requests it. Keep watch mode, schedules and
  additions to CI coverage opt-in. Use the documented read-only smoke checks
  for an authorized production check and run fixture-based tests in isolation.
- Keep decisions, commands and dated results in named sections of the owning
  guide. Revise stale passages in place and link to shared guidance. In a
  handoff, name the workstream, its test and guide paths where applicable, and
  what remains open. A follow-up chat can then resume without a second report.
- Before retiring a test or guide, check its references and pending edits.
  Compare named tests and outcomes before and after a merge, run the usual
  command to check discovery, and verify links and unique evidence. Clean up
  temporary files from your run and preserve other chats' work and release
  recovery records. At handoff, fold duplicate tests or guidance into the
  existing files for that workstream.

## English replies and agent handoffs

These rules apply to every agent working on Codex Christi, including progress
updates, final replies, explanations and handoffs. Give delegated agents the same
guidance.

- Answer the user's question first. Use familiar words, concrete verbs and a
  calm, conversational tone. Say what changed, why, what was checked and what
  remains uncertain. Distinguish a prepared local change from an installed or
  publicly deployed change.
- Keep established project names and exact technical details where they matter.
  Explain an unfamiliar term on first use. Avoid invented labels, inflated
  claims, stock openings, filler and repeated summaries. Do not replace useful
  technical terms merely to obtain a clean lint result.
- Prefer "use" to "utilize", "to" to "in order to", and a specific result to
  phrases such as "seamless experience", "game-changing" or "unlock the power".
  Read the whole sentence before accepting a suggested change.
- Explain supplied commands: where to run them, what they do, their meaningful
  effects and the expected result. Check names, numbers, singular and plural.
- Use the English reply checks maintained by Jambo Finance's language review
  tooling. The local adapter is `scripts/agent-writing-hook.mjs`; project hook
  definitions run it for main-agent and subagent completion when enabled in
  Codex. It requires the sibling `jambo-finance` checkout and local Vale/Harper.
  The hooks provide suggestions, can miss problems and do not check progress
  messages or prove that wording is correct. Apply these writing rules before
  sending every message. Swahili review and translation checks are outside this
  project-chat setup.
