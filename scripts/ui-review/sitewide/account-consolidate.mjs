import { readFile, writeFile, mkdir, copyFile, readdir, rename } from 'node:fs/promises';
import path from 'node:path';
const root = path.resolve(process.env.UI_REVIEW_REPORT_ROOT || 'reports/ui-review', 'sitewide');
const rerunLabels = ['account-final-recheck', 'account-interactions-final', 'account-focus-audit'];
const reruns = [];
for (const label of rerunLabels)
  for (const row of JSON.parse(await readFile(path.join(root, label, 'checks.json'), 'utf8')))
    reruns.push({ row, label });
const initial = path.join(root, 'account-final-initial-findings');
await mkdir(initial, { recursive: true });
const all = [];
for (const width of [320, 375, 1280]) {
  const folder = path.join(root, `account-final-${width}`),
    file = path.join(folder, 'checks.json');
  const rows = JSON.parse(await readFile(file, 'utf8'));
  await copyFile(file, path.join(initial, `${width}-checks.json`), 1).catch((error) => {
    if (error.code !== 'EEXIST') throw error;
  });
  for (const { row, label } of reruns.filter((x) => x.row.width === width)) {
    const index = rows.findIndex((x) => x.name === row.name && x.width === width);
    if (index < 0) throw new Error('Rerun has no original case: ' + row.name);
    const merged = {
      ...rows[index],
      ...row,
      reruns: [...(rows[index].reruns || []), label + '/checks.json'],
    };
    if (!row.checkError) {
      delete merged.checkError;
      delete merged.checkErrorBody;
    }
    rows[index] = merged;
    await copyFile(
      path.join(root, label, `${row.name}-${width}.png`),
      path.join(folder, `${row.name}-${width}.png`),
    );
  }
  for (const name of await readdir(folder))
    if (name.endsWith('-check-error.png'))
      await rename(path.join(folder, name), path.join(initial, name));
  await writeFile(file, JSON.stringify(rows, null, 2));
  all.push(...rows);
}
const failures = all.filter(
  (r) =>
    r.checkError ||
    r.runtimeErrors?.length ||
    r.violations?.length ||
    r.overflow?.document > r.width ||
    r.overflow?.elements?.length,
);
const focus = all
  .filter((r) => r.modalFocusTrapped !== undefined)
  .map((r) => ({
    name: r.name,
    width: r.width,
    initial: r.modalInitialFocus,
    trapped: r.modalFocusTrapped,
    closedWithEscape: r.closedWithEscape,
    returnFocus: r.returnFocus,
    returnFocusTag: r.returnFocusTag,
    returnFocusMatchesOpener: r.returnFocusMatchesOpener,
    openerName: r.openerName,
  }));
const summary = {
  states: all.length / 3,
  widths: [320, 375, 1280],
  screens: all.length,
  checkErrors: failures.filter((r) => r.checkError).length,
  axeViolationScreens: all.filter((r) => r.violations?.length).length,
  runtimeErrorScreens: all.filter((r) => r.runtimeErrors?.length).length,
  overflowScreens: all.filter((r) => r.overflow?.document > r.width || r.overflow?.elements?.length)
    .length,
  keyboardChecks: focus,
  rerunSources: rerunLabels,
  limits:
    'Synthetic rendering and mocked actions/routing do not verify live authentication, authorization, delivery, or persistence.',
};
await writeFile(path.join(root, 'account-summary.json'), JSON.stringify(summary, null, 2));
console.log(
  JSON.stringify(
    {
      states: summary.states,
      screens: summary.screens,
      failures: failures.map((r) => ({ name: r.name, width: r.width, error: r.checkError })),
      keyboardFailures: focus.filter(
        (r) => !r.trapped || !r.closedWithEscape || r.returnFocusMatchesOpener !== true,
      ),
    },
    null,
    2,
  ),
);
if (
  failures.length ||
  focus.some((r) => !r.trapped || !r.closedWithEscape || r.returnFocusMatchesOpener !== true)
)
  process.exitCode = 1;
