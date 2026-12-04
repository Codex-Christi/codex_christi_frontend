import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { merchizeCatalogPrisma as db } from '@/lib/prisma/shop/merchize/merchizeCatalogPrisma';

// The catalog client caches its database URL. Create one fixture per test file in its own process.
export async function createCatalogFixture(
  t: TestContext,
  provider: { MERCHIZE_BASE_URL: string; MERCHIZE_CATALOG_URL?: string },
) {
  const previous = { ...process.env };
  const originalFetch = globalThis.fetch;
  const cwd = process.cwd();
  const directory = await mkdtemp(join(tmpdir(), 'merchize-catalog-test-'));
  const databasePath = join(directory, 'catalog.db');
  t.after(async () => {
    try {
      await db.$disconnect();
    } finally {
      globalThis.fetch = originalFetch;
      if (process.cwd() !== cwd) process.chdir(cwd);
      for (const key of Object.keys(process.env)) if (!(key in previous)) delete process.env[key];
      Object.assign(process.env, previous);
      await rm(directory, { recursive: true, force: true });
    }
  });
  Object.assign(process.env, provider, {
    MERCHIZE_API_KEY: 'fixture',
    MERCHIZE_OFFLINE_CATALOG_DATABASE_URL: `file:${databasePath}`,
  });
  new Database(databasePath).close();
  execFileSync(
    process.execPath,
    [
      'node_modules/prisma/build/index.js',
      'db',
      'push',
      '--schema',
      'prisma/shop/merchize/priceCatalog.prisma',
    ],
    { stdio: 'pipe' },
  );
  return { db, directory };
}
