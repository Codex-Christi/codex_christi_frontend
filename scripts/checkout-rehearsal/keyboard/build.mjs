import { build } from 'esbuild';
import { readFile, writeFile, copyFile } from 'node:fs/promises';
import path from 'node:path';
import postcss from 'postcss';
import tailwind from 'tailwindcss';
import importedConfig from '../../../tailwind.config.ts';

const here = 'scripts/checkout-rehearsal/keyboard';
const config = importedConfig.default ?? importedConfig;
const fakes = {
  'next/link':
    'export default function Link({href,prefetch,scroll,replace,...props}){return <a href={href} {...props}/>}',
  'next/image':
    'export default function Image({src,fill,priority,unoptimized,quality,...props}){return <img src={src?.src??src} {...props}/>}',
  'next/navigation':
    "export const usePathname=()=>location.pathname,useSearchParams=()=>new URLSearchParams(location.search),useRouter=()=>({refresh(){},push(h){location.href=h},replace(h){location.replace(h)},back(){history.back()}});export function notFound(){throw Error('Missing test order')}",
  'next/dynamic':
    "import React from 'react';export default load=>{const C=React.lazy(async()=>{const m=await load();return {default:m.default??m}});return p=><React.Suspense><C {...p}/></React.Suspense>}",
  '@/actions/shop/checkout/getOrderFinalDetails':
    "import {quote} from './fixtures.mjs';export const getOrderFinalDetails=async()=>quote",
  '@/lib/shop/orderHistory/server':
    "import {accountDetails} from './fixtures.mjs';export const accountOrders={detail:async()=>accountDetails()}",
  '@/lib/shop/orderHistory/reader': 'export class AccountHistoryAccessError extends Error {}',
  verification:
    'export function useDjangoOrderIntentEmailVerification(){return {isResending:false,isVerifying:false,isDjangoOrderIntentLoading:false}}',
  payment:
    'export default function DisabledProvider(){throw Error("Unexpected payment provider render")}',
};

export async function buildScreens(dir) {
  await build({
    entryPoints: [here + '/screens.jsx'],
    outfile: path.join(dir, 'preview.js'),
    bundle: true,
    format: 'esm',
    jsx: 'automatic',
    publicPath: '/',
    define: { 'process.env': '{}' },
    loader: {
      '.module.css': 'local-css',
      '.png': 'file',
      '.webp': 'file',
      '.jpg': 'file',
      '.avif': 'file',
      '.svg': 'file',
    },
    plugins: [
      {
        name: 'offline-shop-boundaries',
        setup(b) {
          b.onResolve(
            {
              filter:
                /^(next\/|@\/)|useDjangoOrderIntentEmailVerification$|Paypal\/PayPalMainCheckoutComponent$/,
            },
            ({ path: id }) => {
              const key = Object.hasOwn(fakes, id)
                ? id
                : id.endsWith('useDjangoOrderIntentEmailVerification')
                  ? 'verification'
                  : id.endsWith('Paypal/PayPalMainCheckoutComponent')
                    ? 'payment'
                    : null;
              if (key) return { path: key, namespace: 'fixture' };
              if (id.startsWith('@/actions/')) return { path: id, namespace: 'blocked-action' };
            },
          );
          b.onLoad({ filter: /.*/, namespace: 'fixture' }, ({ path: id }) => ({
            contents: fakes[id],
            loader: 'jsx',
            resolveDir: path.resolve(here),
          }));
          b.onLoad({ filter: /.*/, namespace: 'blocked-action' }, () => ({
            contents:
              "module.exports=new Proxy({}, {get:(_,name)=>async()=>{throw Error('Server action disabled in offline browser: '+String(name))}})",
          }));
        },
      },
    ],
  });
  const source = 'src/app/globals.css';
  const css = await readFile(source, 'utf8');
  const { css: styles } = await postcss([
    tailwind({ ...config, content: [...config.content, here + '/screens.jsx'] }),
  ]).process(css.replace(/^@config.*$/m, ''), { from: source });
  await writeFile(path.join(dir, 'tailwind.css'), styles);
  await copyFile('src/res/fonts/Inter-latin.var.woff2', path.join(dir, 'inter.woff2'));
  await copyFile('src/res/fonts/OCR-ext-latin.woff2', path.join(dir, 'ocr.woff2'));
  await writeFile(
    path.join(dir, 'index.html'),
    '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/tailwind.css"><link rel="stylesheet" href="/preview.css"><style>@font-face{font-family:TestInter;src:url(/inter.woff2)}@font-face{font-family:TestOCR;src:url(/ocr.woff2)}body{--font-inter:TestInter;--font-ocr:TestOCR}#root{min-height:100dvh}</style></head><body><div id="root"></div><script type="module" src="/preview.js"></script></body></html>',
  );
}
