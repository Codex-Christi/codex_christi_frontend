import assert from 'node:assert/strict';
import test from 'node:test';
import { runPayPalRecoveryScanner } from './recoveryScanner';
import { sendPendingCustomerNotifications } from './customerNotificationOutbox';
import { checkTimedOutImportLookup } from './testFixtures/timedOutImportLookup';
import { setupMixedSizeCheckout } from './testFixtures/mixedSizeCheckout';

test('mixed sizes: missing print blocks payment; a captured order recovers without replaying a timed-out import', async (t) => {
  const {
    start,
    payWithGrant,
    rows,
    registered,
    notices,
    inbox,
    receipts,
    supplierImports,
    createPayment,
    authorizePayment,
    capturePayment,
    djangoWrites,
    catalog,
  } = await setupMixedSizeCheckout(t);
  const expectBlocked = async (response: Response) => {
    const data = await response.json();
    assert.equal(data.code, 'CHECKOUT_ARTWORK_UNVERIFIED', JSON.stringify(data));
    assert.equal(response.status, 503);
  };
  catalog.setScenario('missing-artwork');
  await expectBlocked(await start());
  assert.equal(rows.length, 0);
  assert.equal(createPayment.mock.callCount(), 0);
  catalog.setScenario('available');
  const created = await start();
  const result = await created.json();
  assert.equal(created.status, 200, JSON.stringify(result));
  const { orderToken } = result.data;
  const pay = payWithGrant(orderToken, created);
  for (const [stage, controller] of [
    ['authorize', authorizePayment],
    ['capture', capturePayment],
  ] as const) {
    catalog.setScenario('missing-artwork');
    await expectBlocked(await pay(stage));
    assert.equal(controller.mock.callCount(), 0);
    catalog.setScenario('available');
    const paid = await pay(stage);
    assert.equal(paid.status, 200, JSON.stringify(await paid.json()));
  }
  assert.equal(rows[0].status, 'captured');
  assert.equal(notices.length, 1);
  catalog.setScenario('missing-artwork');
  const reads = catalog.reads.length;
  assert.equal(
    (await pay('capture')).status,
    200,
    'An existing capture is returned without a new payment check',
  );
  assert.equal(catalog.reads.length, reads);
  catalog.setScenario('available');
  // Browser is gone: only the worker and its fallback email sender run from here.
  const scan = () => {
    rows[0].updatedAt = new Date(Date.now() - 120_000);
    return runPayPalRecoveryScanner();
  };
  const resumed = await scan();
  assert.equal(
    resumed.results[0]?.status,
    'fulfillment_attention_required',
    JSON.stringify(resumed.results),
  );
  assert.equal(rows[0].lastErrorCode, 'DJANGO_OUTCOME_UNCERTAIN');
  assert.equal((await scan()).candidates.length, 0);
  await sendPendingCustomerNotifications();
  await sendPendingCustomerNotifications();
  assert.equal(supplierImports.length, 1);
  const beforeLookup = structuredClone({ rows, notices, supplierImports, inbox });
  await checkTimedOutImportLookup(t, rows, registered, supplierImports[0]);
  assert.deepEqual(registered, []);
  assert.deepEqual({ rows, notices, supplierImports, inbox }, beforeLookup);
  assert.equal(createPayment.mock.callCount(), 1);
  assert.equal(authorizePayment.mock.callCount(), 1);
  assert.equal(capturePayment.mock.callCount(), 1);
  assert.equal(receipts.mock.callCount(), 1);
  assert.deepEqual(djangoWrites, ['/orders/order-payment', '/orders/process/paid-1']);
  assert.doesNotMatch(JSON.stringify(rows), /Signature=fixture/);
  assert.deepEqual(
    notices.map((n) => [n.type, n.status]),
    [['paid_order_received', 'sent']],
  );
  assert.equal(inbox.length, 1);
  assert.match(inbox[0].subject, /^Order received/u);
});
