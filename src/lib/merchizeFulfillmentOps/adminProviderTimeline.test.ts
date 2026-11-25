import assert from 'node:assert/strict';
import test from 'node:test';
import { projectAdminProviderTimeline } from './adminProviderTimeline';

const at = '2026-11-14T10:03:00.000Z';
const now = new Date('2026-11-15T10:03:00.000Z');
const reference = { merchizeExternalOrderNumber: 'ORD-FIXTURE', merchizeOrderCode: 'RB-FIXTURE' };
const ids = { external_number: 'ORD-FIXTURE', code: 'RB-FIXTURE' };
const row = {
  ...reference,
  merchizeSendToFulfillmentPayload: { success: true, data: { is_pushed: true, push_at: at } },
  merchizeFulfillmentCostPayload: {
    success: true, data: [{ ...ids, fulfillment_cost: { status: 'paid', paid_at: at, amount: 24 } }],
  },
  merchizeProgressPayload: {
    success: true, data: [{ ...ids, order_progress: [{ event: 'in_production', status: 'done', actual: at }] }],
  },
  merchizeTrackingPayload: null,
  merchizeHistoryPayload: {
    success: true, data: [
      { event: 'push_merchize_fulfill', created: at, value: { type: 'automate', actor: 'PRIVATE' } },
      { event: 'fulfillment_tracking_updated', created: '2026-11-14T10:04:00.000Z', value: { tracking_number: 'PRIVATE' } },
      { event: 'unrecognized_PRIVATE', created: at, value: { email: 'PRIVATE' } },
    ],
  },
};

test('admin timeline uses provider timestamps and projects only allowed history labels', () => {
  assert.deepEqual(projectAdminProviderTimeline(row, now), {
    importedAt: null, pushedAt: at, supplierPaidAt: at, productionStartedAt: at, packages: [],
    entries: [
      { label: 'Package tracking updated', at: '2026-11-14T10:04:00.000Z' },
      { label: 'Automatically sent to fulfillment', at },
    ],
  });
});

const ships = '2026-11-19T10:30:00.000Z';
const arrives = '2026-12-07T10:30:00.000Z';
const firstName = 'RB-FIXTURE-F1';
const secondName = 'RB-FIXTURE-F2';
const firstSteps = [
  { event: 'order_imported', status: 'done', actual: at },
  { event: 'fulfillment_cost_paid', status: 'done', actual: at },
  { event: 'in_production', status: 'done', actual: at, expected_days: 10 },
  { event: 'shipment_started', status: 'pending', actual: at, expected: ships, expected_days: 4 },
  { event: 'in_transit', status: 'pending', actual: at },
  { event: 'delivered', status: 'pending', expected: arrives, expected_days: 13 },
  { event: 'private_event', status: 'done', actual: at, value: 'PRIVATE' },
];
const firstPackage = { name: firstName, progress: firstSteps, buyer_note: 'PRIVATE' };
const secondPackage = {
  name: secondName,
  progress: [{ event: 'in_transit', status: 'done', actual: at }],
};
const firstTracking = {
  ...ids,
  _id: 'fixture-package-1',
  name: firstName,
  status: 'fulfilled',
  shipment_status: 'pre_transit',
  tracking_number: 'FIXTURE-TRACKING-1',
  tracking_company: 'USPS',
  tracking_url: 'https://tools.usps.com/go/TrackConfirmAction?tLabels=FIXTURE-TRACKING-1',
  buyer_note: 'PRIVATE',
};
const secondTracking = {
  ...ids,
  _id: 'fixture-package-2',
  name: secondName,
  shipment_status: 'in_transit',
  tracking_number: 'FIXTURE-TRACKING-2',
  tracking_company: 'UPS',
};

function packageRow(
  packages: unknown[] = [firstPackage, secondPackage],
  tracking: unknown[] = [secondTracking, firstTracking],
) {
  return {
    ...row,
    merchizeProgressPayload: {
      success: true,
      data: [{
        ...ids,
        order_progress: [{ event: 'order_imported', status: 'done', actual: at }],
        package_progresses: packages,
      }],
    },
    merchizeTrackingPayload: { success: true, data: tracking },
  };
}

test('shows saved package steps and distinguishes actual times, estimates, and tracking', () => {
  const timeline = projectAdminProviderTimeline(packageRow(), now);
  assert.equal(timeline.importedAt, at);
  const [first, second] = timeline.packages;
  assert.equal(first.name, firstName);
  assert.equal(first.tracking?.trackingNumber, 'FIXTURE-TRACKING-1');
  assert.equal(first.tracking?.status, 'Shipping label created');
  assert.equal(second.tracking?.trackingNumber, 'FIXTURE-TRACKING-2');
  assert.equal(second.tracking?.status, 'On the way');
  assert.equal(first.steps.length, 6);
  assert.equal(first.steps[1].actualAt, at);
  assert.equal(first.steps[2].expectedBusinessDays, null);
  assert.deepEqual(first.steps[3], {
    event: 'shipment_started',
    label: 'Shipment started',
    done: false,
    actualAt: null,
    expectedAt: ships,
    pastEstimate: false,
    expectedBusinessDays: 4,
  });
  assert.equal(first.steps[4].actualAt, null);
  assert.equal(first.steps[5].expectedBusinessDays, 13);
  assert.doesNotMatch(JSON.stringify(timeline), /PRIVATE/);
});

test('hides conflicting order evidence and never joins tracking by array position', () => {
  const target = packageRow();
  const mismatched = projectAdminProviderTimeline({
    ...target,
    merchizeProgressPayload: {
      success: true,
      data: [{ ...target.merchizeProgressPayload.data[0], code: 'OTHER' }],
    },
  }, now);
  assert.equal(mismatched.importedAt, null);
  assert.deepEqual(mismatched.packages, []);
  assert.deepEqual(projectAdminProviderTimeline({ ...target, suppressPackages: true }, now).packages, []);

  const [unmatched] = projectAdminProviderTimeline(packageRow([firstPackage], [secondTracking]), now).packages;
  assert.equal(unmatched.tracking, null);
  const [foreign] = projectAdminProviderTimeline(
    packageRow([firstPackage], [{ ...firstTracking, external_number: 'OTHER' }]), now,
  ).packages;
  assert.equal(foreign.tracking, null);
  const [duplicateTracking] = projectAdminProviderTimeline(
    packageRow([firstPackage], [firstTracking, { ...firstTracking, _id: 'duplicate-name' }]), now,
  ).packages;
  assert.equal(duplicateTracking.tracking, null);
  assert.deepEqual(projectAdminProviderTimeline(packageRow([firstPackage, firstPackage]), now).packages, []);
});

test('labels past estimates, clears estimates on hold or cancellation, and ignores unsafe fields', () => {
  const target = packageRow([firstPackage]);
  const past = projectAdminProviderTimeline(target, new Date('2026-11-21T10:30:00.000Z')).packages[0];
  assert.equal(past.steps[3].pastEstimate, true);
  assert.equal(past.steps[3].done, false);
  for (const state of [{ heldAt: now }, { deliveryStatus: 'cancelled' }]) {
    const [pack] = projectAdminProviderTimeline({ ...target, ...state }, now).packages;
    assert.equal(pack.steps[2].actualAt, at);
    assert.ok(pack.steps.every((step) => step.expectedAt === null && step.expectedBusinessDays === null));
  }
  const unsafe = {
    ...firstTracking, tracking_number: 'private@example.test',
    tracking_company: 'private@example.test', tracking_url: 'https://untrusted.example.test/',
  };
  const invalid = {
    ...firstPackage,
    progress: [{ event: 'delivered', status: 'pending', expected: 'tomorrow', expected_days: -2 }],
  };
  const [masked] = projectAdminProviderTimeline(packageRow([invalid], [unsafe]), now).packages;
  assert.equal(masked.tracking?.trackingNumber, null);
  assert.equal(masked.tracking?.carrier, null);
  assert.equal(masked.tracking?.url, null);
  assert.equal(masked.steps[0].expectedAt, null);
  assert.equal(masked.steps[0].expectedBusinessDays, null);
});

test('a pending push, unmatched invoice and estimated production do not establish actual times', () => {
  const result = projectAdminProviderTimeline({
    ...row,
    merchizeSendToFulfillmentPayload: { success: true, data: { is_pushed: false, push_at: at } },
    merchizeFulfillmentCostPayload: {
      success: true, data: [{ ...ids, code: 'OTHER', fulfillment_cost: { status: 'paid', paid_at: at } }],
    },
    merchizeProgressPayload: {
      success: true, data: [{ ...ids, order_progress: [{ event: 'in_production', status: 'pending', actual: at }] }],
    },
  }, now);
  assert.equal(result.pushedAt, null);
  assert.equal(result.supplierPaidAt, null);
  assert.equal(result.productionStartedAt, null);
});
