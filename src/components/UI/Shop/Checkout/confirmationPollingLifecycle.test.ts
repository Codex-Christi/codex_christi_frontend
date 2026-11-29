import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { build } from 'esbuild';

async function checkPollingLifecycle(contents: string) {
  const bundled = await build({
    stdin: {
      resolveDir: process.cwd(),
      loader: 'tsx',
      contents: `
        const assert = require('node:assert/strict');
        const { JSDOM } = require('jsdom');
        const React = require('react');
        const { act, Suspense } = React;

        async function verify() {
          globalThis.fetch = async () => assert.fail('Polling lifecycle tests cannot contact checkout services');
          const dom = new JSDOM('<!doctype html><html><body><div id="app"></div></body></html>', { url: 'https://shop.example.test/shop/checkout/confirmation/fixture-order?view=details' });
          globalThis.window = dom.window;
          globalThis.document = dom.window.document;
          globalThis.HTMLElement = dom.window.HTMLElement;
          globalThis.IS_REACT_ACT_ENVIRONMENT = true;
          let hidden = false;
          Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
          Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => hidden ? 'hidden' : 'visible' });
          const deferred = () => {
            let resolve;
            const promise = new Promise(complete => { resolve = complete; });
            return { promise, resolve };
          };
          const settle = async () => { await Promise.resolve(); await new Promise(setImmediate); };
          let now = 0;
          let timerId = 0;
          const timers = new Map();
          const nativeTimeout = globalThis.setTimeout;
          const nativeClearTimeout = globalThis.clearTimeout;
          globalThis.setTimeout = (callback, delay = 0, ...args) => {
            const id = ++timerId;
            timers.set(id, { at: now + Number(delay), callback, args });
            return id;
          };
          globalThis.clearTimeout = id => timers.delete(Number(id));
          const clock = {
            nextDelay: () => timers.size ? Math.min(...[...timers.values()].map(timer => timer.at - now)) : null,
            advance: async duration => {
              const end = now + duration;
              let steps = 0;
              while (true) {
                const due = [...timers].filter(([,timer]) => timer.at <= end).sort((a,b) => a[1].at - b[1].at || a[0] - b[0])[0];
                if (!due) break;
                assert.ok(++steps <= 500, 'Polling must not schedule an unbounded timer loop');
                const [id, timer] = due;
                now = timer.at;
                timers.delete(id);
                await act(async () => { timer.callback(...timer.args); await settle(); });
              }
              now = end;
            },
          };
          const pendingStatus = (orderToken = 'fixture-order', changes = {}) => ({
            orderToken, status: 'intent_created', paymentProgressed: false,
            paymentSaved: false, receiptReady: false, paypalRecoveryState: 'resumable',
            ...changes,
          });
          const paidStatus = (orderToken = 'fixture-order', changes = {}) => ({
            orderToken, status: 'completed', paymentProgressed: true, paidAmountLabel: '34.00 USD',
            paymentSaved: true, receiptReady: true, postPurchaseStage: 'sent_for_preparation',
            cartPurchase: { orderId: orderToken, lines: [{ variantId: 'fixture-line', quantity: 1 }] },
            ...changes,
          });
          const fixture = globalThis.__polling = {
            auth: { isAuthenticated: true, accountOwnerId: 'fixture-owner' },
            reads: [], claims: 0, consumes: [], clears: 0, legacy: 0, draft: 0, intent: 0,
            attempt: { attemptId: 'fixture-attempt', orderToken: 'fixture-order', paypalOrderId: 'fixture-provider' },
            respond: async orderToken => ({ status: 200, data: pendingStatus(orderToken) }),
            claim: async () => true,
            consume: async () => {},
          };
          fixture.cart = {
            consumePurchase: async (orderId, lines) => {
              fixture.consumes.push({ orderId, lines: structuredClone(lines) });
              return fixture.consume(orderId, lines);
            },
          };
          const { createRoot } = require('react-dom/client');
          const { default: ConfirmationPage } = require('./src/app/shop/checkout/confirmation/[orderToken]/page');
          const container = document.getElementById('app');
          const root = createRoot(container);
          let params = Promise.resolve({ orderToken: 'fixture-order' });
          let searchParams = Promise.resolve({ view: 'details' });
          const route = (orderToken = 'fixture-order', view = 'details') => {
            params = Promise.resolve({ orderToken });
            searchParams = Promise.resolve(view === null ? {} : { view });
          };
          const render = async () => {
            await act(async () => {
              root.render(<Suspense fallback={<p>Loading confirmation</p>}><ConfirmationPage params={params} searchParams={searchParams} /></Suspense>);
              await params; await searchParams; await settle();
            });
          };
          const click = async selector => {
            const button = container.querySelector(selector);
            assert.ok(button && !button.disabled, 'The explicit status or access action must be available');
            await act(async () => { button.click(); await settle(); });
          };
          const manual = () => click('[data-manual-check]');
          const visibility = async value => {
            hidden = value;
            await act(async () => { document.dispatchEvent(new window.Event('visibilitychange')); await settle(); });
          };
          const readCount = () => fixture.reads.length;
          const assertNoCheckoutChanges = () => {
            assert.deepEqual({ consumes: fixture.consumes.length, clears: fixture.clears, legacy: fixture.legacy, draft: fixture.draft, intent: fixture.intent },
              { consumes: 0, clears: 0, legacy: 0, draft: 0, intent: 0 });
          };
          try {
            ${contents}
          } finally {
            await act(async () => root.unmount());
            globalThis.setTimeout = nativeTimeout;
            globalThis.clearTimeout = nativeClearTimeout;
            dom.window.close();
          }
          console.log('confirmation polling lifecycle checks passed');
        }
        verify().catch(error => { console.error(error); process.exitCode = 1; });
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
        name: 'confirmation-polling-boundaries',
        setup(builder) {
          builder.onResolve({ filter: /^react(?:\/.*)?$/ }, (args) => ({
            path: args.path,
            external: true,
          }));
          const mocks: Record<string, string> = {
            '@/stores/authStore':
              'export const useAuthStore = selector => selector(globalThis.__polling.auth);',
            '@/stores/shop_stores/cartStore':
              'export const useCartStore = selector => selector(globalThis.__polling.cart);',
            '@/stores/shop_stores/checkoutStore':
              'export const useShopCheckoutStore = { getState: () => ({ resetCheckoutToStoreDefaults: () => { globalThis.__polling.draft++; } }) };',
            '@/stores/shop_stores/checkoutStore/djangoOrderIntentStore':
              'export const useDjangoOrderIntentStore = { getState: () => ({ clearDjangoOrderIntent: () => { globalThis.__polling.intent++; } }) };',
            '@/stores/shop_stores/checkoutStore/storage':
              'export const clearLegacyCheckoutCaches = async () => { globalThis.__polling.legacy++; };',
            '@/stores/shop_stores/checkoutStore/paypalIntentStore': `
              export const captureCheckoutAttempt = orderToken => {
                const attempt = globalThis.__polling.attempt;
                return attempt && attempt.orderToken === orderToken ? { ...attempt } : null;
              };
              export const isCurrentCheckoutAttempt = attempt => globalThis.__polling.attempt?.attemptId === attempt.attemptId;
              export const clearCheckoutAttempt = attempt => {
                if (!isCurrentCheckoutAttempt(attempt)) return false;
                globalThis.__polling.clears++;
                globalThis.__polling.attempt = null;
                return true;
              };
            `,
            '@/lib/hooks/shopHooks/checkout/claimCurrentCheckout':
              'export const claimCurrentCheckout = async () => { globalThis.__polling.claims++; return globalThis.__polling.claim(); };',
            '@/lib/hooks/shopHooks/checkout/readCheckoutStatus': `
              export const readCheckoutStatus = (orderToken, options) => {
                const fixture = globalThis.__polling;
                fixture.reads.push({ orderToken, owner: fixture.auth.accountOwnerId, signal: options?.signal });
                return fixture.respond(orderToken, options);
              };
            `,
            '@/components/UI/Shop/Checkout/CheckoutConfirmationView': `
              import React from 'react';
              export default function ConfirmationView(props) {
                globalThis.__polling.view = props;
                return <main data-order={props.orderToken}><button data-manual-check disabled={props.refreshing} onClick={props.onRefresh}>Check order status</button>{props.accessRequired && props.recovery}</main>;
              }
            `,
            '@/components/UI/Shop/Checkout/CheckoutAccessRecovery':
              "import React from 'react'; export default function AccessRecovery({onVerified}) { return <button data-access-recovered onClick={onVerified}>Access recovered</button>; }",
            '@/components/UI/Shop/Checkout/CheckoutStorageNotice': 'export default () => null;',
            '@/components/UI/Shop/Checkout/RestoreOriginalCheckout': 'export default () => null;',
            '@/components/UI/Shop/GlobalShopComponents/CheckOrderTracking':
              'export default () => null;',
            '@/components/UI/Shop/Checkout/CustomerRecoveryRequest': 'export default () => null;',
            '@/components/UI/Shop/Checkout/CustomerAddressCorrection': 'export default () => null;',
          };
          builder.onResolve({ filter: /.*/ }, (args) =>
            Object.hasOwn(mocks, args.path)
              ? { path: args.path, namespace: 'polling-lifecycle-fixture' }
              : undefined,
          );
          builder.onLoad({ filter: /.*/, namespace: 'polling-lifecycle-fixture' }, ({ path }) => ({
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
  assert.match(run.stdout, /confirmation polling lifecycle checks passed/);
}

test('manual status checks add one immediate read without replenishing the 24 automatic reads', async () => {
  await checkPollingLifecycle(`
    await render();
    assert.equal(readCount(), 1);
    assert.equal(clock.nextDelay(), 5000);
    await clock.advance(3 * 5000);
    assert.equal(readCount(), 4);
    await manual();
    assert.equal(readCount(), 5, 'Manual checking reads immediately');
    await clock.advance(21 * 5000);
    assert.equal(readCount(), 26, 'Only the 21 unused automatic reads remain');
    await clock.advance(60 * 60 * 1000);
    assert.equal(readCount(), 26, 'The automatic allowance stays exhausted');
    await manual();
    assert.equal(readCount(), 27);
    await clock.advance(60 * 60 * 1000);
    assert.equal(readCount(), 27, 'A later manual read cannot start another polling cycle');
    assertNoCheckoutChanges();
  `);
});

test('manual failure and recovery leave an exhausted automatic allowance exhausted', async () => {
  await checkPollingLifecycle(`
    await render();
    await clock.advance(24 * 5000);
    assert.equal(readCount(), 25);
    assert.equal(clock.nextDelay(), null);
    fixture.respond = async () => ({ status: 503, data: null });
    await manual();
    assert.equal(readCount(), 26, 'A manual failure is still one immediate read');
    assert.ok(fixture.view.lookupError);
    assert.equal(fixture.view.hasData, true, 'The last valid status remains available after a temporary failure');
    assert.equal(fixture.view.state.supportReference, 'fixture-order');
    assert.equal(clock.nextDelay(), null);
    await visibility(true);
    await visibility(false);
    assert.equal(readCount(), 26);
    await manual();
    assert.equal(readCount(), 27);
    assert.ok(fixture.view.lookupError);
    await clock.advance(60 * 60 * 1000);
    assert.equal(readCount(), 27, 'A failed explicit read cannot refill the old polling plan');
    fixture.respond = async orderToken => ({ status: 200, data: pendingStatus(orderToken) });
    await manual();
    assert.equal(readCount(), 28);
    assert.equal(fixture.view.lookupError ?? null, null, 'A successful explicit read clears the temporary error');
    assert.equal(fixture.view.hasData, true);
    assert.equal(clock.nextDelay(), null, 'Success preserves the exhausted allowance for the same plan');
    for (let repeat = 0; repeat < 2; repeat++) {
      const before = readCount();
      await visibility(true);
      await visibility(false);
      assert.equal(readCount(), before);
      await manual();
      assert.equal(readCount(), before + 1);
      await clock.advance(60 * 60 * 1000);
      assert.equal(readCount(), before + 1);
      assert.equal(fixture.view.lookupError ?? null, null);
    }
    assertNoCheckoutChanges();
  `);
});

test('a failed ownership claim is retried before a later current-checkout status read', async () => {
  await checkPollingLifecycle(`
    route('fixture-order', null);
    const claimResults = [];
    fixture.claim = async () => {
      const result = claimResults.length > 0;
      claimResults.push(result);
      return result;
    };
    fixture.respond = async orderToken => claimResults.at(-1)
      ? { status: 200, data: pendingStatus(orderToken) }
      : { status: 403, data: null };
    await render();
    assert.equal(fixture.claims, 1);
    assert.deepEqual(claimResults, [false]);
    assert.equal(readCount(), 1);
    assert.equal(fixture.view.accessRequired, true);
    await click('[data-access-recovered]');
    assert.equal(fixture.claims, 2, 'The page must call the ownership helper again after a failed claim');
    assert.deepEqual(claimResults, [false, true]);
    assert.equal(readCount(), 2);
    assert.equal(fixture.view.accessRequired, false);
    assert.equal(fixture.view.hasData, true);
    assert.equal(fixture.view.lookupError ?? null, null);
    assert.equal(clock.nextDelay(), 5000);
    assertNoCheckoutChanges();
  `);
});

test('hidden pages pause and visible resumes share the remaining automatic allowance', async () => {
  await checkPollingLifecycle(`
    await render();
    await clock.advance(7 * 5000);
    assert.equal(readCount(), 8);
    await visibility(true);
    await clock.advance(60 * 60 * 1000);
    assert.equal(readCount(), 8);
    await visibility(false);
    assert.equal(readCount(), 9, 'Becoming visible spends one remaining automatic read');
    await clock.advance(2000);
    assert.equal(clock.nextDelay(), 3000);
    await visibility(false);
    assert.equal(readCount(), 9, 'Duplicate visible events cannot cause extra reads');
    assert.equal(clock.nextDelay(), 3000, 'A duplicate visible notification cannot cancel or restart the scheduled timer');
    await clock.advance(2999);
    assert.equal(readCount(), 9);
    await clock.advance(1);
    assert.equal(readCount(), 10);
    await clock.advance(15 * 5000);
    assert.equal(readCount(), 25);
    await visibility(true);
    await visibility(false);
    await clock.advance(60 * 60 * 1000);
    assert.equal(readCount(), 25, 'Visibility changes cannot replenish an exhausted allowance');
    assertNoCheckoutChanges();
  `);
});

test('an initially hidden page waits to spend its automatic allowance until it becomes visible', async () => {
  await checkPollingLifecycle(`
    await visibility(true);
    await render();
    assert.equal(readCount(), 1, 'The initial explicit status read remains uncharged');
    assert.equal(clock.nextDelay(), null);
    await clock.advance(60 * 60 * 1000);
    assert.equal(readCount(), 1);
    await visibility(false);
    assert.equal(readCount(), 2, 'The first visible transition spends one automatic read');
    await clock.advance(23 * 5000);
    assert.equal(readCount(), 25);
    await visibility(true);
    await visibility(false);
    await clock.advance(60 * 60 * 1000);
    assert.equal(readCount(), 25);
    assertNoCheckoutChanges();
  `);
});

test('the 5-second, 15-second, and 30-second phases retain their separate existing limits', async () => {
  await checkPollingLifecycle(`
    let phase = 'payment';
    fixture.respond = async orderToken => ({ status: 200, data: phase === 'queued'
      ? pendingStatus(orderToken, { recoveryRequest: 'queued' })
      : phase === 'paid' ? paidStatus(orderToken, { cartPurchase: null }) : pendingStatus(orderToken) });
    await render();
    await clock.advance(5 * 5000);
    assert.equal(readCount(), 6);
    phase = 'queued';
    await manual();
    assert.equal(clock.nextDelay(), 15000);
    const queuedStart = readCount();
    await clock.advance(8 * 15000);
    assert.equal(readCount() - queuedStart, 8);
    await manual();
    const exhaustedQueued = readCount();
    await clock.advance(20 * 15000);
    assert.equal(readCount(), exhaustedQueued, 'Manual checking does not refill the 15-second phase');
    phase = 'paid';
    await manual();
    assert.equal(clock.nextDelay(), 30000);
    const paidStart = readCount();
    await clock.advance(20 * 30000);
    assert.equal(readCount() - paidStart, 20);
    await clock.advance(30 * 30000);
    assert.equal(readCount() - paidStart, 20);
    phase = 'payment';
    await manual();
    const paymentResume = readCount();
    await clock.advance(40 * 5000);
    assert.equal(readCount() - paymentResume, 19, 'Returning to the payment phase retains its five earlier automatic reads');
    phase = 'queued';
    await manual();
    const queuedResume = readCount();
    await clock.advance(30 * 15000);
    assert.equal(readCount(), queuedResume);
    phase = 'paid';
    await manual();
    const paidResume = readCount();
    await clock.advance(30 * 30000);
    assert.equal(readCount(), paidResume);
    assertNoCheckoutChanges();
  `);
});

test('manual checks during an automatic request queue one immediate follow-up without overlap', async () => {
  await checkPollingLifecycle(`
    await render();
    const waiting = deferred();
    fixture.respond = () => waiting.promise;
    await clock.advance(5000);
    assert.equal(readCount(), 2);
    const activeSignal = fixture.reads[1].signal;
    await act(async () => { fixture.view.onRefresh(); fixture.view.onRefresh(); await settle(); });
    assert.equal(readCount(), 2, 'Manual checking waits for the active read');
    assert.equal(activeSignal.aborted, false);
    assert.equal(fixture.view.refreshing, true);
    fixture.respond = async orderToken => ({ status: 200, data: pendingStatus(orderToken) });
    await act(async () => { waiting.resolve({ status: 200, data: pendingStatus() }); await settle(); });
    assert.equal(readCount(), 3, 'Repeated requests coalesce into one manual follow-up');
    assert.equal(fixture.view.refreshing, false);
    await clock.advance(30 * 5000);
    assert.equal(readCount(), 26, 'The follow-up does not replace the automatic read already spent');
    assertNoCheckoutChanges();
  `);
});

for (const dimension of ['account', 'order', 'view'] as const) {
  test(`changing ${dimension} aborts old reads and gives only the new scope a fresh allowance`, async () => {
    await checkPollingLifecycle(`
      await render();
      await clock.advance(5 * 5000);
      const waiting = deferred();
      fixture.respond = () => waiting.promise;
      await clock.advance(5000);
      const oldRead = fixture.reads.at(-1);
      const previousCount = readCount();
      fixture.respond = async orderToken => ({ status: 200, data: pendingStatus(orderToken) });
      if ('${dimension}' === 'account') fixture.auth = { isAuthenticated: true, accountOwnerId: 'another-owner' };
      if ('${dimension}' === 'order') route('another-order', 'details');
      if ('${dimension}' === 'view') route('fixture-order', null);
      await render();
      assert.equal(oldRead.signal.aborted, true, 'Leaving the old scope aborts its request');
      assert.equal(readCount(), previousCount + 1);
      await act(async () => { waiting.resolve({ status: 200, data: paidStatus('fixture-order', { paidAmountLabel: 'obsolete-amount' }) }); await settle(); });
      assert.equal(fixture.view.paid, false, 'A late old response cannot replace the current view');
      assert.equal(fixture.view.state.paidAmountLabel, undefined);
      assertNoCheckoutChanges();
      await clock.advance(24 * 5000);
      assert.equal(readCount(), previousCount + 25, 'The new scope receives exactly one mount read and 24 automatic reads');
      await clock.advance(60 * 60 * 1000);
      assert.equal(readCount(), previousCount + 25);
    `);
  });
}

for (const terminal of ['403', '404', 'delivered', 'refunded'] as const) {
  test(`${terminal} stops automatic reads while an explicit status or access action can still read`, async () => {
    await checkPollingLifecycle(`
      await render();
      const terminal = '${terminal}';
      fixture.respond = async orderToken => terminal === '403' || terminal === '404'
        ? { status: Number(terminal), data: null }
        : { status: 200, data: paidStatus(orderToken, { cartPurchase: null,
            ...(terminal === 'refunded' ? { status: 'refunded' } : { postPurchaseStage: 'delivered', fulfillmentOnHold: false }) }) };
      await clock.advance(5000);
      assert.equal(readCount(), 2);
      await clock.advance(60 * 60 * 1000);
      assert.equal(readCount(), 2);
      if (terminal === '403') {
        assert.equal(fixture.view.accessRequired, true);
        fixture.respond = async orderToken => ({ status: 200, data: pendingStatus(orderToken) });
        await click('[data-access-recovered]');
        assert.equal(readCount(), 3, 'Recovered access triggers one immediate explicit read');
        assert.equal(fixture.view.hasData, true);
        await clock.advance(23 * 5000);
        assert.equal(readCount(), 26, 'Access recovery retains the automatic read spent before denial');
      } else {
        await manual();
        assert.equal(readCount(), 3);
        await clock.advance(60 * 60 * 1000);
        assert.equal(readCount(), 3);
      }
      assertNoCheckoutChanges();
    `);
  });
}

test('confirmed cart consumption retries after failure and runs once after success', async () => {
  await checkPollingLifecycle(`
    route('fixture-order', null);
    fixture.respond = async orderToken => ({ status: 200, data: paidStatus(orderToken) });
    let failed = false;
    fixture.consume = async () => { if (!failed) { failed = true; throw new Error('Synthetic local cart failure'); } };
    await render();
    assert.equal(fixture.consumes.length, 1);
    assert.ok(fixture.view.cartError);
    assert.equal(fixture.clears, 0);
    await manual();
    assert.equal(fixture.consumes.length, 2);
    assert.equal(fixture.view.cartError, null);
    assert.deepEqual({ clears: fixture.clears, legacy: fixture.legacy, draft: fixture.draft, intent: fixture.intent }, { clears: 1, legacy: 1, draft: 1, intent: 1 });
    await manual();
    await clock.advance(3 * 30000);
    assert.equal(fixture.consumes.length, 2, 'Repeated paid responses cannot consume the same purchase again');
    assert.equal(fixture.clears, 1);
    assert.deepEqual(fixture.consumes[1], { orderId: 'fixture-order', lines: [{ variantId: 'fixture-line', quantity: 1 }] });
  `);
});

test('a later checkout remains intact when earlier paid cart consumption finishes asynchronously', async () => {
  await checkPollingLifecycle(`
    route('fixture-order', null);
    fixture.respond = async orderToken => ({ status: 200, data: paidStatus(orderToken) });
    const waiting = deferred();
    fixture.consume = () => waiting.promise;
    await render();
    assert.equal(fixture.consumes.length, 1);
    fixture.attempt = { attemptId: 'later-attempt', orderToken: 'later-order', paypalOrderId: 'later-provider' };
    await act(async () => { waiting.resolve(); await settle(); });
    await manual();
    assert.equal(fixture.consumes.length, 1);
    assert.deepEqual({ clears: fixture.clears, legacy: fixture.legacy, draft: fixture.draft, intent: fixture.intent }, { clears: 0, legacy: 0, draft: 0, intent: 0 });
    assert.equal(fixture.attempt.orderToken, 'later-order');
  `);
});
