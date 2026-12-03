import { build } from 'esbuild';
import { readFile, mkdir, writeFile, copyFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import postcss from 'postcss';
import tailwind from 'tailwindcss';
import importedConfig from '../../tailwind.config.ts';
const config = importedConfig.default ?? importedConfig;
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const shopOverview = process.env.UI_REVIEW_CASES === 'shop-overview';
const entry = shopOverview
  ? 'scripts/ui-review/shop-overview-preview.tsx'
  : 'scripts/ui-review/preview.tsx';
const out =
  process.env.UI_REVIEW_OUT ||
  (shopOverview
    ? '/private/tmp/codex-christi-shop-overview-review'
    : '/private/tmp/codex-christi-ui-review');
const overviewFakes = {
  '@/lib/admin/require-admin': 'requireAdminPage',
  '@/lib/paypal/txLedger/adminPaidOrderRecovery': 'countOpenAdminPaidOrderRecoveryRows',
  '@/lib/paypal/txLedger/paymentReconciliation': 'getPayPalPaymentReconciliationDashboardSummary',
  '@/lib/prisma/shop/shopOpsDataTarget': 'getShopOpsDataTargetView',
  '@/lib/prisma/shop/merchizeFulfillmentOps/merchizeFulfillmentOpsPrisma':
    'getMerchizeFulfillmentOpsPrisma, isMerchizeFulfillmentOpsDatabaseConfigured',
};
await mkdir(out, { recursive: true });
const mock = `import React from 'react'; export function usePathname(){return location.pathname} export function useRouter(){return {refresh(){},push(href){location.href=href},replace(href){location.replace(href)}}} export default function Link({href,prefetch,quality,priority,fill,unoptimized,...props}){return React.createElement(MODULE_KIND==='image'?'img':'a',MODULE_KIND==='image'?props:{...props,href})}`;
await build({
  absWorkingDir: root,
  entryPoints: [entry],
  bundle: true,
  outfile: path.join(out, 'preview.js'),
  format: 'esm',
  publicPath: '/',
  define: { 'process.env': '{}' },
  jsx: 'automatic',
  loader: {
    '.module.css': 'local-css',
    '.css': 'css',
    '.png': 'file',
    '.jpg': 'file',
    '.webp': 'file',
  },
  plugins: [
    {
      name: 'mock-next',
      setup(b) {
        if (shopOverview) {
          b.onResolve({ filter: /^@\/lib\// }, ({ path: id }) =>
            Object.hasOwn(overviewFakes, id)
              ? { path: id, namespace: 'overview-fixture' }
              : undefined,
          );
          b.onLoad({ filter: /.*/, namespace: 'overview-fixture' }, ({ path: id }) => ({
            contents: `export { ${overviewFakes[id]} } from './${entry}';`,
            resolveDir: root,
          }));
          b.onResolve({ filter: /^server-only$/ }, ({ importer }) =>
            importer.endsWith('/adminDeliveryQueue.ts')
              ? { path: 'marker', namespace: 'overview-marker' }
              : {
                  errors: [
                    { text: `Unmocked server module in the Shop Overview fixture: ${importer}` },
                  ],
                },
          );
          b.onLoad({ filter: /^marker$/, namespace: 'overview-marker' }, () => ({ contents: '' }));
        }
        b.onResolve({ filter: /^@\/actions\/login$/ }, (args) =>
          args.importer.endsWith('/stores/authStore.ts')
            ? { path: 'session', namespace: 'mock-tracking-session' }
            : undefined,
        );
        b.onLoad({ filter: /.*/, namespace: 'mock-tracking-session' }, () => ({
          contents: "export async function getAuthSessionState(){return {status:'anonymous',isAuthenticated:false}}",
        }));
        if (process.env.UI_REVIEW_BASELINE_DIR)
          b.onLoad({ filter: /src\/app\/shop\/(?:product\/)?not-found\.tsx$/ }, async (args) => ({
            contents: await readFile(
              path.join(
                process.env.UI_REVIEW_BASELINE_DIR,
                args.path.includes('/product/') ? 'product-not-found.tsx' : 'shop-not-found.tsx',
              ),
              'utf8',
            ),
            loader: 'tsx',
            resolveDir: path.dirname(args.path),
          }));
        b.onResolve({ filter: /^next\/(link|image|navigation)$/ }, (args) => ({
          path: args.path,
          namespace: 'mock-next',
        }));
        b.onLoad({ filter: /.*/, namespace: 'mock-next' }, (args) => ({
          contents: mock.replaceAll('MODULE_KIND', JSON.stringify(args.path.split('/')[1])),
          loader: 'js',
          resolveDir: root,
        }));
      },
    },
  ],
  logLevel: 'warning',
});
const css = await readFile(path.join(root, 'src/app/globals.css'), 'utf8');
const output = await postcss([
  tailwind({ ...config, content: [...config.content, `./${entry}`] }),
]).process(css.replace(/^@config.*$/m, ''), { from: path.join(root, 'src/app/globals.css') });
await writeFile(path.join(out, 'tailwind.css'), output.css);
await copyFile(
  path.join(root, 'src/res/fonts/Inter-latin.var.woff2'),
  path.join(out, 'inter.woff2'),
);
await copyFile(path.join(root, 'src/res/fonts/OCR-ext-latin.woff2'), path.join(out, 'ocr.woff2'));
await writeFile(
  path.join(out, 'index.html'),
  '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Synthetic local UI review</title><link rel="stylesheet" href="/tailwind.css"><link rel="stylesheet" href="/preview.css"><style>@font-face{font-family:ReviewInter;src:url(/inter.woff2)}@font-face{font-family:ReviewOCR;src:url(/ocr.woff2)}body{--font-inter:ReviewInter;--font-ocr:ReviewOCR}#root{min-height:100dvh}</style></head><body><div id="root"></div><script type="module" src="/preview.js"></script></body></html>',
);
console.log(`Synthetic preview built at ${out}`);
