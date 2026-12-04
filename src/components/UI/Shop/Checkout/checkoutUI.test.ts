import assert from 'node:assert/strict';
import test, { describe } from 'node:test';
import {
  billingAddressFromDelivery,
  checkoutBillingAddressSchema,
  checkoutDeliveryAddressSchema,
} from './checkoutAddress';
import { CART_KEY_FIXTURE, MemoryLegacyStorage } from '@/lib/cart/test-support';
import { useShopCheckoutStore } from '@/stores/shop_stores/checkoutStore';
import { flushCheckoutStorage } from '@/stores/shop_stores/checkoutStore/storage';
import {
  getCheckoutAccountEmail,
  getCheckoutValuesFromStore,
  saveBasicCheckoutInfoToStore,
  toDjangoOrderIntentPayload,
} from './UserCheckoutSummary/basicCheckoutInfoHelpers';
import type { CartVariant } from '@/lib/cart/types';
import type { OrderPreviewTotals } from '@/lib/shop/checkout/orderMoney';
import type { CheckoutReviewLine } from '@/lib/shop/checkout/checkoutReviewTypes';
import {
  checkoutReviewIdentity,
  createCheckoutReview,
  createCheckoutInput,
  checkoutInputIdentity,
  hasDifferentBoundCheckout,
} from './checkoutReview';
import { applyCheckoutSetupFailure, readCheckoutSetupFailure } from './checkoutSetupFailure';
import {
  createPaidOrderReviewFence,
  getPaidOrderReviewKey,
  getRecoveryDraftIdentity,
  isReviewedPaidAttempt,
} from './UserCheckoutSummary/paidCheckoutRecoveryReview';
import { spawnSync } from 'node:child_process';
import { build } from 'esbuild';

function runCheckoutFixture(script: string, success: RegExp, timezone?: string) {
  const run = spawnSync(process.execPath, [], {
    cwd: process.cwd(),
    input: script,
    encoding: 'utf8',
    env: timezone ? { ...process.env, TZ: timezone } : process.env,
    timeout: 15_000,
    maxBuffer: 100_000,
  });
  assert.equal(run.status, 0, [run.error?.message, run.stdout, run.stderr].join('\n'));
  assert.match(run.stdout, success);
}

describe('Delivery address', () => {
  const address = {
    addressLine1: ' 12 Example Street ',
    addressLine2: '  Apt 4 ',
    adminArea1: ' CA ',
    adminArea2: ' Los Angeles ',
    postalCode: ' 90001 ',
  };

  test('delivery validation trims address text and rejects blank required fields', () => {
    assert.deepEqual(checkoutDeliveryAddressSchema.parse(address), {
      addressLine1: '12 Example Street',
      addressLine2: 'Apt 4',
      adminArea1: 'CA',
      adminArea2: 'Los Angeles',
      postalCode: '90001',
    });
    for (const field of ['addressLine1', 'adminArea1', 'adminArea2', 'postalCode']) {
      const result = checkoutDeliveryAddressSchema.safeParse({ ...address, [field]: '   ' });
      assert.equal(result.success, false, `${field} cannot contain only spaces`);
    }
  });

  test('same-as-delivery billing uses the current address and a normalized ISO2 country', () => {
    const billing = billingAddressFromDelivery(
      {
        shipping_address_line_1: address.addressLine1,
        shipping_address_line_2: address.addressLine2,
        shipping_city: address.adminArea2,
        shipping_state: address.adminArea1,
        shipping_country: 'USA',
        zip_code: address.postalCode,
      },
      'us',
    );
    const parsed = checkoutBillingAddressSchema.parse(billing);
    assert.equal(parsed.addressLine1, '12 Example Street');
    assert.equal(parsed.countryCode, 'US');
    assert.equal(parsed.postalCode, '90001');
    assert.equal(
      checkoutBillingAddressSchema.safeParse({ ...billing, countryCode: 'USA' }).success,
      false,
    );
  });
});

describe('Customer details', () => {
  const accountDefault = {
    accountEmail: 'new-account@example.test',
    emailIsCustom: false,
    emailIsDirty: false,
    hasExistingOrder: false,
  };

  test('an untouched draft can use the current account email even with a saved delivery address', (t) => {
    const before = useShopCheckoutStore.getState();
    t.after(() => useShopCheckoutStore.setState(before));
    useShopCheckoutStore.setState({ email: 'old-account@example.test', emailIsCustom: false });
    const draft = { ...getCheckoutValuesFromStore(), addressLine1: 'Test Street' };
    saveBasicCheckoutInfoToStore(draft, false);
    const saved = useShopCheckoutStore.getState();

    assert.equal(
      getCheckoutAccountEmail({ ...accountDefault, emailIsCustom: saved.emailIsCustom }),
      accountDefault.accountEmail,
    );
    assert.equal(saved.delivery_address.shipping_address_line_1, draft.addressLine1);
  });

  test('does not replace an edited field or the email for an existing order', () => {
    assert.equal(getCheckoutAccountEmail({ ...accountDefault, emailIsDirty: true }), null);
    assert.equal(getCheckoutAccountEmail({ ...accountDefault, hasExistingOrder: true }), null);
    assert.equal(getCheckoutAccountEmail({ ...accountDefault, accountEmail: null }), null);
  });

  test('an explicitly entered guest email survives sign-in and draft saves', (t) => {
    const before = useShopCheckoutStore.getState();
    t.after(() => useShopCheckoutStore.setState(before));
    before.resetCheckoutToInitial();
    const draft = { ...getCheckoutValuesFromStore(), email: 'recipient@example.test' };
    saveBasicCheckoutInfoToStore(draft, true);
    saveBasicCheckoutInfoToStore(draft, false);
    const saved = useShopCheckoutStore.getState();

    assert.equal(saved.email, draft.email);
    assert.equal(
      getCheckoutAccountEmail({ ...accountDefault, emailIsCustom: saved.emailIsCustom }),
      null,
    );
  });

  test('an unsubmitted custom email survives a reload separately from the saved checkout email', async (t) => {
    t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) => {
      assert.equal(input, '/next-api/runtime-config');
      return Response.json({
        siteUrl: 'https://codexchristi.org',
        shopSiteUrl: 'https://codexchristi.shop',
        paymentMode: 'sandbox',
        paymentClientId: 'sandbox-fixture',
        cartKey: CART_KEY_FIXTURE,
        analyticsOrgToken: null,
        analyticsShopToken: null,
      });
    });
    const before = useShopCheckoutStore.getState();
    const storage = new MemoryLegacyStorage();
    const previousWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: { localStorage: storage },
    });
    t.after(async () => {
      try {
        useShopCheckoutStore.setState(before);
        await flushCheckoutStorage('checkout-storage');
      } finally {
        if (previousWindow) Object.defineProperty(globalThis, 'window', previousWindow);
        else Reflect.deleteProperty(globalThis, 'window');
      }
    });

    before.resetCheckoutToInitial();
    useShopCheckoutStore.setState({ email: accountDefault.accountEmail });
    before.setDraftEmail('  recipient@example.test  ');
    await flushCheckoutStorage('checkout-storage');
    const stored = storage.getItem('checkout-storage:v2');
    assert.ok(stored);

    before.resetCheckoutToInitial();
    await flushCheckoutStorage('checkout-storage');
    storage.setItem('checkout-storage:v2', stored);
    await useShopCheckoutStore.persist.rehydrate();

    const reopened = useShopCheckoutStore.getState();
    assert.equal(reopened.email, accountDefault.accountEmail);
    assert.equal(reopened.draftEmail, 'recipient@example.test');
    const values = getCheckoutValuesFromStore();
    assert.equal(values.email, reopened.draftEmail);

    // A restored input is pristine. Submitting it still records the explicit choice.
    saveBasicCheckoutInfoToStore(values, false);
    const submitted = useShopCheckoutStore.getState();
    assert.equal(submitted.email, 'recipient@example.test');
    assert.equal(submitted.emailIsCustom, true);
    assert.equal(submitted.draftEmail, null);
  });

  test('clearing, invalidating, or reverting the email edit removes the pending draft', (t) => {
    const before = useShopCheckoutStore.getState();
    t.after(() => useShopCheckoutStore.setState(before));
    useShopCheckoutStore.setState({ email: accountDefault.accountEmail, draftEmail: null });

    for (const value of ['', 'incomplete@', accountDefault.accountEmail.toUpperCase()]) {
      before.setDraftEmail('recipient@example.test');
      assert.equal(getCheckoutValuesFromStore().email, 'recipient@example.test');
      before.setDraftEmail(value);
      assert.equal(useShopCheckoutStore.getState().draftEmail, null);
      assert.equal(getCheckoutValuesFromStore().email, accountDefault.accountEmail);
    }
  });

  test('checkout loads old U.S. state names and saves only their postal code', (t) => {
    const before = useShopCheckoutStore.getState();
    t.after(() => useShopCheckoutStore.setState(before));
    before.resetCheckoutToInitial();
    for (const state of ['California', 'ca', ' CA ']) {
      useShopCheckoutStore.setState({
        delivery_address: {
          ...before.delivery_address,
          shipping_country: 'USA',
          shipping_state: state,
        },
      });
      const draft = getCheckoutValuesFromStore('USA');
      assert.equal(draft.adminArea1, 'CA');
      saveBasicCheckoutInfoToStore({ ...draft, adminArea1: 'California' }, false);
      assert.equal(useShopCheckoutStore.getState().delivery_address.shipping_state, 'CA');
      assert.equal(toDjangoOrderIntentPayload({ ...draft, adminArea1: 'California' }).state, 'CA');
    }
  });

  test('a country override clears the old state while non-U.S. drafts keep free text', (t) => {
    const before = useShopCheckoutStore.getState();
    t.after(() => useShopCheckoutStore.setState(before));
    useShopCheckoutStore.setState({
      delivery_address: {
        ...before.delivery_address,
        shipping_country: 'USA',
        shipping_state: 'CA',
      },
    });
    assert.equal(getCheckoutValuesFromStore('CAN').adminArea1, '');
    useShopCheckoutStore.setState({
      delivery_address: {
        ...before.delivery_address,
        shipping_country: 'NGA',
        shipping_state: 'Lagos',
      },
    });
    const draft = getCheckoutValuesFromStore('NGA');
    assert.equal(draft.adminArea1, 'Lagos');
    assert.equal(toDjangoOrderIntentPayload(draft).state, 'Lagos');
    saveBasicCheckoutInfoToStore(draft, false);
    assert.equal(useShopCheckoutStore.getState().delivery_address.shipping_state, 'Lagos');
    assert.equal(getCheckoutValuesFromStore('USA').adminArea1, '');
  });
});

describe('Final order review', () => {
  const line = (variantId: string, quantity = 1): CartVariant => ({
    variantId,
    quantity,
    title: 'Hoodie',
    slug: 'hoodie',
    itemDetail: {
      _id: variantId,
      image_uris: [],
      retail_price: 20,
      is_default: false,
      title: 'Hoodie',
      product: 'product-a',
      options: [],
    },
  });
  const checkout = {
    first_name: 'Example',
    last_name: 'Customer',
    email: 'customer@example.test',
    delivery_address: {
      shipping_address_line_1: '12 Example Street',
      shipping_address_line_2: '',
      shipping_city: 'Los Angeles',
      shipping_state: 'CA',
      shipping_country: 'USA',
      zip_code: '90001',
    },
  };
  const prices: OrderPreviewTotals = {
    currency: 'USD',
    multiplier: 1,
    retailPriceTotalNum: 20,
    shippingPriceNum: 5,
    totalPriceNum: 25,
    linePricesByVariantId: { a: { unitPriceNum: 20, lineTotalNum: 20 } },
  };

  const reviewLine = (variantId: string, quantity = 1): CheckoutReviewLine => ({
    productId: 'product-a',
    variantId,
    title: 'Verified hoodie',
    selectedOptions: [
      { name: 'Size', value: 'M' },
      { name: 'Label', value: 'Grace design' },
    ],
    quantity,
    unitAmount: '20.00',
    lineAmount: (20 * quantity).toFixed(2),
  });

  function identity(
    cart: CartVariant[],
    contact = checkout,
    totals = prices,
    reviewLines = cart.map(({ variantId, quantity }) => reviewLine(variantId, quantity)),
    itemsHash = 'trusted-items-hash',
  ) {
    return checkoutReviewIdentity(cart, contact, totals, reviewLines, itemsHash);
  }

  test('review acknowledgment changes with quantities, variants, customer, delivery, or quote', () => {
    const reviewed = identity([line('a')]);
    const changed = [
      identity([line('a', 2)]),
      identity([line('b')]),
      identity([line('a')], { ...checkout, email: 'different@example.test' }),
      identity(
        [line('a')],
        {
          ...checkout,
          delivery_address: {
            ...checkout.delivery_address,
            shipping_address_line_1: '99 Different Street',
          },
        },
        prices,
      ),
      identity([line('a')], checkout, {
        ...prices,
        shippingPriceNum: 8,
        totalPriceNum: 28,
      }),
      identity([line('a')], checkout, { ...prices, currency: 'CAD' }),
    ];
    assert.ok(changed.every((identity) => identity !== reviewed));
  });

  test('row order alone does not invalidate an unchanged reviewed purchase', () => {
    assert.equal(identity([line('a'), line('b')]), identity([line('b'), line('a')]));
  });

  test('review acknowledgment changes for every rendered item fact even when totals stay equal', () => {
    const original = reviewLine('a');
    const reviewed = identity([line('a')], checkout, prices, [original]);
    for (const changed of [
      { ...original, title: 'Updated product title' },
      { ...original, productId: 'different-product' },
      { ...original, quantity: 2 },
      { ...original, unitAmount: '21.00' },
      { ...original, lineAmount: '21.00' },
      {
        ...original,
        selectedOptions: [
          { name: 'Size', value: 'L' },
          { name: 'Label', value: 'Grace design' },
        ],
      },
      {
        ...original,
        selectedOptions: [
          { name: 'Size', value: 'M' },
          { name: 'Design', value: 'New artwork' },
        ],
      },
    ]) {
      assert.notEqual(identity([line('a')], checkout, prices, [changed]), reviewed);
    }
    assert.notEqual(
      identity([line('a')], checkout, prices, [original], 'renewed-items-hash'),
      reviewed,
    );
    const changedProduct = line('a');
    changedProduct.itemDetail.product = 'different-product';
    assert.notEqual(identity([changedProduct], checkout, prices, [original]), reviewed);
  });

  test('option order alone does not invalidate the same reviewed selection', () => {
    const original = reviewLine('a');
    assert.equal(
      identity([line('a')], checkout, prices, [original]),
      identity([line('a')], checkout, prices, [
        { ...original, selectedOptions: [...original.selectedOptions].reverse() },
      ]),
    );
  });

  test('review sends the displayed server totals without using cached product prices', () => {
    const review = createCheckoutReview({
      ...prices,
      currency: 'JPY',
      retailPriceTotalNum: 3000,
      shippingPriceNum: 500,
      totalPriceNum: 3500,
    });
    assert.deepEqual(review, {
      acknowledged: true,
      quote: { currency: 'JPY', subtotal: 3000, shipping: 500, total: 3500 },
    });
  });

  test('new review requests carry the trusted item hash while original reviews remain compatible', () => {
    assert.equal(
      createCheckoutReview(prices, 'trusted-items-hash').itemsHash,
      'trusted-items-hash',
    );
    assert.equal('itemsHash' in createCheckoutReview(prices), false);
    assert.notEqual(
      checkoutInputIdentity(
        createCheckoutInput([line('a')], checkout, 'verified-intent'),
        createCheckoutReview(prices, 'first-hash'),
      ),
      checkoutInputIdentity(
        createCheckoutInput([line('a')], checkout, 'verified-intent'),
        createCheckoutReview(prices, 'changed-hash'),
      ),
    );
  });

  test('a guest checkout remains bound when sign-in merges extra cart quantities', () => {
    const review = createCheckoutReview(prices);
    const originalKey = checkoutInputIdentity(
      createCheckoutInput([line('a')], checkout, 'verified-intent'),
      review,
    );
    const attempt = {
      attemptId: 'original-attempt',
      inputKey: originalKey,
      orderToken: 'possibly-paid-order',
    };
    const mergedKey = checkoutInputIdentity(
      createCheckoutInput([line('a', 3)], checkout, 'verified-intent'),
      review,
    );
    assert.equal(hasDifferentBoundCheckout(attempt, originalKey), false);
    assert.equal(hasDifferentBoundCheckout(attempt, mergedKey), true);
    assert.equal(
      hasDifferentBoundCheckout({ attemptId: 'unbound', inputKey: originalKey }, mergedKey),
      false,
    );
    assert.equal(attempt.orderToken, 'possibly-paid-order');
  });
});

describe('Checkout setup errors', () => {
  function handle(payload: unknown) {
    const events: string[] = [];
    const failure = readCheckoutSetupFailure(payload);
    applyCheckoutSetupFailure(failure, {
      showMessage: () => events.push('message'),
      resetReview: () => events.push('clear-acknowledgment'),
      refreshQuote: () => events.push('refresh-current-quote'),
      verifyDetails: () => events.push('return-to-contact-verification'),
    });
    return { events, failure };
  }

  test('top-level changed-price validation resets acknowledgment and refreshes the reviewed quote', () => {
    const { events, failure } = handle({
      ok: false,
      code: 'CHECKOUT_REVIEW_CHANGED',
      message: 'Internal canonical snapshot details',
    });
    assert.deepEqual(events, ['message', 'clear-acknowledgment', 'refresh-current-quote']);
    assert.match(failure.message, /Check the updated total/);
    assert.doesNotMatch(failure.message, /canonical snapshot/);
  });

  test('a checkout pause leaves the cart and review intact', () => {
    const { events, failure } = handle({ ok: false, code: 'CHECKOUT_PAUSED' });
    assert.deepEqual(events, ['message']);
    assert.match(failure.message, /New checkouts are paused/u);
  });

  test('both route envelopes return expired verification to contact without retrying payment', () => {
    for (const payload of [
      { ok: false, code: 'CHECKOUT_EMAIL_VERIFICATION_REQUIRED' },
      { error: { code: 'CHECKOUT_EMAIL_VERIFICATION_REQUIRED' } },
    ]) {
      assert.deepEqual(handle(payload).events, [
        'message',
        'clear-acknowledgment',
        'return-to-contact-verification',
      ]);
    }
  });

  test('unknown and malformed failures keep details and display a retry message', () => {
    for (const payload of [null, { error: 'Unavailable' }, { message: 'SECRET_INTERNAL_DETAIL' }]) {
      const { events, failure } = handle(payload);
      assert.deepEqual(events, ['message']);
      assert.match(failure.message, /details are still here/);
      assert.doesNotMatch(failure.message, /SECRET/);
    }
  });

  test('a saved PayPal checkout failure only shows guidance for the confirmed outcome', () => {
    for (const [state, message] of [
      ['closed_unpaid', /closed this order without a payment/],
      ['progressed', /needs review.*original order status/],
      ['uncertain', /couldn’t confirm.*Check again/],
      [undefined, /couldn’t confirm.*Check again/],
      ['unexpected', /couldn’t confirm.*Check again/],
    ] as const) {
      const { events, failure } = handle({
        code: 'PAYPAL_CHECKOUT_NOT_RESUMABLE',
        paypalRecoveryState: state,
        message: 'SECRET_INTERNAL_DETAIL',
      });
      assert.deepEqual(events, ['message']);
      assert.match(failure.message, message);
      assert.doesNotMatch(failure.message, /SECRET/);
    }
  });

  test('a PayPal address difference clears review without starting another quote or payment', () => {
    const { events, failure } = handle({
      error: { code: 'PAYPAL_REVIEW_ADDRESS_CHANGED', message: 'SECRET_ADDRESS' },
    });
    assert.deepEqual(events, ['message', 'clear-acknowledgment']);
    assert.match(failure.message, /different delivery address/);
    assert.doesNotMatch(failure.message, /SECRET/);
  });

  test('missing saved review asks for fresh confirmation without retrying payment', () => {
    const { events, failure } = handle({ error: { code: 'CHECKOUT_REVIEW_REQUIRED' } });
    assert.deepEqual(events, ['message', 'clear-acknowledgment']);
    assert.match(failure.message, /Review and confirm this purchase/);
  });
});

describe('Reviewing an earlier purchase', () => {
  const draft = {
    firstname: 'Checkout',
    lastname: 'Customer',
    email: 'customer@example.test',
    country: 'USA',
    addressLine1: '123 Test Street',
    addressLine2: '',
    adminArea1: 'CA',
    adminArea2: 'San Jose',
    postalCode: '95131',
  };

  test('a separate-purchase acknowledgement is tied to the current draft, account and paid orders', () => {
    const scope = getRecoveryDraftIdentity(draft);
    const orders = [{ orderToken: 'paid-1' }, { orderToken: 'paid-2' }];
    const acknowledged = getPaidOrderReviewKey(`owner-1:${scope}`, orders);
    assert.equal(acknowledged, getPaidOrderReviewKey(`owner-1:${scope}`, orders.toReversed()));
    assert.equal(
      scope,
      getRecoveryDraftIdentity({ ...draft, email: ' CUSTOMER@EXAMPLE.TEST ', country: 'usa' }),
    );
    for (const changed of [
      { ...draft, email: 'other@example.test' },
      { ...draft, addressLine1: '456 Other Street' },
      { ...draft, postalCode: '95132' },
    ])
      assert.notEqual(
        acknowledged,
        getPaidOrderReviewKey(`owner-1:${getRecoveryDraftIdentity(changed)}`, orders),
      );
    assert.notEqual(acknowledged, getPaidOrderReviewKey(`owner-2:${scope}`, orders));
    assert.notEqual(
      acknowledged,
      getPaidOrderReviewKey(`owner-1:${scope}`, [...orders, { orderToken: 'paid-3' }]),
    );
  });

  test('a closed or replaced review cannot publish a late order summary', () => {
    const controller = new AbortController();
    const current = createPaidOrderReviewFence(() => 'same checkout', controller.signal);
    assert.equal(current(), true);
    controller.abort();
    assert.equal(current(), false);
  });

  test('account, cart, or contact changes invalidate an in-flight review', () => {
    for (const next of ['another account', 'different cart', 'changed contact details']) {
      let scope = 'original checkout';
      const current = createPaidOrderReviewFence(() => scope, new AbortController().signal);
      scope = next;
      assert.equal(current(), false);
    }
  });

  test('reviewing one paid order never authorizes clearing an unrelated PayPal attempt', () => {
    const paid = [{ orderToken: 'already-paid' }];
    assert.equal(isReviewedPaidAttempt({ orderToken: 'already-paid' }, paid), true);
    assert.equal(isReviewedPaidAttempt({ orderToken: 'still-confirming' }, paid), false);
    assert.equal(isReviewedPaidAttempt({ orderToken: 'not-yet-approved' }, paid), false);
    assert.equal(isReviewedPaidAttempt({}, paid), false);
    assert.equal(isReviewedPaidAttempt(null, paid), false);
  });
});

describe('Email verification dialog', () => {
  test('checkout verification closes before review, preserves the drawer, and rejects stale completions', async () => {
    const result = await build({
      stdin: {
        resolveDir: process.cwd(),
        loader: 'tsx',
        contents: `
        import assert from 'node:assert/strict';
        import { JSDOM } from 'jsdom';
        import React, { act } from 'react';
        import { DjangoOrderIntentOtpController } from './src/components/UI/Shop/Checkout/UserCheckoutSummary/DjangoOrderIntentOtpController';

        async function verifyDialog() {
          globalThis.fetch = async () => assert.fail('Verification view tests cannot call a provider');
          const dom = new JSDOM('<!doctype html><html><body><div id="app"></div></body></html>', { url: 'https://checkout.example.test' });
          globalThis.window = dom.window;
          globalThis.document = dom.window.document;
          globalThis.HTMLElement = dom.window.HTMLElement;
          globalThis.IS_REACT_ACT_ENVIRONMENT = true;
          const { createRoot } = require('react-dom/client');
          const root = createRoot(document.getElementById('app'));
          const deferred = () => { let resolve; const promise = new Promise(yes => { resolve = yes; }); return { promise, resolve }; };
          const verified = { data: { otp_status: 'verified', order_id: 'fixture-order' } };
          const events = [];
          const codes = [];
          let verification = async () => undefined;
          let resend = async () => {};
          let review = Promise.resolve();

          function Harness() {
            const [open, setOpen] = React.useState(true);
            const [verifying, setVerifying] = React.useState(false);
            const [resending, setResending] = React.useState(false);
            const [step, setStep] = React.useState('Contact');
            const currentOpen = React.useRef(open);
            const changeOpen = (next) => { currentOpen.current = next; events.push(next ? 'open' : 'close'); setOpen(next); };
            return <>
              <p data-step>{step}</p>
              <button data-open onClick={() => changeOpen(true)}>Open verification</button>
              <DjangoOrderIntentOtpController
                isOpen={open}
                email="customer@example.test"
                onOpenChange={changeOpen}
                proceedToPaymentTrigger={async () => {
                  assert.equal(currentOpen.current, false, 'OTP must close before Review is presented');
                  events.push('review');
                  setStep('Review');
                  await review;
                }}
                djangoOrderIntentEmailVerification={{
                  djangoOrderIntentResp: { data: { order_id: 'fixture-order' } },
                  isVerifying: verifying,
                  isResending: resending,
                  isDjangoOrderIntentLoading: false,
                  triggerVerifyDjangoOrderIntentOTP: async ({ otp }) => {
                    codes.push(otp);
                    setVerifying(true);
                    try { return await verification(); }
                    finally { setVerifying(false); }
                  },
                  resendDjangoOrderIntentOTP: async () => {
                    setResending(true);
                    try { await resend(); }
                    finally { setResending(false); }
                  },
                }}
              />
            </>;
          }

          const dialog = () => document.querySelector('[role="dialog"]');
          const input = () => dialog().querySelector('input');
          const verifyButton = () => dialog().querySelector('button[type="submit"]');
          const sendButton = () => [...dialog().querySelectorAll('button')].find(button => /another code/.test(button.textContent));
          const fill = async (code) => act(async () => {
            Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set.call(input(), code);
            input().dispatchEvent(new window.Event('input', { bubbles: true }));
          });
          const submit = () => dialog().querySelector('form').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
          const close = async () => act(async () => dialog().querySelector('[aria-label="Close email verification"]').click());
          const reopen = async () => act(async () => document.querySelector('[data-open]').click());
          await act(async () => root.render(<Harness />));
          const drawer = document.querySelector('[data-drawer-root]');

          // An expired/invalid result stays in the same dialog and can be retried.
          await fill('111111');
          await act(async () => submit());
          assert.equal(dialog().hidden, false);
          assert.equal(document.querySelector('[data-step]').textContent, 'Contact');
          assert.equal(verifyButton().disabled, false);

          const sending = deferred();
          resend = () => sending.promise;
          await act(async () => sendButton().click());
          assert.equal(verifyButton().disabled, true);
          assert.equal(verifyButton().textContent, 'Verify email');
          await act(async () => submit());
          assert.equal(codes.length, 1, 'Resend and verify must not run together');
          await act(async () => sending.resolve());
          assert.equal(verifyButton().disabled, false);

          const checking = deferred();
          const reviewing = deferred();
          verification = () => checking.promise;
          review = reviewing.promise;
          await fill('654321');
          await act(async () => { submit(); submit(); });
          assert.deepEqual(codes, ['111111', '654321'], 'Repeated submits share the active verification');
          await act(async () => checking.resolve(verified));
          assert.equal(document.querySelector('[data-step]').textContent, 'Review');
          assert.equal(dialog().hidden, true, 'OTP must already be closed while Review is pending');
          assert.ok(document.querySelector('[data-drawer-root]') === drawer, 'Closing must not remount the drawer');
          assert.equal(dialog().querySelector('form'), null, 'Closing must not mount a fresh code entry');
          assert.equal(dialog().querySelector('input'), null, 'Closed content must not autofocus a new input');
          assert.notEqual(document.activeElement?.tagName, 'INPUT');
          assert.deepEqual(events.slice(-2), ['close', 'review']);

          // Finishing the earlier continuation cannot close a newly opened code entry.
          await reopen();
          assert.equal(input().value, '', 'Reopening starts with a fresh code entry');
          await fill('222222');
          await act(async () => reviewing.resolve());
          assert.equal(dialog().hidden, false);
          assert.equal(input().value, '222222');
          assert.ok(document.querySelector('[data-drawer-root]') === drawer);

          const late = deferred();
          verification = () => late.promise;
          await act(async () => submit());
          const reviewsBeforeClose = events.filter(event => event === 'review').length;
          await close();
          await reopen();
          await fill('333333');
          await act(async () => late.resolve(verified));
          assert.equal(events.filter(event => event === 'review').length, reviewsBeforeClose);
          assert.equal(dialog().hidden, false);
          assert.equal(input().value, '333333', 'A dismissed verification cannot change the new entry');

          verification = async () => { throw new Error('Synthetic verification failure'); };
          await act(async () => submit());
          assert.match(dialog().querySelector('[role="alert"]').textContent, /couldn’t verify/);
          assert.equal(verifyButton().disabled, false);
          await close();
          await reopen();
          assert.equal(input().value, '');
          assert.equal(dialog().querySelector('[role="alert"]'), null);
          assert.ok(document.querySelector('[data-drawer-root]') === drawer);

          await act(async () => root.unmount());
          dom.window.close();
          console.log('verification dialog regression passed');
        }
        verifyDialog().catch(error => { console.error(error); process.exitCode = 1; });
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
          name: 'verification-view-boundaries',
          setup(builder) {
            builder.onResolve({ filter: /^(react(?:\/.*)?|react-dom(?:\/.*)?)$/ }, (args) => ({
              path: args.path,
              external: true,
            }));
            builder.onResolve({ filter: /^@\/components\/UI\/primitives\/drawer$/ }, () => ({
              path: 'drawer',
              namespace: 'verification-fixture',
            }));
            builder.onResolve({ filter: /(?:loading-toast|error-toast)$|^sonner$/ }, () => ({
              path: 'toast',
              namespace: 'verification-fixture',
            }));
            builder.onLoad({ filter: /^toast$/, namespace: 'verification-fixture' }, () => ({
              contents: 'export default () => 1; export const toast = { dismiss() {} };',
            }));
            builder.onLoad({ filter: /^drawer$/, namespace: 'verification-fixture' }, () => ({
              loader: 'jsx',
              contents: `
              import React from 'react';
              const Context = React.createContext({});
              export function Drawer({ open, onOpenChange, children }) {
                return <Context.Provider value={{ open, onOpenChange }}><div data-drawer-root>{children}</div></Context.Provider>;
              }
              export const DrawerOverlay = () => null;
              // Keep closed content mounted, as an exit transition may do.
              export function DrawerContent({ children }) {
                const { open } = React.useContext(Context);
                return <div role="dialog" hidden={!open}>{children}</div>;
              }
              export const DrawerTitle = props => <h2 {...props} />;
              export const DrawerDescription = props => <p {...props} />;
              export function DrawerClose(props) {
                const { onOpenChange } = React.useContext(Context);
                return <button {...props} onClick={() => onOpenChange(false)} />;
              }
            `,
            }));
          },
        },
      ],
    });
    runCheckoutFixture(result.outputFiles[0].text, /verification dialog regression passed/);
  });
});

describe('Payment review', () => {
  test('the rendered review lists every option and clears payment consent when reviewed facts change', async () => {
    const result = await build({
      stdin: {
        resolveDir: process.cwd(),
        loader: 'tsx',
        contents: `
        import assert from 'node:assert/strict';
        import { JSDOM } from 'jsdom';
        import React, { act } from 'react';
        import { createRoot } from 'react-dom/client';
        import { CheckoutPaymentView, CheckoutPaymentReviewContext } from './src/components/UI/Shop/Checkout/PaymentSection';
        import OriginalCheckoutReview from './src/components/UI/Shop/Checkout/OriginalCheckoutReview';

        async function verifyRenderedReview() {
        globalThis.fetch = async () => assert.fail('Rendered review tests cannot call a provider');
        const dom = new JSDOM('<!doctype html><html><body><div id="app"></div></body></html>', { url: 'https://checkout.example.test' });
        globalThis.window = dom.window;
        globalThis.document = dom.window.document;
        globalThis.HTMLElement = dom.window.HTMLElement;
        globalThis.IS_REACT_ACT_ENVIRONMENT = true;
        const container = document.getElementById('app');
        const root = createRoot(container);
        const customer = { first_name: 'Example', last_name: 'Customer', email: 'customer@example.test', delivery_address: { shipping_address_line_1: '12 Example Street', shipping_address_line_2: 'Apartment 4', shipping_city: 'Los Angeles', shipping_state: 'CA', shipping_country: 'USA', zip_code: '90001' } };
        const item = { productId: 'product-a', variantId: 'variant-a', title: 'Verified hoodie', selectedOptions: [{ name: 'Product', value: 'Hoodie Midweight' }, { name: 'Size', value: 'M' }, { name: 'Color', value: 'Royal Blue' }, { name: 'Label', value: 'Grace design' }], quantity: 2, unitAmount: '20.00', lineAmount: '40.00' };
        const prices = { currency: 'USD', multiplier: 1, retailPriceTotalNum: 40, shippingPriceNum: 10, totalPriceNum: 50, linePricesByVariantId: { 'variant-a': { unitPriceNum: 20, lineTotalNum: 40 } } };
        const details = { finalPricesWithShippingFee: prices, countrySupport: { country: { country_name: 'United States' } }, reviewLines: [item], reviewItemsHash: 'trusted-hash' };
        const cart = [{ variantId: 'variant-a', quantity: 2, title: 'Stale cart title', slug: 'hoodie', itemDetail: { product: 'product-a', options: [] } }];
        const PaymentProbe = () => {
          const context = React.useContext(CheckoutPaymentReviewContext);
          return <><button data-payment-control data-items-hash={context.review?.itemsHash ?? ''}>Sandbox payment</button><button data-payment-failure onClick={() => context.onPaymentError('Review changed', 'CHECKOUT_REVIEW_CHANGED')}>Report setup failure</button></>;
        };
        const base = { cart, checkout: customer, details, canContinue: true, onEdit() {}, onRefreshQuote() {}, onVerificationRequired() {}, renderPayment: () => <PaymentProbe /> };
        const render = async (props = {}) => { await act(async () => root.render(<CheckoutPaymentView {...base} {...props} />)); };
        const acknowledge = async () => { await act(async () => container.querySelector('input[type="checkbox"]').click()); };
        const choosePayment = async () => { await act(async () => container.querySelector('input[value="card"]').click()); };
        await render();
        const text = container.textContent;
        for (const fact of ['Verified hoodie', 'Product:', 'Hoodie Midweight', 'Size:', 'M', 'Color:', 'Royal Blue', 'Label:', 'Grace design', 'Quantity: 2', '12 Example Street', 'Apartment 4', 'customer@example.test', '50.00']) assert.ok(text.includes(fact), fact);
        assert.ok(!text.includes('Stale cart title'));
        const items = container.querySelector('[aria-labelledby="checkout-items-to-review"]');
        assert.ok(items && !items.hidden && !items.closest('[hidden]'));
        assert.ok(items.compareDocumentPosition(container.querySelector('input[type="checkbox"]')) & window.Node.DOCUMENT_POSITION_FOLLOWING);
        await choosePayment();
        assert.equal(container.querySelector('[data-payment-control]'), null);
        await acknowledge();
        assert.ok(container.querySelector('[data-payment-control]'));
        assert.equal(container.querySelector('[data-payment-control]').getAttribute('data-items-hash'), 'trusted-hash');

        for (const change of [
          { title: 'A new design title' },
          { productId: 'different-product' },
          { selectedOptions: [{ name: 'Size', value: 'L' }, { name: 'Design', value: 'Different artwork' }] },
          { quantity: 3 },
        ]) {
          await render({ details: { ...details, reviewLines: [{ ...item, ...change }] } });
          assert.equal(container.querySelector('input[type="checkbox"]').checked, false);
          assert.equal(container.querySelector('[data-payment-control]'), null);
          await acknowledge();
          assert.ok(container.querySelector('[data-payment-control]'));
        }
        await render();
        await acknowledge();
        await render({ details: { ...details, reviewLines: [{ ...item, selectedOptions: [...item.selectedOptions].reverse() }] } });
        assert.equal(container.querySelector('input[type="checkbox"]').checked, true);
        assert.ok(container.querySelector('[data-payment-control]'));
        await act(async () => container.querySelector('[data-payment-failure]').click());
        assert.equal(container.querySelector('input[type="checkbox"]').checked, false);
        assert.equal(container.querySelector('[data-payment-control]'), null);
        await acknowledge();
        assert.ok(container.querySelector('[data-payment-control]'));
        await render({ canContinue: false });
        assert.equal(container.querySelector('input[type="checkbox"]').disabled, true);
        assert.equal(container.querySelector('[data-payment-control]'), null);
        await render({ details: { ...details, reviewLines: [] } });
        assert.equal(container.querySelector('input[type="checkbox"]').disabled, true);
        assert.equal(container.querySelector('[data-payment-control]'), null);
        await render({ details: { ...details, reviewItemsHash: '' } });
        assert.equal(container.querySelector('input[type="checkbox"]').disabled, true);
        assert.equal(container.querySelector('[data-payment-control]'), null);

        const original = { orderToken: 'saved-order', paypalOrderId: 'saved-paypal-order', reviewKey: 'saved-review', customer: { name: 'Saved Customer', email: 'saved@example.test' }, deliveryAddress: customer.delivery_address, countryCode: 'US', quote: { currency: 'USD', subtotal: 40, shipping: 10, total: 50 }, lines: [{ id: 'saved-line', title: 'Saved hoodie', image: null, quantity: 2, options: 'Size: M, Label: Saved design', unitAmount: '20.00', lineAmount: '40.00' }] };
        await act(async () => root.render(<OriginalCheckoutReview checkout={original} onBack={() => {}} renderPayment={base.renderPayment} />));
        await choosePayment();
        await acknowledge();
        assert.ok(container.querySelector('[data-payment-control]'));
        await act(async () => root.render(<OriginalCheckoutReview checkout={{ ...original, reviewKey: 'changed-review' }} onBack={() => {}} renderPayment={base.renderPayment} />));
        assert.equal(container.querySelector('input[type="checkbox"]').checked, false);
        assert.equal(container.querySelector('[data-payment-control]'), null);
        await act(async () => root.unmount());
        dom.window.close();
        console.log('rendered checkout review passed');
        }
        verifyRenderedReview().catch((error) => { console.error(error); process.exitCode = 1; });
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
          name: 'checkout-ui-boundaries',
          setup(builder) {
            builder.onResolve({ filter: /^(react(?:\/.*)?|react-dom(?:\/.*)?)$/ }, (args) => ({
              path: args.path,
              external: true,
            }));
            builder.onResolve({ filter: /^next\/image$/ }, () => ({
              path: 'image',
              namespace: 'ui-boundary',
            }));
            builder.onResolve({ filter: /^next\/dynamic$/ }, () => ({
              path: 'dynamic',
              namespace: 'ui-boundary',
            }));
            builder.onResolve({ filter: /Paypal\/PayPalMainCheckoutComponent$/ }, () => ({
              path: 'payment-provider',
              namespace: 'ui-boundary',
            }));
            builder.onResolve({ filter: /paypal\.png$/ }, () => ({
              path: 'asset',
              namespace: 'ui-boundary',
            }));
            builder.onResolve({ filter: /HelperComponents\/CustomShopLink$/ }, () => ({
              path: 'link',
              namespace: 'ui-boundary',
            }));
            builder.onResolve({ filter: /^\.\/ProductCheckout$/ }, () => ({
              path: 'checkout-context',
              namespace: 'ui-boundary',
            }));
            builder.onResolve({ filter: /^\.\/ServerOrderDetailsComponent$/ }, () => ({
              path: 'details-context',
              namespace: 'ui-boundary',
            }));
            builder.onResolve({ filter: /^@\/stores\/shop_stores\// }, (args) => ({
              path: args.path,
              namespace: 'store-boundary',
            }));
            builder.onLoad({ filter: /.*/, namespace: 'ui-boundary' }, ({ path }) => ({
              loader: 'jsx',
              contents:
                path === 'image'
                  ? "import React from 'react'; export default function Image({src, ...props}) {return <img src={src} {...props} />;}"
                  : path === 'link'
                    ? "import React from 'react'; export default function Link(props) {return <a {...props} />;}"
                    : path === 'dynamic' || path === 'payment-provider'
                      ? 'export default () => () => null;'
                      : path === 'checkout-context'
                        ? "import React from 'react'; export const CheckoutAccordionContext = React.createContext({});"
                        : path === 'details-context'
                          ? "import React from 'react'; export const ServerOrderDetailsContext = React.createContext(null);"
                          : "export default '/paypal.png';",
            }));
            builder.onLoad({ filter: /.*/, namespace: 'store-boundary' }, () => ({
              contents:
                'export const useCartStore = () => null; export const useShopCheckoutStore = () => null; export const useDjangoOrderIntentStore = () => null; export const usePayPalIntentStore = () => null;',
            }));
          },
        },
      ],
    });
    // Use client React in a fresh process; the checkout test suite itself uses react-server.
    runCheckoutFixture(result.outputFiles[0].text, /rendered checkout review passed/);
  });
});

describe('PayPal SDK configuration', () => {
  for (const paymentMode of ['sandbox', 'live'] as const) {
    test(`uses the matching client ID and sends buyer-country only in sandbox (${paymentMode})`, async () => {
      const result = await build({
        stdin: {
          resolveDir: process.cwd(),
          loader: 'tsx',
          contents: `
          const assert = require('node:assert/strict');
          const { JSDOM } = require('jsdom');
          const React = require('react');

          async function verify() {
            // Scripts are neither fetched nor executed by this document.
            const dom = new JSDOM('<!doctype html><div id="app"></div>', { url: 'https://shop.example.test/' });
            globalThis.window = dom.window;
            globalThis.self = dom.window;
            globalThis.document = dom.window.document;
            globalThis.IS_REACT_ACT_ENVIRONMENT = true;
            globalThis.fetch = async () => assert.fail('The SDK fixture must stay offline');
            const { createRoot } = require('react-dom/client');
            const { getPublicPayPalOptions } = require('./src/lib/paypal/publicPayPalConfig');
            const Loader = require('./src/components/UI/Shop/Checkout/Paypal/PaypalScriptLoader').default;
            const root = createRoot(document.getElementById('app'));
            const sandbox = ${paymentMode === 'sandbox'};
            const config = {
              paymentMode: ${JSON.stringify(paymentMode)},
              paymentClientId: sandbox ? 'fixture-sandbox' : 'fixture-live',
            };
            async function render(country) {
              await React.act(async () => {
                root.render(<Loader mode="paypal_buttons" options={
                  getPublicPayPalOptions(config, 'CAD', country)
                }><span>Payment options</span></Loader>);
              });
              const scripts = [...document.querySelectorAll('script[src]')]
                .filter((script) => new URL(script.src).pathname === '/sdk/js');
              assert.equal(scripts.length, 1);
              const params = new URL(scripts[0].src).searchParams;
              assert.equal(params.get('client-id'), sandbox ? 'fixture-sandbox' : 'fixture-live');
              assert.equal(params.get('currency'), 'CAD');
              assert.equal(params.get('intent'), 'authorize');
              assert.equal(params.get('buyer-country'), sandbox ? country : null);
              return scripts[0];
            }
            const before = await render('CA');
            const after = await render('US');
            assert.equal(before === after, !sandbox, 'Live country changes must not reload the SDK');
            await React.act(async () => root.unmount());
            dom.window.close();
            console.log('PayPal SDK configuration passed');
          }
          verify().catch((error) => { console.error(error); process.exitCode = 1; });
          `,
        },
        bundle: true,
        write: false,
        platform: 'node',
        packages: 'external',
        jsx: 'automatic',
      });
      runCheckoutFixture(result.outputFiles[0].text, /PayPal SDK configuration passed/);
    });
  }
});

describe('Recovering a payment attempt', () => {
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
              '@/stores/shop_stores/checkoutStore':
                'export const useShopCheckoutStore = () => null;',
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
    runCheckoutFixture(
      result.outputFiles[0].text,
      /original purchase review interaction checks passed/,
    );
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
              '@/stores/shop_stores/checkoutStore':
                'export const useShopCheckoutStore = () => null;',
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
            builder.onLoad(
              { filter: /.*/, namespace: 'cancellation-focus-fixture' },
              ({ path }) => ({
                loader: 'jsx',
                contents:
                  path === 'shop-link'
                    ? "import React from 'react'; export default function Link(props) { return <a {...props} />; }"
                    : path === 'payment-provider'
                      ? 'export default () => globalThis.__cancelRecovery.unexpected();'
                      : mocks[path],
              }),
            );
          },
        },
      ],
    });
    runCheckoutFixture(result.outputFiles[0].text, /PayPal cancellation focus checks passed/);
  });
});

describe('Confirmation page', () => {
  async function checkConfirmationPage(contents: string) {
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
          globalThis.fetch = async () => assert.fail('Confirmation page checks cannot call a provider');
          const dom = new JSDOM('<!doctype html><html><body><div id="app"></div></body></html>', { url: 'https://shop.example.test/shop/checkout/confirmation/earlier-order?view=details' });
          globalThis.window = dom.window;
          globalThis.document = dom.window.document;
          globalThis.HTMLElement = dom.window.HTMLElement;
          globalThis.IS_REACT_ACT_ENVIRONMENT = true;
          globalThis.__calls = { reads: 0, claim: 0, consume: 0, captureAttempt: 0, clearAttempt: 0, legacyCleanup: 0, intentCleanup: 0, draftCleanup: 0 };
          globalThis.__auth = { isAuthenticated: true, accountOwnerId: 'owner-a' };
          globalThis.__cart = { consumePurchase: async () => { globalThis.__calls.consume++; } };
          globalThis.__draft = { resetCheckoutToStoreDefaults: () => { globalThis.__calls.draftCleanup++; } };
          globalThis.__intent = { clearDjangoOrderIntent: () => { globalThis.__calls.intentCleanup++; } };
          globalThis.__paidStatus = {
            orderToken: 'earlier-order', status: 'completed',
            paidAmountLabel: '$35.00', receiptReady: true, paymentSaved: true, paymentProgressed: true,
            receiptLink: '/next-api/shop/orders/earlier-order/receipt', receiptFile: 'Codex-Christi-receipt',
            processingCompletedAt: '2026-11-21T12:00:00.000Z', updatedAt: '2026-11-21T12:00:00.000Z',
            cartPurchase: { orderId: 'earlier-order', lines: [{ productId: 'sample-product', variantId: 'sample-variant', quantity: 1 }] },
            canViewOrderHistory: true, postPurchaseStage: 'sent_for_preparation',
            orderDetails: { purchasedAt: '2026-11-21T12:00:00.000Z', shippingAmount: '$5.00', items: [] },
          };
          const { createRoot } = require('react-dom/client');
          const { default: ConfirmationPage } = require('./src/app/shop/checkout/confirmation/[orderToken]/page');
          const container = document.getElementById('app');
          const root = createRoot(container);
          let params = Promise.resolve({ orderToken: 'earlier-order' });
          const searchParams = Promise.resolve({ view: 'details' });
          const render = async () => {
            await act(async () => {
              root.render(<Suspense fallback={<p>Loading confirmation</p>}><ConfirmationPage params={params} searchParams={searchParams} /></Suspense>);
              await params;
              await searchParams;
              await new Promise(setImmediate);
            });
          };
          const assertReadOnly = () => {
            const { reads, ...changes } = globalThis.__calls;
            assert.deepEqual(changes, { claim: 0, consume: 0, captureAttempt: 0, clearAttempt: 0, legacyCleanup: 0, intentCleanup: 0, draftCleanup: 0 });
          };
          ${contents}
          await act(async () => root.unmount());
          dom.window.close();
          console.log('confirmation page checks passed');
        }
        verify().catch((error) => { console.error(error); process.exitCode = 1; });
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
          name: 'confirmation-page-boundaries',
          setup(builder) {
            builder.onResolve({ filter: /^react(?:\/.*)?$/ }, (args) => ({
              path: args.path,
              external: true,
            }));
            const mocks: Record<string, string> = {
              '@/stores/authStore':
                'export const useAuthStore = (selector) => selector(globalThis.__auth);',
              '@/stores/shop_stores/cartStore':
                'export const useCartStore = (selector) => selector(globalThis.__cart);',
              '@/stores/shop_stores/checkoutStore':
                'export const useShopCheckoutStore = { getState: () => globalThis.__draft };',
              '@/stores/shop_stores/checkoutStore/djangoOrderIntentStore':
                'export const useDjangoOrderIntentStore = { getState: () => globalThis.__intent };',
              '@/stores/shop_stores/checkoutStore/storage':
                'export const clearLegacyCheckoutCaches = async () => { globalThis.__calls.legacyCleanup++; };',
              '@/stores/shop_stores/checkoutStore/paypalIntentStore': `
              export const captureCheckoutAttempt = (orderToken) => { globalThis.__calls.captureAttempt++; return { orderToken, attemptId: 'current-attempt' }; };
              export const isCurrentCheckoutAttempt = () => true;
              export const clearCheckoutAttempt = () => { globalThis.__calls.clearAttempt++; };
            `,
              '@/lib/hooks/shopHooks/checkout/claimCurrentCheckout':
                'export const claimCurrentCheckout = async () => { globalThis.__calls.claim++; };',
              '@/lib/hooks/shopHooks/checkout/readCheckoutStatus': `
              export const readCheckoutStatus = async (orderToken) => {
                globalThis.__calls.reads++;
                if (globalThis.__readStatus) return globalThis.__readStatus(orderToken);
                if (orderToken !== 'earlier-order') throw new Error('Unexpected order reference');
                return globalThis.__auth.accountOwnerId === 'owner-a'
                  ? { status: 200, data: globalThis.__paidStatus }
                  : new Promise((resolve) => { globalThis.__finishOtherStatus = resolve; });
              };
            `,
              '@/components/UI/Shop/Checkout/CheckoutStorageNotice':
                'export default function StorageNotice() { return null; }',
              '@/components/UI/Shop/Checkout/RestoreOriginalCheckout':
                "import React from 'react'; export default function RestoreCheckout({orderToken}) { return <button data-resume-order={orderToken}>Continue this checkout</button>; }",
              '../HelperComponents/CustomShopLink':
                "import React from 'react'; export default function ShopLink({children,href,prefetch,...props}) { return <a href={href} {...props}>{children}</a>; }",
            };
            builder.onResolve({ filter: /.*/ }, (args) =>
              Object.hasOwn(mocks, args.path)
                ? { path: args.path, namespace: 'confirmation-page-mock' }
                : undefined,
            );
            builder.onLoad({ filter: /.*/, namespace: 'confirmation-page-mock' }, ({ path }) => ({
              loader: 'jsx',
              contents: mocks[path],
            }));
          },
        },
      ],
    });
    runCheckoutFixture(bundled.outputFiles[0].text, /confirmation page checks passed/);
  }

  test('viewing earlier confirmation details never claims an order or clears the current cart and hides data after an account switch', async () => {
    await checkConfirmationPage(`
          await render();
          assert.equal(globalThis.__calls.reads, 1);
          assert.ok(container.textContent.includes('earlier-order'));
          assert.ok(container.textContent.includes('$35.00'));
          assertReadOnly();

          const button = [...container.querySelectorAll('button')].find((item) => item.textContent === 'Check tracking');
          assert.ok(button);
          let trackingReads = 0;
          globalThis.fetch = async (path, options) => {
            assert.equal(path, '/next-api/shop/account/orders/earlier-order/tracking');
            assert.equal(options.method, 'POST');
            trackingReads++;
            return Response.json({ refreshed: true, message: 'No carrier tracking yet.' });
          };
          await act(async () => { button.click(); await new Promise(setImmediate); });
          assert.equal(trackingReads, 1);
          assert.equal(globalThis.__calls.reads, 2);
          assert.ok(container.textContent.includes('No carrier tracking yet.'));
          assertReadOnly();

          globalThis.__auth.accountOwnerId = 'owner-b';
          await render();
          assert.equal(globalThis.__calls.reads, 3);
          assert.equal(container.textContent.includes('$35.00'), false);
          assert.ok(![...container.querySelectorAll('button')].some((item) => item.textContent === 'Check tracking'));
          assertReadOnly();
          await act(async () => {
            globalThis.__finishOtherStatus({ status: 403, data: null });
            await new Promise(setImmediate);
          });
          assert.equal(container.textContent.includes('$35.00'), false);
          assert.ok(container.textContent.includes('Verify access to this order'));
          assertReadOnly();
  `);
  });

  test('a missing order link offers this site’s order history without an access code form', async () => {
    await checkConfirmationPage(`
    globalThis.__auth = { isAuthenticated: false, accountOwnerId: null };
    globalThis.__readStatus = async () => ({status:404,data:null});
    await render();
    assert.equal(container.querySelector('h1').textContent,'Order link unavailable');
    assert.match(container.textContent,/This order link isn’t available on this site. Check the link or look in Order History/u);
    const history = [...container.querySelectorAll('a')].find(link => link.textContent.includes('View order history'));
    assert.ok(history);
    assert.equal(new URL(history.href).origin,window.location.origin);
    assert.equal(new URL(history.href).pathname,'/shop/account-overview/order-history');
    assert.equal(container.querySelector('form'),null);
    assert.equal(container.querySelector('input'),null);
    assert.equal(container.querySelector('[role="alert"]'),null);
    assert.doesNotMatch(container.textContent,/Verify access|Send order access code|Try again|PayPal|payment|does not exist|couldn’t find/iu);
    assertReadOnly();
  `);
  });

  test('an order that requires access offers a code or sign in without claiming to check payment', async () => {
    await checkConfirmationPage(`
    globalThis.__auth = { isAuthenticated: false, accountOwnerId: null };
    globalThis.__readStatus = async () => ({status:403,data:null});
    await render();
    assert.equal(container.querySelector('h1').textContent,'Verify access to this order');
    assert.match(container.textContent,/Use the email address from checkout to get a code and view this order/u);
    assert.ok(container.querySelector('form'));
    assert.equal(container.querySelector('input[type="email"]').required,true);
    assert.ok([...container.querySelectorAll('button')].some(button => button.textContent.trim() === 'Send order access code'));
    const signIn = [...container.querySelectorAll('a')].find(link => link.textContent.trim() === 'Sign in');
    assert.ok(signIn);
    assert.doesNotMatch(container.textContent,/Order link unavailable|PayPal|payment|Try again/iu);
    assert.equal(container.querySelector('[role="alert"]'),null);
    assertReadOnly();
  `);
  });

  test('a verified signed-in owner sees the saved order without an access code form', async () => {
    await checkConfirmationPage(`
    globalThis.__readStatus = async () => ({status:200,data:globalThis.__paidStatus});
    await render();
    assert.match(container.textContent,/earlier-order/u);
    assert.match(container.textContent,/Paid \\$35\\.00/u);
    assert.equal(container.querySelector('form'),null);
    assert.equal(container.querySelector('input'),null);
    assert.doesNotMatch(container.textContent,/Verify access|Send order access code|Sign in/u);
    assertReadOnly();
  `);
  });

  test('saved checkout availability controls owner restoration without changing paid or access states', async () => {
    await checkConfirmationPage(`
    const unpaid = {orderToken:'earlier-order',status:'intent_created',paymentProgressed:false};
    let result = {status:200,data:{...unpaid,savedCheckoutAvailability:'available'}};
    globalThis.__readStatus = async () => result;
    const resume = () => container.querySelector('[data-resume-order]');
    const unavailableCopy = 'This saved checkout is missing details needed to continue. Keep your order reference if you contact support.';
    const unavailableNote = () => [...container.querySelectorAll('p')].find(node => node.textContent.replace(/\\s+/gu,' ').trim() === unavailableCopy);
    const refreshStatus = async () => {
      await act(async () => {
        [...container.querySelectorAll('button')].find(button => button.textContent.trim() === 'Check order status').click();
        await new Promise(setImmediate);
      });
    };
    await render();
    assert.equal(resume().getAttribute('data-resume-order'),'earlier-order');
    assert.equal(resume().textContent,'Continue this checkout');
    assert.equal(unavailableNote(),undefined);
    assert.equal(container.querySelector('input'),null);
    assertReadOnly();

    result = {status:200,data:{...unpaid,savedCheckoutAvailability:'incomplete'}};
    await refreshStatus();
    assert.equal(resume(),null,'An incomplete saved checkout must not offer restoration');
    assert.ok(unavailableNote());
    const statusButton = [...container.querySelectorAll('button')].find(button => button.textContent.trim() === 'Check order status');
    assert.ok(statusButton.parentElement.parentElement.contains(unavailableNote()),'The explanation belongs in the order action area');
    assert.equal(container.querySelector('input'),null);
    assertReadOnly();

    result = {status:200,data:unpaid};
    await refreshStatus();
    assert.equal(resume(),null,'An absent availability value must not imply a recoverable checkout');
    assert.equal(unavailableNote(),undefined,'An absent value must not imply missing saved details');
    assertReadOnly();

    for (const data of [
      {...unpaid,paymentProgressed:true,savedCheckoutAvailability:'available'},
      {...unpaid,paymentProgressed:undefined,savedCheckoutAvailability:'available'},
      {...unpaid,status:'authorized',savedCheckoutAvailability:'available'},
      {...unpaid,paymentProgressed:true,savedCheckoutAvailability:'incomplete'},
      {...unpaid,status:'authorized',savedCheckoutAvailability:'incomplete'},
      {...globalThis.__paidStatus,savedCheckoutAvailability:'available'},
      {...globalThis.__paidStatus,savedCheckoutAvailability:'incomplete'},
      {...unpaid,status:'refunded',savedCheckoutAvailability:'available'},
      {...unpaid,status:'refunded',savedCheckoutAvailability:'incomplete'},
    ]) {
      result = {status:200,data};
      await refreshStatus();
      assert.equal(resume(),null);
      assert.equal(unavailableNote(),undefined);
      assertReadOnly();
    }

    globalThis.__auth = {isAuthenticated:false,accountOwnerId:null};
    result = {status:200,data:{...unpaid,savedCheckoutAvailability:'available'}};
    await render();
    assert.equal(resume(),null,'Guest status access must not expose account restoration');
    assert.equal(unavailableNote(),undefined);
    result = {status:200,data:{...unpaid,savedCheckoutAvailability:'incomplete'}};
    await refreshStatus();
    assert.equal(resume(),null);
    assert.equal(unavailableNote(),undefined,'Guest status access must not expose the owner-only availability explanation');
    assertReadOnly();

    globalThis.__auth = {isAuthenticated:true,accountOwnerId:'owner-b'};
    result = {status:403,data:null};
    await render();
    assert.equal(resume(),null);
    assert.equal(unavailableNote(),undefined);
    assert.match(container.textContent,/Verify access to this order/u);
    assertReadOnly();
  `);
  });

  test('temporary status failures offer retry instead of a missing-link message or code form', async () => {
    await checkConfirmationPage(`
    globalThis.__auth = { isAuthenticated: false, accountOwnerId: null };
    let failure = 'network';
    globalThis.__readStatus = async () => {
      if (failure === 'network') throw new Error('Offline fixture');
      if (failure === 'server') return {status:503,data:null};
      return {status:200,data:globalThis.__paidStatus};
    };
    const retryButton = () => [...container.querySelectorAll('button')].find(button => button.textContent.trim() === 'Try again');
    const assertTemporaryFailure = () => {
      assert.equal(container.querySelector('h1').textContent,'Order status unavailable');
      assert.ok(container.querySelector('[role="alert"]'));
      assert.equal(retryButton().disabled,false);
      assert.equal(container.querySelector('form'),null);
      assert.doesNotMatch(container.textContent,/Order link unavailable|Verify access|Send order access code|Checking your payment|Please wait/iu);
    };
    await render();
    assertTemporaryFailure();
    failure = 'server';
    await act(async () => { retryButton().click(); await new Promise(setImmediate); });
    assertTemporaryFailure();
    failure = 'success';
    await act(async () => { retryButton().click(); await new Promise(setImmediate); });
    assert.equal(globalThis.__calls.reads,3);
    assert.match(container.textContent,/Paid \\$35\\.00/u);
    assert.equal(container.querySelector('[role="alert"]'),null);
    assert.doesNotMatch(container.textContent,/Order status unavailable|Try again|Send order access code/u);
    assertReadOnly();
  `);
  });

  test('changing accounts clears unavailable and access-required outcomes before showing an owned order', async () => {
    await checkConfirmationPage(`
    globalThis.__auth = { isAuthenticated: false, accountOwnerId: null };
    const pending = [];
    globalThis.__readStatus = () => new Promise(resolve => pending.push(resolve));
    await render();
    await act(async () => { pending.shift()({status:404,data:null}); await new Promise(setImmediate); });
    assert.equal(container.querySelector('h1').textContent,'Order link unavailable');

    globalThis.__auth = { isAuthenticated: true, accountOwnerId: 'owner-b' };
    await render();
    await act(async () => { pending.shift()({status:403,data:null}); await new Promise(setImmediate); });
    assert.equal(container.querySelector('h1').textContent,'Verify access to this order');
    assert.ok(container.querySelector('input[type="email"]'));
    assert.equal([...container.querySelectorAll('a')].some(link => link.textContent.trim() === 'Sign in'),false);
    assert.doesNotMatch(container.textContent,/Order link unavailable/u);

    globalThis.__auth = { isAuthenticated: true, accountOwnerId: 'owner-a' };
    await render();
    await act(async () => { pending.shift()({status:200,data:globalThis.__paidStatus}); await new Promise(setImmediate); });
    assert.match(container.textContent,/Paid \\$35\\.00/u);
    assert.equal(container.querySelector('form'),null);
    assert.doesNotMatch(container.textContent,/Order link unavailable|Verify access|Send order access code/u);
    assertReadOnly();
  `);
  });

  test('an earlier account’s delayed status response cannot replace the current missing-link state', async () => {
    await checkConfirmationPage(`
    const pending = [];
    globalThis.__readStatus = () => new Promise(resolve => pending.push(resolve));
    await render();
    globalThis.__auth = { isAuthenticated: true, accountOwnerId: 'owner-b' };
    await render();
    await act(async () => { pending[1]({status:404,data:null}); await new Promise(setImmediate); });
    assert.equal(container.querySelector('h1').textContent,'Order link unavailable');
    await act(async () => { pending[0]({status:200,data:globalThis.__paidStatus}); await new Promise(setImmediate); });
    assert.equal(container.querySelector('h1').textContent,'Order link unavailable');
    assert.doesNotMatch(container.textContent,/Paid \\$35\\.00|Verify access|Send order access code/u);
    assert.equal(container.querySelector('form'),null);
    assertReadOnly();
  `);
  });

  test('a guest’s delayed access denial cannot ask a verified account owner for a code', async () => {
    await checkConfirmationPage(`
    globalThis.__auth = { isAuthenticated:false,accountOwnerId:null };
    const pending=[];
    globalThis.__readStatus = () => new Promise(resolve => pending.push(resolve));
    await render();
    globalThis.__auth = { isAuthenticated:true,accountOwnerId:'owner-a' };
    await render();
    await act(async () => { pending[1]({status:200,data:globalThis.__paidStatus}); await new Promise(setImmediate); });
    assert.match(container.textContent,/Paid \\$35\\.00/u);
    await act(async () => { pending[0]({status:403,data:null}); await new Promise(setImmediate); });
    assert.match(container.textContent,/Paid \\$35\\.00/u);
    assert.equal(container.querySelector('form'),null);
    assert.doesNotMatch(container.textContent,/Verify access|Send order access code|Sign in/u);
    assertReadOnly();
  `);
  });

  test('changing the order link hides the previous order’s access form while its status loads', async () => {
    await checkConfirmationPage(`
    globalThis.__auth = { isAuthenticated:false,accountOwnerId:null };
    const pending=[];
    globalThis.__readStatus = orderToken => new Promise(resolve => pending.push({orderToken,resolve}));
    await render();
    await act(async () => { pending[0].resolve({status:403,data:null}); await new Promise(setImmediate); });
    assert.equal(container.querySelector('h1').textContent,'Verify access to this order');
    assert.ok(container.querySelector('input[type="email"]'));

    params=Promise.resolve({orderToken:'other-fixture-order'});
    await render();
    assert.equal(pending[1].orderToken,'other-fixture-order');
    assert.equal(container.querySelector('form'),null);
    assert.doesNotMatch(container.textContent,/Verify access to this order|Send order access code/u);
    await act(async () => { pending[1].resolve({status:404,data:null}); await new Promise(setImmediate); });
    assert.equal(container.querySelector('h1').textContent,'Order link unavailable');
    assert.equal(container.querySelector('form'),null);
    assert.match(container.textContent,/other-fixture-order/u);
    assert.doesNotMatch(container.textContent,/earlier-order|Verify access|Send order access code/u);
    assertReadOnly();
  `);
  });
});

describe('Order details', () => {
  async function checkConfirmation(contents: string, timezone = 'UTC') {
    const bundled = await build({
      stdin: {
        resolveDir: process.cwd(),
        loader: 'tsx',
        contents: `
        const assert = require('node:assert/strict');
        const React = require('react');
        const { renderToStaticMarkup } = require('react-dom/server');
        const { JSDOM } = require('jsdom');
        globalThis.fetch = async () => assert.fail('Confirmation UI tests cannot call a provider');
        const { default: CheckoutConfirmationView } = require('./src/components/UI/Shop/Checkout/CheckoutConfirmationView');
        let actions = 0;
        const state = {
          flowStatus: 'completed',
          steps: [{key:'receiptUpload',label:'Payment recorded',status:'success'},{key:'paymentSave',label:'Receipt prepared',status:'success'},{key:'orderPush',label:'Order details recorded',status:'success'}],
          receiptLink: '/next-api/shop/orders/local-order-1234/receipt',
          receiptFileName: 'receipt.pdf',
          paidAmountLabel: '$25.00',
          supportReference: 'local-order-1234',
          shortSupportReference: 'local-or',
          needsManualReview: false,
          updatedAt: '2026-11-21T14:32:00.000Z',
          orderCustomId: 'internal-django-id-must-stay-private',
        };
        const base = {orderToken:'local-order-1234',state,paid:true,hasData:true,onRefresh:()=>actions++,onDownload:()=>actions++,onCopy:()=>actions++};
        const documents = [];
        const render = (props={}) => {
          const html = renderToStaticMarkup(<CheckoutConfirmationView {...base} {...props} />);
          const dom = new JSDOM(html);
          documents.push(dom);
          return dom.window.document;
        };
        const button = (doc,text) => [...doc.querySelectorAll('button')].find(el=>el.textContent.trim()===text);
        ${contents}
        assert.equal(actions,0,'Rendering a saved order cannot dispatch an action');
        for (const dom of documents) dom.window.close();
        console.log('confirmation view passed');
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
          name: 'confirmation-routing-boundary',
          setup(builder) {
            builder.onResolve({ filter: /^react(?:\/.*)?$/ }, (args) => ({
              path: args.path,
              external: true,
            }));
            builder.onResolve({ filter: /CustomShopLink$/ }, () => ({
              path: 'shop-link',
              namespace: 'confirmation-routing',
            }));
            builder.onLoad({ filter: /.*/, namespace: 'confirmation-routing' }, () => ({
              loader: 'jsx',
              contents:
                "import React from 'react'; export default function ShopLink({href,children,prefetch,...props}) { return <a href={href} {...props}>{children}</a>; }",
            }));
          },
        },
      ],
    });
    runCheckoutFixture(bundled.outputFiles[0].text, /confirmation view passed/u, timezone);
  }

  test('only a verified paid order shows the recovery request offered by its saved status', async () => {
    await checkConfirmation(`
    const { default: CustomerRecoveryRequest } = require('./src/components/UI/Shop/Checkout/CustomerRecoveryRequest');
    const request = recoveryState => <CustomerRecoveryRequest orderToken='local-order-1234' state={recoveryState} onRefresh={()=>actions++} />;
    const props = {state:{...state,flowStatus:'error'},recoveryRequest:request('available')};
    assert.ok(button(render(props),'Request recovery'));
    for (const blocked of [
      {accessRequired:true}, {hasData:false}, {paid:false}, {refunded:true},
      {addressCorrectionState:'required'}, {state:{...props.state, fulfillmentOnHold:true}},
    ]) {
      assert.equal(button(render({...props,...blocked}),'Request recovery'),undefined);
    }
    const queued = render({...props,recoveryRequest:request('queued')});
    assert.equal(button(queued,'Request recovery'),undefined);
    assert.match(queued.body.textContent,/Your request is saved/u);
  `);
  });

  test('an accessible order shows compact item and package details without navigation', async () => {
    await checkConfirmation(`
    const orderDetails = {
      purchasedAt:'2026-11-21T12:00:00.000Z', shippingAmount:'$5.00',
      items:[{title:'Fixture sweatpants',quantity:1,options:'Size: L',lineAmount:'$35.00'}],
      packages:[{carrier:'USPS',status:'On the way',trackingNumber:'fixture-tracking',trackingUrl:'https://tools.usps.com/'}],
    };
    const orderHistoryLink = '/shop/account-overview/order-history/local-order-1234';
    const rendered = render({orderDetails,orderHistoryLink});
    assert.match(rendered.querySelector('#confirmation-items').parentElement.parentElement.textContent,/Order details.*Fixture sweatpants.*Qty 1.*Size: L.*Shipping/u);
    assert.equal(rendered.querySelector('a[href="https://tools.usps.com/"]').textContent.trim(),'Track package');
    assert.ok(rendered.querySelector('a[href="'+orderHistoryLink+'"]').textContent.includes('View in order history'));
    const locked = render({orderDetails,accessRequired:true});
    assert.equal(locked.querySelector('#confirmation-items'),null);
    assert.equal(locked.querySelector('#confirmation-packages'),null);
  `);
  });

  test('confirmation shows the same UTC last-update record across browser timezones', async () => {
    for (const timezone of ['UTC', 'America/Los_Angeles'])
      await checkConfirmation(
        `
        const doc = render();
        const time = doc.querySelector('time');
        assert.ok(time);
        assert.equal(time.dateTime,'2026-11-21T14:32:00.000Z');
        assert.equal(time.textContent,'21 Nov 2026, 14:32 UTC');
        assert.equal(time.parentElement.textContent,'Last updated: 21 Nov 2026, 14:32 UTC');
        const secondsOnly = render({state:{...state,updatedAt:'2026-11-21T14:32:00Z'}});
        assert.equal(secondsOnly.querySelector('time').textContent,time.textContent);
        assert.doesNotMatch(doc.body.textContent,/shipped|delivered|in production/iu);
      `,
        timezone,
      );
  });

  test('the verified order offers correction instead of generic recovery and hides it without access', async () => {
    await checkConfirmation(`
    const { default: CustomerAddressCorrection } = require('./src/components/UI/Shop/Checkout/CustomerAddressCorrection');
    const required = {addressCorrectionState:'required',addressCorrection:<CustomerAddressCorrection orderToken='local-order-1234' state='required' onRefresh={()=>actions++} />,recoveryRequest:<button>Request recovery</button>};
    const doc = render(required);
    assert.equal(doc.querySelector('h1').textContent,'Check your delivery address');
    assert.ok(button(doc,'Submit corrected address'));
    assert.equal(button(doc,'Request recovery'),undefined);
    assert.ok(doc.querySelector('input[name=confirmed]').required);
    assert.ok(doc.querySelector('[role=combobox]'));
    assert.equal(doc.querySelector('input[name=line1]').value,'');
    assert.equal(button(render({...required,accessRequired:true}),'Submit corrected address'),undefined);
    assert.equal(button(render({...required,refunded:true}),'Submit corrected address'),undefined);
    const checking = render({addressCorrectionState:'checking'});
    assert.equal(checking.querySelector('h1').textContent,'Checking your delivery address');
    assert.match(checking.body.textContent,/No action is needed right now/u);
  `);
  });

  test('confirmation omits missing, invalid, or unauthorized update timestamps', async () => {
    await checkConfirmation(`
    for (const updatedAt of [undefined,null,'','not-a-date','2026-11-21','2026-11-21T14:32:00','2026-02-30T14:32:00.000Z','2026-11-21T25:32:00.000Z']) {
      const doc = render({state:{...state,updatedAt}});
      assert.equal(doc.querySelector('time'),null,String(updatedAt));
      assert.doesNotMatch(doc.body.textContent,/Last updated|UTC/u);
    }
    for (const props of [{accessRequired:true},{hasData:false},{accessRequired:true,hasData:false}]) {
      const doc = render(props);
      assert.equal(doc.querySelector('time'),null);
      assert.doesNotMatch(doc.body.textContent,/Last updated|14:32 UTC/u);
    }
  `);
  });

  test('fulfillment cancellation preserves paid evidence but hides recovery actions', async () => {
    await checkConfirmation(`
    const canceled = { ...state, postPurchaseStage:'fulfillment_canceled', fulfillmentOnHold:true };
    const props = { state:canceled, addressCorrectionState:'required',
      addressCorrection:<button>Submit corrected address</button>,
      recoveryRequest:<button>Request recovery</button> };
    const doc = render(props);
    assert.equal(doc.querySelector('h1').textContent,'Fulfillment canceled');
    assert.match(doc.body.textContent,/Paid \\\$25\\.00/u);
    assert.ok(button(doc,'Download receipt'));
    assert.equal(button(doc,'Request recovery'),undefined);
    assert.equal(button(doc,'Submit corrected address'),undefined);
    assert.doesNotMatch(doc.body.textContent,/refund/iu);
    assert.equal(render({...props,refunded:true}).querySelector('h1').textContent,'Payment refunded');
    assert.equal(render({...props,accessRequired:true}).querySelector('h1').textContent,'Verify access to this order');
  `);
  });

  test('confirmation separates paid, delayed, under-review, refunded, and access-required views', async () => {
    await checkConfirmation(`
    let doc = render();
    assert.equal(doc.querySelector('h1').textContent,'Thank you for your purchase');
    assert.match(doc.body.textContent,/payment and order details are recorded/u);
    assert.match(doc.body.textContent,/Keep reference local-or for updates/u);
    assert.doesNotMatch(doc.body.textContent,/internal-django|shipped|delivered|in production|preparing your order/iu);
    doc = render({state:{...state,flowStatus:'processing'}});
    assert.equal(doc.querySelector('h1').textContent,'Payment received');
    assert.match(doc.body.textContent,/remaining order steps/u);
    doc = render({state:{...state,flowStatus:'error'}});
    assert.equal(doc.querySelector('h1').textContent,'Payment received — order delayed');
    assert.match(doc.body.textContent,/before trying another payment/u);
    doc = render({state:{...state,flowStatus:'error',needsManualReview:true}});
    assert.equal(doc.querySelector('h1').textContent,'Payment received — order under review');
    assert.match(doc.body.textContent,/Our team needs to check the order/u);
    doc = render({refunded:true});
    assert.equal(doc.querySelector('h1').textContent,'Payment refunded');
    assert.match(doc.body.textContent,/This payment has been refunded/u);
    assert.doesNotMatch(doc.body.textContent,/order details are recorded/u);
    doc = render({paid:false,state:{...state,flowStatus:'error',paidAmountLabel:undefined}});
    assert.equal(doc.querySelector('h1').textContent,'Payment not confirmed yet');
    assert.match(doc.body.textContent,/check its status before paying again/u);
    doc = render({accessRequired:true,recovery:<div>Verify order access</div>});
    assert.equal(doc.querySelector('h1').textContent,'Verify access to this order');
    assert.match(doc.body.textContent,/Use the email address from checkout to get a code and view this order/u);
    assert.match(doc.body.textContent,/Verify order access/u);
    assert.equal(button(doc,'Check order status'),undefined);
    assert.equal(button(doc,'Download receipt'),undefined);
  `);
  });

  test('accepted orders show the delivery check or preparation wait without claiming production', async () => {
    await checkConfirmation(`
    const orderState = {...state,flowStatus:'error',needsManualReview:true};
    const delivery = render({state:{...orderState,postPurchaseStage:'checking_delivery_details'}});
    assert.equal(delivery.querySelector('h1').textContent,'Order received');
    assert.match(delivery.body.textContent,/checking your delivery address.*No action is needed/u);
    const paused = render({state:{...orderState,postPurchaseStage:'awaiting_preparation'}});
    assert.equal(paused.querySelector('h1').textContent,'Waiting for preparation');
    assert.match(paused.body.textContent,/when preparation begins/u);
    assert.doesNotMatch(paused.body.textContent,/auto.fulfillment|tracking number|Shipment started|in production/iu);
    const denied = render({accessRequired:true,state:{...orderState,postPurchaseStage:'checking_delivery_details'}});
    assert.doesNotMatch(denied.body.textContent,/Order received|delivery address still needs/u);
  `);
  });

  test('a hold does not replace shipment evidence or expose a recovery control', async () => {
    await checkConfirmation(`
    const held = {...state,postPurchaseStage:'shipped',fulfillmentOnHold:true};
    const doc = render({state:held,recoveryRequest:<button>Request recovery</button>});
    assert.equal(doc.querySelector('h1').textContent,'Order on hold');
    assert.match(doc.body.textContent,/Your payment was received. No action is needed right now./u);
    assert.match(doc.querySelector('ol[aria-label="Order progress"]').textContent,/ShipmentStarted/u);
    assert.equal(button(doc,'Request recovery'),undefined);
    assert.doesNotMatch(render({state:held,accessRequired:true}).body.textContent,/Order on hold/u);
    const resumed = render({state:{...held,fulfillmentOnHold:false}});
    assert.equal(resumed.querySelector('h1').textContent,'Shipment started');
  `);
  });

  test('verified release and production are separate from tracking and private order views', async () => {
    await checkConfirmation(`
    const sent = render({state:{...state,postPurchaseStage:'sent_for_preparation'}});
    assert.equal(sent.querySelector('h1').textContent,'Sent for preparation');
    assert.doesNotMatch(sent.body.textContent,/has started|Shipment started|delivered|tracking/iu);
    const released = {...state,postPurchaseStage:'production_started'};
    const doc = render({state:released});
    assert.equal(doc.querySelector('h1').textContent,'Production started');
    assert.doesNotMatch(doc.body.textContent,/Shipment started|delivered|tracking|internal-django/iu);
    for (const props of [{accessRequired:true},{refunded:true},{paid:false},{hasData:false}]) {
      assert.doesNotMatch(render({state:released,...props}).body.textContent,/Production (?:has )?started/iu);
    }
  `);
  });

  test('the status timeline shows saved freshness and links owners to tracking instead of embedding it', async () => {
    await checkConfirmation(`
    const shipped = {...state,postPurchaseStage:'shipped'};
    const history = '/shop/account-overview/order-history/local-order-1234';
    const props = {state:shipped,fulfillmentCheckedAt:'2026-11-22T15:10:00.000Z',orderHistoryLink:history};
    const doc = render(props);
    assert.equal(doc.querySelector('h1').textContent,'Shipment started');
    const progress = doc.querySelector('ol[aria-label="Order progress"]');
    assert.equal(progress.children.length,4);
    const rows = [...progress.children].map(row => [...row.children].map(cell => cell.textContent));
    assert.deepEqual(rows,[['Payment','Received'],['Preparation','Started'],['Shipment','Started'],['Delivery','Not confirmed']]);
    assert.match(doc.body.textContent,/Fulfillment last checked: 22 Nov 2026, 15:10 UTC/u);
    assert.equal(doc.querySelector('a').getAttribute('href'),history);
    assert.doesNotMatch(doc.body.textContent,/Tracking number|Delivered/iu);
    const guarded = render({...props,accessRequired:true});
    assert.equal(guarded.querySelector('ol[aria-label="Order progress"]'),null);
    assert.doesNotMatch(guarded.body.textContent,/Paid \\$25|Fulfillment last checked|Details and tracking/iu);
  `);
  });

  test('saved shipment progress does not claim delivery or that all preparation is complete', async () => {
    await checkConfirmation(`
    const rows = stage => [...render({state:{...state,postPurchaseStage:stage}})
      .querySelectorAll('ol[aria-label="Order progress"] li')]
      .map(row => [...row.children].map(cell => cell.textContent));
    for (const stage of ['order_received','checking_delivery_details','awaiting_preparation','preparation_under_review','sent_for_preparation','production_started']) {
      const progress = rows(stage);
      assert.deepEqual(progress[2],['Shipment','Not confirmed']);
      assert.deepEqual(progress[3],['Delivery','Not confirmed']);
    }
    assert.deepEqual(rows('shipped')[1],['Preparation','Started']);
    assert.deepEqual(rows('shipped')[3],['Delivery','Not confirmed']);
    assert.deepEqual(rows('delivered')[3],['Delivery','Confirmed']);
    const refreshing=render({refreshing:true});
    assert.equal(button(refreshing,'Checking status…').disabled,true);
    assert.equal(button(refreshing,'Checking status…').getAttribute('aria-busy'),'true');
    assert.match(render({copied:true}).querySelector('[role="status"]').textContent,/Order reference copied/u);
  `);
  });

  test('confirmation shows its named back destination only after order access', async () => {
    await checkConfirmation(`
    const href='/shop/account-overview/order-history?filter=refunds';
    const backLink={href,label:'Back to orders'};
    const doc=render({backLink});
    const nav=doc.querySelector('nav[aria-label="Order navigation"]');
    assert.equal(nav.querySelector('a').getAttribute('href'),href);
    assert.equal(nav.textContent.trim(),'Back to orders');
    for (const props of [{accessRequired:true},{hasData:false}]) {
      assert.equal(render({backLink,...props}).querySelector('nav[aria-label="Order navigation"]'),null);
    }
  `);
  });

  test('confirmation keeps its local support reference, receipt route, and action controls', async () => {
    await checkConfirmation(`
    let doc = render();
    assert.match(doc.body.textContent,/local-order-1234/u);
    assert.doesNotMatch(doc.body.textContent,/internal-django-id/u);
    assert.equal(button(doc,'Check order status').disabled,false);
    assert.equal(button(doc,'Download receipt').disabled,false);
    assert.ok(doc.querySelector('button[aria-label="Copy order reference"]'));
    assert.equal(doc.querySelector('a').getAttribute('href'),'/shop');
    doc = render({actionsDisabled:true});
    assert.equal(button(doc,'Check order status').disabled,true);
    assert.equal(button(doc,'Download receipt').disabled,true);
    assert.equal(doc.querySelector('button[aria-label="Copy order reference"]').disabled,true);
    doc = render({state:{...state,receiptLink:undefined,receiptFileName:undefined}});
    assert.equal(button(doc,'Receipt not ready yet').disabled,true);
    doc = render({state:{...state,shortSupportReference:''}});
    assert.match(doc.body.textContent,/Keep reference local-or for updates/u);
  `);
  });

  test('an unavailable order link offers order history without verification or payment controls', async () => {
    await checkConfirmation(`
    const doc=render({orderNotFound:true,accessRequired:true,recovery:<form><label>Order access code<input /></label></form>,recoveryRequest:<button>Request recovery</button>,addressCorrection:<button>Submit corrected address</button>,addressCorrectionState:'required',orderDetails:{purchasedAt:'2026-11-21T12:00:00.000Z',shippingAmount:'$5.00',items:[{title:'Private fixture item',quantity:1,lineAmount:'$25.00'}]}});
    assert.equal(doc.querySelector('h1').textContent,'Order link unavailable');
    assert.match(doc.body.textContent,/This order link isn’t available on this site. Check the link or look in Order History/u);
    const history=[...doc.querySelectorAll('a')].find(link=>link.textContent.includes('View order history'));
    assert.ok(history);
    assert.equal(history.getAttribute('href'),'/shop/account-overview/order-history');
    assert.equal(doc.querySelector('form'),null);
    assert.equal(doc.querySelector('input'),null);
    assert.equal(doc.querySelector('time'),null);
    assert.equal(doc.querySelector('#confirmation-items'),null);
    assert.equal(doc.querySelector('details'),null);
    assert.equal(doc.querySelector('[role="alert"]'),null);
    assert.equal(button(doc,'Try again'),undefined);
    assert.equal(button(doc,'Check order status'),undefined);
    assert.equal(button(doc,'Download receipt'),undefined);
    assert.equal(button(doc,'Receipt not ready yet'),undefined);
    assert.equal(button(doc,'Request recovery'),undefined);
    assert.equal(button(doc,'Submit corrected address'),undefined);
    assert.doesNotMatch(doc.body.textContent,/Verify access|Private fixture item|Paid|PayPal|payment|couldn’t find|does not exist/iu);
  `);
  });

  test('verification-required copy describes order access and keeps saved details private', async () => {
    await checkConfirmation(`
    const doc=render({accessRequired:true,recovery:<form><label>Order access code<input /></label><button>Verify and view order</button></form>,orderDetails:{purchasedAt:'2026-11-21T12:00:00.000Z',shippingAmount:'$5.00',items:[{title:'Private fixture item',quantity:1,lineAmount:'$25.00'}]}});
    assert.equal(doc.querySelector('h1').textContent,'Verify access to this order');
    assert.match(doc.body.textContent,/Use the email address from checkout to get a code and view this order/u);
    assert.ok(doc.querySelector('form'));
    assert.ok(button(doc,'Verify and view order'));
    assert.equal(doc.querySelector('#confirmation-items'),null);
    assert.equal(doc.querySelector('time'),null);
    assert.doesNotMatch(doc.body.textContent,/Private fixture item|Paid|PayPal|payment|Order link unavailable/iu);
    assert.equal(button(doc,'Try again'),undefined);
    assert.equal(button(doc,'Check order status'),undefined);
    assert.equal(button(doc,'Download receipt'),undefined);
  `);
  });

  test('an initial status lookup failure stops showing a waiting message and gives one retry', async () => {
    await checkConfirmation(`
    const message='We couldn’t read the saved order status. Try again before starting another payment.';
    const doc=render({state:null,paid:false,hasData:false,lookupError:message});
    assert.equal(doc.querySelector('h1').textContent,'Order status unavailable');
    assert.doesNotMatch(doc.body.textContent,/Checking your payment|Please wait/u);
    assert.equal(doc.querySelector('[role="alert"] p').textContent,message);
    assert.equal(button(doc,'Try again').disabled,false);
    assert.equal(button(doc,'Check order status'),undefined);
    assert.equal(button(doc,'Receipt not ready yet'),undefined);
  `);
  });
});

describe('Confirmation updates', () => {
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
              '@/components/UI/Shop/Checkout/CustomerAddressCorrection':
                'export default () => null;',
            };
            builder.onResolve({ filter: /.*/ }, (args) =>
              Object.hasOwn(mocks, args.path)
                ? { path: args.path, namespace: 'polling-lifecycle-fixture' }
                : undefined,
            );
            builder.onLoad(
              { filter: /.*/, namespace: 'polling-lifecycle-fixture' },
              ({ path }) => ({
                loader: 'jsx',
                contents: mocks[path],
              }),
            );
          },
        },
      ],
    });
    runCheckoutFixture(bundled.outputFiles[0].text, /confirmation polling lifecycle checks passed/);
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
});

describe('Restoring the original checkout', () => {
  async function checkRestoreView(contents: string, withStorageNotice: boolean | 'mock' = false) {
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
        import CheckoutStorageNotice from './src/components/UI/Shop/Checkout/CheckoutStorageNotice';
        import * as checkoutStorage from '@/stores/shop_stores/checkoutStore/storage';

        async function verify() {
          globalThis.fetch = async () => assert.fail('Recovery view tests cannot contact a service');
          const dom = new JSDOM('<!doctype html><html><body><button id="other-action">Another action</button><div id="app"></div></body></html>',{url:'https://shop.example.test'});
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
          const retryGate = deferred();
          const calls = {restore:[],flush:0,retry:0,navigate:[]};
          globalThis.__restoreView = {
            scope:'owner-a:1',
            issues:[],
            storageListeners:new Set(),
            restore: orderToken => {calls.restore.push(orderToken);return restoreGate.promise;},
            flush: () => {calls.flush++;return flushGate.promise;},
            retry: () => {calls.retry++;return retryGate.promise;},
            push: path => calls.navigate.push(path),
          };
          const setStorageIssues = issues => {
            globalThis.__restoreView.issues=issues;
            for (const listener of globalThis.__restoreView.storageListeners) listener();
          };
          const showStorageError = async () => {
            await act(async () => setStorageIssues([{purpose:'fixture-storage',severity:'error',message:'Checkout changes could not be saved on this device. Keep this page open and try again before paying.'}]));
          };
          const container = document.getElementById('app');
          const otherAction = document.getElementById('other-action');
          const root = createRoot(container);
          const render = async () => {
            await act(async () => root.render(<>{${Boolean(withStorageNotice)} && <CheckoutStorageNotice/>}<RestoreOriginalCheckout orderToken='fixture/order'/></>));
          };
          const button = () => [...container.querySelectorAll('button')].find(node => ['Continue this checkout','Opening saved checkout…'].includes(node.textContent.trim()));
          const retryButton = () => [...container.querySelectorAll('button')].find(node => ['Retry saving','Retrying…'].includes(node.textContent.trim()));
          const assertBusyFocusable = node => {
            assert.equal(node.disabled,false,'Busy actions stay natively enabled');
            assert.equal(node.hasAttribute('disabled'),false);
            assert.equal(node.tabIndex,0);
            assert.equal(node.getAttribute('aria-disabled'),'true');
            assert.equal(node.getAttribute('aria-busy'),'true');
          };
          // JSDOM does not generate default keyboard activation, so include its native click result.
          const activate = (node,key) => {
            if (!key) {node.click();return;}
            node.dispatchEvent(new window.KeyboardEvent('keydown',{key,bubbles:true}));
            if (key === ' ') node.dispatchEvent(new window.KeyboardEvent('keyup',{key,bubbles:true}));
            node.dispatchEvent(new window.MouseEvent('click',{bubbles:true,detail:0}));
          };
          const moveFocusElsewhere = node => {
            node.dispatchEvent(new window.KeyboardEvent('keydown',{key:'Tab',bubbles:true}));
            otherAction.focus();
            assert.equal(document.activeElement,otherAction);
          };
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
              '@/stores/shop_stores/checkoutStore/storage': `
                export const EMPTY_CHECKOUT_STORAGE_ISSUES = [];
                export const getCheckoutStorageIssues = () => globalThis.__restoreView.issues;
                export const subscribeCheckoutStorageIssues = listener => {
                  globalThis.__restoreView.storageListeners.add(listener);
                  return () => globalThis.__restoreView.storageListeners.delete(listener);
                };
                export const retryCheckoutStorage = () => globalThis.__restoreView.retry();
                export const flushCheckoutStorage = () => globalThis.__restoreView.flush();
              `,
            };
            if (withStorageNotice === true)
              delete mocks['@/stores/shop_stores/checkoutStore/storage'];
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
    runCheckoutFixture(bundled.outputFiles[0].text, /restore checkout view checks passed/);
  }

  test('busy restoration stays focusable and ignores repeated pointer and keyboard activation through storage flush', async () => {
    await checkRestoreView(`
    const originalButton=button();
    originalButton.focus();
    assert.equal(document.activeElement,originalButton);
    await act(async () => {
      activate(originalButton);
      activate(originalButton,'Enter');
      activate(originalButton,' ');
      await new Promise(setImmediate);
    });
    assert.deepEqual(calls.restore,['fixture/order']);
    assertBusyFocusable(button());
    assert.equal(button(),originalButton);
    assert.equal(document.activeElement,originalButton);
    assert.equal(button().textContent.trim(),'Opening saved checkout…');
    assert.equal(container.querySelector('[role="alert"]'),null);
    assert.deepEqual(calls.navigate,[]);
    await act(async () => {restoreGate.resolve();await new Promise(setImmediate);});
    assert.equal(calls.flush,1);
    assertBusyFocusable(button());
    await act(async () => {
      activate(button());activate(button(),'Enter');activate(button(),' ');
      await new Promise(setImmediate);
    });
    assert.deepEqual(calls.restore,['fixture/order'],'The guard remains active while browser storage finishes');
    assert.equal(calls.flush,1);
    assert.deepEqual(calls.navigate,[],'Navigation must wait for saved browser state');
    moveFocusElsewhere(button());
    await act(async () => {flushGate.resolve();await new Promise(setImmediate);});
    assert.deepEqual(calls.navigate,['/shop/checkout?resume=fixture%2Forder']);
    assert.equal(document.activeElement,otherAction,'Successful restoration does not reclaim focus after deliberate navigation');
  `);
  });

  test('a failed restoration announces the error and allows a focused button retry', async () => {
    await checkRestoreView(`
    button().focus();
    await act(async () => {
      button().dispatchEvent(new window.MouseEvent('click',{bubbles:true,detail:0}));
      await new Promise(setImmediate);
    });
    const pendingButton=button();
    assertBusyFocusable(pendingButton);
    assert.equal(document.activeElement,pendingButton);
    await act(async () => {restoreGate.reject(new Error('Sign in to the account that owns this checkout to continue.'));await new Promise(setImmediate);});
    assert.equal(button().disabled,false);
    assert.equal(button(),pendingButton);
    assert.equal(document.activeElement,pendingButton,'Failure retains the same focused action');
    assert.equal(button().getAttribute('aria-disabled'),'false');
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
    moveFocusElsewhere(button());
    globalThis.__restoreView.scope='owner-b:2';
    await act(async () => {restoreGate.resolve();flushGate.resolve();await new Promise(setImmediate);});
    assert.deepEqual(calls.navigate,[]);
    assert.equal(container.querySelector('[role="alert"]'),null);
    assert.equal(document.activeElement,otherAction);
  `);
  });

  test('changing accounts while browser storage finishes prevents stale navigation', async () => {
    await checkRestoreView(`
    await act(async () => {button().click();await new Promise(setImmediate);});
    await act(async () => {restoreGate.resolve();await new Promise(setImmediate);});
    assert.equal(calls.flush,1);
    moveFocusElsewhere(button());
    globalThis.__restoreView.scope='owner-b:2';
    await act(async () => {flushGate.resolve();await new Promise(setImmediate);});
    assert.deepEqual(calls.navigate,[]);
    assert.equal(document.activeElement,otherAction);
  `);
  });

  test('a browser storage failure leaves a retryable action instead of navigating', async () => {
    await checkRestoreView(`
    await act(async () => {button().click();await new Promise(setImmediate);});
    await act(async () => {restoreGate.resolve();await new Promise(setImmediate);});
    moveFocusElsewhere(button());
    await act(async () => {flushGate.reject(new Error('Saved checkout could not be stored.'));await new Promise(setImmediate);});
    assert.equal(button().disabled,false);
    assert.equal(container.querySelector('[role="alert"]').textContent,'We couldn’t save this checkout on this device. Keep this page open and try again.');
    assert.deepEqual(calls.navigate,[]);
    assert.equal(document.activeElement,otherAction,'A storage failure does not move focus back to Continue');
  `);
  });

  test('a failed restoration does not reclaim focus after the customer moves to another control', async () => {
    await checkRestoreView(`
    button().focus();
    await act(async () => {activate(button(),'Enter');await new Promise(setImmediate);});
    assertBusyFocusable(button());
    moveFocusElsewhere(button());
    await act(async () => {restoreGate.reject(new TypeError('Failed to fetch'));await new Promise(setImmediate);});
    assert.equal(document.activeElement,otherAction);
    assert.equal(button().getAttribute('aria-disabled'),'false');
    assert.equal(button().getAttribute('aria-busy'),'false');
    assert.equal(container.querySelector('[role="alert"]').textContent,'We couldn’t reopen this checkout. Check your connection and try again.');
    assert.deepEqual(calls.navigate,[]);
  `);
  });

  test('known fetch failures explain how to retry without replacing meaningful checkout errors', async () => {
    await checkRestoreView(`
    const transportFailures = [
      new TypeError('Failed to fetch'),
      new TypeError('Load failed'),
      new TypeError('NetworkError when attempting to fetch resource.'),
      new TypeError('Network request failed'),
      new Error('fetch failed'),
    ];
    for (const failure of transportFailures) {
      globalThis.__restoreView.restore = async orderToken => {calls.restore.push(orderToken);throw failure;};
      button().focus();
      await act(async () => {button().click();await new Promise(setImmediate);});
      assert.equal(container.querySelector('[role="alert"]').textContent,'We couldn’t reopen this checkout. Check your connection and try again.');
      assert.equal(button().disabled,false);
      assert.equal(document.activeElement,button());
      assert.equal(calls.flush,0);
      assert.deepEqual(calls.navigate,[]);
    }
    for (const message of [
      'Sign in to the account that owns this checkout to continue.',
      'This checkout changed. Reopen its order status.',
      'We couldn’t confirm that this payment can reopen. Check its order status before trying again.',
      'The checkout request is taking too long. Check its status before trying again.',
    ]) {
      globalThis.__restoreView.restore = async () => {throw new Error(message);};
      await act(async () => {button().click();await new Promise(setImmediate);});
      assert.equal(container.querySelector('[role="alert"]').textContent,message);
      assert.equal(button().disabled,false);
      assert.deepEqual(calls.navigate,[]);
    }
    globalThis.__restoreView.restore = async orderToken => calls.restore.push(orderToken);
    globalThis.__restoreView.flush = async () => {calls.flush++;};
    button().focus();
    await act(async () => {button().dispatchEvent(new window.MouseEvent('click',{bubbles:true,detail:0}));await new Promise(setImmediate);});
    assert.equal(container.querySelector('[role="alert"]'),null);
    assert.equal(calls.flush,1);
    assert.deepEqual(calls.navigate,['/shop/checkout?resume=fixture%2Forder']);
  `);
  });

  test('a reported storage failure has one warning that clears after Retry saving without navigating', async () => {
    await checkRestoreView(
      `
    let savingAvailable = false;
    const saved = new Map();
    const storage = checkoutStorage.createCheckoutObfuscatedStorage('fixture-restore-storage',undefined,{
      cryptoAvailable: () => false,
      getStorage: () => ({
        getItem: key => saved.get(key) ?? null,
        setItem: (key,value) => {
          if (!savingAvailable) throw new Error('Synthetic device storage failure');
          saved.set(key,value);
        },
      }),
    });
    globalThis.__restoreView.restore = async orderToken => {
      calls.restore.push(orderToken);
      await storage.setItem('fixture-restore-storage',{state:{orderToken},version:0});
    };
    const retrySaving = () => [...container.querySelectorAll('button')].find(node => node.textContent.trim() === 'Retry saving');
    await act(async () => {button().click();await new Promise(setImmediate);});
    assert.equal(checkoutStorage.getCheckoutStorageIssues().length,1);
    assert.equal(container.querySelectorAll('[role="alert"]').length,1,'The storage reporter owns this warning; the restore action must not duplicate it');
    assert.match(container.querySelector('[role="alert"]').textContent,/Checkout changes could not be saved on this device/u);
    assert.equal(button().disabled,false);
    assert.deepEqual(calls.navigate,[],'Failed saving must still block checkout navigation');
    await act(async () => {retrySaving().click();await new Promise(setImmediate);});
    assert.equal(container.querySelectorAll('[role="alert"]').length,1);
    assert.match(container.querySelector('[role="alert"]').textContent,/Saving is still unavailable/u);
    assert.deepEqual(calls.navigate,[]);
    savingAvailable = true;
    await act(async () => {retrySaving().click();await new Promise(setImmediate);});
    assert.equal(checkoutStorage.getCheckoutStorageIssues().length,0);
    assert.equal(container.querySelectorAll('[role="alert"]').length,0,'Saving recovery must not leave a stale inline error');
    assert.deepEqual(calls.navigate,[],'Retry saving does not automatically continue checkout');
    assert.equal(calls.restore.length,1);
    assert.ok(saved.has('fixture-restore-storage:v2'));
    button().focus();
    await act(async () => {button().dispatchEvent(new window.MouseEvent('click',{bubbles:true,detail:0}));await new Promise(setImmediate);});
    assert.equal(container.querySelector('[role="alert"]'),null);
    assert.deepEqual(calls.restore,['fixture/order','fixture/order']);
    assert.deepEqual(calls.navigate,['/shop/checkout?resume=fixture%2Forder']);
  `,
      true,
    );
  });

  test('busy Retry saving stays focusable, guards rapid activation, and retains focus on failure', async () => {
    await checkRestoreView(
      `
    await showStorageError();
    const originalButton=retryButton();
    originalButton.focus();
    await act(async () => {
      activate(originalButton);activate(originalButton,'Enter');activate(originalButton,' ');
      await new Promise(setImmediate);
    });
    assert.equal(calls.retry,1,'The immediate guard stops activation before React updates pending state');
    assertBusyFocusable(retryButton());
    assert.equal(retryButton(),originalButton);
    assert.equal(document.activeElement,originalButton);
    await act(async () => {
      activate(retryButton());activate(retryButton(),'Enter');activate(retryButton(),' ');
      await new Promise(setImmediate);
    });
    assert.equal(calls.retry,1,'Repeated activation while saving cannot start another retry');
    await act(async () => {retryGate.reject(new Error('Synthetic storage retry failure'));await new Promise(setImmediate);});
    assert.equal(retryButton(),originalButton);
    assert.equal(document.activeElement,originalButton,'Failure preserves the same focused Retry saving button');
    assert.equal(retryButton().disabled,false);
    assert.equal(retryButton().getAttribute('aria-disabled'),'false');
    assert.equal(retryButton().getAttribute('aria-busy'),'false');
    assert.equal(container.querySelectorAll('[role="alert"]').length,1);
    assert.match(container.querySelector('[role="alert"]').textContent,/Saving is still unavailable/u);
    const secondRetry=deferred();
    globalThis.__restoreView.retry=() => {calls.retry++;return secondRetry.promise;};
    await act(async () => {activate(retryButton(),' ');await new Promise(setImmediate);});
    assert.equal(calls.retry,2,'Failure releases the guard for a later explicit retry');
    assertBusyFocusable(retryButton());
    moveFocusElsewhere(retryButton());
    await act(async () => {secondRetry.reject(new Error('Synthetic repeated storage failure'));await new Promise(setImmediate);});
    assert.equal(document.activeElement,otherAction,'A later failed save does not override deliberate navigation');
    assert.equal(retryButton().getAttribute('aria-busy'),'false');
    assert.deepEqual(calls.restore,[]);
    assert.deepEqual(calls.navigate,[]);
  `,
      'mock',
    );
  });

  test('successful Retry saving removes its notice without stealing focus from another control', async () => {
    await checkRestoreView(
      `
    await showStorageError();
    retryButton().focus();
    await act(async () => {activate(retryButton(),'Enter');await new Promise(setImmediate);});
    assertBusyFocusable(retryButton());
    moveFocusElsewhere(retryButton());
    await act(async () => {setStorageIssues([]);retryGate.resolve();await new Promise(setImmediate);});
    assert.equal(retryButton(),undefined);
    assert.equal(container.querySelector('[role="alert"]'),null);
    assert.equal(document.activeElement,otherAction,'Removing the saved warning must not move focus to Continue');
    assert.equal(calls.retry,1);
    assert.deepEqual(calls.restore,[]);
    assert.deepEqual(calls.navigate,[]);
  `,
      'mock',
    );
  });

  test('leaving during Retry saving prevents a late failure from moving focus', async () => {
    await checkRestoreView(
      `
    await showStorageError();
    retryButton().focus();
    await act(async () => {activate(retryButton(),' ');await new Promise(setImmediate);});
    assertBusyFocusable(retryButton());
    moveFocusElsewhere(retryButton());
    await act(async () => root.unmount());
    await act(async () => {retryGate.reject(new Error('Synthetic late storage failure'));await new Promise(setImmediate);});
    assert.equal(document.activeElement,otherAction);
    assert.equal(container.childElementCount,0);
    assert.equal(calls.retry,1);
    assert.deepEqual(calls.navigate,[]);
  `,
      'mock',
    );
  });

  test('leaving the page during restoration prevents late storage work and navigation', async () => {
    await checkRestoreView(`
    await act(async () => {button().click();await new Promise(setImmediate);});
    moveFocusElsewhere(button());
    await act(async () => root.unmount());
    await act(async () => {restoreGate.resolve();await new Promise(setImmediate);});
    assert.equal(calls.flush,0);
    assert.deepEqual(calls.navigate,[]);
    assert.equal(document.activeElement,otherAction);
  `);
  });

  test('leaving while browser storage finishes cannot reopen the checkout page', async () => {
    await checkRestoreView(`
    await act(async () => {button().click();await new Promise(setImmediate);});
    await act(async () => {restoreGate.resolve();await new Promise(setImmediate);});
    assert.equal(calls.flush,1);
    moveFocusElsewhere(button());
    await act(async () => root.unmount());
    await act(async () => {flushGate.resolve();await new Promise(setImmediate);});
    assert.deepEqual(calls.navigate,[]);
    assert.equal(document.activeElement,otherAction);
  `);
  });
});
