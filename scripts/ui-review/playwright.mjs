import { createRequire } from 'node:module';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { mkdir, mkdtemp, readFile, readdir } from 'node:fs/promises';

const require = createRequire(import.meta.url);

export async function reviewReportDirectory(...parts) {
  const relative = path.join(...parts);
  if (path.isAbsolute(relative) || relative === '..' || relative.startsWith('..' + path.sep)) {
    throw new Error('The review label must stay inside the results folder.');
  }
  const root =
    process.env.UI_REVIEW_REPORT_ROOT ||
    (await mkdtemp(path.join(tmpdir(), 'codex-christi-ui-review-')));
  const folder = path.resolve(root, relative);
  await mkdir(folder, { recursive: true });
  console.log('UI review results: ' + folder);
  return folder;
}

export async function localPlaywright() {
  if (process.env.UI_REVIEW_PLAYWRIGHT) {
    return import(pathToFileURL(path.resolve(process.env.UI_REVIEW_PLAYWRIGHT)).href);
  }
  try {
    return await import(pathToFileURL(require.resolve('playwright')).href);
  } catch {
    // Use an existing local npm cache only. This helper never installs anything.
  }
  const cache = path.join(homedir(), '.npm', '_npx');
  const candidates = [];
  for (const directory of await readdir(cache).catch(() => [])) {
    const modulePath = path.join(cache, directory, 'node_modules/playwright');
    try {
      const metadata = JSON.parse(await readFile(path.join(modulePath, 'package.json'), 'utf8'));
      candidates.push({ version: metadata.version, path: path.join(modulePath, 'index.mjs') });
    } catch {
      // An unrelated cache directory is not a Playwright installation.
    }
  }
  candidates.sort((a, b) => b.version.localeCompare(a.version, undefined, { numeric: true }));
  if (candidates[0]) return import(pathToFileURL(candidates[0].path).href);
  throw new Error(
    'Set UI_REVIEW_PLAYWRIGHT to the index.mjs of an installed local Playwright package.',
  );
}
