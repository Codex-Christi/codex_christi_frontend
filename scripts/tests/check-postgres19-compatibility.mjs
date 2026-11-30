/** Read-only Prisma checks against disposable local PostgreSQL 19 fixtures.
 * Run with node --import tsx. The caller creates and removes the fixture server.
 * This does not connect to Neon or measure Neon's production performance.
 */
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';
import { PrismaPg } from '@prisma/adapter-pg';
import { verifyNeon } from '../check-production-datastores.mjs';

const fixtures = [
  ['admin', 'codex_test_admin_ops', '../../src/lib/prisma/adminOpsLedger/generated/adminOpsLedger/client.ts'],
  ['paypal', 'codex_test_paypal', '../../src/lib/prisma/shop/paypal/txLedger/generated/paypalTxLedger/client.ts'],
  ['fulfillment', 'codex_test_fulfillment', '../../src/lib/prisma/shop/merchizeFulfillmentOps/generated/merchizeFulfillmentOps/client.ts'],
];
const fixtureNames = new Set(['codex_test_probe', ...fixtures.map(([, name]) => name)]);

export function fixtureConnection(env = process.env) {
  if (env.CODEX_TEST_DISPOSABLE_POSTGRES !== '1') throw new Error('Fixture opt-in is missing.');
  const url = new URL(env.CODEX_TEST_POSTGRES_URL ?? '');
  if (!['postgres:', 'postgresql:'].includes(url.protocol)
    || url.hostname !== '127.0.0.1' || !url.username || !url.password
    || (url.port && url.port !== '5432') || url.search || url.hash
    || !fixtureNames.has(url.pathname.slice(1))) {
    throw new Error('Only the disposable loopback fixture is allowed.');
  }
  return url;
}

export async function checkPostgres19Compatibility(env = process.env, report = console.log) {
  let stage = 'fixture configuration';
  try {
    const base = fixtureConnection(env);
    for (const [name, database, modulePath] of fixtures) {
      stage = name;
      const url = new URL(base);
      url.pathname = '/' + database;
      const { PrismaClient, Prisma } = await import(new URL(modulePath, import.meta.url).href);
      const client = new PrismaClient({
        adapter: new PrismaPg({
          connectionString: url.href,
          ssl: false,
          max: 1,
          connectionTimeoutMillis: 5000,
          idleTimeoutMillis: 5000,
          options: '-c default_transaction_read_only=on -c statement_timeout=10000',
        }),
        log: [],
      });
      const started = performance.now();
      try {
        const [server] = await client.$queryRawUnsafe(
          "SELECT current_setting('server_version_num') AS version, current_database() AS database, current_setting('transaction_read_only') AS read_only",
        );
        if (Math.floor(Number(server?.version) / 10000) !== 19
          || server?.database !== database || server?.read_only !== 'on') {
          throw new Error('The fixture identity or read-only session differs.');
        }
        // Checks every generated model and its scalar columns without reading rows.
        await verifyNeon(client, Prisma);
      } finally {
        await client.$disconnect();
      }
      report(`PostgreSQL 19 fixture ${name}=OK; access=read-only; elapsed_ms=${Math.round(performance.now() - started)}`);
    }
    report('Disposable PostgreSQL 19 compatibility=OK; Neon performance=not measured');
  } catch {
    // Drivers may include connection strings and SQL in their errors.
    throw new Error(`Disposable PostgreSQL 19 check failed at ${stage}; no Neon connection attempted.`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const deadline = setTimeout(() => {
    console.error('Disposable PostgreSQL 19 check exceeded its time limit.');
    process.exit(1);
  }, 110000);
  deadline.unref();
  try {
    await checkPostgres19Compatibility();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  } finally {
    clearTimeout(deadline);
  }
}
