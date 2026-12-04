/** Linux/amd64 Node 26 image checks. All data is synthetic and local. */
import { existsSync, lstatSync, mkdirSync, openSync, closeSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

const root = '/app';
const catalog = root + '/data/db/shop/merchizeCatalog.db';
const requireApp = createRequire(existsSync(root + '/server.js') ? root + '/server.js' : root + '/package.json');
let stage = 'arguments';

function requireCondition(value) {
  if (!value) throw new Error('Image qualification check failed.');
}

function sharpModule() {
  try {
    return requireApp('sharp');
  } catch {
    return createRequire(requireApp.resolve('next/package.json'))('sharp');
  }
}

function platformCheck() {
  const expected = process.env.EXPECTED_NODE_VERSION;
  requireCondition(process.platform === 'linux' && process.arch === 'x64' &&
    (expected !== undefined
      ? /^[1-9][0-9]*\.[0-9]+\.[0-9]+$/.test(expected) && process.versions.node === expected
      : Number(process.versions.node.split('.')[0]) === 26));
}

async function nativeCheck() {
  stage = 'native SQLite';
  const Database = requireApp('better-sqlite3');
  const database = new Database(':memory:');
  try {
    database.exec('CREATE TABLE runtime_probe (value TEXT NOT NULL)');
    database.prepare('INSERT INTO runtime_probe (value) VALUES (?)').run('fixture');
    requireCondition(database.prepare('SELECT value FROM runtime_probe').get()?.value === 'fixture');
  } finally {
    database.close();
  }
  stage = 'Argon2';
  const argon2 = requireApp('argon2');
  const hash = await argon2.hash('codex-test-password', {
    type: argon2.argon2id, memoryCost: 4096, timeCost: 2, parallelism: 1,
  });
  requireCondition(await argon2.verify(hash, 'codex-test-password'));
  requireCondition(!(await argon2.verify(hash, 'different-test-password')));
  stage = 'Sharp WebP and AVIF';
  const sharp = sharpModule();
  for (const format of ['webp', 'avif']) {
    const bytes = await sharp(Buffer.alloc(16 * 16 * 3, 128), {
      raw: { width: 16, height: 16, channels: 3 },
    }).toFormat(format).toBuffer();
    const metadata = await sharp(bytes).metadata();
    requireCondition(metadata.width === 16 && metadata.height === 16);
  }
  console.log('Node 26 native checks=OK; SQLite, Argon2, WebP and AVIF=OK; platform=linux/amd64');
}

async function serveFixture() {
  stage = 'new catalog fixture';
  const sql = readFileSync('/checks/catalog-schema.sql', 'utf8');
  requireCondition(sql.length > 0 && sql.length <= 1000000 && !existsSync(catalog));
  for (const folder of ['/app/data', '/app/data/db', '/app/data/db/shop']) {
    try {
      lstatSync(folder);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      mkdirSync(folder);
    }
    requireCondition(lstatSync(folder).isDirectory() && !lstatSync(folder).isSymbolicLink());
  }
  // Exclusive creation refuses an existing database, including a dangling link.
  closeSync(openSync(catalog, 'wx', 0o600));
  const Database = requireApp('better-sqlite3');
  const database = new Database(catalog, { fileMustExist: true });
  try {
    database.exec(sql);
    requireCondition(database.pragma('quick_check', { simple: true }) === 'ok');
  } finally {
    database.close();
  }
  process.env.MERCHIZE_OFFLINE_CATALOG_DATABASE_URL = 'file:' + catalog;
  process.env.HOSTNAME = '127.0.0.1';
  stage = 'Next.js startup';
  await import(pathToFileURL(root + '/server.js').href);
}

async function getLocal(route, headers = {}) {
  const response = await fetch('http://127.0.0.1:3000' + route, {
    headers: { Host: 'codexchristi.org', ...headers },
    signal: AbortSignal.timeout(5000), redirect: 'error',
  });
  requireCondition(response.status === 200);
  return response;
}

async function httpCheck() {
  stage = 'readiness';
  requireCondition(/^[a-f0-9]{40}$/.test(process.env.APP_REVISION ?? ''));
  const ready = await (await getLocal('/api/health/ready')).json();
  requireCondition(ready?.status === 'ready' && ready.revision === process.env.APP_REVISION);
  stage = 'about page and static assets';
  const html = await (await getLocal('/about-us')).text();
  const assets = [...html.matchAll(/(?:src|href)=["'](\/_next\/static\/[^"'<> ]+)["']/g)]
    .map((match) => match[1].replaceAll('&amp;', '&'));
  const javascript = assets.find((asset) => /\.js(?:\?|$)/.test(asset));
  const stylesheet = assets.find((asset) => /\.css(?:\?|$)/.test(asset));
  requireCondition(javascript && stylesheet);
  requireCondition((await getLocal(javascript)).headers.get('content-type')?.includes('javascript'));
  requireCondition((await getLocal(stylesheet)).headers.get('content-type')?.includes('text/css'));
  stage = 'local image optimization';
  const image = await getLocal('/_next/image?url=%2FJesus_hoodie.png&w=320&q=75', { Accept: 'image/webp' });
  requireCondition(image.headers.get('content-type')?.startsWith('image/webp'));
  const metadata = await sharpModule()(Buffer.from(await image.arrayBuffer())).metadata();
  requireCondition(metadata.format === 'webp' && metadata.width > 0
    && metadata.width <= 320 && metadata.height > 0);
  console.log('Node 26 HTTP checks=OK; expected revision, about page, JS, CSS and local image=OK');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const mode = process.argv[2];
    requireCondition(process.argv.length === 3 && ['native', 'serve', 'http'].includes(mode));
    stage = 'Linux/amd64 Node 26';
    platformCheck();
    if (mode === 'native') await nativeCheck();
    if (mode === 'serve') await serveFixture();
    if (mode === 'http') await httpCheck();
  } catch {
    console.error('Node image qualification failed at ' + stage + '.');
    process.exitCode = 1;
  }
}
