import { fixtureTable, matches, type Row } from '@/lib/paypal/txLedger/testFixtures/inMemoryTable';
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { NextRequest } from 'next/server';
import { SendMailClient } from 'zeptomail';
import { POST } from '@/app/api/jobs/paypal-tx-ledger-recovery-scan/route';
import {
  enqueueCustomerFulfillmentMilestoneNotification,
  resendCustomerNotification,
  sendPendingCustomerNotifications,
  trySendQueuedUrgentCustomerNotification,
} from '@/lib/paypal/txLedger/customerNotificationOutbox';
import { runPaidFulfillmentProcessing } from '@/lib/paypal/txLedger/runPaidFulfillmentProcessing';
import { runPayPalRecoveryScanner } from '@/lib/paypal/txLedger/recoveryScanner';
import { VERIFIED_MERCHIZE_DELIVERY_STATUS } from './customerTracking';
import { readExternalOrderProgress } from './externalOrderProgress';
import { readSupplierInvoice } from './supplierInvoice';
import { notifyMerchizeLifecycle, pickCustomerLifecycleNotice } from './notifyMerchizeLifecycle';

import { commitCaptureWithNotice } from '@/lib/paypal/txLedger/commitCaptureWithNotice';
import { readScheduledRecoveryHealth } from '@/lib/paypal/txLedger/scheduledRecoveryHealth';
import { sendPendingAdminRecoveryNotifications, sendPendingAdminRecoveryNotificationsForOrder } from '@/lib/paypal/txLedger/adminNotificationOutbox';

const orderToken = 'fixture-funding-order';
const reference = {
  merchizeExternalOrderNumber: 'ORD-FIXTURE-FUNDING',
  merchizeOrderCode: 'RX-FIXTURE',
  merchizeIdentifier: 'codexchristi-shop',
};
const invoiceRow = {
  code: reference.merchizeOrderCode,
  external_number: reference.merchizeExternalOrderNumber,
  identifier: reference.merchizeIdentifier,
};

test('only a matched explicit unpaid invoice can be classified as unpaid', () => {
  for (const value of [0, null, {}]) {
    assert.equal(readSupplierInvoice({ success: true, data: [{ ...invoiceRow, fulfillment_cost: value }] }, reference).state, 'placeholder');
  }
  const unpaid = { ...invoiceRow, fulfillment_cost: { amount: 20, status: 'pending' } };
  assert.equal(readSupplierInvoice({ success: true, data: [unpaid] }, reference).state, 'unpaid');
  assert.equal(readSupplierInvoice({ success: true, data: [unpaid, unpaid] }, reference).state, 'provider_error');
  assert.equal(readSupplierInvoice({ success: true, data: [{ ...unpaid, external_number: 'OTHER' }] }, reference).state, 'provider_error');
  assert.equal(readSupplierInvoice({ success: true, data: [unpaid] }, {
    ...reference, merchizeOrderCode: reference.merchizeExternalOrderNumber,
  }).state, 'unpaid');
});

test('email requires a fresh matched observation and a completed milestone since verified release', () => {
  const now = new Date('2026-11-23T15:00:00Z');
  const pushVerifiedAt = new Date('2026-11-23T12:00:00Z');
  const actual = '2026-11-23T13:00:00Z';
  const progress = (status: string, time: string, identity = invoiceRow) => ({
    success: true, data: [{ ...identity, order_progress: [{ event: 'in_production', status, actual: time }] }],
  });
  const row = {
    ...reference, pushVerifiedAt, lastProgressSyncAt: now,
    merchizeProgressPayload: progress('done', actual), merchizeTrackingPayload: null,
    deliveryStatus: null,
  };
  assert.equal(pickCustomerLifecycleNotice(row, now, now), 'production');
  assert.equal(pickCustomerLifecycleNotice(row, new Date(+now + 1), now), null);
  for (const payload of [progress('pending', actual), progress('done', '2026-11-23T11:00:00Z'),
    progress('done', '2026-11-23T16:00:00Z'), progress('done', actual, { ...invoiceRow, code: 'OTHER' })]) {
    assert.equal(pickCustomerLifecycleNotice({ ...row, merchizeProgressPayload: payload }, now, now), null);
  }
});

function isolatedEnvironment(t: TestContext) {
  const previousLedger = global.__paypalTxLedger__;
  const previousOps = global.__merchizeFulfillmentOpsPrisma__;
  for (const [key, value] of Object.entries({
    SHOP_OPS_DATA_TARGET: 'dev',
    PAYPAL_TX_LEDGER_NEON_BRANCH: 'dev',
    MERCHIZE_FULFILLMENT_OPS_NEON_BRANCH: 'dev',
    PAYPAL_TX_LEDGER_NEON_POOLED_DB_DEV_STRING: 'postgresql://fixture:fixture@localhost:1/unused',
    MERCHIZE_FULFILLMENT_OPS_NEON_POOLED_DB_DEV_STRING: 'postgresql://fixture:fixture@localhost:1/unused',
    PAYPAL_TX_LEDGER_RECOVERY_SCANNER_ENABLED: 'true',
    PAYPAL_TX_LEDGER_RECOVERY_SCANNER_MIN_AGE_MINUTES: '15',
    PAYPAL_TX_LEDGER_RECOVERY_SCANNER_BATCH_SIZE: '1',
    PAYPAL_TX_LEDGER_RECOVERY_SCANNER_SECRET: 'fixture-job',
    MERCHIZE_FULFILLMENT_PUSH_ENABLED: 'false',
    MERCHIZE_BO_API_BASE_URL: 'https://merchize.example.test/bo-api',
    MERCHIZE_API_KEY: 'fixture-key',
    CODEX_PRIMARY_MAIL_AGENT_TOKEN: 'fixture-only',
    ORDER_RECOVERY_ADMIN_EMAILS: 'ops@example.test',
  })) {
    const saved = process.env[key];
    process.env[key] = value;
    t.after(() => { if (saved === undefined) delete process.env[key]; else process.env[key] = saved; });
  }
  t.after(() => {
    global.__paypalTxLedger__ = previousLedger;
    global.__merchizeFulfillmentOpsPrisma__ = previousOps;
  });
}

test('scheduled sync observes funding and package milestones without paying, importing, or pushing', async (t) => {
  isolatedEnvironment(t);
  const start = new Date('2026-11-23T10:00:00Z');
  t.mock.timers.enable({ apis: ['Date'], now: start });
  const amount = { value: '40.00', currencyCode: 'USD' };
  const row: Row = {
    orderToken, status: 'completed', customerName: 'Test Buyer', customerEmail: 'buyer@example.test',
    createdAt: start, updatedAt: start,
    canonicalOrderSnapshot: null, canonicalOrderSnapshotVersion: null, canonicalOrderSnapshotHash: null,
    paypalOrderId: 'fixture-paypal', processingCompletedAt: start, djangoPaymentSaveCustomId: 'fixture-payment',
    authorizePayload: { purchaseUnits: [{ amount }] },
    capturePayload: { id: 'fixture-capture', status: 'COMPLETED', amount },
    merchizeFulfillmentResponsePayload: { status: 201, success: true, data: {
      processing_status: 'completed', response_data: { data: { order_id: reference.merchizeExternalOrderNumber } },
    } },
  };
  const order: Row = {
    ...reference, id: 'fixture-ops', orderToken, djangoPaymentSaveCustomId: row.djangoPaymentSaveCustomId,
    merchizeOrderId: 'fixture-provider-order', pushVerifiedAt: start, lastLookupAt: start,
    productionGateStatus: 'push_verified', updatedAt: start, deliveryStatus: null,
  };
  const paidRows = [row];
  const fulfillmentRows = [order];
  const adminNotices: Row[] = [], customerNotices: Row[] = [], attempts: Row[] = [];
  const ledger = {
    paypalIntent: fixtureTable(paidRows),
    paypalWebhookEvent: fixtureTable([]), paidOrderRecoveryProjection: fixtureTable([]),
    adminNotificationOutbox: fixtureTable(adminNotices), customerNotificationOutbox: fixtureTable(customerNotices),
    $transaction: (run: (tx: unknown) => Promise<unknown>) => run(ledger),
  };
  const ops = {
    merchizeFulfillmentAdminAction: fixtureTable([]),
    merchizeFulfillmentOrder: fixtureTable(fulfillmentRows), merchizeFulfillmentSyncAttempt: fixtureTable(attempts),
    merchizeFulfillmentItem: fixtureTable([]),
    $transaction: (run: (tx: unknown) => Promise<unknown>) => run(ops),
  };
  global.__paypalTxLedger__ = ledger as unknown as NonNullable<typeof global.__paypalTxLedger__>;
  global.__merchizeFulfillmentOpsPrisma__ = ops as unknown as NonNullable<typeof global.__merchizeFulfillmentOpsPrisma__>;

  const previousAdmin = global.__adminOpsLedgerPrisma__;
  const previousUrl = process.env.NEON_ADMIN_OPS_LEDGER_POOLED_URL;
  process.env.NEON_ADMIN_OPS_LEDGER_POOLED_URL = 'postgresql://fixture@localhost:1/unused';
  global.__adminOpsLedgerPrisma__ = {
    adminAuditLog: fixtureTable([]), adminNotificationRecipientGroup: fixtureTable([]), adminUser: fixtureTable([]),
  } as unknown as NonNullable<typeof previousAdmin>;
  t.after(() => {
    global.__adminOpsLedgerPrisma__ = previousAdmin;
    if (previousUrl === undefined) delete process.env.NEON_ADMIN_OPS_LEDGER_POOLED_URL;
    else process.env.NEON_ADMIN_OPS_LEDGER_POOLED_URL = previousUrl;
  });

  const emails: Array<{ subject: string; htmlbody?: string; recipient: string }> = [];
  let failShipment = false;
  let receivedError: Error | undefined;
  t.mock.method(SendMailClient.prototype, 'sendMail', async (mail: {
    subject: string; htmlbody?: string; to: Array<{ email_address: { address: string } }>;
  }) => {
    const recipient = mail.to[0].email_address.address;
    assert.match(recipient, /^(buyer|ops)@example\.test$/u);
    if (failShipment && mail.subject.startsWith('Shipment has started'))
      throw new Error('Test inbox not reached', { cause: { code: 'EAI_AGAIN' } });
    if (receivedError?.cause && mail.subject.startsWith('Order received')) throw receivedError;
    emails.push({ subject: mail.subject, htmlbody: mail.htmlbody, recipient });
    if (receivedError && mail.subject.startsWith('Order received')) throw receivedError;
    return {};
  });

  let invoice: unknown = 0;
  let invoiceMatches = true;
  let production: string | null = null;
  let shipment: string | null = null;
  let delivery: string | null = null;
  let packageStatuses: string[] = [];
  let carrierPublished = false;
  const requests: string[] = [];
  const blockedRequests: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const route = url.pathname.split('/').at(-1)!;
    const method = init?.method ?? 'GET';
    requests.push(`${method} ${route}`);
    const deny = () => { blockedRequests.push(`${method} ${route}`); throw new Error('Unexpected provider request'); };
    if (url.hostname !== 'merchize.example.test' || (method !== 'GET' && route !== 'list-orders-ticket')) return deny();
    const ok = (data: unknown) => Response.json({ success: true, data });
    const item = { _id: 'fixture-item', ffm_map_item_status: 'mapped', variant: { is_active: true } };
    if (route === 'order-detail') return ok({ ...invoiceRow, _id: order.merchizeOrderId, order_status: 'unfulfilled', items: [item] });
    if (route === order.merchizeOrderId) return ok({
      ...invoiceRow, _id: order.merchizeOrderId, order_status: 'open', artwork_status: 'ready',
      validate_shipping_address: 'valid', push_to_fulfillment_progress: 'pushed', paid_at: start.toISOString(), items: [item],
    });
    if (route === 'order-invoice') return ok([{ ...invoiceRow, external_number: invoiceMatches ? invoiceRow.external_number : 'OTHER', fulfillment_cost: invoice }]);
    if (route === 'order-progress') return ok([{ ...invoiceRow, order_progress: [
      { event: 'pushed_order', status: 'done', actual: start.toISOString() },
      { event: 'in_production', status: production ? 'done' : 'pending', actual: production },
      { event: 'shipment_started', status: shipment ? 'done' : 'pending', actual: shipment, expected: new Date().toISOString() },
      { event: 'delivered', status: delivery ? 'done' : 'pending', actual: delivery },
    ] }]);
    if (route === 'tracking') return ok(packageStatuses.map((shipment_status, index) => ({
      ...invoiceRow, _id: `fixture-package-${index}`, package_count: packageStatuses.length,
      status: 'fulfilled', shipment_status, has_tracking: true,
      ...(carrierPublished ? {
        tracking_company: 'USPS', tracking_number: 'FIXTURE-NUMBER',
        tracking_url: 'https://tools.usps.com/tracking?test=fixture',
      } : {}),
    })));
    if (route === 'send-to-fulfillment-date') return ok({ is_pushed: true, is_failed: false });
    if (route === 'unfulfilled') return ok([item]);
    if (['histories', 'address-suggestion', 'require-attention', 'list-orders-ticket', 'transaction-fee', 'fixture-provider-order'].includes(route)) return ok([]);
    return deny();
  });

  const scan = async () => {
    t.mock.timers.tick(16 * 60_000);
    const response = await POST(new NextRequest('http://localhost/api/jobs/paypal-tx-ledger-recovery-scan', {
      method: 'POST', headers: { 'x-cron-secret': 'fixture-job' },
    }));
    const result = await response.json();
    assert.equal(result.paymentRecovery?.results?.length, 0, 'a completed paid order must not restart payment recovery');
    assert.equal(result.fulfillmentLifecycle?.results?.length, 1, JSON.stringify(result));
    assert.deepEqual(result.fulfillmentLifecycle.results[0].failedActions, [], JSON.stringify(
      attempts.filter((attempt) => attempt.status === 'failed').map(({ action, errorCode, errorMessage }) => ({ action, errorCode, errorMessage })),
    ));
    return result;
  };
  const buyerSubjects = () => emails.filter((mail) => mail.recipient === 'buyer@example.test').map((mail) => mail.subject);
  assert.equal((await readScheduledRecoveryHealth()).lastSuccess, null);
  const savedProgress = () => readExternalOrderProgress(order.merchizeProgressPayload, reference);
  await scan();
  assert.equal(order.costReviewStatus, 'pending');
  const health = await readScheduledRecoveryHealth();
  assert.equal(health.outcome, 'success');
  assert.ok(health.lastSuccess);
  assert.equal(health.buyers, 0);
  assert.equal(emails.length, 0);
  invoice = { status: 'pending', currency: 'USD', amount: 20 };
  await scan();
  await scan();
  assert.equal(order.costReviewStatus, 'unpaid');
  assert.equal(adminNotices.filter((note) => note.errorCode === 'MERCHIZE_SUPPLIER_INVOICE_UNPAID').length, 1);
  assert.equal(emails.filter((mail) => mail.recipient === 'ops@example.test').length, 1);
  const pendingAdmin = { ...adminNotices[0], id: 'fixture-global-fallback', status: 'pending', attemptCount: 0 };
  adminNotices.push(pendingAdmin);
  assert.equal((await readScheduledRecoveryHealth()).admins, 1);
  await Promise.all([
    sendPendingAdminRecoveryNotifications(25, true), sendPendingAdminRecoveryNotificationsForOrder(orderToken),
  ]);
  assert.equal(pendingAdmin.status, 'sent');
  assert.equal(emails.filter(mail => mail.recipient === 'ops@example.test').length, 2);
  assert.deepEqual(buyerSubjects(), []);
  invoice = { status: 'paid', currency: 'USD', amount: 20, paid_at: new Date().toISOString() };
  await scan();
  assert.equal(order.costReviewStatus, 'paid');
  assert.deepEqual(buyerSubjects(), []);
  const paidCheck = order.lastCostCheckAt;
  invoiceMatches = false;
  await scan();
  assert.equal(order.costReviewStatus, 'provider_error');
  assert.deepEqual(order.lastCostCheckAt, paidCheck);
  invoiceMatches = true;
  production = new Date().toISOString();
  await scan();
  assert.match(buyerSubjects()[0] ?? '', /^Your order is in production/u);
  packageStatuses = ['pre_transit'];
  await scan();
  assert.equal(buyerSubjects().length, 1, 'A flag without a carrier number or link is not enough');
  carrierPublished = true;
  await scan();
  assert.equal(order.deliveryStatus, 'tracking_available');
  assert.equal(buyerSubjects().length, 2);
  assert.match(buyerSubjects()[1] ?? '', /^Tracking is ready/u);
  assert.match(emails.find((mail) => mail.subject.startsWith('Tracking is ready'))?.htmlbody ?? '',
    /may not have received the package yet/u);
  assert.match(emails.find((mail) => mail.subject.startsWith('Tracking is ready'))?.htmlbody ?? '',
    /track-order\?reference=fixture-funding-order/u);
  assert.deepEqual(savedProgress()?.completed, ['in_production']);
  shipment = new Date().toISOString();
  packageStatuses = ['in_transit'];
  failShipment = true;
  await scan();
  const notice = customerNotices.find((entry) => entry.type === 'paid_order_shipment_started');
  assert.equal(notice?.status, 'failed');
  failShipment = false;
  const retry = await Promise.all([
    resendCustomerNotification(String(notice?.id)), resendCustomerNotification(String(notice?.id)),
  ]);
  assert.equal(retry.filter((value) => value.ok).length, 1);
  assert.match(buyerSubjects()[2] ?? '', /^Shipment has started/u);
  delivery = new Date().toISOString();
  packageStatuses = ['delivered', 'in_transit'];
  await scan();
  assert.equal(buyerSubjects().length, 3);
  assert.equal(order.deliveryStatus, 'tracking_available');
  assert.ok(savedProgress()?.completed.includes('shipment_started'));
  packageStatuses = ['delivered', 'delivered'];
  await scan();
  assert.match(buyerSubjects()[3] ?? '', /^Your order was delivered/u);
  assert.equal(buyerSubjects().length, 4);
  assert.equal(order.deliveryStatus, VERIFIED_MERCHIZE_DELIVERY_STATUS);
  assert.ok(savedProgress()?.completed.includes('delivered'));
  assert.equal(order.productionGateStatus, 'push_verified');
  assert.ok(emails.every((mail) => !mail.htmlbody?.includes('FIXTURE-NUMBER')));
  assert.deepEqual(blockedRequests, []);
  assert.ok(requests.filter((entry) => entry.startsWith('POST')).every((entry) => entry === 'POST list-orders-ticket'));

  const contact = {
    orderToken, customerName: String(row.customerName), customerEmail: String(row.customerEmail),
  };
  for (const scenario of ['together', 'late_tracking', 'tracking_pending'] as const) {
    const now = new Date();
    const fixtureToken = `fixture-shipment-${scenario}`;
    paidRows.push({ ...row, orderToken: fixtureToken });
    const fixtureOrder = {
      ...order,
      orderToken: fixtureToken,
      deliveryStatus: 'tracking_available',
      lastProgressSyncAt: now,
      lastTrackingSyncAt: now,
      merchizeTrackingPayload: { success: true, data: [{
        ...invoiceRow, _id: 'fixture-package', tracking_number: 'FIXTURE-NUMBER', has_tracking: true,
      }] },
      merchizeProgressPayload: { success: true, data: [{
        ...invoiceRow, order_progress: [{ event: 'shipment_started', status: 'done', actual: now.toISOString() }],
      }] },
    };
    fulfillmentRows.push(fixtureOrder);
    const fixtureContact = { ...contact, orderToken: fixtureToken };
    if (scenario === 'late_tracking') {
      await enqueueCustomerFulfillmentMilestoneNotification('shipment', fixtureContact);
      await sendPendingCustomerNotifications({ orderToken: fixtureToken });
    }
    if (scenario === 'tracking_pending') {
      await enqueueCustomerFulfillmentMilestoneNotification('tracking', fixtureContact);
    }

    const before = buyerSubjects().length;
    assert.equal(await notifyMerchizeLifecycle(fixtureToken, now), 'succeeded');
    assert.equal(await notifyMerchizeLifecycle(fixtureToken, now), 'succeeded');
    const sent = await sendPendingCustomerNotifications({ orderToken: fixtureToken });
    assert.equal(sent.filter((result) => result.ok).length, 1);
    assert.equal(buyerSubjects().length, before + 1);
    assert.match(buyerSubjects().at(-1) ?? '',
      scenario === 'late_tracking' ? /^Tracking is ready/u : /^Shipment has started/u);
    const notes = customerNotices.filter((entry) => entry.orderToken === fixtureToken);
    assert.equal(notes.find((entry) => entry.type === 'paid_order_tracking_ready')?.status,
      scenario === 'late_tracking' ? 'sent' : 'suppressed');
    assert.deepEqual(await sendPendingCustomerNotifications({ orderToken: fixtureToken }), []);
  }

  for (const state of ['held', 'canceled', 'shipped', 'wrong_order'] as const) {
    const fixtureToken = `fixture-delayed-${state}`;
    const saved: Row = { ...order, orderToken: fixtureToken, deliveryStatus: null, heldAt: null };
    const actual = new Date().toISOString();
    saved.merchizeProgressPayload = { success: true, data: [{ ...invoiceRow, order_progress: [
      { event: 'in_production', status: 'done', actual },
    ] }] };
    paidRows.push({ ...row, orderToken: fixtureToken });
    fulfillmentRows.push(saved);
    const notice = await enqueueCustomerFulfillmentMilestoneNotification('production', { ...contact, orderToken: fixtureToken });
    if (state === 'held') saved.heldAt = new Date();
    if (state === 'canceled') saved.deliveryStatus = 'cancelled';
    if (state === 'wrong_order') saved.djangoPaymentSaveCustomId = 'different-order';
    if (state === 'shipped') saved.merchizeProgressPayload = { success: true, data: [{ ...invoiceRow,
      order_progress: [{ event: 'shipment_started', status: 'done', actual }],
    }] };
    const before = buyerSubjects().length;
    await sendPendingCustomerNotifications({ orderToken: fixtureToken });
    assert.equal(buyerSubjects().length, before);
    assert.equal(customerNotices.find((n) => n.dedupeKey === notice.queuedKey)?.status,
      state === 'held' || state === 'wrong_order' ? 'pending' : 'suppressed');
    if (state === 'held') {
      saved.heldAt = null;
      t.mock.timers.tick(16 * 60_000);
      await sendPendingCustomerNotifications({ orderToken: fixtureToken });
      assert.equal(buyerSubjects().length, before + 1);
    }
  }
  // No browser, receipt, Django save, or supplier handoff exists at this checkpoint.
  const purchase = {
    ...contact, orderToken: 'fixture-closed-browser', paypalOrderId: 'fake-paypal',
    status: 'authorized', updatedAt: new Date(), capturePayload: null,
    authorizePayload: row.authorizePayload, djangoPaymentSaveCustomId: null,
    canonicalOrderSnapshot: null, canonicalOrderSnapshotVersion: null, canonicalOrderSnapshotHash: null,
  };
  paidRows.push(purchase);
  const beforeCapture = buyerSubjects().length;
  const captureData = { status: 'captured', capturePayload: { id: 'fake-capture', status: 'COMPLETED', amount } };
  const original = { ...purchase };
  const afterResponse: Array<() => Promise<void>> = [];
  assert.equal(await commitCaptureWithNotice(original, captureData, send => afterResponse.push(send)), true);
  assert.equal(buyerSubjects().length, beforeCapture, 'Email delivery does not delay the payment response');
  assert.equal(await commitCaptureWithNotice(original, captureData), false, 'losing webhook cannot queue a second notice');
  await enqueueCustomerFulfillmentMilestoneNotification('received', purchase);
  await sendPendingCustomerNotifications({ orderToken: purchase.orderToken });
  await afterResponse[0]();
  assert.equal(buyerSubjects().length, beforeCapture + 1);
  assert.match(buyerSubjects().at(-1) ?? '', /^Order received/u);
  assert.equal(customerNotices.filter((n) => n.orderToken === purchase.orderToken).length, 1);

  for (const scenario of ['race', 'retry', 'unknown'] as const) {
    const fixtureToken = `fixture-urgent-${scenario}`;
    paidRows.push({ ...row, orderToken: fixtureToken });
    const fixtureContact = { ...contact, orderToken: fixtureToken };
    const queued = await enqueueCustomerFulfillmentMilestoneNotification('received', fixtureContact);
    const notice = customerNotices.find((entry) => entry.dedupeKey === queued.queuedKey);
    const before = buyerSubjects().length;
    if (scenario === 'race') {
      await Promise.all([
        trySendQueuedUrgentCustomerNotification(queued),
        trySendQueuedUrgentCustomerNotification(queued),
        sendPendingCustomerNotifications({ orderToken: fixtureToken }),
      ]);
    } else {
      receivedError = scenario === 'retry'
        ? new Error('Test inbox not reached', { cause: { code: 'EAI_AGAIN' } })
        : new Error('Test inbox accepted the email but the response was lost');
      await trySendQueuedUrgentCustomerNotification(queued);
      receivedError = undefined;
      assert.equal(notice?.status, scenario === 'retry' ? 'failed' : 'delivery_unknown');
      assert.deepEqual(await sendPendingCustomerNotifications({ orderToken: fixtureToken }), []);
      t.mock.timers.tick(15 * 60_000);
      await sendPendingCustomerNotifications({ orderToken: fixtureToken });
    }
    assert.equal(notice?.status, scenario === 'unknown' ? 'delivery_unknown' : 'sent');
    assert.equal(buyerSubjects().length, before + 1);
    assert.match(buyerSubjects().at(-1) ?? '', /^Order received/u);
    assert.deepEqual(await sendPendingCustomerNotifications({ orderToken: fixtureToken }), []);
    assert.equal((await resendCustomerNotification(String(notice?.id))).ok, false);
  }
});

for (const reply of ['invalid_address', 'timeout'] as const) {
  const invalidAddress = reply === 'invalid_address';
  test(invalidAddress
    ? 'a matched invalid US address sends one correction notice without releasing the order'
    : 'after a lost push reply, overlapping admin and scheduled retries verify one release and send one email',
    async (t) => exerciseReleaseRetry(t, invalidAddress));
}

async function exerciseReleaseRetry(t: TestContext, invalidAddress: boolean) {
  isolatedEnvironment(t);
  t.mock.timers.enable({ apis: ['Date'], now: new Date() });
  const timer = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', (callback: () => void, delay?: number) =>
    timer(callback, delay === 1_500 || delay === 3_000 ? 0 : delay));
  process.env.MERCHIZE_FULFILLMENT_PUSH_ENABLED = 'true';
  const now = new Date();
  const address = {
    address: '1 Example Street', address2: '', city: 'Example City',
    state: 'CA', postal_code: '90001', country_code: 'US',
  };
  const amount = { value: '40.00', currencyCode: 'USD' };
  const purchase: Row = {
    orderToken, status: 'payment_saved', paypalOrderId: 'fixture-paypal',
    customerName: 'Fixture Buyer', customerEmail: 'buyer@example.test',
    createdAt: now, updatedAt: new Date(+now - 16 * 60_000),
    canonicalOrderSnapshot: null, canonicalOrderSnapshotVersion: null, canonicalOrderSnapshotHash: null,
    receiptLink: 'https://payment-receipts.codexchristi.shop/paypal/fixture.pdf', receiptFile: 'fixture',
    djangoOrderIntentOrderId: reference.merchizeExternalOrderNumber,
    djangoPaymentSaveCustomId: 'fixture-payment', countryIso2: 'US', countryIso3: 'USA',
    authorizePayload: { purchaseUnits: [{ amount }] },
    capturePayload: { id: 'fixture-capture', status: 'COMPLETED', amount },
    shippingSnapshot: {
      shipping_address_line_1: address.address, shipping_address_line_2: address.address2,
      shipping_city: address.city, shipping_state: address.state, zip_code: address.postal_code,
      shipping_country: 'USA',
    },
    cartSnapshot: [{ itemDetail: { sku: 'FIXTURE-M' }, quantity: 1 }],
    merchizeFulfillmentResponsePayload: {
      status: 201, success: true, data: {
        processing_status: 'completed',
        response_data: { data: { order_id: reference.merchizeExternalOrderNumber } },
      },
    },
  };
  const providerOrder: Row = {
    ...reference, id: 'fixture-ops', orderToken, djangoPaymentSaveCustomId: purchase.djangoPaymentSaveCustomId,
    merchizeOrderId: 'fixture-provider-order', heldAt: null, lastLookupAt: null, duplicateDetectedAt: null,
    pushAcknowledgedAt: null, pushVerifiedAt: null, updatedAt: now,
  };
  const attempts: Row[] = [], customerNotices: Row[] = [];
  const ledger = {
    paypalIntent: fixtureTable([purchase]), paypalWebhookEvent: fixtureTable([]),
    paidOrderRecoveryProjection: fixtureTable([]), adminNotificationOutbox: fixtureTable([]),
    customerNotificationOutbox: fixtureTable(customerNotices),
    $transaction: (run: (tx: unknown) => Promise<unknown>) => run(ledger),
  };
  const orders = fixtureTable([providerOrder]);
  const attemptTable = fixtureTable(attempts);
  const ops = {
    merchizeFulfillmentAdminAction: fixtureTable([]),
    merchizeFulfillmentOrder: {
      ...orders,
      upsert: async () => ({ ...providerOrder }),
      findMany: async (query: { where: Row; include?: { syncAttempts?: { where: Row } } }) =>
        (await orders.findMany(query)).map(row => ({
          ...row, syncAttempts: attempts.filter(attempt => query.include?.syncAttempts &&
            matches(attempt, query.include.syncAttempts.where)),
        })),
      findFirst: async (query: { where: Row; include?: { syncAttempts?: { where: Row } } }) => {
        const row = await orders.findFirst(query);
        const filter = query.include?.syncAttempts?.where;
        return row && {
          ...row,
          ...(filter ? { syncAttempts: attempts.filter((attempt) => matches(attempt, filter)) } : {}),
        };
      },
    },
    merchizeFulfillmentSyncAttempt: attemptTable,
    merchizeFulfillmentItem: fixtureTable([]),
    $transaction: (run: (tx: unknown) => Promise<unknown>) => run(ops),
  };
  global.__paypalTxLedger__ = ledger as unknown as NonNullable<typeof global.__paypalTxLedger__>;
  global.__merchizeFulfillmentOpsPrisma__ = ops as unknown as NonNullable<typeof global.__merchizeFulfillmentOpsPrisma__>;
  const buyerMessages: string[] = [];
  t.mock.method(SendMailClient.prototype, 'sendMail', async (mail: {
    subject: string; to: Array<{ email_address: { address: string } }>;
  }) => {
    if (mail.to[0]?.email_address.address === purchase.customerEmail) buyerMessages.push(mail.subject);
    return {};
  });
  let pushCount = 0;
  let providerConfirmsRelease = false;
  let onVerificationRead: (() => Promise<void>) | undefined;
  const unexpected: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string | URL, init?: RequestInit) => {
    t.mock.timers.tick(1);
    const url = new URL(String(input));
    const endpoint = url.pathname.split('/').at(-1);
    const deny = () => { unexpected.push(`${url.hostname} ${endpoint}`); throw Error('Unexpected fixture request'); };
    const ok = (data: unknown) => Response.json({ success: true, data });
    if (url.hostname !== 'merchize.example.test') return deny();
    if (endpoint === 'push' && !invalidAddress) {
      assert.equal(init?.method, 'POST');
      assert.ok(attempts.some((entry) => entry.action === 'push_to_fulfillment' && entry.status === 'running'));
      pushCount++;
      throw new DOMException('Fixture timeout after dispatch', 'AbortError');
    }
    if (init?.method !== 'GET' && endpoint !== 'list-orders-ticket') return deny();
    const item = { _id: 'fixture-item', quantity: 1, ffm_mapped_catalog_sku: 'FIXTURE-M', ffm_map_item_status: 'mapped', variant: { is_active: true } };
    if (endpoint === 'order-detail') return ok({
      ...invoiceRow, _id: providerOrder.merchizeOrderId,
      order_status: providerConfirmsRelease ? 'fulfilled' : 'unfulfilled', items: [item],
    });
    if (endpoint === providerOrder.merchizeOrderId) return ok({
      ...invoiceRow, _id: providerOrder.merchizeOrderId, order_status: 'open',
      validate_shipping_address: invalidAddress ? 'street_undefined' : 'valid',
      artwork_status: 'ready', paid_at: now.toISOString(),
      fulfillment_status: providerConfirmsRelease ? 'fulfilled' : 'unfulfilled',
      has_push_fulfill: providerConfirmsRelease,
      estimated_ffm_cost: { total: 21.3 },
      push_to_fulfillment_progress: providerConfirmsRelease ? 'pushed' : '', items: [item],
    });
    if (endpoint === 'buyerdetails') {
      return ok({ shipping_address: address });
    }
    if (endpoint === 'order-invoice') return ok([{ ...invoiceRow, fulfillment_cost: 0 }]);
    if (endpoint === 'send-to-fulfillment-date') {
      if (onVerificationRead) await onVerificationRead();
      return ok({ is_pushed: providerConfirmsRelease, is_failed: false });
    }
    if (endpoint === 'order-progress') return ok([{ ...invoiceRow, order_progress: [{
      event: 'pushed_order', status: providerConfirmsRelease ? 'done' : 'pending', actual: new Date().toISOString(),
    }] }]);
    if (endpoint === 'unfulfilled') return ok([item]);
    if (endpoint === 'histories') return ok([{ event: 'map_item' }, { event: 'order_imported' }]);
    if (['address-suggestion', 'require-attention', 'tracking', 'transaction-fee',
      'list-orders-ticket'].includes(endpoint ?? '')) return ok([]);
    return deny();
  });

  const retryFromAdmin = () => runPaidFulfillmentProcessing(orderToken, {
    triggerSource: 'manual_admin', executionScope: 'merchize_fulfillment_only',
  });
  const savedCapture = structuredClone(purchase.capturePayload);
  await retryFromAdmin();
  if (invalidAddress) {
    assert.equal(purchase.lastErrorCode, 'MERCHIZE_ADDRESS_INVALID');
    assert.equal(purchase.status, 'fulfillment_attention_required');
    assert.deepEqual(customerNotices.map(({ type, status }) => ({ type, status })), [
      { type: 'paid_order_address_correction_required', status: 'sent' },
    ]);
    assert.deepEqual(await sendPendingCustomerNotifications(), []);
    assert.equal(buyerMessages.length, 1);
    assert.match(buyerMessages[0], /^Check your delivery address/u);
    assert.equal(pushCount, 0);
    assert.deepEqual(unexpected, []);
    return;
  }
  assert.equal(purchase.lastErrorCode, 'MERCHIZE_PUSH_VERIFICATION_PENDING');
  assert.ok(attempts.some((entry) => entry.action === 'push_to_fulfillment' && entry.status === 'unconfirmed'));
  assert.equal(pushCount, 1);
  for (const owner of ['recovery_scanner', 'manual_admin'] as const) {
    t.mock.timers.tick(20 * 60_000);
    const reading = Promise.withResolvers<void>();
    const replyAllowed = Promise.withResolvers<void>();
    onVerificationRead = () => {
      onVerificationRead = undefined;
      reading.resolve();
      return replyAllowed.promise;
    };
    const first = owner === 'recovery_scanner' ? runPayPalRecoveryScanner() : retryFromAdmin();
    try {
      await Promise.race([reading.promise, first.then(() => assert.fail('Expected a provider read before the retry ended'))]);
      const lock = purchase.postProcessingLockId;
      assert.ok(lock);
      assert.equal(purchase.processingTriggerSource, owner);
      if (owner === 'recovery_scanner') assert.equal(await retryFromAdmin(), undefined);
      else assert.deepEqual((await runPayPalRecoveryScanner()).candidates, []);
      assert.equal(purchase.postProcessingLockId, lock);
      assert.equal(pushCount, 1);
      assert.deepEqual(await sendPendingCustomerNotifications(), []);
      assert.deepEqual(buyerMessages, []);
    } finally {
      replyAllowed.resolve();
      await first;
    }
    assert.equal(purchase.lastErrorCode, 'MERCHIZE_PUSH_VERIFICATION_PENDING');
  }
  providerConfirmsRelease = true;
  t.mock.timers.tick(20 * 60_000);
  await runPayPalRecoveryScanner();
  assert.equal(purchase.status, 'completed');
  assert.ok(providerOrder.pushVerifiedAt instanceof Date);
  assert.equal(pushCount, 1);
  assert.deepEqual(purchase.capturePayload, savedCapture);
  assert.deepEqual(buyerMessages, []);
  await sendPendingCustomerNotifications();
  await sendPendingCustomerNotifications();
  assert.equal(buyerMessages.length, 1);
  assert.match(buyerMessages[0], /^Your order was sent for preparation/u);
  assert.deepEqual(unexpected, []);
}
