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

## Automatic releases from protected main

A merge into protected `main` authorizes a routine frontend release. GitHub
tests the commit, builds the runtime and checker images once, verifies them
offline, and submits that exact pair to the existing Leaseweb inbox. The
final Actions job calls the existing Bash deployment through the restricted
SSH account and records the live receipt after all four public checks pass.
Pull requests and manual measurements still run checks. Only a fresh main
push stages and deploys automatically.

The test job reuses all five generated Prisma clients after an exact cache
hit. The key includes the schemas, generator configuration, dependency
lockfile, Node version, OS and architecture. The Docker build independently
reuses the generated layer when its inputs are unchanged. The workflow
summary records whether the test job reused its clients.

### Host release and recovery

The restricted SSH account can prepare the staging slot and request a
deployment for one exact GitHub run, commit and archive. The host checks
the active first push run, the two successful jobs, protected main, the proof
ZIP digest, the private receipt and both image identities. It repeats the
authorization check under the existing project, deployment and staging
locks before calling `devScripts/production.sh`. The GitHub credential
remains read-only with Actions and Contents access to the frontend repo.
The SSH account uses one fixed privileged command for this deployment.
The merge authorizes the release and the deploy job reports its result.

For each attempt the release verifies the currently running frontend,
recorded image pair and saved runtime environment. It carries that verified
environment into the candidate, including the current server and browser
PayPal mode. A pending edit to the project environment file stays pending.
An owner reload can establish a new active snapshot, after which the next
release verifies and uses it. If the live container and its saved settings
disagree, the release stops before replacement.

When the candidate's Prisma files match those of the running revision, the
release skips migration work. When they change, the checker reads migration
history and applies eligible pending PostgreSQL migrations with the pinned
Prisma CLI over matching direct connections. It checks all configured
histories before any write and keeps the previous app serving. The SQLite
catalog continues through the read-only compatibility check. Use migrations
that keep the currently running app compatible. Unsupported or failed
migrations stop that candidate and leave the running frontend in service.
See [Prisma deploy](https://docs.prisma.io/docs/cli/migrate/deploy) and
[Neon connection types](https://neon.com/docs/connect/choose-connection.md).

After migration and datastore checks pass, the existing runner replaces
the app from the verified image. Readiness checks cover both apex and both
`www` names. A failed app or public check restores the previous image,
Compose file and runtime snapshot. An additive database migration may
already have succeeded when the app rolls back. The prior app must remain
compatible with that database state.

Use the Actions deploy log and the protected attempt record in
`/var/lib/codex-christi-deploy/approved-frontend`. The release archives
superseded candidates and verified terminal attempts so a failed release can
be followed by a newer commit. A new authorized run can clear a canceled
run's staging slot before uploading. An unresolved
interrupted attempt keeps its evidence and requires inspection before a
second replacement. Existing owner-run recovery checkpoints remain usable.

### Upgrade from the separate GitHub approval

The December 5 setup installed the existing worker and enabled staging.
Workflow run [47503463847](https://github.com/Codex-Christi/codex_christi_frontend/actions/runs/47503463847)
staged `81aa3120`, which was activated separately and verified on all four
hostnames. Its archive and receipt were then retained under
`/var/lib/codex-christi-deploy/approved-frontend/held-81aa3120d88e5971ae6456e7237a8260433213dc`.

Coordinate publication and the one-time Leaseweb administrator upgrade.
The upgrade verifies the exact installed code and the new protected merge.
It gives the existing frontend SSH account the scoped deploy command and
removes the old approval timer and service. It keeps the active container and
settings serving and restores the previous code and timer if verification
fails. The restored files and release checkpoints are retained under the
root-owned release state directory.

### Verification

The December 5 local review used the existing release tests against
isolated Docker, GitHub and HTTPS fixtures:

```sh
PYTHONDONTWRITEBYTECODE=1 python3 -B -m unittest discover -s scripts/tests -p test_frontend_release.py -q
PYTHONDONTWRITEBYTECODE=1 python3 -B -m unittest discover -s scripts/tests -p test_resolve_node_image.py -q
node --import tsx --test scripts/tests/check-production-datastores.test.mjs scripts/tests/check-release-settings.test.mjs scripts/tests/runtime-config.test.mjs
```

The 81 release tests, six Node image policy tests and 25 datastore and
settings tests passed. The fixtures cover a failed migration, failed
replacement, unchanged Prisma, edited settings, interrupted archival and
worker upgrade rollback. Both Linux AMD64 images built and passed
`scripts/tests/check-runtime-image-config.sh` with synthetic sandbox and
live settings. The runtime build reused the generated Prisma layer. A
disposable PostgreSQL test verified timeout bounds and that a failed
transactional migration rolls back its earlier statement.

The December 6 direct deployment review passed the release and settings
suites. The new cases cover the restricted prepare and deploy commands,
the active Actions run and exact receipt, and restoration of the original
timer after an installer failure. A disposable Ubuntu fixture checked the
effective sudo policy. The one privileged command was accepted, and Bash
and additional arguments were refused.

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
