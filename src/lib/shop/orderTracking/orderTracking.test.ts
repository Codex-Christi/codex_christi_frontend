import assert from 'node:assert/strict';
import test, { type TestContext, describe } from 'node:test';
import type { NextResponse } from 'next/server';
import type { Prisma } from '@/lib/prisma/shop/paypal/txLedger/generated/paypalTxLedger/client';
import { sealCheckoutValue, openCheckoutValue } from '@/lib/shop/checkout/checkoutProof';
import { CheckoutRequestError } from '@/lib/shop/checkout/serverRequest';
import {
  createTrackingGrant,
  newTrackingBrowser,
  readTrackingGrant,
  readTrackingPending,
  sealTrackingGrant,
  sealTrackingPending,
  trackingChallengeScope,
  trackingReference,
  TRACKING_ACCESS_SECONDS,
  type TrackingPending,
  CHECKOUT_BROWSER_COOKIE,
  TRACKING_ACCESS_COOKIE,
  TRACKING_PENDING_COOKIE,
} from './access';
import { createTrackingChallenges } from './challenges';
import {
  createTrackingReader,
  TRACKING_PAGE_SIZE,
  type TrackingQuery,
  type TrackingRow,
} from './reader';
import { createTrackingMilestoneReader, type TrackingSavedRow } from './savedMilestones';
import { createTrackingHandlers } from './server';
import type { TrackingScope, TrackingOrder } from './types';

describe('tracking access', () => {
  test('tracking cookies require their own purpose, browser, viewer, shape and expiry', (t) => {
    const old = process.env.SESSION_SECRET;
    process.env.SESSION_SECRET = 'offline-tracking-cookie-secret-of-at-least-32-bytes';
    t.after(() => {
      if (old === undefined) delete process.env.SESSION_SECRET;
      else process.env.SESSION_SECRET = old;
    });
    const browser = newTrackingBrowser();
    const pending: TrackingPending = {
      email: 'buyer@example.test',
      reference: 'ORD-1',
      browserId: browser.id,
      viewerId: null,
      expiresAt: Date.now() + 60000,
    };
    const token = sealTrackingPending(pending);
    assert.deepEqual(readTrackingPending(token, browser.id, null), pending);
    assert.equal(readTrackingPending(token, 'another-browser', null), null);
    assert.equal(readTrackingPending(token, browser.id, 'another-account'), null);
    assert.equal(readTrackingPending(token + 'tampered', browser.id, null), null);
    const grant = createTrackingGrant(pending);
    assert.ok(grant.expiresAt <= Date.now() + TRACKING_ACCESS_SECONDS * 1000);
    const access = sealTrackingGrant(grant);
    assert.deepEqual(readTrackingGrant(access, browser.id, null), grant);
    assert.equal(
      readTrackingGrant(access, null, null),
      null,
      'logout removes the checkout-browser nonce',
    );
    assert.equal(readTrackingGrant(access, browser.id, 'signed-in-user'), null);
    assert.equal(
      openCheckoutValue(access, 'access'),
      null,
      'tracking is not checkout/payment permission',
    );
    assert.equal(readTrackingGrant(token, browser.id, null), null);
    assert.equal(readTrackingPending(access, browser.id, null), null);
    for (const value of [
      null,
      {},
      { ...pending, email: 'invalid' },
      { ...pending, expiresAt: 0 },
      { ...pending, reference: undefined },
    ])
      assert.equal(
        readTrackingPending(
          sealCheckoutValue(value, 'order-tracking/pending', 60),
          browser.id,
          null,
        ),
        null,
      );
    assert.equal(
      readTrackingGrant(
        sealCheckoutValue({ ...grant, id: 'bad' }, 'order-tracking/access', 60),
        browser.id,
        null,
      ),
      null,
    );
  });

  test('a challenge for one reference, browser or viewer cannot authorize broader email history', () => {
    const pending: TrackingPending = {
      email: 'buyer@example.test',
      reference: 'ORD-1',
      browserId: 'browser-a',
      viewerId: null,
      expiresAt: Date.now() + 60000,
    };
    const scope = trackingChallengeScope(pending);
    for (const change of [
      { reference: null },
      { reference: 'ORD-2' },
      { email: 'other@example.test' },
      { browserId: 'browser-b' },
      { viewerId: 'account-b' },
    ])
      assert.notEqual(trackingChallengeScope({ ...pending, ...change }), scope);
    assert.match(scope, /^order-tracking:v1:[a-f0-9]{64}$/u);
    assert.equal(trackingReference(' ORD-1 '), 'ORD-1');
    assert.equal(trackingReference(undefined), null);
    assert.throws(() => trackingReference('ORD/other'));
    assert.throws(() => trackingReference('x'.repeat(129)));
  });
});

describe('tracking challenges', () => {
  function fixture({ sendFails = false } = {}) {
    let active = false;
    let savedScope = '';
    let sent = 0;
    let consumes = 0;
    const identity = { browserId: 'browser-a', viewerId: null as string | null };
    const service = createTrackingChallenges({
      reserve: async (_email, scope) => {
        active = true;
        savedScope = scope!;
        return {
          otp: '123456',
          expiresAt: new Date(Date.now() + 60000),
          cooldown: 60,
          hasActiveChallenge: true,
        };
      },
      consume: async (_email, code, scope) => {
        consumes++;
        if (!active || scope !== savedScope || code !== '123456') return 'invalid';
        active = false;
        return 'verified';
      },
      send: async () => {
        sent++;
        if (sendFails) throw new Error('Offline send failure');
      },
    });
    return {
      service,
      identity,
      counts: () => ({ sent, consumes }),
      input: { email: 'Buyer@example.test', reference: 'ORD-1' },
    };
  }

  test('request uses a purpose-scoped code without any purchase lookup and verifies only once', async () => {
    const f = fixture();
    const result = await f.service.request(f.input, f.identity);
    assert.equal(result.pending.email, 'buyer@example.test');
    assert.equal(result.pending.reference, 'ORD-1');
    assert.equal(result.retryAfter, 60);
    assert.deepEqual(f.counts(), { sent: 1, consumes: 0 });
    await assert.rejects(
      () => f.service.verify(result.pending, { code: '000000' }, async () => f.identity),
      /incorrect or expired/,
    );
    await f.service.verify(result.pending, { code: '123456' }, async () => f.identity);
    await assert.rejects(
      () => f.service.verify(result.pending, { code: '123456' }, async () => f.identity),
      /incorrect or expired/,
    );
  });

  test('a mail failure consumes its code and never leaves a usable challenge', async () => {
    const f = fixture({ sendFails: true });
    await assert.rejects(() => f.service.request(f.input, f.identity), /Offline send failure/);
    assert.deepEqual(f.counts(), { sent: 1, consumes: 1 });
  });

  test('expiry, changed browser, changed viewer and code scope all fail closed', async () => {
    const f = fixture();
    const { pending } = await f.service.request(f.input, f.identity);
    await assert.rejects(
      () =>
        f.service.verify({ ...pending, expiresAt: 0 }, { code: '123456' }, async () => f.identity),
      CheckoutRequestError,
    );
    await assert.rejects(
      () =>
        f.service.verify(pending, { code: '123456' }, async () => ({
          ...f.identity,
          browserId: 'browser-b',
        })),
      CheckoutRequestError,
    );
    await assert.rejects(
      () =>
        f.service.verify(pending, { code: '123456' }, async () => ({
          ...f.identity,
          viewerId: 'account-b',
        })),
      CheckoutRequestError,
    );
    assert.equal(f.counts().consumes, 0);
    await assert.rejects(
      () =>
        f.service.verify(
          { ...pending, reference: null },
          { code: '123456' },
          async () => f.identity,
        ),
      /incorrect or expired/,
    );
    let reads = 0;
    await assert.rejects(
      () =>
        f.service.verify(pending, { code: '123456' }, async () =>
          ++reads === 1 ? f.identity : { ...f.identity, viewerId: 'account-b' },
        ),
      /access changed/,
    );
  });
});

describe('tracking reader', () => {
  function row(index = 1): TrackingRow {
    return {
      id: `id-${index}`,
      orderToken: `token-${index}`,
      userId: 'owner-a',
      customerName: 'Saved buyer',
      customerEmail: 'buyer@example.test',
      djangoOrderIntentOrderId: `ORD-${index}`,
      djangoPaymentSaveCustomId: null,
      merchizeFulfillmentResponsePayload: null,
      fulfillmentAddressOverriddenAt: null,
      lastErrorCode: null,
      processingCompletedAt: new Date(),
      status: 'completed',
      createdAt: new Date('2026-10-01T00:00:00.000Z'),
      updatedAt: new Date('2026-10-02T00:00:00.000Z'),
      receiptLink: 'https://payment-receipts.codexchristi.shop/paypal/fixture.pdf',
      receiptFile: 'fixture',
      canonicalOrderSnapshot: null,
      canonicalOrderSnapshotVersion: null,
      canonicalOrderSnapshotHash: null,
      shippingSnapshot: { shipping_address_line_1: 'PRIVATE_STREET' },
      authorizePayload: null,
      capturePayload: {
        id: 'capture-1',
        status: 'COMPLETED',
        amount: { value: '35.00', currencyCode: 'USD' },
      },
    };
  }
  const email: TrackingScope = { kind: 'email', email: 'buyer@example.test', reference: null };

  test('verified email history includes completed purchases and exposes only customer fields', async () => {
    let query: TrackingQuery | undefined;
    const reader = createTrackingReader({
      rows: async (value) => {
        query = value;
        return [row()];
      },
      milestones: async () => new Map(),
    });
    const result = await reader.list(email);
    assert.equal(result.orders.length, 1);
    assert.equal(result.orders[0].customerName, 'Saved buyer');
    assert.equal(result.orders[0].reference, 'ORD-1');
    assert.equal(
      result.orders[0].paymentReceived,
      true,
      'completed capture remains received even when the saved payment chain needs review',
    );
    assert.equal(query!.take, TRACKING_PAGE_SIZE + 1);
    assert.deepEqual((query!.where.AND as Prisma.PaypalIntentWhereInput[])[0], {
      customerEmail: { equals: email.email, mode: 'insensitive' },
    });
    assert.doesNotMatch(
      JSON.stringify(result),
      /PRIVATE_STREET|receiptLink|receiptFile|userId|customerEmail|capturePayload|djangoPaymentSave/,
    );
    assert.equal(
      result.orders[0].postPurchaseStage,
      null,
      'internal completion is not proof of production',
    );
  });

  test('exact displayed/local references stay inside email scope and reject ambiguous matches', async () => {
    let query: TrackingQuery | undefined;
    let duplicate = false;
    const reader = createTrackingReader({
      rows: async (value) => {
        query = value;
        return duplicate ? [row(), { ...row(2), djangoOrderIntentOrderId: 'ORD-1' }] : [row()];
      },
      milestones: async () => new Map(),
    });
    assert.equal((await reader.list({ ...email, reference: 'ord-1' })).orders.length, 1);
    assert.equal(query!.take, 2);
    const scope = (query!.where.AND as Prisma.PaypalIntentWhereInput[])[0];
    assert.equal(JSON.stringify(scope).includes('customerEmail'), true);
    assert.equal(JSON.stringify(scope).includes('orderToken'), true);
    assert.equal(JSON.stringify(scope).includes('djangoOrderIntentOrderId'), true);
    duplicate = true;
    await assert.rejects(
      () => reader.list({ ...email, reference: 'ORD-1' }),
      /More than one order/,
    );
  });

  test('wrong owner/email/token and unpaid guest results never disclose a purchase', async () => {
    let value = row();
    const reader = createTrackingReader({
      rows: async () => [value],
      milestones: async () => new Map(),
    });
    await assert.rejects(
      () => reader.list({ kind: 'account', userId: 'owner-b' }),
      /access could not be verified/,
    );
    await assert.rejects(
      () => reader.list({ ...email, email: 'other@example.test' }),
      /access could not be verified/,
    );
    await assert.rejects(
      () => reader.detail(email, 'another-token'),
      /access could not be verified/,
    );
    value = { ...row(), capturePayload: { status: 'PENDING' } };
    assert.equal((await reader.list(email)).orders.length, 0);
    assert.equal(await reader.receipt(email, 'token-1'), null);
  });

  test('list reads remain bounded and cursor pagination cannot replace the owner/email condition', async () => {
    const queries: TrackingQuery[] = [];
    const reader = createTrackingReader({
      rows: async (query) => {
        queries.push(query);
        return Array.from({ length: TRACKING_PAGE_SIZE + 1 }, (_, i) => row(i + 1));
      },
      milestones: async () => new Map(),
    });
    const result = await reader.list(email);
    assert.equal(result.orders.length, TRACKING_PAGE_SIZE);
    assert.ok(result.nextCursor);
    await reader.list(email, result.nextCursor);
    assert.deepEqual((queries[1].where.AND as Prisma.PaypalIntentWhereInput[])[0], {
      customerEmail: { equals: email.email, mode: 'insensitive' },
    });
    assert.equal(queries[1].take, TRACKING_PAGE_SIZE + 1);
    await assert.rejects(() => reader.list(email, 'malformed'), /order page is invalid/);
    assert.equal(queries.length, 2, 'invalid cursor causes no database read');
  });

  test('refund and review states retain received payment/order facts without implying production', async () => {
    const value = {
      ...row(),
      status: 'refunded',
      djangoPaymentSaveCustomId: 'saved-payment',
      merchizeFulfillmentResponsePayload: {
        status: 201,
        success: true,
        data: { processing_status: 'completed' },
      },
    };
    const reader = createTrackingReader({
      rows: async () => [value],
      milestones: async (lookups) => {
        assert.deepEqual(lookups, []);
        return new Map();
      },
    });
    const {
      orders: [order],
    } = await reader.list(email);
    assert.equal(order.paymentReceived, true);
    assert.equal(order.orderReceived, true);
    assert.equal(order.status, 'Refund recorded');
    assert.equal(order.postPurchaseStage, null);
    assert.deepEqual(order.packages, []);
  });
});

describe('tracking saved milestones', () => {
  const checkedAt = new Date('2026-11-24T10:00:00.000Z');
  const lookup = (index = 1) => ({
    orderToken: `token-${index}`,
    djangoPaymentSaveCustomId: `saved-${index}`,
    addressChangedAt: null,
  });
  function row(index = 1): TrackingSavedRow {
    return {
      ...lookup(index),
      merchizeExternalOrderNumber: `ORD-${index}`,
      merchizeIdentifier: `supplier-${index}`,
      merchizeOrderCode: `CODE-${index}`,
      merchizeProgressPayload: null,
      merchizeTrackingPayload: {
        success: true,
        data: {
          external_number: `ORD-${index}`,
          packages: [
            {
              id: `package-${index}`,
              carrier_name: 'USPS',
              shipment_status: 'in_transit',
              tracking_number: `TRACK-${index}`,
              tracking_url: 'https://tools.usps.com/go/TrackConfirmAction',
              recipient_email: 'private@example.test',
            },
          ],
        },
      },
      deliveryStatus: null,
      lastProgressSyncAt: checkedAt,
      pushVerifiedAt: checkedAt,
      duplicateDetectedAt: null,
      productionGateStatus: 'push_verified',
      addressReviewStatus: 'ready',
      lastReadinessCheckAt: checkedAt,
      merchizeProductionReadinessPayload: {
        addressReadbackStatus: 'matched',
        providerPushState: 'pending',
      },
      heldAt: null,
      lastLookupAt: checkedAt,
    };
  }

  test('one bounded saved read correlates both references and projects safe package fields', async (t) => {
    t.mock.method(globalThis, 'fetch', async () =>
      assert.fail('Saved tracking reads cannot call a provider'),
    );
    let calls = 0;
    const read = createTrackingMilestoneReader({
      configured: () => true,
      rows: async (query) => {
        calls++;
        assert.deepEqual(query.where.OR, [
          { orderToken: 'token-1', djangoPaymentSaveCustomId: 'saved-1' },
          { orderToken: 'token-2', djangoPaymentSaveCustomId: 'saved-2' },
        ]);
        assert.equal(query.take, 5);
        return [row(), { ...row(2), djangoPaymentSaveCustomId: 'unrelated-save' }, row(3)];
      },
    });
    const result = await read([lookup(), lookup(2)]);
    assert.equal(calls, 1);
    assert.deepEqual([...result.keys()], ['token-1']);
    const saved = result.get('token-1')!;
    assert.equal(saved.stage, 'sent_for_preparation');
    assert.deepEqual(saved.milestones, []);
    assert.equal(saved.checkedAt, checkedAt);
    assert.deepEqual(saved.packages, [
      {
        carrier: 'USPS',
        status: 'On the way',
        trackingNumber: 'TRACK-1',
        trackingUrl: 'https://tools.usps.com/go/TrackConfirmAction',
      },
    ]);
    assert.doesNotMatch(
      JSON.stringify(saved),
      /private@example|supplier-1|package-1|recipient_email/,
    );
  });

  test('saved standalone progress excludes supplier milestones and private fields', async () => {
    const savedRow = row();
    savedRow.merchizeProgressPayload = {
      success: true,
      data: [
        {
          code: savedRow.merchizeOrderCode,
          external_number: savedRow.merchizeExternalOrderNumber,
          identifier: savedRow.merchizeIdentifier,
          supplier_country: 'PRIVATE',
          order_progress: [
            ...['order_imported', 'fulfillment_cost_paid', 'pushed_order', 'in_production'].map(
              (event) => ({ event, status: 'done', actual: checkedAt.toISOString() }),
            ),
            { event: 'shipment_started', status: 'pending', expected: checkedAt.toISOString() },
          ],
        },
      ],
    };
    const read = createTrackingMilestoneReader({
      configured: () => true,
      rows: async () => [savedRow],
    });
    const saved = (await read([lookup()])).get('token-1')!;
    assert.deepEqual(saved.milestones, [{ label: 'In production', at: checkedAt.toISOString() }]);
    assert.doesNotMatch(JSON.stringify(saved), /PRIVATE|supplier|imported|cost paid/i);
  });

  test('unreleased, canceled and duplicate records cannot publish package tracking', async () => {
    const rows = [
      { ...row(1), pushVerifiedAt: null, productionGateStatus: 'push_disabled' },
      { ...row(2), deliveryStatus: 'cancelled' },
      { ...row(3), duplicateDetectedAt: checkedAt },
    ];
    const read = createTrackingMilestoneReader({ configured: () => true, rows: async () => rows });
    const result = await read([lookup(1), lookup(2), lookup(3)]);
    assert.equal(result.get('token-1')?.stage, 'order_received');
    assert.deepEqual(result.get('token-1')?.packages, []);
    assert.equal(result.get('token-2')?.stage, 'fulfillment_canceled');
    assert.deepEqual(result.get('token-2')?.packages, []);
    assert.equal(result.has('token-3'), false);
  });

  test('duplicate rows and possible truncation fail closed', async () => {
    let rows = [row(), row()];
    const read = createTrackingMilestoneReader({ configured: () => true, rows: async () => rows });
    assert.equal((await read([lookup()])).size, 0);
    rows = [row(), row(2), row(3)];
    assert.equal((await read([lookup()])).size, 0);
  });

  test('empty, excessive or conflicting lookups never query saved data', async () => {
    const read = createTrackingMilestoneReader({
      configured: () => true,
      rows: async () => assert.fail('Invalid lookup batches must not query'),
    });
    for (const lookups of [
      [],
      Array.from({ length: 21 }, (_, i) => lookup(i)),
      [lookup(), lookup()],
    ])
      assert.equal((await read(lookups)).size, 0);
  });

  test('missing configuration or a read failure leaves payment details independent', async () => {
    const unconfigured = createTrackingMilestoneReader({
      configured: () => false,
      rows: async () => assert.fail('No configured store means no query'),
    });
    assert.equal((await unconfigured([lookup()])).size, 0);
    const unavailable = createTrackingMilestoneReader({
      configured: () => true,
      rows: async () => {
        throw new Error('Offline fixture read failure');
      },
    });
    assert.equal((await unavailable([lookup()])).size, 0);
  });

  test('mismatched package references and unsafe carrier URLs do not escape the saved projection', async () => {
    const wrong = { ...row(), merchizeExternalOrderNumber: 'another-order' };
    const readWrong = createTrackingMilestoneReader({
      configured: () => true,
      rows: async () => [wrong],
    });
    assert.deepEqual((await readWrong([lookup()])).get('token-1')?.packages, []);
    const unsafe = row();
    unsafe.merchizeTrackingPayload = {
      success: true,
      data: {
        external_number: 'ORD-1',
        packages: [
          {
            id: 'package',
            shipment_status: 'in_transit',
            tracking_number: 'TRACK',
            tracking_url: 'https://outside.example.test/private',
          },
        ],
      },
    };
    const readUnsafe = createTrackingMilestoneReader({
      configured: () => true,
      rows: async () => [unsafe],
    });
    assert.equal((await readUnsafe([lookup()])).get('token-1')?.packages[0].trackingUrl, null);
  });
});

describe('tracking server', () => {
  function fixture(t: TestContext) {
    const previous = process.env.SESSION_SECRET;
    process.env.SESSION_SECRET = 'offline-order-tracking-route-secret-at-least-32-bytes';
    t.after(() => {
      if (previous === undefined) delete process.env.SESSION_SECRET;
      else process.env.SESSION_SECRET = previous;
    });
    t.mock.method(globalThis, 'fetch', async () =>
      assert.fail('No live network is allowed in tracking route checks'),
    );
    const jar = new Map<string, string>();
    let viewer: string | null = null;
    let active = false;
    let challengeScope = '';
    let afterRead: (() => void) | undefined;
    const calls = { reads: 0, sends: 0, consumes: 0, signs: 0, scopes: [] as TrackingScope[] };
    const first: TrackingOrder = {
      orderToken: 'token-1',
      reference: 'ORD-1',
      createdAt: '2026-10-01T00:00:00.000Z',
      displayDate: '2026-10-01T00:00:00.000Z',
      dateLabel: 'Paid',
      status: 'Payment received',
      needsReview: false,
      refunded: false,
      paidAmount: 'US$35.00',
      expectedAmount: null,
      shippingAmount: null,
      receiptAvailable: true,
      detailsAvailable: false,
      detailsSource: 'unavailable',
      lines: [],
      customerName: 'Saved buyer',
      updatedAt: '2026-10-02T00:00:00.000Z',
      paymentReceived: true,
      orderReceived: false,
      postPurchaseStage: null,
      fulfillmentCheckedAt: null,
      fulfillmentOnHold: false,
      milestones: [],
      packages: [],
    };
    const second = { ...first, orderToken: 'token-2', reference: 'ORD-2' };
    function orders(scope: TrackingScope) {
      if (scope.kind === 'account')
        return scope.userId === 'account-a'
          ? [first]
          : scope.userId === 'account-b'
            ? [second]
            : [];
      return scope.email === 'buyer@example.test' &&
        (!scope.reference || scope.reference === 'ORD-1')
        ? [first]
        : [];
    }
    function read(scope: TrackingScope) {
      calls.reads++;
      calls.scopes.push(scope);
      afterRead?.();
      return orders(scope);
    }
    const challenges = createTrackingChallenges({
      reserve: async (_email, scope) => {
        active = true;
        challengeScope = scope!;
        return {
          otp: '123456',
          expiresAt: new Date(Date.now() + 60000),
          cooldown: 60,
          hasActiveChallenge: true,
        };
      },
      consume: async (_email, code, scope) => {
        calls.consumes++;
        if (!active || code !== '123456' || scope !== challengeScope) return 'invalid';
        active = false;
        return 'verified';
      },
      send: async () => {
        calls.sends++;
      },
    });
    const api = createTrackingHandlers({
      session: async () => ({
        isAuthenticated: Boolean(viewer),
        user_id: viewer,
        expiresAt: Date.now() + 60000,
      }),
      store: async () => ({
        get: (name) => (jar.has(name) ? { value: jar.get(name)! } : undefined),
      }),
      challenges,
      allow: () => true,
      reader: {
        list: async (scope) => ({ orders: read(scope), nextCursor: null }),
        detail: async (scope, token) =>
          read(scope).find((order) => order.orderToken === token) ?? null,
        receipt: async (scope, token) =>
          read(scope).some((order) => order.orderToken === token)
            ? {
                orderToken: token,
                receiptLink: 'https://payment-receipts.codexchristi.shop/paypal/private.pdf',
                receiptFile: 'private',
              }
            : null,
      },
      signReceipt: async () => {
        calls.signs++;
        return 'https://receipt-storage.example.test/private.pdf?signed=fixture';
      },
    });
    const req = (path = '', method = 'GET', body?: unknown, origin = 'http://localhost:3001') =>
      new Request(`http://localhost:3001/next-api/shop/order-tracking${path}`, {
        method,
        headers: { origin, 'content-type': 'application/json', 'x-forwarded-proto': 'http' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    function apply(response: NextResponse) {
      for (const cookie of response.cookies.getAll()) {
        if (cookie.maxAge === 0) jar.delete(cookie.name);
        else jar.set(cookie.name, cookie.value);
      }
    }
    async function verify(reference: string | null = 'ORD-1') {
      const response = await api.requestTracking(
        req('/request', 'POST', { email: 'buyer@example.test', reference }),
      );
      assert.equal(response.status, 200);
      apply(response);
      const verified = await api.verifyTracking(req('/verify', 'POST', { code: '123456' }));
      assert.equal(verified.status, 200);
      apply(verified);
      return verified;
    }
    return {
      api,
      req,
      apply,
      verify,
      jar,
      calls,
      setViewer: (value: string | null) => {
        viewer = value;
      },
      afterRead: (value: () => void) => {
        afterRead = value;
      },
    };
  }

  test('tracking route discloses no purchases before verification and rejects foreign mutations', async (t) => {
    const f = fixture(t);
    const response = await f.api.listTracking(f.req());
    assert.deepEqual(await response.json(), {
      ok: true,
      access: 'none',
      viewerKey: 'anonymous',
      expiresAt: null,
      email: null,
      orders: [],
      nextCursor: null,
    });
    assert.equal(f.calls.reads, 0);
    for (const mutation of [f.api.requestTracking, f.api.verifyTracking]) {
      const denied = await mutation(
        f.req(
          '/request',
          'POST',
          { email: 'buyer@example.test', code: '123456' },
          'https://foreign.example.test',
        ),
      );
      assert.equal(denied.status, 403);
    }
    assert.equal(
      (await f.api.clearTracking(f.req('', 'DELETE', undefined, 'https://foreign.example.test')))
        .status,
      403,
    );
    assert.equal(f.calls.reads + f.calls.sends + f.calls.consumes, 0);
  });

  test('request/verify/list/detail/receipt wiring uses a bounded read-only grant with private cookies', async (t) => {
    const f = fixture(t);
    const started = await f.api.requestTracking(
      f.req('/request', 'POST', { email: 'buyer@example.test', reference: 'ORD-1' }),
    );
    assert.equal(started.status, 200);
    assert.equal(f.calls.reads, 0);
    assert.equal(f.calls.sends, 1);
    assert.doesNotMatch(
      JSON.stringify(await started.json()),
      /orders|receipt|customerName|capture|orderToken/,
    );
    const cookie = started.cookies.get(TRACKING_PENDING_COOKIE)!;
    assert.equal(cookie.httpOnly, true);
    assert.equal(cookie.sameSite, 'lax');
    assert.equal(cookie.path, '/');
    f.apply(started);
    assert.equal(
      (await f.api.verifyTracking(f.req('/verify', 'POST', { code: '000000' }))).status,
      400,
    );
    assert.equal(f.calls.reads, 0);
    const verified = await f.api.verifyTracking(
      f.req('/verify', 'POST', { code: '123456', reference: null, email: 'other@example.test' }),
    );
    assert.equal(verified.status, 200);
    f.apply(verified);
    assert.equal(verified.cookies.get(TRACKING_ACCESS_COOKIE)?.maxAge, 1800);
    const payload = await verified.json();
    assert.equal(payload.access, 'email');
    assert.equal(payload.orders.length, 1);
    assert.ok(payload.expiresAt > Date.now());
    assert.equal(f.calls.scopes.at(-1)?.kind, 'email');
    assert.deepEqual(f.calls.scopes.at(-1), {
      kind: 'email',
      email: 'buyer@example.test',
      reference: 'ORD-1',
    });
    for (const response of [verified, await f.api.listTracking(f.req())]) {
      assert.match(response.headers.get('cache-control')!, /private, no-store/);
      assert.equal(response.headers.get('vary'), 'Cookie');
    }
    const context = { params: Promise.resolve({ orderToken: 'token-1' }) };
    const detail = await f.api.detailTracking(f.req('/token-1'), context);
    assert.equal(detail.status, 200);
    assert.equal((await detail.json()).order.orderToken, 'token-1');
    const receipt = await f.api.receiptTracking(f.req('/token-1/receipt'), context);
    assert.equal(receipt.status, 307);
    assert.equal(f.calls.signs, 1);
    assert.match(receipt.headers.get('location')!, /^https:\/\/receipt-storage\.example\.test/);
    assert.equal(f.calls.sends, 1, 'GETs never send codes');
    assert.equal(f.calls.consumes, 2, 'GETs never consume verification codes');
  });

  test('missing-reference verification grants full paid email history rather than one-order access', async (t) => {
    const f = fixture(t);
    await f.verify(null);
    assert.deepEqual(f.calls.scopes.at(-1), {
      kind: 'email',
      email: 'buyer@example.test',
      reference: null,
    });
    f.jar.delete(CHECKOUT_BROWSER_COOKIE);
    const reads = f.calls.reads;
    assert.equal((await (await f.api.listTracking(f.req())).json()).access, 'none');
    assert.equal(f.calls.reads, reads, 'missing logout nonce rejects access before reading');
  });

  test('account override applies equally to list, details and receipts and stale guest access does not follow a switch', async (t) => {
    const f = fixture(t);
    f.setViewer('account-a');
    await f.verify();
    const access = await f.api.listTracking(f.req('?access=account'));
    assert.equal((await access.json()).access, 'account');
    const context = { params: Promise.resolve({ orderToken: 'token-1' }) };
    assert.equal(
      (await f.api.detailTracking(f.req('/token-1?access=account'), context)).status,
      200,
    );
    assert.equal(
      (await f.api.receiptTracking(f.req('/token-1/receipt?access=account'), context)).status,
      307,
    );
    assert.deepEqual(f.calls.scopes.at(-1), { kind: 'account', userId: 'account-a' });
    f.setViewer('account-b');
    const switched = await (await f.api.listTracking(f.req())).json();
    assert.equal(switched.access, 'account');
    assert.equal(switched.orders[0].orderToken, 'token-2');
    assert.equal((await f.api.detailTracking(f.req('/token-1'), context)).status, 404);
  });

  test('an account change during a read fences the response; clear removes tracking access only', async (t) => {
    const f = fixture(t);
    f.setViewer('account-a');
    f.afterRead(() => f.setViewer('account-b'));
    assert.equal((await f.api.listTracking(f.req('?access=account'))).status, 403);
    const clear = await f.api.clearTracking(f.req('', 'DELETE'));
    assert.equal(clear.status, 200);
    assert.deepEqual(
      clear.cookies
        .getAll()
        .map((cookie) => cookie.name)
        .sort(),
      [TRACKING_ACCESS_COOKIE, TRACKING_PENDING_COOKIE].sort(),
    );
    assert.ok(clear.cookies.getAll().every((cookie) => cookie.maxAge === 0));
  });
});
