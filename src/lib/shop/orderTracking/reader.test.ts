import assert from 'node:assert/strict';
import test from 'node:test';
import type { Prisma } from '@/lib/prisma/shop/paypal/txLedger/generated/paypalTxLedger/client';
import {
  createTrackingReader,
  TRACKING_PAGE_SIZE,
  type TrackingQuery,
  type TrackingRow,
} from './reader';
import type { TrackingScope } from './types';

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
  await assert.rejects(() => reader.list({ ...email, reference: 'ORD-1' }), /More than one order/);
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
  await assert.rejects(() => reader.detail(email, 'another-token'), /access could not be verified/);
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
