import assert from 'node:assert/strict';
import { test } from 'node:test';
import { NextRequest } from 'next/server';
import { POST as job } from '@/app/api/jobs/paypal-tx-ledger-recovery-scan/route';
import { setupMixedSizeCheckout } from '@/lib/paypal/txLedger/testFixtures/mixedSizeCheckout';
import { readProvider } from './supplier.mjs';
import { buyerVisit } from './buyer-visit.mjs';
test('two-size checkout recovers after browser close and reaches both-package delivery', async (t) => {
  assert.equal(
    process.env.CHECKOUT_REHEARSAL,
    'offline',
    'Use node scripts/rehearse-two-size-delivery.mjs',
  );
  t.mock.timers.enable({ apis: ['Date'], now: new Date() });
  const p = { phase: 0, stamps: [], reads: [] };
  const d = await setupMixedSizeCheckout(t, (url, init, imports) =>
    readProvider(url, init, p, imports),
  );
  const {
    rows,
    notices,
    registered,
    start,
    payWithGrant,
    supplierImports,
    djangoWrites,
    catalog,
    inbox,
  } = d;
  const { chromium } = await import(process.env.UI_REVIEW_PLAYWRIGHT);
  const launch = () =>
    chromium.launch({ headless: true, args: ['--host-resolver-rules=MAP * ~NOTFOUND'] });
  const browser = await launch();
  t.after(async () => {
    if (browser.isConnected()) await browser.close();
  });
  const page = await browser.newPage({ serviceWorkers: 'block', offline: true });
  await page.route('**/*', (r) => r.abort());
  let token, pay;
  const operation = async (stage) => {
    if (stage === 'start') {
      const resp = await start();
      const result = await resp.json();
      if (resp.ok) {
        token = result.data.orderToken;
        pay = payWithGrant(token, resp);
      }
      return { status: resp.status, code: result.code };
    }
    assert.ok(['authorize', 'capture'].includes(stage));
    return { status: (await pay(stage)).status };
  };
  await page.exposeFunction('checkout', operation);
  const run = (stage) => page.evaluate((s) => window.checkout(s), stage);
  catalog.setScenario('missing-artwork');
  assert.equal((await run('start')).code, 'CHECKOUT_ARTWORK_UNVERIFIED');
  assert.equal(d.createPayment.mock.callCount(), 0);
  catalog.setScenario('available');
  for (const s of ['start', 'authorize', 'capture']) assert.equal((await run(s)).status, 200, s);
  assert.equal(rows[0].status, 'captured');
  await browser.close();
  assert.equal(browser.isConnected(), false);
  assert.equal(djangoWrites.length, 0);
  p.start = new Date().toISOString();
  async function scan() {
    t.mock.timers.tick(20 * 60_000);
    const r = await job(
      new NextRequest('http://localhost/api/jobs/paypal-tx-ledger-recovery-scan', {
        method: 'POST',
        headers: { 'x-cron-secret': 'job' },
      }),
    );
    const j = await r.json();
    assert.equal(r.status, 200, JSON.stringify(j));
    assert.equal(j.ok, true, JSON.stringify(j));
    return j;
  }
  const first = await scan();
  assert.equal(
    rows[0].status,
    'completed',
    JSON.stringify({ err: rows[0].lastErrorMessage, first }),
  );
  assert.equal(registered.length, 1);
  for (let phase = 1; phase <= 4; phase++) {
    p.phase = phase;
    p.stamps.push(new Date().toISOString());
    await scan();
    if (phase === 3)
      assert.ok(
        !inbox.some((m) => m.subject.startsWith('Your order was delivered')),
        'Partial delivery must not notify',
      );
  }
  await scan();
  await scan();
  assert.equal(registered[0].deliveryStatus, 'delivered_verified');
  const types = notices
    .filter((n) => n.status === 'sent')
    .map((n) => n.type)
    .sort();
  assert.deepEqual(
    types,
    [
      'paid_order_received',
      'paid_order_fulfillment_push_verified',
      'paid_order_production_started',
      'paid_order_shipment_started',
      'paid_order_delivered',
    ].sort(),
  );
  const orderMail = Array.from(inbox);
  assert.deepEqual(
    orderMail.map((m) => m.subject.split(' · ')[0]),
    [
      'Order received',
      'Your order was sent for preparation',
      'Your order is in production',
      'Shipment has started',
      'Your order was delivered',
    ],
  );
  assert.deepEqual(djangoWrites, ['/orders/order-payment', '/orders/process/paid-1']);
  assert.equal(supplierImports.length, 1);
  assert.equal(d.createPayment.mock.callCount(), 1);
  assert.equal(d.authorizePayment.mock.callCount(), 1);
  assert.equal(d.capturePayment.mock.callCount(), 1);
  assert.equal(d.receipts.mock.callCount(), 1);
  assert.equal(d.bucket.size, 1);
  const reference = encodeURIComponent(token);
  const confirmationUrl =
    'https://shop.example.test/checkout/confirmation/' + reference + '?view=details';
  const trackingUrl = 'https://shop.example.test/track-order?reference=' + reference;
  const links = orderMail.map((m, i) => {
    const link = m.htmlbody.match(
      /href="(https:\/\/shop\.example\.test\/(?:checkout\/confirmation\/|track-order\?reference=)[^"]+)"/,
    )?.[1];
    assert.ok(link, m.subject);
    assert.ok(m.textbody.includes(link));
    assert.equal(link, i < 3 ? confirmationUrl : trackingUrl, m.subject);
    return link;
  });
  console.log(
    'Checked one order: S and 2XL, USD 40, one capture, one import, one PDF. Five order emails: ' +
      orderMail.map((m) => m.subject.split(' · ')[0]).join(', '),
  );
  const filename = await buyerVisit({
    launch,
    token,
    inbox,
    bucket: d.bucket,
    links,
    orderMail,
    rows,
    t,
  });
  assert.equal(d.receipts.mock.callCount(), 1);
  assert.equal(notices.filter((n) => n.status === 'sent').length, 5);
  await t.test('downloaded receipt filename includes its order reference', () => {
    assert.equal(filename, 'Codex-Christi-receipt-' + token + '.pdf');
  });
});
