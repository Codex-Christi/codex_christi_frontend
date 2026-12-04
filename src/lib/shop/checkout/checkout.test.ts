import assert from 'node:assert/strict';
import test, { type TestContext, describe } from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import {
  OrderStatus,
  CheckoutPaymentIntent,
  LinkHttpMethod,
  type Order,
} from '@paypal/paypal-server-sdk';
import {
  workAsyncStorage,
  type WorkStore,
} from 'next/dist/server/app-render/work-async-storage.external';
import { workUnitAsyncStorage } from 'next/dist/server/app-render/work-unit-async-storage.external';
import { createRequestStoreForAPI } from 'next/dist/server/async-storage/request-store';
import { NextResponse, NextRequest } from 'next/server';
import {
  POST as createOrResumeIntent,
  POST as intent,
} from '@/app/api/paypal/tx-ledger/intent/route';
import { GET as status } from '@/app/api/paypal/tx-ledger/payments/[orderToken]/status/route';
import { POST as correctCustomerAddress } from '@/app/api/shop/checkout/[orderToken]/correct-address/route';
import { POST as requestCustomerRecovery } from '@/app/api/shop/checkout/[orderToken]/request-recovery/route';
import {
  GET as resume,
  POST as acknowledge,
} from '@/app/api/shop/checkout/[orderToken]/resume/route';
import { POST as claim } from '@/app/api/shop/checkout/claim/route';
import { POST as startCheckoutRecovery } from '@/app/api/shop/checkout/recovery/start/route';
import { decryptServerText, encryptServerText } from '@/lib/crypto/serverAesGcm';
import type { CatalogItem } from '@/lib/datasetSearchers/merchize/catalog';
import {
  finalizeCanonicalOrderSnapshot,
  parseCanonicalOrderSnapshotFromLedger,
} from '@/lib/paypal/orderSnapshot/canonicalize';
import {
  resolveCanonicalOrderSnapshot,
  type CanonicalOrderResolverDependencies,
} from '@/lib/paypal/orderSnapshot/resolver';
import type {
  CanonicalOrderSnapshot,
  CanonicalOrderSnapshotDraft,
} from '@/lib/paypal/orderSnapshot/types';
import type { PrismaClient as FulfillmentPrismaClient } from '@/lib/prisma/shop/merchizeFulfillmentOps/generated/merchizeFulfillmentOps/client';
import type { PrismaClient } from '@/lib/prisma/shop/paypal/txLedger/generated/paypalTxLedger/client';
import { buildAuthSessionCookies } from '@/lib/session/session-cookies';
import { shopEmailFixtures } from '@/lib/shop/email/fixtures';
import { buildShopEmailLayout } from '@/lib/shop/email/layout';
import {
  buildShopAddressCorrectionEmail,
  buildShopFulfillmentEmail,
  buildShopFulfillmentMilestoneEmail,
  buildShopVerificationEmail,
} from '@/lib/shop/email/templates';
import { enforceCheckoutCookieBudget } from './checkoutCookieBudget';
import {
  checkoutGrantCookieName,
  emailProofCookieName,
  canAccessCheckout,
  checkoutAddressHash,
  checkoutAttemptToken,
  createCheckoutGrant,
  matchesCheckoutProof,
  openCheckoutValue,
  readUpstreamEmailProof,
  sealCheckoutValue,
  type CheckoutEmailProof,
  type CheckoutGrant,
  CHECKOUT_BROWSER_COOKIE,
  bindCheckoutEmailProofOwner,
  isCheckoutEmailProofOwner,
} from './checkoutProof';
import { findEmailRecoveryCheckouts } from './checkoutRecovery/findEmailRecoveryCheckouts';
import { findUnresolvedPaidCheckoutsByEmail } from './checkoutRecovery/findUnresolvedPaidCheckouts';
import { mapRecoveryCheckoutSummary } from './checkoutRecovery/mapRecoveryCheckoutSummary';
import {
  consumeRecoveryChallenge,
  reserveRecoveryChallenge,
} from './checkoutRecovery/recoveryChallenges';
import { hashRecoveryOtp } from './checkoutRecovery/recoveryOtpUtils';
import { canReviewRecoveryCheckout, recoveryReviewResponse } from './checkoutRecovery/reviewPolicy';
import {
  checkoutInputFingerprint,
  readReviewedCheckoutQuote,
  requireMatchingReview,
  readReviewedCheckoutItemsHash,
  requireMatchingReviewItems,
  requireSavedCheckoutReview,
} from './checkoutReview';
import {
  canonicalReviewItemsHash,
  canonicalReviewLines,
  canonicalReviewPreviewTotals,
  CHECKOUT_REVIEW_VERSION,
} from './checkoutReviewLines';
import { confirmationPollingPlan, createConfirmationPollingAllowance } from './confirmationPolling';
import {
  classifyBuyerCorrectionFlag,
  CUSTOMER_ADDRESS_CORRECTION_ACTOR,
  CUSTOMER_ADDRESS_CORRECTION_REQUESTED,
  CUSTOMER_ADDRESS_CORRECTION_REVIEW,
} from './customerAddressCorrection';
import {
  customerUsAddressCorrectionSchema,
  getBuyerAddressCorrectionSetup,
} from './customerAddressCorrectionServer';
import {
  orderHistoryDetailPath,
  orderStatusBackLink,
  savedOrderStatusPath,
} from './customerOrderPaths';
import {
  toCustomerOrderStatus,
  type CustomerOrderStatusFields,
  type CustomerOrderStatusRow,
} from './customerOrderStatus';
import { getCustomerPostPurchaseStage, getCustomerRecoveryReason } from './customerRecoveryCopy';
import { getCustomerRecoveryRequestState } from './customerRecoveryRequestServer';
import {
  canReuseCheckoutEmailProof,
  checkoutEmailChallengeScope,
  matchesCheckoutEmailIdentity,
} from './djangoOrderIntent/checkoutEmailVerification';
import { handleDjangoOrderIntent } from './djangoOrderIntent/djangoOrderIntentServer';
import {
  calculateOrderPreviewTotals,
  formatOrderMoney,
  resolveOrderCurrency,
  shippingUsdCentsToMinor,
  unitUsdToMinor,
  type OrderCurrencyResolution,
} from './orderMoney';
import {
  createOrderViewingAccess,
  ORDER_VIEW_BROWSER_SECONDS,
  ORDER_VIEW_LINK_SECONDS,
  type OrderViewingRecord,
  type OrderViewingStore,
  type OrderViewingOrder,
} from './orderViewingAccess';
import { createOrderViewingFlow, type OrderViewingVerification } from './orderViewingFlow';
import {
  createOrderViewingStore,
  type OrderViewingPersistence,
  type OrderViewingStoredRow,
} from './orderViewingStore';
import { toOriginalCheckout, type OriginalCheckoutRow } from './originalCheckoutServer';
import { classifyPayPalCheckoutOrder } from './paypalCheckoutRecoveryServer';
import {
  mockPayPalCheckoutLookup,
  mockSavedCheckoutCatalog,
  awaitingPayPalApproval,
} from './paypalCheckoutRecoveryTestSupport';
import { CheckoutRequestError, checkoutRequestFailure, readCheckoutBody } from './serverRequest';

function inRequest<T>(req: NextRequest, run: () => Promise<T>) {
  const store = createRequestStoreForAPI(
    req,
    req.nextUrl,
    { tags: [], expirationsByCacheKind: new Map() },
    undefined,
    undefined,
    undefined,
  );
  return workAsyncStorage.run({ route: '/test' } as WorkStore, () =>
    workUnitAsyncStorage.run(store, run),
  );
}

async function accountCookie(userId: string) {
  const now = Math.floor(Date.now() / 1000);
  function token(kind: 'access' | 'refresh') {
    const claims = { token_type: kind, user_id: userId, iat: now - 1, exp: now + 300 };
    const payload = Buffer.from(JSON.stringify(claims)).toString('base64url');
    return `eyJhbGciOiJIUzI1NiJ9.${payload}.test`;
  }
  const { cookies } = await buildAuthSessionCookies({
    accessToken: token('access'),
    refreshToken: token('refresh'),
  });
  return cookies.map((cookie) => `${cookie.name}=${cookie.value}`).join('; ');
}

describe('checkout cookie budget', () => {
  function request(names: string[]) {
    return new Request('https://codexchristi.org/next-api/shop/checkout', {
      headers: { cookie: names.map((name) => `${name}=saved`).join('; ') },
    });
  }

  test('access grants retain the current cookie plus seven others and expire oldest entries only', () => {
    const names = Array.from({ length: 10 }, (_, index) =>
      checkoutGrantCookieName(`order-${index}`),
    );
    const current = names[0];
    const unrelated = [
      'session',
      'refreshToken',
      'checkout-browser',
      emailProofCookieName('intent-a'),
    ];
    const response = NextResponse.json({});
    enforceCheckoutCookieBudget(
      response.cookies,
      request([...unrelated, ...names]),
      current,
      'access',
    );
    const expired = response.cookies.getAll();
    assert.deepEqual(
      expired.map((cookie) => cookie.name),
      names.slice(1, 3),
    );
    assert.equal(
      expired.some((cookie) => cookie.name === current || unrelated.includes(cookie.name)),
      false,
    );
    for (const cookie of expired) {
      assert.equal(cookie.value, '');
      assert.equal(cookie.maxAge, 0);
      assert.equal(cookie.expires instanceof Date ? cookie.expires.getTime() : cookie.expires, 0);
      assert.equal(cookie.httpOnly, true);
      assert.equal(cookie.path, '/');
      assert.equal(cookie.sameSite, 'lax');
      assert.equal(cookie.domain, undefined);
    }
  });

  test('proofs retain the newly issued proof plus two others without pruning access/browser/auth cookies', () => {
    const names = Array.from({ length: 4 }, (_, index) => emailProofCookieName(`intent-${index}`));
    const current = emailProofCookieName('current');
    const response = NextResponse.json({});
    enforceCheckoutCookieBudget(
      response.cookies,
      request(['session', 'checkout-browser', checkoutGrantCookieName('active-order'), ...names]),
      current,
      'proof',
    );
    assert.deepEqual(
      response.cookies.getAll().map((cookie) => cookie.name),
      names.slice(0, 2),
    );
  });

  test('several grants issued in one response share one budget and preserve every new grant', () => {
    const old = Array.from({ length: 8 }, (_, index) => checkoutGrantCookieName(`old-${index}`));
    const req = request(old);
    const response = NextResponse.json({});
    const fresh = [checkoutGrantCookieName('new-a'), checkoutGrantCookieName('new-b')];
    for (const name of fresh) {
      enforceCheckoutCookieBudget(response.cookies, req, name, 'access');
      response.cookies.set(name, 'new-grant');
    }
    assert.deepEqual(
      response.cookies
        .getAll()
        .filter((cookie) => cookie.value === '')
        .map((cookie) => cookie.name),
      old.slice(0, 2),
    );
    for (const name of fresh) assert.equal(response.cookies.get(name)?.value, 'new-grant');
  });
});

describe('checkout proof', () => {
  const address = {
    shipping_address_line_1: '12 Main Road',
    shipping_address_line_2: '',
    shipping_city: 'Lagos',
    shipping_state: 'Lagos',
    shipping_country: 'NGA',
    zip_code: '100001',
  };
  const upstream = {
    success: true,
    data: {
      id: 'django-uuid',
      order_id: 'ORD-123',
      email: 'customer@example.com',
      address: '12 Main Road',
      address_2: '',
      city: 'Lagos',
      state: 'Lagos',
      country: 'NG',
      zip_code: '100001',
      otp_status: 'verified',
    },
  };
  const quote = { currency: 'USD', subtotal: 20, shipping: 5, total: 25 };

  function signingSecret(t: test.TestContext) {
    const previous = process.env.SESSION_SECRET;
    process.env.SESSION_SECRET = 'checkout-test-secret-with-at-least-32-bytes';
    t.after(() => {
      if (previous === undefined) delete process.env.SESSION_SECRET;
      else process.env.SESSION_SECRET = previous;
    });
  }

  test('only complete successful upstream evidence binds the verified email and exact address', () => {
    const proof = readUpstreamEmailProof(upstream, 'customer@example.com');
    assert.equal(matchesCheckoutProof(proof, ' Customer@Example.com ', address), true);
    assert.equal(matchesCheckoutProof(proof, 'other@example.com', address), false);
    assert.equal(
      matchesCheckoutProof(proof, proof.email, {
        ...address,
        shipping_address_line_1: '99 Other Road',
      }),
      false,
    );
    assert.equal(matchesCheckoutProof({ ...proof, verified: false }, proof.email, address), false);
    assert.throws(() => readUpstreamEmailProof({ ...upstream, success: false }, proof.email));
    assert.throws(() =>
      readUpstreamEmailProof(
        { success: true, data: { ...upstream.data, order_id: null } },
        proof.email,
      ),
    );
    assert.throws(() => readUpstreamEmailProof(upstream, 'attacker@example.com'));
    assert.equal(
      checkoutAddressHash(address),
      checkoutAddressHash({
        ...address,
        shipping_country: 'NG',
        shipping_address_line_1: ' 12 MAIN  ROAD ',
      }),
    );
  });

  test('proofs and grants reject tampering, expiry and cross-purpose reuse', (t) => {
    signingSecret(t);
    const proof = readUpstreamEmailProof(upstream, 'customer@example.com');
    const token = sealCheckoutValue(proof, 'email-proof', 60);
    assert.deepEqual(openCheckoutValue<CheckoutEmailProof>(token, 'email-proof'), proof);
    assert.equal(openCheckoutValue(token, 'access'), null);
    assert.equal(openCheckoutValue(token + 'x', 'email-proof'), null);
    assert.equal(
      openCheckoutValue(sealCheckoutValue(proof, 'email-proof', -1), 'email-proof'),
      null,
    );
  });

  test('attempt IDs stay stable across re-verification and are isolated by trusted browser scope', (t) => {
    signingSecret(t);
    const proof = {
      ...readUpstreamEmailProof(upstream, 'customer@example.com'),
      browserId: 'browser-a',
    };
    const attempt = 'a2ae19e4-f3e8-4f0c-a64e-357aab465c9e';
    const token = checkoutAttemptToken(attempt, proof);
    assert.equal(checkoutAttemptToken(attempt.toUpperCase(), proof), token);
    assert.equal(checkoutAttemptToken(attempt, { ...proof, intentUuid: 'other-intent' }), token);
    assert.notEqual(checkoutAttemptToken(attempt, { ...proof, browserId: 'browser-b' }), token);
    assert.throws(() => checkoutAttemptToken('known-value', proof), CheckoutRequestError);
  });

  test('guest login preserves its grant, account logout isolates payment grants, OTP grants only read status', (t) => {
    signingSecret(t);
    const guest = { orderToken: 'order-a', userId: null };
    const guestGrant = openCheckoutValue<CheckoutGrant>(
      createCheckoutGrant(guest, 'payment'),
      'access',
    );
    assert.equal(canAccessCheckout(guestGrant, guest, 'new-account', true), true);
    assert.equal(canAccessCheckout(guestGrant, { ...guest, orderToken: 'order-b' }, null), false);
    const account = { orderToken: 'account-order', userId: 'alice' };
    const accountGrant = openCheckoutValue<CheckoutGrant>(
      createCheckoutGrant(account, 'payment'),
      'access',
    );
    assert.equal(canAccessCheckout(accountGrant, account, null), false);
    assert.equal(canAccessCheckout(null, account, 'alice', true), true);
    assert.equal(canAccessCheckout(accountGrant, account, 'bob', true), false);
    const recovery = openCheckoutValue<CheckoutGrant>(
      createCheckoutGrant(account, 'status'),
      'access',
    );
    assert.equal(canAccessCheckout(recovery, account, null), true);
    assert.equal(canAccessCheckout(recovery, account, null, true), false);
  });

  test('review acknowledgment and exact canonical price changes are checked independently', () => {
    assert.throws(
      () => readReviewedCheckoutQuote({ acknowledged: false, quote }),
      CheckoutRequestError,
    );
    assert.throws(() =>
      readReviewedCheckoutQuote({ acknowledged: true, quote: { ...quote, total: NaN } }),
    );
    const snapshot = {
      currency: 'USD',
      subtotal: { value: '20.00' },
      shipping: { value: '5.00' },
      total: { value: '25.00' },
    } as CanonicalOrderSnapshot;
    requireMatchingReview(snapshot, readReviewedCheckoutQuote({ acknowledged: true, quote }));
    assert.throws(
      () => requireMatchingReview(snapshot, { ...quote, total: 24.99 }),
      (error: unknown) =>
        error instanceof CheckoutRequestError && error.code === 'CHECKOUT_REVIEW_CHANGED',
    );
    const input = {
      email: 'customer@example.com',
      name: 'Customer',
      address,
      quote,
      selections: [{ productId: 'p', variantId: 'v', quantity: 2 }],
    };
    const fingerprint = checkoutInputFingerprint(input);
    assert.equal(
      checkoutInputFingerprint({
        ...input,
        selections: [{ quantity: 2, variantId: 'v', productId: 'p', untrustedPrice: 0.01 }],
      }),
      fingerprint,
    );
    assert.notEqual(
      checkoutInputFingerprint({
        ...input,
        selections: [{ productId: 'p', variantId: 'v', quantity: 3 }],
      }),
      fingerprint,
    );
  });

  test('mutation guards reject foreign origins, malformed and oversized streamed JSON', async (t) => {
    const previous = process.env.NODE_ENV;
    Reflect.set(process.env, 'NODE_ENV', 'development');
    t.after(() => {
      if (previous === undefined) Reflect.deleteProperty(process.env, 'NODE_ENV');
      else Reflect.set(process.env, 'NODE_ENV', previous);
    });
    const request = (body: string, origin = 'http://192.168.1.5:3000') =>
      new Request('http://192.168.1.5:3000/next-api/shop/checkout', {
        method: 'POST',
        headers: { origin, host: '192.168.1.5:3000', 'content-type': 'application/json' },
        body,
      });
    assert.deepEqual(await readCheckoutBody(request('{"email":"ok"}')), { email: 'ok' });
    await assert.rejects(
      readCheckoutBody(request('{}', 'https://evil.test')),
      (error: unknown) => error instanceof CheckoutRequestError && error.status === 403,
    );
    await assert.rejects(readCheckoutBody(request('not-json')), CheckoutRequestError);
    await assert.rejects(
      readCheckoutBody(request('{"a":"' + 'x'.repeat(100) + '"}'), 64),
      (error: unknown) => error instanceof CheckoutRequestError && error.status === 413,
    );
  });
});

describe('find unresolved paid checkouts', () => {
  function ledgerRow(id: string, paid = false) {
    return {
      id,
      orderToken: `order-${id}`,
      capturePayload: {
        id: `capture-${id}`,
        status: paid ? 'COMPLETED' : 'DECLINED',
        amount: { currencyCode: 'USD', value: '25.00' },
      },
    };
  }

  type Query = {
    take: number;
    cursor?: { id: string };
    skip?: number;
    orderBy: unknown;
    select: { id: boolean };
  };

  function database(t: TestContext, rows: ReturnType<typeof ledgerRow>[]) {
    const previous = global.__paypalTxLedger__;
    const queries: Query[] = [];
    global.__paypalTxLedger__ = {
      paypalIntent: {
        findMany: async (query: Query) => {
          queries.push(query);
          assert.equal(query.take, 10, 'each database read stays bounded');
          assert.deepEqual(query.orderBy, [{ createdAt: 'desc' }, { id: 'desc' }]);
          assert.equal(query.select.id, true);
          const start = query.cursor
            ? rows.findIndex((row) => row.id === query.cursor?.id) + (query.skip ?? 0)
            : 0;
          return rows.slice(start, start + query.take);
        },
      },
    } as unknown as PrismaClient;
    t.after(() => {
      global.__paypalTxLedger__ = previous;
    });
    return queries;
  }

  test('older captured orders remain discoverable behind more than ten declined attempts', async (t) => {
    const declined = Array.from({ length: 21 }, (_, index) => ledgerRow(`new-${index}`));
    const olderPaid = ledgerRow('older-paid', true);
    const queries = database(t, [...declined, olderPaid]);

    const paid = await findUnresolvedPaidCheckoutsByEmail('customer@example.test');

    assert.deepEqual(
      paid.map((row) => row.orderToken),
      [olderPaid.orderToken],
    );
    assert.equal(queries.length, 3);
    assert.deepEqual(queries[1].cursor, { id: declined[9].id });
    assert.deepEqual(queries[2].cursor, { id: declined[19].id });
    assert.equal(queries[1].skip, 1);
  });

  test('paging terminates when full declined pages end without a completed capture', async (t) => {
    const queries = database(
      t,
      Array.from({ length: 20 }, (_, index) => ledgerRow(`declined-${index}`)),
    );

    assert.deepEqual(await findUnresolvedPaidCheckoutsByEmail('customer@example.test'), []);
    assert.equal(queries.length, 3, 'the final empty page ends the scan');
  });

  test('the three-order result limit stops scanning after enough completed captures', async (t) => {
    const rows = Array.from({ length: 30 }, (_, index) => ledgerRow(`paid-${index}`, true));
    const queries = database(t, rows);

    const paid = await findUnresolvedPaidCheckoutsByEmail('customer@example.test');

    assert.deepEqual(
      paid.map((row) => row.orderToken),
      rows.slice(0, 3).map((row) => row.orderToken),
    );
    assert.equal(queries.length, 1);
  });
});

describe('map recovery checkout summary', () => {
  function canonicalDraft(): CanonicalOrderSnapshotDraft {
    return {
      version: 'shop-alpha-order-v1',
      hashAlgorithm: 'sha256',
      createdAt: '2026-08-06T12:00:00.000Z',
      destination: { countryIso3: 'DEU', region: 'BE' },
      currency: 'EUR',
      lines: [
        {
          lineId: 'product:variant',
          productId: 'product',
          variantId: 'variant',
          supplierProductId: 'supplier-product',
          supplierVariantId: 'supplier-variant',
          sku: 'MERCHIZE-SKU',
          sellerSku: null,
          title: 'Trusted title',
          selectedOptions: [{ name: 'Size', value: 'M' }],
          imageUrl: 'https://example.test/item.jpg',
          quantity: 2,
          unitAmount: { currency: 'EUR', value: '10.00' },
          lineAmount: { currency: 'EUR', value: '20.00' },
          shippingAllocation: { currency: 'EUR', value: '5.00' },
        },
      ],
      subtotal: { currency: 'EUR', value: '20.00' },
      shipping: { currency: 'EUR', value: '5.00' },
      total: { currency: 'EUR', value: '25.00' },
    };
  }

  function recoveryRow() {
    return {
      orderToken: 'order-token-12345678',
      status: 'captured',
      cartSnapshot: [{ title: 'Untrusted title', quantity: 999 }],
      shippingSnapshot: {
        shipping_city: 'Berlin',
        shipping_state: 'UNTRUSTED-STATE',
        shipping_country: 'UNTRUSTED-COUNTRY',
      },
      authorizePayload: { amount: { value: '25.00', currencyCode: 'EUR' } },
      capturePayload: {
        id: 'capture-1',
        status: 'COMPLETED',
        finalCapture: true,
        amount: { value: '0.01', currencyCode: 'USD' },
      },
      receiptLink: null,
      receiptFile: null,
      djangoPaymentSaveCustomId: null,
      lastErrorCode: null,
      lastErrorMessage: null,
      createdAt: new Date('2026-08-06T12:00:00.000Z'),
      updatedAt: new Date('2026-08-06T12:05:00.000Z'),
    };
  }

  test('customer recovery summaries prefer valid canonical order and destination data', () => {
    const snapshot = finalizeCanonicalOrderSnapshot(canonicalDraft());
    const summary = mapRecoveryCheckoutSummary({
      ...recoveryRow(),
      canonicalOrderSnapshot: snapshot,
      canonicalOrderSnapshotVersion: snapshot.version,
      canonicalOrderSnapshotHash: snapshot.hash,
    });

    assert.equal(summary.itemCount, 2);
    assert.deepEqual(summary.itemTitles, ['Trusted title']);
    assert.equal(summary.itemSummaryLabel, 'Trusted title');
    assert.equal(summary.shippingSummaryLabel, 'Berlin, BE, DEU');
    assert.equal(summary.paidAmountLabel, '$0.01');
    assert.equal(
      summary.message,
      'Your payment was received, but its amount requires review before fulfillment.',
    );
  });

  test('customer recovery summaries do not restore a raw state when canonical region is null', () => {
    const draft = canonicalDraft();
    draft.destination.region = null;
    const snapshot = finalizeCanonicalOrderSnapshot(draft);
    const summary = mapRecoveryCheckoutSummary({
      ...recoveryRow(),
      canonicalOrderSnapshot: snapshot,
      canonicalOrderSnapshotVersion: snapshot.version,
      canonicalOrderSnapshotHash: snapshot.hash,
    });

    assert.equal(summary.shippingSummaryLabel, 'Berlin, DEU');
  });

  test('customer recovery summaries preserve raw-cart behavior for all-null legacy rows', () => {
    const summary = mapRecoveryCheckoutSummary({
      ...recoveryRow(),
      canonicalOrderSnapshot: null,
      canonicalOrderSnapshotVersion: null,
      canonicalOrderSnapshotHash: null,
    });

    assert.equal(summary.itemCount, 999);
    assert.deepEqual(summary.itemTitles, ['Untrusted title']);
    assert.equal(summary.shippingSummaryLabel, 'Berlin, UNTRUSTED-STATE, UNTRUSTED-COUNTRY');
    assert.equal(summary.paidAmountLabel, '$0.01');
  });

  test('customer recovery summaries stay inspectable but never use cart for partial canonical rows', () => {
    const summary = mapRecoveryCheckoutSummary({
      ...recoveryRow(),
      canonicalOrderSnapshot: null,
      canonicalOrderSnapshotVersion: 'shop-alpha-order-v1',
      canonicalOrderSnapshotHash: null,
    });

    assert.equal(summary.itemCount, 0);
    assert.deepEqual(summary.itemTitles, []);
    assert.equal(summary.itemSummaryLabel, null);
    assert.equal(summary.shippingSummaryLabel, null);
    assert.equal(summary.paidAmountLabel, '$0.01');
    assert.equal(
      summary.message,
      'Your payment was received, but its amount requires review before fulfillment.',
    );
  });
});

describe('recovery challenges', () => {
  type Challenge = {
    id: string;
    email: string;
    otpHash: string;
    expiresAt: Date;
    consumedAt: Date | null;
    attemptCount: number;
    createdAt: Date;
  };
  type ChallengeWhere = {
    email?: string;
    consumedAt?: null;
    otpHash?: { startsWith?: string; not?: { startsWith: string } };
  };

  function database(t: TestContext, initial: Challenge[] = []) {
    const previous = global.__paypalTxLedger__;
    const oldSecret = process.env.CHECKOUT_RECOVERY_OTP_SECRET;
    process.env.CHECKOUT_RECOVERY_OTP_SECRET = 'recovery-test-secret';
    const rows = initial;
    let pending = Promise.resolve();
    let locks = 0;
    const matching = (where: ChallengeWhere = {}) =>
      rows
        .filter(
          (row) =>
            (!where.email || row.email === where.email) &&
            (where.consumedAt !== null || (!row.consumedAt && row.expiresAt > new Date())) &&
            (!where.otpHash?.startsWith || row.otpHash.startsWith(where.otpHash.startsWith)) &&
            (!where.otpHash?.not || !row.otpHash.startsWith(where.otpHash.not.startsWith)),
        )
        .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
    const tx = {
      $executeRaw: async (strings: TemplateStringsArray, key: string) => {
        assert.match(strings.join('?'), /pg_advisory_xact_lock\(hashtextextended/u);
        assert.match(key, /^checkout-recovery:/u);
        locks += 1;
        return 1;
      },
      checkoutRecoveryOtpChallenge: {
        findMany: async ({ where }: { where: ChallengeWhere }) => matching(where).slice(0, 3),
        findFirst: async ({ where }: { where: ChallengeWhere }) => matching(where)[0] ?? null,
        create: async ({ data }: { data: Pick<Challenge, 'email' | 'otpHash' | 'expiresAt'> }) => {
          const row = {
            ...data,
            id: String(rows.length),
            attemptCount: 0,
            consumedAt: null,
            createdAt: new Date(),
          };
          rows.push(row);
          return row;
        },
        updateMany: async ({
          where,
          data,
        }: {
          where: { id: string; attemptCount: number };
          data: { consumedAt?: Date };
        }) => {
          const row = rows.find(
            (item) =>
              item.id === where.id &&
              item.attemptCount === where.attemptCount &&
              !item.consumedAt &&
              item.expiresAt > new Date(),
          );
          if (!row) return { count: 0 };
          row.attemptCount += 1;
          if (data.consumedAt) row.consumedAt = data.consumedAt;
          return { count: 1 };
        },
      },
    };
    const fake = {
      $transaction: async <T>(run: (client: typeof tx) => Promise<T>) => {
        const before = pending;
        let release!: () => void;
        pending = new Promise<void>((resolve) => {
          release = resolve;
        });
        await before;
        try {
          return await run(tx);
        } finally {
          release();
        }
      },
    };
    global.__paypalTxLedger__ = fake as unknown as PrismaClient;
    t.after(() => {
      global.__paypalTxLedger__ = previous;
      if (oldSecret === undefined) delete process.env.CHECKOUT_RECOVERY_OTP_SECRET;
      else process.env.CHECKOUT_RECOVERY_OTP_SECRET = oldSecret;
    });
    return { rows, locks: () => locks };
  }

  test('parallel issuance reserves one challenge and reuses its cooldown', async (t) => {
    const db = database(t);
    const results = await Promise.all(
      Array.from({ length: 12 }, () => reserveRecoveryChallenge('customer@example.com')),
    );
    assert.equal(results.filter((result) => result.otp).length, 1);
    assert.equal(db.rows.length, 1);
    assert.equal(db.locks(), 12);
  });

  test('parallel wrong guesses cannot exceed the five-attempt budget', async (t) => {
    const db = database(t);
    await reserveRecoveryChallenge('customer@example.com');
    db.rows[0].otpHash = hashRecoveryOtp('123456');
    const results = await Promise.all(
      Array.from({ length: 20 }, () => consumeRecoveryChallenge('customer@example.com', '000000')),
    );
    assert.equal(db.rows[0].attemptCount, 5);
    assert.ok(db.rows[0].consumedAt);
    assert.equal(results.includes('verified'), false);
    assert.equal((await reserveRecoveryChallenge('customer@example.com')).otp, null);
  });

  test('a correct recovery code is consumed once across parallel verification requests', async (t) => {
    const db = database(t);
    const challenge = await reserveRecoveryChallenge('customer@example.com');
    const results = await Promise.all(
      Array.from({ length: 10 }, () =>
        consumeRecoveryChallenge('customer@example.com', challenge.otp!),
      ),
    );
    assert.equal(results.filter((result) => result === 'verified').length, 1);
    assert.equal(db.rows[0].attemptCount, 1);
  });

  test('checkout email codes cannot verify recovery or another checkout context', async (t) => {
    const db = database(t);
    const challenge = await reserveRecoveryChallenge(
      'customer@example.com',
      'browser/intent/address',
    );
    assert.ok(challenge.otp);
    assert.match(db.rows[0].otpHash, /^checkout-email:[a-f0-9]{64}:[a-f0-9]{64}$/u);
    assert.equal(await consumeRecoveryChallenge('customer@example.com', challenge.otp!), 'invalid');
    assert.equal(
      await consumeRecoveryChallenge(
        'customer@example.com',
        challenge.otp!,
        'different-browser/intent/address',
      ),
      'invalid',
    );
    assert.equal(db.rows[0].attemptCount, 0);
    assert.equal(
      await consumeRecoveryChallenge(
        'customer@example.com',
        challenge.otp!,
        'browser/intent/address',
      ),
      'verified',
    );
    assert.equal(
      await consumeRecoveryChallenge(
        'customer@example.com',
        challenge.otp!,
        'browser/intent/address',
      ),
      'invalid',
    );
  });

  test('checkout codes keep the email-wide resend cooldown and per-code guess budget', async (t) => {
    const db = database(t);
    const challenge = await reserveRecoveryChallenge('customer@example.com', 'checkout-one');
    const blocked = await reserveRecoveryChallenge('customer@example.com', 'checkout-two');
    assert.equal(blocked.otp, null);
    assert.equal(blocked.hasActiveChallenge, false);
    assert.equal(db.rows.length, 1);
    const results = await Promise.all(
      Array.from({ length: 12 }, () =>
        consumeRecoveryChallenge('customer@example.com', 'invalid', 'checkout-one'),
      ),
    );
    assert.equal(results.includes('verified'), false);
    assert.equal(db.rows[0].attemptCount, 5);
    assert.ok(challenge.otp);
    assert.equal(
      await consumeRecoveryChallenge('customer@example.com', challenge.otp!, 'checkout-one'),
      'invalid',
    );
  });
});

describe('review policy', () => {
  const email = 'customer@example.test';
  const row = {
    orderToken: 'paid-order',
    userId: null as string | null,
    customerEmail: email,
    status: 'captured',
    cartSnapshot: [{ title: 'Earlier purchase', quantity: 1 }],
    shippingSnapshot: {},
    canonicalOrderSnapshot: null,
    canonicalOrderSnapshotVersion: null,
    canonicalOrderSnapshotHash: null,
    authorizePayload: {},
    capturePayload: {
      id: 'CAPTURE-1',
      status: 'COMPLETED',
      amount: { value: '25.00', currency_code: 'USD' },
    },
    receiptLink: null,
    receiptFile: null,
    djangoPaymentSaveCustomId: null,
    lastErrorCode: null,
    lastErrorMessage: null,
    createdAt: new Date('2026-10-27T12:00:00Z'),
    updatedAt: new Date('2026-10-27T12:00:00Z'),
  };
  const proof = {
    ownerId: null as string | null | undefined,
    verified: true,
    email,
    intentUuid: 'verified-intent',
    browserId: 'verified-browser',
    orderId: 'DJANGO-ORDER',
    addressHash: 'verified-address',
  };
  const access = {
    email,
    userId: null,
    grant: null,
    emailProof: null,
    browserId: null,
  };

  function database(t: TestContext, client: unknown) {
    const previous = global.__paypalTxLedger__;
    global.__paypalTxLedger__ = client as PrismaClient;
    t.after(() => {
      global.__paypalTxLedger__ = previous;
    });
  }

  function configureSigning(t: TestContext) {
    const previous = process.env.SESSION_SECRET;
    process.env.SESSION_SECRET = 'checkout-recovery-review-test-secret-at-least-32-bytes';
    t.after(() => {
      if (previous === undefined) delete process.env.SESSION_SECRET;
      else process.env.SESSION_SECRET = previous;
    });
  }

  async function start(body: unknown, cookie = '') {
    const request = new NextRequest('http://localhost:3000/next-api/shop/checkout/recovery/start', {
      method: 'POST',
      headers: {
        host: 'localhost:3000',
        origin: 'http://localhost:3000',
        'content-type': 'application/json',
        cookie,
      },
      body: JSON.stringify(body),
    });
    return inRequest(request, () => startCheckoutRecovery(request));
  }

  test('review accepts the owning account or exact checkout access without another email code', () => {
    assert.equal(
      canReviewRecoveryCheckout({ ...row, userId: 'owner' }, { ...access, userId: 'owner' }),
      true,
    );
    assert.equal(
      canReviewRecoveryCheckout({ ...row, userId: 'owner' }, { ...access, userId: 'other' }),
      false,
    );
    const grant = {
      orderToken: row.orderToken,
      ownerId: null,
      viewerId: null,
      mode: 'status' as const,
    };
    assert.equal(canReviewRecoveryCheckout(row, { ...access, grant }), true);
    assert.equal(
      canReviewRecoveryCheckout(row, {
        ...access,
        grant: { ...grant, orderToken: 'another-order' },
      }),
      false,
    );
  });

  test('email-proof review requires verified email, exact intent and current browser together', () => {
    const trusted = {
      ...access,
      emailProof: proof,
      browserId: proof.browserId,
      intentUuid: proof.intentUuid,
    };
    assert.equal(canReviewRecoveryCheckout(row, trusted), true);
    for (const changed of [
      { emailProof: { ...proof, verified: false } },
      { emailProof: { ...proof, email: 'someone@example.test' } },
      { intentUuid: 'other-intent' },
      { browserId: 'other-browser' },
      { browserId: null },
    ])
      assert.equal(canReviewRecoveryCheckout(row, { ...trusted, ...changed }), false);
    assert.equal(
      canReviewRecoveryCheckout({ ...row, customerEmail: 'someone@example.test' }, trusted),
      false,
    );
    assert.deepEqual(recoveryReviewResponse([]), { ok: true, recoveryRequired: false });
  });

  test('account-issued proof stays with its account and legacy proof cannot reveal orders', () => {
    const trusted = {
      ...access,
      emailProof: { ...proof, ownerId: 'alice' },
      browserId: proof.browserId,
      intentUuid: proof.intentUuid,
      userId: 'alice',
    };
    assert.equal(canReviewRecoveryCheckout(row, trusted), true);
    for (const userId of ['bob', null])
      assert.equal(canReviewRecoveryCheckout(row, { ...trusted, userId }), false);
    assert.equal(
      canReviewRecoveryCheckout(row, { ...trusted, emailProof: { ...proof, ownerId: undefined } }),
      false,
    );
    assert.equal(
      canReviewRecoveryCheckout({ ...row, userId: 'alice' }, { ...trusted, emailProof: null }),
      true,
    );
  });

  test('review binds a guest proof to the first signed-in account without extending it again', async (t) => {
    configureSigning(t);
    database(t, { paypalIntent: { findMany: async () => [row] } });
    const proofName = emailProofCookieName(proof.intentUuid);
    const browserCookie = `${CHECKOUT_BROWSER_COOKIE}=${sealCheckoutValue(proof.browserId, 'browser', 60)}`;
    const guestCookie = `${proofName}=${sealCheckoutValue(proof, 'email-proof', 60)}`;
    const body = { email, mode: 'review', intentUuid: proof.intentUuid };
    const signedIn = await start(
      body,
      `${await accountCookie('alice')}; ${browserCookie}; ${guestCookie}`,
    );
    assert.equal((await signedIn.json()).recoveryVerified, true);
    const updated = signedIn.cookies.get(proofName);
    assert.ok(updated);
    assert.equal(
      openCheckoutValue<CheckoutEmailProof>(updated.value, 'email-proof')?.ownerId,
      'alice',
    );
    const boundCookie = `${proofName}=${updated.value}`;

    const repeated = await start(
      body,
      `${await accountCookie('alice')}; ${browserCookie}; ${boundCookie}`,
    );
    assert.equal(repeated.cookies.has(proofName), false);
    for (const session of [await accountCookie('bob'), '']) {
      const switched = await start(body, `${session}; ${browserCookie}; ${boundCookie}`);
      assert.deepEqual(await switched.json(), { ok: true, recoveryRequired: false });
      assert.equal(switched.cookies.getAll().length, 0);
    }
  });

  test('review returns the same private empty response for unknown and unauthorized emails without sending mail', async (t) => {
    configureSigning(t);
    let rows = [row];
    database(t, { paypalIntent: { findMany: async () => rows } });
    const fetch = t.mock.method(globalThis, 'fetch', async () => {
      throw new Error('Review must not send mail');
    });
    for (const existing of [true, false]) {
      rows = existing ? [row] : [];
      const response = await start({ email, mode: 'review' });
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { ok: true, recoveryRequired: false });
      assert.equal(response.headers.get('cache-control'), 'private, no-store');
    }
    assert.equal(fetch.mock.callCount(), 0);
  });

  test('a browser-bound email proof reveals only matching rows and grants read-only order access', async (t) => {
    configureSigning(t);
    database(t, {
      paypalIntent: {
        findMany: async () => [
          row,
          { ...row, orderToken: 'other', customerEmail: 'other@example.test' },
        ],
      },
    });
    const cookie = `${CHECKOUT_BROWSER_COOKIE}=${sealCheckoutValue(proof.browserId, 'browser', 60)}; ${emailProofCookieName(proof.intentUuid)}=${sealCheckoutValue(proof, 'email-proof', 60)}`;
    const response = await start({ email, mode: 'review', intentUuid: proof.intentUuid }, cookie);
    const payload = await response.json();
    assert.equal(response.status, 200);
    assert.equal(payload.recoveryVerified, true);
    assert.deepEqual(
      payload.checkouts.map((item: { orderToken: string }) => item.orderToken),
      [row.orderToken],
    );
    assert.match(response.headers.get('set-cookie') ?? '', /checkout-access-.*HttpOnly/u);
  });

  test('expired server email evidence never reveals a paid checkout', async (t) => {
    configureSigning(t);
    database(t, { paypalIntent: { findMany: async () => [row] } });
    const cookie = `${CHECKOUT_BROWSER_COOKIE}=${sealCheckoutValue(proof.browserId, 'browser', 60)}; ${emailProofCookieName(proof.intentUuid)}=${sealCheckoutValue(proof, 'email-proof', -60)}`;
    const response = await start({ email, mode: 'review', intentUuid: proof.intentUuid }, cookie);
    assert.deepEqual(await response.json(), { ok: true, recoveryRequired: false });
  });

  test('explicit code requests never query paid-order existence and return the same result', async (t) => {
    const latest = {
      createdAt: new Date(),
      expiresAt: new Date(Date.now() + 600_000),
      otpHash: 'legacy-recovery-hash',
    };
    database(t, {
      $transaction: async (run: (tx: unknown) => Promise<unknown>) =>
        run({
          $executeRaw: async () => 1,
          checkoutRecoveryOtpChallenge: {
            findMany: async () => [latest],
            findFirst: async () => latest,
          },
        }),
    });
    for (const body of [
      { email },
      { email: 'unknown@example.test', mode: 'send-code', orderToken: 'unknown-order' },
    ]) {
      const response = await start(body);
      const payload = await response.json();
      assert.equal(response.status, 200);
      assert.equal(payload.recoveryRequired, true);
      assert.equal(payload.checkouts, undefined);
    }
  });

  test('another OTP scope cannot make recovery claim that a usable code was sent', async (t) => {
    const latest = {
      createdAt: new Date(),
      expiresAt: new Date(Date.now() + 600_000),
      otpHash: 'checkout-email:another-scope:hash',
    };
    database(t, {
      $transaction: async (run: (tx: unknown) => Promise<unknown>) =>
        run({
          $executeRaw: async () => 1,
          checkoutRecoveryOtpChallenge: {
            findMany: async () => [latest],
            findFirst: async () => latest,
          },
        }),
    });
    const response = await start({ email, mode: 'send-code' });
    assert.equal(response.status, 429);
    assert.match((await response.json()).message, /wait/u);
  });

  test('unresolved lookup uses bounded authoritative ledger evidence regardless of stale projections', async (t) => {
    let query: unknown;
    database(t, {
      paypalIntent: {
        findMany: async (input: unknown) => {
          query = input;
          return [
            row,
            {
              ...row,
              orderToken: 'not-paid',
              capturePayload: { ...row.capturePayload, status: 'PENDING' },
            },
          ];
        },
      },
    });
    const rows = await findUnresolvedPaidCheckoutsByEmail(` ${email.toUpperCase()} `);
    assert.deepEqual(
      rows.map((item) => item.orderToken),
      [row.orderToken],
    );
    const input = query as {
      where: {
        customerEmail: string;
        processingCompletedAt: null;
        status: { in: string[] };
        djangoOrderIntentVerifyPayload: unknown;
      };
      take: number;
      select: { userId: boolean };
    };
    assert.equal(input.where.customerEmail, email);
    assert.equal(input.where.processingCompletedAt, null);
    assert.ok(!input.where.status.in.includes('completed'));
    assert.ok(!input.where.status.in.includes('refunded'));
    assert.ok(input.where.djangoOrderIntentVerifyPayload);
    assert.equal(input.take, 10);
    assert.equal(input.select.userId, true);
  });

  test('exact recovery normalizes email and requires completed capture evidence', async (t) => {
    let found: typeof row | null = row;
    database(t, { paypalIntent: { findUnique: async () => found } });
    assert.equal(
      (await findEmailRecoveryCheckouts(` ${email.toUpperCase()} `, row.orderToken)).length,
      1,
    );
    assert.deepEqual(await findEmailRecoveryCheckouts('other@example.test', row.orderToken), []);
    found = { ...row, capturePayload: { ...row.capturePayload, status: 'PENDING' } };
    assert.deepEqual(await findEmailRecoveryCheckouts(email, row.orderToken), []);
    found = null;
    assert.deepEqual(await findEmailRecoveryCheckouts(email, row.orderToken), []);
  });
});

describe('checkout review lines', () => {
  function draft(): CanonicalOrderSnapshotDraft {
    return {
      version: 'shop-alpha-order-v1',
      hashAlgorithm: 'sha256',
      createdAt: '2026-11-21T00:00:00.000Z',
      destination: { countryIso3: 'USA', region: null },
      currency: 'USD',
      lines: [
        {
          lineId: 'p:v',
          productId: 'p',
          variantId: 'v',
          supplierProductId: 'private-product',
          supplierVariantId: 'private-variant',
          sku: 'PRIVATE-SKU',
          sellerSku: null,
          title: 'Verified shirt',
          selectedOptions: [
            { name: 'Size', value: 'M' },
            { name: 'Color', value: 'Blue' },
          ],
          imageUrl: 'https://private.invalid/image.jpg',
          quantity: 2,
          unitAmount: { currency: 'USD', value: '10.00' },
          lineAmount: { currency: 'USD', value: '20.00' },
          shippingAllocation: { currency: 'USD', value: '5.00' },
        },
      ],
      subtotal: { currency: 'USD', value: '20.00' },
      shipping: { currency: 'USD', value: '5.00' },
      total: { currency: 'USD', value: '25.00' },
    };
  }

  test('review lines expose the exact server purchase without supplier details', () => {
    const snapshot = finalizeCanonicalOrderSnapshot(draft());
    assert.deepEqual(canonicalReviewLines(snapshot), [
      {
        productId: 'p',
        variantId: 'v',
        title: 'Verified shirt',
        selectedOptions: [
          { name: 'Color', value: 'Blue' },
          { name: 'Size', value: 'M' },
        ],
        quantity: 2,
        unitAmount: '10.00',
        lineAmount: '20.00',
      },
    ]);
    assert.doesNotMatch(
      JSON.stringify(canonicalReviewLines(snapshot)),
      /PRIVATE|private|sku|supplier|image/,
    );
    assert.deepEqual(canonicalReviewPreviewTotals(snapshot, 1), {
      currency: 'USD',
      multiplier: 1,
      retailPriceTotalNum: 20,
      shippingPriceNum: 5,
      totalPriceNum: 25,
      linePricesByVariantId: { v: { unitPriceNum: 10, lineTotalNum: 20 } },
    });
  });

  test('review hash ignores timestamps and supplier details and normalizes option and line order', () => {
    const first = draft();
    first.lines.push({ ...first.lines[0], lineId: 'q:w', productId: 'q', variantId: 'w' });
    first.subtotal.value = '40.00';
    first.shipping.value = '10.00';
    first.total.value = '50.00';
    const second = structuredClone(first);
    second.createdAt = '2026-11-22T00:00:00.000Z';
    second.lines.reverse();
    second.lines.forEach((line) => {
      line.selectedOptions.reverse();
      line.sku = 'OTHER-SKU';
      line.imageUrl = '/other.jpg';
    });
    assert.equal(
      canonicalReviewItemsHash(finalizeCanonicalOrderSnapshot(first)),
      canonicalReviewItemsHash(finalizeCanonicalOrderSnapshot(second)),
    );
  });

  test('same-price changes to product, variant, title, options and quantity change the review hash', () => {
    const original = finalizeCanonicalOrderSnapshot(draft());
    for (const change of [
      { productId: 'another-product' },
      { variantId: 'another-variant' },
      { title: 'Another shirt' },
      { selectedOptions: [{ name: 'Size', value: 'L' }] },
      { quantity: 1, unitAmount: { currency: 'USD', value: '20.00' } },
    ]) {
      const changed = draft();
      Object.assign(changed.lines[0], change);
      assert.notEqual(
        canonicalReviewItemsHash(finalizeCanonicalOrderSnapshot(changed)),
        canonicalReviewItemsHash(original),
      );
    }
  });

  test('review totals preserve zero-digit amounts and reject unsafe display numbers', () => {
    const zero = draft();
    zero.currency = 'JPY';
    for (const money of [
      zero.subtotal,
      zero.shipping,
      zero.total,
      zero.lines[0].unitAmount,
      zero.lines[0].lineAmount,
      zero.lines[0].shippingAllocation,
    ]) {
      money.currency = 'JPY';
      money.value = String(Number(money.value) * 100);
    }
    const snapshot = finalizeCanonicalOrderSnapshot(zero);
    assert.equal(canonicalReviewPreviewTotals(snapshot, 150).totalPriceNum, 2500);
    const unsafe = draft();
    unsafe.lines[0].quantity = 1;
    unsafe.lines[0].unitAmount.value =
      unsafe.lines[0].lineAmount.value =
      unsafe.subtotal.value =
        '90071992547410.00';
    unsafe.total.value = '90071992547415.00';
    assert.throws(
      () => canonicalReviewPreviewTotals(finalizeCanonicalOrderSnapshot(unsafe), 1),
      RangeError,
    );
  });

  test('new reviews require an exact well-formed item hash, while explicit legacy retries may omit it', () => {
    const snapshot = finalizeCanonicalOrderSnapshot(draft());
    assert.equal(readReviewedCheckoutItemsHash({}), undefined);
    for (const itemsHash of [null, '', 'wrong', 'A'.repeat(64)])
      assert.throws(() => readReviewedCheckoutItemsHash({ itemsHash }), CheckoutRequestError);
    assert.throws(() => requireMatchingReviewItems(snapshot, undefined), CheckoutRequestError);
    assert.throws(
      () => requireMatchingReviewItems(snapshot, '0'.repeat(64)),
      (error) => error instanceof CheckoutRequestError && error.code === 'CHECKOUT_REVIEW_CHANGED',
    );
    requireMatchingReviewItems(snapshot, canonicalReviewItemsHash(snapshot));
    requireMatchingReviewItems(snapshot, undefined, true);
  });

  test('persisted v2 acknowledgement binds policy, time, canonical snapshot, displayed items and quote', () => {
    const snapshot = finalizeCanonicalOrderSnapshot(draft());
    const review = {
      version: CHECKOUT_REVIEW_VERSION,
      acknowledgedAt: '2026-11-21T00:00:00.000Z',
      canonicalSnapshotHash: snapshot.hash,
      itemsHash: canonicalReviewItemsHash(snapshot),
      requestFingerprint: 'a'.repeat(64),
      quote: { currency: 'USD', subtotal: 20, shipping: 5, total: 25 },
    };
    requireSavedCheckoutReview(snapshot, { verified: true, review });
    for (const change of [
      { version: 'unknown' },
      { acknowledgedAt: 'yesterday' },
      { canonicalSnapshotHash: '0'.repeat(64) },
      { itemsHash: undefined },
      { itemsHash: '0'.repeat(64) },
      { requestFingerprint: '' },
      { quote: { ...review.quote, total: 24.99 } },
      { version: 'checkout-review-v1' },
    ])
      assert.throws(
        () =>
          requireSavedCheckoutReview(snapshot, {
            verified: true,
            review: { ...review, ...change },
          }),
        CheckoutRequestError,
      );
    assert.throws(
      () => requireSavedCheckoutReview(null, { verified: true, review }),
      CheckoutRequestError,
    );
    assert.throws(
      () => requireSavedCheckoutReview(snapshot, { verified: false, review }),
      CheckoutRequestError,
    );
    const { canonicalSnapshotHash, itemsHash, ...legacyReview } = review;
    assert.ok(canonicalSnapshotHash && itemsHash);
    requireSavedCheckoutReview(snapshot, {
      verified: true,
      review: { ...legacyReview, version: 'checkout-review-v1' },
    });
    for (const payload of [
      null,
      { verified: true },
      { verified: true, review: { version: 'checkout-review-v1' } },
    ])
      assert.throws(() => requireSavedCheckoutReview(snapshot, payload), CheckoutRequestError);
    requireSavedCheckoutReview(null, null);
  });
});

describe('confirmation polling', () => {
  const order = { orderToken: 'test-order', status: 'payment_saved' };

  test('paid orders keep checking saved status after the payment flow finishes or pauses', () => {
    assert.deepEqual(confirmationPollingPlan({ ...order, status: 'completed' }, 'completed'), {
      phase: 'fulfillment',
      delay: 30_000,
      limit: 20,
    });
    assert.deepEqual(
      confirmationPollingPlan({ ...order, postPurchaseStage: 'awaiting_preparation' }, 'error'),
      {
        phase: 'fulfillment',
        delay: 30_000,
        limit: 20,
      },
    );
    assert.deepEqual(confirmationPollingPlan({ ...order, recoveryRequest: 'queued' }, 'error'), {
      phase: 'recovery',
      delay: 15_000,
      limit: 8,
    });
    assert.equal(confirmationPollingPlan({ ...order, status: 'refunded' }, 'error'), null);
    assert.equal(
      confirmationPollingPlan({ ...order, postPurchaseStage: 'delivered' }, 'completed'),
      null,
    );
  });

  test('unresolved payments keep the fast five-second polling plan', () => {
    assert.deepEqual(
      confirmationPollingPlan({ ...order, status: 'intent_created' }, 'processing'),
      {
        phase: 'payment',
        delay: 5000,
        limit: 24,
      },
    );
  });

  const plans = [
    { phase: 'payment', delay: 5000, limit: 24 },
    { phase: 'recovery', delay: 15_000, limit: 8 },
    { phase: 'fulfillment', delay: 30_000, limit: 20 },
  ] as const;

  test('automatic confirmation reads stop at each phase allowance', () => {
    const allowance = createConfirmationPollingAllowance();
    for (const plan of plans) {
      for (let count = 0; count < plan.limit; count++) {
        assert.equal(allowance.canRead(plan), true, `${plan.phase} read ${count + 1}`);
        assert.equal(allowance.canRead(plan), true, 'Checking does not spend an automatic read');
        assert.equal(allowance.takeRead(plan), true);
      }
      assert.equal(allowance.canRead(plan), false);
      assert.equal(allowance.takeRead(plan), false);
    }
    for (const plan of plans) {
      assert.equal(allowance.canRead({ ...plan }), false, 'Returning cannot refill a spent phase');
      assert.equal(allowance.takeRead({ ...plan }), false);
    }
  });

  test('switching phases preserves the reads already spent in each one', () => {
    const allowance = createConfirmationPollingAllowance();
    const [payment, recovery] = plans;
    assert.equal(allowance.takeRead(payment), true);
    assert.equal(allowance.takeRead(recovery), true);
    for (let count = 1; count < payment.limit; count++)
      assert.equal(allowance.takeRead({ ...payment }), true);
    assert.equal(allowance.canRead(payment), false);
    assert.equal(allowance.takeRead(payment), false);
    for (let count = 1; count < recovery.limit; count++)
      assert.equal(allowance.takeRead({ ...recovery }), true);
    assert.equal(allowance.canRead(recovery), false);
    assert.equal(allowance.takeRead(recovery), false);
  });

  test('an inactive plan cannot read or spend another phase allowance', () => {
    const allowance = createConfirmationPollingAllowance();
    const payment = plans[0];
    assert.equal(allowance.canRead(null), false);
    assert.equal(allowance.takeRead(null), false);
    assert.equal(allowance.canRead(payment), true);
    assert.equal(allowance.takeRead(payment), true);
    assert.equal(allowance.canRead(null), false);
    assert.equal(allowance.takeRead(null), false);
    for (let count = 1; count < payment.limit; count++)
      assert.equal(allowance.takeRead(payment), true);
    assert.equal(allowance.takeRead(payment), false);
  });

  test('changing the delay within a phase cannot renew its allowance', () => {
    const allowance = createConfirmationPollingAllowance();
    const payment = plans[0];
    for (let count = 0; count < payment.limit - 1; count++)
      assert.equal(allowance.takeRead(payment), true);
    const retimed = { ...payment, delay: 10_000 };
    assert.equal(allowance.canRead(retimed), true);
    assert.equal(allowance.takeRead(retimed), true);
    assert.equal(allowance.canRead(payment), false);
    assert.equal(allowance.takeRead(payment), false);
    assert.equal(allowance.canRead(retimed), false);
    assert.equal(allowance.takeRead(retimed), false);
  });

  test('a separate view starts with fresh allowances without refilling an earlier view', () => {
    const earlier = createConfirmationPollingAllowance();
    for (const plan of plans)
      for (let count = 0; count < plan.limit; count++) assert.equal(earlier.takeRead(plan), true);
    const fresh = createConfirmationPollingAllowance();
    for (const plan of plans) {
      assert.equal(earlier.canRead(plan), false);
      assert.equal(fresh.canRead(plan), true);
      assert.equal(fresh.takeRead(plan), true);
      assert.equal(earlier.takeRead(plan), false);
    }
  });
});

describe('customer address correction', () => {
  const correction = {
    line1: '10 Example Lane',
    line2: 'Unit 2',
    city: 'Example City',
    state: 'California',
    postalCode: '90001-1234',
    confirmed: true,
  };

  function order() {
    const amount = { value: '40.00', currencyCode: 'USD' };
    return {
      orderToken: 'fixture-address-correction',
      userId: null,
      status: 'fulfillment_attention_required',
      lastErrorCode: 'MERCHIZE_ADDRESS_INVALID',
      updatedAt: new Date(),
      canonicalOrderSnapshot: null,
      canonicalOrderSnapshotVersion: null,
      canonicalOrderSnapshotHash: null,
      authorizePayload: { purchaseUnits: [{ amount }] },
      capturePayload: { id: 'fixture-capture', status: 'COMPLETED', amount },
      processingCompletedAt: null as Date | null,
      fulfillmentAddressOverride: null,
      fulfillmentAddressOverriddenBy: null as string | null,
      fulfillmentAddressOverriddenAt: null as Date | null,
      shippingSnapshot: {
        shipping_address_line_1: '1 Example Lane',
        shipping_city: 'Example City',
        shipping_state: 'CA',
        zip_code: '90001',
        shipping_country: 'US',
      },
      djangoPaymentSaveCustomId: 'fixture-payment',
      receiptLink: 'fixture-receipt',
      receiptFile: 'fixture.pdf',
      merchizeFulfillmentResponsePayload: {
        status: 201,
        success: true,
        data: {
          processing_status: 'completed',
          error_message: 'Order created but details not available',
          response_data: {
            data: { order_id: 'ORD-FIXTURE', _id: 'not-an-actionable-provider-id' },
          },
        },
      },
    };
  }

  test('only a confirmed U.S. address problem on a safely paid and imported order offers correction', () => {
    const row = order();
    assert.deepEqual(getBuyerAddressCorrectionSetup(row), {
      state: 'required',
      externalNumber: 'ORD-FIXTURE',
    });
    const evaluate = (patch: Partial<ReturnType<typeof order>>) =>
      getBuyerAddressCorrectionSetup({ ...row, ...patch });
    assert.equal(
      evaluate({ lastErrorCode: 'MERCHIZE_ADDRESS_VALIDATION_PENDING', status: 'payment_saved' }),
      null,
    );
    assert.equal(evaluate({ lastErrorCode: 'MERCHIZE_PROVIDER_ADDRESS_MISMATCH' }), null);
    assert.equal(evaluate({ status: 'refunded' }), null);
    assert.equal(evaluate({ processingCompletedAt: new Date() }), null);
    assert.equal(evaluate({ capturePayload: { ...row.capturePayload, status: 'PENDING' } }), null);
    assert.equal(
      evaluate({ shippingSnapshot: { ...row.shippingSnapshot, shipping_country: 'CA' } }),
      null,
    );
    assert.equal(evaluate({ lastErrorCode: CUSTOMER_ADDRESS_CORRECTION_REVIEW })?.state, 'review');
    assert.equal(
      evaluate({ lastErrorCode: CUSTOMER_ADDRESS_CORRECTION_REQUESTED, status: 'payment_saved' })
        ?.state,
      'checking',
    );
  });

  test('validates the selected state and ZIP and does not accept a country, email, or missing confirmation', () => {
    assert.equal(customerUsAddressCorrectionSchema.parse(correction).state, 'CA');
    for (const patch of [
      { country: 'CA' },
      { email: 'buyer@example.test' },
      { state: 'ON' },
      { postalCode: '000' },
      { confirmed: false },
      { line1: 'One\nTwo' },
    ])
      assert.equal(
        customerUsAddressCorrectionSchema.safeParse({ ...correction, ...patch }).success,
        false,
      );
  });

  test('the verified buyer can queue one correction without any provider request or payment grant', async (t) => {
    const previous = global.__paypalTxLedger__;
    t.after(() => {
      global.__paypalTxLedger__ = previous;
    });
    for (const [key, value] of Object.entries({
      NODE_ENV: 'development',
      SESSION_SECRET: 'fixture-checkout-address-secret-of-at-least-32-bytes',
      SHOP_OPS_DATA_TARGET: 'dev',
      PAYPAL_TX_LEDGER_NEON_BRANCH: 'dev',
      MERCHIZE_FULFILLMENT_OPS_NEON_BRANCH: 'dev',
      PAYPAL_TX_LEDGER_NEON_POOLED_DB_DEV_STRING: 'postgresql://fixture:fixture@localhost:1/unused',
      MERCHIZE_FULFILLMENT_OPS_NEON_POOLED_DB_DEV_STRING:
        'postgresql://fixture:fixture@localhost:1/unused',
      PAYPAL_TX_LEDGER_RECOVERY_SCANNER_ENABLED: 'true',
    })) {
      const before = process.env[key];
      process.env[key] = value;
      t.after(() => {
        if (before === undefined) delete process.env[key];
        else process.env[key] = before;
      });
    }
    const row = order();
    const network = t.mock.method(globalThis, 'fetch', () =>
      assert.fail('The correction route must not use the network'),
    );
    let saved = 0;
    global.__paypalTxLedger__ = {
      paypalIntent: {
        findUnique: async ({ select }: { select?: unknown }) =>
          select ? null : structuredClone(row),
        updateMany: async ({
          where,
          data,
        }: {
          where: Record<string, unknown>;
          data: Record<string, unknown>;
        }) => {
          assert.equal(where.lastErrorCode, 'MERCHIZE_ADDRESS_INVALID');
          assert.equal(where.fulfillmentAddressOverriddenAt, null);
          assert.equal(where.processingCompletedAt, null);
          assert.deepEqual(where.updatedAt, row.updatedAt);
          assert.equal(data.fulfillmentAddressOverriddenBy, CUSTOMER_ADDRESS_CORRECTION_ACTOR);
          assert.equal(data.lastErrorCode, CUSTOMER_ADDRESS_CORRECTION_REQUESTED);
          assert.equal(data.status, 'payment_saved');
          assert.equal(data.capturePayload, undefined);
          assert.equal(data.shippingSnapshot, undefined);
          if (saved) return { count: 0 };
          saved++;
          Object.assign(row, data);
          return { count: 1 };
        },
      },
      paidOrderRecoveryProjection: { delete: async () => ({}) },
    } as unknown as PrismaClient;
    const verified = `${checkoutGrantCookieName(row.orderToken)}=${createCheckoutGrant(row, 'status')}`;
    const submit = (
      cookie: string,
      origin = 'http://localhost:3001',
      body: unknown = correction,
    ) => {
      const request = new NextRequest(
        `http://localhost:3001/api/shop/checkout/${row.orderToken}/correct-address`,
        {
          method: 'POST',
          headers: { host: 'localhost:3001', origin, cookie, 'content-type': 'application/json' },
          body: JSON.stringify(body),
        },
      );
      return inRequest(request, () =>
        correctCustomerAddress(request, {
          params: Promise.resolve({ orderToken: row.orderToken }),
        }),
      );
    };
    assert.equal((await submit('')).status, 403);
    assert.equal((await submit(verified, 'https://elsewhere.example')).status, 403);
    process.env.PAYPAL_TX_LEDGER_RECOVERY_SCANNER_ENABLED = 'false';
    assert.equal((await submit(verified)).status, 503);
    process.env.PAYPAL_TX_LEDGER_RECOVERY_SCANNER_ENABLED = 'true';
    assert.equal((await submit(verified, undefined, { ...correction, push: true })).status, 400);
    const responses = await Promise.all([submit(verified), submit(verified)]);
    assert.deepEqual(responses.map(({ status }) => status).sort(), [202, 409]);
    const accepted = responses.find(({ status }) => status === 202)!;
    assert.deepEqual(await accepted.json(), { state: 'checking' });
    assert.equal(accepted.headers.get('cache-control'), 'private, no-store');
    assert.equal(accepted.headers.get('set-cookie'), null);
    assert.equal((await submit(verified)).status, 200);
    assert.equal(saved, 1);
    assert.equal(network.mock.callCount(), 0);
  });

  test('a still-flagged correction gets a bounded wait, then requires master-admin review', () => {
    const update = new Date('2026-11-23T18:00:00Z');
    const code = 'MERCHIZE_ADDRESS_INVALID';
    const pending = {
      actor: CUSTOMER_ADDRESS_CORRECTION_ACTOR,
      primaryCode: code,
      readback: 'matched',
      blockers: [{ code, retryable: false }],
      providerAddressUpdatedAt: update,
      now: update,
    };
    assert.equal(classifyBuyerCorrectionFlag(pending), 'waiting');
    assert.equal(
      classifyBuyerCorrectionFlag({ ...pending, now: new Date(update.getTime() + 300_000) }),
      'review',
    );
    assert.equal(classifyBuyerCorrectionFlag({ ...pending, readback: 'mismatch' }), 'review');
    assert.equal(classifyBuyerCorrectionFlag({ ...pending, actor: null }), null);
    assert.equal(
      classifyBuyerCorrectionFlag({
        ...pending,
        primaryCode: 'MERCHIZE_ADDRESS_VALIDATION_PENDING',
      }),
      null,
    );
  });

  test('the branded notice links to verification and contains no address or second-payment instructions', () => {
    const email = buildShopAddressCorrectionEmail('fixture-address-correction');
    assert.match(email.htmlbody, /Codex Christi Shop/u);
    assert.match(email.htmlbody, /confirmation\/fixture-address-correction\?view=details/u);
    assert.match(email.htmlbody, /verify access/u);
    assert.match(email.htmlbody, /do not need to pay again/u);
    assert.doesNotMatch(email.htmlbody, /10 Example Lane|buyer@example\.test/u);
  });
});

describe('customer order paths', () => {
  test('saved status links keep the filter, sort, and page without opting into checkout', () => {
    const location = { filter: 'refunds', sort: 'oldest', cursor: 'safe_cursor-1' };
    assert.equal(
      savedOrderStatusPath('order/test', location),
      '/shop/checkout/confirmation/order%2Ftest?view=details&filter=refunds&sort=oldest&cursor=safe_cursor-1',
    );
    assert.deepEqual(orderStatusBackLink('order/test', location), {
      href: '/shop/account-overview/order-history?filter=refunds&sort=oldest&cursor=safe_cursor-1',
      label: 'Back to orders',
    });
    const detail = { ...location, from: 'details' };
    assert.equal(
      savedOrderStatusPath('order/test', detail),
      '/shop/checkout/confirmation/order%2Ftest?view=details&from=details&filter=refunds&sort=oldest&cursor=safe_cursor-1',
    );
    assert.deepEqual(orderStatusBackLink('order/test', detail), {
      href: orderHistoryDetailPath('order/test', location),
      label: 'Back to order details',
    });
  });

  test('unrecognized navigation values cannot set an external return destination', () => {
    const location = {
      from: '//foreign.test',
      filter: 'another-account',
      sort: '//foreign.test',
      cursor: ['wrong'],
    };
    assert.deepEqual(orderStatusBackLink('order/test', location), {
      href: '/shop/account-overview/order-history',
      label: 'Back to orders',
    });
    assert.equal(
      savedOrderStatusPath('order/test', location),
      '/shop/checkout/confirmation/order%2Ftest?view=details',
    );
  });
});

describe('customer order status', () => {
  function row(patch: Partial<CustomerOrderStatusRow> = {}): CustomerOrderStatusRow {
    return {
      orderToken: 'local-order-reference',
      status: 'intent_created',
      retryCount: 0,
      lastEventType: 'CHECKOUT.ORDER.CREATED',
      updatedAt: new Date('2026-11-21T12:00:00.000Z'),
      ...patch,
    };
  }

  test('the status response lists only public fields and rebuilds nested values', () => {
    const source = {
      ...row({ status: 'error', djangoPaymentSaveCustomId: 'private-django-id' }),
      customerEmail: 'private-email@example.test',
      customerName: 'Private Customer',
      shippingSnapshot: { address: 'Private Street' },
      paypalOrderId: 'private-paypal-id',
      lastErrorCode: 'PRIVATE_ERROR_CODE',
      lastErrorMessage: 'Private provider diagnostic',
    };
    const fields = {
      status: 'error',
      receiptLink: '/next-api/shop/orders/local-order-reference/receipt',
      receiptFile: 'Codex-Christi-receipt',
      paidAmountLabel: '$25.00',
      cartPurchase: {
        orderId: source.orderToken,
        privateProviderId: 'private-cart-provider-id',
        lines: [{ variantId: 'public-variant', quantity: 1, email: 'private-line@example.test' }],
      },
      customerRecoveryStatus: 'paid_unresolved',
      recoveryReason: 'Your order needs review.',
      recoveryRequest: 'queued',
      postPurchaseStage: 'checking_delivery_details',
      fulfillmentCheckedAt: new Date('2026-11-21T12:05:00.000Z'),
      canViewOrderHistory: true,
      error: { message: 'Your order needs review.', code: 'PRIVATE_ERROR_CODE', stack: 'private' },
      privateField: 'private-extra-field',
    } as unknown as CustomerOrderStatusFields;
    const result = toCustomerOrderStatus(source, fields);

    assert.deepEqual(Object.keys(result).sort(), [
      'canViewOrderHistory',
      'cartPurchase',
      'customerRecoveryStatus',
      'error',
      'fulfillmentCheckedAt',
      'fulfillmentOnHold',
      'orderToken',
      'paidAmountLabel',
      'paymentProgressed',
      'paymentSaved',
      'postPurchaseStage',
      'processingCompletedAt',
      'receiptFile',
      'receiptLink',
      'receiptReady',
      'recoveryReason',
      'recoveryRequest',
      'status',
      'updatedAt',
    ]);
    assert.deepEqual(result.error, { message: 'Your order needs review.' });
    assert.equal(result.recoveryRequest, 'queued');
    assert.equal(result.postPurchaseStage, 'checking_delivery_details');
    assert.equal(result.fulfillmentCheckedAt, '2026-11-21T12:05:00.000Z');
    assert.equal(result.canViewOrderHistory, true);
    assert.deepEqual(result.cartPurchase, {
      orderId: source.orderToken,
      lines: [{ variantId: 'public-variant', quantity: 1 }],
    });
    assert.notEqual(result.cartPurchase, fields.cartPurchase);
    assert.notEqual(result.error, fields.error);
    const serialized = JSON.stringify(result);
    for (const secret of ['private-', 'Private Customer', 'Private Street', 'PRIVATE_ERROR_CODE'])
      assert.equal(serialized.includes(secret), false, secret);
  });

  test('a receipt is ready only when the checked download path and label both exist', () => {
    const source = row({ status: 'payment_saved', djangoPaymentSaveCustomId: 'internal-save-id' });
    const empty = toCustomerOrderStatus(source, { status: 'payment_saved' });
    assert.equal(empty.paymentSaved, true);
    assert.equal(empty.receiptReady, false);
    assert.equal(empty.receiptLink, null);
    assert.equal(empty.receiptFile, null);
    assert.equal(empty.canViewOrderHistory, false);
    assert.equal(empty.fulfillmentCheckedAt, null);
    for (const fields of [
      { receiptLink: '/checked-receipt' },
      { receiptFile: 'receipt-label' },
      { receiptLink: '/checked-receipt', receiptFile: ' ' },
      { receiptLink: ' ', receiptFile: 'receipt-label' },
    ])
      assert.equal(
        toCustomerOrderStatus(source, { status: source.status, ...fields }).receiptReady,
        false,
      );
    assert.equal(
      toCustomerOrderStatus(source, {
        status: source.status,
        receiptLink: '/checked-receipt',
        receiptFile: 'receipt-label',
      }).receiptReady,
      true,
    );
  });

  test('verified order details omit private fields and keep tracking account-only', () => {
    const orderDetails = {
      purchasedAt: '2026-11-21T12:00:00.000Z',
      shippingAmount: '$5.00',
      items: [
        {
          title: 'Fixture shirt',
          quantity: 1,
          options: 'Size: L',
          lineAmount: '$35.00',
          sku: 'internal',
        },
      ],
      packages: [
        {
          carrier: 'USPS',
          status: 'On the way',
          trackingNumber: 'fixture-number',
          trackingUrl: 'https://tools.usps.com/',
          providerId: 'internal',
        },
      ],
      address: 'internal',
    };
    const base = { status: 'completed', orderDetails };
    const guest = toCustomerOrderStatus(row(), base);
    assert.equal(guest.orderDetails?.items[0]?.title, 'Fixture shirt');
    assert.equal(guest.orderDetails?.packages, undefined);
    const owner = toCustomerOrderStatus(row(), { ...base, canViewOrderHistory: true });
    assert.equal(owner.orderDetails?.packages?.length, 1);
    assert.equal(owner.orderDetails?.packages?.[0]?.carrier, 'USPS');
    assert.doesNotMatch(JSON.stringify(owner.orderDetails), /internal|providerId|"sku"|"address"/u);
  });

  test('only a conclusively untouched intent reports no payment progress', () => {
    for (const lastEventType of [null, undefined, 'CHECKOUT.ORDER.CREATED'])
      assert.equal(
        toCustomerOrderStatus(row({ lastEventType }), { status: 'intent_created' })
          .paymentProgressed,
        false,
      );
    for (const patch of [
      { status: 'authorized' },
      { status: 'captured' },
      { status: 'completed' },
      { status: 'refunded' },
      { status: 'unknown' },
      { retryCount: 1 },
      { retryCount: undefined },
      { lastEventType: 'PAYMENT.AUTHORIZATION.CREATED' },
      { lastEventType: '' },
    ]) {
      const source = row(patch);
      assert.equal(
        toCustomerOrderStatus(source, { status: source.status }).paymentProgressed,
        true,
      );
    }
  });

  test('older clients cannot treat saved progress as an untouched payment after internal fields are removed', () => {
    const oldClientCanReplace = (value: unknown) => {
      const status = value as Record<string, unknown>;
      return (
        status.status === 'intent_created' &&
        (!status.lastEventType || status.lastEventType === 'CHECKOUT.ORDER.CREATED') &&
        !status.error &&
        !status.cartPurchase &&
        !status.paidAmountLabel &&
        !status.customerRecoveryStatus &&
        !status.processingCompletedAt &&
        !status.receiptLink &&
        !status.receiptFile &&
        !status.djangoPaymentSaveCustomId
      );
    };
    const fields = { status: 'intent_created' };
    assert.equal(oldClientCanReplace(toCustomerOrderStatus(row(), fields)), true);
    for (const patch of [
      { lastEventType: 'CHECKOUT.ORDER.APPROVED' },
      { retryCount: undefined },
      { paypalAuthorizationId: 'saved-authorization' },
      { djangoPaymentSaveCustomId: 'saved-payment' },
    ]) {
      const source = row(patch);
      const result = toCustomerOrderStatus(source, fields);
      assert.equal(result.status, 'pending');
      assert.equal(result.paymentProgressed, true);
      assert.equal(result.paidAmountLabel, null);
      assert.equal(source.status, 'intent_created');
      assert.equal(oldClientCanReplace(result), false);
    }
  });

  test('saved authorization, capture, error, receipt, fulfillment, and lock evidence block replacement', () => {
    const evidence: Array<Partial<CustomerOrderStatusRow>> = [
      { paypalAuthorizationId: 'authorization' },
      { authorizePayload: {} },
      { capturePayload: {} },
      { lastErrorCode: '' },
      { lastErrorMessage: 'private diagnostic' },
      { receiptLink: '/stored-receipt' },
      { receiptFile: 'stored-receipt' },
      { djangoPaymentSaveCustomId: 'saved-payment' },
      { djangoPaymentSaveResponsePayload: {} },
      { merchizeFulfillmentRequestPayload: {} },
      { merchizeFulfillmentResponsePayload: {} },
      { merchizeFulfillmentProcessingId: 'processing-id' },
      { merchizeProviderOrderId: 'provider-id' },
      { merchizeProviderOrderCode: 'provider-code' },
      { fulfillmentAddressOverride: {} },
      { fulfillmentAddressOverrideReason: 'reason' },
      { fulfillmentAddressOverriddenBy: 'admin' },
      { fulfillmentAddressOverriddenAt: new Date() },
      { processingTriggerSource: 'capture' },
      { processingTriggerDetail: 'detail' },
      { processingTriggeredAt: new Date() },
      { processingCompletedAt: new Date() },
      { postProcessingLockId: 'lock' },
      { postProcessingLockedAt: new Date() },
      { postProcessingLockExpiresAt: new Date() },
    ];
    for (const patch of evidence) {
      const result = toCustomerOrderStatus(row(patch), { status: 'intent_created' });
      assert.equal(result.paymentProgressed, true, Object.keys(patch)[0]);
      assert.equal(result.paidAmountLabel, null);
    }
  });

  test('saved-payment evidence becomes a boolean without implying a downloadable receipt', () => {
    for (const id of [null, undefined, '', ' '])
      assert.equal(
        toCustomerOrderStatus(row({ djangoPaymentSaveCustomId: id }), { status: 'intent_created' })
          .paymentSaved,
        false,
      );
    const result = toCustomerOrderStatus(row({ djangoPaymentSaveCustomId: 'saved-id' }), {
      status: 'intent_created',
    });
    assert.equal(result.paymentSaved, true);
    assert.equal(result.paymentProgressed, true);
    assert.equal(result.receiptReady, false);
  });

  test('status dates serialize as ISO values without parsing ambiguous date strings', () => {
    const updatedAt = new Date('2026-11-21T12:34:56.789Z');
    const completedAt = new Date('2026-11-21T12:35:00.000Z');
    const result = toCustomerOrderStatus(row({ updatedAt, processingCompletedAt: completedAt }), {
      status: 'completed',
    });
    assert.equal(result.updatedAt, updatedAt.toISOString());
    assert.equal(result.processingCompletedAt, completedAt.toISOString());
    for (const value of [
      null,
      undefined,
      new Date('invalid'),
      '11/12/2026',
      'private@example.test',
    ]) {
      const invalid = toCustomerOrderStatus(
        { ...row(), updatedAt: value, processingCompletedAt: value } as CustomerOrderStatusRow,
        { status: 'completed' },
      );
      assert.equal(invalid.updatedAt, null);
      assert.equal(invalid.processingCompletedAt, null);
    }
  });
});

describe('customer recovery copy', () => {
  test('customer copy distinguishes checking delivery details from an explicit release hold', () => {
    assert.match(
      getCustomerRecoveryReason('payment_saved', 'MERCHIZE_ADDRESS_VALIDATION_PENDING', true),
      /checking your delivery address.*No action is needed/,
    );
    assert.match(
      getCustomerRecoveryReason(
        'fulfillment_attention_required',
        'MERCHIZE_PUSH_DISABLED_BY_CONFIG',
        true,
      ),
      /when preparation begins/,
    );
    assert.match(getCustomerRecoveryReason('captured', null, true), /receipt is ready/);
    assert.match(getCustomerRecoveryReason('captured', null, false), /receipt is taking longer/);
    assert.doesNotMatch(
      getCustomerRecoveryReason('error', 'private-provider-code', false),
      /private-provider/,
    );
  });

  test('received and delivery milestones require both confirmed payment and an accepted handoff', () => {
    const accepted = {
      status: 201,
      success: true,
      data: {
        processing_status: 'completed',
        error_message: 'Order created but details not available',
      },
    };
    const evidence = {
      status: 'payment_saved',
      paymentConfirmed: true,
      postPaymentComplete: false,
      fulfillmentResponse: accepted,
      lastErrorCode: null,
    };
    assert.equal(getCustomerPostPurchaseStage(evidence), 'order_received');
    const delivery = { ...evidence, lastErrorCode: 'MERCHIZE_ADDRESS_VALIDATION_PENDING' };
    assert.equal(getCustomerPostPurchaseStage(delivery), 'checking_delivery_details');
    assert.equal(
      getCustomerPostPurchaseStage({
        ...evidence,
        lastErrorCode: 'MERCHIZE_PUSH_DISABLED_BY_CONFIG',
      }),
      'awaiting_preparation',
    );
    for (const patch of [
      { paymentConfirmed: false },
      { postPaymentComplete: true },
      { fulfillmentResponse: { ...accepted, success: false } },
      { fulfillmentResponse: { ...accepted, _nextDjangoAttempt: { outcome: 'uncertain' } } },
      { status: 'refunded' },
    ])
      assert.equal(getCustomerPostPurchaseStage({ ...delivery, ...patch }), null);
    assert.equal(
      getCustomerPostPurchaseStage({
        ...evidence,
        lastErrorCode: 'MERCHIZE_ORDER_STATE_UNCERTAIN',
      }),
      null,
    );
  });
});

describe('customer recovery request', () => {
  function paidOrder(now: Date) {
    const amount = { value: '40.00', currencyCode: 'USD' };
    return {
      orderToken: 'fixture-paid-order',
      userId: null,
      status: 'captured',
      updatedAt: new Date(now.getTime() - 60_000),
      canonicalOrderSnapshot: null,
      canonicalOrderSnapshotVersion: null,
      canonicalOrderSnapshotHash: null,
      authorizePayload: { purchaseUnits: [{ amount }] },
      capturePayload: { id: 'fixture-capture', status: 'COMPLETED', amount },
      processingCompletedAt: null as Date | null,
      postProcessingLockExpiresAt: null as Date | null,
      customerRecoveryRequestedAt: null as Date | null,
      lastErrorCode: null as string | null,
      merchizeFulfillmentResponsePayload: null as unknown,
    };
  }

  test('only stalled, verified paid checkpoints can queue; progress, blocks, and completion stay distinct', (t) => {
    const mode = process.env.PAYPAL_PAYMENT_MODE;
    process.env.PAYPAL_PAYMENT_MODE = 'sandbox';
    t.after(() => {
      if (mode === undefined) delete process.env.PAYPAL_PAYMENT_MODE;
      else process.env.PAYPAL_PAYMENT_MODE = mode;
    });
    const now = new Date();
    const row = paidOrder(now);
    const evaluate = (patch: Partial<typeof row>, available = true) =>
      getCustomerRecoveryRequestState(
        { ...row, ...patch },
        { now, scannerAvailable: () => available },
      );
    assert.equal(evaluate({}), 'available');
    assert.equal(evaluate({ updatedAt: now }), null);
    assert.equal(evaluate({}, false), 'unavailable');
    const lease = new Date(now.getTime() + 10_000);
    assert.equal(evaluate({ postProcessingLockExpiresAt: lease }), null);
    const requested = { customerRecoveryRequestedAt: now };
    assert.equal(evaluate(requested), 'queued');
    assert.equal(evaluate({ ...requested, postProcessingLockExpiresAt: lease }), 'processing');
    assert.equal(evaluate({ ...requested, status: 'completed' }), 'completed');
    assert.equal(evaluate({ ...requested, status: 'refunded' }), null);
    assert.equal(
      evaluate({ ...requested, status: 'fulfillment_attention_required' }),
      'review_required',
    );
    assert.equal(
      evaluate({ ...requested, lastErrorCode: 'DJANGO_FULFILLMENT_REVIEW_REQUIRED' }),
      'review_required',
    );
    assert.equal(evaluate({ lastErrorCode: 'DJANGO_PAYMENT_SAVE_REVIEW_REQUIRED' }), null);
    assert.equal(evaluate({ capturePayload: { ...row.capturePayload, status: 'PENDING' } }), null);
    assert.equal(evaluate(requested, false), 'unavailable');
  });

  function setup(t: TestContext) {
    const previous = global.__paypalTxLedger__;
    t.after(() => {
      global.__paypalTxLedger__ = previous;
    });
    for (const [key, value] of Object.entries({
      NODE_ENV: 'development',
      SESSION_SECRET: 'customer-recovery-test-secret-of-at-least-32-bytes',
      PAYPAL_PAYMENT_MODE: 'sandbox',
      SHOP_OPS_DATA_TARGET: 'dev',
      PAYPAL_TX_LEDGER_NEON_POOLED_DB_DEV_STRING: 'postgresql://fixture:fixture@localhost:1/unused',
      MERCHIZE_FULFILLMENT_OPS_NEON_POOLED_DB_DEV_STRING:
        'postgresql://fixture:fixture@localhost:1/unused',
      PAYPAL_TX_LEDGER_RECOVERY_SCANNER_ENABLED: 'true',
      PAYPAL_TX_LEDGER_RECOVERY_SCANNER_SECRET: 'fixture-job',
      PAYPAL_TX_LEDGER_RECOVERY_SCANNER_MIN_AGE_MINUTES: '15',
      PAYPAL_TX_LEDGER_RECOVERY_SCANNER_BATCH_SIZE: '5',
    })) {
      const before = process.env[key];
      process.env[key] = value;
      t.after(() => {
        if (before === undefined) delete process.env[key];
        else process.env[key] = before;
      });
    }
    const row = paidOrder(new Date());
    const network = t.mock.method(globalThis, 'fetch', () =>
      assert.fail('Request must not call a provider'),
    );
    let writes = 0;
    const write = t.mock.fn(
      async ({
        data,
        where,
      }: {
        data: { customerRecoveryRequestedAt: Date; updatedAt: Date };
        where: Record<string, unknown>;
      }) => {
        assert.equal(where.orderToken, row.orderToken);
        assert.equal(where.userId, row.userId);
        assert.equal(where.status, 'captured');
        assert.equal(where.customerRecoveryRequestedAt, null);
        assert.equal(where.processingCompletedAt, null);
        assert.deepEqual(where.updatedAt, row.updatedAt);
        assert.deepEqual(Object.keys(data).sort(), ['customerRecoveryRequestedAt', 'updatedAt']);
        assert.deepEqual(data.updatedAt, row.updatedAt);
        if (row.customerRecoveryRequestedAt) return { count: 0 };
        row.customerRecoveryRequestedAt = data.customerRecoveryRequestedAt;
        writes++;
        return { count: 1 };
      },
    );
    global.__paypalTxLedger__ = {
      paypalIntent: {
        findUnique: async () => structuredClone(row),
        updateMany: write,
      },
    } as unknown as PrismaClient;
    const verified = `${checkoutGrantCookieName(row.orderToken)}=${createCheckoutGrant(row, 'status')}`;
    const send = (cookie: string, origin = 'http://localhost:3001', body = '{}') => {
      const req = new NextRequest(
        `http://localhost:3001/next-api/shop/checkout/${row.orderToken}/request-recovery`,
        {
          method: 'POST',
          headers: { cookie, origin, host: 'localhost:3001', 'content-type': 'application/json' },
          body,
        },
      );
      return inRequest(req, () =>
        requestCustomerRecovery(req, { params: Promise.resolve({ orderToken: row.orderToken }) }),
      );
    };
    return { row, network, write, writes: () => writes, verified, send };
  }

  test('only a verified order can request once, even with concurrent submissions', async (t) => {
    const fixture = setup(t);
    assert.equal((await fixture.send('')).status, 403);
    assert.equal((await fixture.send(fixture.verified, 'https://another.example')).status, 403);
    assert.equal((await fixture.send(fixture.verified, undefined, '{"push":true}')).status, 400);
    assert.equal(fixture.write.mock.callCount(), 0);

    const requests = await Promise.all([
      fixture.send(fixture.verified),
      fixture.send(fixture.verified),
    ]);
    assert.deepEqual(requests.map(({ status }) => status).sort(), [200, 202]);
    for (const response of requests) {
      assert.deepEqual(await response.json(), { state: 'queued' });
      assert.equal(response.headers.get('cache-control'), 'private, no-store');
      assert.equal(response.headers.get('set-cookie'), null);
    }
    assert.equal(fixture.writes(), 1);
    const before = fixture.row.customerRecoveryRequestedAt;
    assert.equal((await fixture.send(fixture.verified)).status, 200);
    assert.equal(fixture.row.customerRecoveryRequestedAt, before);
    assert.equal(fixture.writes(), 1);
    assert.equal(fixture.network.mock.callCount(), 0);
  });

  test('a disabled or unsafe scanner cannot accept new requests', async (t) => {
    const fixture = setup(t);
    process.env.PAYPAL_TX_LEDGER_RECOVERY_SCANNER_ENABLED = 'false';
    assert.equal((await fixture.send(fixture.verified)).status, 503);
    process.env.PAYPAL_TX_LEDGER_RECOVERY_SCANNER_ENABLED = 'true';
    process.env.PAYPAL_TX_LEDGER_RECOVERY_SCANNER_SECRET = '';
    assert.equal((await fixture.send(fixture.verified)).status, 503);
    process.env.PAYPAL_TX_LEDGER_RECOVERY_SCANNER_SECRET = 'fixture-job';
    fixture.row.status = 'completed';
    assert.equal((await fixture.send(fixture.verified)).status, 409);
    fixture.row.status = 'payment_saved';
    fixture.row.lastErrorCode = 'DJANGO_FULFILLMENT_REVIEW_REQUIRED';
    assert.equal((await fixture.send(fixture.verified)).status, 409);
    fixture.row.lastErrorCode = null;
    fixture.row.merchizeFulfillmentResponsePayload = {
      status: 201,
      success: true,
      data: {
        processing_status: 'completed',
        error_message: 'Order created but details not available',
        response_data: { data: { order_id: 'ORD-FIXTURE' } },
      },
    };
    assert.equal((await fixture.send(fixture.verified)).status, 409);
    assert.equal(fixture.write.mock.callCount(), 0);
    assert.equal(fixture.network.mock.callCount(), 0);
  });
});

describe('checkout email verification', () => {
  const proof: CheckoutEmailProof = {
    browserId: 'browser-one',
    intentUuid: 'intent-one',
    orderId: 'order-one',
    email: 'customer@example.test',
    addressHash: 'address-one',
    verified: true,
    ownerId: null,
  };

  test('an upstream verified response is reusable only with matching browser-owned proof', () => {
    assert.equal(canReuseCheckoutEmailProof(null, proof, 'browser-one'), false);
    assert.equal(
      canReuseCheckoutEmailProof({ ...proof, verified: false }, proof, 'browser-one'),
      false,
    );
    assert.equal(canReuseCheckoutEmailProof(proof, proof, null), false);
    assert.equal(canReuseCheckoutEmailProof(proof, proof, 'browser-two'), false);
    assert.equal(canReuseCheckoutEmailProof(proof, proof, 'browser-one'), true);
    for (const key of ['intentUuid', 'orderId', 'email', 'addressHash'] as const)
      assert.equal(
        canReuseCheckoutEmailProof(proof, { ...proof, [key]: 'changed' }, 'browser-one'),
        false,
      );
  });

  test('pending verification identity requires the browser, email, intent and exact order', () => {
    const expected = {
      browserId: proof.browserId!,
      intentUuid: proof.intentUuid,
      email: proof.email,
      orderId: proof.orderId,
    };
    assert.equal(matchesCheckoutEmailIdentity(proof, expected), true);
    assert.equal(matchesCheckoutEmailIdentity(null, expected), false);
    for (const key of ['browserId', 'intentUuid', 'email', 'orderId'] as const)
      assert.equal(matchesCheckoutEmailIdentity(proof, { ...expected, [key]: 'changed' }), false);
  });

  test('checkout code scope changes with any payment-relevant proof identity', () => {
    const scope = checkoutEmailChallengeScope(proof);
    for (const key of [
      'browserId',
      'ownerId',
      'intentUuid',
      'orderId',
      'email',
      'addressHash',
    ] as const)
      assert.notEqual(checkoutEmailChallengeScope({ ...proof, [key]: 'changed' }), scope);
    assert.throws(() => checkoutEmailChallengeScope({ ...proof, browserId: undefined }));
  });

  test('guest proof can follow sign-in once while account proof rejects logout and account switching', () => {
    const guest = { ...proof, ownerId: null };
    assert.equal(isCheckoutEmailProofOwner(guest, 'account-a'), true);
    const account = bindCheckoutEmailProofOwner(guest, 'account-a');
    assert.equal(account.ownerId, 'account-a');
    assert.equal(bindCheckoutEmailProofOwner(account, 'account-a'), account);
    assert.equal(isCheckoutEmailProofOwner(account, null), false);
    assert.equal(isCheckoutEmailProofOwner(account, 'account-b'), false);
    assert.equal(isCheckoutEmailProofOwner({ ...proof, ownerId: undefined }, 'account-a'), false);
    assert.throws(() => bindCheckoutEmailProofOwner(account, 'account-b'));
    assert.equal(canReuseCheckoutEmailProof(account, proof, 'browser-one', 'account-a'), true);
    assert.equal(canReuseCheckoutEmailProof(account, proof, 'browser-one', 'account-b'), false);
  });

  test('an expired upstream intent retains its identity for resend without verifying email', () => {
    const pending = readUpstreamEmailProof(
      {
        success: true,
        data: {
          id: 'intent-one',
          order_id: 'order-one',
          email: proof.email,
          otp_status: 'expired',
          address: '12 Main Road',
          address_2: '',
          city: 'San Jose',
          state: 'CA',
          country: 'US',
          zip_code: '95131',
        },
      },
      proof.email,
    );
    assert.equal(pending.verified, false);
    assert.equal(pending.intentUuid, proof.intentUuid);
    assert.equal(pending.orderId, proof.orderId);
    assert.equal(canReuseCheckoutEmailProof(pending, pending, 'browser-one'), false);
  });
});

describe('django order intent server', () => {
  const email = 'checkout@example.test';
  const fields = {
    email,
    first_name: 'Test',
    last_name: 'Customer',
    address: '12 Main Road',
    city: 'San Jose',
    state: 'CA',
    zip_code: '95131',
    country: 'USA',
  };
  const upstream = {
    success: true,
    data: { ...fields, id: 'intent-one', order_id: 'order-one', otp_status: 'verified' },
  };
  const browserId = 'browser-one';

  type Dependencies = NonNullable<Parameters<typeof handleDjangoOrderIntent>[2]>;
  function harness(t: TestContext) {
    const secret = process.env.SESSION_SECRET;
    process.env.SESSION_SECRET = 'checkout-handler-test-secret-of-at-least-32-bytes';
    t.after(() => {
      if (secret === undefined) delete process.env.SESSION_SECRET;
      else process.env.SESSION_SECRET = secret;
    });
    const values = new Map<string, string>();
    let payload: unknown = upstream;
    const sent: CheckoutEmailProof[] = [];
    const forwarded: Array<{ endpoint: string; body: unknown }> = [];
    const consumed: Array<{ email: string; otp: string; scope: string | undefined }> = [];
    let userId: string | null = null;
    const dependencies: Dependencies = {
      getCookies: async () => ({
        get: (name: string) => (values.has(name) ? { name, value: values.get(name)! } : undefined),
      }),
      post: async (endpoint, body) => {
        forwarded.push({ endpoint, body });
        return { response: new Response(null, { status: 200 }), payload };
      },
      sendCode: async (proof) => {
        sent.push(proof);
        return {
          otp: '123456',
          expiresAt: new Date(Date.now() + 600_000),
          cooldown: 60,
          hasActiveChallenge: true,
        };
      },
      consumeCode: async (email, otp, scope) => {
        consumed.push({ email, otp, scope });
        return otp === '123456' ? 'verified' : 'invalid';
      },
      getUserId: async () => userId,
    };
    const request = (body: unknown) =>
      new Request('http://localhost:3000/next-api/shop/checkout/django-order-intent', {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'http://localhost:3000' },
        body: JSON.stringify(body),
      });
    const run = (
      body: unknown,
      endpoint: Parameters<typeof handleDjangoOrderIntent>[1] = '/orders/intent',
    ) => handleDjangoOrderIntent(request(body), endpoint, dependencies);
    return {
      values,
      sent,
      forwarded,
      consumed,
      run,
      setPayload: (value: unknown) => {
        payload = value;
      },
      setUserId: (value: string | null) => {
        userId = value;
      },
    };
  }
  test('pause blocks new Django intents and leaves an issued email code usable', async (t) => {
    const h = harness(t);
    const issued = await h.run(fields);
    assert.equal(issued.status, 200);
    for (const cookie of issued.cookies.getAll()) h.values.set(cookie.name, cookie.value);
    const oldPause = process.env.SHOP_CHECKOUT_PAUSED;
    t.after(() => {
      if (oldPause === undefined) delete process.env.SHOP_CHECKOUT_PAUSED;
      else process.env.SHOP_CHECKOUT_PAUSED = oldPause;
    });
    process.env.SHOP_CHECKOUT_PAUSED = 'true';
    const blocked = await h.run(fields);
    assert.equal(blocked.status, 503);
    assert.equal((await blocked.json()).code, 'CHECKOUT_PAUSED');
    assert.equal(blocked.cookies.getAll().length, 0);
    assert.equal(h.forwarded.length, 1);
    assert.equal(h.sent.length, 1);
    const verified = await h.run(
      { email, intentUuid: 'intent-one', order_id: 'order-one', otp: '123456' },
      '/orders/intent/verify',
    );
    assert.equal(verified.status, 200);
    assert.equal((await verified.json()).data.otp_status, 'verified');
  });

  test('a reused verified Django intent requires a fresh browser-bound checkout code', async (t) => {
    const h = harness(t);
    const result = await h.run(fields);
    assert.equal(result.status, 200);
    const body = await result.json();
    assert.equal(body.data.otp_status, 'pending');
    assert.equal(body.emailVerificationMethod, 'next-otp');
    assert.equal(h.sent.length, 1);
    const pendingCookie = result.cookies.get(emailProofCookieName('intent-one'))!;
    const pending = openCheckoutValue<CheckoutEmailProof>(pendingCookie.value, 'email-proof')!;
    assert.equal(pending.verified, false);
    assert.equal(pending.verificationMethod, 'next-otp');
    for (const cookie of result.cookies.getAll()) h.values.set(cookie.name, cookie.value);
    const verified = await h.run(
      { email, intentUuid: 'intent-one', order_id: 'order-one', otp: '123456' },
      '/orders/intent/verify',
    );
    assert.equal(verified.status, 200);
    assert.equal((await verified.json()).data.otp_status, 'verified');
    assert.equal(h.forwarded.length, 1, 'Next verification does not retry a stale Django code');
    assert.equal(h.consumed.length, 1);
    assert.ok(h.consumed[0].scope?.includes(pending.browserId!));
    assert.equal(
      openCheckoutValue<CheckoutEmailProof>(
        verified.cookies.get(pendingCookie.name)!.value,
        'email-proof',
      )?.verified,
      true,
    );
  });

  test('matching existing verified proof is reused without sending a code or extending its expiry', async (t) => {
    const h = harness(t);
    const proof = { ...readUpstreamEmailProof(upstream, email), browserId, ownerId: null };
    h.values.set(CHECKOUT_BROWSER_COOKIE, sealCheckoutValue(browserId, 'browser', 3600));
    h.values.set(
      emailProofCookieName(proof.intentUuid),
      sealCheckoutValue(proof, 'email-proof', 60),
    );
    const result = await h.run(fields);
    assert.equal((await result.json()).data.otp_status, 'verified');
    assert.equal(h.sent.length, 0);
    assert.equal(result.cookies.get(emailProofCookieName(proof.intentUuid)), undefined);
  });

  test('verification cannot bypass the pending browser and exact intent identity', async (t) => {
    const h = harness(t);
    const missing = await h.run(
      { email, intentUuid: 'intent-one', order_id: 'order-one', otp: '123456' },
      '/orders/intent/verify',
    );
    assert.equal(missing.status, 409);
    assert.equal(h.forwarded.length, 0);
    const pending = await h.run(fields);
    for (const cookie of pending.cookies.getAll()) h.values.set(cookie.name, cookie.value);
    for (const changed of [
      { intentUuid: 'different-intent' },
      { order_id: 'different-order' },
      { email: 'different@example.test' },
    ]) {
      const result = await h.run(
        { email, intentUuid: 'intent-one', order_id: 'order-one', otp: '123456', ...changed },
        '/orders/intent/verify',
      );
      assert.equal(result.status, 409);
    }
    h.values.set(CHECKOUT_BROWSER_COOKIE, sealCheckoutValue('another-browser', 'browser', 3600));
    const wrongBrowser = await h.run(
      { email, intentUuid: 'intent-one', order_id: 'order-one', otp: '123456' },
      '/orders/intent/verify',
    );
    assert.equal(wrongBrowser.status, 409);
    assert.equal(h.consumed.length, 0);
  });

  test('normal Django verification must preserve the pending address and order identity', async (t) => {
    const h = harness(t);
    h.setPayload({ ...upstream, data: { ...upstream.data, otp_status: 'pending' } });
    const pending = await h.run(fields);
    assert.equal(h.sent.length, 0);
    for (const cookie of pending.cookies.getAll()) h.values.set(cookie.name, cookie.value);
    h.setPayload({ ...upstream, data: { ...upstream.data, address: 'Different Street' } });
    const mismatched = await h.run(
      { email, intentUuid: 'intent-one', order_id: 'order-one', otp: '123456' },
      '/orders/intent/verify',
    );
    assert.equal(mismatched.status, 409);
    assert.equal(mismatched.cookies.get(emailProofCookieName('intent-one')), undefined);
    h.setPayload(upstream);
    const verified = await h.run(
      { email, intentUuid: 'intent-one', order_id: 'order-one', otp: '123456' },
      '/orders/intent/verify',
    );
    assert.equal(verified.status, 200);
    assert.deepEqual(h.forwarded.at(-1)?.body, { email, otp: '123456', order_id: 'order-one' });
  });

  test('expired intents keep a browser-bound resend path and preserve the Django wire contract', async (t) => {
    const h = harness(t);
    h.setPayload({ ...upstream, data: { ...upstream.data, otp_status: 'expired' } });
    const result = await h.run(fields);
    assert.equal(result.status, 200);
    assert.equal(
      openCheckoutValue<CheckoutEmailProof>(
        result.cookies.get(emailProofCookieName('intent-one'))?.value,
        'email-proof',
      )?.verified,
      false,
    );
    for (const cookie of result.cookies.getAll()) h.values.set(cookie.name, cookie.value);
    h.setPayload({ success: true, message: 'Sent' });
    const resent = await h.run({ email, intentUuid: 'intent-one' }, '/orders/intent/resend-otp');
    assert.equal(resent.status, 200);
    assert.deepEqual(h.forwarded.at(-1), {
      endpoint: '/orders/intent/resend-otp',
      body: { email },
    });
  });

  test('guest verification is claimed by sign-in and cannot be reused after logout or account change', async (t) => {
    const h = harness(t);
    const created = await h.run(fields);
    for (const cookie of created.cookies.getAll()) h.values.set(cookie.name, cookie.value);
    h.setUserId('account-a');
    const verified = await h.run(
      { email, intentUuid: 'intent-one', order_id: 'order-one', otp: '123456' },
      '/orders/intent/verify',
    );
    assert.equal(verified.status, 200);
    const proofCookie = verified.cookies.get(emailProofCookieName('intent-one'))!;
    assert.equal(
      openCheckoutValue<CheckoutEmailProof>(proofCookie.value, 'email-proof')?.ownerId,
      'account-a',
    );
    for (const cookie of verified.cookies.getAll()) h.values.set(cookie.name, cookie.value);
    const repeat = await h.run(
      { email, intentUuid: 'intent-one', order_id: 'order-one', otp: '123456' },
      '/orders/intent/verify',
    );
    assert.equal(repeat.status, 200);
    assert.equal(
      repeat.cookies.get(proofCookie.name),
      undefined,
      'repeating verification cannot renew its expiry',
    );
    for (const nextOwner of [null, 'account-b']) {
      h.setUserId(nextOwner);
      const denied = await h.run(
        { email, intentUuid: 'intent-one', order_id: 'order-one', otp: '123456' },
        '/orders/intent/verify',
      );
      assert.equal(denied.status, 409);
    }
    assert.equal(h.consumed.length, 1);
  });
});

describe('order money', () => {
  /** All product, FX, and shipping evidence is local; no orders or database rows are created. */
  async function previewAndSnapshot(
    lines: Array<{ variantId: string; unitPriceUsd: number; quantity: number }>,
    shippingUsdCents: number,
    resolution: OrderCurrencyResolution,
  ) {
    const dependencies: CanonicalOrderResolverDependencies = {
      resolveProduct: async () => ({
        productId: 'fixture-product',
        title: 'Fixture product',
        isAvailable: true,
        variants: lines.map((line) => ({
          ...line,
          productId: 'fixture-product',
          supplierProductId: 'fixture-supplier',
          supplierVariantId: line.variantId,
          sku: `SKU-${line.variantId}`,
          sellerSku: null,
          title: 'Fixture option',
          selectedOptions: [],
          imageUrl: 'https://example.invalid/fixture.jpg',
          priceSource: 'live' as const,
          isAvailable: true,
        })),
      }),
      resolveCatalogVariants: async (skus) =>
        lines
          .filter((line) => skus.includes(`SKU-${line.variantId}`))
          .map((line) => ({
            sku: `SKU-${line.variantId}`,
            supplierProductId: 'fixture-supplier',
            supplierVariantId: line.variantId,
            catalogRow: {
              SKU_product: 'fixture-supplier',
              SKU_variant: `SKU-${line.variantId}`,
            } as CatalogItem,
          })),
      resolveCurrency: async () => resolution,
      resolveShipping: async ({ lines: shippingLines }) => ({
        source: 'MERCHIZE_CATALOG',
        totalUsdCents: shippingUsdCents,
        allocationsUsdCents: Object.fromEntries(
          shippingLines.map((line, index) => [line.lineId, index === 0 ? shippingUsdCents : 0]),
        ),
        rowFallbackSkus: [],
      }),
      now: () => new Date('2026-10-27T12:00:00Z'),
    };
    const snapshot = await resolveCanonicalOrderSnapshot(
      {
        selections: lines.map((line) => ({
          productId: 'fixture-product',
          variantId: line.variantId,
          quantity: line.quantity,
        })),
        destination: { countryIso3: 'DEU' },
      },
      dependencies,
    );
    const preview = calculateOrderPreviewTotals(lines, shippingUsdCents, resolution);
    assert.equal(preview.currency, snapshot.currency);
    assert.equal(preview.retailPriceTotalNum, Number(snapshot.subtotal.value));
    assert.equal(preview.shippingPriceNum, Number(snapshot.shipping.value));
    assert.equal(preview.totalPriceNum, Number(snapshot.total.value));
    for (const line of snapshot.lines) {
      assert.deepEqual(preview.linePricesByVariantId[line.variantId], {
        unitPriceNum: Number(line.unitAmount.value),
        lineTotalNum: Number(line.lineAmount.value),
      });
    }
    return preview;
  }

  test('EUR preview and canonical totals round the unit before multiplying quantity', async () => {
    const preview = await previewAndSnapshot(
      [{ variantId: 'a', unitPriceUsd: 15.25, quantity: 3 }],
      1500,
      { currency: 'EUR', multiplier: 0.92345 },
    );
    assert.deepEqual(preview.linePricesByVariantId.a, { unitPriceNum: 14.08, lineTotalNum: 42.24 });
    assert.equal(preview.retailPriceTotalNum, 42.24);
    assert.equal(preview.shippingPriceNum, 13.86);
    assert.equal(preview.totalPriceNum, 56.1);
  });

  test('multi-line preview totals and line displays match the canonical snapshot', async () => {
    const preview = await previewAndSnapshot(
      [
        { variantId: 'a', unitPriceUsd: 15.25, quantity: 3 },
        { variantId: 'b', unitPriceUsd: 9.99, quantity: 2 },
      ],
      1500,
      { currency: 'EUR', multiplier: 0.92345 },
    );
    assert.equal(preview.retailPriceTotalNum, 60.7);
    assert.equal(preview.totalPriceNum, 74.56);
  });

  test('HUF, JPY, and TWD use canonical zero-digit unit and shipping rounding', async () => {
    for (const currency of ['HUF', 'JPY', 'TWD']) {
      const preview = await previewAndSnapshot(
        [{ variantId: 'a', unitPriceUsd: 15.25, quantity: 3 }],
        225,
        { currency, multiplier: 1.11 },
      );
      assert.equal(preview.retailPriceTotalNum, 51);
      // Rounding cents upward first would incorrectly turn 2.4975 into 3.
      assert.equal(preview.shippingPriceNum, 2);
      assert.equal(preview.totalPriceNum, 53);
      assert.equal(formatOrderMoney(53, currency).includes('.00'), false);
    }
  });

  test('USD previews retain exact multi-line totals without floating-point addition drift', async () => {
    const lines = [
      { variantId: 'a', unitPriceUsd: 0.1, quantity: 3 },
      { variantId: 'b', unitPriceUsd: 0.2, quantity: 1 },
    ];
    const usd = { currency: 'USD', multiplier: 1 };
    const preview = await previewAndSnapshot(lines, 500, usd);
    assert.equal(preview.retailPriceTotalNum, 0.5);
    assert.equal(preview.totalPriceNum, 5.5);
    assert.equal(calculateOrderPreviewTotals(lines, 0, usd).totalPriceNum, 0.5);
  });

  test('preview and canonical adapters share the supported-currency fallback', async () => {
    for (const conversion of [
      { currency: 'NGN', multiplier: 1400 },
      { currency: undefined, multiplier: 1 },
    ]) {
      const resolution = resolveOrderCurrency(conversion);
      assert.deepEqual(resolution, { currency: 'USD', multiplier: 1 });
      const preview = await previewAndSnapshot(
        [{ variantId: 'a', unitPriceUsd: 15.25, quantity: 3 }],
        500,
        resolution,
      );
      assert.equal(preview.totalPriceNum, 50.75);
    }
    assert.deepEqual(resolveOrderCurrency({ currency: 'eur', multiplier: 0.92345 }), {
      currency: 'EUR',
      multiplier: 0.92345,
    });
  });

  test('invalid conversion, quantities, and overflowing money cannot become preview totals', () => {
    const usd = { currency: 'USD', multiplier: 1 };
    for (const multiplier of [NaN, Infinity, 0, -1]) {
      assert.throws(() => unitUsdToMinor(10, { ...usd, multiplier }), RangeError);
      assert.throws(() => shippingUsdCentsToMinor(500, { ...usd, multiplier }), RangeError);
    }
    for (const quantity of [0, -1, 0.5, Number.MAX_SAFE_INTEGER])
      assert.throws(
        () => calculateOrderPreviewTotals([{ variantId: 'a', unitPriceUsd: 10, quantity }], 0, usd),
        RangeError,
      );
    assert.throws(() => unitUsdToMinor(Infinity, usd), RangeError);
    assert.throws(() => unitUsdToMinor(-1, usd), RangeError);
    assert.throws(() => shippingUsdCentsToMinor(1.5, usd), RangeError);
  });
});

describe('order viewing access', () => {
  const start = Date.UTC(2026, 10, 22, 12);
  const day = 24 * 60 * 60 * 1000;
  const keys = {
    first: 'first-offline-viewing-key-with-at-least-32-bytes',
    next: 'next-offline-viewing-key-with-at-least-32-bytes',
  };
  const order = {
    orderToken: 'local-order-reference',
    userId: null as string | null,
    capturePayload: {
      id: 'private-paypal-capture-reference',
      status: 'COMPLETED',
      amount: { value: '25.00', currency_code: 'USD' },
      final_capture: true,
    } as unknown,
  };

  /** Only this test store implements persistence; it never opens a connection. */
  class MemoryViewingStore implements OrderViewingStore {
    rows = new Map<string, OrderViewingRecord>();
    reads = 0;
    writes = 0;
    failRead = false;
    failWrite = false;

    async read(orderToken: string) {
      this.reads++;
      if (this.failRead) throw new Error('private storage failure: customer@example.test');
      return structuredClone(this.rows.get(orderToken) ?? null);
    }

    async compareAndSwap(expected: OrderViewingRecord | null, next: OrderViewingRecord) {
      if (this.failWrite) throw new Error('private storage failure: customer@example.test');
      const current = this.rows.get(next.orderToken) ?? null;
      // Compare the entire snapshot so a concurrent disabling cannot be overwritten.
      if (!isDeepStrictEqual(current, expected)) return false;
      this.rows.set(next.orderToken, structuredClone(next));
      this.writes++;
      return true;
    }

    current() {
      const row = this.rows.get(order.orderToken);
      assert.ok(row);
      return structuredClone(row);
    }
  }

  function fixture() {
    const store = new MemoryViewingStore();
    let time = start;
    const access = createOrderViewingAccess({
      store,
      activeKeyId: 'first',
      keys,
      now: () => time,
    });
    return { store, access, now: () => time, at: (next: number) => (time = next) };
  }

  function decode(token: string, purpose = 'order-view') {
    const [format, keyId, ...encrypted] = token.split('.');
    assert.equal(format, 'ov1');
    assert.ok(keyId === 'first' || keyId === 'next');
    return JSON.parse(
      decryptServerText(encrypted.join('.'), {
        secret: keys[keyId],
        purpose: `checkout/${purpose}`,
      }),
    ) as Record<string, unknown>;
  }

  function encode(payload: unknown, purpose = 'order-view', keyId: keyof typeof keys = 'first') {
    return `ov1.${keyId}.${encryptServerText(JSON.stringify(payload), {
      secret: keys[keyId],
      purpose: `checkout/${purpose}`,
    })}`;
  }

  async function issue(f: ReturnType<typeof fixture>, input = order) {
    const token = await f.access.issue(input);
    assert.ok(token);
    return token;
  }

  test('viewing links keep only protected order-access fields and expire after exactly 90 days', async () => {
    const f = fixture();
    const token = await issue(f);
    const payload = decode(token);
    assert.deepEqual(Object.keys(payload).sort(), [
      'expiresAt',
      'formatVersion',
      'generationId',
      'issuedAt',
      'keyId',
      'orderToken',
      'purpose',
    ]);
    assert.equal(payload.purpose, 'order-view');
    assert.equal(payload.orderToken, order.orderToken);
    assert.equal(payload.formatVersion, 1);
    assert.equal(payload.keyId, 'first');
    assert.equal(payload.issuedAt, start);
    assert.equal(payload.expiresAt, start + 90 * day);
    assert.equal(ORDER_VIEW_LINK_SECONDS, 90 * 24 * 60 * 60);
    const generation = payload.generationId as string;
    assert.equal(Buffer.from(generation, 'base64url').byteLength, 32);
    assert.equal(Buffer.from(generation, 'base64url').toString('base64url'), generation);
    assert.ok(!token.includes(order.orderToken));
    assert.ok(!JSON.stringify(payload).includes('private-paypal-capture-reference'));
    assert.equal(await f.access.validateLink(order, token), true);
  });

  test('issuance requires complete saved capture evidence and never writes for unpaid input', async () => {
    for (const capturePayload of [
      null,
      {},
      { status: 'COMPLETED' },
      {
        id: 'authorization-only',
        status: 'AUTHORIZED',
        amount: { value: '25', currency_code: 'USD' },
      },
      { id: 'pending', status: 'PENDING', amount: { value: '25', currency_code: 'USD' } },
      { ...(order.capturePayload as object), final_capture: false },
    ]) {
      const f = fixture();
      assert.equal(await f.access.issue({ ...order, capturePayload }), null);
      assert.equal(f.store.writes, 0);
    }
  });

  test('delivery retries reuse the current generation and fixed dates without another write', async () => {
    const f = fixture();
    const first = await issue(f);
    const saved = f.store.current();
    f.at(start + 5 * day);
    const retry = await issue(f);
    assert.deepEqual(decode(retry), decode(first));
    assert.deepEqual(f.store.current(), saved);
    assert.equal(f.store.writes, 1);
  });

  test('link and browser reads always check storage and never change saved state', async () => {
    const f = fixture();
    const token = await issue(f);
    const browser = await f.access.redeemLink(order, token, null);
    assert.ok(browser);
    const saved = f.store.current();
    const reads = f.store.reads;
    for (let i = 0; i < 3; i++) {
      assert.equal(await f.access.validateLink(order, token), true);
      assert.equal(await f.access.validateBrowserAccess(order, browser, null), true);
    }
    assert.ok(f.store.reads >= reads + 6);
    assert.equal(f.store.writes, 1);
    assert.deepEqual(f.store.current(), saved);
  });

  test('link access starts at issuance and ends exactly at its fixed expiry', async () => {
    const f = fixture();
    const token = await issue(f);
    f.at(start - 1);
    assert.equal(await f.access.validateLink(order, token), false);
    f.at(start + 90 * day - 1);
    assert.equal(await f.access.validateLink(order, token), true);
    f.at(start + 90 * day);
    assert.equal(await f.access.validateLink(order, token), false);
    assert.equal(await f.access.redeemLink(order, token, null), null);
    assert.equal(await f.access.issue(order), null);
  });

  test('expired access needs explicit verified replacement rather than a delivery retry', async () => {
    const f = fixture();
    const old = await issue(f);
    const generation = f.store.current().generationId;
    f.at(start + 91 * day);
    assert.equal(await f.access.issue(order), null);
    const renewed = await f.access.replaceAfterVerification(order, generation);
    assert.ok(renewed);
    assert.equal(decode(renewed).issuedAt, start + 91 * day);
    assert.equal(decode(renewed).expiresAt, start + 181 * day);
    assert.equal(await f.access.validateLink(order, old), false);
    assert.equal(await f.access.validateLink(order, renewed), true);
  });

  test('browser access lasts at most 30 days and checks do not extend it', async () => {
    const f = fixture();
    const link = await issue(f);
    const browser = await f.access.redeemLink(order, link, null);
    assert.ok(browser);
    const payload = decode(browser, 'order-view-browser');
    assert.equal(ORDER_VIEW_BROWSER_SECONDS, 30 * 24 * 60 * 60);
    assert.equal(payload.purpose, 'order-view-browser');
    assert.equal(payload.browserIssuedAt, start);
    assert.equal(payload.browserExpiresAt, start + 30 * day);
    f.at(start + 30 * day - 1);
    assert.equal(await f.access.validateBrowserAccess(order, browser, null), true);
    f.at(start + 30 * day);
    assert.equal(await f.access.validateBrowserAccess(order, browser, null), false);
    assert.equal(await f.access.validateLink(order, link), true);
    assert.equal(f.store.writes, 1);
  });

  test('late redemption cannot extend browser access beyond the emailed link expiry', async () => {
    const f = fixture();
    const link = await issue(f);
    f.at(start + 89 * day);
    const browser = await f.access.redeemLink(order, link, null);
    assert.ok(browser);
    assert.equal(decode(browser, 'order-view-browser').browserExpiresAt, start + 90 * day);
    f.at(start + 90 * day - 1);
    assert.equal(await f.access.validateBrowserAccess(order, browser, null), true);
    f.at(start + 90 * day);
    assert.equal(await f.access.validateBrowserAccess(order, browser, null), false);
  });

  test('a storage read crossing expiry cannot approve an expired link or browser', async () => {
    for (const browserCheck of [false, true]) {
      const f = fixture();
      const link = await issue(f);
      const browser = await f.access.redeemLink(order, link, null);
      assert.ok(browser);
      const expiry = start + (browserCheck ? 30 : 90) * day;
      const read = f.store.read.bind(f.store);
      f.store.read = async (orderToken) => {
        const row = await read(orderToken);
        f.at(expiry);
        return row;
      };
      f.at(expiry - 1);
      assert.equal(
        browserCheck
          ? await f.access.validateBrowserAccess(order, browser, null)
          : await f.access.validateLink(order, link),
        false,
      );
    }
  });

  test('browser access stays with its exact viewer, including a guest becoming signed in', async () => {
    const f = fixture();
    const link = await issue(f);
    const guest = await f.access.redeemLink(order, link, null);
    const alice = await f.access.redeemLink(order, link, 'alice');
    assert.ok(guest && alice);
    assert.equal(await f.access.validateBrowserAccess(order, guest, null), true);
    assert.equal(await f.access.validateBrowserAccess(order, guest, 'alice'), false);
    assert.equal(await f.access.validateBrowserAccess(order, alice, 'alice'), true);
    assert.equal(await f.access.validateBrowserAccess(order, alice, 'bob'), false);
    assert.equal(await f.access.validateBrowserAccess(order, alice, null), false);
  });

  test('an owner change invalidates earlier links and browsers until verified replacement', async () => {
    const f = fixture();
    const original = { ...order, userId: 'original-owner' };
    const link = await issue(f, original);
    const browser = await f.access.redeemLink(original, link, 'viewer');
    assert.ok(browser);
    const claimed = { ...order, userId: 'new-owner' };
    assert.equal(await f.access.validateLink(claimed, link), false);
    assert.equal(await f.access.validateBrowserAccess(claimed, browser, 'viewer'), false);
    assert.equal(await f.access.issue(claimed), null);
    const replacement = await f.access.replaceAfterVerification(
      claimed,
      f.store.current().generationId,
    );
    assert.ok(replacement);
    assert.equal(await f.access.validateLink(claimed, replacement), true);
  });

  test('replacement invalidates the old link and every browser derived from it', async () => {
    const f = fixture();
    const old = await issue(f);
    const guest = await f.access.redeemLink(order, old, null);
    const account = await f.access.redeemLink(order, old, 'account');
    assert.ok(guest && account);
    const generation = f.store.current().generationId;
    f.at(start + day);
    const replacement = await f.access.replaceAfterVerification(order, generation);
    assert.ok(replacement);
    assert.notEqual(f.store.current().generationId, generation);
    assert.equal(await f.access.validateLink(order, old), false);
    assert.equal(await f.access.redeemLink(order, old, null), null);
    assert.equal(await f.access.validateBrowserAccess(order, guest, null), false);
    assert.equal(await f.access.validateBrowserAccess(order, account, 'account'), false);
    assert.equal(await f.access.validateLink(order, replacement), true);
  });

  test('disabling stops both forms of access and retries cannot silently enable them again', async () => {
    const f = fixture();
    const link = await issue(f);
    const browser = await f.access.redeemLink(order, link, null);
    assert.ok(browser);
    const generation = f.store.current().generationId;
    f.at(start + day);
    assert.equal(await f.access.disableAfterVerification(order, generation), true);
    const writes = f.store.writes;
    assert.equal(await f.access.disableAfterVerification(order, generation), true);
    assert.equal(f.store.writes, writes);
    assert.equal(await f.access.validateLink(order, link), false);
    assert.equal(await f.access.validateBrowserAccess(order, browser, null), false);
    assert.equal(await f.access.issue(order), null);
    const renewed = await f.access.replaceAfterVerification(order, generation);
    assert.ok(renewed);
    assert.equal(await f.access.validateLink(order, renewed), true);
  });

  test('parallel first issuance shares one stored generation', async () => {
    const f = fixture();
    const issued = await Promise.all(Array.from({ length: 4 }, () => f.access.issue(order)));
    assert.ok(issued.every((value) => typeof value === 'string'));
    assert.equal(new Set(issued.map((value) => decode(value!).generationId)).size, 1);
    assert.equal(f.store.writes, 1);
  });

  test('parallel verified replacements have only one winner for the expected generation', async () => {
    const f = fixture();
    const old = await issue(f);
    const generation = f.store.current().generationId;
    const replaced = await Promise.all(
      Array.from({ length: 4 }, () => f.access.replaceAfterVerification(order, generation)),
    );
    const winner = replaced.filter((value): value is string => value !== null);
    assert.equal(winner.length, 1);
    assert.equal(await f.access.validateLink(order, winner[0]), true);
    assert.equal(await f.access.validateLink(order, old), false);
    assert.equal(f.store.writes, 2);
  });

  test('a stale replacement cannot overwrite a concurrent disabling of the same generation', async () => {
    const f = fixture();
    const old = await issue(f);
    const generation = f.store.current().generationId;
    const [disabled, replacement] = await Promise.all([
      f.access.disableAfterVerification(order, generation),
      f.access.replaceAfterVerification(order, generation),
    ]);
    assert.equal(disabled, true);
    assert.equal(replacement, null);
    assert.equal(await f.access.validateLink(order, old), false);
  });

  test('missing, malformed, altered and wrong-order links never grant access', async () => {
    const f = fixture();
    const link = await issue(f);
    for (const value of [undefined, null, 12, {}, '', 'ov1', 'x'.repeat(5000), `${link}x`]) {
      assert.equal(await f.access.validateLink(order, value), false);
      assert.equal(await f.access.redeemLink(order, value, null), null);
    }
    assert.equal(
      await f.access.validateLink({ ...order, orderToken: 'another-order' }, link),
      false,
    );
    assert.equal(
      await f.access.redeemLink({ ...order, orderToken: 'another-order' }, link, null),
      null,
    );
  });

  test('link, browser and legacy grant purposes are not interchangeable', async () => {
    const f = fixture();
    const link = await issue(f);
    const browser = await f.access.redeemLink(order, link, null);
    assert.ok(browser);
    assert.equal(await f.access.validateLink(order, browser), false);
    assert.equal(await f.access.validateBrowserAccess(order, link, null), false);
    assert.equal(await f.access.validateLink(order, encode(decode(link), 'access')), false);
    assert.equal(
      await f.access.validateLink(order, encode({ ...decode(link), purpose: 'payment' })),
      false,
    );
  });

  test('protected payloads still need valid dates, generation, format, purpose and key identity', async () => {
    const f = fixture();
    const link = await issue(f);
    const payload = decode(link);
    for (const patch of [
      { purpose: 'payment' },
      { formatVersion: 2 },
      { keyId: 'next' },
      { orderToken: 'another-order' },
      { generationId: 'short' },
      { generationId: 'A'.repeat(42) + 'B' },
      { issuedAt: start + 1 },
      { issuedAt: '2026-11-22T12:00:00Z' },
      { issuedAt: -1 },
      { issuedAt: start + 0.5 },
      { expiresAt: start + 91 * day },
      { expiresAt: start + 90 * day - 1 },
      { expiresAt: null },
    ]) {
      assert.equal(await f.access.validateLink(order, encode({ ...payload, ...patch })), false);
    }
    for (const payload of [null, [], 'order', { purpose: 'order-view' }])
      assert.equal(await f.access.validateLink(order, encode(payload)), false);
  });

  test('malformed stored records deny links, browsers and implicit issuance', async () => {
    const f = fixture();
    const link = await issue(f);
    const browser = await f.access.redeemLink(order, link, null);
    assert.ok(browser);
    const saved = f.store.current();
    for (const patch of [
      { orderToken: 'another-order' },
      { ownerIdAtIssue: 12 },
      { generationId: 'short' },
      { formatVersion: 2 },
      { keyId: 'missing' },
      { issuedAt: start + 1 },
      { issuedAt: start + 0.5 },
      { expiresAt: start + 91 * day },
      { expiresAt: 'never' },
      { disabledAt: 0 },
      { disabledAt: undefined },
    ]) {
      f.store.rows.set(order.orderToken, { ...saved, ...patch } as OrderViewingRecord);
      assert.equal(await f.access.validateLink(order, link), false);
      assert.equal(await f.access.validateBrowserAccess(order, browser, null), false);
      assert.equal(await f.access.issue(order), null);
    }
  });

  test('browser payloads cannot change viewer, owner, duration or issuance dates', async () => {
    const f = fixture();
    const link = await issue(f);
    const browser = await f.access.redeemLink(order, link, 'viewer');
    assert.ok(browser);
    const payload = decode(browser, 'order-view-browser');
    for (const patch of [
      { viewerId: 'another-viewer' },
      { ownerId: 'another-owner' },
      { browserIssuedAt: start + 1 },
      { browserIssuedAt: start - 1 },
      { browserExpiresAt: start + 31 * day },
      { browserExpiresAt: start + 91 * day },
      { browserExpiresAt: 'never' },
      { browserExpiresAt: null },
    ])
      assert.equal(
        await f.access.validateBrowserAccess(
          order,
          encode({ ...payload, ...patch }, 'order-view-browser'),
          'viewer',
        ),
        false,
      );
  });

  test('key rotation accepts an allowed old key without extending access and retires it explicitly', async () => {
    const f = fixture();
    const old = await issue(f);
    const generation = f.store.current().generationId;
    const rotated = createOrderViewingAccess({
      store: f.store,
      activeKeyId: 'next',
      keys,
      now: f.now,
    });
    assert.equal(await rotated.validateLink(order, old), true);
    const retry = await rotated.issue(order);
    assert.ok(retry);
    assert.deepEqual(decode(retry), decode(old));
    const replacement = await rotated.replaceAfterVerification(order, generation);
    assert.ok(replacement);
    assert.equal(decode(replacement).keyId, 'next');
    const retired = createOrderViewingAccess({
      store: f.store,
      activeKeyId: 'next',
      keys: { next: keys.next },
      now: f.now,
    });
    assert.equal(await retired.validateLink(order, old), false);
    assert.equal(await retired.validateLink(order, replacement), true);
    assert.equal(
      await retired.validateLink(order, replacement.replace('ov1.next.', 'ov1.unknown.')),
      false,
    );
  });

  test('a removed signing key requires verified replacement rather than silently reissuing the old link', async () => {
    const f = fixture();
    const old = await issue(f);
    const generation = f.store.current().generationId;
    const retired = createOrderViewingAccess({
      store: f.store,
      activeKeyId: 'next',
      keys: { next: keys.next },
      now: f.now,
    });
    assert.equal(await retired.validateLink(order, old), false);
    assert.equal(await retired.issue(order), null);
    const replacement = await retired.replaceAfterVerification(order, generation);
    assert.ok(replacement);
    assert.equal(await retired.validateLink(order, replacement), true);
  });

  test('a signature alone cannot restore access when the current storage record is missing', async () => {
    const f = fixture();
    const link = await issue(f);
    const browser = await f.access.redeemLink(order, link, null);
    assert.ok(browser);
    f.store.rows.clear();
    assert.equal(await f.access.validateLink(order, link), false);
    assert.equal(await f.access.validateBrowserAccess(order, browser, null), false);
  });

  test('storage read and write failures deny access without returning private errors', async () => {
    const f = fixture();
    const link = await issue(f);
    const browser = await f.access.redeemLink(order, link, null);
    assert.ok(browser);
    const generation = f.store.current().generationId;
    f.store.failRead = true;
    assert.equal(await f.access.validateLink(order, link), false);
    assert.equal(await f.access.validateBrowserAccess(order, browser, null), false);
    assert.equal(await f.access.redeemLink(order, link, null), null);
    assert.equal(await f.access.issue(order), null);
    assert.equal(await f.access.replaceAfterVerification(order, generation), null);
    assert.equal(await f.access.disableAfterVerification(order, generation), false);
    f.store.failRead = false;
    f.store.failWrite = true;
    assert.equal(await f.access.replaceAfterVerification(order, generation), null);
    assert.equal(await f.access.disableAfterVerification(order, generation), false);
    f.store.rows.clear();
    assert.equal(await f.access.issue(order), null);
  });
});

describe('order viewing flow', () => {
  const origin = 'https://shop.example.test';
  const start = Date.UTC(2026, 10, 23, 12);
  const day = 86_400_000;
  const paidOrder: OrderViewingOrder = {
    orderToken: 'local-order-reference',
    userId: null,
    capturePayload: {
      id: 'private-capture-reference',
      status: 'COMPLETED',
      amount: { value: '25.00', currency_code: 'USD' },
      final_capture: true,
    },
  };

  /** In-memory access records only; these tests never open a database or create orders. */
  class MemoryStore implements OrderViewingStore {
    rows = new Map<string, OrderViewingRecord>();
    reads = 0;
    writes = 0;
    failRead = false;

    async read(orderToken: string) {
      this.reads++;
      if (this.failRead) throw new Error('private storage failure for customer@example.test');
      return structuredClone(this.rows.get(orderToken) ?? null);
    }

    async compareAndSwap(expected: OrderViewingRecord | null, next: OrderViewingRecord) {
      if (!isDeepStrictEqual(this.rows.get(next.orderToken) ?? null, expected)) return false;
      this.rows.set(next.orderToken, structuredClone(next));
      this.writes++;
      return true;
    }

    generation() {
      const row = this.rows.get(paidOrder.orderToken);
      assert.ok(row);
      return row.generationId;
    }
  }

  function fixture(site = origin) {
    const store = new MemoryStore();
    let time = start;
    let viewerId: string | null = null;
    let row: OrderViewingOrder | null = structuredClone(paidOrder);
    let failure: 'viewer' | 'order' | 'verification' | null = null;
    let proofOverride: Partial<OrderViewingVerification> | null | undefined;
    const usedCodes = new Set<string>();
    const calls = { viewer: 0, order: 0, verification: 0, reader: 0 };
    const access = createOrderViewingAccess({
      store,
      activeKeyId: 'offline',
      keys: { offline: 'offline-viewing-flow-key-with-at-least-32-bytes' },
      now: () => time,
    });
    const dependencies = {
      origin: site,
      access,
      now: () => time,
      readViewer: async () => {
        calls.viewer++;
        if (failure === 'viewer') throw new Error('private viewer failure: customer@example.test');
        return viewerId;
      },
      readOrder: async (orderToken: string) => {
        calls.order++;
        if (failure === 'order') throw new Error('private order failure: customer@example.test');
        return row?.orderToken === orderToken ? structuredClone(row) : null;
      },
      consumeRenewalVerification: async ({
        order,
        viewerId,
        code,
      }: {
        order: OrderViewingOrder;
        viewerId: string | null;
        code: string;
      }) => {
        calls.verification++;
        if (failure === 'verification')
          throw new Error('private code failure: customer@example.test');
        if (code !== '654321' || usedCodes.has(code) || proofOverride === null) return null;
        usedCodes.add(code);
        return {
          orderToken: order.orderToken,
          ownerId: order.userId,
          viewerId,
          generationId: store.generation(),
          ...proofOverride,
        };
      },
    };
    const flow = createOrderViewingFlow(dependencies);
    return {
      store,
      access,
      flow,
      calls,
      dependencies,
      at: (next: number) => (time = next),
      viewer: (next: string | null) => (viewerId = next),
      order: (next: OrderViewingOrder | null) => (row = next),
      fail: (next: typeof failure) => (failure = next),
      proof: (next: typeof proofOverride) => (proofOverride = next),
      async link() {
        const token = await access.issue(paidOrder);
        assert.ok(token);
        return token;
      },
      reader: async () => {
        calls.reader++;
        return Response.json({ status: 'Payment received' });
      },
    };
  }

  function post(
    body: unknown,
    options: {
      site?: string;
      url?: string;
      method?: string;
      headers?: Record<string, string | null>;
      raw?: string;
    } = {},
  ) {
    const site = options.site ?? origin;
    const headers = new Headers({ origin: site, 'content-type': 'application/json' });
    for (const [name, value] of Object.entries(options.headers ?? {}))
      if (value === null) headers.delete(name);
      else headers.set(name, value);
    const method = options.method ?? 'POST';
    return new Request(options.url ?? `${site}/api/shop/checkout/view/open`, {
      method,
      headers,
      ...(method === 'GET' || method === 'HEAD'
        ? {}
        : { body: options.raw ?? JSON.stringify(body) }),
    });
  }

  function readRequest(cookie?: string, url = `${origin}/api/shop/orders/status`) {
    return new Request(url, { headers: cookie ? { cookie } : {} });
  }

  function privateResponse(response: Response) {
    assert.equal(response.headers.get('cache-control'), 'private, no-store');
    assert.equal(response.headers.get('referrer-policy'), 'no-referrer');
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  }

  async function open(f: ReturnType<typeof fixture>, link: string) {
    const response = await f.flow.exchange(
      post({ orderToken: paidOrder.orderToken, credential: link }),
    );
    assert.equal(response.status, 200);
    const name = f.flow.cookieName(paidOrder.orderToken);
    const cookie = response.cookies.get(name);
    assert.ok(cookie?.value);
    return { response, cookie, header: `${name}=${cookie.value}` };
  }

  test('exchange grants a separate host-only viewing cookie and only a fixed local details URL', async () => {
    const f = fixture();
    const link = await f.link();
    const { response, cookie } = await open(f, link);
    privateResponse(response);
    assert.deepEqual(await response.json(), {
      ok: true,
      redirectTo: `/shop/checkout/confirmation/${paidOrder.orderToken}?view=details`,
    });
    assert.ok(cookie.name.startsWith('__Host-order-view-'));
    assert.equal(cookie.httpOnly, true);
    assert.equal(cookie.secure, true);
    assert.equal(cookie.sameSite, 'lax');
    assert.equal(cookie.path, '/');
    assert.equal(cookie.domain, undefined);
    assert.equal(cookie.maxAge, undefined);
    assert.ok(cookie.expires instanceof Date);
    assert.equal(cookie.expires.getTime(), start + 30 * day);
    assert.equal(f.store.writes, 1);
    assert.equal(f.calls.verification, 0);
  });

  test('late exchange keeps the cookie within the original 90-day link expiry', async () => {
    const f = fixture();
    const link = await f.link();
    f.at(start + 89 * day);
    const { cookie } = await open(f, link);
    assert.ok(cookie.expires instanceof Date);
    assert.equal(cookie.expires.getTime(), start + 90 * day);
  });

  test('explicitly configured loopback development uses a distinct non-Secure cookie', async () => {
    const site = 'http://localhost:3001';
    const f = fixture(site);
    const link = await f.link();
    const response = await f.flow.exchange(
      post({ orderToken: paidOrder.orderToken, credential: link }, { site }),
    );
    assert.equal(response.status, 200);
    const cookie = response.cookies.get(f.flow.cookieName(paidOrder.orderToken));
    assert.ok(cookie);
    assert.ok(cookie.name.startsWith('order-view-'));
    assert.equal(cookie.secure, false);
    assert.equal(cookie.httpOnly, true);
  });

  test('the configured origin must be HTTPS or a loopback development origin', () => {
    const f = fixture();
    for (const site of [
      'http://shop.example.test',
      'ftp://shop.example.test',
      'https://person:secret@shop.example.test',
      `${origin}/another-path`,
      `${origin}?redirect=elsewhere`,
      `${origin}#credential`,
    ])
      assert.throws(() => createOrderViewingFlow({ ...f.dependencies, origin: site }));
  });

  test('GET and unsupported exchange or renewal methods cause no dependency reads or writes', async () => {
    const f = fixture();
    for (const method of ['GET', 'HEAD', 'OPTIONS', 'PUT', 'DELETE']) {
      for (const handler of [f.flow.exchange, f.flow.renew]) {
        const response = await handler(post({}, { method }));
        assert.equal(response.status, 405);
        assert.equal(response.headers.get('allow'), 'POST');
        assert.equal(response.headers.get('set-cookie'), null);
        privateResponse(response);
      }
    }
    assert.deepEqual(f.calls, { viewer: 0, order: 0, verification: 0, reader: 0 });
    assert.equal(f.store.reads, 0);
    assert.equal(f.store.writes, 0);
  });

  test('foreign, absent, same-site and forged origins are rejected before reading private data', async () => {
    const f = fixture();
    const rejected: Array<NonNullable<Parameters<typeof post>[1]>> = [
      { headers: { origin: null } },
      { headers: { origin: 'https://foreign.example.test' } },
      { headers: { 'sec-fetch-site': 'cross-site' } },
      { headers: { 'sec-fetch-site': 'same-site' } },
      {
        headers: {
          origin: 'https://foreign.example.test',
          host: 'foreign.example.test',
          'x-forwarded-host': 'foreign.example.test',
        },
      },
      { url: 'https://foreign.example.test/api/shop/checkout/view/open' },
    ];
    for (const options of rejected) {
      const response = await f.flow.exchange(post({}, options));
      assert.equal(response.status, 403);
      assert.deepEqual(await response.json(), { ok: false, code: 'ORDER_VIEW_ORIGIN_REJECTED' });
    }
    assert.deepEqual(f.calls, { viewer: 0, order: 0, verification: 0, reader: 0 });
  });

  test('forwarding and Host headers cannot override a valid trusted request origin', async () => {
    const f = fixture();
    const link = await f.link();
    const response = await f.flow.exchange(
      post(
        { orderToken: paidOrder.orderToken, credential: link },
        {
          headers: {
            host: 'foreign.example.test',
            'x-forwarded-host': 'foreign.example.test',
            'x-forwarded-proto': 'http',
          },
        },
      ),
    );
    assert.equal(response.status, 200);
    assert.equal(response.cookies.get(f.flow.cookieName(paidOrder.orderToken))?.secure, true);
  });

  test('credentials in URL queries or fragments and caller redirect targets are rejected', async () => {
    const f = fixture();
    for (const suffix of ['?credential=secret', '#credential=secret']) {
      const response = await f.flow.exchange(post({}, { url: `${origin}/open${suffix}` }));
      assert.equal(response.status, 400);
      assert.equal(response.headers.get('set-cookie'), null);
      assert.ok(!(await response.text()).includes('secret'));
    }
    const response = await f.flow.exchange(
      post({
        orderToken: paidOrder.orderToken,
        credential: 'secret',
        redirectTo: '//foreign.test',
      }),
    );
    assert.equal(response.status, 400);
    assert.equal(f.calls.order, 0);
  });

  test('strict JSON fields and malformed bodies fail before private dependencies', async () => {
    const f = fixture();
    for (const raw of [
      '{',
      'null',
      '[]',
      '"text"',
      '{}',
      '{"orderToken":"../order","credential":"x"}',
    ]) {
      const response = await f.flow.exchange(post({}, { raw }));
      assert.equal(response.status, 400);
      privateResponse(response);
    }
    for (const contentType of ['text/plain', 'multipart/form-data', 'application/json-invalid']) {
      const response = await f.flow.exchange(
        post({}, { headers: { 'content-type': contentType } }),
      );
      assert.equal(response.status, 415);
    }
    assert.deepEqual(f.calls, { viewer: 0, order: 0, verification: 0, reader: 0 });
  });

  test('chunked JSON is bounded and cancelled before session or order lookup', async () => {
    const f = fixture();
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"padding":"' + 'x'.repeat(4000)));
        controller.enqueue(new TextEncoder().encode('x'.repeat(4000) + '"}'));
      },
      cancel() {
        cancelled = true;
      },
    });
    const response = await f.flow.exchange(
      new Request(`${origin}/open`, {
        method: 'POST',
        headers: { origin, 'content-type': 'application/json' },
        body,
        duplex: 'half',
      } as RequestInit & { duplex: 'half' }),
    );
    assert.equal(response.status, 413);
    assert.equal(cancelled, true);
    assert.equal(f.calls.viewer, 0);
    assert.equal(f.calls.order, 0);
  });

  test('missing, expired, tampered and wrong-order links share a private denial without cookies', async () => {
    const f = fixture();
    const link = await f.link();
    const denied = async (orderToken: string, credential: string) => {
      const response = await f.flow.exchange(post({ orderToken, credential }));
      assert.equal(response.status, 403);
      assert.equal(response.headers.get('set-cookie'), null);
      privateResponse(response);
      assert.deepEqual(await response.json(), { ok: false, code: 'ORDER_VIEW_ACCESS_REQUIRED' });
    };
    await denied('unknown-order', link);
    await denied(paidOrder.orderToken, `${link}x`);
    f.store.rows.clear();
    await denied(paidOrder.orderToken, link);
    const renewed = await f.link();
    f.at(start + 90 * day);
    await denied(paidOrder.orderToken, renewed);
  });

  test('authorized status and receipt readers run only after a fresh browser-access check', async () => {
    const f = fixture();
    const { header } = await open(f, await f.link());
    let receiptSigns = 0;
    const request = () => readRequest(header);
    const beforeReads = f.store.reads;
    const status = await f.flow.read(request(), paidOrder.orderToken, f.reader);
    assert.equal(status.status, 200);
    assert.deepEqual(await status.json(), { status: 'Payment received' });
    const receipt = await f.flow.read(request(), paidOrder.orderToken, async () => {
      receiptSigns++;
      return new Response(null, {
        status: 307,
        headers: { location: 'https://download.example.test/short-lived' },
      });
    });
    assert.equal(receipt.status, 307);
    assert.equal(receiptSigns, 1);
    assert.equal(f.calls.reader, 1);
    assert.ok(f.store.reads >= beforeReads + 2);
    assert.equal(f.store.writes, 1);
    assert.equal(status.headers.get('set-cookie'), null);
    assert.equal(receipt.headers.get('set-cookie'), null);
    privateResponse(status);
    privateResponse(receipt);
  });

  test('missing, duplicated and legacy cookies cannot invoke a protected reader', async () => {
    const f = fixture();
    const { header } = await open(f, await f.link());
    for (const cookie of [
      undefined,
      'checkout-access-legacy=payment-grant',
      `${header}; ${header}`,
      'session=account',
    ]) {
      const response = await f.flow.read(readRequest(cookie), paidOrder.orderToken, f.reader);
      assert.equal(response.status, 403);
      assert.equal(response.headers.get('set-cookie'), null);
    }
    const response = await f.flow.read(readRequest(header), 'another-order', f.reader);
    assert.equal(response.status, 403);
    assert.equal(f.calls.reader, 0);
  });

  test('read boundaries reject mutation methods and foreign origins without invoking the reader', async () => {
    const f = fixture();
    const { header } = await open(f, await f.link());
    for (const request of [
      post({}, { headers: { cookie: header } }),
      new Request(`${origin}/status`, {
        headers: { cookie: header, origin: 'https://foreign.test' },
      }),
      new Request(`${origin}/status?verifyPayPal=1`, { headers: { cookie: header } }),
    ]) {
      const response = await f.flow.read(request, paidOrder.orderToken, f.reader);
      assert.ok([400, 403, 405].includes(response.status));
    }
    assert.equal(f.calls.reader, 0);
  });

  test('replacement, disabling and account switching reject old browser access before reads', async () => {
    for (const change of ['replace', 'disable', 'account'] as const) {
      const f = fixture();
      const { header } = await open(f, await f.link());
      if (change === 'replace')
        assert.ok(await f.access.replaceAfterVerification(paidOrder, f.store.generation()));
      else if (change === 'disable')
        assert.equal(
          await f.access.disableAfterVerification(paidOrder, f.store.generation()),
          true,
        );
      else f.viewer('another-account');
      const response = await f.flow.read(readRequest(header), paidOrder.orderToken, f.reader);
      assert.equal(response.status, 403);
      assert.equal(f.calls.reader, 0);
    }
  });

  test('browser expiry denies the receipt reader without changing or refreshing the cookie', async () => {
    const f = fixture();
    const { header } = await open(f, await f.link());
    f.at(start + 30 * day);
    const response = await f.flow.read(readRequest(header), paidOrder.orderToken, f.reader);
    assert.equal(response.status, 403);
    assert.equal(response.headers.get('set-cookie'), null);
    assert.equal(f.calls.reader, 0);
    assert.equal(f.store.writes, 1);
  });

  test('verified renewal grants a new browser cookie while invalidating the previous one', async () => {
    const f = fixture();
    const { header } = await open(f, await f.link());
    const oldGeneration = f.store.generation();
    f.at(start + 31 * day);
    const response = await f.flow.renew(
      post({ orderToken: paidOrder.orderToken, verificationCode: '654321' }),
    );
    assert.equal(response.status, 200);
    privateResponse(response);
    assert.notEqual(f.store.generation(), oldGeneration);
    assert.equal(f.calls.verification, 1);
    assert.equal(f.store.writes, 2);
    const body = await response.json();
    assert.deepEqual(body, {
      ok: true,
      redirectTo: `/shop/checkout/confirmation/${paidOrder.orderToken}?view=details`,
    });
    assert.equal(
      (await f.flow.read(readRequest(header), paidOrder.orderToken, f.reader)).status,
      403,
    );
    const cookie = response.cookies.get(f.flow.cookieName(paidOrder.orderToken));
    assert.ok(cookie?.value);
    assert.equal(
      (
        await f.flow.read(
          readRequest(`${cookie.name}=${cookie.value}`),
          paidOrder.orderToken,
          f.reader,
        )
      ).status,
      200,
    );
  });

  test('renewal requires exact proof bindings and single-use verification', async () => {
    for (const proof of [
      null,
      { orderToken: 'another-order' },
      { ownerId: 'another-owner' },
      { viewerId: 'another-viewer' },
      { generationId: 'A'.repeat(43) },
    ]) {
      const f = fixture();
      await f.link();
      f.proof(proof);
      const response = await f.flow.renew(
        post({ orderToken: paidOrder.orderToken, verificationCode: '654321' }),
      );
      assert.equal(response.status, 403);
      assert.equal(response.headers.get('set-cookie'), null);
      assert.equal(f.store.writes, 1);
    }
    const f = fixture();
    await f.link();
    const body = { orderToken: paidOrder.orderToken, verificationCode: '654321' };
    assert.equal((await f.flow.renew(post(body))).status, 200);
    assert.equal((await f.flow.renew(post(body))).status, 403);
    assert.equal(f.store.writes, 2);
  });

  test('browser verification flags and unpaid orders cannot authorize or consume renewal', async () => {
    const f = fixture();
    await f.link();
    const response = await f.flow.renew(
      post({ orderToken: paidOrder.orderToken, verificationCode: '654321', verified: true }),
    );
    assert.equal(response.status, 400);
    assert.equal(f.calls.verification, 0);
    f.order({ ...paidOrder, capturePayload: null });
    assert.equal(
      (await f.flow.renew(post({ orderToken: paidOrder.orderToken, verificationCode: '654321' })))
        .status,
      403,
    );
    assert.equal(f.calls.verification, 0);
    assert.equal(f.store.writes, 1);
  });

  test('simultaneous renewal requests cannot consume one verification twice or create two generations', async () => {
    const f = fixture();
    await f.link();
    const responses = await Promise.all(
      Array.from({ length: 3 }, () =>
        f.flow.renew(post({ orderToken: paidOrder.orderToken, verificationCode: '654321' })),
      ),
    );
    assert.equal(responses.filter((response) => response.status === 200).length, 1);
    assert.equal(responses.filter((response) => response.status === 403).length, 2);
    assert.equal(f.store.writes, 2);
  });

  test('cookie limits expire only older cookies in the viewing family', async () => {
    const f = fixture();
    const link = await f.link();
    const oldNames = ['one', 'two', 'three', 'four'].map(f.flow.cookieName);
    const response = await f.flow.exchange(
      post(
        { orderToken: paidOrder.orderToken, credential: link },
        {
          headers: {
            cookie: [
              ...oldNames.map((name) => `${name}=old`),
              'checkout-access-keep=legacy',
              'session=keep',
            ].join('; '),
          },
        },
      ),
    );
    assert.equal(response.status, 200);
    const expired = response.cookies.getAll().filter((cookie) => cookie.maxAge === 0);
    assert.deepEqual(
      expired.map((cookie) => cookie.name),
      oldNames.slice(0, 2),
    );
    assert.ok(expired.every((cookie) => cookie.httpOnly && cookie.secure && cookie.path === '/'));
    assert.equal(response.cookies.get('checkout-access-keep'), undefined);
    assert.equal(response.cookies.get('session'), undefined);
  });

  test('private dependency failures return fixed errors without tokens, addresses, or raw messages', async () => {
    for (const failure of ['viewer', 'order', 'verification'] as const) {
      const f = fixture();
      const link = await f.link();
      f.fail(failure);
      const response =
        failure === 'verification'
          ? await f.flow.renew(
              post({ orderToken: paidOrder.orderToken, verificationCode: '654321' }),
            )
          : await f.flow.exchange(post({ orderToken: paidOrder.orderToken, credential: link }));
      assert.equal(response.status, 503);
      assert.equal(response.headers.get('set-cookie'), null);
      privateResponse(response);
      assert.deepEqual(await response.json(), { ok: false, code: 'ORDER_VIEW_UNAVAILABLE' });
    }
    const f = fixture();
    const { header } = await open(f, await f.link());
    f.store.failRead = true;
    const response = await f.flow.read(readRequest(header), paidOrder.orderToken, f.reader);
    assert.equal(response.status, 403);
    assert.equal(f.calls.reader, 0);
    assert.equal(response.headers.get('set-cookie'), null);
  });

  test('protected readers cannot leak errors or set browser cookies through a read response', async () => {
    const f = fixture();
    const { header } = await open(f, await f.link());
    for (const respond of [
      async () => {
        throw new Error('private reader failure: customer@example.test');
      },
      async () =>
        new Response('private mutation response', {
          headers: { 'set-cookie': 'checkout-access-unsafe=value' },
        }),
    ]) {
      const response = await f.flow.read(readRequest(header), paidOrder.orderToken, respond);
      assert.equal(response.status, 503);
      assert.equal(response.headers.get('set-cookie'), null);
      privateResponse(response);
      assert.deepEqual(await response.json(), { ok: false, code: 'ORDER_VIEW_UNAVAILABLE' });
    }
  });
});

describe('order viewing store', () => {
  const at = Date.UTC(2026, 10, 23, 12, 30, 10, 123);
  const fields = [
    'disabledAt',
    'expiresAt',
    'formatVersion',
    'generationId',
    'issuedAt',
    'keyId',
    'orderToken',
    'ownerIdAtIssue',
  ];

  function record(patch: Partial<OrderViewingRecord> = {}): OrderViewingRecord {
    return {
      orderToken: 'local-order',
      ownerIdAtIssue: null,
      generationId: Buffer.alloc(32, 1).toString('base64url'),
      formatVersion: 1,
      keyId: 'offline-key',
      issuedAt: at,
      expiresAt: at + ORDER_VIEW_LINK_SECONDS * 1000,
      disabledAt: null,
      ...patch,
    };
  }

  function dbRow(value = record()): OrderViewingStoredRow {
    return {
      ...value,
      issuedAt: new Date(value.issuedAt),
      expiresAt: new Date(value.expiresAt),
      disabledAt: value.disabledAt === null ? null : new Date(value.disabledAt),
    };
  }

  /** Simulates the reviewed delegate contract, not Prisma or PostgreSQL compatibility. */
  class MemoryDelegate implements OrderViewingPersistence {
    rows = new Map<string, OrderViewingStoredRow>();
    reads: Parameters<OrderViewingPersistence['findUnique']>[0][] = [];
    inserts: Parameters<OrderViewingPersistence['createMany']>[0][] = [];
    updates: Parameters<OrderViewingPersistence['updateMany']>[0][] = [];

    async findUnique(input: Parameters<OrderViewingPersistence['findUnique']>[0]) {
      this.reads.push(structuredClone(input));
      return structuredClone(this.rows.get(input.where.orderToken) ?? null);
    }

    async createMany(input: Parameters<OrderViewingPersistence['createMany']>[0]) {
      this.inserts.push(structuredClone(input));
      const next = input.data[0];
      if (this.rows.has(next.orderToken)) return { count: 0 };
      this.rows.set(next.orderToken, structuredClone(next));
      return { count: 1 };
    }

    async updateMany(input: Parameters<OrderViewingPersistence['updateMany']>[0]) {
      this.updates.push(structuredClone(input));
      if (!isDeepStrictEqual(this.rows.get(input.where.orderToken), input.where))
        return { count: 0 };
      this.rows.set(input.data.orderToken, structuredClone(input.data));
      return { count: 1 };
    }
  }

  function fixture() {
    const delegate = new MemoryDelegate();
    return { delegate, store: createOrderViewingStore(delegate) };
  }

  test('date mapping preserves every millisecond and null through insert and read', async () => {
    const { delegate, store } = fixture();
    const next = record();
    assert.equal(await store.compareAndSwap(null, next), true);
    assert.deepEqual(delegate.inserts, [{ data: [dbRow(next)], skipDuplicates: true }]);
    assert.deepEqual(await store.read(next.orderToken), next);
    const stopped = { ...next, disabledAt: at + 456 };
    assert.equal(await store.compareAndSwap(next, stopped), true);
    assert.deepEqual(await store.read(next.orderToken), stopped);
    assert.equal(delegate.rows.get(next.orderToken)?.disabledAt?.getTime(), at + 456);
  });

  test('epoch zero disabling is preserved rather than confused with null', async () => {
    const { store } = fixture();
    const zero = record({ issuedAt: 0, expiresAt: ORDER_VIEW_LINK_SECONDS * 1000, disabledAt: 0 });
    assert.equal(await store.compareAndSwap(null, zero), true);
    assert.deepEqual(await store.read(zero.orderToken), zero);
  });

  test('reads select only access fields and rebuild their output without private extras', async () => {
    const { delegate, store } = fixture();
    const row = { ...dbRow(), customerEmail: 'private@example.test', rawProviderResponse: {} };
    delegate.rows.set(row.orderToken, row);
    const result = await store.read(row.orderToken);
    assert.deepEqual(Object.keys(delegate.reads[0].select).sort(), fields);
    assert.ok(Object.values(delegate.reads[0].select).every((value) => value === true));
    assert.deepEqual(delegate.reads[0].where, { orderToken: row.orderToken });
    assert.deepEqual(result, record());
    assert.equal(await store.read('missing-order'), null);
  });

  test('initial insertion is conditional and competing inserts leave one current row', async () => {
    const { delegate, store } = fixture();
    const first = record();
    const second = record({ generationId: Buffer.alloc(32, 2).toString('base64url') });
    const results = await Promise.all([
      store.compareAndSwap(null, first),
      store.compareAndSwap(null, second),
    ]);
    assert.deepEqual(results, [true, false]);
    assert.deepEqual(await store.read(first.orderToken), first);
    assert.equal(delegate.updates.length, 0);
  });

  test('replacement compares all prior access fields without a separate preflight read', async () => {
    const { delegate, store } = fixture();
    const before = record({ ownerIdAtIssue: 'account-a' });
    delegate.rows.set(before.orderToken, dbRow(before));
    const next = record({ generationId: Buffer.alloc(32, 2).toString('base64url') });
    assert.equal(await store.compareAndSwap(before, next), true);
    assert.deepEqual(delegate.updates, [{ where: dbRow(before), data: dbRow(next) }]);
    assert.deepEqual(Object.keys(delegate.updates[0].where).sort(), fields);
    assert.equal(delegate.reads.length, 0);
    assert.equal(await store.compareAndSwap(before, next), false);
  });

  test('a stale replacement cannot overwrite disabling or another winning replacement', async () => {
    const { delegate, store } = fixture();
    const before = record();
    delegate.rows.set(before.orderToken, dbRow(before));
    const stopped = { ...before, disabledAt: at + 100 };
    const next = record({ generationId: Buffer.alloc(32, 2).toString('base64url') });
    assert.deepEqual(
      await Promise.all([
        store.compareAndSwap(before, stopped),
        store.compareAndSwap(before, next),
      ]),
      [true, false],
    );
    assert.deepEqual(await store.read(before.orderToken), stopped);
    const other = record({ generationId: Buffer.alloc(32, 3).toString('base64url') });
    assert.deepEqual(
      await Promise.all([
        store.compareAndSwap(stopped, next),
        store.compareAndSwap(stopped, other),
      ]),
      [true, false],
    );
    assert.deepEqual(await store.read(before.orderToken), next);
  });

  test('a conditional change cannot move access to a different order', async () => {
    const { delegate, store } = fixture();
    await assert.rejects(
      store.compareAndSwap(record(), record({ orderToken: 'another-order' })),
      /Order viewing storage is unavailable\./u,
    );
    assert.equal(delegate.inserts.length + delegate.updates.length + delegate.reads.length, 0);
  });

  test('malformed domain input never reaches a persistence operation', async () => {
    const { delegate, store } = fixture();
    for (const patch of [
      { orderToken: '' },
      { orderToken: 'order\n' },
      { ownerIdAtIssue: undefined },
      { generationId: 'A'.repeat(42) + 'B' },
      { formatVersion: 2 },
      { keyId: 'key.with.dot' },
      { issuedAt: -1 },
      { issuedAt: at + 0.5 },
      { issuedAt: Number.MAX_SAFE_INTEGER },
      { expiresAt: at + ORDER_VIEW_LINK_SECONDS * 1000 + 1 },
      { disabledAt: at - 1 },
      { disabledAt: Infinity },
    ]) {
      const invalid = { ...record(), ...patch } as OrderViewingRecord;
      await assert.rejects(store.compareAndSwap(null, invalid), /storage is unavailable/u);
      await assert.rejects(store.compareAndSwap(invalid, record()), /storage is unavailable/u);
    }
    await assert.rejects(store.read(''), /storage is unavailable/u);
    assert.equal(delegate.inserts.length + delegate.updates.length + delegate.reads.length, 0);
  });

  test('invalid or mismatched stored rows are failures, never absence', async () => {
    const { delegate, store } = fixture();
    for (const patch of [
      { issuedAt: new Date(NaN) },
      { issuedAt: '2026-11-23T12:30:10.123Z' },
      { disabledAt: new Date(-1) },
      { disabledAt: undefined },
      { expiresAt: new Date(at + ORDER_VIEW_LINK_SECONDS * 1000 + 1) },
      { orderToken: 'wrong-order' },
      { ownerIdAtIssue: 42 },
      { formatVersion: 2 },
    ]) {
      delegate.rows.set('local-order', { ...dbRow(), ...patch } as OrderViewingStoredRow);
      await assert.rejects(store.read('local-order'), /storage is unavailable/u);
    }
  });

  test('only zero or one affected row is accepted', async () => {
    for (const count of [-1, 0.5, 2, NaN, undefined, '1']) {
      const delegate = new MemoryDelegate();
      delegate.createMany = async () => ({ count }) as { count: number };
      delegate.updateMany = async () => ({ count }) as { count: number };
      const store = createOrderViewingStore(delegate);
      await assert.rejects(store.compareAndSwap(null, record()), /storage is unavailable/u);
      await assert.rejects(store.compareAndSwap(record(), record()), /storage is unavailable/u);
    }
  });

  test('delegate failures expose no raw storage or customer details', async () => {
    const delegate = new MemoryDelegate();
    const broken = async (): Promise<never> => {
      throw new Error('private database endpoint: customer@example.test');
    };
    delegate.findUnique = broken;
    delegate.createMany = broken;
    delegate.updateMany = broken;
    const store = createOrderViewingStore(delegate);
    for (const operation of [
      () => store.read('local-order'),
      () => store.compareAndSwap(null, record()),
      () => store.compareAndSwap(record(), record()),
    ])
      await assert.rejects(operation(), {
        name: 'Error',
        message: 'Order viewing storage is unavailable.',
      });
  });
});

describe('original checkout', () => {
  function originalCheckoutRow(): OriginalCheckoutRow {
    const snapshot = finalizeCanonicalOrderSnapshot({
      version: 'shop-alpha-order-v1',
      hashAlgorithm: 'sha256',
      createdAt: '2026-10-27T00:00:00.000Z',
      destination: { countryIso3: 'USA', region: 'California' },
      currency: 'USD',
      lines: [
        {
          lineId: 'product:variant',
          productId: 'product',
          variantId: 'variant',
          supplierProductId: 'private-supplier-product',
          supplierVariantId: 'private-supplier-variant',
          sku: 'PRIVATE-SKU',
          sellerSku: null,
          title: 'Original shirt',
          selectedOptions: [{ name: 'Size', value: 'M' }],
          imageUrl: 'https://d2dytk4tvgwhb4.cloudfront.net/store/front.jpg',
          quantity: 2,
          unitAmount: { currency: 'USD', value: '15.00' },
          lineAmount: { currency: 'USD', value: '30.00' },
          shippingAllocation: { currency: 'USD', value: '5.00' },
        },
      ],
      subtotal: { currency: 'USD', value: '30.00' },
      shipping: { currency: 'USD', value: '5.00' },
      total: { currency: 'USD', value: '35.00' },
    });
    const address = {
      shipping_address_line_1: '12 Main Road',
      shipping_address_line_2: '',
      shipping_city: 'Los Angeles',
      shipping_state: 'California',
      shipping_country: 'USA',
      zip_code: '90001',
    };
    return {
      orderToken: 'original-order',
      userId: null,
      paypalOrderId: 'PAYPAL-ORIGINAL',
      paypalPaymentMode: null,
      paypalAuthorizationId: null,
      djangoOrderIntentUuid: 'django-intent',
      djangoOrderIntentOrderId: 'ORD-ORIGINAL',
      djangoOrderIntentPayload: {
        proof: {
          verified: true,
          intentUuid: 'django-intent',
          orderId: 'ORD-ORIGINAL',
          email: 'customer@example.com',
          addressHash: checkoutAddressHash(address),
        },
      },
      djangoOrderIntentVerifyPayload: { verified: true, retained: 'existing verification' },
      updatedAt: new Date('2026-11-21T12:00:00.000Z'),
      customerName: 'Original Customer',
      customerEmail: 'customer@example.com',
      countryIso2: 'US',
      countryIso3: 'USA',
      shippingSnapshot: address,
      canonicalOrderSnapshot: JSON.parse(JSON.stringify(snapshot)),
      canonicalOrderSnapshotVersion: snapshot.version,
      canonicalOrderSnapshotHash: snapshot.hash,
      status: 'intent_created',
      authorizePayload: null,
      capturePayload: null,
      lastEventType: null,
      lastErrorCode: null,
      lastErrorMessage: null,
      receiptLink: null,
      receiptFile: null,
      djangoPaymentSaveCustomId: null,
      djangoPaymentSaveResponsePayload: null,
      merchizeFulfillmentRequestPayload: null,
      merchizeFulfillmentResponsePayload: null,
      merchizeFulfillmentProcessingId: null,
      merchizeProviderOrderId: null,
      merchizeProviderOrderCode: null,
      fulfillmentAddressOverride: null,
      fulfillmentAddressOverrideReason: null,
      fulfillmentAddressOverriddenBy: null,
      fulfillmentAddressOverriddenAt: null,
      retryCount: 0,
      processingTriggerSource: null,
      processingTriggerDetail: null,
      processingTriggeredAt: null,
      processingCompletedAt: null,
      postProcessingLockId: null,
      postProcessingLockedAt: null,
      postProcessingLockExpiresAt: null,
    };
  }

  const rejectsResume = (row: OriginalCheckoutRow) =>
    assert.throws(
      () => toOriginalCheckout(row),
      (error) =>
        error instanceof CheckoutRequestError &&
        error.status === 409 &&
        error.code === 'ORIGINAL_CHECKOUT_REVIEW_REQUIRED',
    );

  test('original checkout exposes its sealed purchase without mutable cart or provider internals', () => {
    const result = toOriginalCheckout(originalCheckoutRow());
    assert.equal(result.orderToken, 'original-order');
    assert.equal(result.paypalOrderId, 'PAYPAL-ORIGINAL');
    assert.equal(result.countryCode, 'US');
    assert.deepEqual(result.quote, { currency: 'USD', subtotal: 30, shipping: 5, total: 35 });
    assert.equal(result.lines[0].quantity, 2);
    assert.equal(result.lines[0].unitAmount, '15.00');
    assert.equal(result.lines[0].options, 'Size: M');
    assert.doesNotMatch(
      JSON.stringify(result),
      /private-supplier|PRIVATE-SKU|authorizePayload|django-intent|userId|addressHash/,
    );
  });

  test('any progressed or uncertain payment evidence blocks original checkout resumption', () => {
    for (const status of [
      'intent_creating',
      'authorized',
      'captured',
      'pending',
      'error',
      'completed',
      'refunded',
    ])
      rejectsResume({ ...originalCheckoutRow(), status });
    for (const changed of [
      { paypalOrderId: null },
      { paypalAuthorizationId: 'authorization' },
      { authorizePayload: {} },
      { capturePayload: {} },
      { lastEventType: 'CHECKOUT.ORDER.APPROVED' },
      { lastErrorCode: 'UNCERTAIN' },
      { lastErrorMessage: 'secret diagnostic' },
      { receiptLink: 'https://receipt.invalid' },
      { receiptFile: 'receipt.pdf' },
      { djangoPaymentSaveCustomId: 'payment-save' },
      { djangoPaymentSaveResponsePayload: {} },
      { merchizeFulfillmentRequestPayload: {} },
      { merchizeFulfillmentResponsePayload: {} },
      { merchizeFulfillmentProcessingId: 'processing' },
      { merchizeProviderOrderId: 'provider-order' },
      { merchizeProviderOrderCode: 'provider-code' },
      { fulfillmentAddressOverride: {} },
      { retryCount: 1 },
      { processingTriggerSource: 'admin' },
      { processingTriggeredAt: new Date() },
      { processingCompletedAt: new Date() },
      { postProcessingLockId: 'lock' },
      { postProcessingLockedAt: new Date() },
      { postProcessingLockExpiresAt: new Date(0) },
    ])
      rejectsResume({ ...originalCheckoutRow(), ...changed });
  });

  test('legacy, incomplete, corrupted and missing-proof checkouts fail closed', () => {
    for (const changed of [
      {
        canonicalOrderSnapshot: null,
        canonicalOrderSnapshotVersion: null,
        canonicalOrderSnapshotHash: null,
      },
      { canonicalOrderSnapshot: null },
      { canonicalOrderSnapshot: { title: 'altered' } },
      { canonicalOrderSnapshotHash: 'a'.repeat(64) },
      { djangoOrderIntentPayload: null },
      { djangoOrderIntentUuid: null },
      { djangoOrderIntentOrderId: null },
      { djangoOrderIntentUuid: 'other-intent' },
      { djangoOrderIntentOrderId: 'other-order' },
      { customerEmail: 'other@example.com' },
      { shippingSnapshot: { broken: true } },
    ])
      rejectsResume({ ...originalCheckoutRow(), ...changed });
  });

  test('saved destination must match canonical country, region and the verified original address', () => {
    const row = originalCheckoutRow();
    const shipping = row.shippingSnapshot as Record<string, string>;
    for (const change of [
      { shipping_country: 'CAN' },
      { shipping_state: 'New York' },
      { shipping_address_line_1: '99 Changed Road' },
      { shipping_city: 'Changed City' },
      { zip_code: '99999' },
      { shipping_address_line_2: 'Apartment 2' },
    ])
      rejectsResume({ ...row, shippingSnapshot: { ...shipping, ...change } });
    rejectsResume({ ...row, countryIso2: 'CA' });
    rejectsResume({ ...row, countryIso3: 'CAN' });
    assert.equal(
      toOriginalCheckout({
        ...row,
        shippingSnapshot: { ...shipping, shipping_country: 'United States' },
      }).countryCode,
      'US',
    );
  });

  test('review identity is stable and binds the saved customer, address, provider order and sealed basket', () => {
    const row = originalCheckoutRow();
    const original = toOriginalCheckout(row);
    assert.equal(toOriginalCheckout({ ...row }).reviewKey, original.reviewKey);
    for (const changed of [
      { customerName: 'Another name' },
      { paypalOrderId: 'PAYPAL-OTHER' },
      { orderToken: 'another-order' },
    ])
      assert.notEqual(toOriginalCheckout({ ...row, ...changed }).reviewKey, original.reviewKey);
  });

  test('unsafe image links are omitted and unsafe numeric quotes cannot be resumed', () => {
    const row = originalCheckoutRow();
    const { hash, ...draft } = JSON.parse(JSON.stringify(row.canonicalOrderSnapshot));
    assert.equal(hash, row.canonicalOrderSnapshotHash);
    const withImage = finalizeCanonicalOrderSnapshot({
      ...draft,
      lines: draft.lines.map((line: Record<string, unknown>) => ({
        ...line,
        imageUrl: 'javascript:alert(1)',
      })),
    });
    assert.equal(
      toOriginalCheckout({
        ...row,
        canonicalOrderSnapshot: JSON.parse(JSON.stringify(withImage)),
        canonicalOrderSnapshotHash: withImage.hash,
      }).lines[0].image,
      null,
    );
    const huge = finalizeCanonicalOrderSnapshot({
      ...draft,
      lines: draft.lines.map((line: Record<string, unknown>) => ({
        ...line,
        quantity: 1,
        unitAmount: { currency: 'USD', value: '90071992547410.00' },
        lineAmount: { currency: 'USD', value: '90071992547410.00' },
      })),
      subtotal: { currency: 'USD', value: '90071992547410.00' },
      total: { currency: 'USD', value: '90071992547415.00' },
    });
    rejectsResume({
      ...row,
      canonicalOrderSnapshot: JSON.parse(JSON.stringify(huge)),
      canonicalOrderSnapshotHash: huge.hash,
    });
  });

  function sendRequest(
    cookie: string,
    orderToken = 'original-order',
    body?: unknown,
    origin = 'http://localhost:3001',
    handler?: (request: Request) => Promise<Response>,
    query = '',
    path = handler ? 'paypal/tx-ledger/intent' : `shop/checkout/${orderToken}/resume`,
  ) {
    const req = new NextRequest(
      `http://localhost:3001/next-api/${path}${query ? `?${query}` : ''}`,
      {
        method: body === undefined ? 'GET' : 'POST',
        headers: {
          cookie,
          ...(body === undefined
            ? {}
            : { origin, host: 'localhost:3001', 'content-type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      },
    );
    return inRequest(req, () =>
      handler
        ? handler(req)
        : (body === undefined ? resume : acknowledge)(req, {
            params: Promise.resolve({ orderToken }),
          }),
    );
  }

  test('resume requires payment ownership and never claims, creates, reprices or calls a provider', async (t) => {
    const previousClient = global.__paypalTxLedger__;
    const previousSecret = process.env.SESSION_SECRET;
    process.env.SESSION_SECRET = 'original-checkout-test-secret-of-at-least-32-bytes';
    t.after(() => {
      global.__paypalTxLedger__ = previousClient;
      if (previousSecret === undefined) delete process.env.SESSION_SECRET;
      else process.env.SESSION_SECRET = previousSecret;
    });
    const network = t.mock.method(globalThis, 'fetch', async () => assert.fail('No provider call'));
    let row = originalCheckoutRow();
    global.__paypalTxLedger__ = {
      paypalIntent: {
        findUnique: async ({ where }: { where: { orderToken: string } }) =>
          where.orderToken === row.orderToken ? row : null,
        updateMany: async () => assert.fail('GET must not claim or mutate the order'),
        create: async () => assert.fail('GET must not create another order'),
      },
    } as unknown as PrismaClient;
    const grant = (mode: 'payment' | 'status') =>
      `${checkoutGrantCookieName(row.orderToken)}=${createCheckoutGrant(row, mode)}`;
    assert.equal((await sendRequest('')).status, 403);
    assert.equal((await sendRequest(grant('status'))).status, 403);
    for (const cookie of [
      grant('payment'),
      `${grant('payment')}; ${await accountCookie('owner-a')}`,
    ]) {
      const result = await sendRequest(cookie);
      assert.equal(result.status, 200);
      assert.equal(result.headers.get('cache-control'), 'private, no-store');
      assert.equal(result.headers.get('set-cookie'), null);
      assert.equal((await result.json()).checkout.paypalOrderId, 'PAYPAL-ORIGINAL');
      assert.equal(row.userId, null, 'A signed-in guest reader must not silently claim ownership');
    }
    row = { ...row, userId: 'owner-a' };
    assert.equal((await sendRequest(await accountCookie('owner-a'))).status, 200);
    assert.equal((await sendRequest(await accountCookie('owner-b'))).status, 403);
    assert.equal((await sendRequest(await accountCookie('owner-a'), 'missing-order')).status, 404);
    row = { ...row, capturePayload: { status: 'COMPLETED' } };
    const unsafe = await sendRequest(await accountCookie('owner-a'));
    assert.equal(unsafe.status, 409);
    assert.equal((await unsafe.json()).code, 'ORIGINAL_CHECKOUT_REVIEW_REQUIRED');
    assert.equal(network.mock.callCount(), 0);
  });

  test('ordinary status exposes saved checkout availability only to its unprogressed account owner', async (t) => {
    const previousClient = global.__paypalTxLedger__;
    const previousSecret = process.env.SESSION_SECRET;
    process.env.SESSION_SECRET = 'saved-checkout-status-test-secret-at-least-32-bytes';
    t.after(() => {
      global.__paypalTxLedger__ = previousClient;
      if (previousSecret === undefined) delete process.env.SESSION_SECRET;
      else process.env.SESSION_SECRET = previousSecret;
    });
    const original = { ...originalCheckoutRow(), userId: 'owner-a' };
    let row: OriginalCheckoutRow = { ...original };
    const write = t.mock.fn(async () => assert.fail('Status availability cannot change an order'));
    global.__paypalTxLedger__ = {
      paypalIntent: {
        findUnique: async ({ where }: { where: { orderToken: string } }) =>
          where.orderToken === original.orderToken ? row : null,
        create: write,
        update: write,
        updateMany: write,
        delete: write,
      },
    } as unknown as PrismaClient;
    const provider = mockPayPalCheckoutLookup(t, row);
    const network = t.mock.method(globalThis, 'fetch', async () =>
      assert.fail('Saved checkout availability must not contact a service'),
    );
    const owner = await accountCookie('owner-a');
    const otherOwner = await accountCookie('owner-b');
    const grant = (mode: 'payment' | 'status', viewerId: string | null = null) =>
      `${checkoutGrantCookieName(row.orderToken)}=${createCheckoutGrant(row, mode, viewerId)}`;
    const read = async (cookie = owner, verify = false, orderToken = original.orderToken) => {
      const before = structuredClone(row);
      const response = await sendRequest(
        cookie,
        orderToken,
        undefined,
        undefined,
        (request) => status(request, { params: Promise.resolve({ orderToken }) }),
        verify ? 'verifyPayPal=1' : '',
        `paypal/tx-ledger/payments/${orderToken}/status`,
      );
      assert.equal(response.headers.get('cache-control'), 'private, no-store');
      assert.equal(response.headers.get('set-cookie'), null);
      const payload = await response.json();
      assert.doesNotMatch(
        JSON.stringify(payload),
        /PAYPAL-ORIGINAL|private-supplier|PRIVATE-SKU|customer@example\.com|12 Main Road|django-intent|paypalOrderId|shippingSnapshot|canonicalOrderSnapshot|addressHash|userId/,
      );
      assert.deepEqual(row, before, 'Reading availability cannot mutate the saved checkout');
      return { status: response.status, payload };
    };

    await t.test(
      'valid saved snapshot and verified proof are available without a provider lookup',
      async () => {
        assert.equal(toOriginalCheckout(row).orderToken, original.orderToken);
        const result = await read();
        assert.equal(result.status, 200);
        assert.equal(result.payload.savedCheckoutAvailability, 'available');
        assert.equal(result.payload.status, 'intent_created');
        assert.equal(result.payload.paymentProgressed, false);
        assert.equal(result.payload.paypalRecoveryState, undefined);
        assert.equal(provider.lookup.mock.callCount(), 0);
        assert.equal(network.mock.callCount(), 0);
      },
    );

    const incomplete: Array<[string, Partial<OriginalCheckoutRow>]> = [
      [
        'legacy checkout without canonical details',
        {
          canonicalOrderSnapshot: null,
          canonicalOrderSnapshotVersion: null,
          canonicalOrderSnapshotHash: null,
        },
      ],
      ['missing snapshot', { canonicalOrderSnapshot: null }],
      ['malformed snapshot', { canonicalOrderSnapshot: { altered: true } }],
      ['corrupted snapshot hash', { canonicalOrderSnapshotHash: 'a'.repeat(64) }],
      ['missing verified proof', { djangoOrderIntentPayload: null }],
      ['unverified proof', { djangoOrderIntentPayload: { proof: { verified: false } } }],
      ['mismatched proof intent', { djangoOrderIntentUuid: 'another-intent' }],
      ['mismatched proof order', { djangoOrderIntentOrderId: 'another-order' }],
      ['mismatched customer email', { customerEmail: 'another@example.test' }],
      ['missing customer name', { customerName: '' }],
      ['malformed delivery address', { shippingSnapshot: { broken: true } }],
      ['missing provider reference', { paypalOrderId: null }],
    ];
    for (const [label, change] of incomplete) {
      await t.test(label, async () => {
        row = { ...original, ...change };
        rejectsResume(row);
        const result = await read();
        assert.equal(
          result.status,
          200,
          'Incomplete saved details must not become an access error',
        );
        assert.equal(result.payload.savedCheckoutAvailability, 'incomplete');
        assert.equal(result.payload.paymentProgressed, false);
        assert.equal(result.payload.paidAmountLabel, null);
        assert.equal(result.payload.cartPurchase, null);
      });
    }

    await t.test(
      'granted status access cannot expose an owned checkout’s saved-data eligibility',
      async () => {
        row = { ...original };
        const result = await read(`${otherOwner}; ${grant('status', 'owner-b')}`);
        assert.equal(result.status, 200);
        assert.equal(Object.hasOwn(result.payload, 'savedCheckoutAvailability'), false);
        const denied = await read(otherOwner);
        assert.equal(denied.status, 403);
        assert.equal(Object.hasOwn(denied.payload, 'savedCheckoutAvailability'), false);
      },
    );

    await t.test('guest status and payment grants omit account-owner availability', async () => {
      row = { ...original, userId: null };
      for (const cookie of [grant('status'), grant('payment'), `${owner}; ${grant('payment')}`]) {
        const result = await read(cookie);
        assert.equal(result.status, 200);
        assert.equal(Object.hasOwn(result.payload, 'savedCheckoutAvailability'), false);
      }
    });

    for (const change of [
      { status: 'authorized' },
      { status: 'captured' },
      { status: 'pending' },
      { status: 'completed' },
      { status: 'refunded' },
      { paypalAuthorizationId: 'PRIVATE_AUTHORIZATION' },
      { authorizePayload: {} },
      { capturePayload: { status: 'COMPLETED' } },
      { retryCount: 1 },
      { lastEventType: 'CHECKOUT.ORDER.APPROVED' },
    ]) {
      await t.test(`progressed evidence ${JSON.stringify(change)}`, async () => {
        row = { ...original, ...change };
        const result = await read();
        assert.equal(result.status, 200);
        assert.equal(result.payload.paymentProgressed, true);
        assert.equal(Object.hasOwn(result.payload, 'savedCheckoutAvailability'), false);
      });
    }

    await t.test('missing orders omit eligibility and ordinary reads stay offline', async () => {
      row = { ...original };
      const result = await read(owner, false, 'missing-order');
      assert.equal(result.status, 404);
      assert.equal(Object.hasOwn(result.payload, 'savedCheckoutAvailability'), false);
      assert.equal(provider.lookup.mock.callCount(), 0);
      assert.equal(network.mock.callCount(), 0);
    });

    await t.test(
      'an explicit PayPal verification response omits saved-data availability',
      async () => {
        row = { ...original };
        const result = await read(owner, true);
        assert.equal(result.status, 200);
        assert.equal(result.payload.paypalRecoveryState, 'resumable');
        assert.equal(Object.hasOwn(result.payload, 'savedCheckoutAvailability'), false);
        assert.equal(provider.lookup.mock.callCount(), 1);
      },
    );
    assert.equal(network.mock.callCount(), 0);
    assert.equal(write.mock.callCount(), 0);
  });

  test('restoration requires the signed-in ledger owner while ordinary resume keeps its payment-grant access', async (t) => {
    const previousClient = global.__paypalTxLedger__;
    const previousSecret = process.env.SESSION_SECRET;
    process.env.SESSION_SECRET = 'original-checkout-test-secret-of-at-least-32-bytes';
    t.after(() => {
      global.__paypalTxLedger__ = previousClient;
      if (previousSecret === undefined) delete process.env.SESSION_SECRET;
      else process.env.SESSION_SECRET = previousSecret;
    });
    const network = t.mock.method(globalThis, 'fetch', async () => assert.fail('No provider call'));
    let row: OriginalCheckoutRow = { ...originalCheckoutRow(), userId: 'owner-a' };
    global.__paypalTxLedger__ = {
      paypalIntent: {
        findUnique: async ({ where }: { where: { orderToken: string } }) =>
          where.orderToken === row.orderToken ? row : null,
        updateMany: async () => assert.fail('Restoration GET must not claim or mutate the order'),
        create: async () => assert.fail('Restoration GET must not create another order'),
      },
    } as unknown as PrismaClient;
    const owner = await accountCookie('owner-a');
    const otherOwner = await accountCookie('owner-b');
    const grant = (mode: 'payment' | 'status', viewerId: string | null = null) =>
      `${checkoutGrantCookieName(row.orderToken)}=${createCheckoutGrant(row, mode, viewerId)}`;
    const restore = (cookie: string) =>
      sendRequest(cookie, row.orderToken, undefined, undefined, undefined, 'restore=1');

    const restored = await restore(owner);
    assert.equal(restored.status, 200, 'The ledger owner needs no remaining browser grant');
    assert.equal(restored.headers.get('cache-control'), 'private, no-store');
    assert.equal(restored.headers.get('set-cookie'), null);
    assert.deepEqual((await restored.json()).checkout, toOriginalCheckout(row));
    for (const [label, cookie] of [
      ['another account', otherOwner],
      ['signed-out reader', ''],
      ['signed-out status grant', grant('status')],
      ['another account with a status grant', `${otherOwner}; ${grant('status', 'owner-b')}`],
      ['signed-out payment grant for an owned order', grant('payment')],
    ]) {
      const denied = await restore(cookie);
      assert.equal(denied.status, 403, label);
      const payload = await denied.json();
      assert.equal(payload.code, 'CHECKOUT_ACCESS_REQUIRED', label);
      assert.doesNotMatch(JSON.stringify(payload), /PAYPAL-ORIGINAL|customer@example\.com/);
      assert.equal(
        (await sendRequest(cookie)).status,
        403,
        `${label}: ordinary resume is unchanged`,
      );
    }

    row = { ...row, userId: null };
    for (const cookie of [grant('payment'), `${owner}; ${grant('payment')}`]) {
      assert.equal(
        (await sendRequest(cookie)).status,
        200,
        'Existing guest payment access still works',
      );
      const denied = await restore(cookie);
      assert.equal(denied.status, 403, 'A payment grant cannot establish account ownership');
      assert.equal((await denied.json()).code, 'CHECKOUT_ACCESS_REQUIRED');
      assert.equal(denied.headers.get('set-cookie'), null);
      assert.equal(row.userId, null, 'Restoration must not claim an unowned order');
    }
    assert.equal((await restore(grant('status'))).status, 403);

    row = { ...row, userId: 'owner-a', status: 'authorized' };
    const progressed = await restore(owner);
    assert.equal(progressed.status, 409, 'Ownership cannot make a progressed payment restorable');
    assert.equal((await progressed.json()).code, 'ORIGINAL_CHECKOUT_REVIEW_REQUIRED');
    assert.equal(network.mock.callCount(), 0);
  });

  test('renewed review requires payment access, unpaid PayPal state and current availability', async (t) => {
    const previousClient = global.__paypalTxLedger__;
    const previousSecret = process.env.SESSION_SECRET;
    const previousEnvironment = process.env.NODE_ENV;
    process.env.SESSION_SECRET = 'original-checkout-test-secret-of-at-least-32-bytes';
    Reflect.set(process.env, 'NODE_ENV', 'development');
    t.after(() => {
      global.__paypalTxLedger__ = previousClient;
      if (previousSecret === undefined) delete process.env.SESSION_SECRET;
      else process.env.SESSION_SECRET = previousSecret;
      if (previousEnvironment === undefined) Reflect.deleteProperty(process.env, 'NODE_ENV');
      else Reflect.set(process.env, 'NODE_ENV', previousEnvironment);
    });
    let row = originalCheckoutRow();
    const provider = mockPayPalCheckoutLookup(t, row);
    const originalSnapshot = parseCanonicalOrderSnapshotFromLedger(row).snapshot!;
    const merchize = mockSavedCheckoutCatalog(t, originalSnapshot.lines[0]);
    const writes: Array<{ where: Record<string, unknown>; data: Record<string, unknown> }> = [];
    let savedCount = 1;
    global.__paypalTxLedger__ = {
      paypalIntent: {
        findUnique: async () => row,
        updateMany: async (input: (typeof writes)[number]) => {
          writes.push(input);
          return { count: savedCount };
        },
        create: async () => assert.fail('Review must not create another order'),
      },
    } as unknown as PrismaClient;
    const cookie = `${checkoutGrantCookieName(row.orderToken)}=${createCheckoutGrant(row, 'payment')}`;
    const reviewed = toOriginalCheckout(row);
    const body = { acknowledged: true, reviewKey: reviewed.reviewKey };
    assert.equal((await sendRequest('', row.orderToken, body)).status, 403);
    assert.equal(
      (await sendRequest(cookie, row.orderToken, { ...body, acknowledged: false })).status,
      409,
    );
    assert.equal(
      (await sendRequest(cookie, row.orderToken, { ...body, reviewKey: 'changed' })).status,
      409,
    );
    assert.equal(
      (await sendRequest(cookie, row.orderToken, body, 'https://another-site.invalid')).status,
      403,
    );
    assert.equal(writes.length, 0);
    assert.equal(provider.lookup.mock.callCount(), 0);
    for (const [providerResult, expected, outcome] of [
      [{ ...provider.order, status: OrderStatus.Approved }, 409, 'progressed'],
      [{ ...provider.order, status: OrderStatus.Voided }, 409, 'closed_unpaid'],
      [new Error('Internal provider details'), 503, 'uncertain'],
    ] as const) {
      provider.setResult(providerResult);
      const blocked = await sendRequest(cookie, row.orderToken, body);
      assert.equal(blocked.status, expected);
      assert.equal(blocked.headers.get('cache-control'), 'private, no-store');
      assert.equal(blocked.headers.get('set-cookie'), null);
      const payload = await blocked.json();
      assert.equal(payload.ok, false);
      assert.equal(payload.code, 'PAYPAL_CHECKOUT_NOT_RESUMABLE');
      assert.equal(payload.paypalRecoveryState, outcome);
      assert.deepEqual(Object.keys(payload).sort(), [
        'code',
        'message',
        'ok',
        'paypalRecoveryState',
      ]);
      assert.doesNotMatch(JSON.stringify(payload), /Internal provider details|PAYPAL-ORIGINAL/);
      assert.equal(writes.length, 0, `${outcome} cannot save a renewed review`);
      assert.equal(
        merchize.fetch.mock.callCount(),
        0,
        `${outcome} must stop before catalog or artwork checks`,
      );
    }
    assert.equal(writes.length, 0);
    provider.setResult(provider.order);
    assert.equal(
      merchize.fetch.mock.callCount(),
      0,
      'Progressed, closed, or uncertain payments must not recheck the catalog',
    );
    for (const scenario of ['retired', 'unmapped', 'changed'] as const) {
      merchize.setScenario(scenario);
      const blocked = await sendRequest(cookie, row.orderToken, body);
      assert.equal(blocked.status, 409);
      const payload = await blocked.json();
      assert.equal(payload.code, 'CHECKOUT_ITEMS_UNAVAILABLE');
      assert.equal(Object.hasOwn(payload, 'paypalRecoveryState'), false);
    }
    merchize.setScenario('missing-artwork');
    const missingPrint = await sendRequest(cookie, row.orderToken, body);
    assert.equal(missingPrint.status, 503);
    const artworkFailure = await missingPrint.json();
    assert.equal(artworkFailure.code, 'CHECKOUT_ARTWORK_UNVERIFIED');
    assert.equal(Object.hasOwn(artworkFailure, 'paypalRecoveryState'), false);
    assert.equal(writes.length, 0);
    merchize.setScenario('available');
    const result = await sendRequest(cookie, row.orderToken, body);
    assert.equal(result.status, 200);
    assert.equal(result.headers.get('cache-control'), 'private, no-store');
    assert.equal(result.headers.get('set-cookie'), null);
    assert.deepEqual(await result.json(), {
      ok: true,
      reviewKey: reviewed.reviewKey,
      paypalOrderId: reviewed.paypalOrderId,
    });
    assert.equal(writes.length, 1);
    assert.deepEqual(writes[0].where, {
      orderToken: row.orderToken,
      userId: null,
      status: 'intent_created',
      updatedAt: row.updatedAt,
      canonicalOrderSnapshotHash: row.canonicalOrderSnapshotHash,
    });
    assert.deepEqual(Object.keys(writes[0].data), ['djangoOrderIntentVerifyPayload']);
    const saved = writes[0].data.djangoOrderIntentVerifyPayload as {
      retained: string;
      review: {
        version: string;
        acknowledgedAt: string;
        originalReviewKey: string;
        canonicalSnapshotHash: string;
        itemsHash: string;
        requestFingerprint: string;
        quote: unknown;
      };
    };
    assert.equal(saved.retained, 'existing verification');
    assert.equal(saved.review.version, 'checkout-review-v2');
    assert.equal(saved.review.originalReviewKey, reviewed.reviewKey);
    assert.equal(saved.review.canonicalSnapshotHash, row.canonicalOrderSnapshotHash);
    assert.match(saved.review.itemsHash, /^[a-f0-9]{64}$/u);
    assert.match(saved.review.requestFingerprint, /^[a-f0-9]{64}$/u);
    assert.ok(Number.isFinite(Date.parse(saved.review.acknowledgedAt)));
    assert.deepEqual(saved.review.quote, reviewed.quote);
    assert.equal(saved.review.canonicalSnapshotHash, originalSnapshot.hash);
    requireSavedCheckoutReview(parseCanonicalOrderSnapshotFromLedger(row).snapshot, saved);
    row = { ...row, djangoOrderIntentVerifyPayload: null };
    assert.equal((await sendRequest(cookie, row.orderToken, body)).status, 200);
    requireSavedCheckoutReview(
      parseCanonicalOrderSnapshotFromLedger(row).snapshot,
      writes[1].data.djangoOrderIntentVerifyPayload,
    );
    savedCount = 0;
    const changed = await sendRequest(cookie, row.orderToken, body);
    assert.equal(changed.status, 409);
    assert.equal((await changed.json()).code, 'CHECKOUT_REVIEW_CHANGED');
    merchize.setScenario('unverified');
    const writeCount = writes.length;
    const uncertain = await sendRequest(cookie, row.orderToken, body);
    assert.equal(uncertain.status, 503);
    const availabilityFailure = await uncertain.json();
    assert.equal(availabilityFailure.code, 'CHECKOUT_AVAILABILITY_UNVERIFIED');
    assert.equal(Object.hasOwn(availabilityFailure, 'paypalRecoveryState'), false);
    merchize.setScenario('missing-sku');
    const missingSku = await sendRequest(cookie, row.orderToken, body);
    assert.equal(missingSku.status, 503);
    const skuFailure = await missingSku.json();
    assert.equal(skuFailure.code, 'CHECKOUT_AVAILABILITY_UNVERIFIED');
    assert.equal(Object.hasOwn(skuFailure, 'paypalRecoveryState'), false);
    assert.equal(writes.length, writeCount);
    row = { ...row, capturePayload: { status: 'COMPLETED' } };
    const countBefore = writes.length;
    const lookupsBefore = provider.lookup.mock.callCount();
    assert.equal((await sendRequest(cookie, row.orderToken, body)).status, 409);
    assert.equal(writes.length, countBefore);
    assert.equal(provider.lookup.mock.callCount(), lookupsBefore);
  });

  test('an existing intent cannot return or recreate a PayPal order for an unavailable variant', async (t) => {
    const previousClient = global.__paypalTxLedger__;
    const previousSecret = process.env.SESSION_SECRET;
    process.env.SESSION_SECRET = 'original-checkout-test-secret-of-at-least-32-bytes';
    t.after(() => {
      global.__paypalTxLedger__ = previousClient;
      if (previousSecret === undefined) delete process.env.SESSION_SECRET;
      else process.env.SESSION_SECRET = previousSecret;
    });
    let row = originalCheckoutRow();
    const original = toOriginalCheckout(row);
    const snapshot = parseCanonicalOrderSnapshotFromLedger(row).snapshot!;
    const selections = snapshot.lines.map(({ productId, variantId, quantity }) => ({
      productId,
      variantId,
      quantity,
    }));
    const attemptId = '01234567-89ab-4def-8abc-0123456789ab';
    const proof = {
      browserId: 'fixture-browser',
      email: row.customerEmail!,
      intentUuid: row.djangoOrderIntentUuid!,
      orderId: row.djangoOrderIntentOrderId!,
      addressHash: checkoutAddressHash(row.shippingSnapshot),
      ownerId: null,
      verified: true,
    };
    const cookie = [
      `${CHECKOUT_BROWSER_COOKIE}=${sealCheckoutValue(proof.browserId, 'browser', 60)}`,
      `${emailProofCookieName(proof.intentUuid)}=${sealCheckoutValue(proof, 'email-proof', 60)}`,
    ].join('; ');
    const requestFingerprint = checkoutInputFingerprint({
      selections,
      ...original.customer,
      quote: original.quote,
      address: row.shippingSnapshot,
    });
    const review = {
      acknowledged: true,
      quote: original.quote,
      itemsHash: canonicalReviewItemsHash(snapshot),
    };
    row = {
      ...row,
      orderToken: checkoutAttemptToken(attemptId, proof),
      djangoOrderIntentPayload: { proof, requestFingerprint, paymentSource: 'paypal' },
      djangoOrderIntentVerifyPayload: {
        verified: true,
        review: {
          ...review,
          version: 'checkout-review-v2',
          acknowledgedAt: '2026-11-21T00:00:00.000Z',
          canonicalSnapshotHash: snapshot.hash,
          requestFingerprint,
        },
      },
    };
    const paypal = mockPayPalCheckoutLookup(t, row);
    const merchize = mockSavedCheckoutCatalog(t, snapshot.lines[0]);
    merchize.setScenario('unmapped');
    global.__paypalTxLedger__ = {
      paypalIntent: {
        findUnique: async ({ where }: { where: { orderToken: string } }) => {
          assert.equal(where.orderToken, row.orderToken);
          return row;
        },
        updateMany: async () =>
          assert.fail('Rejected intent must not claim or modify a saved order'),
        create: async () => assert.fail('Rejected intent must not create a ledger row'),
      },
    } as unknown as PrismaClient;
    const body = {
      selections,
      customer: original.customer,
      delivery_address: row.shippingSnapshot,
      djangoOrderIntentUuid: proof.intentUuid,
      attemptId,
      review,
      paymentSource: 'paypal',
    };
    for (const hasProviderOrder of [true, false]) {
      if (!hasProviderOrder) row = { ...row, paypalOrderId: null, status: 'error' };
      const response = await sendRequest(
        cookie,
        row.orderToken,
        body,
        undefined,
        createOrResumeIntent,
      );
      assert.equal(response.status, 409);
      assert.equal((await response.json()).code, 'CHECKOUT_ITEMS_UNAVAILABLE');
    }
    assert.equal(paypal.lookup.mock.callCount(), 1);
  });
});

describe('paypal checkout recovery', () => {
  test('ordinary checkout and unknown errors cannot expose arbitrary PayPal recovery metadata', async () => {
    for (const [error, expectedStatus, expectedCode] of [
      [
        Object.assign(
          new CheckoutRequestError('Review this purchase again.', 409, 'CHECKOUT_REVIEW_CHANGED'),
          { paypalRecoveryState: 'closed_unpaid', rawProviderResponse: 'PRIVATE_PROVIDER_DATA' },
        ),
        409,
        'CHECKOUT_REVIEW_CHANGED',
      ],
      [
        Object.assign(
          new CheckoutRequestError(
            'Check item availability again.',
            503,
            'CHECKOUT_AVAILABILITY_UNVERIFIED',
          ),
          { paypalRecoveryState: 'uncertain', rawProviderResponse: 'PRIVATE_PROVIDER_DATA' },
        ),
        503,
        'CHECKOUT_AVAILABILITY_UNVERIFIED',
      ],
      [
        Object.assign(new Error('PRIVATE_PROVIDER_DIAGNOSTIC'), {
          status: 409,
          code: 'PAYPAL_CHECKOUT_NOT_RESUMABLE',
          paypalRecoveryState: 'progressed',
        }),
        503,
        'CHECKOUT_UNAVAILABLE',
      ],
    ] as const) {
      const response = checkoutRequestFailure(error);
      assert.equal(response.status, expectedStatus);
      assert.equal(response.headers.get('cache-control'), 'private, no-store');
      assert.equal(response.headers.get('set-cookie'), null);
      const payload = await response.json();
      assert.equal(payload.code, expectedCode);
      assert.equal(Object.hasOwn(payload, 'paypalRecoveryState'), false);
      assert.deepEqual(Object.keys(payload).sort(), ['code', 'message', 'ok']);
      assert.doesNotMatch(JSON.stringify(payload), /PRIVATE_PROVIDER/);
    }
  });

  const row = { orderToken: 'saved-checkout', paypalOrderId: 'PAYPAL-SAVED' };
  const awaiting = awaitingPayPalApproval(row);

  test('reopens only a matching unpaid order with a hosted PayPal approval link', () => {
    assert.equal(classifyPayPalCheckoutOrder(awaiting, row), 'resumable');
    assert.equal(
      classifyPayPalCheckoutOrder(
        {
          ...awaiting,
          status: OrderStatus.Created,
          links: [{ ...awaiting.links![0], rel: 'approve' }],
        },
        row,
      ),
      'resumable',
    );
    for (const change of [
      { id: 'OTHER-ORDER' },
      { intent: CheckoutPaymentIntent.Capture },
      { purchaseUnits: [{ customId: 'other-checkout' }] },
      { purchaseUnits: [] },
      { links: [] },
      {
        links: [
          {
            rel: 'payer-action',
            href: 'https://www.sandbox.paypal.com/3ds',
            method: LinkHttpMethod.Get,
          },
        ],
      },
      {
        links: [
          { ...awaiting.links![0], href: 'https://example.test/checkoutnow?token=PAYPAL-SAVED' },
        ],
      },
      {
        links: [
          { ...awaiting.links![0], href: 'https://www.sandbox.paypal.com/checkoutnow?token=OTHER' },
        ],
      },
    ] satisfies Array<Partial<Order>>) {
      assert.equal(classifyPayPalCheckoutOrder({ ...awaiting, ...change }, row), 'uncertain');
    }
  });

  test('provider progress never permits a resume or replacement even with a hosted approval URL', () => {
    for (const status of [OrderStatus.Approved, OrderStatus.Completed, OrderStatus.Saved]) {
      assert.equal(classifyPayPalCheckoutOrder({ ...awaiting, status }, row), 'progressed');
    }
    for (const status of [OrderStatus.Created, OrderStatus.Voided]) {
      for (const payments of [{ authorizations: [{}] }, { captures: [{}] }, { refunds: [{}] }]) {
        assert.equal(
          classifyPayPalCheckoutOrder(
            {
              ...awaiting,
              status,
              purchaseUnits: [{ customId: row.orderToken, payments }],
            },
            row,
          ),
          'progressed',
        );
      }
    }
  });

  test('a matching voided order without payment records is closed; missing state is uncertain', () => {
    assert.equal(
      classifyPayPalCheckoutOrder({ ...awaiting, status: OrderStatus.Voided, links: [] }, row),
      'closed_unpaid',
    );
    assert.equal(classifyPayPalCheckoutOrder({ ...awaiting, status: undefined }, row), 'uncertain');
  });
});

describe('server boundary', () => {
  const address = {
    shipping_address_line_1: '12 Main Road',
    shipping_address_line_2: '',
    shipping_city: 'Lagos',
    shipping_state: 'Lagos',
    shipping_country: 'NGA',
    zip_code: '100001',
  };
  const upstream = {
    success: true,
    data: {
      id: 'django-uuid',
      order_id: 'ORD-123',
      email: 'customer@example.com',
      address: '12 Main Road',
      address_2: '',
      city: 'Lagos',
      state: 'Lagos',
      country: 'NG',
      zip_code: '100001',
      otp_status: 'verified',
    },
  };
  const quote = { currency: 'USD', subtotal: 20, shipping: 5, total: 25 };
  const body = {
    attemptId: 'a2ae19e4-f3e8-4f0c-a64e-357aab465c9e',
    djangoOrderIntentUuid: 'django-uuid',
    selections: [{ productId: 'p', variantId: 'v', quantity: 2 }],
    customer: { name: 'Customer', email: 'customer@example.com' },
    delivery_address: address,
    review: { acknowledged: true, quote },
  };

  function setup(t: TestContext) {
    const previous = global.__paypalTxLedger__;
    for (const [key, value] of Object.entries({
      NODE_ENV: 'development',
      SESSION_SECRET: 'checkout-server-test-secret-at-least-32-bytes',
      PAYPAL_PAYMENT_MODE: 'sandbox',
      SHOP_CHECKOUT_PAUSED: 'false',
      // Supplier failures are cached by store. Keep these retries independent of restoration.
      MERCHIZE_STORE_SLUG: 'fixture-checkout-boundary',
      DJANGO_INTERNAL_BASE_URL: 'https://mock.invalid/api/v1',
      SHOP_CHECKOUT_OTP_VERIFICATION_API_KEY: 'mock-key',
    })) {
      const old = process.env[key];
      process.env[key] = value;
      t.after(() => {
        if (old === undefined) delete process.env[key];
        else process.env[key] = old;
      });
    }
    t.after(() => {
      global.__paypalTxLedger__ = previous;
    });
    const proof = {
      ...readUpstreamEmailProof(upstream, body.customer.email),
      browserId: 'browser-a',
      ownerId: null,
    };
    const proofCookies = `${CHECKOUT_BROWSER_COOKIE}=${sealCheckoutValue('browser-a', 'browser', 60)}; ${emailProofCookieName(proof.intentUuid)}=${sealCheckoutValue(proof, 'email-proof', 60)}`;
    return { proof, proofCookies };
  }

  function savedReviewedCheckout(proof: CheckoutEmailProof) {
    const snapshot = finalizeCanonicalOrderSnapshot({
      version: 'shop-alpha-order-v1',
      hashAlgorithm: 'sha256',
      createdAt: '2026-11-21T00:00:00.000Z',
      destination: { countryIso3: 'NGA', region: 'Lagos' },
      currency: 'USD',
      lines: [
        {
          lineId: 'p:v',
          productId: 'p',
          variantId: 'v',
          supplierProductId: 'supplier-p',
          supplierVariantId: 'supplier-v',
          sku: 'SKU',
          sellerSku: null,
          title: 'Verified shirt',
          selectedOptions: [{ name: 'Size', value: 'M' }],
          imageUrl: '/media/shirt.jpg',
          quantity: 2,
          unitAmount: { currency: 'USD', value: '10.00' },
          lineAmount: { currency: 'USD', value: '20.00' },
          shippingAllocation: { currency: 'USD', value: '5.00' },
        },
      ],
      subtotal: { currency: 'USD', value: '20.00' },
      shipping: { currency: 'USD', value: '5.00' },
      total: { currency: 'USD', value: '25.00' },
    });
    const requestFingerprint = checkoutInputFingerprint({
      selections: body.selections,
      email: body.customer.email,
      name: body.customer.name,
      address,
      quote,
    });
    return {
      orderToken: checkoutAttemptToken(body.attemptId, proof),
      userId: null,
      customerEmail: body.customer.email,
      paypalOrderId: 'PAYPAL-EXISTING',
      status: 'intent_created',
      retryCount: 0,
      canonicalOrderSnapshot: snapshot,
      canonicalOrderSnapshotVersion: snapshot.version,
      canonicalOrderSnapshotHash: snapshot.hash,
      djangoOrderIntentPayload: { requestFingerprint },
      djangoOrderIntentVerifyPayload: {
        verified: true,
        review: {
          version: CHECKOUT_REVIEW_VERSION,
          acknowledgedAt: '2026-11-21T00:00:00.000Z',
          requestFingerprint,
          quote,
          itemsHash: canonicalReviewItemsHash(snapshot),
          canonicalSnapshotHash: snapshot.hash,
        },
      },
    };
  }

  function forbidCheckoutEffects(t: TestContext, row: unknown) {
    let reads = 0;
    let writes = 0;
    const noWrite = async () => {
      writes += 1;
      throw new Error('No ledger write allowed');
    };
    global.__paypalTxLedger__ = {
      paypalIntent: {
        findUnique: async () => {
          reads += 1;
          return row;
        },
        create: noWrite,
        update: noWrite,
        updateMany: noWrite,
      },
    } as unknown as PrismaClient;
    const network = t.mock.method(globalThis, 'fetch', async () => {
      throw new Error('No provider request allowed');
    });
    return { reads: () => reads, writes: () => writes, network };
  }

  function request(input: unknown, cookie = '', path = '/next-api/paypal/tx-ledger/intent') {
    return new NextRequest(`http://localhost:3000${path}`, {
      method: 'POST',
      headers: {
        host: 'localhost:3000',
        origin: 'http://localhost:3000',
        'content-type': 'application/json',
        cookie,
      },
      body: JSON.stringify(input),
    });
  }

  test('browser verification claims never authorize intent creation', async (t) => {
    setup(t);
    const fetch = t.mock.method(globalThis, 'fetch', async () => {
      throw new Error('No provider request allowed');
    });
    const req = request({
      ...body,
      djangoOrderIntentVerifyPayload: upstream,
      djangoOrderIntentOrderId: 'ORD-123',
    });
    const response = await inRequest(req, () => intent(req));
    assert.equal(response.status, 403);
    assert.equal((await response.json()).code, 'CHECKOUT_EMAIL_VERIFICATION_REQUIRED');
    assert.equal(fetch.mock.callCount(), 0);
  });

  test('missing acknowledgement and malformed item review stop before ledger or provider work', async (t) => {
    const { proofCookies } = setup(t);
    const effects = forbidCheckoutEffects(t, null);
    for (const review of [
      undefined,
      { acknowledged: false, quote },
      { acknowledged: true, quote, itemsHash: 'invalid' },
    ]) {
      const req = request({ ...body, review }, proofCookies);
      const response = await inRequest(req, () => intent(req));
      assert.equal(response.status, 409);
      assert.equal((await response.json()).code, 'CHECKOUT_REVIEW_REQUIRED');
    }
    assert.equal(effects.reads(), 0);
    assert.equal(effects.writes(), 0);
    assert.equal(effects.network.mock.callCount(), 0);
  });

  test('a new checkout without the trusted item review cannot create a ledger or PayPal order', async (t) => {
    const { proofCookies } = setup(t);
    const effects = forbidCheckoutEffects(t, null);
    const req = request(body, proofCookies);
    const response = await inRequest(req, () => intent(req));
    assert.equal(response.status, 409);
    assert.equal((await response.json()).code, 'CHECKOUT_REVIEW_REQUIRED');
    assert.equal(effects.reads(), 1);
    assert.equal(effects.writes(), 0);
    assert.equal(effects.network.mock.callCount(), 0);
  });

  test('rejects an unsupported payment source before touching the ledger or provider', async (t) => {
    const { proofCookies } = setup(t);
    const effects = forbidCheckoutEffects(t, null);
    const req = request({ ...body, paymentSource: 'venmo' }, proofCookies);
    const response = await inRequest(req, () => intent(req));
    assert.equal(response.status, 400);
    assert.equal((await response.json()).error.code, 'INVALID_PAYMENT_SOURCE');
    assert.equal(effects.reads(), 0);
    assert.equal(effects.writes(), 0);
    assert.equal(effects.network.mock.callCount(), 0);
  });

  test('the checkout pause blocks creating a PayPal order but preserves existing checkout records', async (t) => {
    const { proof, proofCookies } = setup(t);
    process.env.SHOP_CHECKOUT_PAUSED = 'true';
    const row = savedReviewedCheckout(proof);
    const payload = {
      ...body,
      review: { ...body.review, itemsHash: row.djangoOrderIntentVerifyPayload.review.itemsHash },
    };
    for (const existing of [null, { ...row, paypalOrderId: null, status: 'error' }]) {
      const effects = forbidCheckoutEffects(t, existing);
      const req = request(payload, proofCookies);
      const response = await inRequest(req, () => intent(req));
      assert.equal(response.status, 503);
      assert.equal((await response.json()).code, 'CHECKOUT_PAUSED');
      assert.equal(response.headers.get('cache-control'), 'private, no-store');
      assert.equal(effects.writes(), 0);
      assert.equal(effects.network.mock.callCount(), 0);
    }
  });

  test('an attempt cannot reuse an order created for a different payment source', async (t) => {
    const { proof, proofCookies } = setup(t);
    for (const paymentSource of [undefined, 'paypal'] as const) {
      const row = savedReviewedCheckout(proof);
      const effects = forbidCheckoutEffects(t, {
        ...row,
        djangoOrderIntentPayload: { ...row.djangoOrderIntentPayload, paymentSource },
      });
      const req = request(
        {
          ...body,
          paymentSource: paymentSource === 'paypal' ? undefined : 'paypal',
          review: {
            ...body.review,
            itemsHash: row.djangoOrderIntentVerifyPayload.review.itemsHash,
          },
        },
        proofCookies,
      );
      const response = await inRequest(req, () => intent(req));
      assert.equal(response.status, 409);
      assert.equal((await response.json()).code, 'CHECKOUT_ATTEMPT_CHANGED');
      assert.equal(effects.writes(), 0);
      assert.equal(effects.network.mock.callCount(), 0);
    }
  });

  test('a same-price item mismatch blocks both provider-order reuse and unfinished retry writes', async (t) => {
    const { proof, proofCookies } = setup(t);
    for (const paypalOrderId of ['PAYPAL-EXISTING', null]) {
      const row = {
        ...savedReviewedCheckout(proof),
        paypalOrderId,
        status: 'error',
        updatedAt: new Date(0),
      };
      const effects = forbidCheckoutEffects(t, row);
      const req = request(
        { ...body, review: { ...body.review, itemsHash: '0'.repeat(64) } },
        proofCookies,
      );
      const response = await inRequest(req, () => intent(req));
      assert.equal(response.status, 409);
      assert.equal((await response.json()).code, 'CHECKOUT_REVIEW_CHANGED');
      assert.equal(effects.writes(), 0);
      assert.equal(effects.network.mock.callCount(), 0);
    }
  });

  test('v2 retries require the saved review and current availability, then reuse the exact order', async (t) => {
    const { proof, proofCookies } = setup(t);
    process.env.SHOP_CHECKOUT_PAUSED = 'true';
    const row = savedReviewedCheckout(proof);
    const effects = forbidCheckoutEffects(t, row);
    const provider = mockPayPalCheckoutLookup(t, row);
    const catalog = mockSavedCheckoutCatalog(t, row.canonicalOrderSnapshot.lines[0]);
    const missing = request(body, proofCookies);
    const blocked = await inRequest(missing, () => intent(missing));
    assert.equal(blocked.status, 409);
    const missingReviewFailure = await blocked.json();
    assert.equal(missingReviewFailure.code, 'CHECKOUT_REVIEW_REQUIRED');
    assert.equal(Object.hasOwn(missingReviewFailure, 'paypalRecoveryState'), false);
    assert.equal(provider.lookup.mock.callCount(), 0);
    assert.equal(catalog.fetch.mock.callCount(), 0);
    const req = request(
      {
        ...body,
        review: { ...body.review, itemsHash: row.djangoOrderIntentVerifyPayload.review.itemsHash },
      },
      proofCookies,
    );
    const response = await inRequest(req, () => intent(req));
    assert.equal(response.status, 200);
    assert.equal((await response.json()).data.paypalOrderId, row.paypalOrderId);
    assert.equal(provider.lookup.mock.callCount(), 1);
    const catalogReads = [...catalog.reads];
    const catalogRequests = catalog.fetch.mock.callCount();
    for (const [providerResult, expected, outcome] of [
      [{ ...provider.order, status: OrderStatus.Approved }, 409, 'progressed'],
      [{ ...provider.order, status: OrderStatus.Voided }, 409, 'closed_unpaid'],
      [new Error('PRIVATE_PROVIDER_DIAGNOSTIC'), 503, 'uncertain'],
    ] as const) {
      provider.setResult(providerResult);
      const retryRequest = request(
        {
          ...body,
          review: {
            ...body.review,
            itemsHash: row.djangoOrderIntentVerifyPayload.review.itemsHash,
          },
        },
        proofCookies,
      );
      const retry = await inRequest(retryRequest, () => intent(retryRequest));
      assert.equal(retry.status, expected);
      assert.equal(retry.headers.get('cache-control'), 'private, no-store');
      assert.equal(retry.headers.get('set-cookie'), null);
      const payload = await retry.json();
      assert.equal(payload.ok, false);
      assert.equal(payload.code, 'PAYPAL_CHECKOUT_NOT_RESUMABLE');
      assert.equal(payload.paypalRecoveryState, outcome);
      assert.deepEqual(Object.keys(payload).sort(), [
        'code',
        'message',
        'ok',
        'paypalRecoveryState',
      ]);
      assert.doesNotMatch(JSON.stringify(payload), /PRIVATE_PROVIDER_DIAGNOSTIC|PAYPAL-EXISTING/);
      assert.equal(effects.writes(), 0, `${outcome} cannot replace or change the existing intent`);
      assert.equal(catalog.fetch.mock.callCount(), catalogRequests);
      assert.deepEqual(catalog.reads, catalogReads, `${outcome} must not recheck the catalog`);
    }
    assert.equal(effects.writes(), 0);
    assert.equal(effects.network.mock.callCount(), 0);
    assert.deepEqual(catalog.reads, ['product', 'variants', 'preset', 'catalog', 'artwork']);
  });

  test('canonical purchases without saved acknowledgement cannot bypass review on an intent retry', async (t) => {
    const { proof, proofCookies } = setup(t);
    const row = { ...savedReviewedCheckout(proof), djangoOrderIntentVerifyPayload: null };
    const effects = forbidCheckoutEffects(t, row);
    const req = request(body, proofCookies);
    const response = await inRequest(req, () => intent(req));
    assert.equal(response.status, 409);
    assert.equal((await response.json()).code, 'CHECKOUT_REVIEW_REQUIRED');
    assert.equal(effects.writes(), 0);
    assert.equal(effects.network.mock.callCount(), 0);
  });

  test('a complete v1 acknowledgement preserves its bound purchase without a new item hash', async (t) => {
    const { proof, proofCookies } = setup(t);
    const row = savedReviewedCheckout(proof);
    mockPayPalCheckoutLookup(t, row);
    const { itemsHash, canonicalSnapshotHash, ...review } =
      row.djangoOrderIntentVerifyPayload.review;
    assert.ok(itemsHash && canonicalSnapshotHash);
    const effects = forbidCheckoutEffects(t, {
      ...row,
      djangoOrderIntentVerifyPayload: {
        verified: true,
        review: { ...review, version: 'checkout-review-v1' },
      },
    });
    const catalog = mockSavedCheckoutCatalog(t, row.canonicalOrderSnapshot.lines[0]);
    const req = request(body, proofCookies);
    const response = await inRequest(req, () => intent(req));
    assert.equal(response.status, 200);
    assert.equal((await response.json()).data.paypalOrderId, row.paypalOrderId);
    assert.equal(effects.writes(), 0);
    assert.equal(effects.network.mock.callCount(), 0);
    assert.equal(catalog.fetch.mock.callCount(), 5);
  });

  test('a legacy attempt without saved supplier identities cannot resume or change its selections', async (t) => {
    const { proof, proofCookies } = setup(t);
    const row = {
      orderToken: checkoutAttemptToken(body.attemptId, proof),
      userId: null,
      customerEmail: body.customer.email,
      paypalOrderId: 'PAYPAL-EXISTING',
      status: 'intent_created',
      retryCount: 0,
      canonicalOrderSnapshot: null,
      canonicalOrderSnapshotVersion: null,
      canonicalOrderSnapshotHash: null,
      djangoOrderIntentPayload: {
        requestFingerprint: checkoutInputFingerprint({
          selections: body.selections,
          email: body.customer.email,
          name: body.customer.name,
          address,
          quote,
        }),
      },
    };
    const provider = mockPayPalCheckoutLookup(t, row);
    global.__paypalTxLedger__ = {
      paypalIntent: { findUnique: async () => row },
    } as unknown as PrismaClient;
    const fetch = t.mock.method(globalThis, 'fetch', async () => {
      throw new Error('Must reuse provider order');
    });
    const req = request(body, proofCookies);
    const response = await inRequest(req, () => intent(req));
    assert.equal(response.status, 409);
    assert.equal((await response.json()).code, 'CHECKOUT_REVIEW_REQUIRED');
    assert.equal(response.headers.get('set-cookie'), null);
    const changed = request(
      { ...body, selections: [{ ...body.selections[0], quantity: 3 }] },
      proofCookies,
    );
    const rejected = await inRequest(changed, () => intent(changed));
    assert.equal(rejected.status, 409);
    assert.equal((await rejected.json()).code, 'CHECKOUT_ATTEMPT_CHANGED');
    assert.equal(fetch.mock.callCount(), 0);
    assert.equal(provider.lookup.mock.callCount(), 1);
  });

  test('the Django proxy issues HttpOnly evidence only from a verified successful upstream response', async (t) => {
    const { proof } = setup(t);
    t.mock.method(globalThis, 'fetch', async () => Response.json(upstream));
    const pending = { ...proof, verified: false, verificationMethod: 'django-otp' as const };
    const pendingCookies = `${CHECKOUT_BROWSER_COOKIE}=${sealCheckoutValue(proof.browserId, 'browser', 60)}; ${emailProofCookieName(proof.intentUuid)}=${sealCheckoutValue(pending, 'email-proof', 60)}`;
    const req = request(
      {
        email: 'customer@example.com',
        otp: '123456',
        order_id: 'ORD-123',
        intentUuid: proof.intentUuid,
      },
      pendingCookies,
      '/next-api/shop/checkout/django-order-intent/verify',
    );
    const response = await inRequest(req, () =>
      handleDjangoOrderIntent(req, '/orders/intent/verify'),
    );
    assert.equal(response.status, 200);
    assert.match(response.headers.get('set-cookie') ?? '', /checkout-browser=/u);
    assert.match(response.headers.get('set-cookie') ?? '', /checkout-proof-/u);
    assert.match(response.headers.get('set-cookie') ?? '', /HttpOnly/u);
  });

  test('an account email proof cannot authorize a payment after logout or another account signs in', async (t) => {
    const { proof } = setup(t);
    const owned = { ...proof, ownerId: 'alice' };
    const proofCookies = `${CHECKOUT_BROWSER_COOKIE}=${sealCheckoutValue(proof.browserId, 'browser', 60)}; ${emailProofCookieName(proof.intentUuid)}=${sealCheckoutValue(owned, 'email-proof', 60)}`;
    const fetch = t.mock.method(globalThis, 'fetch', async () => {
      throw new Error('No provider request allowed');
    });
    for (const account of ['', await accountCookie('bob')]) {
      const req = request(body, `${account}; ${proofCookies}`);
      const response = await inRequest(req, () => intent(req));
      assert.equal(response.status, 403);
      assert.equal((await response.json()).code, 'CHECKOUT_EMAIL_VERIFICATION_REQUIRED');
    }
    assert.equal(fetch.mock.callCount(), 0);
  });

  test('a guest email proof is bound to the signed-in owner when an existing payment attempt is resumed', async (t) => {
    const { proof, proofCookies } = setup(t);
    const row = { ...savedReviewedCheckout(proof), userId: 'alice' };
    mockPayPalCheckoutLookup(t, row);
    mockSavedCheckoutCatalog(t, row.canonicalOrderSnapshot.lines[0]);
    global.__paypalTxLedger__ = {
      paypalIntent: { findUnique: async () => row },
    } as unknown as PrismaClient;
    const req = request(
      {
        ...body,
        review: { ...body.review, itemsHash: row.djangoOrderIntentVerifyPayload.review.itemsHash },
      },
      `${await accountCookie('alice')}; ${proofCookies}`,
    );
    const response = await inRequest(req, () => intent(req));
    assert.equal(response.status, 200);
    const bound = openCheckoutValue<CheckoutEmailProof>(
      response.cookies.get(emailProofCookieName(proof.intentUuid))?.value,
      'email-proof',
    );
    assert.equal(bound?.ownerId, 'alice');
  });

  test('only the original payment grant can claim a guest checkout, and another account cannot claim it again', async (t) => {
    setup(t);
    const row = { orderToken: 'guest-order', userId: null as string | null };
    let writes = 0;
    global.__paypalTxLedger__ = {
      paypalIntent: {
        findUnique: async () => ({ ...row }),
        updateMany: async ({
          where,
          data,
        }: {
          where: { userId: string | null };
          data: { userId: string };
        }) => {
          if (row.userId !== where.userId) return { count: 0 };
          writes += 1;
          row.userId = data.userId;
          return { count: 1 };
        },
      },
    } as unknown as PrismaClient;
    const original = `${checkoutGrantCookieName(row.orderToken)}=${createCheckoutGrant(row, 'payment')}`;
    const alice = request(
      { orderToken: row.orderToken },
      `${await accountCookie('alice')}; ${original}`,
      '/next-api/shop/checkout/claim',
    );
    assert.equal((await inRequest(alice, () => claim(alice))).status, 200);
    assert.equal(row.userId, 'alice');
    const bob = request(
      { orderToken: row.orderToken },
      `${await accountCookie('bob')}; ${original}`,
      '/next-api/shop/checkout/claim',
    );
    assert.equal((await inRequest(bob, () => claim(bob))).status, 403);
    assert.equal(writes, 1);
  });

  test('payment status requires access, remains read-only, and never returns provider error details', async (t) => {
    setup(t);
    const row = {
      orderToken: 'paid-order',
      userId: 'alice',
      status: 'captured',
      capturePayload: {
        id: 'capture-id',
        status: 'COMPLETED',
        amount: { value: '25.00', currencyCode: 'USD' },
      },
      authorizePayload: {},
      canonicalOrderSnapshot: null,
      canonicalOrderSnapshotVersion: null,
      canonicalOrderSnapshotHash: null,
      cartSnapshot: [],
      createdAt: new Date('2026-11-22T12:00:00.000Z'),
      updatedAt: new Date(),
      processingCompletedAt: null,
      receiptLink: null,
      receiptFile: null,
      lastErrorCode: 'PROVIDER_FAILURE',
      lastErrorMessage: 'PRIVATE_PROVIDER_DIAGNOSTIC',
      lastEventType: 'PRIVATE_PROVIDER_EVENT',
      djangoPaymentSaveCustomId: 'PRIVATE_PAYMENT_SAVE_ID',
      customerEmail: 'PRIVATE_CONTACT@example.test',
      shippingSnapshot: { shipping_address_line_1: 'PRIVATE_STREET' },
    };
    global.__paypalTxLedger__ = {
      paypalIntent: { findUnique: async () => row },
    } as unknown as PrismaClient;
    const read = async (cookie = '') => {
      const req = new NextRequest(
        'http://localhost:3000/next-api/paypal/tx-ledger/payments/paid-order/status',
        { headers: { cookie, host: 'localhost:3000' } },
      );
      return inRequest(req, () =>
        status(req, { params: Promise.resolve({ orderToken: row.orderToken }) }),
      );
    };
    assert.equal((await read()).status, 403);
    assert.equal((await read(await accountCookie('bob'))).status, 403);
    const response = await read(await accountCookie('alice'));
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'private, no-store');
    const body = await response.json();
    assert.equal(JSON.stringify(body).includes('PRIVATE_'), false);
    assert.equal('lastEventType' in body, false);
    assert.equal('djangoPaymentSaveCustomId' in body, false);
    assert.equal('code' in body.error, false);
    assert.equal(body.paymentSaved, true);
    assert.equal(body.paymentProgressed, true);
    assert.equal(body.receiptReady, false);
    assert.equal(body.paidAmountLabel, '$25.00');
  });

  test('explicit PayPal status checks are private, read-only and fail closed', async (t) => {
    const { proof } = setup(t);
    const row = { ...savedReviewedCheckout(proof), updatedAt: new Date() };
    const provider = mockPayPalCheckoutLookup(t, row);
    const effects = forbidCheckoutEffects(t, row);
    const read = async (verify: boolean, mode?: 'payment' | 'status') => {
      const grant = mode ? createCheckoutGrant(row, mode) : '';
      const req = new NextRequest(
        `http://localhost:3001/next-api/paypal/tx-ledger/payments/${row.orderToken}/status${verify ? '?verifyPayPal=1' : ''}`,
        { headers: { cookie: `${checkoutGrantCookieName(row.orderToken)}=${grant}` } },
      );
      return inRequest(req, () =>
        status(req, { params: Promise.resolve({ orderToken: row.orderToken }) }),
      );
    };
    assert.equal((await read(true)).status, 403);
    assert.equal((await read(true, 'status')).status, 403);
    const polling = await read(false, 'status');
    assert.equal(polling.status, 200);
    assert.equal((await polling.json()).paypalRecoveryState, undefined);
    assert.equal(provider.lookup.mock.callCount(), 0);

    const response = await read(true, 'payment');
    assert.equal(response.headers.get('cache-control'), 'private, no-store');
    assert.equal(response.headers.get('set-cookie'), null);
    const payload = await response.json();
    assert.equal(payload.paypalRecoveryState, 'resumable');
    assert.doesNotMatch(JSON.stringify(payload), /PAYPAL-EXISTING|checkoutnow/);

    provider.setResult({ ...provider.order, status: OrderStatus.Approved });
    assert.equal((await (await read(true, 'payment')).json()).paypalRecoveryState, 'progressed');
    provider.setResult(new Error('PRIVATE_PROVIDER_DIAGNOSTIC'));
    const uncertain = await (await read(true, 'payment')).json();
    assert.equal(uncertain.paypalRecoveryState, 'uncertain');
    assert.doesNotMatch(JSON.stringify(uncertain), /PRIVATE_PROVIDER_DIAGNOSTIC/);

    row.status = 'authorized';
    assert.equal((await (await read(true, 'payment')).json()).paypalRecoveryState, 'progressed');
    assert.equal(provider.lookup.mock.callCount(), 3);
    assert.equal(effects.writes(), 0);
  });

  test('confirmation exposes only verified saved fulfillment milestones after checkout access', async (t) => {
    const { proof } = setup(t);
    const row = {
      ...savedReviewedCheckout(proof),
      userId: null as string | null,
      status: 'completed',
      djangoPaymentSaveCustomId: 'PRIVATE_PAYMENT_SAVE',
      merchizeFulfillmentResponsePayload: {
        status: 201,
        success: true,
        data: {
          processing_status: 'completed',
          error_message: 'Order created but details not available',
        },
      },
      authorizePayload: { amount: { value: '25.00', currencyCode: 'USD' } },
      capturePayload: {
        id: 'PRIVATE_CAPTURE',
        status: 'COMPLETED',
        amount: { value: '25.00', currencyCode: 'USD' },
      },
      createdAt: new Date('2026-11-22T12:00:00.000Z'),
      updatedAt: new Date(),
      processingCompletedAt: new Date() as Date | null,
      fulfillmentAddressOverriddenAt: null as Date | null,
      lastErrorCode: null as string | null,
    };
    const effects = forbidCheckoutEffects(t, row);
    for (const [key, value] of Object.entries({
      SHOP_OPS_DATA_TARGET: 'dev',
      MERCHIZE_FULFILLMENT_OPS_NEON_POOLED_DB_DEV_STRING: 'postgres://local.invalid/fulfillment',
      PAYPAL_TX_LEDGER_NEON_POOLED_DB_DEV_STRING: 'postgres://local.invalid/payments',
    })) {
      const old = process.env[key];
      process.env[key] = value;
      t.after(() => {
        if (old === undefined) delete process.env[key];
        else process.env[key] = old;
      });
    }
    const progress = {
      code: 'PRIVATE_ORDER_CODE',
      external_number: 'PRIVATE_EXTERNAL_NUMBER',
      identifier: 'PRIVATE_IDENTIFIER',
      order_progress: [
        { event: 'order_imported', status: 'done' },
        { event: 'fulfillment_cost_paid', status: 'done' },
        { event: 'in_production', status: 'done' },
        { event: 'shipment_started', status: 'pending' },
      ],
      package_progresses: [{ tracking_number: 'PRIVATE_TRACKING' }],
    };
    const fulfillment = {
      orderToken: row.orderToken,
      djangoPaymentSaveCustomId: row.djangoPaymentSaveCustomId,
      merchizeExternalOrderNumber: progress.external_number,
      merchizeIdentifier: progress.identifier,
      merchizeOrderCode: progress.code,
      pushVerifiedAt: new Date() as Date | null,
      duplicateDetectedAt: null,
      productionGateStatus: 'push_verified',
      addressReviewStatus: 'ready',
      lastReadinessCheckAt: null as Date | null,
      lastProgressSyncAt: new Date('2026-11-22T12:05:00.000Z'),
      heldAt: null as Date | null,
      lastLookupAt: null as Date | null,
      merchizeProductionReadinessPayload: { status: 'ready', addressReadbackStatus: 'matched' },
      merchizeProgressPayload: { success: true, data: [progress] },
      merchizeTrackingPayload: {
        success: true,
        data: [
          {
            _id: 'PRIVATE_PACKAGE_1',
            external_number: progress.external_number,
            shipment_status: 'delivered',
          },
          {
            _id: 'PRIVATE_PACKAGE_2',
            external_number: progress.external_number,
            shipment_status: 'in_transit',
          },
        ],
      },
      deliveryStatus: null as string | null,
    };
    const findMany = t.mock.fn<(query: unknown) => Promise<(typeof fulfillment)[]>>(async () => [
      fulfillment,
    ]);
    const previous = global.__merchizeFulfillmentOpsPrisma__;
    global.__merchizeFulfillmentOpsPrisma__ = {
      merchizeFulfillmentOrder: { findMany },
    } as unknown as FulfillmentPrismaClient;
    t.after(() => {
      global.__merchizeFulfillmentOpsPrisma__ = previous;
    });

    const grant = `${checkoutGrantCookieName(row.orderToken)}=${createCheckoutGrant(row, 'status')}`;
    const read = async (cookie = grant) => {
      const req = new NextRequest(
        `http://localhost:3001/next-api/paypal/tx-ledger/payments/${row.orderToken}/status`,
        { headers: { cookie } },
      );
      return inRequest(req, () =>
        status(req, { params: Promise.resolve({ orderToken: row.orderToken }) }),
      );
    };
    assert.equal((await read('')).status, 403);
    assert.equal(findMany.mock.callCount(), 0);

    const response = await read();
    assert.equal(response.headers.get('cache-control'), 'private, no-store');
    const payload = await response.json();
    assert.equal(payload.postPurchaseStage, 'production_started');
    assert.equal(payload.fulfillmentCheckedAt, '2026-11-22T12:05:00.000Z');
    assert.equal(payload.canViewOrderHistory, false);
    assert.equal(payload.orderDetails?.packages, undefined);
    assert.equal(payload.orderDetails?.purchasedAt, row.createdAt.toISOString());
    assert.doesNotMatch(
      JSON.stringify(payload),
      /PRIVATE_|package_progresses|order_progress|tracking/i,
    );
    assert.deepEqual(findMany.mock.calls[0]?.arguments[0], {
      where: {
        OR: [
          { orderToken: row.orderToken, djangoPaymentSaveCustomId: row.djangoPaymentSaveCustomId },
        ],
      },
      select: {
        orderToken: true,
        djangoPaymentSaveCustomId: true,
        merchizeExternalOrderNumber: true,
        merchizeIdentifier: true,
        merchizeOrderCode: true,
        merchizeProgressPayload: true,
        merchizeTrackingPayload: true,
        deliveryStatus: true,
        lastProgressSyncAt: true,
        pushVerifiedAt: true,
        duplicateDetectedAt: true,
        productionGateStatus: true,
        addressReviewStatus: true,
        lastReadinessCheckAt: true,
        merchizeProductionReadinessPayload: true,
        heldAt: true,
        lastLookupAt: true,
      },
      take: 3,
    });

    findMany.mock.mockImplementationOnce(async () => [
      { ...fulfillment, djangoPaymentSaveCustomId: 'OTHER_PAYMENT' },
    ]);
    assert.equal((await (await read()).json()).postPurchaseStage, null);

    progress.order_progress[3]!.status = 'done';
    assert.equal((await (await read()).json()).postPurchaseStage, 'shipped');
    row.userId = 'alice';
    const owner = await (await read(await accountCookie('alice'))).json();
    assert.equal(owner.orderDetails.packages.length, 2);
    assert.equal(owner.orderDetails.packages[1].status, 'On the way');
    assert.doesNotMatch(
      JSON.stringify(owner.orderDetails),
      /PRIVATE_|package_progresses|order_progress/i,
    );
    row.userId = null;
    fulfillment.heldAt = new Date('2026-11-22T12:06:00.000Z');
    fulfillment.lastLookupAt = new Date('2026-11-22T12:07:00.000Z');
    const held = await (await read()).json();
    assert.equal(held.fulfillmentOnHold, true);
    assert.equal(held.postPurchaseStage, 'shipped');
    assert.equal(held.fulfillmentCheckedAt, '2026-11-22T12:07:00.000Z');
    assert.equal(held.recoveryRequest, null);
    assert.equal((await read('')).status, 403);
    fulfillment.heldAt = null;
    const resumed = await (await read()).json();
    assert.equal(resumed.fulfillmentOnHold, false);
    assert.equal(resumed.postPurchaseStage, 'shipped');
    progress.order_progress.push({ event: 'delivered', status: 'done' });
    fulfillment.deliveryStatus = 'delivered_verified';
    assert.equal((await (await read()).json()).postPurchaseStage, 'shipped');
    fulfillment.merchizeTrackingPayload.data[1]!.shipment_status = 'delivered';
    const delivered = await (await read()).json();
    assert.equal(delivered.postPurchaseStage, 'delivered');
    assert.doesNotMatch(JSON.stringify(delivered), /PRIVATE_|tracking/i);
    progress.order_progress.pop();
    progress.order_progress[3]!.status = 'pending';

    const production = progress.order_progress[2]!;
    production.status = 'pending';
    assert.equal((await (await read()).json()).postPurchaseStage, 'sent_for_preparation');
    production.status = 'done';
    fulfillment.merchizeProgressPayload.data = [{ ...progress, identifier: 'OTHER_STORE' }];
    assert.equal((await (await read()).json()).postPurchaseStage, 'sent_for_preparation');
    fulfillment.merchizeProgressPayload.data = [progress, progress];
    assert.equal((await (await read()).json()).postPurchaseStage, 'sent_for_preparation');
    fulfillment.merchizeProgressPayload.data = [progress];
    findMany.mock.mockImplementationOnce(async () => [fulfillment, fulfillment]);
    assert.equal((await (await read()).json()).postPurchaseStage, null);
    findMany.mock.mockImplementationOnce(async () => [{ ...fulfillment, pushVerifiedAt: null }]);
    assert.equal((await (await read()).json()).postPurchaseStage, null);
    findMany.mock.mockImplementationOnce(async () => []);
    assert.equal((await (await read()).json()).postPurchaseStage, null);
    findMany.mock.mockImplementationOnce(async () => {
      throw new Error('PRIVATE_DATABASE_FAILURE');
    });
    assert.equal((await (await read()).json()).postPurchaseStage, null);

    row.status = 'payment_saved';
    row.processingCompletedAt = null;
    row.lastErrorCode = 'MERCHIZE_ADDRESS_VALIDATION_PENDING';
    fulfillment.pushVerifiedAt = null;
    fulfillment.productionGateStatus = 'ready';
    fulfillment.lastReadinessCheckAt = new Date('2026-11-22T12:00:00.000Z');
    const refreshed = await (await read()).json();
    assert.equal(refreshed.postPurchaseStage, 'awaiting_preparation');
    assert.equal(refreshed.fulfillmentCheckedAt, '2026-11-22T12:00:00.000Z');
    assert.doesNotMatch(refreshed.recoveryReason, /checking your delivery address/i);
    row.fulfillmentAddressOverriddenAt = new Date('2026-11-22T12:01:00.000Z');
    const changed = await (await read()).json();
    assert.equal(changed.postPurchaseStage, 'checking_delivery_details');
    assert.equal(changed.fulfillmentCheckedAt, null);
    row.userId = 'alice';
    assert.equal(
      (await (await read(await accountCookie('alice'))).json()).canViewOrderHistory,
      true,
    );
    assert.equal((await read(await accountCookie('bob'))).status, 403);

    row.status = 'refunded';
    const calls = findMany.mock.callCount();
    assert.equal((await (await read(await accountCookie('alice'))).json()).postPurchaseStage, null);
    assert.equal(findMany.mock.callCount(), calls);
    assert.equal(effects.network.mock.callCount(), 0);
    assert.equal(effects.writes(), 0);
  });

  test('exact-order recovery requires matching checkout email and completed payment evidence', async (t) => {
    setup(t);
    const row = {
      orderToken: 'completed-order',
      customerEmail: 'customer@example.com',
      capturePayload: {
        id: 'capture-id',
        status: 'COMPLETED',
        amount: { value: '25.00', currencyCode: 'USD' },
      },
    };
    global.__paypalTxLedger__ = {
      paypalIntent: { findUnique: async () => row },
    } as unknown as PrismaClient;
    assert.equal(
      (await findEmailRecoveryCheckouts('customer@example.com', row.orderToken)).length,
      1,
    );
    assert.deepEqual(await findEmailRecoveryCheckouts('other@example.com', row.orderToken), []);
    row.capturePayload.status = 'PENDING';
    assert.deepEqual(await findEmailRecoveryCheckouts('customer@example.com', row.orderToken), []);
  });

  test('status without completed capture does not tell the customer their payment was received', async (t) => {
    const { proof } = setup(t);
    const row = {
      ...savedReviewedCheckout(proof),
      userId: 'alice',
      status: 'captured',
      authorizePayload: null,
      capturePayload: null,
      updatedAt: new Date(),
    };
    let writes = 0;
    global.__paypalTxLedger__ = {
      paypalIntent: {
        findUnique: async () => row,
        updateMany: async () => {
          writes += 1;
          return { count: 0 };
        },
      },
    } as unknown as PrismaClient;
    const network = t.mock.method(globalThis, 'fetch', async () => assert.fail('No network call'));
    const req = new NextRequest(
      `http://localhost:3000/next-api/paypal/tx-ledger/payments/${row.orderToken}/status`,
      { headers: { cookie: await accountCookie('alice'), host: 'localhost:3000' } },
    );
    const response = await inRequest(req, () =>
      status(req, { params: Promise.resolve({ orderToken: row.orderToken }) }),
    );
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.paidAmountLabel, null);
    assert.match(body.error.message, /payment details need review/u);
    assert.doesNotMatch(body.error.message, /payment (?:was )?received/u);
    assert.equal(writes, 0);
    assert.equal(network.mock.callCount(), 0);
  });
});

describe('shop transactional email', () => {
  test('verification purposes have distinct subjects and previews without exposing codes', () => {
    const fixtures = shopEmailFixtures().slice(0, 3);
    assert.equal(new Set(fixtures.map(({ message }) => message.subject)).size, 3);
    const previews = fixtures.map(({ message }) => {
      assert.ok(message.subject.includes('Codex Christi Shop'));
      assert.ok(!message.subject.includes('482617'));
      const preview = message.htmlbody.match(/<div style="display:none[^>]*>(.*?)<\/div>/su)?.[1];
      assert.ok(preview && !preview.includes('482617'));
      assert.ok(message.htmlbody.includes('482617'));
      assert.ok(message.textbody.includes('482617'));
      assert.ok(message.textbody.includes('10 minutes'));
      return preview;
    });
    assert.equal(new Set(previews).size, 3);
    assert.match(fixtures[0].message.textbody, /in checkout/u);
    assert.match(fixtures[1].message.textbody, /checkout or order status/u);
    assert.match(fixtures[2].message.textbody, /signed-in Codex Christi account/u);
  });

  test('code expiry is supplied by the caller and malformed required metadata is rejected', () => {
    const input = { purpose: 'checkout' as const, otp: '482617', expiresInMinutes: 1 };
    const message = buildShopVerificationEmail(input);
    assert.match(message.textbody, /expires in 1 minute\./u);
    for (const expiresInMinutes of [0, -1, NaN, Infinity])
      assert.throws(() => buildShopVerificationEmail({ ...input, expiresInMinutes }), /expiry/u);
    for (const otp of ['', '12345', '1234567', '<code>'])
      assert.throws(() => buildShopVerificationEmail({ ...input, otp }), /six-digit/u);
    assert.throws(
      () => buildShopVerificationEmail({ ...input, purpose: 'unknown' as 'checkout' }),
      /Unknown/u,
    );
  });

  test('customer values are escaped in HTML while plain text keeps the original readable content', () => {
    const name = 'Alex <img src=x onerror="alert(1)"> & Co.';
    const message = buildShopVerificationEmail({
      purpose: 'checkout',
      otp: '482617',
      expiresInMinutes: 7,
      recipientName: name,
    });
    assert.ok(
      message.htmlbody.includes('&lt;img src=x onerror=&quot;alert(1)&quot;&gt; &amp; Co.'),
    );
    assert.ok(!message.htmlbody.includes('<img src=x'));
    assert.ok(message.textbody.includes(name));
    assert.ok(message.htmlbody.includes('7 minutes'));
    assert.ok(message.textbody.includes('7 minutes'));
  });

  const fulfillmentInput = {
    customerName: 'Alex',
    orderToken: 'sample/order?test=1',
    supportReference: 'sample-reference-0001',
    receiptAvailable: true,
  };

  for (const receiptAvailable of [true, false]) {
    test(`release email links to the protected order page with receipt ${receiptAvailable ? 'ready' : 'pending'}`, () => {
      const message = buildShopFulfillmentEmail({ ...fulfillmentInput, receiptAvailable });
      const label = receiptAvailable ? 'View order & receipt' : 'View order';
      const action = message.textbody.split('\n\n').find((line) => line.startsWith(`${label}: `));
      assert.ok(action, 'The plain-text email needs a usable order link.');
      const href = action.slice(label.length + 2);
      const url = new URL(href);
      assert.ok(url.pathname.endsWith('/checkout/confirmation/sample%2Forder%3Ftest%3D1'));
      assert.equal(url.search, '?view=details');
      assert.equal(url.hash, '');
      assert.ok(message.htmlbody.includes(`href="${href}"`));
      assert.ok(message.htmlbody.includes(`>${label.replace('&', '&amp;')}</a>`));
      assert.ok(!href.includes(fulfillmentInput.customerName));
      assert.ok(!href.includes(fulfillmentInput.supportReference));
      assert.ok(!message.htmlbody.includes('/admin/'));
      for (const body of [message.textbody, message.htmlbody]) {
        assert.ok(body.includes('Your payment was received'));
        assert.ok(body.includes('sent for preparation'));
        assert.ok(!body.includes('Production has started'));
        assert.ok(body.includes(fulfillmentInput.supportReference));
        assert.ok(body.includes('you may need to verify access before viewing your order'));
        if (!receiptAvailable) assert.ok(!body.includes('receipt'));
      }
    });
  }

  test('HTML and text use public order and tracking paths for each shop origin', () => {
    const originalShop = process.env.NEXT_PUBLIC_SHOP_SITE_URL;
    const originalMain = process.env.NEXT_PUBLIC_SITE_URL;
    try {
      process.env.NEXT_PUBLIC_SITE_URL = 'https://main.example.test';
      for (const [base, prefix] of [
        ['https://shop.example.test', ''],
        ['https://shop.example.test/shop', ''],
        ['https://main.example.test', '/shop'],
        ['https://main.example.test/shop', '/shop'],
        ['http://localhost:3001', '/shop'],
      ]) {
        process.env.NEXT_PUBLIC_SHOP_SITE_URL = base;
        const confirmation = '/checkout/confirmation/sample%2Forder%3Ftest%3D1?view=details';
        const tracking = '/track-order?reference=sample%2Forder%3Ftest%3D1';
        const token = fulfillmentInput.orderToken;
        for (const [message, path] of [
          [buildShopFulfillmentEmail(fulfillmentInput), confirmation],
          [buildShopAddressCorrectionEmail(token), confirmation],
          [buildShopFulfillmentMilestoneEmail('production', token), confirmation],
          [buildShopFulfillmentMilestoneEmail('shipment', token), tracking],
        ] as const) {
          const href = new URL(base).origin + prefix + path;
          assert.ok(message.htmlbody.includes(`href="${href}"`));
          assert.ok(message.textbody.includes(href));
        }
      }
    } finally {
      if (originalShop === undefined) delete process.env.NEXT_PUBLIC_SHOP_SITE_URL;
      else process.env.NEXT_PUBLIC_SHOP_SITE_URL = originalShop;
      if (originalMain === undefined) delete process.env.NEXT_PUBLIC_SITE_URL;
      else process.env.NEXT_PUBLIC_SITE_URL = originalMain;
    }
  });

  test('preparing email requires an order and support reference', () => {
    const input = fulfillmentInput;
    assert.throws(
      () => buildShopFulfillmentEmail({ ...input, supportReference: '' }),
      /reference/u,
    );
    assert.throws(() => buildShopFulfillmentEmail({ ...input, orderToken: '' }), /reference/u);
  });

  test('email links reject scripts, data URLs and embedded credentials', () => {
    for (const href of [
      'javascript:alert(1)',
      'data:text/html,test',
      'https://user:password@example.test/order',
      'https://user@example.test/order',
    ])
      assert.throws(() =>
        buildShopEmailLayout({
          previewText: 'Order update',
          eyebrow: 'Order update',
          heading: 'Your order',
          paragraphs: [],
          action: { href, label: 'View order' },
          footerText: 'Keep your reference.',
        }),
      );
  });

  test('all messages have lightweight HTML and a complete image-independent text alternative', () => {
    for (const { message } of shopEmailFixtures()) {
      assert.ok(Buffer.byteLength(message.htmlbody) < 12_000);
      assert.match(message.htmlbody, /<html lang="en">/u);
      assert.match(message.htmlbody, /role="presentation"/u);
      assert.ok(!/background-image|@font-face|<script|<form/iu.test(message.htmlbody));
      const withoutImages = message.htmlbody.replace(/<img\b[^>]*>/gu, '');
      assert.ok(withoutImages.includes('Codex Christi Shop'));
      assert.ok(message.textbody.includes('Codex Christi Shop'));
      assert.ok(message.textbody.includes('Visit Codex Christi Shop: https://'));
      assert.ok(!message.subject.includes('\n'));
    }
  });
});

describe('status access', () => {
  test('status access follows saved ownership and recovered viewer scope without exposing private details', async (t) => {
    const previousClient = global.__paypalTxLedger__;
    const previousSecret = process.env.SESSION_SECRET;
    process.env.SESSION_SECRET = 'status-access-test-secret-with-at-least-32-bytes';
    t.after(() => {
      global.__paypalTxLedger__ = previousClient;
      if (previousSecret === undefined) delete process.env.SESSION_SECRET;
      else process.env.SESSION_SECRET = previousSecret;
    });
    const row = {
      orderToken: 'synthetic-order',
      userId: null as string | null,
      status: 'captured',
      capturePayload: {
        id: 'PRIVATE_CAPTURE',
        status: 'COMPLETED',
        amount: { value: '25.00', currencyCode: 'USD' },
      },
      authorizePayload: {},
      canonicalOrderSnapshot: null,
      canonicalOrderSnapshotVersion: null,
      canonicalOrderSnapshotHash: null,
      cartSnapshot: [],
      createdAt: new Date('2026-11-22T12:00:00.000Z'),
      updatedAt: new Date(),
      processingCompletedAt: null,
      receiptLink: null,
      receiptFile: null,
      customerEmail: 'PRIVATE_CONTACT@example.test',
      shippingSnapshot: { shipping_address_line_1: 'PRIVATE_STREET' },
    };
    const write = t.mock.fn(async () => assert.fail('Status reads cannot change ownership'));
    global.__paypalTxLedger__ = {
      paypalIntent: {
        findUnique: async () => row,
        create: write,
        update: write,
        updateMany: write,
        delete: write,
      },
    } as unknown as PrismaClient;
    const network = t.mock.method(globalThis, 'fetch', async () =>
      assert.fail('Synthetic status access checks cannot call a provider'),
    );
    const grantCookie = (value: string) => `${checkoutGrantCookieName(row.orderToken)}=${value}`;
    const read = async (cookie = '') => {
      const request = new NextRequest(
        `http://localhost:3001/next-api/paypal/tx-ledger/payments/${row.orderToken}/status`,
        { headers: { cookie } },
      );
      const response = await inRequest(request, () =>
        status(request, { params: Promise.resolve({ orderToken: row.orderToken }) }),
      );
      assert.equal(response.headers.get('cache-control'), 'private, no-store');
      assert.equal(response.headers.get('set-cookie'), null);
      const payload = await response.json();
      assert.doesNotMatch(
        JSON.stringify(payload),
        /PRIVATE_|userId|customerEmail|shippingSnapshot/,
      );
      return { status: response.status, payload };
    };
    const guest = grantCookie(createCheckoutGrant(row, 'status'));
    assert.equal((await read()).status, 403);
    assert.equal((await read(guest)).status, 200);
    assert.equal((await read(guest)).payload.canViewOrderHistory, false);

    row.userId = 'owner-a';
    for (const cookie of [guest, `${await accountCookie('owner-b')}; ${guest}`]) {
      assert.equal((await read(cookie)).status, 403, 'An old guest grant cannot follow a claim');
    }
    const owner = await read(await accountCookie('owner-a'));
    assert.equal(owner.status, 200);
    assert.equal(owner.payload.canViewOrderHistory, true);

    const recovered = grantCookie(createCheckoutGrant(row, 'status', 'viewer-b'));
    assert.equal((await read(recovered)).status, 403);
    assert.equal((await read(`${await accountCookie('viewer-c')}; ${recovered}`)).status, 403);
    const viewer = await read(`${await accountCookie('viewer-b')}; ${recovered}`);
    assert.equal(viewer.status, 200, 'A verified viewer can read status without owning the order');
    assert.equal(viewer.payload.canViewOrderHistory, false);
    assert.equal((await read(`${await accountCookie('viewer-b')}; ${recovered}x`)).status, 403);
    assert.equal(write.mock.callCount(), 0);
    assert.equal(network.mock.callCount(), 0);
  });
});
