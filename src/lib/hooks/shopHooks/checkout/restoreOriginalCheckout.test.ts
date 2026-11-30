import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import useAuthStore from '@/stores/authStore';
import { advanceAuthGeneration } from '@/lib/auth/session-generation';
import { cartLine, deferred } from '@/lib/cart/test-support';
import { useCartStore, cartController } from '@/stores/shop_stores/cartStore';
import { useShopCheckoutStore } from '@/stores/shop_stores/checkoutStore';
import { useDjangoOrderIntentStore } from '@/stores/shop_stores/checkoutStore/djangoOrderIntentStore';
import {
  beginCheckoutAttempt,
  captureCheckoutAttempt,
  completeCheckoutAttempt,
  setCheckoutAttemptStage,
  usePayPalIntentStore,
  type ActivePayPalCheckoutStage,
} from '@/stores/shop_stores/checkoutStore/paypalIntentStore';
import type { OriginalCheckout } from '@/lib/shop/checkout/originalCheckout';
import type { PayPalTxPaymentStatusResponse } from '@/lib/paypal/txLedger/mapLedgerToProcessingState';
import { canReopenCheckoutPayment, restoreOriginalCheckout } from './originalCheckout';

const memoryStorage = {
  getItem: async () => null,
  setItem: async () => {},
  removeItem: async () => {},
};
usePayPalIntentStore.persist.setOptions({ storage: memoryStorage });
useShopCheckoutStore.persist.setOptions({ storage: memoryStorage });
useDjangoOrderIntentStore.persist.setOptions({ storage: memoryStorage });

const originalFetch = globalThis.fetch;
before(() => {
  globalThis.fetch = async () => assert.fail('Restoration tests cannot make live requests');
});
after(() => {
  globalThis.fetch = originalFetch;
  cartController.dispose();
});

function checkoutFixture(key: string): OriginalCheckout {
  return {
    orderToken: `fixture-order-${key}`,
    paypalOrderId: `fixture-provider-${key}`,
    reviewKey: `fixture-review-${key}`,
    customer: { name: 'Saved Customer', email: 'saved@example.test' },
    deliveryAddress: {
      shipping_address_line_1: '12 Example Street',
      shipping_address_line_2: 'Unit 4',
      shipping_city: 'Los Angeles',
      shipping_state: 'CA',
      shipping_country: 'USA',
      zip_code: '90001',
    },
    countryCode: 'US',
    quote: { currency: 'USD', subtotal: 28, shipping: 6, total: 34 },
    lines: [
      {
        id: 'fixture-line',
        title: 'Saved hoodie',
        image: null,
        quantity: 1,
        options: 'Size: M',
        unitAmount: '28.00',
        lineAmount: '28.00',
      },
    ],
  };
}

function resumableStatus(checkout: OriginalCheckout): PayPalTxPaymentStatusResponse {
  return {
    orderToken: checkout.orderToken,
    status: 'intent_created',
    paypalRecoveryState: 'resumable',
    paymentProgressed: false,
    paymentSaved: false,
    receiptReady: false,
    cartPurchase: null,
    paidAmountLabel: null,
    error: null,
  };
}

function savedPaymentState() {
  const { orderToken, checkoutAttempt, activeCheckout } = usePayPalIntentStore.getState();
  return structuredClone({ orderToken, checkoutAttempt, activeCheckout });
}

function otherCheckoutState() {
  const checkout = useShopCheckoutStore.getState();
  const intent = useDjangoOrderIntentStore.getState();
  return structuredClone({
    cart: useCartStore.getState().variants,
    draft: {
      first_name: checkout.first_name,
      last_name: checkout.last_name,
      email: checkout.email,
      draftEmail: checkout.draftEmail,
      delivery_address: checkout.delivery_address,
    },
    intent: {
      generation: intent.generation,
      uuid: intent.djangoOrderIntentUuid,
      orderId: intent.djangoOrderIntentOrderId,
      payload: intent.djangoOrderIntentPayload,
      verified: intent.djangoOrderIntentVerifyPayload,
      verifiedAt: intent.djangoOrderIntentVerifiedAt,
    },
  });
}

function setup(key: string) {
  advanceAuthGeneration();
  useAuthStore.setState({
    isAuthenticated: true,
    accountOwnerId: 'fixture-owner',
    status: 'authenticated',
  });
  usePayPalIntentStore.setState({
    orderToken: undefined,
    checkoutAttempt: null,
    activeCheckout: null,
  });
  useCartStore.setState({ variants: [cartLine('current-cart-line', 3)] });
  useShopCheckoutStore.setState({
    first_name: 'Current',
    last_name: 'Draft',
    email: 'draft@example.test',
    draftEmail: 'unsaved@example.test',
    delivery_address: {
      shipping_address_line_1: '83 Current Street',
      shipping_address_line_2: '',
      shipping_city: 'San Diego',
      shipping_state: 'CA',
      shipping_country: 'USA',
      zip_code: '92101',
    },
  });
  useDjangoOrderIntentStore.setState({
    generation: 7,
    djangoOrderIntentUuid: 'fixture-current-intent',
    djangoOrderIntentOrderId: 'fixture-current-django-order',
    djangoOrderIntentPayload: { fixture: 'current-intent' },
    djangoOrderIntentVerifyPayload: { verified: true },
    djangoOrderIntentVerifiedAt: '2026-01-01T00:00:00.000Z',
  });
  return checkoutFixture(key);
}

function bindCheckout(
  checkout: OriginalCheckout,
  stage: ActivePayPalCheckoutStage = 'paypal_cancelled',
) {
  const attempt = beginCheckoutAttempt(`fixture-input-${checkout.orderToken}`);
  assert.equal(
    completeCheckoutAttempt(attempt, {
      orderToken: checkout.orderToken,
      paypalOrderId: checkout.paypalOrderId,
      stage,
      paymentSurface: 'paypal_buttons',
    }),
    true,
  );
  return captureCheckoutAttempt()!;
}

function fixtureRequest(
  checkout: OriginalCheckout,
  calls: string[],
  respond: (path: 'status' | 'resume') => Promise<Response> | Response = (path) =>
    Response.json(path === 'status' ? resumableStatus(checkout) : { checkout }),
): typeof fetch {
  return async (url, init) => {
    const method = init?.method ?? 'GET';
    calls.push(`${method} ${url}`);
    assert.equal(method, 'GET', 'Restoration must never create, claim, or submit an order');
    assert.equal(init?.body, undefined);
    assert.equal(init?.cache, 'no-store');
    assert.ok(init?.signal, 'Both reads must remain bounded by cancellation');
    if (
      url ===
      `/next-api/paypal/tx-ledger/payments/${encodeURIComponent(checkout.orderToken)}/status?verifyPayPal=1`
    )
      return respond('status');
    assert.equal(
      url,
      `/next-api/shop/checkout/${encodeURIComponent(checkout.orderToken)}/resume?restore=1`,
      'Restoration reads only the existing account-owned order',
    );
    return respond('resume');
  };
}

test('a signed-in owner restores the existing unpaid order without changing the current checkout', async () => {
  const checkout = setup('lost-state');
  const untouched = otherCheckoutState();
  const calls: string[] = [];
  const request = fixtureRequest(checkout, calls);
  assert.deepEqual(await restoreOriginalCheckout(checkout.orderToken, { request }), checkout);
  const attempt = captureCheckoutAttempt();
  assert.ok(attempt?.attemptId);
  assert.equal(attempt.orderToken, checkout.orderToken);
  assert.equal(attempt.paypalOrderId, checkout.paypalOrderId);
  assert.equal(usePayPalIntentStore.getState().orderToken, checkout.orderToken);
  const active = usePayPalIntentStore.getState().activeCheckout;
  assert.equal(active?.orderToken, checkout.orderToken);
  assert.equal(canReopenCheckoutPayment(active?.stage), true);
  assert.deepEqual(otherCheckoutState(), untouched);
  assert.deepEqual(calls, [
    `GET /next-api/paypal/tx-ledger/payments/${checkout.orderToken}/status?verifyPayPal=1`,
    `GET /next-api/shop/checkout/${checkout.orderToken}/resume?restore=1`,
  ]);

  assert.deepEqual(await restoreOriginalCheckout(checkout.orderToken, { request }), checkout);
  assert.deepEqual(captureCheckoutAttempt(), attempt, 'A duplicate read keeps the same attempt');
  assert.deepEqual(otherCheckoutState(), untouched);
});

test('restoring an already bound resumable order preserves its attempt identity', async () => {
  const checkout = setup('same-attempt');
  const attempt = bindCheckout(checkout);
  const untouched = otherCheckoutState();
  await restoreOriginalCheckout(checkout.orderToken, { request: fixtureRequest(checkout, []) });
  assert.deepEqual(captureCheckoutAttempt(), attempt);
  assert.deepEqual(otherCheckoutState(), untouched);
});

test('restoration requires a signed-in account owner before making a request', async (t) => {
  for (const auth of [
    { isAuthenticated: false, accountOwnerId: 'fixture-owner' },
    { isAuthenticated: true, accountOwnerId: null },
  ]) {
    await t.test(JSON.stringify(auth), async () => {
      const checkout = setup('no-owner');
      useAuthStore.setState(auth);
      const beforePayment = savedPaymentState();
      const untouched = otherCheckoutState();
      let calls = 0;
      await assert.rejects(
        restoreOriginalCheckout(checkout.orderToken, {
          request: async () => {
            calls++;
            return Response.json({ checkout });
          },
        }),
      );
      assert.equal(calls, 0);
      assert.deepEqual(savedPaymentState(), beforePayment);
      assert.deepEqual(otherCheckoutState(), untouched);
    });
  }
});

test('access failures and uncertain status cannot install a checkout or read its review', async (t) => {
  for (const status of [403, 404, 500, 503]) {
    await t.test(String(status), async () => {
      const checkout = setup(`status-${status}`);
      const calls: string[] = [];
      const beforePayment = savedPaymentState();
      const untouched = otherCheckoutState();
      await assert.rejects(
        restoreOriginalCheckout(checkout.orderToken, {
          request: fixtureRequest(checkout, calls, () => Response.json({}, { status })),
        }),
      );
      assert.equal(calls.length, 1);
      assert.deepEqual(savedPaymentState(), beforePayment);
      assert.deepEqual(otherCheckoutState(), untouched);
    });
  }
  const unsafe: Array<Partial<PayPalTxPaymentStatusResponse>> = [
    { status: 'pending' },
    { status: 'authorized' },
    { status: 'captured' },
    { status: 'completed' },
    { paypalRecoveryState: 'uncertain' },
    { paypalRecoveryState: 'progressed' },
    { paypalRecoveryState: 'closed_unpaid' },
    { paypalRecoveryState: undefined },
    { paymentProgressed: true },
    { paymentProgressed: undefined },
    { cartPurchase: { orderId: 'fixture-purchase', lines: [] } },
    { paidAmountLabel: '34.00 USD' },
    { orderToken: 'another-order' },
  ];
  for (const evidence of unsafe) {
    const label = Object.entries(evidence)
      .map(([key, value]) => `${key}=${value === undefined ? 'missing' : JSON.stringify(value)}`)
      .join(', ');
    await t.test(label, async () => {
      const checkout = setup('unsafe-status');
      const beforePayment = savedPaymentState();
      const calls: string[] = [];
      await assert.rejects(
        restoreOriginalCheckout(checkout.orderToken, {
          request: fixtureRequest(checkout, calls, () =>
            Response.json({ ...resumableStatus(checkout), ...evidence }),
          ),
        }),
      );
      assert.equal(calls.length, 1);
      assert.deepEqual(savedPaymentState(), beforePayment);
    });
  }
});

test('an inaccessible or malformed review never installs local order references', async (t) => {
  for (const status of [403, 404, 409, 503]) {
    await t.test(`resume ${status}`, async () => {
      const checkout = setup(`resume-${status}`);
      const beforePayment = savedPaymentState();
      const calls: string[] = [];
      await assert.rejects(
        restoreOriginalCheckout(checkout.orderToken, {
          request: fixtureRequest(checkout, calls, (path) =>
            path === 'status'
              ? Response.json(resumableStatus(checkout))
              : Response.json({}, { status }),
          ),
        }),
      );
      assert.equal(calls.length, 2);
      assert.deepEqual(savedPaymentState(), beforePayment);
    });
  }
  const changes = [
    { orderToken: 'another-order' },
    { paypalOrderId: '' },
    { paypalOrderId: null },
    { reviewKey: '' },
    { quote: { currency: 'USD', subtotal: 28, shipping: 6, total: null } },
    { lines: [] },
    { lines: [null] },
  ];
  for (const change of changes) {
    await t.test(JSON.stringify(change), async () => {
      const checkout = setup('malformed-review');
      const beforePayment = savedPaymentState();
      await assert.rejects(
        restoreOriginalCheckout(checkout.orderToken, {
          request: fixtureRequest(checkout, [], (path) =>
            Response.json(
              path === 'status'
                ? resumableStatus(checkout)
                : { checkout: { ...checkout, ...change } },
            ),
          ),
        }),
      );
      assert.deepEqual(savedPaymentState(), beforePayment);
    });
  }
});

test('restoration cannot replace another checkout or a progressed attempt', async (t) => {
  for (const scenario of [
    'different-order',
    'unbound-attempt',
    'paypal_approved',
    'capture_checking',
    'confirmation_opened',
  ] as const) {
    await t.test(scenario, async () => {
      const checkout = setup(`conflict-${scenario}`);
      if (scenario === 'unbound-attempt') beginCheckoutAttempt('another-in-flight-checkout');
      else if (scenario === 'different-order') bindCheckout(checkoutFixture('different-order'));
      else bindCheckout(checkout, scenario);
      const beforePayment = savedPaymentState();
      const untouched = otherCheckoutState();
      await assert.rejects(
        restoreOriginalCheckout(checkout.orderToken, { request: fixtureRequest(checkout, []) }),
      );
      assert.deepEqual(savedPaymentState(), beforePayment);
      assert.deepEqual(otherCheckoutState(), untouched);
    });
  }
});

test('a provider mismatch cannot replace a same-order attempt', async () => {
  const checkout = setup('provider-mismatch');
  bindCheckout(checkout);
  const beforePayment = savedPaymentState();
  await assert.rejects(
    restoreOriginalCheckout(checkout.orderToken, {
      request: fixtureRequest(checkout, [], (path) =>
        Response.json(
          path === 'status'
            ? resumableStatus(checkout)
            : { checkout: { ...checkout, paypalOrderId: 'another-provider-order' } },
        ),
      ),
    }),
  );
  assert.deepEqual(savedPaymentState(), beforePayment);
});

test('account changes during either read prevent restoration, including signing back into the same owner', async (t) => {
  for (const phase of ['status', 'resume'] as const) {
    for (const change of ['different-owner', 'same-owner-new-session'] as const) {
      await t.test(`${phase}: ${change}`, async () => {
        const checkout = setup(`auth-race-${phase}-${change}`);
        const reached = deferred();
        const response = deferred<Response>();
        const calls: string[] = [];
        const beforePayment = savedPaymentState();
        const untouched = otherCheckoutState();
        const work = restoreOriginalCheckout(checkout.orderToken, {
          request: fixtureRequest(checkout, calls, (path) => {
            if (path === phase) {
              reached.resolve();
              return response.promise;
            }
            return Response.json(path === 'status' ? resumableStatus(checkout) : { checkout });
          }),
        });
        await reached.promise;
        if (change === 'different-owner')
          useAuthStore.setState({ accountOwnerId: 'another-owner' });
        else {
          useAuthStore.setState({ isAuthenticated: false });
          advanceAuthGeneration();
          useAuthStore.setState({ isAuthenticated: true });
        }
        response.resolve(
          Response.json(phase === 'status' ? resumableStatus(checkout) : { checkout }),
        );
        await assert.rejects(work);
        assert.equal(calls.length, phase === 'status' ? 1 : 2);
        assert.deepEqual(savedPaymentState(), beforePayment);
        assert.deepEqual(otherCheckoutState(), untouched);
      });
    }
  }
});

test('a replacement or newly approved attempt wins over a late restore response', async (t) => {
  for (const phase of ['status', 'resume'] as const) {
    for (const change of ['replacement', 'approved'] as const) {
      await t.test(`${phase}: ${change}`, async () => {
        const checkout = setup(`attempt-race-${phase}-${change}`);
        const existing = change === 'approved' ? bindCheckout(checkout) : null;
        const reached = deferred();
        const response = deferred<Response>();
        const work = restoreOriginalCheckout(checkout.orderToken, {
          request: fixtureRequest(checkout, [], (path) => {
            if (path === phase) {
              reached.resolve();
              return response.promise;
            }
            return Response.json(path === 'status' ? resumableStatus(checkout) : { checkout });
          }),
        });
        await reached.promise;
        if (existing) assert.equal(setCheckoutAttemptStage(existing, 'paypal_approved'), true);
        else bindCheckout(checkoutFixture('replacement'));
        const winningState = savedPaymentState();
        response.resolve(
          Response.json(phase === 'status' ? resumableStatus(checkout) : { checkout }),
        );
        await assert.rejects(work);
        assert.deepEqual(savedPaymentState(), winningState);
      });
    }
  }
});

test('a timed-out response cannot install state later or replace a successful retry', async (t) => {
  for (const phase of ['status', 'resume'] as const) {
    await t.test(phase, async () => {
      const checkout = setup(`timeout-${phase}`);
      const late = deferred<Response>();
      const calls: string[] = [];
      const beforePayment = savedPaymentState();
      const untouched = otherCheckoutState();
      await assert.rejects(
        restoreOriginalCheckout(checkout.orderToken, {
          timeoutMs: 5,
          request: fixtureRequest(checkout, calls, (path) =>
            path === phase
              ? late.promise
              : Response.json(path === 'status' ? resumableStatus(checkout) : { checkout }),
          ),
        }),
      );
      assert.deepEqual(savedPaymentState(), beforePayment);
      await restoreOriginalCheckout(checkout.orderToken, {
        request: fixtureRequest(checkout, []),
      });
      const current = savedPaymentState();
      late.resolve(
        Response.json(
          phase === 'status'
            ? resumableStatus(checkout)
            : { checkout: { ...checkout, paypalOrderId: 'obsolete-provider-order' } },
        ),
      );
      await new Promise(setImmediate);
      assert.equal(calls.length, phase === 'status' ? 1 : 2);
      assert.deepEqual(savedPaymentState(), current);
      assert.deepEqual(otherCheckoutState(), untouched);
    });
  }
});

test('owner restoration distinguishes an unavailable saved checkout from a temporary review failure', async (t) => {
  for (const failure of [
    {
      status: 409,
      code: 'ORIGINAL_CHECKOUT_REVIEW_REQUIRED',
      message:
        'This saved checkout can’t be reopened. Check your order status before trying another payment.',
    },
    {
      status: 503,
      code: undefined,
      message: 'We couldn’t load your purchase review. Please try again.',
    },
  ]) {
    await t.test(`resume ${failure.status}`, async () => {
      const checkout = setup(`review-failure-${failure.status}`);
      const beforePayment = savedPaymentState();
      const untouched = otherCheckoutState();
      const calls: string[] = [];
      await assert.rejects(
        restoreOriginalCheckout(checkout.orderToken, {
          request: fixtureRequest(checkout, calls, (path) =>
            path === 'status'
              ? Response.json(resumableStatus(checkout))
              : Response.json({ code: failure.code }, { status: failure.status }),
          ),
        }),
        { message: failure.message },
      );
      assert.deepEqual(calls, [
        `GET /next-api/paypal/tx-ledger/payments/${checkout.orderToken}/status?verifyPayPal=1`,
        `GET /next-api/shop/checkout/${checkout.orderToken}/resume?restore=1`,
      ]);
      assert.deepEqual(savedPaymentState(), beforePayment);
      assert.deepEqual(otherCheckoutState(), untouched);
    });
  }
});
