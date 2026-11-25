import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { build } from 'esbuild';
import { loadBindings } from 'next/dist/build/swc';

test('Next keeps standard backdrop blur in the compiled glass-panel CSS', async () => {
  const source = await readFile(new URL('./bulkOrder.module.css', import.meta.url));
  const bindings = await loadBindings();
  const compiled = bindings.css.lightning.transform({
    filename: 'bulkOrder.module.css',
    code: source,
    minify: false,
    targets: { chrome: 120 << 16, safari: 15 << 16 },
  });
  assert.match(Buffer.from(compiled.code).toString(), /^\s*backdrop-filter:\s*blur\(18px\);/m);
});

test('bulk page keeps enquiries closed while its local controls work', async () => {
  const bundle = await build({
    stdin: {
      resolveDir: process.cwd(),
      loader: 'tsx',
      contents: `
        const assert = require('node:assert/strict');
        const { JSDOM } = require('jsdom');
        const dom = new JSDOM('<div id="app"></div>', { url: 'https://shop.example.test/bulk-order' });
        globalThis.window = dom.window;
        globalThis.document = dom.window.document;
        Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, configurable: true });
        globalThis.IS_REACT_ACT_ENVIRONMENT = true;
        globalThis.fetch = () => assert.fail('Bulk page controls must not make requests.');
        const React = require('react');
        const { act } = React;
        const { createRoot } = require('react-dom/client');
        const ParcelStudio = require('./src/app/shop/bulk-order/ParcelStudio').default;
        const host = document.getElementById('app');
        const root = createRoot(host);
        const click = async (element) => act(async () => element.click());
        async function check() {
          await act(async () => root.render(<ParcelStudio />));
          assert.equal(host.querySelector('h1').textContent, 'Something for your whole group.');
          assert.equal(host.querySelector('a').getAttribute('href'), '/shop');
          assert.equal(host.querySelector('form'), null);
          assert.equal(host.querySelector('input, textarea'), null);
          const disclosure = host.querySelector('[aria-expanded]');
          const checklist = document.getElementById(disclosure.getAttribute('aria-controls'));
          assert.equal(checklist.hidden, true);
          await click(disclosure);
          assert.equal(disclosure.getAttribute('aria-expanded'), 'true');
          assert.equal(checklist.hidden, false);
          assert.match(checklist.textContent, /Nothing is sent to us/);
          assert.equal(checklist.querySelectorAll('li').length, 6);
          await click(disclosure);
          assert.equal(checklist.hidden, true);
          const motion = host.querySelector('[aria-pressed]');
          assert.equal(motion.textContent, 'Pause motion');
          await click(motion);
          assert.equal(motion.getAttribute('aria-pressed'), 'true');
          assert.equal(motion.parentElement.getAttribute('data-paused'), 'true');
          assert.equal(motion.textContent, 'Resume motion');
          await click(motion);
          assert.equal(motion.parentElement.getAttribute('data-paused'), 'false');
          const steps = host.querySelectorAll('[role="group"] button');
          await click(steps[1]);
          const message = document.getElementById(steps[1].getAttribute('aria-controls'));
          assert.match(message.textContent, /items, quantities, sizes and delivery country/);
          assert.equal(steps[1].getAttribute('aria-pressed'), 'true');
          assert.equal(steps[0].getAttribute('aria-pressed'), 'false');
          await click(steps[2]);
          assert.match(message.textContent, /Enquiries aren’t open yet/);
          assert.match(host.textContent, /A contact form for larger orders is planned/);
          assert.equal(host.querySelector('button[type="submit"]'), null);
          assert.equal(host.querySelector('a[href^="mailto:"]'), null);
          await act(async () => root.unmount());
          dom.window.close();
          console.log('Bulk page controls passed.');
        }
        check().catch((error) => { console.error(error); process.exitCode = 1; });
      `,
    },
    bundle: true,
    packages: 'external',
    platform: 'node',
    format: 'cjs',
    write: false,
    loader: { '.css': 'empty' },
    plugins: [
      {
        name: 'local-shop-link',
        setup(builder) {
          builder.onResolve({ filter: /\.module\.css$/ }, () => ({
            path: 'styles',
            namespace: 'bulk-test',
          }));
          builder.onResolve({ filter: /\/CustomShopLink$/ }, () => ({
            path: 'shop-link',
            namespace: 'bulk-test',
          }));
          builder.onLoad({ filter: /.*/, namespace: 'bulk-test' }, ({ path }) => ({
            contents:
              path === 'styles'
                ? 'export default {};'
                : 'import React from "react"; export default function Link({children, ...props}) { return <a {...props}>{children}</a>; }',
            loader: 'jsx',
            resolveDir: process.cwd(),
          }));
        },
      },
    ],
  });
  const result = spawnSync(process.execPath, [], {
    cwd: process.cwd(),
    input: bundle.outputFiles[0].text,
    encoding: 'utf8',
    timeout: 15_000,
  });
  assert.equal(result.status, 0, `${result.error?.message ?? ''}\n${result.stderr}`);
  assert.match(result.stdout, /Bulk page controls passed/);
});
