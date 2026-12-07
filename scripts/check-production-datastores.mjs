import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import Database from 'better-sqlite3';
import pg from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaBetterSqlite3 } from '@prisma/adapter-better-sqlite3';
import { normalizePostgresSslMode } from '../src/lib/prisma/postgresSslMode.ts';
import { resolveShopOpsDataTarget } from '../src/lib/prisma/shop/shopOpsDataTarget.ts';

const clientPaths = {
  catalog: '../src/lib/prisma/shop/merchize/generated/merchizeCatalog/client.ts',
  admin: '../src/lib/prisma/adminOpsLedger/generated/adminOpsLedger/client.ts',
  paypal: '../src/lib/prisma/shop/paypal/txLedger/generated/paypalTxLedger/client.ts',
  fulfillment: '../src/lib/prisma/shop/merchizeFulfillmentOps/generated/merchizeFulfillmentOps/client.ts',
  userSecurity: '../src/lib/prisma/userSecurity/generated/userSecurity/client.ts',
};

const prismaRoot = fileURLToPath(new URL('../', import.meta.url));
const migrationTargets = {
  admin: ['prisma/adminOpsLedger/adminOpsLedger.schema.prisma', 'NEON_ADMIN_OPS_LEDGER_URL'],
  paypal: ['prisma/shop/paypal/paypalTXLedger.schema.prisma', 'PAYPAL_TX_LEDGER_NEON_DB_STRING'],
  fulfillment: ['prisma/shop/merchizeFulfillmentOps/merchizeFulfillmentOps.schema.prisma', 'MERCHIZE_FULFILLMENT_OPS_NEON_DB_STRING'],
  userSecurity: ['prisma/userSecurity/userSecurity.schema.prisma', 'NEON_USER_SECURITY_URL'],
};

function required(condition) {
  if (!condition) throw new Error('Datastore configuration or compatibility check failed.');
}

function migrationManifest(schema) {
  const root = path.join(prismaRoot, path.dirname(schema), 'migrations');
  return readdirSync(root, { withFileTypes: true }).filter((entry) => entry.isDirectory())
    .map(({ name }) => {
      required(/^\d{14}_[a-z][a-z0-9_]*$/.test(name));
      const sql = readFileSync(path.join(root, name, 'migration.sql'), 'utf8');
      const unix = sql.replace(/\r\n/g, '\n');
      const checksum = (source) => createHash('sha256').update(source).digest('hex');
      return { name, sql, checksums: new Set([checksum(sql), checksum(unix), checksum(unix.replace(/\n/g, '\r\n'))]) };
    }).sort((first, second) => first.name.localeCompare(second.name, 'en'));
}

export function pendingMigrations(manifest, history) {
  const applied = history.filter((row) => !row.rolled_back).sort((a, b) => a.migration_name.localeCompare(b.migration_name, 'en'));
  required(applied.length <= manifest.length);
  for (const [index, row] of applied.entries()) {
    const migration = manifest[index];
    required(row.finished && row.migration_name === migration.name && migration.checksums.has(row.checksum));
  }
  return manifest.slice(applied.length);
}

const identifier = '"[A-Za-z_][A-Za-z0-9_]*"';
const table = `(?:"public" \\. )?${identifier}`;
const type = '(?:(?:SMALLINT|INTEGER|BIGINT|TEXT|BOOLEAN|UUID|JSONB?|DATE|BYTEA|REAL|DOUBLE PRECISION)|(?:TIMESTAMP|TIMESTAMPTZ|VARCHAR|DECIMAL)(?: \\( [0-9]{1,5}(?: , [0-9]{1,5})? \\))?)';
const column = `${identifier} (?:${type}|SMALLSERIAL|SERIAL|BIGSERIAL)(?: NOT NULL)?(?: PRIMARY KEY)?`;
const list = `${identifier}(?: , ${identifier})*`;
const additiveStatements = [
  `ALTER TABLE ${table} ADD COLUMN ${identifier} ${type}`,
  `CREATE TABLE ${table} \\( ${column}(?: , ${column})*(?: , (?:CONSTRAINT ${identifier} )?PRIMARY KEY \\( ${list} \\))? \\)`,
  `CREATE INDEX ${identifier} ON ${table} \\( ${list} \\)`,
].map((statement) => new RegExp(`^${statement}$`, 'i'));

export function validateOnlineMigration(sql) {
  // The running image must remain compatible with every statement. Tokenize
  // quoted identifiers and comments before matching the supported SQL forms.
  required(sql.length <= 64 * 1024);
  const token = /(?:\s+|--[^\r\n]*|"[A-Za-z_][A-Za-z0-9_]*"|'(?:2s|15s)'|[A-Za-z_][A-Za-z0-9_]*|[0-9]+|[(),;.=])/y;
  const statements = [];
  let parts = [];
  while (token.lastIndex < sql.length) {
    const match = token.exec(sql);
    required(match);
    const [value] = match;
    if (/^\s|^--/.test(value)) continue;
    if (value === ';') {
      required(parts.length > 0);
      statements.push(parts.join(' '));
      parts = [];
    } else {
      parts.push(value);
    }
  }
  required(parts.length === 0);
  if (statements[0]?.toUpperCase() === 'BEGIN') {
    statements.shift();
    required(statements.pop()?.toUpperCase() === 'COMMIT');
    if (/^SET LOCAL lock_timeout = '2s'$/i.test(statements[0])) statements.shift();
    if (/^SET LOCAL statement_timeout = '15s'$/i.test(statements[0])) statements.shift();
  } else {
    // Prisma executes separate SQL statements separately unless the file opens
    // a transaction. One PostgreSQL DDL statement is already atomic.
    required(statements.length === 1);
  }
  required(statements.length > 0 && statements.every((statement) => additiveStatements.some((pattern) => pattern.test(statement))));
}

function sameDatabase(url) {
  required(['postgres:', 'postgresql:'].includes(url.protocol) && url.hostname.endsWith('.neon.tech'));
  required(url.username && url.password && url.pathname.length > 1 && !url.hash && (!url.port || url.port === '5432'));
  required(!url.searchParams.has('schema') || url.searchParams.get('schema') === 'public');
  required(!url.searchParams.has('host') && !url.searchParams.has('options'));
  return [url.hostname.replace(/-pooler(?=\.)/, ''), decodeURIComponent(url.pathname)];
}

export function directMigrationUrl(runtime, direct) {
  const source = new URL(runtime);
  const destination = new URL(direct);
  const [runtimeHost, runtimeDb] = sameDatabase(source);
  const [directHost, directDb] = sameDatabase(destination);
  required(destination.hostname === directHost && runtimeHost === directHost && runtimeDb === directDb);
  destination.search = '';
  destination.searchParams.set('sslmode', 'require');
  destination.searchParams.set('sslaccept', 'strict');
  destination.searchParams.set('schema', 'public');
  return destination.href;
}

async function readMigrationHistory(connection) {
  const url = new URL(normalizePostgresSslMode(connection));
  sameDatabase(url);
  if (!url.searchParams.has('sslmode')) url.searchParams.set('sslmode', 'verify-full');
  const client = new pg.Client({
    connectionString: url.href,
    connectionTimeoutMillis: 10000,
    query_timeout: 12000,
  });
  try {
    await client.connect();
    await client.query('BEGIN READ ONLY');
    await client.query("SET LOCAL statement_timeout = '10s'");
    const { rows } = await client.query(`
      SELECT migration_name, checksum, finished_at IS NOT NULL AS finished, rolled_back_at IS NOT NULL AS rolled_back
      FROM public._prisma_migrations
    `);
    await client.query('COMMIT');
    return rows;
  } finally {
    await client.end();
  }
}

function migrateTarget(schema, variable, connection, target) {
  const session = new URL(connection);
  session.searchParams.set('options', '-c lock_timeout=2000 -c statement_timeout=15000');
  const result = spawnSync(process.execPath, [
    path.join(prismaRoot, 'node_modules/prisma/build/index.js'), 'migrate', 'deploy', '--schema', schema,
  ], {
    cwd: prismaRoot,
    env: {
      PATH: process.env.PATH,
      HOME: '/tmp',
      CHECKPOINT_DISABLE: '1',
      NODE_ENV: 'production',
      PAYPAL_TX_LEDGER_NEON_BRANCH: target,
      MERCHIZE_FULFILLMENT_OPS_NEON_BRANCH: target,
      [variable]: session.href,
    },
    stdio: 'ignore',
    timeout: 90000,
    killSignal: 'SIGKILL',
  });
  required(result.status === 0);
}

export async function applyPendingMigrations(env = process.env, report = console.log, operations = {}) {
  const { loadManifest = migrationManifest, readHistory = readMigrationHistory, migrate = migrateTarget } = operations;
  let stage = 'configuration';
  try {
    const { connections, target } = resolveDatastores({ ...env,
      MERCHIZE_OFFLINE_CATALOG_DATABASE_URL: 'file:/app/data/db/shop/merchizeCatalog.db',
    });
    const plan = [];
    for (const [name, connection] of Object.entries(connections)) {
      stage = `${name}-history`;
      const [schema, directVariable] = migrationTargets[name];
      const variable = target === 'dev' && ['paypal', 'fulfillment'].includes(name)
        ? directVariable.replace(/_STRING$/, '_DEV_STRING') : directVariable;
      const manifest = loadManifest(schema);
      const pending = pendingMigrations(manifest, await readHistory(connection));
      if (pending.length === 0) continue;
      stage = `${name}-online-safety`;
      pending.forEach(({ sql }) => validateOnlineMigration(sql));
      stage = `${name}-direct-target`;
      // Some older releases used an unpooled URL directly at runtime. Reuse it
      // when there is no explicit direct value; a pooler URL still fails here.
      const direct = directMigrationUrl(connection, env[variable]?.trim() || connection);
      const directPending = pendingMigrations(manifest, await readHistory(direct));
      required(directPending.length === pending.length && directPending.every((entry, index) => entry === pending[index]));
      plan.push({ name, schema, variable, direct, connection, manifest, pending });
    }
    for (const { name, schema, variable, direct, connection, manifest, pending } of plan) {
      stage = `${name}-migrate`;
      await migrate(schema, variable, direct, target);
      required(pendingMigrations(manifest, await readHistory(connection)).length === 0);
      report(`Datastore ${name}=OK; applied=${pending.length}`);
    }
    report(`Pending Prisma migrations=${plan.reduce((total, item) => total + item.pending.length, 0)}`);
  } catch {
    // Do not emit URLs, SQL, or diagnostic details including credentials.
    throw new Error(`Production Prisma migration stopped at ${stage}.`);
  }
}

export function resolveDatastores(env = process.env) {
  required(env.NODE_ENV === 'production');
  const status = resolveShopOpsDataTarget(env);
  required(status.aligned && status.target);
  const production = status.target === 'prod';
  const connections = {
    admin: env.NEON_ADMIN_OPS_LEDGER_POOLED_URL ?? env.NEON_ADMIN_OPS_LEDGER_URL,
    paypal: production
      ? env.PAYPAL_TX_LEDGER_NEON_POOLED_DB_STRING
      : env.PAYPAL_TX_LEDGER_NEON_POOLED_DB_DEV_STRING,
    fulfillment: production
      ? env.MERCHIZE_FULFILLMENT_OPS_NEON_POOLED_DB_STRING?.trim() || env.MERCHIZE_FULFILLMENT_OPS_DATABASE_URL?.trim()
      : env.MERCHIZE_FULFILLMENT_OPS_NEON_POOLED_DB_DEV_STRING?.trim() || env.MERCHIZE_FULFILLMENT_OPS_DATABASE_DEV_URL?.trim(),
  };
  const userSecurity = env.NEON_USER_SECURITY_POOLED_URL?.trim() || env.NEON_USER_SECURITY_URL?.trim();
  if (userSecurity) connections.userSecurity = userSecurity;
  for (const value of Object.values(connections)) {
    required(typeof value === 'string' && value.length > 0);
    const url = new URL(value);
    required(['postgres:', 'postgresql:'].includes(url.protocol));
    required(url.hostname.endsWith('.neon.tech') && url.pathname.length > 1 && !url.hash);
    // The app uses PrismaPg's public namespace, not a URL-selected schema.
    required(!url.searchParams.has('schema') || url.searchParams.get('schema') === 'public');
    // Mirror the app's SSL normalization; credentials and endpoint names are never logged.
    const normalized = new URL(normalizePostgresSslMode(value));
    const sslMode = normalized.searchParams.get('sslmode')?.toLowerCase();
    required(!sslMode || sslMode === 'verify-full');
  }
  const catalogUrl = env.MERCHIZE_OFFLINE_CATALOG_DATABASE_URL;
  required(typeof catalogUrl === 'string' && catalogUrl.startsWith('file:'));
  const catalogPath = catalogUrl.slice('file:'.length);
  required(path.isAbsolute(catalogPath) && catalogPath !== ':memory:');
  return { connections, catalogPath, target: status.target };
}

async function loadClient(name) {
  const generated = await import(new URL(clientPaths[name], import.meta.url).href);
  required(generated.PrismaClient && generated.Prisma?.ModelName);
  return generated;
}

export async function verifyModels(client, Prisma) {
  const modelNames = Object.values(Prisma.ModelName);
  required(modelNames.length > 0);
  for (const model of modelNames) {
    const delegate = model[0].toLowerCase() + model.slice(1);
    required(typeof client[delegate]?.findMany === 'function');
    // Empty OR is false: Prisma selects its scalar columns but returns no records.
    const rows = await client[delegate].findMany({ where: { OR: [] }, take: 1 });
    required(Array.isArray(rows) && rows.length === 0);
  }
}

export async function verifyNeon(client, Prisma) {
  await client.$transaction(async (transaction) => {
    await transaction.$executeRawUnsafe('SET TRANSACTION READ ONLY');
    await transaction.$executeRawUnsafe("SET LOCAL statement_timeout = '10000ms'");
    const setting = await transaction.$queryRawUnsafe("SELECT current_setting('transaction_read_only') AS read_only");
    required(setting.length === 1 && setting[0].read_only === 'on');
    await verifyModels(transaction, Prisma);
  }, { maxWait: 10000, timeout: 30000 });
}

export async function verifyCatalog(catalogPath) {
  required(existsSync(catalogPath));
  const descriptor = openSync(catalogPath, 'r');
  const header = Buffer.alloc(20);
  try {
    required(readSync(descriptor, header, 0, header.length, 0) === header.length);
  } finally {
    closeSync(descriptor);
  }
  required(header.subarray(0, 16).equals(Buffer.from('SQLite format 3\0')));
  if (header[18] === 2 || header[19] === 2) {
    // A clean WAL snapshot without sidecars may make SQLite try to create them.
    // Fail closed; initial archived-app readiness handles its normal startup separately.
    // Never copy an active database piecemeal or bypass WAL with immutable=1.
    required(existsSync(`${catalogPath}-wal`) && existsSync(`${catalogPath}-shm`));
  }
  const database = new Database(catalogPath, { readonly: true, fileMustExist: true, timeout: 5000 });
  try {
    database.pragma('query_only = ON');
    required(database.pragma('quick_check', { simple: true }) === 'ok');
  } finally {
    database.close();
  }
  const { PrismaClient, Prisma } = await loadClient('catalog');
  const client = new PrismaClient({
    adapter: new PrismaBetterSqlite3({ url: `file:${catalogPath}`, readonly: true, fileMustExist: true, timeout: 5000 }),
    log: [],
  });
  try {
    await verifyModels(client, Prisma);
  } finally {
    await client.$disconnect();
  }
}

export async function checkProductionDatastores(env = process.env, report = console.log) {
  let stage = 'configuration';
  try {
    // No app modules, callbacks, migrations, catalog synchronization or credentials helpers run.
    const { connections, catalogPath } = resolveDatastores(env);
    stage = 'catalog';
    await verifyCatalog(catalogPath);
    report('Datastore catalog=OK; access=read-only');
    for (const name of Object.keys(connections)) {
      stage = name;
      const { PrismaClient, Prisma } = await loadClient(name);
      const client = new PrismaClient({
        adapter: new PrismaPg({
          connectionString: normalizePostgresSslMode(connections[name]),
          max: 1,
          connectionTimeoutMillis: 10000,
        }),
        log: [],
      });
      try {
        await verifyNeon(client, Prisma);
      } finally {
        await client.$disconnect();
      }
      report(`Datastore ${name}=OK; access=read-only`);
    }
    report('Production datastores=OK; schema changes=none');
  } catch {
    // Driver errors can contain endpoints, SQL or credentials. Emit only a fixed stage.
    throw new Error(`Production datastore check failed at ${stage}; existing databases unchanged.`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    if (process.argv.length === 2) await checkProductionDatastores();
    else if (process.argv.length === 3 && process.argv[2] === '--pending-migrations') await applyPendingMigrations();
    else throw new Error('Invalid production datastore operation.');
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
