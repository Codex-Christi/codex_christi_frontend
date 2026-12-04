import assert from 'node:assert/strict';
import test, { after, before, describe } from 'node:test';
import { advanceAuthGeneration } from '@/lib/auth/session-generation';
import { CartController, type CartView } from '@/lib/cart/controller';
import { reconcileCart } from '@/lib/cart/model';
import { deferred, cartLine, memoryRepository } from '@/lib/cart/test-support';
import type { PayPalTxPaymentStatusResponse } from '@/lib/paypal/txLedger/mapLedgerToProcessingState';
import type { OriginalCheckout } from '@/lib/shop/checkout/originalCheckout';
import useAuthStore from '@/stores/authStore';
import { useCartStore, cartController } from '@/stores/shop_stores/cartStore';
import { useShopCheckoutStore } from '@/stores/shop_stores/checkoutStore';
import { useDjangoOrderIntentStore } from '@/stores/shop_stores/checkoutStore/djangoOrderIntentStore';
import {
  beginCheckoutAttempt,
  captureCheckoutAttempt,
  completeCheckoutAttempt,
  setCheckoutAttemptStage,
  usePayPalIntentStore,
  clearCheckoutAttempt,
  isCurrentCheckoutAttempt,
  type ActivePayPalCheckoutStage,
} from '@/stores/shop_stores/checkoutStore/paypalIntentStore';
import { boundedCheckoutRequest, CheckoutRequestTimeoutError } from './boundedCheckoutRequest';
import { canResumeVerifiedCheckout } from './canResumeVerifiedCheckout';
import { canStartSeparateCheckout, startSeparateCheckout } from './checkoutAttemptRecovery';
import { claimCurrentCheckout } from './claimCurrentCheckout';
import type { DjangoOrderIntentAPIResponse } from './djangoOrderIntentMutationHooks';
import { finalizePayPalAttempt, PayPalCheckoutError } from './finalizePayPalAttempt';
import { mergeCheckoutVerification } from './mergeCheckoutVerification';
import {
  loadOriginalCheckout,
  resumeOriginalPayPalOrder,
  canReopenCheckoutPayment,
  restoreOriginalCheckout,
} from './originalCheckout';
import { readCheckoutStatus } from './readCheckoutStatus';

const emptyStorage = {
  getItem: async () => null,
  setItem: async () => {},
  removeItem: async () => {},
};

const paypalRecoveryCopy = {
  closed_unpaid: 'PayPal closed this order without a payment. Check your original order status.',
  progressed: 'This payment needs review. Check your original order status before paying again.',
  uncertain: 'We couldn’t confirm this payment’s status with PayPal. Check again before paying.',
};
const blockedPayPalOutcomes = [
  { state: 'closed_unpaid', message: paypalRecoveryCopy.closed_unpaid },
  { state: 'progressed', message: paypalRecoveryCopy.progressed },
  { state: 'uncertain', message: paypalRecoveryCopy.uncertain },
  { state: 'unrecognized-outcome', message: paypalRecoveryCopy.uncertain },
  { state: undefined, message: paypalRecoveryCopy.uncertain },
];

function useOfflinePaymentStore() {
  const originalStorage = usePayPalIntentStore.persist.getOptions().storage;
  before(() => usePayPalIntentStore.persist.setOptions({ storage: emptyStorage }));
  after(() => usePayPalIntentStore.persist.setOptions({ storage: originalStorage }));
}

describe('bounded checkout request', () => {
  test('a hanging operation settles at its deadline even when it ignores abort', async () => {
    const gate = deferred<string>();
    let signal: AbortSignal | undefined;
    const work = boundedCheckoutRequest((current) => {
      signal = current;
      return gate.promise;
    }, 10);
    await assert.rejects(work, CheckoutRequestTimeoutError);
    assert.equal(signal?.aborted, true);
    gate.resolve('late');
    await assert.rejects(work, CheckoutRequestTimeoutError);
  });

  test('the deadline includes a response body that never finishes', async () => {
    const body = deferred<string>();
    await assert.rejects(
      boundedCheckoutRequest(async () => ({ text: () => body.promise }).text(), 10),
      CheckoutRequestTimeoutError,
    );
    body.resolve('late body');
  });

  test('successful operations and ordinary errors retain their original result', async () => {
    assert.equal(await boundedCheckoutRequest(async () => 'ready'), 'ready');
    const error = new Error('connection lost');
    await assert.rejects(
      boundedCheckoutRequest(async () => {
        throw error;
      }),
      (received) => received === error,
    );
  });

  test('leaving a view cancels its request even if the transport ignores abort', async () => {
    const cancellation = new AbortController();
    const gate = deferred<string>();
    const work = boundedCheckoutRequest(() => gate.promise, 1000, cancellation.signal);
    await new Promise(setImmediate);
    cancellation.abort();
    await assert.rejects(work, { name: 'AbortError' });
    gate.resolve('obsolete');
    await assert.rejects(
      boundedCheckoutRequest(
        async () => assert.fail('No dispatch after cancellation'),
        1000,
        cancellation.signal,
      ),
      { name: 'AbortError' },
    );
  });
});

describe('can resume verified checkout', () => {
  const now = Date.parse('2026-10-27T12:00:00.000Z');
  function fixture() {
    return {
      checkout: {
        email: 'customer@example.test',
        delivery_address: {
          shipping_address_line_1: '10 Main Street',
          shipping_address_line_2: 'Apartment 2',
          shipping_city: 'Boston',
          shipping_state: 'Massachusetts',
          zip_code: '02110',
          shipping_country: 'USA',
        },
      },
      intent: {
        djangoOrderIntentUuid: 'intent-one',
        djangoOrderIntentOrderId: 'order-one',
        djangoOrderIntentVerifiedAt: '2026-10-27T11:30:00.000Z',
        djangoOrderIntentVerifyPayload: {
          success: true,
          data: {
            id: 'intent-one',
            order_id: 'order-one',
            otp_status: 'verified',
            email: 'customer@example.test',
            address: '10 Main Street',
            address_2: 'Apartment 2',
            city: 'Boston',
            state: 'Massachusetts',
            zip_code: '02110',
            country: 'US',
          },
        },
      },
    };
  }

  test('a reload may resume the payment UI only for its recent verified recipient and delivery details', () => {
    const { checkout, intent } = fixture();
    assert.equal(canResumeVerifiedCheckout(checkout, intent, now), true);
    assert.equal(
      canResumeVerifiedCheckout(
        checkout,
        { ...intent, djangoOrderIntentVerifiedAt: new Date(now).toISOString() },
        now,
      ),
      true,
    );
    assert.equal(
      canResumeVerifiedCheckout(
        checkout,
        { ...intent, djangoOrderIntentVerifiedAt: new Date(now - 3_600_000 + 1).toISOString() },
        now,
      ),
      true,
    );
  });

  test('a different unsubmitted email cannot resume payment using earlier verification', () => {
    const { checkout, intent } = fixture();
    assert.equal(
      canResumeVerifiedCheckout({ ...checkout, draftEmail: 'recipient@example.test' }, intent, now),
      false,
    );
    assert.equal(canResumeVerifiedCheckout({ ...checkout, draftEmail: null }, intent, now), true);
  });

  test('email case, address letter case and repeated spaces, country aliases, and empty optional address match server normalization', () => {
    const { checkout, intent } = fixture();
    checkout.email = ' CUSTOMER@EXAMPLE.TEST ';
    checkout.delivery_address.shipping_address_line_1 = ' 10   MAIN street ';
    checkout.delivery_address.shipping_city = ' BOSTON ';
    checkout.delivery_address.shipping_country = ' United  States ';
    // The server collapses country whitespace before alias lookup as it does for other address fields.
    assert.equal(canResumeVerifiedCheckout(checkout, intent, now), true);
    checkout.delivery_address.shipping_address_line_2 = '';
    intent.djangoOrderIntentVerifyPayload.data.address_2 = '';
    assert.equal(canResumeVerifiedCheckout(checkout, intent, now), true);
  });

  test('changed email, delivery fields, or intent identity requires the contact step again', () => {
    for (const [field, replacement] of [
      ['shipping_address_line_1', '12 Main Street'],
      ['shipping_address_line_2', 'Apartment 3'],
      ['shipping_city', 'Cambridge'],
      ['shipping_state', 'New York'],
      ['zip_code', '02111'],
      ['shipping_country', 'CAN'],
    ] as const) {
      const { checkout, intent } = fixture();
      checkout.delivery_address[field] = replacement;
      assert.equal(canResumeVerifiedCheckout(checkout, intent, now), false, field);
    }
    const { checkout, intent } = fixture();
    assert.equal(
      canResumeVerifiedCheckout({ ...checkout, email: 'another@example.test' }, intent, now),
      false,
    );
    assert.equal(
      canResumeVerifiedCheckout(checkout, { ...intent, djangoOrderIntentUuid: 'intent-two' }, now),
      false,
    );
    assert.equal(
      canResumeVerifiedCheckout(
        checkout,
        { ...intent, djangoOrderIntentOrderId: 'order-two' },
        now,
      ),
      false,
    );
    intent.djangoOrderIntentVerifyPayload.data.id = 'Intent-one';
    assert.equal(canResumeVerifiedCheckout(checkout, intent, now), false);
  });

  test('pending, expired, failed, and malformed verification cannot resume payment', () => {
    const { checkout, intent } = fixture();
    for (const payload of [
      null,
      [],
      {},
      { success: true },
      { success: true, data: null },
      { success: true, data: [] },
      { ...intent.djangoOrderIntentVerifyPayload, success: false },
      ...['pending', 'expired', 'VERIFIED'].map((otp_status) => ({
        success: true,
        data: { ...intent.djangoOrderIntentVerifyPayload.data, otp_status },
      })),
      { success: true, data: { ...intent.djangoOrderIntentVerifyPayload.data, id: '' } },
      { success: true, data: { ...intent.djangoOrderIntentVerifyPayload.data, order_id: null } },
    ])
      assert.equal(
        canResumeVerifiedCheckout(
          checkout,
          { ...intent, djangoOrderIntentVerifyPayload: payload },
          now,
        ),
        false,
      );
  });

  test('expiry, future verification, invalid timestamps, and invalid clocks fail closed', () => {
    const { checkout, intent } = fixture();
    for (const timestamp of [
      '',
      'invalid',
      '2026-10-27T11:00:00.000Z',
      '2026-10-27T10:59:59.000Z',
      '2026-10-27T12:00:00.001Z',
    ])
      assert.equal(
        canResumeVerifiedCheckout(
          checkout,
          { ...intent, djangoOrderIntentVerifiedAt: timestamp },
          now,
        ),
        false,
        timestamp,
      );
    assert.equal(
      canResumeVerifiedCheckout(checkout, { ...intent, djangoOrderIntentVerifiedAt: null }, now),
      false,
    );
    for (const clock of [NaN, Infinity, -Infinity])
      assert.equal(canResumeVerifiedCheckout(checkout, intent, clock), false);
  });

  test('normalization never erases controls, missing required address, invalid countries, or invalid email syntax', () => {
    const { checkout, intent } = fixture();
    for (const address of [
      null,
      {},
      { ...checkout.delivery_address, shipping_country: 'ZZZ' },
      { ...checkout.delivery_address, shipping_city: '   ' },
      { ...checkout.delivery_address, shipping_address_line_1: '10\nMain Street' },
      { ...checkout.delivery_address, shipping_address_line_2: '   ' },
    ])
      assert.equal(
        canResumeVerifiedCheckout({ ...checkout, delivery_address: address }, intent, now),
        false,
      );
    assert.equal(
      canResumeVerifiedCheckout({ ...checkout, email: 'customer @example.test' }, intent, now),
      false,
    );
  });
});

describe('checkout attempt recovery', () => {
  useOfflinePaymentStore();
  function setup() {
    usePayPalIntentStore.getState().clearIntent();
    const attempt = beginCheckoutAttempt('original-details');
    completeCheckoutAttempt(attempt, {
      orderToken: 'original-order',
      paypalOrderId: 'original-paypal-order',
    });
    return captureCheckoutAttempt()!;
  }
  const unpaid = {
    orderToken: 'original-order',
    status: 'intent_created',
    paymentProgressed: false,
    paymentSaved: false,
    receiptReady: false,
    paypalRecoveryState: 'closed_unpaid',
  } as const;

  test('changed cart cannot replace its bound checkout until an explicit separate-order choice uses unpaid evidence', () => {
    const attempt = setup();
    assert.throws(() => beginCheckoutAttempt('merged-cart'), /earlier payment/);
    assert.equal(captureCheckoutAttempt()?.attemptId, attempt.attemptId);
    for (const paypalRecoveryState of [
      undefined,
      'resumable',
      'progressed',
      'uncertain',
    ] as const) {
      assert.equal(startSeparateCheckout(attempt, { ...unpaid, paypalRecoveryState }), false);
    }
    assert.equal(canStartSeparateCheckout(attempt, unpaid), true);
    assert.equal(startSeparateCheckout(attempt, unpaid), true);
    assert.notEqual(beginCheckoutAttempt('merged-cart').attemptId, attempt.attemptId);
  });

  test('paid, authorized, pending, failed, mismatched, or ambiguous evidence never clears the earlier order', () => {
    const attempt = setup();
    for (const status of [
      'authorized',
      'pending',
      'captured',
      'completed',
      'error',
      'refunded',
      'intent_creating',
    ]) {
      assert.equal(startSeparateCheckout(attempt, { ...unpaid, status }), false);
    }
    for (const evidence of [
      { paidAmountLabel: '$10' },
      { cartPurchase: { orderId: 'original-order', lines: [] } },
      { paymentProgressed: true },
      { paymentSaved: true },
      { receiptReady: true },
      { error: { message: 'Payment status is unavailable.' } },
      { orderToken: 'another-order' },
      { receiptLink: '/receipt' },
    ])
      assert.equal(startSeparateCheckout(attempt, { ...unpaid, ...evidence }), false);
    assert.equal(captureCheckoutAttempt()?.attemptId, attempt.attemptId);
  });

  test('fresh evidence that changed since the first check prevents starting a separate order', () => {
    const attempt = setup();
    assert.equal(canStartSeparateCheckout(attempt, unpaid), true);
    assert.equal(startSeparateCheckout(attempt, { ...unpaid, status: 'authorized' }), false);
    assert.equal(
      startSeparateCheckout(attempt, { ...unpaid, paypalRecoveryState: 'uncertain' }),
      false,
    );
    assert.equal(captureCheckoutAttempt()?.orderToken, 'original-order');
  });

  test('missing explicit payment-progress evidence cannot clear the original checkout', () => {
    const attempt = setup();
    assert.equal(
      startSeparateCheckout(attempt, { ...unpaid, paymentProgressed: undefined }),
      false,
    );
    assert.equal(captureCheckoutAttempt()?.orderToken, 'original-order');
  });

  test('a cancellation callback or hidden banner cannot make an in-flight authorization safe to replace', async () => {
    const attempt = setup();
    const response = deferred<Response>();
    const work = finalizePayPalAttempt(attempt, attempt.paypalOrderId!, {
      request: async () => response.promise,
      onCompleted: () => assert.fail('unconfirmed authorization completed'),
    });
    assert.equal(setCheckoutAttemptStage(attempt, 'paypal_cancelled'), false);
    usePayPalIntentStore.getState().clearActiveCheckout();
    assert.equal(startSeparateCheckout(attempt, unpaid), false);
    response.resolve(Response.json({}, { status: 500 }));
    await assert.rejects(work);
    assert.equal(captureCheckoutAttempt()?.attemptId, attempt.attemptId);
  });
});

describe('claim current checkout', () => {
  useOfflinePaymentStore();
  function setup(key: string) {
    usePayPalIntentStore.getState().clearIntent();
    useAuthStore.setState({ isAuthenticated: true, accountOwnerId: 'alice' });
    const attempt = beginCheckoutAttempt(key);
    completeCheckoutAttempt(attempt, {
      orderToken: `token-${key}`,
      paypalOrderId: `paypal-${key}`,
    });
  }

  test('sign-in claims an existing attempt once while concurrent UI mounts share the request', async () => {
    setup('claim-once');
    const gate = deferred<Response>();
    let requests = 0;
    const request: typeof fetch = async (_url, init) => {
      requests += 1;
      assert.deepEqual(JSON.parse(String(init?.body)), { orderToken: 'token-claim-once' });
      return gate.promise;
    };
    const first = claimCurrentCheckout(request);
    const second = claimCurrentCheckout(request);
    assert.equal(first, second);
    gate.resolve(Response.json({ ok: true }));
    assert.equal(await first, true);
    assert.equal(await claimCurrentCheckout(request), true);
    assert.equal(requests, 1);
  });

  test('claim failure leaves the payment intact and allows a later retry', async () => {
    setup('claim-retry');
    assert.equal(
      await claimCurrentCheckout(async () => {
        throw new Error('offline');
      }),
      false,
    );
    assert.equal(usePayPalIntentStore.getState().orderToken, 'token-claim-retry');
    assert.equal(await claimCurrentCheckout(async () => Response.json({ ok: true })), true);
  });

  test('a claim finishing after account switch or a new attempt cannot count as current ownership', async () => {
    setup('claim-obsolete');
    const gate = deferred<Response>();
    const work = claimCurrentCheckout(async () => gate.promise);
    useAuthStore.setState({ accountOwnerId: 'bob' });
    usePayPalIntentStore.getState().clearIntent();
    beginCheckoutAttempt('another-attempt');
    gate.resolve(Response.json({ ok: true }));
    assert.equal(await work, false);
    assert.equal(usePayPalIntentStore.getState().checkoutAttempt?.inputKey, 'another-attempt');
  });

  test('a hanging claim preserves payment and releases deduplication for status recovery', async () => {
    setup('claim-hanging');
    const gate = deferred<Response>();
    let signal: AbortSignal | null | undefined;
    const work = claimCurrentCheckout(
      async (_url, init) => {
        signal = init?.signal;
        return gate.promise;
      },
      { timeoutMs: 10 },
    );
    assert.equal(await work, false);
    assert.equal(signal?.aborted, true);
    assert.equal(usePayPalIntentStore.getState().orderToken, 'token-claim-hanging');
    let retried = 0;
    assert.equal(
      await claimCurrentCheckout(async () => {
        retried += 1;
        return Response.json({ ok: true });
      }),
      true,
    );
    gate.resolve(Response.json({ ok: true }));
    await new Promise(setImmediate);
    assert.equal(
      await work,
      false,
      'A late response must not turn timed-out ownership into success',
    );
    assert.equal(retried, 1);
  });
});

describe('finalize paypal attempt', () => {
  useOfflinePaymentStore();
  function setup(key: string) {
    usePayPalIntentStore.getState().clearIntent();
    const attempt = beginCheckoutAttempt(key);
    completeCheckoutAttempt(attempt, {
      orderToken: `token-${key}`,
      paypalOrderId: `paypal-${key}`,
    });
    return captureCheckoutAttempt()!;
  }
  const authorized = () =>
    Response.json({
      purchaseUnits: [{ payments: { authorizations: [{ id: 'authorization-one' }] } }],
    });
  const captured = () => Response.json({ status: 'COMPLETED' });

  test('unavailable saved items are explained without attempting to capture payment', async () => {
    const attempt = setup('unavailable-items');
    let requests = 0;
    await assert.rejects(
      finalizePayPalAttempt(attempt, attempt.paypalOrderId!, {
        request: async () => {
          requests++;
          return Response.json({ code: 'CHECKOUT_ITEMS_UNAVAILABLE' }, { status: 409 });
        },
        onCompleted: () => assert.fail('Unavailable items must not complete payment'),
      }),
      (error: unknown) =>
        error instanceof PayPalCheckoutError &&
        error.code === 'CHECKOUT_ITEMS_UNAVAILABLE' &&
        /Return to your cart/.test(error.message),
    );
    assert.equal(requests, 1);
  });

  test('a returned-address rejection asks for review and never dispatches capture', async () => {
    const attempt = setup('address-review');
    let requests = 0;
    await assert.rejects(
      finalizePayPalAttempt(attempt, attempt.paypalOrderId!, {
        request: async () => {
          requests += 1;
          return Response.json(
            {
              error: {
                code: 'PAYPAL_REVIEW_ADDRESS_CHANGED',
                message: 'SECRET_ADDRESS_INTERNAL_DETAIL',
              },
            },
            { status: 409 },
          );
        },
        onCompleted: () => assert.fail('Changed-address payment must not complete'),
      }),
      (error: unknown) =>
        error instanceof PayPalCheckoutError &&
        error.code === 'PAYPAL_REVIEW_ADDRESS_CHANGED' &&
        /different delivery address/.test(error.message) &&
        !error.message.includes('SECRET'),
    );
    assert.equal(requests, 1);
    assert.equal(usePayPalIntentStore.getState().activeCheckout?.stage, 'paypal_approved');
    assert.equal(isCurrentCheckoutAttempt(attempt), true);
  });

  test('immutable checkout setup reuses one UUID after reload, while changed input invalidates earlier responses', async () => {
    const first = setup('A');
    assert.equal(beginCheckoutAttempt('A').attemptId, first.attemptId);
    const persisted = {
      state: {
        checkoutAttempt: first,
        orderToken: first.orderToken,
        activeCheckout: usePayPalIntentStore.getState().activeCheckout,
      },
      version: 0,
    };
    usePayPalIntentStore.persist.setOptions({
      storage: {
        getItem: async () => structuredClone(persisted),
        setItem: async () => {},
        removeItem: async () => {},
      },
    });
    usePayPalIntentStore.setState({
      checkoutAttempt: null,
      orderToken: undefined,
      activeCheckout: null,
    });
    await usePayPalIntentStore.persist.rehydrate();
    assert.equal(beginCheckoutAttempt('A').attemptId, first.attemptId);
    assert.throws(() => beginCheckoutAttempt('B'), /earlier payment/);
    assert.equal(captureCheckoutAttempt()?.attemptId, first.attemptId);
    clearCheckoutAttempt(first);
    const second = beginCheckoutAttempt('B');
    assert.notEqual(second.attemptId, first.attemptId);
    assert.equal(
      completeCheckoutAttempt(first, { orderToken: 'old', paypalOrderId: 'old' }),
      false,
    );
    assert.equal(clearCheckoutAttempt(first), false);
    assert.equal(isCurrentCheckoutAttempt(second), true);
  });

  test('provider approval must match the attempt and duplicate approval callbacks share one authorization and capture', async () => {
    const attempt = setup('single');
    const gate = deferred<Response>();
    const requests: string[] = [];
    const navigations: string[] = [];
    const options = {
      request: async (url: string | URL | Request) => {
        requests.push(String(url));
        return requests.length === 1 ? gate.promise : captured();
      },
      onCompleted: (token: string) => navigations.push(token),
    };
    await assert.rejects(
      finalizePayPalAttempt(attempt, 'another-provider-order', options),
      /attempt changed/,
    );
    assert.equal(requests.length, 0);
    const first = finalizePayPalAttempt(attempt, attempt.paypalOrderId!, options);
    const duplicate = finalizePayPalAttempt(attempt, attempt.paypalOrderId!, options);
    assert.equal(first, duplicate);
    gate.resolve(authorized());
    assert.deepEqual(await Promise.all([first, duplicate]), ['completed', 'completed']);
    assert.equal(requests.length, 2);
    assert.deepEqual(navigations, ['token-single']);
  });

  test('logout during authorization stops before capture and cannot recreate cleared checkout state', async () => {
    const attempt = setup('logout');
    const gate = deferred<Response>();
    let requests = 0;
    const work = finalizePayPalAttempt(attempt, attempt.paypalOrderId!, {
      request: async () => {
        requests += 1;
        return gate.promise;
      },
      onCompleted: () => assert.fail('obsolete checkout navigated'),
    });
    usePayPalIntentStore.getState().clearActiveCheckout();
    usePayPalIntentStore.getState().clearIntent();
    gate.resolve(authorized());
    assert.equal(await work, 'superseded');
    assert.equal(requests, 1);
    assert.equal(usePayPalIntentStore.getState().activeCheckout, null);
  });

  test('a late capture for A neither clears nor navigates away from the newer B checkout', async () => {
    const attempt = setup('late-A');
    const gate = deferred<Response>();
    const captureStarted = deferred();
    let requests = 0;
    const work = finalizePayPalAttempt(attempt, attempt.paypalOrderId!, {
      request: async () => {
        requests += 1;
        if (requests === 1) return authorized();
        captureStarted.resolve();
        return gate.promise;
      },
      onCompleted: () => assert.fail('old capture navigated'),
    });
    await captureStarted.promise;
    clearCheckoutAttempt(attempt); // An explicit account boundary invalidates the old attempt.
    const next = beginCheckoutAttempt('late-B');
    completeCheckoutAttempt(next, { orderToken: 'token-B', paypalOrderId: 'paypal-B' });
    gate.resolve(captured());
    assert.equal(await work, 'superseded');
    assert.equal(usePayPalIntentStore.getState().orderToken, 'token-B');
    assert.equal(usePayPalIntentStore.getState().activeCheckout?.orderToken, 'token-B');
  });

  test('a failed capture keeps its recovery attempt instead of declaring the payment cancelled', async () => {
    const attempt = setup('uncertain');
    let requests = 0;
    await assert.rejects(
      finalizePayPalAttempt(attempt, attempt.paypalOrderId!, {
        request: async () => {
          if (++requests === 1) return authorized();
          throw new Error('connection lost');
        },
        onCompleted: () => assert.fail('unconfirmed capture navigated'),
      }),
      /connection lost/,
    );
    assert.equal(usePayPalIntentStore.getState().activeCheckout?.stage, 'capture_checking');
    assert.equal(isCurrentCheckoutAttempt(attempt), true);
  });

  test('an explicitly preserved guest checkout continues after sign-in advances auth generation', async () => {
    const { advanceAuthGeneration } = await import('@/lib/auth/session-generation');
    const attempt = setup('guest-sign-in');
    const gate = deferred<Response>();
    let requests = 0;
    let confirmed = false;
    const work = finalizePayPalAttempt(attempt, attempt.paypalOrderId!, {
      request: async () => (++requests === 1 ? gate.promise : captured()),
      onCompleted: () => {
        confirmed = true;
      },
    });
    advanceAuthGeneration();
    gate.resolve(authorized());
    assert.equal(await work, 'completed');
    assert.equal(confirmed, true);
    assert.equal(requests, 2);
  });

  test('a server rejection exposes recovery guidance without internal payment diagnostics', async () => {
    const attempt = setup('safe-error');
    await assert.rejects(
      finalizePayPalAttempt(attempt, attempt.paypalOrderId!, {
        request: async () =>
          Response.json(
            {
              error: {
                message: '[capture_internal] secret-provider-diagnostic',
                requestId: 'secret-id',
              },
            },
            { status: 500 },
          ),
        onCompleted: () => assert.fail('rejected payment navigated'),
      }),
      (error: Error) =>
        /Check its status before trying again/.test(error.message) &&
        !error.message.includes('secret'),
    );
  });

  test('hanging authorization releases the waiting UI but preserves the attempt and rejects replay', async () => {
    const attempt = setup('hanging-authorize');
    const gate = deferred<Response>();
    let requests = 0;
    let signal: AbortSignal | null | undefined;
    const options = {
      timeoutMs: 10,
      request: async (_url: string | URL | Request, init?: RequestInit) => {
        requests += 1;
        signal = init?.signal;
        return gate.promise;
      },
      onCompleted: () => assert.fail('late authorization navigated'),
    };
    await assert.rejects(
      finalizePayPalAttempt(attempt, attempt.paypalOrderId!, options),
      /taking longer.*Check its status/,
    );
    assert.equal(signal?.aborted, true);
    assert.equal(isCurrentCheckoutAttempt(attempt), true);
    assert.equal(usePayPalIntentStore.getState().activeCheckout?.stage, 'paypal_approved');
    await assert.rejects(
      finalizePayPalAttempt(attempt, attempt.paypalOrderId!, options),
      /already being checked/,
    );
    gate.resolve(authorized());
    await new Promise(setImmediate);
    assert.equal(requests, 1, 'A late authorization must not dispatch capture');
    assert.equal(usePayPalIntentStore.getState().activeCheckout?.stage, 'paypal_approved');
  });

  test('hanging capture remains uncertain and its late result cannot navigate or replay after reload', async () => {
    const attempt = setup('hanging-capture');
    const gate = deferred<Response>();
    let requests = 0;
    const options = {
      timeoutMs: 10,
      request: async () => (++requests === 1 ? authorized() : gate.promise),
      onCompleted: () => assert.fail('late capture navigated'),
    };
    await assert.rejects(
      finalizePayPalAttempt(attempt, attempt.paypalOrderId!, options),
      /taking longer.*Check its status/,
    );
    assert.equal(usePayPalIntentStore.getState().activeCheckout?.stage, 'capture_checking');
    const saved = {
      state: {
        checkoutAttempt: attempt,
        orderToken: attempt.orderToken,
        activeCheckout: usePayPalIntentStore.getState().activeCheckout,
      },
      version: 0,
    };
    usePayPalIntentStore.persist.setOptions({
      storage: {
        getItem: async () => structuredClone(saved),
        setItem: async () => {},
        removeItem: async () => {},
      },
    });
    usePayPalIntentStore.setState({ checkoutAttempt: null, activeCheckout: null });
    await usePayPalIntentStore.persist.rehydrate();
    await assert.rejects(
      finalizePayPalAttempt(captureCheckoutAttempt()!, attempt.paypalOrderId!, options),
      /already being checked/,
    );
    gate.resolve(captured());
    await new Promise(setImmediate);
    assert.equal(requests, 2);
    assert.equal(usePayPalIntentStore.getState().activeCheckout?.stage, 'capture_checking');
  });

  test('an authorization response with a hanging body cannot hold checkout or start capture later', async () => {
    const attempt = setup('hanging-body');
    const body = deferred<unknown>();
    let requests = 0;
    await assert.rejects(
      finalizePayPalAttempt(attempt, attempt.paypalOrderId!, {
        timeoutMs: 10,
        request: async () => {
          requests += 1;
          return { ok: true, json: () => body.promise } as Response;
        },
        onCompleted: () => assert.fail('late response body navigated'),
      }),
      /taking longer.*Check its status/,
    );
    body.resolve(await authorized().json());
    await new Promise(setImmediate);
    assert.equal(requests, 1);
    assert.equal(usePayPalIntentStore.getState().activeCheckout?.stage, 'paypal_approved');
  });
});

describe('merge checkout verification', () => {
  const created = {
    success: true,
    data: {
      id: 'intent',
      order_id: 'order',
      email: 'Buyer@example.test',
      address: '123 Test Street',
      city: 'San Jose',
      country: 'USA',
      otp_status: 'pending',
    },
  };
  const verified = {
    success: true,
    emailVerificationMethod: 'next-otp',
    data: {
      id: 'intent',
      order_id: 'order',
      email: 'buyer@example.test',
      otp_status: 'verified',
    },
  } as DjangoOrderIntentAPIResponse;

  test('Next email verification preserves matching checkout display details', () => {
    const result = mergeCheckoutVerification(verified, created);
    assert.equal(result.data.address, created.data.address);
    assert.equal(result.data.city, created.data.city);
    assert.equal(result.data.country, created.data.country);
    assert.equal(result.data.otp_status, 'verified');
    assert.equal(created.data.otp_status, 'pending');
  });

  test('email verification cannot revive another checkout or unverified response', () => {
    for (const changed of [
      { id: 'another-intent' },
      { order_id: 'another-order' },
      { email: 'someone-else@example.test' },
      { otp_status: 'pending' },
    ]) {
      const response = { ...verified, data: { ...verified.data, ...changed } };
      assert.throws(() =>
        mergeCheckoutVerification(response as DjangoOrderIntentAPIResponse, created),
      );
    }
    assert.throws(() => mergeCheckoutVerification(verified, null));
    assert.throws(() => mergeCheckoutVerification(verified, { ...created, success: false }));
  });

  test('upstream Django verification retains its complete response', () => {
    const response = { ...verified, emailVerificationMethod: undefined };
    assert.equal(mergeCheckoutVerification(response, null), response);
  });
});

describe('original checkout', () => {
  useOfflinePaymentStore();

  function setup(key: string) {
    useAuthStore.setState({ isAuthenticated: false, accountOwnerId: null });
    usePayPalIntentStore.getState().clearIntent();
    const attempt = beginCheckoutAttempt(key);
    completeCheckoutAttempt(attempt, {
      orderToken: `order-${key}`,
      paypalOrderId: `provider-${key}`,
    });
    const current = captureCheckoutAttempt()!;
    const checkout: OriginalCheckout = {
      orderToken: current.orderToken!,
      paypalOrderId: current.paypalOrderId!,
      reviewKey: 'original-hash',
      customer: { name: 'Original Customer', email: 'guest@example.com' },
      deliveryAddress: {
        shipping_address_line_1: '12 Main Road',
        shipping_address_line_2: '',
        shipping_city: 'Los Angeles',
        shipping_state: 'CA',
        shipping_country: 'USA',
        zip_code: '90001',
      },
      countryCode: 'US',
      quote: { currency: 'USD', subtotal: 50, shipping: 5, total: 55 },
      lines: [
        {
          id: 'shirt-m',
          title: 'Original shirt',
          image: null,
          quantity: 2,
          options: 'Size: M',
          unitAmount: '25.00',
          lineAmount: '50.00',
        },
      ],
    };
    return { attempt: current, checkout };
  }

  test('sign-in resumes the original provider order while merged and later cart additions remain intact', async (t) => {
    const { attempt, checkout } = setup('merge');
    const repository = memoryRepository();
    await repository.update('user:alice', (document) =>
      reconcileCart(document, [cartLine('shirt-m', 3), cartLine('other', 1)]),
    );
    let view: CartView;
    const controller = new CartController(
      repository,
      (next) => {
        view = next;
      },
      {
        read: async () => [],
        write: async () => assert.fail('Resume must not upload cart changes'),
      },
      () => false,
    );
    t.after(() => controller.dispose());
    await controller.activate('guest', false);
    await controller.command({ type: 'add', line: cartLine('shirt-m', 2) });
    await controller.recordCheckout(attempt.orderToken!, controller.checkoutSnapshot());
    const reviewed = await loadOriginalCheckout(attempt, {
      request: async () => Response.json({ checkout }),
    });
    await controller.activate('user:alice', true);
    useAuthStore.setState({ isAuthenticated: true, accountOwnerId: 'alice' });
    const before = structuredClone(view!.variants);
    const requests: string[] = [];
    const provider = await resumeOriginalPayPalOrder(reviewed, attempt, {
      request: async (url, init) => {
        requests.push(`${init?.method ?? 'GET'} ${url}`);
        return Response.json(
          init?.method !== 'POST'
            ? { checkout }
            : String(url).endsWith('/resume')
              ? { ok: true, reviewKey: checkout.reviewKey, paypalOrderId: checkout.paypalOrderId }
              : { ok: true },
        );
      },
    });
    assert.equal(provider, attempt.paypalOrderId);
    assert.deepEqual(view!.variants, before);
    assert.equal(view!.variants.find((line) => line.variantId === 'shirt-m')?.quantity, 5);
    assert.deepEqual(requests, [
      'POST /next-api/shop/checkout/claim',
      `GET /next-api/shop/checkout/${attempt.orderToken}/resume`,
      `POST /next-api/shop/checkout/${attempt.orderToken}/resume`,
    ]);
    assert.equal(usePayPalIntentStore.getState().checkoutAttempt?.attemptId, attempt.attemptId);
    await controller.command({ type: 'add', line: cartLine('shirt-m', 1) });
    await controller.consumePurchase(attempt.orderToken!, [{ variantId: 'shirt-m', quantity: 2 }]);
    assert.equal(view!.variants.find((line) => line.variantId === 'shirt-m')?.quantity, 4);
    assert.equal(view!.variants.find((line) => line.variantId === 'other')?.quantity, 1);
    await controller.consumePurchase(attempt.orderToken!, [{ variantId: 'shirt-m', quantity: 2 }]);
    assert.equal(view!.variants.find((line) => line.variantId === 'shirt-m')?.quantity, 4);
  });

  test('payment creation rechecks the saved review and rejects changed or malformed original orders', async () => {
    const { attempt, checkout } = setup('changed');
    for (const changed of [
      { ...checkout, reviewKey: 'different-hash' },
      { ...checkout, paypalOrderId: 'different-provider' },
      { ...checkout, quote: { ...checkout.quote, total: null } },
      { ...checkout, lines: [] },
      { ...checkout, lines: [null] },
      { ...checkout, lines: [{ ...checkout.lines[0], unitAmount: 25 }] },
    ]) {
      await assert.rejects(
        resumeOriginalPayPalOrder(checkout, attempt, {
          request: async () => Response.json({ checkout: changed }),
        }),
      );
    }
  });

  test('approval and late account changes cannot reopen an original payment', async () => {
    for (const scenario of ['approved', 'account-switch']) {
      const { attempt, checkout } = setup(scenario);
      const gate = deferred<Response>();
      const work = loadOriginalCheckout(attempt, { request: async () => gate.promise });
      await new Promise(setImmediate);
      if (scenario === 'approved') setCheckoutAttemptStage(attempt, 'paypal_approved');
      else useAuthStore.setState({ isAuthenticated: true, accountOwnerId: 'someone-else' });
      gate.resolve(Response.json({ checkout }));
      await assert.rejects(work, /changed|already needs checking/);
    }
  });

  test('a stalled preview preserves the bound order and permits a fresh read', async () => {
    const { attempt, checkout } = setup('preview-timeout');
    const late = deferred<Response>();
    await assert.rejects(
      loadOriginalCheckout(attempt, { request: async () => late.promise, timeoutMs: 5 }),
      { message: 'We couldn’t load your purchase review. Please try again.' },
    );
    assert.equal(captureCheckoutAttempt()?.paypalOrderId, attempt.paypalOrderId);
    assert.equal(
      (await loadOriginalCheckout(attempt, { request: async () => Response.json({ checkout }) }))
        .reviewKey,
      checkout.reviewKey,
    );
    late.resolve(Response.json({ checkout: { ...checkout, paypalOrderId: 'obsolete' } }));
  });

  test('temporary review-read failures preserve the purchase and allow a read-only retry', async (t) => {
    for (const failure of ['network', 'body', 408, 429, 500, 503] as const) {
      await t.test(String(failure), async () => {
        const { attempt, checkout } = setup(`review-read-${failure}`);
        const calls: string[] = [];
        let fail = true;
        const request: typeof fetch = async (url, init) => {
          calls.push(`${init?.method ?? 'GET'} ${url}`);
          assert.equal(init?.method, undefined, 'Review reads must never submit payment');
          if (!fail) return Response.json({ checkout });
          if (failure === 'network') throw new TypeError('Synthetic connection failure');
          if (failure === 'body')
            return new Response(
              new ReadableStream({
                start: (controller) => controller.error(new TypeError('Read failed')),
              }),
            );
          return Response.json({ code: 'CHECKOUT_UNAVAILABLE' }, { status: failure });
        };
        await assert.rejects(loadOriginalCheckout(attempt, { request }), {
          message: 'We couldn’t load your purchase review. Please try again.',
        });
        assert.deepEqual(captureCheckoutAttempt(), attempt);
        fail = false;
        assert.deepEqual(await loadOriginalCheckout(attempt, { request }), checkout);
        assert.deepEqual(calls, [
          `GET /next-api/shop/checkout/${attempt.orderToken}/resume`,
          `GET /next-api/shop/checkout/${attempt.orderToken}/resume`,
        ]);
      });
    }
  });

  test('review-read access and payment-state failures keep their distinct guidance', async (t) => {
    for (const status of [401, 403, 404, 409]) {
      await t.test(String(status), async () => {
        const { attempt } = setup(`review-access-${status}`);
        await assert.rejects(
          loadOriginalCheckout(attempt, {
            request: async () => Response.json({ code: 'CHECKOUT_ACCESS_REQUIRED' }, { status }),
          }),
          {
            message:
              status === 401 || status === 403
                ? 'Sign in or verify your email to reopen this checkout.'
                : 'This checkout needs a status check before payment can continue.',
          },
        );
        assert.deepEqual(captureCheckoutAttempt(), attempt);
      });
    }
  });

  test('a failed review read after account change preserves the ownership warning', async () => {
    const { attempt } = setup('review-read-owner-change');
    const late = deferred();
    const work = loadOriginalCheckout(attempt, {
      request: async () => {
        await late.promise;
        throw new TypeError('Synthetic connection failure');
      },
    });
    await new Promise(setImmediate);
    useAuthStore.setState({ isAuthenticated: true, accountOwnerId: 'another-account' });
    late.resolve();
    await assert.rejects(work, /This checkout changed/);
  });

  test('a progressed attempt or failed account claim prevents any resume GET', async () => {
    const { attempt } = setup('claim-rejected');
    useAuthStore.setState({ isAuthenticated: true, accountOwnerId: 'alice' });
    let calls = 0;
    await assert.rejects(
      loadOriginalCheckout(attempt, {
        request: async (_url, init) => {
          calls += 1;
          assert.equal(init?.method, 'POST');
          return Response.json({}, { status: 403 });
        },
      }),
      /couldn’t link/,
    );
    assert.equal(calls, 1);
    setCheckoutAttemptStage(attempt, 'capture_checking');
    await assert.rejects(
      loadOriginalCheckout(attempt, {
        request: async () => assert.fail('No request after approval'),
      }),
      /already needs checking/,
    );
  });

  test('reopening payment requires the original review to be saved without creating a new order', async () => {
    const { attempt, checkout } = setup('renewed-review');
    const requests: string[] = [];
    const request: typeof fetch = async (url, init) => {
      requests.push(`${init?.method ?? 'GET'} ${url}`);
      if (init?.method !== 'POST') return Response.json({ checkout });
      assert.deepEqual(JSON.parse(String(init.body)), {
        acknowledged: true,
        reviewKey: checkout.reviewKey,
      });
      return Response.json({
        ok: true,
        reviewKey: checkout.reviewKey,
        paypalOrderId: checkout.paypalOrderId,
      });
    };
    assert.equal(
      await resumeOriginalPayPalOrder(checkout, attempt, { request }),
      checkout.paypalOrderId,
    );
    assert.deepEqual(requests, [
      `GET /next-api/shop/checkout/${attempt.orderToken}/resume`,
      `POST /next-api/shop/checkout/${attempt.orderToken}/resume`,
    ]);
    for (const result of [
      { ok: false },
      { ok: true, reviewKey: 'changed', paypalOrderId: checkout.paypalOrderId },
      { ok: true, reviewKey: checkout.reviewKey, paypalOrderId: 'different-payment' },
    ])
      await assert.rejects(
        resumeOriginalPayPalOrder(checkout, attempt, {
          request: async (_url, init) =>
            Response.json(init?.method === 'POST' ? result : { checkout }),
        }),
        /changed/,
      );
    await assert.rejects(
      resumeOriginalPayPalOrder(checkout, attempt, {
        request: async (_url, init) =>
          init?.method === 'POST'
            ? Response.json({ ok: false }, { status: 409 })
            : Response.json({ checkout }),
      }),
      /couldn’t save your review/,
    );
    for (const outcome of blockedPayPalOutcomes) {
      const calls: string[] = [];
      const beforePayment = {
        orderToken: usePayPalIntentStore.getState().orderToken,
        attempt: captureCheckoutAttempt(),
        active: structuredClone(usePayPalIntentStore.getState().activeCheckout),
      };
      const untouched = [
        useCartStore.getState(),
        useShopCheckoutStore.getState(),
        useDjangoOrderIntentStore.getState(),
      ];
      await assert.rejects(
        resumeOriginalPayPalOrder(checkout, attempt, {
          request: async (url, init) => {
            calls.push(`${init?.method ?? 'GET'} ${url}`);
            return init?.method === 'POST'
              ? Response.json(
                  {
                    code: 'PAYPAL_CHECKOUT_NOT_RESUMABLE',
                    paypalRecoveryState: outcome.state,
                  },
                  { status: outcome.state === 'uncertain' ? 503 : 409 },
                )
              : Response.json({ checkout });
          },
        }),
        { message: outcome.message },
      );
      assert.deepEqual(calls, [
        `GET /next-api/shop/checkout/${attempt.orderToken}/resume`,
        `POST /next-api/shop/checkout/${attempt.orderToken}/resume`,
      ]);
      assert.deepEqual(
        {
          orderToken: usePayPalIntentStore.getState().orderToken,
          attempt: captureCheckoutAttempt(),
          active: usePayPalIntentStore.getState().activeCheckout,
        },
        beforePayment,
      );
      assert.deepEqual(
        [
          useCartStore.getState(),
          useShopCheckoutStore.getState(),
          useDjangoOrderIntentStore.getState(),
        ],
        untouched,
      );
    }
    assert.equal(captureCheckoutAttempt()?.paypalOrderId, checkout.paypalOrderId);
  });

  test('an account change while saving the original review cannot reopen payment', async () => {
    const { attempt, checkout } = setup('review-account-change');
    const gate = deferred<Response>();
    const saving = deferred<void>();
    const work = resumeOriginalPayPalOrder(checkout, attempt, {
      request: async (_url, init) => {
        if (init?.method !== 'POST') return Response.json({ checkout });
        saving.resolve();
        return gate.promise;
      },
    });
    await saving.promise;
    useAuthStore.setState({ isAuthenticated: true, accountOwnerId: 'another-account' });
    gate.resolve(
      Response.json({
        ok: true,
        reviewKey: checkout.reviewKey,
        paypalOrderId: checkout.paypalOrderId,
      }),
    );
    await assert.rejects(work, /changed/);
  });
});

describe('read checkout status', () => {
  test('status recovery reads only its original order and preserves access responses', async () => {
    const result = await readCheckoutStatus('original', {
      request: async (url, init) => {
        assert.equal(url, '/next-api/paypal/tx-ledger/payments/original/status');
        assert.equal(init?.cache, 'no-store');
        assert.equal(init?.method, undefined);
        return Response.json({ orderToken: 'original', status: 'captured' });
      },
    });
    assert.equal(result.data?.status, 'captured');
    assert.deepEqual(
      await readCheckoutStatus('original', {
        request: async () => new Response(null, { status: 403 }),
      }),
      { status: 403, data: null },
    );
    await assert.rejects(
      readCheckoutStatus('original', {
        request: async () => Response.json({ orderToken: 'other' }),
      }),
      /mismatch/,
    );
  });

  test('a stalled status body releases recovery controls without changing payment', async () => {
    const body = deferred<unknown>();
    await assert.rejects(
      readCheckoutStatus('original', {
        timeoutMs: 5,
        request: async () => ({ ok: true, status: 200, json: () => body.promise }) as Response,
      }),
      /taking too long/,
    );
    body.resolve({ orderToken: 'original', status: 'captured' });
  });

  test('an explicit recovery check opts in to the read-only PayPal lookup', async () => {
    const result = await readCheckoutStatus('original', {
      verifyPayPal: true,
      request: async (url, init) => {
        assert.equal(url, '/next-api/paypal/tx-ledger/payments/original/status?verifyPayPal=1');
        assert.equal(init?.method, undefined);
        return Response.json({
          orderToken: 'original',
          status: 'intent_created',
          paypalRecoveryState: 'uncertain',
        });
      },
    });
    assert.equal(result.data?.paypalRecoveryState, 'uncertain');
  });
});

describe('restore original checkout', () => {
  useOfflinePaymentStore();
  const originalFetch = globalThis.fetch;
  const originalCheckoutStorage = useShopCheckoutStore.persist.getOptions().storage;
  const originalIntentStorage = useDjangoOrderIntentStore.persist.getOptions().storage;

  before(() => {
    useShopCheckoutStore.persist.setOptions({ storage: emptyStorage });
    useDjangoOrderIntentStore.persist.setOptions({ storage: emptyStorage });
    globalThis.fetch = async () => assert.fail('Restoration tests cannot make live requests');
  });
  after(() => {
    globalThis.fetch = originalFetch;
    useShopCheckoutStore.persist.setOptions({ storage: originalCheckoutStorage });
    useDjangoOrderIntentStore.persist.setOptions({ storage: originalIntentStorage });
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
          {
            message:
              status === 403
                ? 'Sign in to the account that owns this checkout to continue.'
                : paypalRecoveryCopy.uncertain,
          },
        );
        assert.equal(calls.length, 1);
        assert.deepEqual(savedPaymentState(), beforePayment);
        assert.deepEqual(otherCheckoutState(), untouched);
      });
    }
    const unsafe: Array<{ evidence: Record<string, unknown>; message: string }> = [
      ...['pending', 'authorized', 'captured', 'completed'].map((status) => ({
        evidence: { status },
        message: paypalRecoveryCopy.progressed,
      })),
      ...blockedPayPalOutcomes.map(({ state, message }) => ({
        evidence: { paypalRecoveryState: state },
        message,
      })),
      { evidence: { paymentProgressed: true }, message: paypalRecoveryCopy.progressed },
      { evidence: { paymentProgressed: undefined }, message: paypalRecoveryCopy.uncertain },
      {
        evidence: { cartPurchase: { orderId: 'fixture-purchase', lines: [] } },
        message: paypalRecoveryCopy.progressed,
      },
      { evidence: { paidAmountLabel: '34.00 USD' }, message: paypalRecoveryCopy.progressed },
      { evidence: { orderToken: 'another-order' }, message: paypalRecoveryCopy.uncertain },
      ...[
        { status: 'captured' },
        { paymentProgressed: true },
        { cartPurchase: { orderId: 'fixture-purchase', lines: [] } },
        { paidAmountLabel: '34.00 USD' },
      ].map((paidEvidence) => ({
        evidence: { paypalRecoveryState: 'closed_unpaid', ...paidEvidence },
        message: paypalRecoveryCopy.progressed,
      })),
      {
        evidence: { paypalRecoveryState: 'closed_unpaid', paymentProgressed: undefined },
        message: paypalRecoveryCopy.uncertain,
      },
    ];
    for (const { evidence, message } of unsafe) {
      const label = Object.entries(evidence)
        .map(([key, value]) => `${key}=${value === undefined ? 'missing' : JSON.stringify(value)}`)
        .join(', ');
      await t.test(label, async () => {
        const checkout = setup('unsafe-status');
        const beforePayment = savedPaymentState();
        const untouched = otherCheckoutState();
        const calls: string[] = [];
        await assert.rejects(
          restoreOriginalCheckout(checkout.orderToken, {
            request: fixtureRequest(checkout, calls, () =>
              Response.json({ ...resumableStatus(checkout), ...evidence }),
            ),
          }),
          { message },
        );
        assert.equal(calls.length, 1);
        assert.deepEqual(savedPaymentState(), beforePayment);
        assert.deepEqual(otherCheckoutState(), untouched);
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
});
