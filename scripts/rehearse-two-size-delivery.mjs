import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const require = createRequire(import.meta.url);
function localPlaywright() {
  if (process.env.UI_REVIEW_PLAYWRIGHT) return path.resolve(process.env.UI_REVIEW_PLAYWRIGHT);
  try {
    return require.resolve('playwright');
  } catch {
    const cache = path.join(homedir(), '.npm', '_npx');
    if (existsSync(cache)) {
      for (const entry of readdirSync(cache).sort()) {
        const file = path.join(cache, entry, 'node_modules/playwright/index.mjs');
        if (existsSync(file)) return file;
      }
    }
    throw new Error(
      'No local Playwright found. Set UI_REVIEW_PLAYWRIGHT to an installed Playwright entry file. Nothing was downloaded.',
    );
  }
}

// The child gets no deployment credentials, .env loader, or inherited Node startup hooks.
const run = spawnSync(
  process.execPath,
  [
    '--import',
    './scripts/checkout-rehearsal/offline-network.mjs',
    '--require',
    'next/dist/server/node-environment',
    '--conditions=react-server',
    '--import',
    'tsx',
    '--test',
    './scripts/checkout-rehearsal/delivery.test.mjs',
  ],
  {
    cwd: root,
    stdio: 'inherit',
    env: {
      HOME: homedir(),
      PATH: process.env.PATH,
      NODE_ENV: 'test',
      ...(process.env.PLAYWRIGHT_BROWSERS_PATH && {
        PLAYWRIGHT_BROWSERS_PATH: process.env.PLAYWRIGHT_BROWSERS_PATH,
      }),
      UI_REVIEW_PLAYWRIGHT: pathToFileURL(localPlaywright()).href,
      AWS_EC2_METADATA_DISABLED: 'true',
      CHECKOUT_REHEARSAL: 'offline',
    },
  },
);
if (run.error) throw run.error;
process.exitCode = run.status ?? 1;
