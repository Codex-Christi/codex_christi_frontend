import assert from 'node:assert/strict';
import test from 'node:test';
import { OrderStatus } from '@paypal/paypal-server-sdk';
import { NextRequest } from 'next/server';
import { createRequestStoreForAPI } from 'next/dist/server/async-storage/request-store';
import {
  workAsyncStorage,
  type WorkStore,
} from 'next/dist/server/app-render/work-async-storage.external';
import { workUnitAsyncStorage } from 'next/dist/server/app-render/work-unit-async-storage.external';
import type { PrismaClient } from '@/lib/prisma/shop/paypal/txLedger/generated/paypalTxLedger/client';
import {
  finalizeCanonicalOrderSnapshot,
  parseCanonicalOrderSnapshotFromLedger,
} from '@/lib/paypal/orderSnapshot/canonicalize';
import { buildAuthSessionCookies } from '@/lib/session/session-cookies';
import {
  GET as resume,
  POST as acknowledge,
} from '@/app/api/shop/checkout/[orderToken]/resume/route';
import { POST as createOrResumeIntent } from '@/app/api/paypal/tx-ledger/intent/route';
import { GET as status } from '@/app/api/paypal/tx-ledger/payments/[orderToken]/status/route';
import {
  CHECKOUT_BROWSER_COOKIE,
  checkoutAddressHash,
  checkoutAttemptToken,
  checkoutGrantCookieName,
  createCheckoutGrant,
  emailProofCookieName,
  sealCheckoutValue,
} from './checkoutProof';
import { toOriginalCheckout, type OriginalCheckoutRow } from './originalCheckoutServer';
import { CheckoutRequestError } from './serverRequest';
import { checkoutInputFingerprint, requireSavedCheckoutReview } from './checkoutReview';
import { canonicalReviewItemsHash } from './checkoutReviewLines';
import {
  mockPayPalCheckoutLookup,
  mockSavedCheckoutCatalog,
} from './paypalCheckoutRecoveryTestSupport';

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

function inRequest(
  cookie: string,
  orderToken = 'original-order',
  body?: unknown,
  origin = 'http://localhost:3001',
  handler?: (request: Request) => Promise<Response>,
  query = '',
  path = handler ? 'paypal/tx-ledger/intent' : `shop/checkout/${orderToken}/resume`,
) {
  const req = new NextRequest(`http://localhost:3001/next-api/${path}${query ? `?${query}` : ''}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: {
      cookie,
      ...(body === undefined
        ? {}
        : { origin, host: 'localhost:3001', 'content-type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const store = createRequestStoreForAPI(
    req,
    req.nextUrl,
    { tags: [], expirationsByCacheKind: new Map() },
    undefined,
    undefined,
    undefined,
  );
  return workAsyncStorage.run({ route: '/test' } as WorkStore, () =>
    workUnitAsyncStorage.run(store, () =>
      handler
        ? handler(req)
        : (body === undefined ? resume : acknowledge)(req, {
            params: Promise.resolve({ orderToken }),
          }),
    ),
  );
}

async function accountCookie(userId: string) {
  const now = Math.floor(Date.now() / 1000);
  const token = (kind: string) =>
    `eyJhbGciOiJIUzI1NiJ9.${Buffer.from(JSON.stringify({ token_type: kind, user_id: userId, iat: now - 1, exp: now + 300 })).toString('base64url')}.test`;
  const result = await buildAuthSessionCookies({
    accessToken: token('access'),
    refreshToken: token('refresh'),
  });
  return result.cookies.map((cookie) => `${cookie.name}=${cookie.value}`).join('; ');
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
  assert.equal((await inRequest('')).status, 403);
  assert.equal((await inRequest(grant('status'))).status, 403);
  for (const cookie of [
    grant('payment'),
    `${grant('payment')}; ${await accountCookie('owner-a')}`,
  ]) {
    const result = await inRequest(cookie);
    assert.equal(result.status, 200);
    assert.equal(result.headers.get('cache-control'), 'private, no-store');
    assert.equal(result.headers.get('set-cookie'), null);
    assert.equal((await result.json()).checkout.paypalOrderId, 'PAYPAL-ORIGINAL');
    assert.equal(row.userId, null, 'A signed-in guest reader must not silently claim ownership');
  }
  row = { ...row, userId: 'owner-a' };
  assert.equal((await inRequest(await accountCookie('owner-a'))).status, 200);
  assert.equal((await inRequest(await accountCookie('owner-b'))).status, 403);
  assert.equal((await inRequest(await accountCookie('owner-a'), 'missing-order')).status, 404);
  row = { ...row, capturePayload: { status: 'COMPLETED' } };
  const unsafe = await inRequest(await accountCookie('owner-a'));
  assert.equal(unsafe.status, 409);
  assert.equal((await unsafe.json()).code, 'ORIGINAL_CHECKOUT_REVIEW_REQUIRED');
  assert.equal(network.mock.callCount(), 0);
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
    inRequest(cookie, row.orderToken, undefined, undefined, undefined, 'restore=1');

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
    assert.equal((await inRequest(cookie)).status, 403, `${label}: ordinary resume is unchanged`);
  }

  row = { ...row, userId: null };
  for (const cookie of [grant('payment'), `${owner}; ${grant('payment')}`]) {
    assert.equal(
      (await inRequest(cookie)).status,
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
  assert.equal((await inRequest('', row.orderToken, body)).status, 403);
  assert.equal(
    (await inRequest(cookie, row.orderToken, { ...body, acknowledged: false })).status,
    409,
  );
  assert.equal(
    (await inRequest(cookie, row.orderToken, { ...body, reviewKey: 'changed' })).status,
    409,
  );
  assert.equal(
    (await inRequest(cookie, row.orderToken, body, 'https://another-site.invalid')).status,
    403,
  );
  assert.equal(writes.length, 0);
  assert.equal(provider.lookup.mock.callCount(), 0);
  for (const [providerResult, expected] of [
    [{ ...provider.order, status: OrderStatus.Approved }, 409],
    [{ ...provider.order, status: OrderStatus.Voided }, 409],
    [new Error('Internal provider details'), 503],
  ] as const) {
    provider.setResult(providerResult);
    const blocked = await inRequest(cookie, row.orderToken, body);
    assert.equal(blocked.status, expected);
    const payload = await blocked.json();
    assert.equal(payload.code, 'PAYPAL_CHECKOUT_NOT_RESUMABLE');
    assert.doesNotMatch(JSON.stringify(payload), /Internal provider details|PAYPAL-ORIGINAL/);
  }
  assert.equal(writes.length, 0);
  provider.setResult(provider.order);
  assert.equal(
    merchize.fetch.mock.callCount(),
    0,
    'Progressed or uncertain payment must not recheck the catalog',
  );
  for (const scenario of ['retired', 'unmapped', 'changed'] as const) {
    merchize.setScenario(scenario);
    const blocked = await inRequest(cookie, row.orderToken, body);
    assert.equal(blocked.status, 409);
    assert.equal((await blocked.json()).code, 'CHECKOUT_ITEMS_UNAVAILABLE');
  }
  merchize.setScenario('missing-artwork');
  const missingPrint = await inRequest(cookie, row.orderToken, body);
  assert.equal(missingPrint.status, 503);
  assert.equal((await missingPrint.json()).code, 'CHECKOUT_ARTWORK_UNVERIFIED');
  assert.equal(writes.length, 0);
  merchize.setScenario('available');
  const result = await inRequest(cookie, row.orderToken, body);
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
  assert.equal((await inRequest(cookie, row.orderToken, body)).status, 200);
  requireSavedCheckoutReview(
    parseCanonicalOrderSnapshotFromLedger(row).snapshot,
    writes[1].data.djangoOrderIntentVerifyPayload,
  );
  savedCount = 0;
  const changed = await inRequest(cookie, row.orderToken, body);
  assert.equal(changed.status, 409);
  assert.equal((await changed.json()).code, 'CHECKOUT_REVIEW_CHANGED');
  merchize.setScenario('unverified');
  const writeCount = writes.length;
  const uncertain = await inRequest(cookie, row.orderToken, body);
  assert.equal(uncertain.status, 503);
  assert.equal((await uncertain.json()).code, 'CHECKOUT_AVAILABILITY_UNVERIFIED');
  merchize.setScenario('missing-sku');
  const missingSku = await inRequest(cookie, row.orderToken, body);
  assert.equal(missingSku.status, 503);
  assert.equal((await missingSku.json()).code, 'CHECKOUT_AVAILABILITY_UNVERIFIED');
  assert.equal(writes.length, writeCount);
  row = { ...row, capturePayload: { status: 'COMPLETED' } };
  const countBefore = writes.length;
  const lookupsBefore = provider.lookup.mock.callCount();
  assert.equal((await inRequest(cookie, row.orderToken, body)).status, 409);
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
      updateMany: async () => assert.fail('Rejected intent must not claim or modify a saved order'),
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
    const response = await inRequest(cookie, row.orderToken, body, undefined, createOrResumeIntent);
    assert.equal(response.status, 409);
    assert.equal((await response.json()).code, 'CHECKOUT_ITEMS_UNAVAILABLE');
  }
  assert.equal(paypal.lookup.mock.callCount(), 1);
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
    const response = await inRequest(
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
      assert.equal(result.status, 200, 'Incomplete saved details must not become an access error');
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
