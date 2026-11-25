import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { build } from 'esbuild';

async function checkRestoreView(contents: string) {
  const bundled = await build({
    stdin: {
      resolveDir: process.cwd(),
      loader: 'tsx',
      contents: `
        import assert from 'node:assert/strict';
        import {JSDOM} from 'jsdom';
        import React, {act} from 'react';
        import {createRoot} from 'react-dom/client';
        import RestoreOriginalCheckout from './src/components/UI/Shop/Checkout/RestoreOriginalCheckout';

        async function verify() {
          globalThis.fetch = async () => assert.fail('Recovery view tests cannot contact a service');
          const dom = new JSDOM('<!doctype html><html><body><div id="app"></div></body></html>',{url:'https://shop.example.test'});
          globalThis.window = dom.window;
          globalThis.document = dom.window.document;
          globalThis.HTMLElement = dom.window.HTMLElement;
          globalThis.IS_REACT_ACT_ENVIRONMENT = true;
          const deferred = () => {
            let resolve, reject;
            const promise = new Promise((yes,no) => {resolve=yes;reject=no;});
            return {promise,resolve,reject};
          };
          const restoreGate = deferred();
          const flushGate = deferred();
          const calls = {restore:[],flush:0,navigate:[]};
          globalThis.__restoreView = {
            scope:'owner-a:1',
            restore: orderToken => {calls.restore.push(orderToken);return restoreGate.promise;},
            flush: () => {calls.flush++;return flushGate.promise;},
            push: path => calls.navigate.push(path),
          };
          const container = document.getElementById('app');
          const root = createRoot(container);
          const render = async () => {
            await act(async () => root.render(<RestoreOriginalCheckout orderToken='fixture/order'/>));
          };
          const button = () => container.querySelector('button');
          await render();
          assert.equal(button().type,'button');
          assert.equal(button().disabled,false);
          assert.equal(button().textContent.trim(),'Continue this checkout');
          assert.match(container.textContent,/saved items, delivery details, and total/u);
          ${contents}
          await act(async () => root.unmount());
          dom.window.close();
          console.log('restore checkout view checks passed');
        }
        verify().catch(error => {console.error(error);process.exitCode=1;});
      `,
    },
    write: false,
    bundle: true,
    packages: 'external',
    platform: 'node',
    format: 'cjs',
    logLevel: 'silent',
    plugins: [
      {
        name: 'restore-view-boundaries',
        setup(builder) {
          builder.onResolve({ filter: /^react(?:\/.*)?$/ }, (args) => ({
            path: args.path,
            external: true,
          }));
          const mocks: Record<string, string> = {
            '@/lib/hooks/useShopRouter':
              'export const useShopRouter = () => ({push:globalThis.__restoreView.push});',
            '@/lib/hooks/shopHooks/checkout/originalCheckout': `
              export const checkoutAuthenticationScope = () => globalThis.__restoreView.scope;
              export const restoreOriginalCheckout = orderToken => globalThis.__restoreView.restore(orderToken);
            `,
            '@/stores/shop_stores/checkoutStore/storage':
              'export const flushCheckoutStorage = () => globalThis.__restoreView.flush();',
          };
          builder.onResolve({ filter: /.*/ }, (args) =>
            Object.hasOwn(mocks, args.path)
              ? { path: args.path, namespace: 'restore-view-mock' }
              : undefined,
          );
          builder.onLoad({ filter: /.*/, namespace: 'restore-view-mock' }, ({ path }) => ({
            loader: 'jsx',
            contents: mocks[path],
          }));
        },
      },
    ],
  });
  const run = spawnSync(process.execPath, [], {
    cwd: process.cwd(),
    input: bundled.outputFiles[0].text,
    encoding: 'utf8',
    timeout: 15_000,
    maxBuffer: 100_000,
  });
  assert.equal(run.status, 0, `${run.error?.message ?? ''}\n${run.stdout}\n${run.stderr}`);
  assert.match(run.stdout, /restore checkout view checks passed/);
}

test('restoring a saved purchase waits for storage and ignores repeated mouse activation', async () => {
  await checkRestoreView(`
    button().focus();
    assert.equal(document.activeElement,button());
    await act(async () => {
      button().click();
      button().click();
      await new Promise(setImmediate);
    });
    assert.deepEqual(calls.restore,['fixture/order']);
    assert.equal(button().disabled,true);
    assert.equal(button().getAttribute('aria-busy'),'true');
    assert.equal(button().textContent.trim(),'Opening saved checkout…');
    assert.equal(container.querySelector('[role="alert"]'),null);
    assert.deepEqual(calls.navigate,[]);
    await act(async () => {restoreGate.resolve();await new Promise(setImmediate);});
    assert.equal(calls.flush,1);
    assert.deepEqual(calls.navigate,[],'Navigation must wait for saved browser state');
    await act(async () => {flushGate.resolve();await new Promise(setImmediate);});
    assert.deepEqual(calls.navigate,['/shop/checkout?resume=fixture%2Forder']);
  `);
});

test('a failed restoration announces the error and allows a focused button retry', async () => {
  await checkRestoreView(`
    button().focus();
    await act(async () => {
      button().dispatchEvent(new window.MouseEvent('click',{bubbles:true,detail:0}));
      await new Promise(setImmediate);
    });
    await act(async () => {restoreGate.reject(new Error('Sign in to the account that owns this checkout to continue.'));await new Promise(setImmediate);});
    assert.equal(button().disabled,false);
    assert.equal(button().getAttribute('aria-busy'),'false');
    assert.equal(button().textContent.trim(),'Continue this checkout');
    assert.match(container.querySelector('[role="alert"]').textContent,/Sign in to the account that owns this checkout/u);
    assert.equal(calls.flush,0);
    assert.deepEqual(calls.navigate,[]);
    globalThis.__restoreView.restore = async orderToken => calls.restore.push(orderToken);
    globalThis.__restoreView.flush = async () => {calls.flush++;};
    button().focus();
    await act(async () => {
      button().dispatchEvent(new window.MouseEvent('click',{bubbles:true,detail:0}));
      await new Promise(setImmediate);
    });
    assert.equal(container.querySelector('[role="alert"]'),null);
    assert.deepEqual(calls.restore,['fixture/order','fixture/order']);
    assert.deepEqual(calls.navigate,['/shop/checkout?resume=fixture%2Forder']);
  `);
});

test('changing accounts during restoration prevents a late checkout navigation or old-account error', async () => {
  await checkRestoreView(`
    await act(async () => {button().click();await new Promise(setImmediate);});
    globalThis.__restoreView.scope='owner-b:2';
    await act(async () => {restoreGate.resolve();flushGate.resolve();await new Promise(setImmediate);});
    assert.deepEqual(calls.navigate,[]);
    assert.equal(container.querySelector('[role="alert"]'),null);
  `);
});

test('changing accounts while browser storage finishes prevents stale navigation', async () => {
  await checkRestoreView(`
    await act(async () => {button().click();await new Promise(setImmediate);});
    await act(async () => {restoreGate.resolve();await new Promise(setImmediate);});
    assert.equal(calls.flush,1);
    globalThis.__restoreView.scope='owner-b:2';
    await act(async () => {flushGate.resolve();await new Promise(setImmediate);});
    assert.deepEqual(calls.navigate,[]);
  `);
});

test('a browser storage failure leaves a retryable action instead of navigating', async () => {
  await checkRestoreView(`
    await act(async () => {button().click();await new Promise(setImmediate);});
    await act(async () => {restoreGate.resolve();await new Promise(setImmediate);});
    await act(async () => {flushGate.reject(new Error('Saved checkout could not be stored.'));await new Promise(setImmediate);});
    assert.equal(button().disabled,false);
    assert.match(container.querySelector('[role="alert"]').textContent,/could not be stored/u);
    assert.deepEqual(calls.navigate,[]);
  `);
});

test('leaving the page during restoration prevents late storage work and navigation', async () => {
  await checkRestoreView(`
    await act(async () => {button().click();await new Promise(setImmediate);});
    await act(async () => root.unmount());
    await act(async () => {restoreGate.resolve();await new Promise(setImmediate);});
    assert.equal(calls.flush,0);
    assert.deepEqual(calls.navigate,[]);
  `);
});

test('leaving while browser storage finishes cannot reopen the checkout page', async () => {
  await checkRestoreView(`
    await act(async () => {button().click();await new Promise(setImmediate);});
    await act(async () => {restoreGate.resolve();await new Promise(setImmediate);});
    assert.equal(calls.flush,1);
    await act(async () => root.unmount());
    await act(async () => {flushGate.resolve();await new Promise(setImmediate);});
    assert.deepEqual(calls.navigate,[]);
  `);
});
