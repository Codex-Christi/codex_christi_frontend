import assert from 'node:assert/strict';
import test from 'node:test';
import { projectDeliveryTimeline } from './deliveryTimeline';

const at = '2026-11-14T10:03:00.000Z';
const now = new Date('2026-11-15T10:03:00.000Z');
const estimate = '2026-11-16T10:03:00.000Z';
const first = {
  id: 'fixture-package', providerPackageName: 'RB-FIXTURE-F1', carrier: 'USPS',
  trackingNumber: 'fixture-number', trackingUrl: 'https://tools.usps.com/tracking/fixture',
  status: 'Shipping label created', delivered: false,
};
const second = {
  ...first, id: 'fixture-package-2', providerPackageName: 'RB-FIXTURE-F2',
  status: 'On the way',
};
const steps = [
  { event: 'shipment_started', status: 'pending', expected: estimate, actual: at },
  { event: 'delivered', status: 'pending', expected: estimate },
];
const progress = {
  external_number: 'ORD-FIXTURE', code: 'RB-FIXTURE', identifier: 'fixture-store',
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
  merchizeExternalOrderNumber: 'ORD-FIXTURE', merchizeOrderCode: 'RB-FIXTURE',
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
    merchizeProgressPayload: { success: true, data: [{
      ...progress,
      order_progress: progress.order_progress.filter((step) => step.event !== 'in_production'),
    }] },
  };
  assert.deepEqual(projectDeliveryTimeline(row, [], state, now).milestones, []);
});

test('held, stale, duplicate and wrong-order estimates do not reach the buyer', () => {
  const project = (payload: unknown, options = state, checkedAt = now) =>
    projectDeliveryTimeline({ ...input, merchizeProgressPayload: payload }, [first], options, checkedAt);
  for (const result of [
    project(input.merchizeProgressPayload, { ...state, onHold: true }),
    project(input.merchizeProgressPayload, { ...state, releaseVerified: false }),
    project(input.merchizeProgressPayload, state, new Date(estimate)),
    project({ success: true, data: [{ ...progress, identifier: 'OTHER' }] }),
    project({ success: true, data: [{
      ...progress, package_progresses: [progress.package_progresses[0], progress.package_progresses[0]],
    }] }),
  ]) {
    assert.equal(result.packages[0].estimatedShipmentAt, null);
    assert.equal(result.packages[0].estimatedDeliveryAt, null);
  }
});

test('an order delivery date requires completed progress and all-packages delivery evidence', () => {
  const row = {
    ...input,
    merchizeProgressPayload: { success: true, data: [{
      ...progress, order_progress: [{ event: 'delivered', status: 'done', actual: at }],
    }] },
  };
  assert.deepEqual(projectDeliveryTimeline(row, [first], state, now).milestones, []);
  assert.deepEqual(
    projectDeliveryTimeline(row, [{ ...first, delivered: true }], { ...state, delivered: true }, now).milestones,
    [{ at, label: 'Order delivered' }],
  );
});
