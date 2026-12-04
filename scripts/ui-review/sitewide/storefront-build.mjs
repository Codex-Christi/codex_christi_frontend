import { build } from 'esbuild';
import { readFile, mkdir, writeFile, copyFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import postcss from 'postcss';
import tailwind from 'tailwindcss';
import importedConfig from '../../../tailwind.config.ts';
const config = importedConfig.default ?? importedConfig;
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const out = process.env.STOREFRONT_REVIEW_OUT || '/private/tmp/codex-christi-storefront-before';
await mkdir(out, { recursive: true });
const fixture = path.join(root, 'scripts/ui-review/sitewide/storefront-fixtures.ts');
const mocks = {
  '@/actions/account/profile': `export async function readMyProfile(){return {success:true,data:{id:'synthetic-user',first_name:'Synthetic',last_name:'Reviewer',profile_pic:null}}};`,
  '@/lib/utils/shopHomePageProductsData': `export {homeProducts as launchMerchProducts,categoriesObj} from '${fixture}';`,
  '@/lib/merchizeStorefront/publicationSnapshot': `const empty=()=>Object.assign(new Set(),{catch(){return this}});export const getUnpublishedHomeProductIds=empty;export const getUnpublishedStorefrontProductIds=empty;`,
  '@/lib/merchizeStorefront/searchCatalog': `export {searchResults as searchStorefrontProducts} from '${fixture}';`,
  '@/actions/shop/cart/getCartOverview': `export {cartOverview as getCartOverview} from '${fixture}';`,
  '@/actions/login': `export async function getAuthSessionState(){return {isAuthenticated:false,user_id:null,status:'anonymous'}};`,
  '@/lib/merchizeStorefront/snapshot': `export const normalizeStorefrontCategorySlug=value=>String(value).toLowerCase();export async function getCategoryMetadataFromSnapshot(){return null};`,
  '@/lib/shop/seoManifest/read': `export async function readCategorySeoManifestEntry(){return null};`,
  '@/lib/shop/seoManifest/metadataObservability': `export function recordShopMetadataSource(){};`,
  categoryDetailsSSR: `export function fetchCategoryProducts(){return null};export function getCategoryMetadataFromMerchize(){return null};`,
  'isomorphic-dompurify': `import DOMPurify from 'dompurify';export default DOMPurify;`,
};
await build({
  absWorkingDir: root,
  entryPoints: ['scripts/ui-review/sitewide/storefront-preview.tsx'],
  bundle: true,
  outfile: path.join(out, 'preview.js'),
  publicPath: '/',
  format: 'esm',
  jsx: 'automatic',
  define: { 'process.env': '{}' },
  loader: {
    '.module.css': 'local-css',
    '.css': 'css',
    '.png': 'file',
    '.jpg': 'file',
    '.webp': 'file',
    '.svg': 'file',
    '.ttf': 'file',
    '.woff2': 'file',
  },
  plugins: [
    {
      name: 'isolated-storefront-read-boundaries',
      setup(b) {
        b.onResolve({ filter: /.*/ }, (args) => {
          const key = mocks[args.path]
            ? args.path
            : args.path.endsWith('/categoryDetailsSSR')
              ? 'categoryDetailsSSR'
              : null;
          if (key) return { path: key, namespace: 'review-data' };
        });
        b.onLoad({ filter: /.*/, namespace: 'review-data' }, (args) => ({
          contents: mocks[args.path],
          loader: 'ts',
          resolveDir: root,
        }));
        b.onResolve({ filter: /^next\/(link|image|navigation|dynamic)$/ }, (args) => ({
          path: args.path,
          namespace: 'review-next',
        }));
        b.onLoad({ filter: /.*/, namespace: 'review-next' }, (args) => {
          const kind = args.path.split('/')[1];
          let contents;
          if (kind === 'dynamic')
            contents = `import React,{Suspense} from 'react';export default function dynamic(load,options={}){const Component=React.lazy(async()=>{const module=await load();return {default:module.default||module}});return function Lazy(props){return React.createElement(Suspense,{fallback:options.loading?React.createElement(options.loading):null},React.createElement(Component,props))}}`;
          else if (kind === 'navigation')
            contents = `const router={refresh(){},push(href){location.href=href},replace(href){location.replace(href)},back(){history.back()}};export const useRouter=()=>router;export const usePathname=()=>location.pathname;export const useSearchParams=()=>new URLSearchParams(location.search);export const useParams=()=>({id:'synthetic-hoodie'});export function notFound(){throw Error('Synthetic page not found')};export function redirect(href){location.href=href};`;
          else if (kind === 'image')
            contents = `import React from 'react';export default function Image({src,fill,quality,priority,preload,unoptimized,placeholder,blurDataURL,style,...props}){return React.createElement('img',{...props,src:typeof src==='object'?src.src:src,style:fill?{position:'absolute',height:'100%',width:'100%',inset:0,...style}:style})}`;
          else
            contents = `import React from 'react';export default React.forwardRef(function Link({href,prefetch,replace,scroll,shallow,locale,...props},ref){return React.createElement('a',{...props,href,ref})});`;
          return { contents, loader: 'js', resolveDir: root };
        });
        b.onLoad(
          { filter: /src\/components\/UI\/Shop\/Index\/(Deals|Categories)\.tsx$/ },
          async (args) => ({
            contents: (await readFile(args.path, 'utf8'))
              .replace('= async () =>', '= () =>')
              .replace('await getUnpublishedHomeProductIds()', 'getUnpublishedHomeProductIds()'),
            loader: 'tsx',
            resolveDir: path.dirname(args.path),
          }),
        );
        b.onLoad({ filter: /src\/app\/shop\/search\/page\.tsx$/ }, async (args) => ({
          contents: (await readFile(args.path, 'utf8'))
            .replace('default async function', 'default function')
            .replace('await searchParams', 'searchParams')
            .replace('await searchStorefrontProducts(', 'searchStorefrontProducts('),
          loader: 'tsx',
          resolveDir: path.dirname(args.path),
        }));
        b.onLoad(
          { filter: /src\/app\/shop\/category\/\[id\]\/CategoryPageView\.tsx$/ },
          async (args) => {
            let source = await readFile(args.path, 'utf8');
            const start = source.indexOf('async function getCategoryPageData(');
            const end = source.indexOf('export default async function CategoryPageView');
            source =
              source.slice(0, start) +
              `import {categoryData as getCategoryPageData} from '${fixture}';\n` +
              source.slice(end);
            source = source
              .replace(
                'export default async function CategoryPageView',
                'export default function CategoryPageView',
              )
              .replace('await getCategoryPageData(', 'getCategoryPageData(')
              .replace(
                'await getUnpublishedStorefrontProductIds(',
                'getUnpublishedStorefrontProductIds(',
              );
            return { contents: source, loader: 'tsx', resolveDir: path.dirname(args.path) };
          },
        );
      },
    },
  ],
  logLevel: 'warning',
});
const css = await readFile(path.join(root, 'src/app/globals.css'), 'utf8');
const output = await postcss([
  tailwind({
    ...config,
    content: [...config.content, './scripts/ui-review/sitewide/storefront-*.tsx'],
  }),
]).process(css.replace(/^@config.*$/m, ''), { from: path.join(root, 'src/app/globals.css') });
await writeFile(path.join(out, 'tailwind.css'), output.css);
for (const [name, file] of [
  ['inter', 'Inter-latin.var.woff2'],
  ['ocr', 'OCR-ext-latin.woff2'],
  ['nico', 'Nico-Moji-latin.woff2'],
  ['trade', 'Trade-Winds.ttf'],
])
  await copyFile(
    path.join(root, 'src/res/fonts', file),
    path.join(out, `${name}.${file.endsWith('ttf') ? 'ttf' : 'woff2'}`),
  );
await writeFile(
  path.join(out, 'index.html'),
  '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Synthetic storefront review</title><link rel="stylesheet" href="/tailwind.css"><link rel="stylesheet" href="/preview.css"><style>@font-face{font-family:ReviewInter;src:url(/inter.woff2)}@font-face{font-family:ReviewOCR;src:url(/ocr.woff2)}@font-face{font-family:ReviewNico;src:url(/nico.woff2)}@font-face{font-family:ReviewTrade;src:url(/trade.ttf)}body{--font-inter:ReviewInter;--font-ocr:ReviewOCR;--font-nico:ReviewNico;--font-trade-winds:ReviewTrade}#root{min-height:100dvh}</style></head><body><div id="root"></div><script type="module" src="/preview.js"></script></body></html>',
);
console.log(`Storefront preview built: ${out}`);
