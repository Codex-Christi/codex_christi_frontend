import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { homedir } from 'node:os';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

function installedPlaywright() {
  if (process.env.UI_REVIEW_PLAYWRIGHT) return path.resolve(process.env.UI_REVIEW_PLAYWRIGHT);
  try {
    return createRequire(import.meta.url).resolve('playwright');
  } catch {
    const dir = path.join(homedir(), '.npm', '_npx');
    for (const d of existsSync(dir) ? readdirSync(dir).sort() : []) {
      const entry = path.join(dir, d, 'node_modules/playwright/index.mjs');
      if (existsSync(entry)) return entry;
    }
    throw Error(
      'Set UI_REVIEW_PLAYWRIGHT to an installed local Playwright entry file. Nothing was downloaded.',
    );
  }
}
const run = spawnSync(
  process.execPath,
  [
    '--import',
    './scripts/checkout-rehearsal/offline-network.mjs',
    '--import',
    'tsx',
    './scripts/checkout-rehearsal/keyboard/check.mjs',
  ],
  {
    cwd: fileURLToPath(new URL('../', import.meta.url)),
    stdio: 'inherit',
    env: {
      HOME: homedir(),
      PATH: process.env.PATH,
      NODE_ENV: 'test',
      UI_REVIEW_PLAYWRIGHT: pathToFileURL(installedPlaywright()).href,
      ...(process.env.PLAYWRIGHT_BROWSERS_PATH && {
        PLAYWRIGHT_BROWSERS_PATH: process.env.PLAYWRIGHT_BROWSERS_PATH,
      }),
    },
  },
);
if (run.error) throw run.error;
process.exitCode = run.status ?? 1;
