import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { build } from 'esbuild';

test('the original purchase action returns focus to the saved review without reloading or clearing consent', async () => {
  const result = await build({
    stdin: {
      resolveDir: process.cwd(),
      loader: 'tsx',
      contents: `
        import assert from 'node:assert/strict';
        import { JSDOM } from 'jsdom';
        import React, { act } from 'react';

        async function verifyScenario(reducedMotion, arrival = 'manual', strictArrival = false) {
          globalThis.fetch = async () => assert.fail('Recovery view tests cannot contact checkout services');
          const dom = new JSDOM('<!doctype html><html><body><div id="app"></div></body></html>', { url: 'https://checkout.example.test' });
          globalThis.window = dom.window;
          globalThis.document = dom.window.document;
          globalThis.HTMLElement = dom.window.HTMLElement;
          globalThis.IS_REACT_ACT_ENVIRONMENT = true;
          window.matchMedia = query => {
            assert.equal(query, '(prefers-reduced-motion: reduce)');
            return { matches: reducedMotion };
          };
          const scrolls = [];
          window.HTMLElement.prototype.scrollIntoView = function (options) {
            scrolls.push({ element: this, options });
          };
          const deferred = () => {
            let resolve;
            let reject;
            const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
            return { promise, resolve, reject };
          };
          const checkout = {
            orderToken: 'fixture-order', paypalOrderId: 'fixture-paypal', reviewKey: 'fixture-review',
            customer: { name: 'Example Customer', email: 'customer@example.test' },
            deliveryAddress: { shipping_address_line_1: '12 Example Street', shipping_address_line_2: '', shipping_city: 'Los Angeles', shipping_state: 'CA', shipping_country: 'USA', zip_code: '90001' },
            countryCode: 'US', quote: { currency: 'USD', subtotal: 28, shipping: 6, total: 34 },
            lines: [{ id: 'fixture-line', title: 'Saved hoodie', image: null, quantity: 1, options: 'Size: M', unitAmount: '28.00', lineAmount: '28.00' }],
          };
          let loading = deferred();
          const calls = { loads: 0, status: 0, claims: 0 };
          const attempt = { attemptId: 'fixture-attempt', orderToken: checkout.orderToken, paypalOrderId: checkout.paypalOrderId };
          globalThis.__recovery = {
            auth: { accountOwnerId: 'fixture-owner', isAuthenticated: false },
            store: { checkoutAttempt: attempt, activeCheckout: { orderToken: checkout.orderToken, stage: 'paypal_cancelled' } },
            scope: 'fixture-scope',
            load: async captured => {
              assert.deepEqual(captured, attempt);
              calls.loads++;
              return loading.promise;
            },
            claim: async () => { calls.claims++; },
            readStatus: async orderToken => {
              assert.equal(orderToken, checkout.orderToken);
              calls.status++;
              return { data: { orderToken, status: 'pending', paypalRecoveryState: 'resumable' } };
            },
            unexpected: () => assert.fail('Review navigation must not change payment or cart state'),
          };
          const { createRoot } = require('react-dom/client');
          const { default: CheckoutAttemptRecovery } = require('./src/components/UI/Shop/Checkout/CheckoutAttemptRecovery');
          const container = document.getElementById('app');
          const root = createRoot(container);
          const button = text => [...container.querySelectorAll('button')].find(node => node.getAttribute('aria-label') === text || node.textContent.trim() === text);
          const click = async node => {
            assert.ok(node, 'The expected action must be visible');
            await act(async () => node.click());
          };
          const assertFocusedReview = () => {
            const heading = [...container.querySelectorAll('h2')].find(node => node.textContent === 'Your original purchase');
            assert.ok(heading);
            assert.equal(document.activeElement, heading);
            assert.equal(heading.tabIndex, -1);
            assert.deepEqual(scrolls.at(-1), { element: heading, options: { block: 'start', behavior: reducedMotion ? 'instant' : 'smooth' } });
            return heading;
          };

          try {
            if (arrival !== 'manual') {
              const resumeOrderToken = arrival === 'unrelated' ? 'another-order' : checkout.orderToken;
              const replay = { setups: 0, cleanups: 0 };
              const ArrivalReplayProbe = () => {
                React.useEffect(() => {
                  replay.setups++;
                  return () => { replay.cleanups++; };
                }, []);
                return null;
              };
              const renderArrival = async () => {
                const content = <CheckoutAttemptRecovery resumeOrderToken={resumeOrderToken}><div data-current-cart>Current cart</div></CheckoutAttemptRecovery>;
                await act(async () => root.render(strictArrival ? <React.StrictMode><ArrivalReplayProbe />{content}</React.StrictMode> : content));
              };
              await renderArrival();
              if (strictArrival) assert.deepEqual(replay, { setups: 2, cleanups: 1 }, 'Strict Mode must replay the mount effects before the saved review resolves');
              assert.ok(container.querySelector('[data-current-cart]'));
              assert.equal(container.querySelector('[data-payment-probe]'), null);
              if (arrival === 'unrelated') {
                assert.deepEqual(calls, { loads: 0, status: 0, claims: 0 }, 'Another order token must not open this saved purchase');
                assert.equal(container.querySelector('input[type="checkbox"]'), null);
                await renderArrival();
                assert.deepEqual(calls, { loads: 0, status: 0, claims: 0 });
                return;
              }
              assert.deepEqual(calls, { loads: 1, status: 0, claims: 0 }, 'Arrival only loads the matching saved review');
              if (arrival === 'failed') {
                await act(async () => loading.reject(new Error('We couldn’t load your purchase review. Please try again.')));
                assert.equal(container.querySelector('[role="alert"]').textContent, 'We couldn’t load your purchase review. Please try again.');
                await renderArrival();
                assert.deepEqual(calls, { loads: 1, status: 0, claims: 0 }, 'A failed arrival read must not automatically retry');
                assert.ok(container.querySelector('[data-current-cart]'));
                assert.equal(container.querySelector('[data-payment-probe]'), null);
                await click(button('Check PayPal Status'));
                loading = deferred();
                await click(button('Review original purchase'));
                assert.deepEqual(calls, { loads: 2, status: 1, claims: 1 }, 'The customer explicitly checks and retries the saved review');
              }
              await act(async () => loading.resolve(checkout));
              const heading = assertFocusedReview();
              assert.equal(container.querySelector('[role="alert"]'), null, 'The surviving arrival load opens its review without an error');
              assert.equal(container.querySelector('[data-current-cart]'), null);
              assert.equal(container.querySelector('input[type="checkbox"]').checked, false, 'An arriving saved review starts with fresh acknowledgement');
              assert.equal(container.querySelector('input[type="radio"]:checked'), null, 'Arrival does not choose a payment method');
              assert.equal(container.querySelector('[data-payment-probe]'), null, 'Arrival cannot start payment or create an order');
              const loadedCalls = { ...calls };
              await renderArrival();
              assert.equal([...container.querySelectorAll('h2')].find(node => node.textContent === 'Your original purchase'), heading);
              assert.deepEqual(calls, loadedCalls, 'Rerendering the arrival link does not reload the review');
              await click(button('Back to current cart'));
              await renderArrival();
              assert.ok(container.querySelector('[data-current-cart]'), 'Back to the current cart remains available with the arrival token present');
              assert.equal(container.querySelector('[data-payment-probe]'), null);
              assert.deepEqual(calls, loadedCalls);
              return;
            }
            await act(async () => root.render(<CheckoutAttemptRecovery><div data-current-cart>Current cart</div></CheckoutAttemptRecovery>));
            await click(button('Check PayPal Status'));
            assert.deepEqual(calls, { loads: 0, status: 1, claims: 1 });
            const initialAction = button('Review original purchase');
            assert.equal(initialAction.getAttribute('aria-label'), 'Review original purchase');
            assert.equal(initialAction.hasAttribute('aria-controls'), false);
            await click(initialAction);
            const pendingAction = button('Opening original purchase…');
            assert.equal(pendingAction.disabled, true);
            assert.equal(pendingAction.getAttribute('aria-label'), 'Opening original purchase…');
            assert.ok(container.querySelector('[data-current-cart]'));
            await act(async () => loading.resolve(checkout));

            const heading = assertFocusedReview();
            assert.equal(container.querySelector('[data-current-cart]'), null);
            const openAction = button('Go to original purchase');
            assert.equal(openAction.tagName, 'BUTTON');
            assert.equal(openAction.getAttribute('aria-label'), 'Go to original purchase');
            const review = document.getElementById(openAction.getAttribute('aria-controls'));
            assert.ok(review && review.contains(heading), 'The action identifies its saved review');
            assert.equal(review.getAttribute('aria-labelledby'), heading.id);
            assert.equal(container.querySelector('[data-payment-probe]'), null);
            await click(container.querySelector('input[value="card"]'));
            assert.equal(container.querySelector('[data-payment-probe]'), null, 'Payment still requires consent');
            const consent = container.querySelector('input[type="checkbox"]');
            await click(consent);
            const payment = container.querySelector('[data-payment-probe]');
            assert.ok(payment);
            assert.equal(payment.getAttribute('data-mode'), 'card');
            assert.equal(consent.checked, true);

            const scrollCount = scrolls.length;
            openAction.focus();
            assert.equal(document.activeElement, openAction);
            await click(openAction);
            assert.equal(assertFocusedReview(), heading, 'Returning to the review must preserve its DOM');
            assert.equal(scrolls.length, scrollCount + 1);
            assert.equal(container.querySelector('input[type="checkbox"]'), consent);
            assert.equal(consent.checked, true);
            assert.equal(container.querySelector('[data-payment-probe]'), payment);
            assert.deepEqual(calls, { loads: 1, status: 1, claims: 1 });

            // A zero-detail click exercises the same native button activation used by keyboards.
            openAction.focus();
            await act(async () => openAction.dispatchEvent(new window.MouseEvent('click', { bubbles: true, detail: 0 })));
            assert.equal(assertFocusedReview(), heading);
            assert.equal(container.querySelector('[data-payment-probe]'), payment);
            assert.deepEqual(calls, { loads: 1, status: 1, claims: 1 });

            await click(button('Back to current cart'));
            assert.ok(container.querySelector('[data-current-cart]'));
            assert.equal(button('Go to original purchase'), undefined);
            assert.equal(button('Review original purchase').hasAttribute('aria-controls'), false);
            assert.equal(container.querySelector('[data-payment-probe]'), null);

            loading = deferred();
            await click(button('Review original purchase'));
            await act(async () => loading.reject(new Error('We couldn’t load your purchase review. Please try again.')));
            assert.equal(container.querySelector('[role="alert"]').textContent, 'We couldn’t load your purchase review. Please try again.');
            assert.equal(button('Review original purchase').disabled, false);
            assert.ok(container.querySelector('[data-current-cart]'));
            loading = deferred();
            await click(button('Review original purchase'));
            assert.equal(container.querySelector('[role="alert"]'), null);
            await act(async () => loading.resolve(checkout));
            assertFocusedReview();
            assert.equal(container.querySelector('input[type="checkbox"]').checked, false, 'A reopened review still requires consent');
            assert.equal(container.querySelector('[data-payment-probe]'), null);
            assert.deepEqual(calls, { loads: 3, status: 1, claims: 1 });
          } finally {
            await act(async () => root.unmount());
            dom.window.close();
          }
        }

        (async () => {
          await verifyScenario(false);
          await verifyScenario(true);
          await verifyScenario(false, 'matching');
          await verifyScenario(false, 'matching', true);
          await verifyScenario(false, 'unrelated');
          await verifyScenario(false, 'failed');
          console.log('original purchase review interaction checks passed');
        })().catch(error => { console.error(error); process.exitCode = 1; });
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
        name: 'recovery-view-boundaries',
        setup(builder) {
          builder.onResolve({ filter: /^(react(?:\/.*)?|react-dom(?:\/.*)?)$/ }, (args) => ({
            path: args.path,
            external: true,
          }));
          const mocks: Record<string, string> = {
            'next/image':
              "import React from 'react'; export default function Image({src, ...props}) { return <img src={src} {...props} />; }",
            'next/dynamic':
              "import React from 'react'; export default () => function PaymentProbe({ mode }) { return <button data-payment-probe data-mode={mode}>Sandbox payment</button>; };",
            '@/assets/img/paypal.png': "export default '/paypal.png';",
            '@/stores/authStore':
              'export const useAuthStore = selector => selector(globalThis.__recovery.auth);',
            '@/stores/shop_stores/cartStore': 'export const useCartStore = () => null;',
            '@/stores/shop_stores/checkoutStore': 'export const useShopCheckoutStore = () => null;',
            '@/stores/shop_stores/checkoutStore/djangoOrderIntentStore':
              'export const useDjangoOrderIntentStore = () => null;',
            '@/stores/shop_stores/checkoutStore/paypalIntentStore': `
              export const usePayPalIntentStore = selector => selector(globalThis.__recovery.store);
              export const captureCheckoutAttempt = () => globalThis.__recovery.store.checkoutAttempt;
              export const isCurrentCheckoutAttempt = () => true;
              export const setCheckoutAttemptStage = () => globalThis.__recovery.unexpected();
            `,
            '@/stores/shop_stores/checkoutStore/storage':
              'export const flushCheckoutStorage = () => globalThis.__recovery.unexpected();',
            '@/lib/hooks/shopHooks/checkout/originalCheckout': `
              export const checkoutAuthenticationScope = () => '0:' + (globalThis.__recovery.auth.isAuthenticated ? globalThis.__recovery.auth.accountOwnerId : 'guest');
              export const originalCheckoutScope = () => globalThis.__recovery.scope;
              export const loadOriginalCheckout = attempt => globalThis.__recovery.load(attempt);
              export const canReopenCheckoutPayment = () => true;
            `,
            '@/lib/hooks/shopHooks/checkout/claimCurrentCheckout':
              'export const claimCurrentCheckout = () => globalThis.__recovery.claim();',
            '@/lib/hooks/shopHooks/checkout/readCheckoutStatus':
              'export const readCheckoutStatus = (...args) => globalThis.__recovery.readStatus(...args);',
            '@/lib/hooks/shopHooks/checkout/checkoutAttemptRecovery': `
              export const canStartSeparateCheckout = () => false;
              export const startSeparateCheckout = () => globalThis.__recovery.unexpected();
            `,
            '@/lib/hooks/useShopRouter':
              'export const useShopRouter = () => ({ push: () => globalThis.__recovery.unexpected() });',
            '@/lib/error-toast': 'export default () => globalThis.__recovery.unexpected();',
            './ProductCheckout':
              "import React from 'react'; export const CheckoutAccordionContext = React.createContext({});",
            './ServerOrderDetailsComponent':
              "import React from 'react'; export const ServerOrderDetailsContext = React.createContext(null);",
          };
          builder.onResolve({ filter: /HelperComponents\/CustomShopLink$/ }, () => ({
            path: 'shop-link',
            namespace: 'recovery-view-fixture',
          }));
          builder.onResolve({ filter: /Paypal\/PayPalMainCheckoutComponent$/ }, () => ({
            path: 'payment-provider',
            namespace: 'recovery-view-fixture',
          }));
          builder.onResolve({ filter: /.*/ }, (args) =>
            Object.hasOwn(mocks, args.path)
              ? { path: args.path, namespace: 'recovery-view-fixture' }
              : undefined,
          );
          builder.onLoad({ filter: /.*/, namespace: 'recovery-view-fixture' }, ({ path }) => ({
            loader: 'jsx',
            contents:
              path === 'shop-link'
                ? "import React from 'react'; export default function Link(props) { return <a {...props} />; }"
                : path === 'payment-provider'
                  ? 'export default () => globalThis.__recovery.unexpected();'
                  : mocks[path],
          }));
        },
      },
    ],
  });
  // The checkout suite uses server React; run interactions with client React in a fresh process.
  const run = spawnSync(process.execPath, [], {
    cwd: process.cwd(),
    input: result.outputFiles[0].text,
    encoding: 'utf8',
    timeout: 15_000,
    maxBuffer: 100_000,
  });
  assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`);
  assert.match(run.stdout, /original purchase review interaction checks passed/);
});

test('PayPal cancellation returns focus after provider controls unmount without checking or retrying payment', async () => {
  const result = await build({
    stdin: {
      resolveDir: process.cwd(),
      loader: 'tsx',
      contents: `
        import assert from 'node:assert/strict';
        import { JSDOM } from 'jsdom';
        import React, { act } from 'react';
        import { createRoot } from 'react-dom/client';
        import CheckoutAttemptRecovery from './src/components/UI/Shop/Checkout/CheckoutAttemptRecovery';
        import { CheckoutPaymentReviewContext } from './src/components/UI/Shop/Checkout/PaymentSection';
        import OriginalCheckoutReview from './src/components/UI/Shop/Checkout/OriginalCheckoutReview';
        import { CheckoutRecoveryFocusContext } from './src/components/UI/Shop/Checkout/checkoutRecoveryFocus';
        import { beginCheckoutAttempt } from '@/stores/shop_stores/checkoutStore/paypalIntentStore';

        async function verifyCancellation(initialStage, prepareFreshAttempt = false, cleanupScenario = 'immediate') {
          globalThis.fetch = async () => assert.fail('Cancellation focus tests cannot contact checkout services');
          const dom = new JSDOM('<!doctype html><html><body><button id="outside">Another action</button><div id="app"></div></body></html>', { url: 'https://checkout.example.test' });
          globalThis.window = dom.window;
          globalThis.document = dom.window.document;
          globalThis.HTMLElement = dom.window.HTMLElement;
          globalThis.IS_REACT_ACT_ENVIRONMENT = true;
          let pageHasFocus = true;
          let pageVisibility = 'visible';
          document.hasFocus = () => pageHasFocus;
          Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => pageVisibility });
          Object.defineProperty(document, 'hidden', { configurable: true, get: () => pageVisibility === 'hidden' });
          let frameId = 0;
          const frames = new Map();
          window.requestAnimationFrame = callback => { frames.set(++frameId, callback); return frameId; };
          window.cancelAnimationFrame = id => frames.delete(id);
          globalThis.requestAnimationFrame = window.requestAnimationFrame;
          globalThis.cancelAnimationFrame = window.cancelAnimationFrame;
          const flushFocus = async (count = 1) => {
            for (let index = 0; index < count; index++) {
              await act(async () => {
                const pending = [...frames.values()];
                frames.clear();
                for (const callback of pending) callback(0);
              });
            }
          };
          const listeners = new Set();
          const attempt = { attemptId: 'fixture-attempt', inputKey: 'fixture-input', orderToken: 'fixture-order', paypalOrderId: 'fixture-paypal' };
          const fixture = globalThis.__cancelRecovery = {
            auth: { accountOwnerId: 'fixture-owner', isAuthenticated: true },
            authGeneration: 0,
            nextAttempt: attempt,
            store: prepareFreshAttempt
              ? { orderToken: undefined, checkoutAttempt: null, activeCheckout: null }
              : { orderToken: attempt.orderToken, checkoutAttempt: attempt, activeCheckout: { orderToken: attempt.orderToken, stage: initialStage } },
            scope: prepareFreshAttempt ? 'fixture-owner:' : 'fixture-owner:fixture-attempt',
            subscribe: listener => { listeners.add(listener); return () => listeners.delete(listener); },
            update: changes => { Object.assign(fixture, changes); for (const listener of listeners) listener(); },
            unexpectedCalls: 0,
            unexpected: () => {
              fixture.unexpectedCalls++;
              assert.fail('Cancellation must not check, load, retry, navigate, or change saved payment references');
            },
            requests: [],
            cancels: 0,
          };
          const container = document.getElementById('app');
          const outside = document.getElementById('outside');
          const root = createRoot(container);
          const CaptureFocus = () => {
            fixture.focusCallback = React.useContext(CheckoutRecoveryFocusContext);
            return null;
          };
          const ProviderProbe = () => {
            const { onPaymentError } = React.useContext(CheckoutPaymentReviewContext);
            const currentFocusCallback = React.useContext(CheckoutRecoveryFocusContext);
            const requestRecoveryFocus = React.useRef(fixture.beforePreparationFocus ?? currentFocusCallback).current;
            const captured = React.useRef({ ...fixture.store.checkoutAttempt }).current;
            const request = () => requestRecoveryFocus(captured);
            fixture.requests.push(request);
            return <button data-provider-control onClick={() => {
              fixture.cancels++;
              fixture.update({ store: { ...fixture.store, activeCheckout: { ...fixture.store.activeCheckout, stage: 'paypal_cancelled' } } });
              onPaymentError('The PayPal window was closed. Check the payment status above before trying again.');
              request();
            }}>Cancel sandbox PayPal</button>;
          };
          const checkout = {
            orderToken: attempt.orderToken, paypalOrderId: attempt.paypalOrderId, reviewKey: 'fixture-review',
            customer: { name: 'Example Customer', email: 'customer@example.test' },
            deliveryAddress: { shipping_address_line_1: '12 Example Street', shipping_address_line_2: '', shipping_city: 'Los Angeles', shipping_state: 'CA', shipping_country: 'USA', zip_code: '90001' },
            countryCode: 'US', quote: { currency: 'USD', subtotal: 28, shipping: 6, total: 34 },
            lines: [{ id: 'fixture-line', title: 'Fixture hoodie', image: null, quantity: 1, options: 'Size: M', unitAmount: '28.00', lineAmount: '28.00' }],
          };
          let showingReview = false;
          const render = async () => {
            await act(async () => root.render(<CheckoutAttemptRecovery><CaptureFocus />{showingReview ? <OriginalCheckoutReview checkout={checkout} onBack={fixture.unexpected} renderPayment={() => <ProviderProbe />} /> : <div>Current cart</div>}</CheckoutAttemptRecovery>));
            await flushFocus();
          };
          const click = async node => {
            assert.ok(node, 'The expected control must be visible');
            await act(async () => node.click());
            await flushFocus();
          };
          const acknowledge = async () => {
            const consent = container.querySelector('input[type="checkbox"]');
            if (!consent.checked) await click(consent);
            assert.equal(consent.checked, true);
            assert.ok(container.querySelector('[data-provider-control]'));
            return consent;
          };
          const statusButton = () => container.querySelector('button[aria-label="Check PayPal Status"]');
          const assertSavedAttempt = () => {
            assert.deepEqual(fixture.store.checkoutAttempt, attempt);
            assert.equal(fixture.store.orderToken, attempt.orderToken);
            assert.equal(fixture.store.activeCheckout.orderToken, attempt.orderToken);
            assert.equal(fixture.store.activeCheckout.stage, 'paypal_cancelled');
          };

          try {
            outside.focus();
            await render();
            assert.equal(document.activeElement, outside, 'A saved cancellation must not move focus on initial render');
            if (prepareFreshAttempt) {
              assert.equal(fixture.store.checkoutAttempt, null);
              const beforePreparationScope = fixture.scope;
              fixture.beforePreparationFocus = fixture.focusCallback;
              await act(async () => {
                const unbound = beginCheckoutAttempt(attempt.inputKey);
                assert.equal(unbound.orderToken, undefined);
                assert.equal(unbound.attemptId, attempt.attemptId);
                fixture.update({ store: { orderToken: attempt.orderToken, checkoutAttempt: attempt, activeCheckout: { orderToken: attempt.orderToken, stage: initialStage } } });
              });
              await flushFocus();
              assert.notEqual(fixture.scope, beforePreparationScope, 'Preparing the new attempt changes the checkout scope');
              assert.equal(document.activeElement, outside, 'Preparing a fresh attempt must not move focus');
            }
            showingReview = true;
            await render();
            await click(container.querySelector('input[value="paypal_buttons"]'));
            let consent = await acknowledge();
            let provider = container.querySelector('[data-provider-control]');
            provider.focus();
            assert.equal(document.activeElement, provider);
            const target = statusButton();
            const nativeFocus = target.focus.bind(target);
            let overlay = null;
            let focusAttempts = 0;
            if (cleanupScenario === 'late-cleanup' || cleanupScenario === 'overlay-pending') {
              overlay = document.createElement('div');
              overlay.setAttribute('data-provider-overlay', '');
              document.body.appendChild(overlay);
            }
            if (cleanupScenario.startsWith('iframe-')) {
              overlay = document.createElement('iframe');
              overlay.setAttribute('title', 'Disposable provider overlay');
              document.body.appendChild(overlay);
              overlay.focus();
            }
            if (cleanupScenario === 'overlay-pending') {
              target.focus = (...args) => {
                focusAttempts++;
                nativeFocus(...args);
                if (overlay.isConnected) queueMicrotask(() => target.blur());
              };
            }
            if (cleanupScenario === 'disabled-target') target.disabled = true;
            if (['hidden-visible', 'return-tab', 'intentional-pointer', 'intentional-keyboard'].includes(cleanupScenario)) pageVisibility = 'hidden';
            if (['visible-embedded', 'hidden-visible', 'return-tab', 'intentional-pointer', 'intentional-keyboard'].includes(cleanupScenario)) pageHasFocus = false;
            await click(provider);
            assert.equal(provider.isConnected, false, 'Cancellation removes the focused provider control');
            assert.equal(consent.checked, false, 'Cancellation clears the order acknowledgement');
            assert.equal(container.querySelector('[data-provider-control]'), null, 'Payment must stay closed until the customer acknowledges the review again');
            if (cleanupScenario !== 'immediate') {
              if (cleanupScenario === 'visible-embedded') {
                assert.equal(document.hasFocus(), false);
                assert.ok(document.activeElement === target, 'A visible embedded page can restore its DOM focus while the host app has OS focus');
              } else if (cleanupScenario === 'late-cleanup') {
                assert.ok(document.activeElement === target, 'The first focus attempt succeeds before delayed provider cleanup');
                await act(async () => { target.blur(); overlay.remove(); });
                assert.ok(document.activeElement === document.body, 'Late provider cleanup drops focus back to BODY');
                await flushFocus(3);
                assert.ok(document.activeElement === target, 'Focus returns after delayed provider cleanup removes it');
              } else if (cleanupScenario === 'overlay-pending') {
                assert.ok(focusAttempts > 0, 'The page reports focus while the provider overlay is still cleaning up');
                assert.ok(document.activeElement === document.body, 'Pending provider cleanup undoes the first successful focus');
                await act(async () => { overlay.remove(); target.focus = nativeFocus; });
                await flushFocus(3);
                assert.ok(document.activeElement === target, 'A transient focus success cannot finish recovery before provider cleanup');
              } else if (cleanupScenario.startsWith('iframe-')) {
                assert.ok(document.activeElement === overlay, 'A focused provider iframe keeps focus until its cleanup finishes');
                if (cleanupScenario === 'iframe-modifiers') {
                  for (const name of ['Shift', 'Control', 'Alt', 'Meta']) {
                    const key = new window.KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true });
                    await act(async () => overlay.dispatchEvent(key));
                    assert.equal(key.defaultPrevented, false, name + ' alone keeps its normal behavior');
                    assert.ok(document.activeElement === overlay, name + ' alone leaves provider focus intact during cleanup');
                  }
                } else if (cleanupScenario === 'iframe-tab' || cleanupScenario === 'iframe-action') {
                  const key = new window.KeyboardEvent('keydown', { key: cleanupScenario === 'iframe-tab' ? 'Tab' : 'Enter', bubbles: true, cancelable: true });
                  await act(async () => overlay.dispatchEvent(key));
                  assert.equal(key.defaultPrevented, false, 'A deliberate key while the provider owns focus keeps its normal behavior');
                }
                await act(async () => overlay.remove());
                await flushFocus(3);
                if (cleanupScenario === 'iframe-tab' || cleanupScenario === 'iframe-action') {
                  assert.ok(document.activeElement === document.body, 'A deliberate Tab or action key ends automatic focus recovery');
                } else {
                  assert.ok(document.activeElement === target, 'Removing the provider iframe restores focus after modifier-only keys without a window-focus event');
                }
              } else if (cleanupScenario === 'hidden-visible') {
                assert.ok(document.activeElement === document.body);
                pageVisibility = 'visible';
                pageHasFocus = true;
                await act(async () => document.dispatchEvent(new window.Event('visibilitychange')));
                await flushFocus(3);
                assert.ok(document.activeElement === target, 'Visibility returning must recover focus without another window-focus event');
              } else if (cleanupScenario === 'return-tab') {
                assert.ok(document.activeElement === document.body);
                pageHasFocus = true;
                pageVisibility = 'visible';
                const key = new window.KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true });
                await act(async () => document.body.dispatchEvent(key));
                await flushFocus(3);
                assert.ok(document.activeElement === target, 'The first returning Tab lands on the payment status action');
                assert.equal(key.defaultPrevented, true, 'A recovered Tab cannot continue native traversal past the status action');
              } else if (cleanupScenario === 'disabled-target') {
                assert.ok(document.activeElement === document.body, 'A disabled status action cannot receive focus yet');
                await act(async () => { target.disabled = false; });
                await flushFocus(3);
                assert.ok(document.activeElement === target, 'A temporarily disabled target must receive focus when it becomes available');
              } else {
                pageHasFocus = true;
                pageVisibility = 'visible';
                if (cleanupScenario === 'intentional-pointer') {
                  await act(async () => outside.dispatchEvent(new window.MouseEvent('pointerdown', { bubbles: true })));
                }
                outside.focus();
                const key = new window.KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true });
                if (cleanupScenario === 'intentional-keyboard') {
                  await act(async () => outside.dispatchEvent(key));
                  assert.equal(key.defaultPrevented, false, 'Tab from a deliberately focused control keeps its normal behavior');
                }
                await act(async () => window.dispatchEvent(new window.Event('focus')));
                await flushFocus(3);
                assert.ok(document.activeElement === outside, 'Focus recovery must not override deliberate navigation to another control');
              }
              assertSavedAttempt();
              assert.equal(fixture.cancels, 1);
              assert.equal(fixture.unexpectedCalls, 0, 'Delayed focus recovery cannot start checkout or payment requests');
              return;
            }
            assert.equal(document.activeElement, statusButton(), 'Focus returns to the available payment status action');
            assert.equal(statusButton().disabled, false);
            assert.match(container.querySelector('[role="alert"]').textContent, /PayPal window was closed/);
            assertSavedAttempt();
            assert.equal(fixture.cancels, 1);

            outside.focus();
            await render();
            await act(async () => fixture.update({ store: { ...fixture.store, activeCheckout: { ...fixture.store.activeCheckout } } }));
            await flushFocus();
            assert.equal(document.activeElement, outside, 'Unrelated renders and a saved cancelled stage must not steal focus');

            // A reopened provider may cancel again while the saved stage is still paypal_cancelled.
            consent = await acknowledge();
            provider = container.querySelector('[data-provider-control]');
            provider.focus();
            pageHasFocus = false;
            pageVisibility = 'hidden';
            await click(provider);
            assert.equal(provider.isConnected, false);
            assert.equal(consent.checked, false);
            assert.equal(document.activeElement, document.body, 'Focus waits while the provider window still has browser focus');
            pageHasFocus = true;
            pageVisibility = 'visible';
            await act(async () => window.dispatchEvent(new window.Event('focus')));
            await flushFocus();
            assert.equal(document.activeElement, statusButton(), 'Each explicit cancellation returns focus even when the stage does not change');
            assertSavedAttempt();
            assert.equal(fixture.cancels, 2);

            const staleRequest = fixture.requests.at(-1);
            outside.focus();
            await act(async () => window.dispatchEvent(new window.Event('focus')));
            await flushFocus();
            assert.equal(document.activeElement, outside, 'A completed focus request must not run again on window focus');
            await act(async () => {
              fixture.update({ store: { ...fixture.store, activeCheckout: { ...fixture.store.activeCheckout, stage: 'paypal_approved' } } });
              staleRequest();
            });
            await flushFocus();
            assert.equal(document.activeElement, outside, 'A cancellation callback cannot focus a payment that has advanced to approval');
            await act(async () => {
              fixture.update({ store: { ...fixture.store, activeCheckout: { ...fixture.store.activeCheckout, orderToken: 'another-order', stage: 'paypal_cancelled' } } });
              staleRequest();
            });
            await flushFocus();
            assert.equal(document.activeElement, outside, 'The active order must still match the captured cancellation');
            await act(async () => {
              fixture.update({ scope: 'fixture-owner:replacement-attempt', store: { ...fixture.store, checkoutAttempt: { ...attempt, attemptId: 'replacement-attempt' }, activeCheckout: { ...fixture.store.activeCheckout, orderToken: attempt.orderToken } } });
              staleRequest();
            });
            await flushFocus();
            assert.equal(document.activeElement, outside, 'A stale provider callback cannot focus a replacement attempt');

            await act(async () => fixture.update({ scope: 'fixture-owner:fixture-attempt', store: { ...fixture.store, checkoutAttempt: attempt } }));
            await acknowledge();
            const accountRequest = fixture.requests.at(-1);
            outside.focus();
            await act(async () => {
              accountRequest();
              fixture.update({ scope: 'another-owner:fixture-attempt', auth: { accountOwnerId: 'another-owner', isAuthenticated: true } });
            });
            await flushFocus();
            assert.equal(document.activeElement, outside, 'An account change before the focus request commits cancels the request');
            await act(async () => accountRequest());
            await flushFocus();
            assert.equal(document.activeElement, outside, 'An old account callback cannot focus the new account checkout');
            assert.deepEqual(fixture.store.checkoutAttempt, attempt);
            assert.equal(fixture.cancels, 2, 'Focus recovery never starts another provider action');
            assert.equal(fixture.unexpectedCalls, 0, 'Cancellation focus must not start checkout requests, retries, or payment-state changes');
          } finally {
            await act(async () => root.unmount());
            dom.window.close();
          }
        }

        (async () => {
          await verifyCancellation('paypal_window_opened');
          await verifyCancellation('paypal_cancelled');
          await verifyCancellation('paypal_window_opened', true);
          const cleanupFailures = [];
          for (const scenario of ['visible-embedded', 'late-cleanup', 'overlay-pending', 'iframe-pending', 'iframe-modifiers', 'iframe-tab', 'iframe-action', 'hidden-visible', 'return-tab', 'disabled-target', 'intentional-pointer', 'intentional-keyboard']) {
            try {
              await verifyCancellation('paypal_cancelled', false, scenario);
            } catch (error) {
              cleanupFailures.push(scenario + ': ' + error.message);
            }
          }
          assert.deepEqual(cleanupFailures, [], 'Every delayed-cleanup focus scenario must pass');
          console.log('PayPal cancellation focus checks passed');
        })().catch(error => { console.error(error); process.exitCode = 1; });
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
        name: 'cancellation-focus-boundaries',
        setup(builder) {
          builder.onResolve({ filter: /^(react(?:\/.*)?|react-dom(?:\/.*)?)$/ }, (args) => ({
            path: args.path,
            external: true,
          }));
          const mocks: Record<string, string> = {
            'next/image':
              "import React from 'react'; export default function Image({src, ...props}) { return <img src={src} {...props} />; }",
            'next/dynamic': 'export default () => () => null;',
            '@/assets/img/paypal.png': "export default '/paypal.png';",
            '@/stores/authStore': `
              import React from 'react';
              export const useAuthStore = selector => selector(React.useSyncExternalStore(globalThis.__cancelRecovery.subscribe, () => globalThis.__cancelRecovery.auth));
              useAuthStore.getState = () => globalThis.__cancelRecovery.auth;
            `,
            '@/stores/shop_stores/cartStore': 'export const useCartStore = () => null;',
            '@/stores/shop_stores/checkoutStore': 'export const useShopCheckoutStore = () => null;',
            '@/stores/shop_stores/checkoutStore/djangoOrderIntentStore':
              'export const useDjangoOrderIntentStore = () => null;',
            '@/stores/shop_stores/checkoutStore/paypalIntentStore': `
              import React from 'react';
              export const usePayPalIntentStore = selector => selector(React.useSyncExternalStore(globalThis.__cancelRecovery.subscribe, () => globalThis.__cancelRecovery.store));
              usePayPalIntentStore.getState = () => globalThis.__cancelRecovery.store;
              export const captureCheckoutAttempt = orderToken => {
                const attempt = globalThis.__cancelRecovery.store.checkoutAttempt;
                return attempt && (!orderToken || attempt.orderToken === orderToken) ? { ...attempt } : null;
              };
              export const beginCheckoutAttempt = inputKey => {
                const fixture = globalThis.__cancelRecovery;
                const attempt = { attemptId: fixture.nextAttempt.attemptId, inputKey };
                fixture.update({ scope: 'fixture-owner:' + attempt.attemptId, store: { orderToken: undefined, checkoutAttempt: attempt, activeCheckout: null } });
                return attempt;
              };
              export const isCurrentCheckoutAttempt = attempt => globalThis.__cancelRecovery.store.checkoutAttempt?.attemptId === attempt.attemptId;
              export const setCheckoutAttemptStage = () => globalThis.__cancelRecovery.unexpected();
            `,
            '@/stores/shop_stores/checkoutStore/storage':
              'export const flushCheckoutStorage = () => globalThis.__cancelRecovery.unexpected();',
            '@/lib/hooks/shopHooks/checkout/originalCheckout': `
              export const checkoutAuthenticationScope = () => globalThis.__cancelRecovery.authGeneration + ':' + (globalThis.__cancelRecovery.auth.isAuthenticated ? globalThis.__cancelRecovery.auth.accountOwnerId : 'guest');
              export const originalCheckoutScope = () => globalThis.__cancelRecovery.scope;
              export const loadOriginalCheckout = () => globalThis.__cancelRecovery.unexpected();
              export const canReopenCheckoutPayment = () => true;
            `,
            '@/lib/hooks/shopHooks/checkout/claimCurrentCheckout':
              'export const claimCurrentCheckout = () => globalThis.__cancelRecovery.unexpected();',
            '@/lib/hooks/shopHooks/checkout/readCheckoutStatus':
              'export const readCheckoutStatus = () => globalThis.__cancelRecovery.unexpected();',
            '@/lib/hooks/shopHooks/checkout/checkoutAttemptRecovery': `
              export const canStartSeparateCheckout = () => false;
              export const startSeparateCheckout = () => globalThis.__cancelRecovery.unexpected();
            `,
            '@/lib/hooks/useShopRouter':
              'export const useShopRouter = () => ({ push: () => globalThis.__cancelRecovery.unexpected() });',
            '@/lib/error-toast': 'export default () => globalThis.__cancelRecovery.unexpected();',
            './ProductCheckout':
              "import React from 'react'; export const CheckoutAccordionContext = React.createContext({});",
            './ServerOrderDetailsComponent':
              "import React from 'react'; export const ServerOrderDetailsContext = React.createContext(null);",
          };
          builder.onResolve({ filter: /HelperComponents\/CustomShopLink$/ }, () => ({
            path: 'shop-link',
            namespace: 'cancellation-focus-fixture',
          }));
          builder.onResolve({ filter: /Paypal\/PayPalMainCheckoutComponent$/ }, () => ({
            path: 'payment-provider',
            namespace: 'cancellation-focus-fixture',
          }));
          builder.onResolve({ filter: /.*/ }, (args) =>
            Object.hasOwn(mocks, args.path)
              ? { path: args.path, namespace: 'cancellation-focus-fixture' }
              : undefined,
          );
          builder.onLoad({ filter: /.*/, namespace: 'cancellation-focus-fixture' }, ({ path }) => ({
            loader: 'jsx',
            contents:
              path === 'shop-link'
                ? "import React from 'react'; export default function Link(props) { return <a {...props} />; }"
                : path === 'payment-provider'
                  ? 'export default () => globalThis.__cancelRecovery.unexpected();'
                  : mocks[path],
          }));
        },
      },
    ],
  });
  const run = spawnSync(process.execPath, [], {
    cwd: process.cwd(),
    input: result.outputFiles[0].text,
    encoding: 'utf8',
    timeout: 15_000,
    maxBuffer: 100_000,
  });
  assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`);
  assert.match(run.stdout, /PayPal cancellation focus checks passed/);
});
