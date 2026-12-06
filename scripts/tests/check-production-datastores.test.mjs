import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import Database from 'better-sqlite3';
import { Prisma } from '../../src/lib/prisma/shop/merchize/generated/merchizeCatalog/client.ts';
import {
  applyPendingMigrations,
  checkProductionDatastores,
  directMigrationUrl,
  pendingMigrations,
  resolveDatastores,
  validateOnlineMigration,
  verifyCatalog,
  verifyNeon,
} from '../check-production-datastores.mjs';

// Generate the catalog client first, then run with node --import tsx --test.
// All SQLite databases below are disposable fixtures; no Neon connection is made.
const quote = (value) => `"${value.replaceAll('"', '""')}"`;
const hash = (filename) => createHash('sha256').update(readFileSync(filename)).digest('hex');

function createCatalog(context, { omit = null, wal = false, keepOpen = false } = {}) {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'codex-datastore-test-'));
  const filename = path.join(directory, 'catalog.db');
  const database = new Database(filename);
  context.after(() => {
    if (database.open) database.close();
    rmSync(directory, { recursive: true, force: true });
  });
  if (wal) database.pragma('journal_mode = WAL');
  for (const [index, model] of Object.values(Prisma.ModelName).entries()) {
    if (omit === 'table' && index === 0) continue;
    const fields = Object.values(Prisma[`${model}ScalarFieldEnum`]);
    if (omit === 'column' && index === 0) fields.pop();
    database.exec(`CREATE TABLE ${quote(model)} (${fields.map((field) => `${quote(field)} TEXT`).join(',')})`);
  }
  if (!keepOpen) database.close();
  return { directory, filename };
}

test('the generated client verifies SQLite schema without changing its file or directory', async (context) => {
  const { directory, filename } = createCatalog(context);
  const before = hash(filename);
  await verifyCatalog(filename);
  assert.equal(hash(filename), before);
  assert.deepEqual(readdirSync(directory), ['catalog.db']);
});

test('compatibility checks query actual tables and scalar columns, even with zero matching rows', async (context) => {
  for (const omit of ['table', 'column']) {
    await context.test(`missing ${omit} fails`, async (child) => {
      const { filename } = createCatalog(child, { omit });
      await assert.rejects(verifyCatalog(filename));
    });
  }
});

test('a missing SQLite database is never created', async (context) => {
  const { directory } = createCatalog(context);
  const missing = path.join(directory, 'missing.db');
  await assert.rejects(verifyCatalog(missing));
  assert.equal(existsSync(missing), false);
  assert.deepEqual(readdirSync(directory), ['catalog.db']);
});

test('a clean WAL snapshot fails before SQLite can create sidecars', async (context) => {
  const { directory, filename } = createCatalog(context, { wal: true });
  const before = hash(filename);
  assert.deepEqual(readdirSync(directory), ['catalog.db']);
  await assert.rejects(verifyCatalog(filename));
  assert.equal(hash(filename), before);
  assert.deepEqual(readdirSync(directory), ['catalog.db']);
});

test('existing live WAL metadata supports read-only generated-client checks', async (context) => {
  const { filename } = createCatalog(context, { wal: true, keepOpen: true });
  assert.equal(existsSync(`${filename}-wal`), true);
  assert.equal(existsSync(`${filename}-shm`), true);
  await verifyCatalog(filename);
});

function neonFixture(readOnly = 'on') {
  const calls = [];
  const transaction = {
    async $executeRawUnsafe(sql) { calls.push(sql); },
    async $queryRawUnsafe(sql) { calls.push(sql); return [{ read_only: readOnly }]; },
    example: {
      async findMany(query) { calls.push(query); return []; },
    },
  };
  const client = {
    async $transaction(callback, options) {
      assert.deepEqual(options, { maxWait: 10000, timeout: 30000 });
      return callback(transaction);
    },
  };
  return { calls, client, Prisma: { ModelName: { Example: 'Example' } } };
}

test('Neon transactions become read-only before bounded, zero-record schema queries', async () => {
  const fixture = neonFixture();
  await verifyNeon(fixture.client, fixture.Prisma);
  assert.deepEqual(fixture.calls, [
    'SET TRANSACTION READ ONLY',
    "SET LOCAL statement_timeout = '10000ms'",
    "SELECT current_setting('transaction_read_only') AS read_only",
    { where: { OR: [] }, take: 1 },
  ]);
});

test('Neon schema queries stop if the server does not confirm a read-only transaction', async () => {
  const fixture = neonFixture('off');
  await assert.rejects(verifyNeon(fixture.client, fixture.Prisma));
  assert.equal(fixture.calls.length, 3);
});

const neonUrl = 'postgresql://fixture:fixture@ep-fixture.neon.tech/fixture?sslmode=require';
const environment = {
  NODE_ENV: 'production',
  SHOP_OPS_DATA_TARGET: 'prod',
  NEON_ADMIN_OPS_LEDGER_POOLED_URL: neonUrl,
  PAYPAL_TX_LEDGER_NEON_POOLED_DB_STRING: neonUrl,
  MERCHIZE_FULFILLMENT_OPS_NEON_POOLED_DB_STRING: neonUrl,
  MERCHIZE_OFFLINE_CATALOG_DATABASE_URL: 'file:/fixture/catalog.db',
};

test('connection checks retain the existing target and reject incompatible endpoints or namespaces', () => {
  assert.equal(resolveDatastores(environment).target, 'prod');
  for (const url of [
    'postgresql://fixture:fixture@localhost/fixture',
    `${neonUrl}&schema=other`,
    neonUrl.replace('require', 'no-verify'),
    undefined,
  ]) {
    assert.throws(() => resolveDatastores({ ...environment, PAYPAL_TX_LEDGER_NEON_POOLED_DB_STRING: url }));
  }
});

test('failure messages omit connection-string details and leave databases unchanged', async () => {
  const reports = [];
  await assert.rejects(
    checkProductionDatastores({ ...environment, PAYPAL_TX_LEDGER_NEON_POOLED_DB_STRING: 'private-invalid-value' }, (line) => reports.push(line)),
    { message: 'Production datastore check failed at configuration; existing databases unchanged.' },
  );
  assert.deepEqual(reports, []);
});

test('User Security is optional and uses the same read-only connection rules when configured', () => {
  assert.equal(resolveDatastores(environment).connections.userSecurity, undefined);
  assert.equal(resolveDatastores({
    ...environment,
    NEON_USER_SECURITY_POOLED_URL: neonUrl,
    NEON_USER_SECURITY_URL: 'ignored-direct-url',
  }).connections.userSecurity, neonUrl);
  assert.throws(() => resolveDatastores({
    ...environment,
    NEON_USER_SECURITY_URL: `${neonUrl}&schema=other`,
  }));
});

const onlineSql = (change) => [
  'BEGIN;',
  "SET LOCAL lock_timeout = '2s';",
  "SET LOCAL statement_timeout = '15s';",
  change,
  'COMMIT;',
].join('\n');

const sqlFixture = onlineSql('ALTER TABLE "Example" ADD COLUMN "description" TEXT;');
const migration = (name, sql = sqlFixture) => ({
  name, sql, checksums: new Set([createHash('sha256').update(sql).digest('hex')]),
});
const applied = (entry) => ({
  migration_name: entry.name,
  checksum: [...entry.checksums][0],
  finished: true,
  rolled_back: false,
});

test('migration history skips the exact applied prefix and stops on an edited, failed or missing migration', () => {
  const first = migration('20260101000000_create_table');
  const second = migration('20260102000000_add_column');
  assert.deepEqual(pendingMigrations([first, second], [applied(first)]), [second]);
  assert.deepEqual(pendingMigrations([first, second], [applied(second), applied(first)]), []);
  const retry = { ...applied(second), finished: false, rolled_back: true };
  assert.deepEqual(pendingMigrations([first, second], [applied(first), retry]), [second]);
  for (const history of [
    [{ ...applied(first), checksum: 'edited' }],
    [{ ...applied(first), finished: false }],
    [applied(second)],
    [applied(first), applied(first)],
    [applied(first), applied(second), applied(migration('20260103000000_out_of_band'))],
  ]) {
    assert.throws(() => pendingMigrations([first, second], history));
  }
});

test('online migrations allow bounded transactional additions and exclude changes that can break the previous image', () => {
  assert.doesNotThrow(() => validateOnlineMigration(sqlFixture));
  assert.doesNotThrow(() => validateOnlineMigration('ALTER TABLE "Example" ADD COLUMN "description" TEXT;'));
  assert.doesNotThrow(() => validateOnlineMigration('BEGIN; ALTER TABLE "Example" ADD COLUMN "description" TEXT; COMMIT;'));
  assert.doesNotThrow(() => validateOnlineMigration(onlineSql([
    '-- A table and a separate index are safe additions.',
    'CREATE TABLE "public"."Audit" ("id" BIGSERIAL NOT NULL, "timestamp" TIMESTAMP(3) NOT NULL, CONSTRAINT "Audit_pkey" PRIMARY KEY ("id"));',
    'CREATE INDEX "Audit_timestamp_idx" ON "Audit"("timestamp");',
  ].join('\n'))));
  for (const sql of [
    'ALTER TABLE "Example" ADD COLUMN "description" TEXT; ALTER TABLE "Example" ADD COLUMN "tip" TEXT;',
    onlineSql('ALTER TABLE "Example" DROP COLUMN "description";'),
    onlineSql('ALTER TABLE "Example" ADD COLUMN "required" TEXT NOT NULL;'),
    onlineSql('CREATE UNIQUE INDEX "NewIndex" ON "Example"("id");'),
    onlineSql('ALTER TABLE "Example" ADD COLUMN "row" TEXT; COMMIT; CREATE INDEX "X" ON "Example"("row");'),
    onlineSql('ALTER TABLE "Example" ADD COLUMN "x" TEXT; -- buried statement\nDROP TABLE "Example";'),
    sqlFixture.replace("'2s'", "'20s'"),
  ]) assert.throws(() => validateOnlineMigration(sql));
});

test('the direct migration credential must point to the exact live database', () => {
  const pooled = neonUrl.replace('ep-fixture.', 'ep-fixture-pooler.');
  const direct = new URL(directMigrationUrl(pooled, neonUrl));
  assert.equal(direct.hostname, 'ep-fixture.neon.tech');
  assert.equal(direct.searchParams.get('sslaccept'), 'strict');
  for (const endpoint of [
    pooled,
    neonUrl.replace('ep-fixture.', 'ep-other.'),
    neonUrl.replace('/fixture?', '/other?'),
    `${neonUrl}&schema=other`,
    `${neonUrl}&host=other`,
  ]) assert.throws(() => directMigrationUrl(pooled, endpoint));
});

test('planning validates all targets before writes, leaves unchanged histories alone and checks the result', async () => {
  const first = migration('20260101000000_create_table');
  const second = migration('20260102000000_add_column');
  const admin = neonUrl.replace('/fixture?', '/admin?');
  const paypal = neonUrl.replace('/fixture?', '/paypal?');
  const fulfillment = neonUrl.replace('/fixture?', '/fulfillment?');
  const env = {
    ...environment,
    NEON_ADMIN_OPS_LEDGER_POOLED_URL: admin,
    PAYPAL_TX_LEDGER_NEON_POOLED_DB_STRING: paypal,
    MERCHIZE_FULFILLMENT_OPS_NEON_POOLED_DB_STRING: fulfillment,
    PAYPAL_TX_LEDGER_NEON_DB_STRING: paypal,
  };
  const events = [];
  const reports = [];
  let deployed = false;
  let drift = false;
  const operations = {
    loadManifest: (schema) => schema.includes('/paypal/') ? [first, second] : [first],
    readHistory: async (url) => {
      const database = new URL(url).pathname;
      events.push(database);
      if (database === '/fulfillment' && drift) return [{ ...applied(first), checksum: 'edited' }];
      return database === '/paypal' && deployed ? [applied(first), applied(second)] : [applied(first)];
    },
    migrate: (schema, variable, connection, target) => {
      assert.match(schema, /\/paypal\//);
      assert.equal(variable, 'PAYPAL_TX_LEDGER_NEON_DB_STRING');
      assert.equal(new URL(connection).pathname, '/paypal');
      assert.equal(target, 'prod');
      assert.equal(events.includes('/fulfillment'), true);
      events.push('deploy');
      deployed = true;
    },
  };
  drift = true;
  await assert.rejects(applyPendingMigrations(env, (line) => reports.push(line), operations), /fulfillment-history/);
  assert.equal(deployed, false);
  assert.deepEqual(reports, []);
  drift = false;
  events.length = 0;
  await applyPendingMigrations(env, (line) => reports.push(line), operations);
  assert.deepEqual(events, ['/admin', '/paypal', '/paypal', '/fulfillment', 'deploy', '/paypal']);
  assert.deepEqual(reports, ['Datastore paypal=OK; applied=1', 'Pending Prisma migrations=1']);
  events.length = 0;
  reports.length = 0;
  await applyPendingMigrations(env, (line) => reports.push(line), operations);
  assert.deepEqual(events, ['/admin', '/paypal', '/fulfillment']);
  assert.deepEqual(reports, ['Pending Prisma migrations=0']);
});
