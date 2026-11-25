import assert from 'node:assert/strict';
import test from 'node:test';
import { createTrackingMilestoneReader, type TrackingSavedRow } from './savedMilestones';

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
    data: [{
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
    }],
  };
  const read = createTrackingMilestoneReader({ configured: () => true, rows: async () => [savedRow] });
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
  for (const lookups of [[], Array.from({ length: 21 }, (_, i) => lookup(i)), [lookup(), lookup()]])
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
