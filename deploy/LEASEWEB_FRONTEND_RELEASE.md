# Codex Christi Leaseweb release

This candidate prepares a normal Git-based release of the application verified
on the VPS. It does not move public traffic or enable a deployment gate.

## Repository boundaries

| Repository | VPS directory | Responsibility |
| --- | --- | --- |
| Frontend | `/home/codex-christi/codexchristi` | Next.js image, existing frontend Prisma clients and catalog |
| Nginx | `/home/codex-christi/codex-nginx` | Codex routing, caching, reload checks and its own Actions workflow |
| Caddy | `/opt/jambo-codex-dev-edge` | Edge configuration source. The host service loads `/etc/caddy/codex-christi/Caddyfile`. |
| Backend | `/home/codex-christi/codex_christi_backend` | Backend developer's established Django/PostgreSQL workflow |

Keep the backend's source, Compose file, settings and database standards under
the backend owner's control. This frontend release does not change them.

## Application source

Use one temporary `review/leaseweb` branch for the frontend deployment review.
It starts from deployed revision `e7a7599e93338d1d6b270d1aeee5f68d21e34848`.
Only reviewed deployment and runtime-configuration changes belong in this
candidate. `package.json`, `yarn.lock`, `prisma.config.ts`, and the four existing
Prisma schemas retain that baseline. Current local `main` contains later features,
and the original working tree contains unfinished account-security work.
Neither is silently included in this candidate.

Push the temporary branch for review and CI checks. It cannot deploy. After
the complete intended application is verified, merge the reviewed changes into
`main`; automated staging runs only from `main`, behind the staging gate.
Merging into newer `main` retains its later application changes. Review and test
that complete result, including its required database compatibility and customer
flows, before enabling deployment. The four-schema build guard still requires
explicit review of any additional database-backed feature. Delete the temporary
branch after merging. No permanent release branch is needed, and the original
working trees and indexes are not reset or cleaned to prepare this candidate.

Build from Git on Linux or from a Git archive. The verified source contains
case-sensitive asset names that a normal macOS checkout can collapse. Sparse
local review copies are for reviewing deployment files, not building the app
with a filesystem copy of incomplete source.

## Environment file names

| Component | Established file |
| --- | --- |
| Frontend application | `.env.production`, private on the VPS |
| Frontend release identifiers and recovery copies | `.deploy/` records created by the release script |
| Nginx | `.env` |
| Shared Caddy | `.env` for local settings, `versions.env` for its tracked image pin |
| Backend | Its existing `.env`, unchanged |

The temporary `.env.preview` and `compose.preview.json` copies from the private
installation are compatibility material. Keep them until repository/profile
adoption has verified the replacement commands; they are not a new application
environment naming convention. Preserve the guarded Caddy configuration until
the public-profile transition is explicitly performed.

The frontend builds without production application environment values. The
existing `.env.production` on the VPS supplies them when Compose starts the
container. No `config/public-build.env`, GitHub application-environment variable,
or BuildKit production environment secret is needed.

Next.js reads server configuration at runtime. The same-origin
`/next-api/runtime-config` endpoint returns an explicitly checked set of browser
values (site origins, payment mode and selected public client ID, browser cart
obfuscation key, and optional analytics identifiers). Server credentials and
the internal Django URL are not included. The existing `NEXT_PUBLIC_` variable
names in `.env.production` remain supported for migration; they are read at
runtime rather than compiled into the JavaScript bundle. Keep the same cart
obfuscation key to preserve existing browser records. Do not regard that key,
the PayPal client ID, or analytics identifiers as private once sent to a browser.

The runtime-settings check validates the required configuration, including
PayPal mode and client ID agreement, offline before app replacement. Changes
to runtime settings take effect when the container is recreated and visitors
reload the page, without rebuilding the image. The approved canonical public
site URLs used in static SEO metadata remain deployment-independent.

## Build, verify and release

The Dockerfile specifies the fixed major and Debian distribution policy
`node:26-bookworm-slim`. CI resolves its current official Linux/amd64 manifest
to a digest once per run, verifies Node and Linux compatibility, uses the
resolved version for source checks, and reuses the same digest for both image
builds. The staging proof records the resolved identity. Updating within the
approved major does not require a GitHub settings change. Changing the Node
major or Debian distribution requires a deliberate repository change and
qualification.
The Prisma clients generated before compilation cover these data stores.

- SQLite Merchize catalog.
- Neon Admin Ops.
- Neon PayPal transaction ledger.
- Neon Merchize Fulfillment Ops.
- Neon user security.

Generation uses harmless local placeholder URLs and produces client code. CI
and the Docker build do not connect to the existing Neon databases or run
migrations. Schema files and existing migration records remain as they are.

The workflow runs source checks and focused deployment/settings safeguards,
then builds one runtime image and matching datastore-check image for the
commit. It checks those exact images with synthetic runtime settings and no
external payment or database access. Only when the main-branch staging gate is
enabled does it package and transfer those same tested images into the bounded
inbox and verify the receipt. Staging is not deployment. Administrator approval
and a separately reviewed protected release path are required before activation.
A source-only fast-forward updates the Git checkout. The running frontend
continues to use the image and runtime recorded in its release checkpoint.

The owner-run VPS script requires a clean checkout at the target revision. The
approval-gated image-only entry point keeps the current checkout and uses the
owner-installed Compose file. Both hold the shared frontend and proxy release
lock, validate runtime settings offline, and check the SQLite catalog and
existing Neon schemas read-only before replacing the app.

On Leaseweb, the script verifies host Caddy and its firewall service, then
checks the configuration of the running `codex-christi-host-nginx` container.
Before replacement and after the app reports ready, it checks fresh HTTPS
readiness on all four public hostnames and matches each request in the live
Nginx log. It also checks the homepages, build assets, storefront routes, and
the Django product endpoint. Nginx uses Docker DNS to find the replacement app.

If replacement or its public checks fail, the script restores the previous
frontend image, Compose file, and runtime environment. It checks the restored
revision through the same public path. The failed release still exits with
an error. Manual rollback uses the same checks and restores application
runtime files only. The isolated private rehearsal can supply its own
`PROXY_RELOAD_SCRIPT`.
The new settings-check capability has version 2. Version 1 remains supported
for recorded rollback targets using their embedded compiled settings; do not
reuse the historical private-rehearsal receipts as proof of a new candidate.

The catalog volume remains `codex-christi-next-data`; its SQLite file belongs
to Next.js. It is separate from the Django PostgreSQL volume. Preserve the
existing named image/proxy caches. Deployment never uses global pruning,
`down -v`, orphan removal, `prisma migrate` or `prisma db push`.

## Adopt and rehearse before enabling automation

1. Review the frontend and Nginx temporary `review/leaseweb` branches and publish
   them to their intended repositories for checks. Merge into `main` only after
   verifying the complete intended result. Review the shared edge's initial
   `main` separately; it keeps manual maintenance and needs no temporary branch.
   The frontend review branch does not deploy.
2. Adopt exact Git checkouts at the established VPS paths, preserving private
   environments, certificates, release records and recovery files. Frontend,
   Nginx and edge deployment directories currently contain selected installation
   files rather than complete Git checkouts. Check directory mounts carefully
   before replacing any directory; preserve the active guarded Caddy path.
3. Rehearse an ordinary frontend release and recovery privately. A green source
   test alone does not establish the complete image/SSH/VPS procedure.
4. Configure the separate restricted staging authentication and verify its
   fixed command and inbox. Neither staging identity receives Docker, Git,
   sudo or general shell access.
5. Leave `LEASEWEB_FRONTEND_STAGE_ENABLED` and `LEASEWEB_NGINX_STAGE_ENABLED`
   disabled until the intended `main` revisions and staging workflow checks pass.
   Keep the old deployment switches disabled during the transition.

The original private rehearsal used a separate Caddy entrance at
`127.0.0.1:8443`. Its limited GET and HEAD checks covered readiness and runtime
configuration. Production release checks use public HTTPS through host Caddy.
Payment and other business flows have their own verification.

## Approval-gated image-only frontend releases

The December 5 review checked GitHub's public repository and protected
`main`. The existing workflow ID is `138773909` and the repository ID is
`843231680`. At the time of review GitHub listed zero deployment environments.
Required environment reviewers are available for public repositories on all
current GitHub plans. Only the repository owner should configure the gate and
verify the approvals and Actions permissions. The private settings needed to
independently verify effective administrator access or the staging variable
were unavailable. [GitHub environment rules](https://docs.github.com/en/actions/how-tos/deploy/configure-and-manage-deployments/manage-environments)

Run [47503463847](https://github.com/Codex-Christi/codex_christi_frontend/actions/runs/47503463847)
staged `81aa3120d88e5971ae6456e7237a8260433213dc` on attempt 1. The owner later
activated it in sandbox through the separate owner-run procedure. The owner
preflight reported the same receipt in the staging inbox, and fresh readiness
checks confirmed `81aa3120` on all four public hostnames. The owner reported
the staging switch was reset to false. Keep that exact archive and receipt
through setup.

### First setup for owner review

The one-time setup command takes the exact reviewed setup commit from the
detached review checkout. The local `--check` option assembles the same
owner package without GitHub or SSH. Remove `--check` for the approved run.

```sh
python3 -B scripts/deployment/setup-approved-frontend.py --reviewed-commit REVIEWED_COMMIT --check
```

Prepare one fine-grained token before running setup. Select only
`Codex-Christi/codex_christi_frontend` and grant Actions read and Contents read.
This is the token the Leaseweb worker will use to verify future approvals.
[GitHub token permissions](https://docs.github.com/en/rest/authentication/permissions-required-for-fine-grained-personal-access-tokens)

For the one-time GitHub settings, the command uses the existing `Santorz`
GitHub CLI login on the Mac. Install GitHub CLI with `brew install gh` if
needed. If the CLI has no saved `Santorz` login, the command opens browser
authorization for the same GitHub account. Use the existing GitHub SSH
login to push the reviewed PR branch. Have the Leaseweb owner key and
interactive sudo password ready. [GitHub CLI sign-in](https://cli.github.com/manual/gh_auth_login)

The command prompts for the read-only token with hidden input. It verifies
the GitHub administrator identity and settings using the CLI login, downloads
the exact historical proof with the read-only token, and dry-runs the GitHub
branch push before publishing. The CLI credential stays on the Mac. The
read-only token travels in memory over the authenticated Leaseweb SSH
session after sudo and is saved in the root-owned worker directory.

The command opens a setup PR, waits for its exact CI run, and uses GitHub's
protected merge with bypass disabled. If the existing rules require browser
review, complete it on the PR link the command prints while that command
waits. The default wait is 45 minutes. GitHub may require an existing
eligible reviewer. Keep the current collaborators and protection rules.
After the merge, the worker installs through the same Leaseweb SSH connection
with one sudo request. Setup verifies the live frontend instance, all four
readiness routes, and the exact held stage receipt and bytes before and after.
The approval switch is enabled only after the VPS reports successful install.
The staging switch stays disabled. The worker recognizes the held
`81aa3120` receipt before checking for a GitHub approval and leaves the
archive available for its existing owner-run procedure.
[Protected merge API](https://docs.github.com/en/rest/pulls/pulls#merge-a-pull-request-asynchronously)

`FRONTEND_ONE_TIME_SETUP` reports the installed timer, running revision,
staged receipt and schema hold. `FRONTEND_APPROVAL_READY` confirms GitHub
approval is configured for future runs. The command exits with a refusal if
the current protected runtime, Compose, checkpoint directories or staged
archive differ. Successful setup can report a schema hold if the running
Prisma tree differs from main. Automatic activation still requires a separate
approved baseline for that schema change.

The details below describe the state the command verifies and installs.

1. Review and publish the workflow and root worker as one release change.
   Create the GitHub environment `leaseweb-frontend` for protected `main`
   only. Configure the existing owner as the sole required reviewer and
   disable administrator bypass. If that owner also dispatches the staging
   run, allow self-review so the same owner can approve the later job
   explicitly. Record the numeric environment ID and verify the owner's
   numeric account ID. A dispatch actor is evidence of who started a run.
   The environment review is the approval.
2. For the first installation, confirm the running frontend, both retained
   images, the canonical Compose and runtime files, and the approved
   Prisma schema and migration tree. The saved runtime file and
   `.env.production` must have identical bytes and match the running
   container's effective settings. The existing `.deploy` and
   `.deploy/checkpoints` directories must be root-owned and protected from
   group or other writes. Confirm that ownership before approving setup.
   Allow capacity for the protected archive copy and the established Docker
   free-space reserve. Resolve any mismatch in the existing owner-run
   operation. PayPal mode changes and Prisma migrations each
   require separate owner approval.
3. In the approved setup, place `approved_frontend_release.py`, the
   reviewed `production.sh` and the approved Compose snapshot as
   `docker-compose.yml` in root-owned
   `/usr/local/libexec/codex-christi-frontend-release` with directory mode
   `0755`. Set `production.sh` to `0755` and the private Compose snapshot
   to `0600`. Install the local review's
   `.deploy/reviews/leaseweb-pass3-20261121/inspect_staged_frontend_archive.py`
   as a root-owned `0600` file there.
   The worker verifies its SHA-256 against the reviewed source. It
   streams and verifies the exact two Docker image graphs without extracting
   files or running image code.
4. Set up root-owned `/var/lib/codex-christi-deploy/approved-frontend` as
   `0700` on the same filesystem as the staging inbox. Store the
   repository-scoped read-only GitHub credential as `github-token` in that
   directory with mode `0600`. Grant only Contents read and Actions read
   for this repository. GitHub exposes approval history and proof metadata
   on the public API. The proof ZIP download required authentication in
   the review. The worker checks its GitHub SHA-256 and follows the signed
   download URL without forwarding the credential. The staging SSH identity
   keeps its existing permissions. The worker opens no SSH command or network
   listener. During setup, check that the selected credential can read
   protected main, the approved run and its review history, and download a
   proof ZIP whose SHA-256 matches GitHub metadata.
   [Approval history API](https://docs.github.com/en/rest/actions/workflow-runs#get-the-review-history-for-a-workflow-run) · [Artifact download API](https://docs.github.com/en/rest/actions/artifacts#download-an-artifact)
5. Place a root-owned `0600` `policy.json` in the same directory. Supply
   `repository_id`, `environment_id`, `owner_id`, and `approved_after` as
   integers. Choose `approved_after` as the setup's Unix timestamp so
   older staged runs cannot activate. Set `runtime_sha256` to the hash of
   the verified current private runtime file, and `runner_sha256` and
   `compose_sha256` to the hashes of the reviewed installed files. Supply
   `source` as the map of paths in the worker's `SOURCE_PATHS` to their
   full Git object IDs. Read those IDs from the reviewed infrastructure
   revision with `git rev-parse "REVISION:path"`. Use the approved
   running release's Prisma tree ID for `source.prisma`. Hold any changed
   schema or activation policy for its own review. Keep runtime digests
   and credentials in the private host directory.
6. Review a systemd oneshot service named
   `codex-christi-frontend-approval.service` with
   `ExecStart=/usr/bin/python3 -I -B /usr/local/libexec/codex-christi-frontend-release/approved_frontend_release.py`,
   `User=root`, `UMask=0077` and `TimeoutStartSec=50min`. A timer of the
   same name checks every two minutes using `OnActiveSec=2min` and
   `OnUnitInactiveSec=2min`. Leave the timer, staging variable and approval
   variable disabled until the owner approves the installation. The one-time
   setup arms future approvals, keeps staging disabled and leaves the held
   candidate in its slot. The first automated trial needs a fresh reviewed
   run after setup.

### Usual release and recovery

1. Stage one exact main-branch candidate with the existing workflow.
   Review its summary for the commit, stage archive checksum and bytes,
   both tested image IDs and the proof artifact digest. Approve only that
   run's “Approve staged Leaseweb frontend” job in the environment. The
   worker uses the first attempt of a run because GitHub's review history
   is recorded per run. A retried build needs a fresh workflow run or the
   owner-run fallback.
2. Leaseweb matches the owner review, environment, successful job, main
   revision and exact proof. Under the existing project, deployment and
   staging locks it checks the archive, resolved image identities, and
   the unchanged schema, runtime and release policy again. The existing
   offline settings check and read-only datastore preflight run before
   replacement. The existing four-host HTTPS checks and rollback run
   after replacement. The approval job in GitHub records authorization.
   The Leaseweb journal records the live result in
   `FRONTEND_APPROVAL_RELEASE`.
3. Keep the regular owner-run release and rollback available. A prior
   attempt receipt prevents a repeated request from replacing the app
   again. A refused preflight or failed release retains the staged
   candidate for review. A verified live release archives that exact
   candidate in the protected record and frees the inbox for the next
   release. The retained release checkpoints and both rollback images
   remain available. Inspect the service journal and release checkpoint
   before clearing a failed attempt or changing the approved inputs.

The December 5 local review ran
`PYTHONDONTWRITEBYTECODE=1 python3 -B scripts/tests/test_frontend_release.py -q`
from the detached frontend review checkout. All 53 tests passed with
synthetic GitHub, inbox, runtime, datastore and Docker fixtures. The added
credential redirect case then passed with
`python3 -B scripts/tests/test_frontend_release.py ApprovedFrontendReleaseTests.test_archive_redirect_drops_the_github_credential -v`.
The eight existing archive-inspector tests passed from the Leaseweb review
directory with `python3 -B test_inspect_staged_frontend_archive.py -q`.
The owner-run `81aa3120` package also passed `activate.py --check` offline.
The later setup rehearsal covered both GitHub credentials, the protected
merge, one SSH login and sudo request, failure before enabling approval, and
preservation of the live and staged `81aa3120` release.

## Public move and recovery

Coordinate final Django data/settings and external mail/storage/supplier checks
with the backend owner. Refresh the frontend catalog consistently if the old
origin has changed. Coordinate one active owner for shared Neon recovery jobs,
webhook capture and fulfillment during transition.

Before moving traffic, replace origin keys retained in historical Nginx Git
history. Removing current tracked key files does not remove historical keys.
Provision new private keys only in ignored VPS certificate directories and
coordinate both HTTPS hops. No key material belongs in a review patch or bundle.

Record Cloudflare DNS and recovery targets, verify current official Cloudflare
address ranges and Full (strict) TLS, and validate the separate public Caddy
Compose file/profile. Keep Next.js, Nginx, Django and PostgreSQL private. After
switching the intended origin, verify both domains through Cloudflare and their
required customer flows before enabling ordinary frontend/Nginx deployment.

Retain Hetzner and checkpoints through the agreed recovery window. DNS recovery
changes routing; it does not reconcile database writes accepted at different
origins. Define data recovery before accepting writes on the new origin.
