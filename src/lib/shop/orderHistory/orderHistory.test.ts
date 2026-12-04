import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import test, { describe } from 'node:test';
import { PutObjectCommand } from '@aws-sdk/client-s3';
import {
  workAsyncStorage,
  type WorkStore,
} from 'next/dist/server/app-render/work-async-storage.external';
import { workUnitAsyncStorage } from 'next/dist/server/app-render/work-unit-async-storage.external';
import { createRequestStoreForAPI } from 'next/dist/server/async-storage/request-store';
import { NextRequest } from 'next/server';
import { uploadPaymentReceiptToR2 } from '@/actions/shop/checkout/transactions/uploadPaymentReceipt';
import { GET as receipt } from '@/app/api/shop/account/orders/[orderToken]/receipt/route';
import { POST as tracking } from '@/app/api/shop/account/orders/[orderToken]/tracking/route';
import { GET as checkoutReceipt } from '@/app/api/shop/orders/[orderToken]/receipt/route';
import { accountViewState } from '@/lib/auth/account-view-state';
import type { AuthSessionState } from '@/lib/auth/session-snapshot';
import { r2 } from '@/lib/cloudflare/r2';
import {
  snapshotCheckedAt,
  shipmentSummary,
  scopeSingleOrderTracking,
  matchingShipmentRecords,
  trackingLink,
  stampShipmentSnapshot,
} from '@/lib/merchizeFulfillmentOps/customerTracking';
import { refreshCustomerTracking } from '@/lib/merchizeFulfillmentOps/refreshCustomerTracking';
import { syncMerchizeFulfillmentOperationalSnapshots } from '@/lib/merchizeFulfillmentOps/syncMerchizeFulfillmentOperationalSnapshots';
import { finalizeCanonicalOrderSnapshot } from '@/lib/paypal/orderSnapshot/canonicalize';
import type {
  Prisma,
  PrismaClient,
} from '@/lib/prisma/shop/paypal/txLedger/generated/paypalTxLedger/client';
import { buildAuthSessionCookies } from '@/lib/session/session-cookies';
import {
  createCheckoutGrant,
  checkoutGrantCookieName,
  sealCheckoutValue,
} from '@/lib/shop/checkout/checkoutProof';
import { readCustomerFulfillmentMilestones } from '@/lib/shop/checkout/readCustomerFulfillmentMilestone';
import { CheckoutRequestError } from '@/lib/shop/checkout/serverRequest';
import { getShopSiteUrl } from '@/lib/siteBaseUrls';
import { projectDeliveryTimeline } from './deliveryTimeline';
import { createGuestOrderLinker } from './guestLink';
import {
  toHistoryOrder,
  historyImageUrl,
  historyMoney,
  HISTORY_PAGE_SIZE,
  type HistoryListLedgerRow,
} from './model';
import {
  createAccountOrderReader,
  AccountHistoryAccessError,
  InvalidHistoryQueryError,
} from './reader';
import { receiptObjectKey, receiptDownloadPath, receiptDownloadFilename } from './receiptReference';
import { canSupportReadReceipt, signReceiptDownload } from './receiptStorage';
import { accountOrders } from './server';

describe('delivery timeline', () => {
  const at = '2026-11-14T10:03:00.000Z';
  const now = new Date('2026-11-15T10:03:00.000Z');
  const estimate = '2026-11-16T10:03:00.000Z';
  const first = {
    id: 'fixture-package',
    providerPackageName: 'RB-FIXTURE-F1',
    carrier: 'USPS',
    trackingNumber: 'fixture-number',
    trackingUrl: 'https://tools.usps.com/tracking/fixture',
    status: 'Shipping label created',
    delivered: false,
  };
  const second = {
    ...first,
    id: 'fixture-package-2',
    providerPackageName: 'RB-FIXTURE-F2',
    status: 'On the way',
  };
  const steps = [
    { event: 'shipment_started', status: 'pending', expected: estimate, actual: at },
    { event: 'delivered', status: 'pending', expected: estimate },
  ];
  const progress = {
    external_number: 'ORD-FIXTURE',
    code: 'RB-FIXTURE',
    identifier: 'fixture-store',
    order_progress: [
      { event: 'pushed_order', status: 'done', actual: at },
      { event: 'order_imported', status: 'done', actual: at },
      { event: 'in_production', status: 'done', actual: at },
      ...steps,
      { event: 'fulfillment_cost_paid', status: 'done', actual: at, value: 'PRIVATE' },
    ],
    package_progresses: [
      { name: first.providerPackageName, progress: steps },
      { name: second.providerPackageName, progress: steps },
    ],
  };
  const input = {
    merchizeExternalOrderNumber: 'ORD-FIXTURE',
    merchizeOrderCode: 'RB-FIXTURE',
    merchizeIdentifier: 'fixture-store',
    merchizeProgressPayload: { success: true, data: [progress] },
  };
  const state = { releaseVerified: true, delivered: false, onHold: false };

  test('confirmed order milestones and matched estimates keep labels separate from shipping', () => {
    const result = projectDeliveryTimeline(input, [first, second], state, now);
    assert.deepEqual(result.milestones, [{ label: 'In production', at }]);
    assert.equal(result.packages[0].status, 'Shipping label created');
    assert.equal(result.packages[0].estimatedShipmentAt, estimate);
    assert.equal(result.packages[1].estimatedShipmentAt, null, 'carrier already has this package');
    assert.equal(result.packages[1].estimatedDeliveryAt, estimate);
    assert.doesNotMatch(JSON.stringify(result), /PRIVATE|RB-FIXTURE|fulfillment_cost/);
  });

  test('import, push, and supplier payment alone do not start the buyer timeline', () => {
    const row = {
      ...input,
      merchizeProgressPayload: {
        success: true,
        data: [
          {
            ...progress,
            order_progress: progress.order_progress.filter(
              (step) => step.event !== 'in_production',
            ),
          },
        ],
      },
    };
    assert.deepEqual(projectDeliveryTimeline(row, [], state, now).milestones, []);
  });

  test('held, stale, duplicate and wrong-order estimates do not reach the buyer', () => {
    const project = (payload: unknown, options = state, checkedAt = now) =>
      projectDeliveryTimeline(
        { ...input, merchizeProgressPayload: payload },
        [first],
        options,
        checkedAt,
      );
    for (const result of [
      project(input.merchizeProgressPayload, { ...state, onHold: true }),
      project(input.merchizeProgressPayload, { ...state, releaseVerified: false }),
      project(input.merchizeProgressPayload, state, new Date(estimate)),
      project({ success: true, data: [{ ...progress, identifier: 'OTHER' }] }),
      project({
        success: true,
        data: [
          {
            ...progress,
            package_progresses: [progress.package_progresses[0], progress.package_progresses[0]],
          },
        ],
      }),
    ]) {
      assert.equal(result.packages[0].estimatedShipmentAt, null);
      assert.equal(result.packages[0].estimatedDeliveryAt, null);
    }
    const withDuplicate = projectDeliveryTimeline(
      input,
      [first, { ...first, id: 'another' }, second],
      state,
      now,
    );
    assert.deepEqual(
      withDuplicate.packages.map((pack) => [pack.estimatedShipmentAt, pack.estimatedDeliveryAt]),
      [
        [null, null],
        [null, null],
        [null, estimate],
      ],
    );
  });

  test('an order delivery date requires completed progress and all-packages delivery evidence', () => {
    const row = {
      ...input,
      merchizeProgressPayload: {
        success: true,
        data: [
          {
            ...progress,
            order_progress: [{ event: 'delivered', status: 'done', actual: at }],
          },
        ],
      },
    };
    assert.deepEqual(projectDeliveryTimeline(row, [first], state, now).milestones, []);
    assert.deepEqual(
      projectDeliveryTimeline(
        row,
        [{ ...first, delivered: true }],
        { ...state, delivered: true },
        now,
      ).milestones,
      [{ at, label: 'Order delivered' }],
    );
  });
});

describe('guest link', () => {
  let sequence = 0;
  function fixture({ sendFails = false, claimLost = false } = {}) {
    const originalOwner = `owner-${++sequence}`;
    let owner: string | null = originalOwner;
    let linked: string | null = null;
    let scope = '';
    let reads = 0;
    let writes = 0;
    let sent = 0;
    let invalidCapture = false;
    let foreign = false;
    let active = false;
    const link = createGuestOrderLinker({
      session: async () => ({
        isAuthenticated: Boolean(owner),
        user_id: owner,
        expiresAt: Date.now() + 60000,
      }),
      reserve: async (_email, value) => {
        active = true;
        scope = value!;
        return { otp: '123456', expiresAt: new Date(), cooldown: 60, hasActiveChallenge: true };
      },
      consume: async (_email, code, value) => {
        if (!active || value !== scope || code !== '123456') return 'invalid';
        active = false;
        return 'verified';
      },
      send: async () => {
        sent++;
        if (sendFails) throw new Error('Mail unavailable');
      },
      find: async () => {
        reads++;
        return [
          {
            orderToken: 'token-1',
            customerEmail: 'guest@example.test',
            userId: foreign ? 'another-owner' : linked,
            capturePayload: {
              id: 'capture',
              status: invalidCapture ? 'PENDING' : 'COMPLETED',
              amount: { value: '35.00', currencyCode: 'USD' },
            },
          },
        ];
      },
      claim: async (_token, _email, user) => {
        writes++;
        if (linked || claimLost) return 0;
        linked = user;
        return 1;
      },
    });
    const input = { email: 'Guest@example.test', reference: 'ORD-1' };
    return {
      link,
      input,
      originalOwner,
      expire: () => {
        active = false;
      },
      setOwner: (value: string | null) => {
        owner = value;
      },
      setForeign: () => {
        foreign = true;
      },
      setUnpaid: () => {
        invalidCapture = true;
      },
      counts: () => ({ reads, writes, sent, linked }),
    };
  }

  test('guest linking sends a scoped code without looking up purchases, then claims only after proof', async () => {
    const f = fixture();
    await f.link({ ...f.input, action: 'start' });
    assert.deepEqual(f.counts(), { reads: 0, writes: 0, sent: 1, linked: null });
    await assert.rejects(
      () => f.link({ ...f.input, action: 'verify', code: '000000' }),
      CheckoutRequestError,
    );
    assert.equal(f.counts().reads, 0);
    const result = await f.link({ ...f.input, action: 'verify', code: '123456' });
    assert.equal(result.orderToken, 'token-1');
    assert.equal(f.counts().linked, f.originalOwner);
    assert.equal(f.counts().writes, 1);
    await assert.rejects(
      () => f.link({ ...f.input, action: 'verify', code: '123456' }),
      CheckoutRequestError,
    );
    assert.equal(f.counts().writes, 1, 'Consumed proof cannot be replayed');
  });

  test('expired or undelivered codes never read or claim orders', async () => {
    const expired = fixture();
    await expired.link({ ...expired.input, action: 'start' });
    expired.expire();
    await assert.rejects(
      () => expired.link({ ...expired.input, action: 'verify', code: '123456' }),
      CheckoutRequestError,
    );
    assert.equal(expired.counts().reads, 0);
    const unsent = fixture({ sendFails: true });
    await assert.rejects(
      () => unsent.link({ ...unsent.input, action: 'start' }),
      /Mail unavailable/u,
    );
    await assert.rejects(
      () => unsent.link({ ...unsent.input, action: 'verify', code: '123456' }),
      CheckoutRequestError,
    );
    assert.equal(unsent.counts().reads, 0);
  });

  test('a competing ownership claim cannot be overwritten', async () => {
    const f = fixture({ claimLost: true });
    await f.link({ ...f.input, action: 'start' });
    await assert.rejects(
      () => f.link({ ...f.input, action: 'verify', code: '123456' }),
      (error: unknown) => error instanceof CheckoutRequestError && error.status === 409,
    );
    assert.equal(f.counts().linked, null);
  });

  test('codes cannot cross account, email, reference or purpose boundaries', async () => {
    for (const change of ['account', 'email', 'reference', 'anonymous'] as const) {
      const f = fixture();
      await f.link({ ...f.input, action: 'start' });
      if (change === 'account') f.setOwner('owner-b');
      if (change === 'anonymous') f.setOwner(null);
      await assert.rejects(
        () =>
          f.link({
            ...f.input,
            ...(change === 'email' ? { email: 'other@example.test' } : {}),
            ...(change === 'reference' ? { reference: 'ORD-2' } : {}),
            action: 'verify',
            code: '123456',
          }),
        CheckoutRequestError,
      );
      assert.equal(f.counts().writes, 0);
    }
  });

  test('even a verified email cannot claim foreign or unconfirmed purchases', async () => {
    for (const foreign of [true, false]) {
      const f = fixture();
      if (foreign) f.setForeign();
      else f.setUnpaid();
      // Different owners avoid sharing the normal send throttle between these independent cases.
      f.setOwner(`case-${foreign}`);
      await f.link({ ...f.input, action: 'start' });
      await assert.rejects(
        () => f.link({ ...f.input, action: 'verify', code: '123456' }),
        CheckoutRequestError,
      );
      assert.equal(f.counts().writes, 0);
    }
  });

  test('the current account cannot substitute a new email for the original checkout email', async () => {
    const f = fixture();
    const newEmail = { ...f.input, email: 'new-profile-email@example.test' };
    await f.link({ ...newEmail, action: 'start' });
    await assert.rejects(
      () => f.link({ ...newEmail, action: 'verify', code: '123456' }),
      CheckoutRequestError,
    );
    assert.equal(f.counts().writes, 0);
    await f.link({ ...f.input, action: 'start' });
    await f.link({ ...f.input, action: 'verify', code: '123456' });
    assert.equal(f.counts().linked, f.originalOwner);
  });
});

describe('order history', () => {
  function row(index = 1, owner = 'owner-a'): HistoryListLedgerRow {
    const snapshot = finalizeCanonicalOrderSnapshot({
      version: 'shop-alpha-order-v1',
      hashAlgorithm: 'sha256',
      createdAt: '2026-10-01T00:00:00.000Z',
      destination: { countryIso3: 'USA', region: null },
      currency: 'USD',
      lines: [
        {
          lineId: 'product:variant',
          productId: 'product',
          variantId: 'variant',
          supplierProductId: 'supplier-product',
          supplierVariantId: 'supplier-variant',
          sku: 'SKU',
          sellerSku: null,
          title: 'Purchased shirt',
          selectedOptions: [{ name: 'Size', value: 'M' }],
          imageUrl: 'https://d2dytk4tvgwhb4.cloudfront.net/store/front.jpg',
          quantity: 1,
          unitAmount: { currency: 'USD', value: '30.00' },
          lineAmount: { currency: 'USD', value: '30.00' },
          shippingAllocation: { currency: 'USD', value: '5.00' },
        },
      ],
      subtotal: { currency: 'USD', value: '30.00' },
      shipping: { currency: 'USD', value: '5.00' },
      total: { currency: 'USD', value: '35.00' },
    });
    return {
      id: `id-${String(index).padStart(3, '0')}`,
      orderToken: `token-${index}`,
      userId: owner,
      djangoOrderIntentOrderId: `ORD-${index}`,
      djangoPaymentSaveCustomId: null,
      merchizeFulfillmentResponsePayload: null,
      fulfillmentAddressOverriddenAt: null,
      lastErrorCode: null,
      processingCompletedAt: null,
      status: 'completed',
      createdAt: new Date('2026-10-01T00:00:00.000Z'),
      receiptLink: 'https://payment-receipts.codexchristi.shop/paypal/invoice.pdf',
      receiptFile: 'invoice',
      canonicalOrderSnapshot: snapshot as unknown as Prisma.JsonValue,
      canonicalOrderSnapshotHash: snapshot.hash,
      canonicalOrderSnapshotVersion: snapshot.version,
      shippingSnapshot: null,
      authorizePayload: { amount: { value: '35.00', currencyCode: 'USD' } },
      capturePayload: {
        id: 'capture-1',
        status: 'COMPLETED',
        amount: { value: '35.00', currencyCode: 'USD' },
      },
    };
  }

  const session = (): AuthSessionState => ({
    isAuthenticated: true,
    user_id: 'owner-a',
    expiresAt: Date.now() + 60_000,
  });

  function linkedRow(): HistoryListLedgerRow {
    return {
      ...row(),
      djangoPaymentSaveCustomId: 'saved-payment',
      merchizeFulfillmentResponsePayload: {
        status: 201,
        success: true,
        data: { processing_status: 'completed' },
      },
    };
  }

  test('history uses sealed purchased details and never treats post-processing completion as delivery', () => {
    const order = toHistoryOrder(row());
    assert.equal(order.status, 'Order confirmed');
    assert.equal(order.needsReview, false);
    assert.equal(order.paidAmount, '$35.00');
    assert.equal(order.lines[0].title, 'Purchased shirt');
    assert.equal(order.lines[0].options, 'Size: M');
    assert.equal(order.expectedAmount, '$35.00');
    assert.doesNotMatch(
      JSON.stringify(order),
      /authorizePayload|capturePayload|userId|receiptLink|supplier-product/,
    );
  });

  test('actual capture discrepancies remain visible without changing the expected order total', () => {
    const value = row();
    value.status = 'error';
    value.capturePayload = {
      id: 'capture',
      status: 'COMPLETED',
      amount: { value: '0.01', currencyCode: 'USD' },
    };
    const order = toHistoryOrder(value);
    assert.equal(order.paidAmount, '$0.01');
    assert.equal(order.expectedAmount, '$35.00');
    assert.equal(order.status, 'Needs review');
  });

  test('legacy, malformed, missing and refunded purchases are retained without fabricated details', () => {
    for (const canonicalOrderSnapshot of [null, { invalid: true }]) {
      const order = toHistoryOrder({ ...row(), canonicalOrderSnapshot });
      assert.equal(order.detailsAvailable, false);
      assert.deepEqual(order.lines, []);
      assert.equal(order.paidAmount, '$35.00');
    }
    const noCapture = toHistoryOrder({ ...row(), capturePayload: null });
    assert.equal(noCapture.paidAmount, null);
    assert.equal(noCapture.needsReview, true);
    assert.equal(toHistoryOrder({ ...row(), status: 'refunded' }).status, 'Refund recorded');
    assert.equal(toHistoryOrder({ ...row(), status: 'fulfillment_failed' }).status, 'Needs review');
  });

  test('saved asset links are allowlisted and historical money preserves zero-digit currencies', () => {
    for (const url of [
      'javascript:alert(1)',
      'https://other.example/paypal/invoice.pdf',
      'https://payment-receipts.codexchristi.shop.evil.example/paypal/a',
      'https://user@payment-receipts.codexchristi.shop/paypal/a',
    ])
      assert.equal(receiptObjectKey({ orderToken: 'token-1', receiptLink: url }), null);
    assert.equal(historyImageUrl('https://unknown.example/image.png'), null);
    assert.equal(historyImageUrl('/media/img/product.jpg'), '/media/img/product.jpg');
    assert.equal(historyImageUrl('/media/../api/private'), null);
    assert.equal(historyMoney('2900', 'JPY'), '¥2,900');
    assert.equal(historyMoney('NaN', 'USD'), null);
    assert.equal(historyMoney('-5', 'USD'), null);
  });

  test('list, detail and receipt reject anonymous or expired sessions before touching storage', async () => {
    for (const auth of [
      { isAuthenticated: false, user_id: null },
      { ...session(), expiresAt: 1 },
    ]) {
      const reader = createAccountOrderReader({
        session: async () => auth,
        list: async () => assert.fail('No unauthenticated database access'),
        detail: async () => assert.fail('No unauthenticated database access'),
        milestones: async () => assert.fail('No unauthenticated fulfillment access'),
        fulfillment: async () => assert.fail('No unauthenticated shipment access'),
      });
      await assert.rejects(reader.list(), AccountHistoryAccessError);
      await assert.rejects(reader.detail('token-1'), AccountHistoryAccessError);
      await assert.rejects(reader.receipt('token-1'), AccountHistoryAccessError);
    }
  });

  test('pagination stays owner-scoped and bounded, including equal timestamps and a forged cursor', async () => {
    let queries: Parameters<Parameters<typeof createAccountOrderReader>[0]['list']>[0][] = [];
    const values = Array.from({ length: HISTORY_PAGE_SIZE + 1 }, (_, i) => row(100 - i));
    const reader = createAccountOrderReader({
      session: async () => session(),
      list: async (query) => {
        queries.push(query);
        return values;
      },
      detail: async () => null,
      milestones: async () => assert.fail('No fulfillment lookup without a matched handoff'),
      fulfillment: async () => assert.fail('Listing must not create per-order queries'),
    });
    const first = await reader.list();
    assert.equal(first.orders.length, HISTORY_PAGE_SIZE);
    assert.ok(first.nextCursor);
    assert.equal(queries[0].take, 21);
    assert.equal(queries[0].where.userId, 'owner-a');
    assert.deepEqual(queries[0].orderBy, [{ createdAt: 'desc' }, { id: 'desc' }]);
    const predicate = JSON.stringify(queries[0].where);
    assert.match(predicate, /COMPLETED/);
    assert.match(predicate, /purchaseUnits/);
    assert.match(predicate, /purchase_units/);
    assert.doesNotMatch(
      predicate,
      /isCustomerProtectionVisible|customerEmail|intent_created|authorized/,
    );
    await reader.list({ cursor: first.nextCursor });
    assert.match(JSON.stringify(queries[1].where), /id-081/);
    const forged = Buffer.from(
      JSON.stringify({ date: '2026-11-01T00:00:00.000Z', id: 'other-owner-id' }),
    ).toString('base64url');
    await reader.list({ cursor: forged, filter: 'refunds' });
    assert.equal(queries[2].where.userId, 'owner-a');
    assert.match(JSON.stringify(queries[2].where), /refunded/);

    const oldest = await reader.list({ filter: 'refunds', sort: 'oldest' });
    assert.equal(oldest.sort, 'oldest');
    assert.ok(oldest.nextCursor);
    assert.deepEqual(queries[3].orderBy, [{ createdAt: 'asc' }, { id: 'asc' }]);
    await reader.list({ filter: 'refunds', sort: 'oldest', cursor: oldest.nextCursor });
    assert.equal(queries[4].where.userId, 'owner-a');
    assert.deepEqual(queries[4].where.AND, [
      (queries[0].where.AND as unknown[])[0],
      { status: 'refunded' },
      {
        OR: [
          { createdAt: { gt: values[HISTORY_PAGE_SIZE - 1].createdAt } },
          { createdAt: values[HISTORY_PAGE_SIZE - 1].createdAt, id: { gt: 'id-081' } },
        ],
      },
    ]);
    queries = [];
    await assert.rejects(reader.list({ cursor: 'invalid' }), InvalidHistoryQueryError);
    await assert.rejects(reader.list({ filter: ['all'] }), InvalidHistoryQueryError);
    await assert.rejects(reader.list({ sort: 'unknown' }), InvalidHistoryQueryError);
    await assert.rejects(reader.list({ cursor: oldest.nextCursor }), InvalidHistoryQueryError);
    assert.equal(queries.length, 0);
  });

  test('foreign or unowned rows never grant account history or receipt access', async () => {
    let auth = session();
    let shipmentReads = 0;
    let foreign: HistoryListLedgerRow = { ...row(), userId: null };
    const reader = createAccountOrderReader({
      session: async () => auth,
      list: async () => [foreign],
      detail: async (query) => {
        assert.equal(query.where.userId, auth.user_id);
        assert.equal(query.where.orderToken, 'token-1');
        return foreign;
      },
      milestones: async () => assert.fail('No fulfillment lookup for a foreign buyer'),
      fulfillment: async () => {
        shipmentReads++;
        return [];
      },
    });
    for (const owner of [null, 'owner-b']) {
      foreign = { ...row(), userId: owner };
      assert.equal(await reader.detail('token-1'), null);
      assert.equal(await reader.receipt('token-1'), null);
      await assert.rejects(reader.list(), AccountHistoryAccessError);
    }
    assert.equal(shipmentReads, 0);
    auth = { ...session(), user_id: 'owner-b' };
    assert.equal((await reader.detail('token-1'))?.order.reference, 'ORD-1');
  });

  test('missing or failed shipment enrichment does not hide a paid purchase', async () => {
    let fail = false;
    let purchase = row();
    const reader = createAccountOrderReader({
      session: async () => session(),
      list: async () => [],
      detail: async () => purchase,
      milestones: async () => new Map(),
      fulfillment: async (lookup) => {
        assert.equal(lookup.orderToken, 'token-1');
        assert.equal(lookup.djangoPaymentSaveCustomId, 'saved-payment');
        if (fail) throw Error('offline');
        return [];
      },
    });
    assert.equal((await reader.detail('token-1'))?.unavailable, false);
    fail = true;
    assert.equal(
      (await reader.detail('token-1'))?.unavailable,
      false,
      'unlinked orders do not read provider records',
    );
    purchase = linkedRow();
    assert.equal((await reader.detail('token-1'))?.order.paidAmount, '$35.00');
    assert.equal((await reader.detail('token-1'))?.unavailable, true);
    assert.equal((await reader.receipt('token-1'))?.receiptLink, row().receiptLink);
  });

  test("an account switch or logout cannot keep another owner's history visible", () => {
    const initial = session();
    for (const state of [
      { status: 'anonymous', accountOwnerId: null, expiresAt: null },
      { status: 'authenticated', accountOwnerId: 'owner-b', expiresAt: Date.now() + 60_000 },
      { status: 'unavailable', accountOwnerId: 'owner-a', expiresAt: 1 },
    ] as const) {
      const view = accountViewState(state, initial);
      assert.equal(view.visible && view.ownerId === initial.user_id, false);
    }
  });

  test('shipment enrichment cannot leak another order or imply shared tracking freshness', async () => {
    const reader = createAccountOrderReader({
      session: async () => session(),
      list: async () => [],
      detail: async () => linkedRow(),
      milestones: async () => new Map(),
      fulfillment: async () =>
        ['token-1', 'someone-else'].map((orderToken) => ({
          orderToken,
          reference: orderToken,
          progress: 'done',
          tracking: 'pending',
          progressCheckedAt: '2026-10-27T00:00:00.000Z',
          trackingCheckedAt: '2026-09-01T00:00:00.000Z',
        })),
    });
    const result = await reader.detail('token-1');
    assert.equal(result?.updates.length, 1);
    assert.equal(result?.updates[0].trackingCheckedAt, '2026-09-01T00:00:00.000Z');
    assert.equal(result?.updates[0].progressCheckedAt, '2026-10-27T00:00:00.000Z');
    assert.equal(result?.order.status, 'Order confirmed');
  });

  test('history runtime has no checkout mutations, supplier calls, polling, cron or after hooks', async () => {
    for (const file of ['reader.ts', 'server.ts']) {
      const source = await readFile(new URL(file, import.meta.url), 'utf8');
      assert.doesNotMatch(
        source,
        /\.\s*(create|update|upsert|delete|updateMany)\s*\(|\bfetch\s*\(|\bafter\s*\(|setInterval|claimCurrentCheckout|consumePurchase|runPaidFulfillmentProcessing/,
      );
    }
  });

  test('order rows show the same saved milestones as confirmation with one matched lookup per page', async (t) => {
    const previousOps = global.__merchizeFulfillmentOpsPrisma__;
    const previousEnv = { ...process.env };
    Object.assign(process.env, {
      SHOP_OPS_DATA_TARGET: 'dev',
      PAYPAL_TX_LEDGER_NEON_POOLED_DB_DEV_STRING: 'postgresql://fixture:fixture@localhost:1/unused',
      MERCHIZE_FULFILLMENT_OPS_NEON_POOLED_DB_DEV_STRING:
        'postgresql://fixture:fixture@localhost:1/unused',
    });
    t.after(() => {
      global.__merchizeFulfillmentOpsPrisma__ = previousOps;
      for (const key of Object.keys(process.env))
        if (!(key in previousEnv)) delete process.env[key];
      Object.assign(process.env, previousEnv);
    });
    let providerCalls = 0;
    t.mock.method(globalThis, 'fetch', async () => {
      providerCalls++;
      return new Response(null, { status: 503 });
    });
    const checkedAt = new Date('2026-10-02T00:00:00Z');
    const ledger = (index: number): HistoryListLedgerRow => ({
      ...row(index),
      djangoPaymentSaveCustomId: `save-${index}`,
      merchizeFulfillmentResponsePayload: {
        status: 201,
        success: true,
        data: { processing_status: 'completed' },
      },
    });
    const saved = (index: number, events: string[] = [], packageStates: string[] = []) => ({
      orderToken: `token-${index}`,
      djangoPaymentSaveCustomId: `save-${index}`,
      merchizeExternalOrderNumber: `ORD-${index}`,
      merchizeIdentifier: null,
      merchizeOrderCode: null,
      merchizeProgressPayload: {
        success: true,
        data: [
          {
            external_number: `ORD-${index}`,
            order_progress: events.map((event) => ({ event, status: 'done' })),
          },
        ],
      },
      merchizeTrackingPayload: {
        success: true,
        data: [
          {
            external_number: `ORD-${index}`,
            packages: packageStates.map((shipment_status, n) => ({
              _id: `pack-${n}`,
              shipment_status,
              tracking_number: 'PRIVATE-TRACKING',
            })),
          },
        ],
      },
      deliveryStatus: packageStates.length === 2 ? 'delivered_verified' : null,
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
      heldAt: null as Date | null,
      lastLookupAt: checkedAt,
    });
    const releasePending = {
      ...saved(1),
      pushVerifiedAt: null,
      productionGateStatus: 'ready',
    };
    const savedRows = [
      saved(5, ['delivered', 'shipment_started'], ['delivered', 'delivered']),
      releasePending,
      { ...saved(2), heldAt: checkedAt },
      saved(3, ['in_production'], ['pre_transit']),
      saved(4, ['delivered', 'shipment_started'], ['delivered', 'in_transit']),
      { ...saved(6, ['shipment_started']), djangoPaymentSaveCustomId: 'mismatched' },
      saved(7, ['shipment_started']),
      saved(7, ['shipment_started']),
      saved(50, ['shipment_started']),
    ];
    let dbReads = 0;
    let offline = false;
    global.__merchizeFulfillmentOpsPrisma__ = {
      merchizeFulfillmentOrder: {
        findMany: async (query: { where: unknown; take: number }) => {
          dbReads++;
          assert.deepEqual(query.where, {
            OR: Array.from({ length: 7 }, (_, i) => ({
              orderToken: `token-${i + 1}`,
              djangoPaymentSaveCustomId: `save-${i + 1}`,
            })),
          });
          assert.equal(query.take, 15);
          if (offline) throw Error('Unavailable');
          return savedRows;
        },
      },
    } as unknown as NonNullable<typeof global.__merchizeFulfillmentOpsPrisma__>;
    const reader = createAccountOrderReader({
      session: async () => session(),
      list: async () => [
        {
          ...ledger(1),
          status: 'payment_saved',
          lastErrorCode: 'MERCHIZE_PUSH_VERIFICATION_PENDING',
        },
        ...[2, 3, 4, 5, 6, 7].map(ledger),
        { ...ledger(8), status: 'refunded' },
        { ...ledger(9), capturePayload: null },
        { ...ledger(10), merchizeFulfillmentResponsePayload: { success: false } },
        ...Array.from({ length: HISTORY_PAGE_SIZE - 10 }, (_, i) => row(11 + i)),
        ledger(70),
      ],
      detail: async () => null,
      milestones: readCustomerFulfillmentMilestones,
      fulfillment: async () => assert.fail('The list must not read individual package details'),
    });
    const { orders, nextCursor } = await reader.list();
    assert.equal(dbReads, 1);
    assert.equal(orders.length, HISTORY_PAGE_SIZE);
    assert.ok(nextCursor);
    assert.deepEqual(
      orders.slice(0, 10).map((order) => order.status),
      [
        'Order received',
        'Order on hold',
        'Production started',
        'Shipment started',
        'Order delivered',
        'Order confirmed',
        'Order confirmed',
        'Refund recorded',
        'Needs review',
        'Order confirmed',
      ],
    );
    assert.doesNotMatch(JSON.stringify(orders), /save-\d|PRIVATE-TRACKING|providerPushState/u);
    offline = true;
    const fallback = await reader.list();
    assert.equal(fallback.orders[0].status, 'Order received');
    assert.equal(fallback.orders[4].status, 'Order confirmed');
    assert.equal(dbReads, 2);
    assert.equal(providerCalls, 0);
  });

  test('paid dates and legacy item names come only from historical payment evidence', () => {
    const value = row();
    value.capturePayload = {
      ...(value.capturePayload as object),
      create_time: '2026-10-02T03:04:05Z',
    };
    assert.equal(toHistoryOrder(value).displayDate, '2026-10-02T03:04:05.000Z');
    assert.equal(toHistoryOrder(value).dateLabel, 'Paid');
    const legacy = {
      ...value,
      canonicalOrderSnapshot: null,
      canonicalOrderSnapshotVersion: null,
      canonicalOrderSnapshotHash: null,
      authorizePayload: {
        purchaseUnits: [
          {
            items: [
              {
                name: 'Original paid item',
                quantity: '2',
                unitAmount: { value: '15.00', currencyCode: 'USD' },
              },
            ],
          },
        ],
      },
    };
    assert.equal(toHistoryOrder(legacy).lines[0].title, 'Original paid item');
    assert.equal(toHistoryOrder(legacy).detailsSource, 'payment_record');
    assert.equal(
      toHistoryOrder({ ...legacy, canonicalOrderSnapshotHash: 'damaged' }).lines.length,
      0,
      'Corrupt canonical data must not gain a legacy fallback',
    );
    const pending = { ...legacy, capturePayload: { status: 'PENDING' } };
    assert.equal(toHistoryOrder(pending).lines.length, 0);
    assert.equal(toHistoryOrder(pending).dateLabel, 'Checkout started');
  });
});

describe('receipt upload', () => {
  test('receipt upload uses the existing bucket with an opaque PDF key and returns a protected link', async (t) => {
    const previous = process.env.R2_PAYMENT_DOCS_BUCKET_NAME;
    process.env.R2_PAYMENT_DOCS_BUCKET_NAME = 'existing-receipt-bucket';
    t.after(() => {
      if (previous === undefined) delete process.env.R2_PAYMENT_DOCS_BUCKET_NAME;
      else process.env.R2_PAYMENT_DOCS_BUCKET_NAME = previous;
    });
    const filename = 'receipt-d73b4b97-3ec0-4163-8a34-55d649404f81.pdf';
    const fileBody = Buffer.from('isolated receipt fixture');
    const send = t.mock.method(r2, 'send', async (command: unknown) => {
      assert.ok(command instanceof PutObjectCommand);
      assert.equal(command.input.Bucket, 'existing-receipt-bucket');
      assert.equal(command.input.Key, `paypal/${filename}`);
      assert.equal(command.input.Body, fileBody);
      assert.equal(command.input.ContentType, 'application/pdf');
      assert.match(command.input.CacheControl!, /private, no-store/u);
      return {};
    });
    assert.deepEqual(
      await uploadPaymentReceiptToR2({ filename, fileBody, orderToken: 'token-1' }),
      {
        accessLink: getShopSiteUrl(receiptDownloadPath('token-1')),
      },
    );
    for (const name of [filename.slice(0, -4), '../receipt.pdf', 'customer-name.pdf']) {
      await assert.rejects(
        () => uploadPaymentReceiptToR2({ filename: name, fileBody, orderToken: 'token-1' }),
        /Invalid receipt/u,
      );
    }
    assert.equal(send.mock.callCount(), 1, 'Rejected inputs never contact storage');
  });
});

describe('refresh tracking', () => {
  test('tracking refresh deduplicates across requests, bounds supplier reads, and preserves failed-source freshness', async (t) => {
    const previousEnv = { ...process.env };
    const previousOps = global.__merchizeFulfillmentOpsPrisma__;
    const previousLedger = global.__paypalTxLedger__;
    Object.assign(process.env, {
      SHOP_OPS_DATA_TARGET: 'dev',
      PAYPAL_TX_LEDGER_NEON_POOLED_DB_DEV_STRING: 'postgresql://fixture:fixture@localhost:1/unused',
      MERCHIZE_FULFILLMENT_OPS_NEON_POOLED_DB_DEV_STRING:
        'postgresql://fixture:fixture@localhost:1/unused',
      MERCHIZE_BO_API_BASE_URL: 'https://merchize.example/bo-api',
      MERCHIZE_API_KEY: 'fixture-key',
    });
    t.after(() => {
      global.__merchizeFulfillmentOpsPrisma__ = previousOps;
      global.__paypalTxLedger__ = previousLedger;
      for (const key of Object.keys(process.env))
        if (!(key in previousEnv)) delete process.env[key];
      Object.assign(process.env, previousEnv);
    });
    const old = new Date('2026-01-01T00:00:00Z');
    const row = {
      id: 'ops-1',
      orderToken: 'token-1',
      merchizeExternalOrderNumber: 'ORD-1',
      merchizeIdentifier: 'fixture',
      merchizeOrderId: 'provider-1',
      merchizeOrderCode: null,
      lastProgressSyncAt: old,
      lastTrackingSyncAt: null as Date | null,
      merchizeTrackingPayload: null as unknown,
      deliveryStatus: null as string | null,
      merchizeProgressPayload: { success: true, data: {}, _nextFetchedAt: old.toISOString() },
    };
    let latest: { id: string } | null = null;
    let transaction = Promise.resolve<unknown>(null);
    let sequence = 0;
    const db = {
      $executeRaw: async (sql: TemplateStringsArray) => {
        assert.match(sql.join(''), /pg_advisory_xact_lock/u);
        return 1;
      },
      $transaction: (run: (value: unknown) => Promise<unknown>) => {
        const result = transaction.then(() => run(db));
        transaction = result.catch(() => {});
        return result;
      },
      merchizeFulfillmentOrder: {
        findMany: async ({ take }: { take: number }) => {
          assert.equal(take, 5);
          return [row];
        },
        findFirst: async () => row,
        update: async ({ data }: { data: Record<string, unknown> }) => {
          Object.assign(row, data);
          return row;
        },
        updateMany: async ({
          where,
          data,
        }: {
          where: {
            lastProgressSyncAt?: Date;
            OR: Array<Record<string, null | { lt: Date }>>;
            AND?: Array<{ OR: Array<{ deliveryStatus?: null | { notIn?: string[] } }> }>;
          };
          data: Record<string, unknown>;
        }) => {
          const freshness =
            'lastProgressSyncAt' in where.OR[0]! ? 'lastProgressSyncAt' : 'lastTrackingSyncAt';
          const cutoff = where.OR[1]?.[freshness];
          if (
            (where.lastProgressSyncAt &&
              row.lastProgressSyncAt.getTime() !== where.lastProgressSyncAt.getTime()) ||
            (cutoff && row[freshness] && row[freshness] >= cutoff.lt) ||
            (row.deliveryStatus &&
              where.AND?.some(({ OR }) =>
                OR.some(({ deliveryStatus }) =>
                  deliveryStatus?.notIn?.includes(row.deliveryStatus!),
                ),
              ))
          )
            return { count: 0 };
          Object.assign(row, data);
          return { count: 1 };
        },
      },
      merchizeFulfillmentSyncAttempt: {
        findFirst: async () => latest,
        create: async ({ data }: { data: { action: string } }) => {
          const result = { id: `attempt-${++sequence}` };
          if (data.action === 'customer_tracking_refresh') latest = result;
          return result;
        },
        update: async () => ({}),
      },
    };
    global.__merchizeFulfillmentOpsPrisma__ = db as unknown as NonNullable<
      typeof global.__merchizeFulfillmentOpsPrisma__
    >;
    global.__paypalTxLedger__ = {
      paypalIntent: { findUnique: async () => null },
      paidOrderRecoveryProjection: { delete: async () => ({}) },
    } as unknown as NonNullable<typeof global.__paypalTxLedger__>;
    let reads = 0;
    let operational = false;
    let progressReady = false;
    let secondDelivered = false;
    let wrongReference = false;
    let carrierPublished = true;
    t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      reads++;
      assert.equal(url.hostname, 'merchize.example');
      if (!operational)
        assert.match(url.pathname, /\/external\/orders\/(tracking|order-progress)$/u);
      assert.doesNotMatch(url.pathname, /\/push$|\/catalog$|paypal|order-payment|\/process\//u);
      if (url.pathname.endsWith('/order-progress')) {
        assert.equal(url.searchParams.get('external_number'), 'ORD-1');
        if (!progressReady) return Response.json({ success: false }, { status: 503 });
        return Response.json({
          success: true,
          data: [
            {
              external_number: 'ORD-1',
              identifier: 'fixture',
              order_progress: [
                { event: 'shipment_started', status: 'done' },
                { event: 'delivered', status: 'done' },
              ],
            },
          ],
        });
      }
      if (url.pathname.endsWith('/tracking')) {
        assert.equal(url.searchParams.get('identifier'), 'fixture');
        if (!carrierPublished)
          return Response.json({
            success: true,
            data: [{ _id: 'one', status: 'fulfilled', has_tracking: false }],
          });
        return Response.json({
          success: true,
          data: [
            {
              _id: 'one',
              tracking_number: 'track-one',
              status: 'fulfilled',
              shipment_status: 'delivered',
            },
            {
              _id: 'two',
              tracking_number: 'track-two',
              status: 'fulfilled',
              shipment_status: secondDelivered ? 'delivered' : 'in_transit',
              ...(wrongReference ? { external_number: 'ORD-other' } : {}),
            },
          ],
        });
      }
      assert.equal(init?.method, url.pathname.includes('list-orders-ticket') ? 'POST' : 'GET');
      return Response.json({
        success: true,
        data: { order_progress: [{ event: 'production', status: 'done' }] },
      });
    });
    const results = await Promise.all([
      refreshCustomerTracking('token-1'),
      refreshCustomerTracking('token-1'),
    ]);
    assert.equal(results.filter((result) => result.refreshed).length, 1);
    assert.equal(reads, 2, 'Concurrent tabs share a database-backed reservation');
    assert.equal(row.lastProgressSyncAt.toISOString(), old.toISOString());
    assert.equal(snapshotCheckedAt(row.merchizeProgressPayload), old.toISOString());
    assert.equal(row.deliveryStatus, 'tracking_available');
    await refreshCustomerTracking('token-1');
    assert.equal(reads, 2);
    operational = true;
    await syncMerchizeFulfillmentOperationalSnapshots('token-1', { includeInvoice: false });
    assert.equal(
      row.lastProgressSyncAt.toISOString(),
      old.toISOString(),
      'Internal progress success cannot refresh the displayed external progress timestamp',
    );
    assert.equal(snapshotCheckedAt(row.merchizeProgressPayload), old.toISOString());

    progressReady = true;
    await syncMerchizeFulfillmentOperationalSnapshots('token-1', { includeInvoice: false });
    assert.equal(row.deliveryStatus, 'tracking_available', 'A split shipment stays open');
    assert.equal(
      snapshotCheckedAt(row.merchizeProgressPayload),
      snapshotCheckedAt(row.merchizeTrackingPayload),
    );

    secondDelivered = true;
    row.lastTrackingSyncAt = old;
    row.lastProgressSyncAt = old;
    await syncMerchizeFulfillmentOperationalSnapshots('token-1', { includeInvoice: false });
    assert.equal(row.deliveryStatus, 'delivered_verified');

    wrongReference = true;
    const previousTracking = row.merchizeTrackingPayload;
    const rejected = await syncMerchizeFulfillmentOperationalSnapshots('token-1', {
      includeInvoice: false,
    });
    assert.deepEqual(
      rejected.failed.map(({ action }) => action),
      ['external_order_tracking'],
    );
    assert.strictEqual(
      row.merchizeTrackingPayload,
      previousTracking,
      'An unrelated package cannot replace saved tracking',
    );

    latest = null;
    wrongReference = false;
    carrierPublished = false;
    row.lastTrackingSyncAt = old;
    row.lastProgressSyncAt = old;
    const noUpdate = await refreshCustomerTracking('token-1');
    assert.equal(noUpdate.message, 'No new carrier tracking. Your saved updates are still shown.');
    assert.equal(row.deliveryStatus, 'delivered_verified');
    assert.strictEqual(row.merchizeTrackingPayload, previousTracking);

    latest = null;
    row.deliveryStatus = null;
    row.merchizeTrackingPayload = null;
    row.lastTrackingSyncAt = null;
    const noLabel = await refreshCustomerTracking('token-1');
    assert.equal(noLabel.refreshed, true);
    assert.equal(noLabel.message, 'No carrier tracking yet.');
  });
});

describe('server boundary', () => {
  function inRequest<T>(cookie: string, run: (req: NextRequest) => Promise<T>) {
    const req = new NextRequest('http://localhost:3000/api/shop/account/orders/token-1/receipt', {
      headers: { cookie },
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
      workUnitAsyncStorage.run(store, () => run(req)),
    );
  }

  async function cookieFor(userId: string) {
    const now = Math.floor(Date.now() / 1000);
    const token = (kind: string) =>
      `eyJhbGciOiJIUzI1NiJ9.${Buffer.from(JSON.stringify({ token_type: kind, user_id: userId, iat: now - 1, exp: now + 300 })).toString('base64url')}.test`;
    const result = await buildAuthSessionCookies({
      accessToken: token('access'),
      refreshToken: token('refresh'),
    });
    return result.cookies.map((cookie) => `${cookie.name}=${cookie.value}`).join('; ');
  }

  test('real account reader and receipt route authenticate with server cookies and never mutate orders', async (t) => {
    const previousClient = global.__paypalTxLedger__;
    const previousSecret = process.env.SESSION_SECRET;
    const storageEnv = { ...process.env };
    process.env.SESSION_SECRET = 'account-history-test-secret-of-at-least-32-bytes';
    Object.assign(process.env, {
      R2_ACCOUNT_ID: 'fixture-account',
      R2_PAYMENT_DOCS_BUCKET_NAME: 'fixture-bucket',
      R2_PAYMENT_DOCS_BUCKET_ACCESS_KEY_ID: 'fixture-key',
      R2_PAYMENT_DOCS_BUCKET_SECRET_ACCESS_KEY: 'fixture-secret',
    });
    t.after(() => {
      global.__paypalTxLedger__ = previousClient;
      if (previousSecret === undefined) delete process.env.SESSION_SECRET;
      else process.env.SESSION_SECRET = previousSecret;
      for (const key of Object.keys(process.env)) if (!(key in storageEnv)) delete process.env[key];
      Object.assign(process.env, storageEnv);
    });
    const network = t.mock.method(globalThis, 'fetch', async () =>
      assert.fail('History must not call a provider'),
    );
    const record = {
      id: 'id-1',
      orderToken: 'token-1',
      userId: 'owner-a' as string | null,
      djangoOrderIntentOrderId: 'ORD-1',
      status: 'completed',
      createdAt: new Date(),
      receiptLink: 'https://payment-receipts.codexchristi.shop/paypal/fixture.pdf',
      receiptFile: 'fixture',
      canonicalOrderSnapshot: null,
      canonicalOrderSnapshotVersion: null,
      canonicalOrderSnapshotHash: null,
      shippingSnapshot: null,
      authorizePayload: null,
      capturePayload: {
        id: 'capture',
        status: 'COMPLETED',
        amount: { value: '35.00', currencyCode: 'USD' },
      },
    };
    let reads = 0;
    global.__paypalTxLedger__ = {
      paypalIntent: {
        findFirst: async ({ where }: { where: { userId: string; orderToken: string } }) => {
          reads++;
          return where.userId === record.userId && where.orderToken === record.orderToken
            ? record
            : null;
        },
        findMany: async ({ where }: { where: { userId: string } }) => {
          reads++;
          return where.userId === record.userId ? [record] : [];
        },
        findUnique: async () => record,
      },
    } as unknown as PrismaClient;
    const context = { params: Promise.resolve({ orderToken: 'token-1' }) };
    const anonymous = await inRequest('', (req) => receipt(req, context));
    assert.equal(anonymous.status, 401);
    assert.equal(reads, 0);
    const sameOrigin = () =>
      new Request('http://localhost:3000/api/shop/account/orders/token-1/tracking', {
        method: 'POST',
        headers: { origin: 'http://localhost:3000' },
      });
    assert.equal((await inRequest('', () => tracking(sameOrigin(), context))).status, 401);
    assert.equal(
      (await inRequest(await cookieFor('owner-b'), () => tracking(sameOrigin(), context))).status,
      404,
    );
    assert.equal(
      (
        await inRequest(await cookieFor('owner-a'), () =>
          tracking(
            new Request('http://localhost:3000/api/shop/account/orders/token-1/tracking', {
              method: 'POST',
              headers: { origin: 'https://foreign.example' },
            }),
            context,
          ),
        )
      ).status,
      403,
    );
    for (const user of ['owner-a', 'owner-b']) {
      const cookie = await cookieFor(user);
      const list = await inRequest(cookie, () => accountOrders.list());
      assert.equal(list.orders.length, user === 'owner-a' ? 1 : 0);
      const response = await inRequest(cookie, (req) => receipt(req, context));
      assert.equal(response.status, user === 'owner-a' ? 307 : 404);
      assert.equal(response.headers.get('cache-control'), 'private, no-store');
      assert.equal(
        response.headers.get('set-cookie'),
        null,
        'Read-only access must not claim an order',
      );
      if (user === 'owner-a') {
        const url = new URL(response.headers.get('location')!);
        assert.equal(url.hostname, 'fixture-account.r2.cloudflarestorage.com');
        assert.equal(url.searchParams.get('X-Amz-Expires'), '60');
        assert.match(url.pathname, /fixture-bucket\/paypal\/fixture.pdf$/u);
      } else assert.equal(response.headers.get('location'), null);
    }
    record.receiptLink = 'https://other.example/paypal/unsafe.pdf';
    assert.equal(
      (await inRequest(await cookieFor('owner-a'), (req) => receipt(req, context))).status,
      404,
    );
    record.receiptLink = 'https://payment-receipts.codexchristi.shop/paypal/fixture.pdf';
    record.userId = null;
    assert.equal((await inRequest('', (req) => checkoutReceipt(req, context))).status, 403);
    const grant = `${checkoutGrantCookieName(record.orderToken)}=${createCheckoutGrant(record, 'status')}`;
    const guestDownload = await inRequest(grant, (req) => checkoutReceipt(req, context));
    assert.equal(guestDownload.status, 307, 'Verified guest status access permits a receipt only');
    assert.equal(
      guestDownload.headers.get('set-cookie'),
      null,
      'Receipt access never claims a guest order or mints payment access',
    );
    assert.equal(guestDownload.headers.get('referrer-policy'), 'no-referrer');
    const foreignGrant = `${checkoutGrantCookieName(record.orderToken)}=${createCheckoutGrant({ ...record, orderToken: 'other' }, 'status')}`;
    assert.equal(
      (await inRequest(foreignGrant, (req) => checkoutReceipt(req, context))).status,
      403,
    );
    record.userId = 'another-owner';
    assert.equal(
      (await inRequest(grant, (req) => checkoutReceipt(req, context))).status,
      403,
      'An old guest grant cannot follow a claimed order',
    );
    assert.equal(network.mock.callCount(), 0);
  });

  test('receipt access rejects invalid grants and unpaid records before signing or changing an order', async (t) => {
    const previousClient = global.__paypalTxLedger__;
    const previousSecret = process.env.SESSION_SECRET;
    process.env.SESSION_SECRET = 'receipt-boundary-test-secret-of-at-least-32-bytes';
    t.after(() => {
      global.__paypalTxLedger__ = previousClient;
      if (previousSecret === undefined) delete process.env.SESSION_SECRET;
      else process.env.SESSION_SECRET = previousSecret;
    });
    const record = {
      orderToken: 'token-1',
      userId: null as string | null,
      djangoOrderIntentUuid: null,
      receiptLink: 'https://payment-receipts.codexchristi.shop/paypal/fixture.pdf',
      receiptFile: 'fixture',
      status: 'completed',
      capturePayload: {
        id: 'fixture-capture',
        status: 'COMPLETED',
        amount: { value: '35.00', currencyCode: 'USD' },
      } as Record<string, unknown> | null,
    };
    const mutate = t.mock.fn(async () => assert.fail('Receipt reads cannot change an order'));
    global.__paypalTxLedger__ = {
      paypalIntent: {
        findUnique: async () => record,
        create: mutate,
        update: mutate,
        updateMany: mutate,
        delete: mutate,
      },
    } as unknown as PrismaClient;
    const signer = createRequire(import.meta.url)(
      '@aws-sdk/s3-request-presigner',
    ) as typeof import('@aws-sdk/s3-request-presigner');
    const sign = t.mock.method(signer, 'getSignedUrl', async () =>
      assert.fail('Invalid or unpaid receipt access cannot sign a download'),
    );
    const network = t.mock.method(globalThis, 'fetch', async () =>
      assert.fail('Receipt boundary checks cannot call a provider'),
    );
    const access = createCheckoutGrant(record, 'status');
    const value = { orderToken: record.orderToken, ownerId: null, viewerId: null, mode: 'status' };
    const context = { params: Promise.resolve({ orderToken: record.orderToken }) };
    for (const [name, token] of [
      ['missing', ''],
      ['expired', sealCheckoutValue(value, 'access', -1)],
      ['tampered', `${access}x`],
      ['wrong purpose', sealCheckoutValue(value, 'email-proof', 60)],
      ['wrong order', createCheckoutGrant({ ...record, orderToken: 'another-order' }, 'status')],
    ]) {
      const cookie = token ? `${checkoutGrantCookieName(record.orderToken)}=${token}` : '';
      const response = await inRequest(cookie, (request) => checkoutReceipt(request, context));
      assert.equal(response.status, 403, name);
      assert.equal(response.headers.get('location'), null, name);
      assert.equal(response.headers.get('set-cookie'), null, name);
      assert.equal(response.headers.get('cache-control'), 'private, no-store', name);
      assert.equal(response.headers.get('referrer-policy'), 'no-referrer', name);
    }
    record.status = 'intent_created';
    record.capturePayload = null;
    const unpaid = await inRequest(
      `${checkoutGrantCookieName(record.orderToken)}=${access}`,
      (request) => checkoutReceipt(request, context),
    );
    assert.equal(unpaid.status, 404);
    assert.equal(unpaid.headers.get('location'), null);
    assert.equal(unpaid.headers.get('set-cookie'), null);
    assert.equal(sign.mock.callCount(), 0);
    assert.equal(mutate.mock.callCount(), 0);
    assert.equal(network.mock.callCount(), 0);
  });
});

describe('tracking', () => {
  test('receipt filenames are distinct and use only the buyer reference', () => {
    assert.equal(receiptDownloadFilename('fixture-aaa'), 'Codex-Christi-receipt-fixture-aaa.pdf');
    assert.notEqual(receiptDownloadFilename('fixture-aaa'), receiptDownloadFilename('fixture-aab'));
    assert.match(receiptDownloadFilename('fixture-aaa"\r\n'), /^[\w-]+\.pdf$/u);
  });

  test('the signed receipt response uses the per-order name without changing the object key', async (t) => {
    for (const [name, value] of Object.entries({
      R2_ACCOUNT_ID: 'fixture-account',
      R2_PAYMENT_DOCS_BUCKET_NAME: 'fixture-receipts',
      R2_PAYMENT_DOCS_BUCKET_ACCESS_KEY_ID: 'fixture-key',
      R2_PAYMENT_DOCS_BUCKET_SECRET_ACCESS_KEY: 'fixture-secret',
    })) {
      const original = process.env[name];
      process.env[name] = value;
      t.after(() => {
        if (original === undefined) delete process.env[name];
        else process.env[name] = original;
      });
    }
    const signed = new URL(
      await signReceiptDownload({
        orderToken: 'fixture-aaa',
        receiptLink: 'https://payment-receipts.codexchristi.shop/paypal/legacy-storage-name.pdf',
      }),
    );
    assert.equal(signed.pathname, '/fixture-receipts/paypal/legacy-storage-name.pdf');
    assert.equal(
      signed.searchParams.get('response-content-disposition'),
      'attachment; filename="Codex-Christi-receipt-fixture-aaa.pdf"',
    );
  });

  test('package delivery requires explicit evidence and complete coverage; fulfilled does not mean delivered', () => {
    const payload = {
      success: true,
      data: {
        external_number: 'ORD-1',
        package_count: 2,
        packages: [
          { package_id: 'one', status: 'delivered', tracking_number: 'one' },
          { package_id: 'two', status: 'fulfilled', tracking_number: 'two' },
        ],
      },
    };
    assert.equal(shipmentSummary(payload, 'ORD-1').delivered, false);
    payload.data.packages[1].status = 'delivered';
    assert.equal(shipmentSummary(payload, 'ORD-1').delivered, true);
    assert.equal(shipmentSummary(payload, 'another-order').packages.length, 0);
    payload.data.package_count = 3;
    assert.equal(shipmentSummary(payload, 'ORD-1').label, 'Listed packages delivered');
    assert.equal(
      shipmentSummary({ success: false, data: payload.data }, 'ORD-1').packages.length,
      0,
    );
  });

  test('a fulfilled package without a tracking number or link does not advertise tracking', () => {
    const saved = shipmentSummary(
      {
        success: true,
        data: {
          external_number: 'ORD-1',
          packages: [{ id: 'fixture-package', status: 'fulfilled' }],
        },
      },
      'ORD-1',
    );
    assert.equal(saved.packages[0].status, 'Tracking not available yet');
    assert.equal(saved.deliveryStatus, null);
  });

  test('mixed or conflicting tracking references cannot leak another order or imply delivery', () => {
    assert.equal(
      matchingShipmentRecords(
        { success: true, data: [{ packages: [] }, { external_number: 'other' }] },
        'ORD-1',
      ).length,
      0,
    );
    assert.equal(
      matchingShipmentRecords(
        { success: true, data: { external_number: 'ORD-1', external_order_number: 'other' } },
        'ORD-1',
      ).length,
      0,
    );
    const packages = Array.from({ length: 51 }, (_, id) => ({
      package_id: String(id),
      status: 'delivered',
    }));
    const summary = shipmentSummary(
      { success: true, data: { package_count: 51, packages } },
      'ORD-1',
    );
    assert.equal(summary.packages.length, 50);
    assert.equal(summary.delivered, false, 'Truncated evidence is not complete delivery');
    assert.equal(
      shipmentSummary({ success: true, data: { status: 'fulfilled' } }, 'ORD-1').delivered,
      false,
    );
  });

  test('scoped Merchize package rows keep carrier status separate from fulfillment', () => {
    const order = {
      merchizeExternalOrderNumber: 'ORD-1',
      merchizeIdentifier: 'example-shop',
    };
    const deliveryConfirmed = { orderDeliveryConfirmed: true };
    const data = [
      {
        _id: 'p-1',
        status: 'fulfilled',
        shipment_status: 'delivered',
        tracking_company: 'UPS',
        tracking_number: 'fixture-tracking',
        tracking_url: 'https://www.ups.com/track?tracknum=fixture',
      },
      {
        _id: 'p-2',
        status: 'fulfilled',
        shipment_status: 'in_transit',
        tracking_company: 'UPS',
        tracking_number: 'another-tracking',
        tracking_url: 'https://ups.com.example/track',
      },
    ];
    const payload = { success: true, data };
    assert.deepEqual(shipmentSummary(payload, 'ORD-1').packages, []);
    assert.equal(scopeSingleOrderTracking(payload, { ...order, merchizeIdentifier: null }), null);
    const scoped = scopeSingleOrderTracking(payload, order);
    assert.ok(scoped);
    const summary = shipmentSummary(scoped, 'ORD-1', deliveryConfirmed);
    assert.deepEqual(summary.packages[0], {
      id: 'p-1',
      carrier: 'UPS',
      trackingNumber: 'fixture-tracking',
      trackingUrl: 'https://www.ups.com/track?tracknum=fixture',
      status: 'Delivered',
      delivered: true,
    });
    assert.equal(summary.packages[1]?.trackingUrl, null);
    assert.equal(summary.label, 'On the way');
    assert.equal(summary.delivered, false);
    data[0]!.shipment_status = 'pre_transit';
    const labelOnly = shipmentSummary(scopeSingleOrderTracking(payload, order), 'ORD-1');
    assert.equal(labelOnly.packages[0]?.status, 'Shipping label created');
    assert.equal(labelOnly.packages[0]?.trackingUrl, 'https://www.ups.com/track?tracknum=fixture');
    assert.equal(labelOnly.delivered, false);
    data[0]!.shipment_status = 'delivered';
    data[1]!.shipment_status = 'delivered';
    const complete = scopeSingleOrderTracking(payload, order);
    assert.equal(shipmentSummary(complete, 'ORD-1').label, 'Listed packages delivered');
    assert.equal(
      shipmentSummary(complete, 'ORD-1', deliveryConfirmed).deliveryStatus,
      'delivered_verified',
    );
    assert.equal(
      scopeSingleOrderTracking({ success: true, data: [data[0], data[0]] }, order),
      null,
    );
    assert.equal(
      scopeSingleOrderTracking(
        {
          success: true,
          data: [data[0], { ...data[1], external_number: 'ORD-other' }],
        },
        order,
      ),
      null,
    );
  });

  test('tracking URLs are restricted to known HTTPS carriers and freshness comes from matching snapshots', () => {
    for (const value of [
      'javascript:alert(1)',
      'https://evil.example',
      'https://ups.com.evil.example',
      'https://user:pass@ups.com',
      'https://localhost/a',
    ])
      assert.equal(trackingLink(value), null);
    assert.equal(
      trackingLink('https://www.ups.com/track?tracknum=abc'),
      'https://www.ups.com/track?tracknum=abc',
    );
    assert.equal(
      snapshotCheckedAt({ success: true }),
      null,
      'Legacy progress timestamps may have been overwritten by internal reads',
    );
    const stamped = stampShipmentSnapshot(
      { success: true, data: {}, _nextFetchedAt: 'forged' },
      new Date('2026-10-01T00:00:00Z'),
    );
    assert.equal(snapshotCheckedAt(stamped), '2026-10-01T00:00:00.000Z');
  });

  test('receipt signing references remain scoped and compatible without copying legacy objects', () => {
    const row = {
      orderToken: 'token-1',
      receiptLink: 'https://payment-receipts.codexchristi.shop/paypal/invoice.pdf',
      receiptFile: 'invoice',
    };
    assert.equal(receiptObjectKey(row), 'paypal/invoice.pdf');
    for (const receiptLink of [
      'https://evil.example/paypal/a.pdf',
      'https://payment-receipts.codexchristi.shop/paypal/%2e%2e%2fsecret.pdf',
      'https://user@payment-receipts.codexchristi.shop/paypal/a.pdf',
    ])
      assert.equal(receiptObjectKey({ ...row, receiptLink }), null);
    assert.equal(receiptDownloadPath('token-1'), '/next-api/shop/orders/token-1/receipt');
    const protectedRow = {
      ...row,
      receiptLink: getShopSiteUrl(receiptDownloadPath(row.orderToken)),
      receiptFile: 'receipt-d73b4b97-3ec0-4163-8a34-55d649404f81',
    };
    assert.equal(receiptObjectKey(protectedRow), `paypal/${protectedRow.receiptFile}.pdf`);
    assert.equal(receiptObjectKey({ ...protectedRow, orderToken: 'someone-else' }), null);
    assert.equal(receiptObjectKey({ ...protectedRow, receiptFile: 'arbitrary-file' }), null);
  });

  test('support downloads require a permitted staff role and shop access', () => {
    assert.equal(canSupportReadReceipt({ role: 'support', scopes: ['shop.view'] }), true);
    assert.equal(canSupportReadReceipt({ role: 'support', scopes: [] }), false);
    assert.equal(canSupportReadReceipt({ role: 'viewer', scopes: ['shop.view'] }), false);
    assert.equal(canSupportReadReceipt({ role: 'master_admin', scopes: [] }), true);
  });
});
