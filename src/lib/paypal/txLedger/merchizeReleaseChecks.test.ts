import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { runMerchizeProductionReadinessChecks } from '@/lib/merchizeFulfillmentOps/runMerchizeProductionReadinessChecks';
import {
  classifyMerchizePushReply,
  pushMerchizeFulfillmentOrderToProduction,
} from '@/lib/merchizeFulfillmentOps/pushMerchizeFulfillmentOrderToProduction';
import { verifyMerchizeFulfillmentPush } from '@/lib/merchizeFulfillmentOps/verifyMerchizeFulfillmentPush';
import { hasExhaustedReleaseReadRetries } from '@/lib/merchizeFulfillmentOps/releaseRetryBudget';
import { expectedReleaseItems } from '@/lib/merchizeFulfillmentOps/releaseItemEvidence';
import { runPaidFulfillmentProcessing } from './runPaidFulfillmentProcessing';

function fixture(t: TestContext) {
  t.mock.timers.enable({ apis: ['Date'], now: new Date() });
  const env = {
    SHOP_OPS_DATA_TARGET: 'dev',
    PAYPAL_TX_LEDGER_NEON_POOLED_DB_DEV_STRING: 'postgresql://fixture:fixture@localhost:1/unused',
    MERCHIZE_FULFILLMENT_OPS_NEON_POOLED_DB_DEV_STRING: 'postgresql://fixture:fixture@localhost:1/unused',
    MERCHIZE_BO_API_BASE_URL: 'https://release.example.test',
    MERCHIZE_API_KEY: 'fixture-only',
    MERCHIZE_FULFILLMENT_PUSH_ENABLED: 'true',
    ORDER_RECOVERY_ADMIN_EMAILS: 'ops@example.test',
  };
  for (const [key, value] of Object.entries(env)) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
  const ops = global.__merchizeFulfillmentOpsPrisma__;
  const ledger = global.__paypalTxLedger__;
  t.after(() => {
    global.__merchizeFulfillmentOpsPrisma__ = ops;
    global.__paypalTxLedger__ = ledger;
  });

  const orderToken = 'release-fixture';
  const externalNumber = 'ORD-FIXTURE';
  const order: Record<string, unknown> = {
    id: 'ops-fixture',
    orderToken,
    merchizeOrderId: 'provider-fixture',
    merchizeExternalOrderNumber: externalNumber,
    merchizeIdentifier: 'store-fixture',
    djangoPaymentSaveCustomId: 'payment-fixture',
    productionGateStatus: null,
    duplicateDetectedAt: null,
    pushAcknowledgedAt: null,
    pushVerifiedAt: null,
    lastLookupAt: null,
    lastReadinessCheckAt: null,
    heldAt: null,
  };
  const address = {
    address: '1 Example Lane',
    city: 'Example',
    state: 'CA',
    postal_code: '90001',
    country_code: 'US',
  };
  const purchase = {
    djangoPaymentSaveCustomId: 'payment-fixture',
    djangoOrderIntentOrderId: externalNumber,
    merchizeFulfillmentResponsePayload: { status: 201, success: true, data: { processing_status: 'completed' } },
    canonicalOrderSnapshot: null,
    canonicalOrderSnapshotVersion: null,
    canonicalOrderSnapshotHash: null,
    cartSnapshot: [
      { itemDetail: { sku: 'TEST-M' }, quantity: 1 },
      { itemDetail: { sku: 'TEST-XL' }, quantity: 2 },
    ],
  };
  const provider = {
    paidAt: new Date(Date.now() - 60 * 60_000).toISOString(),
    attention: { success: true, data: [] } as unknown,
    items: [
      { _id: 'line-m', ffm_mapped_catalog_sku: 'TEST-M', quantity: 1 },
      { _id: 'line-xl', ffm_mapped_catalog_sku: 'TEST-XL', quantity: 2 },
    ],
    sendState: { pushed: false, is_failed: false },
    timeout: false,
    confirmOnPush: false,
    requests: 0,
  };
  const paid: Record<string, unknown> = {
    ...purchase, orderToken, status: 'payment_saved',
    createdAt: new Date(), updatedAt: new Date(),
    paypalOrderId: 'paypal-fixture',
    djangoOrderIntentUuid: 'intent-fixture',
    customerName: 'Fixture Buyer', customerEmail: 'buyer@example.test',
    receiptLink: 'https://receipt.example.test/fixture.pdf', receiptFile: 'fixture.pdf',
    authorizePayload: { id: 'paypal-fixture' },
    capturePayload: {
      id: 'capture-fixture', status: 'COMPLETED', amount: { value: '30.00', currency_code: 'USD' },
    },
    shippingSnapshot: {
      shipping_address_line_1: address.address,
      shipping_city: address.city, shipping_state: address.state,
      zip_code: address.postal_code, shipping_country: address.country_code,
    },
    postProcessingLockId: null, postProcessingLockExpiresAt: null, processingCompletedAt: null,
  };
  const alerts: Record<string, unknown>[] = [];
  const buyerNotices: Record<string, unknown>[] = [];
  const attempts: Record<string, unknown>[] = [];
  const db = {
    merchizeFulfillmentAdminAction: { findFirst: async () => null },
    $transaction: async (callback: (arg: unknown) => unknown) => callback(db),
    merchizeFulfillmentOrder: {
      upsert: async ({ update }: { update: Record<string, unknown> }) => {
        assert.equal(update.orderToken, orderToken);
        return order;
      },
      findFirst: async () => ({ ...order }),
      findMany: async ({ include }: { include?: unknown }) => [{
        ...order,
        ...(include ? { syncAttempts: attempts.filter((attempt) =>
          attempt.action === 'push_to_fulfillment' &&
          ['running', 'unconfirmed'].includes(String(attempt.status))) } : {}),
      }],
      update: async ({ data }: { data: Record<string, unknown> }) => Object.assign(order, data),
      updateMany: async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
        const matches = Object.entries(where).every(([key, value]) => order[key] === value);
        if (matches) Object.assign(order, Object.fromEntries(Object.entries(data).filter(([, value]) => value !== undefined)));
        return { count: Number(matches) };
      },
    },
    merchizeFulfillmentItem: { deleteMany: async () => ({ count: 0 }) },
    merchizeFulfillmentSyncAttempt: {
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const attempt = { ...data, id: `attempt-${attempts.length}` };
        attempts.unshift(attempt);
        return attempt;
      },
      update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const attempt = attempts.find(({ id }) => id === where.id);
        assert.ok(attempt);
        return Object.assign(attempt, data);
      },
      findFirst: async ({ where }: { where: { action: string; status: { in: string[] } } }) =>
        attempts.find(({ action, status }) => action === where.action && where.status.in.includes(String(status))),
      findMany: async ({ where, take }: { where: { action: string }; take: number }) =>
        attempts.filter(({ action }) => action === where.action).slice(0, take),
    },
  };
  global.__merchizeFulfillmentOpsPrisma__ = db as unknown as NonNullable<typeof ops>;
  const ledgerDb = {
    $transaction: async (callback: (arg: unknown) => unknown) => callback(ledgerDb),
    paypalIntent: {
      findUnique: async ({ select }: { select?: Record<string, unknown> }) =>
        !select ? structuredClone(paid) : select.cartSnapshot ? purchase : null,
      updateMany: async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
        assert.equal(where.orderToken, orderToken);
        assert.ok(!('capturePayload' in data), 'Recovery must never rewrite the saved payment');
        if (where.postProcessingLockId !== undefined && where.postProcessingLockId !== paid.postProcessingLockId) {
          return { count: 0 };
        }
        Object.assign(paid, Object.fromEntries(Object.entries(data).filter(([, value]) => value !== undefined)));
        return { count: 1 };
      },
    },
    paidOrderRecoveryProjection: { delete: async () => ({}) },
    adminNotificationOutbox: {
      createMany: async ({ data }: { data: Record<string, unknown>[] }) => {
        alerts.push(...data);
        return { count: data.length };
      },
      findMany: async () => [],
    },
    customerNotificationOutbox: {
      createMany: async ({ data }: { data: Record<string, unknown>[] }) => {
        assert.ok(order.pushVerifiedAt instanceof Date, 'No customer notice before release is verified');
        buyerNotices.push(...data);
        return { count: data.length };
      },
    },
  };
  global.__paypalTxLedger__ = ledgerDb as unknown as NonNullable<typeof ledger>;

  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    // Two independent observations must not accidentally share a millisecond in this in-memory provider.
    t.mock.timers.tick(1);
    const url = new URL(String(input));
    assert.equal(url.origin, 'https://release.example.test', 'Only the fake provider is allowed');
    if (url.pathname === '/order/external/orders/push') {
      assert.equal(init?.method, 'POST');
      provider.requests++;
      if (provider.timeout) throw new Error('Fixture lost the reply');
      if (provider.confirmOnPush) provider.sendState.pushed = true;
      return Response.json({ success: true, data: true });
    }
    if (url.pathname === '/order/external/orders/list-orders-ticket') {
      assert.equal(init?.method, 'POST');
      return Response.json({ success: true, data: [] });
    }
    assert.equal(init?.method, 'GET');
    switch (url.pathname) {
      case '/order/orders/provider-fixture':
        return Response.json({ success: true, data: {
          validate_shipping_address: 'valid', order_status: 'open', artwork_status: 'ready', paid_at: provider.paidAt,
        } });
      case '/order/orders/provider-fixture/buyerdetails':
        return Response.json({ success: true, data: address });
      case '/order/orders/provider-fixture/unfulfilled':
        return Response.json({ success: true, data: provider.items });
      case '/order/orders/provider-fixture/require-attention':
        return Response.json(provider.attention);
      case '/order/orders/provider-fixture/send-to-fulfillment-date':
        return Response.json({ success: true, data: provider.sendState });
      case '/order/external/orders/order-detail':
        return Response.json({ success: true, data: {
          _id: order.merchizeOrderId, external_number: externalNumber, order_status: 'unfulfilled',
        } });
      case '/order/external/orders/order-invoice':
      case '/order/external/orders/order-progress':
      case '/order/external/orders/tracking':
      case '/order/orders/provider-fixture/address-suggestion':
      case '/order/orders/provider-fixture/histories':
      case '/order/orders/provider-fixture/transaction-fee':
      case '/order/get-order-progress/provider-fixture':
        return Response.json({ success: true, data: [] });
      default:
        assert.fail(`Unexpected fake request: ${url.pathname}`);
    }
  });

  return {
    order, provider, purchase, orderToken, paid, alerts, buyerNotices,
    check: (allowStaleOrderManualRelease = false) => runMerchizeProductionReadinessChecks(
      orderToken, { expectedBuyerAddress: address, allowStaleOrderManualRelease },
    ),
    push: () => pushMerchizeFulfillmentOrderToProduction({ orderToken, merchizeExternalOrderNumber: externalNumber }),
    verify: () => verifyMerchizeFulfillmentPush(orderToken, { retryDelaysMs: [0] }),
  };
}

test('pre-release evidence must match the linked purchase even with an age override', async (t) => {
  const f = fixture(t);
  const matched = await f.check();
  assert.ok(matched.ok && matched.readiness.ready);
  f.provider.items[1].quantity = 1;
  const wrongQuantity = await f.check(true);
  assert.ok(wrongQuantity.ok && !wrongQuantity.readiness.ready);
  assert.equal(wrongQuantity.readiness.primaryBlocker?.code, 'MERCHIZE_RELEASE_ITEMS_MISMATCH');
  await assert.rejects(f.push(), { code: 'MERCHIZE_PUSH_READINESS_REQUIRED' });
  assert.equal(f.provider.requests, 0);

  f.provider.items[1].quantity = 2;
  f.purchase.djangoPaymentSaveCustomId = 'another-purchase';
  const unlinked = await f.check(true);
  assert.ok(unlinked.ok && !unlinked.readiness.ready);
  assert.equal(unlinked.readiness.primaryBlocker?.code, 'MERCHIZE_RELEASE_ITEMS_UNVERIFIED');
});

test('a lost push reply cannot be sent again and readiness cannot certify a release', async (t) => {
  const f = fixture(t);
  const before = await f.check();
  assert.ok(before.ok && before.readiness.ready);
  f.provider.timeout = true;
  assert.equal(await f.push(), 'unconfirmed');
  assert.equal(f.provider.requests, 1);
  assert.equal(f.order.pushVerifiedAt, null);

  for (let i = 0; i < 4; i++) {
    const retry = await f.check();
    assert.ok(retry.ok && retry.hasUnconfirmedPush);
    assert.equal(f.order.productionGateStatus, 'push_verification_pending');
    assert.equal((await f.verify()).status, 'pending');
    assert.equal(await hasExhaustedReleaseReadRetries(f.orderToken, 'push_verification'), i === 3);
  }
  await assert.rejects(async () => {
    f.order.lastLookupAt = null;
    await f.push();
  }, { code: 'MERCHIZE_PUSH_READINESS_REQUIRED' });
  assert.equal(f.provider.requests, 1);

  f.provider.sendState = { pushed: true, is_failed: true };
  const conflict = await f.check();
  assert.ok(conflict.ok && !conflict.readiness.ready);
  assert.equal((await f.verify()).status, 'pending');
  assert.equal(f.order.pushVerifiedAt, null);
  f.provider.sendState.is_failed = false;
  const reported = await f.check();
  assert.ok(reported.ok && reported.readiness.status === 'already_pushed');
  assert.equal(f.order.pushVerifiedAt, null, 'Readiness is not independent confirmation');
  assert.equal((await f.verify()).status, 'verified');
  assert.ok(Reflect.get(f.order, 'pushVerifiedAt') instanceof Date);
  assert.equal(f.provider.requests, 1);
});

test('failed attention reads use a bounded retry budget, reset by usable evidence', async (t) => {
  const f = fixture(t);
  f.provider.attention = { success: false, data: [] };
  for (let i = 0; i < 4; i++) {
    const pending = await f.check();
    assert.ok(pending.ok && pending.readiness.status === 'pending');
    assert.equal(await hasExhaustedReleaseReadRetries(f.orderToken, 'production_readiness'), i === 3);
  }
  f.provider.attention = { success: true, data: [] };
  const ready = await f.check();
  assert.ok(ready.ok && ready.readiness.ready);
  assert.equal(await hasExhaustedReleaseReadRetries(f.orderToken, 'production_readiness'), false);
  assert.equal(f.provider.requests, 0);
});

test('the recovery worker stops and queues one admin alert after repeated unreadable release evidence', async (t) => {
  const f = fixture(t);
  f.provider.attention = { success: false, data: [] };
  for (let i = 0; i < 4; i++) {
    await runPaidFulfillmentProcessing(f.orderToken, { triggerSource: 'recovery_scanner' });
    assert.equal(f.paid.status, i < 3 ? 'payment_saved' : 'fulfillment_attention_required',
      JSON.stringify({ code: f.paid.lastErrorCode, message: f.paid.lastErrorMessage }));
    assert.equal(f.paid.lastErrorCode, 'MERCHIZE_ATTENTION_CHECK_UNVERIFIED');
    assert.equal(f.alerts.length, i < 3 ? 0 : 1);
  }
  assert.match(JSON.stringify(f.alerts), /Automatic checks stopped after repeated attempts/u);
  assert.equal(f.provider.requests, 0);
  assert.equal(f.buyerNotices.length, 0);
});

for (const manual of [false, true]) {
  test(`${manual ? 'manual' : 'automatic'} release queues one notice only after independent confirmation`, async (t) => {
    const f = fixture(t);
    f.provider.confirmOnPush = true;
    if (manual) {
      f.provider.paidAt = new Date(Date.now() - 8 * 24 * 60 * 60_000).toISOString();
      process.env.MERCHIZE_FULFILLMENT_PUSH_ENABLED = 'false';
      await runPaidFulfillmentProcessing(f.orderToken, { triggerSource: 'recovery_scanner' });
      assert.equal(f.paid.lastErrorCode, 'MERCHIZE_MANUAL_RELEASE_REQUIRED');
      assert.equal(f.provider.requests, 0);
    }
    const options = manual ? {
      triggerSource: 'manual_admin' as const,
      executionScope: 'merchize_fulfillment_only' as const,
      allowStaleMerchizeOrderManualRelease: true,
      overrideMerchizeFulfillmentPushDisabled: true,
    } : { triggerSource: 'recovery_scanner' as const };
    const originalReceipt = f.paid.receiptLink;
    await runPaidFulfillmentProcessing(f.orderToken, options);
    assert.equal(f.paid.status, 'completed');
    assert.equal(f.paid.receiptLink, originalReceipt);
    assert.equal(f.provider.requests, 1);
    assert.equal(f.buyerNotices.length, 1);
    await runPaidFulfillmentProcessing(f.orderToken, options);
    assert.equal(f.provider.requests, 1);
    assert.equal(f.buyerNotices.length, 1);
  });
}

test('contradictory provider release evidence records a read-back hold even without a local push', async (t) => {
  const f = fixture(t);
  f.provider.sendState = { pushed: true, is_failed: true };
  const conflict = await f.check();
  assert.ok(conflict.ok && conflict.hasUnconfirmedPush);
  assert.equal(conflict.readiness.providerPushState, 'unknown');
  assert.equal(f.order.productionGateStatus, 'push_verification_pending');
  f.provider.sendState = { pushed: false, is_failed: false };
  const next = await f.check();
  assert.ok(next.ok && next.hasUnconfirmedPush);
  assert.equal(f.order.productionGateStatus, 'push_verification_pending');
  assert.equal((await f.verify()).status, 'pending');
  await assert.rejects(f.push(), { code: 'MERCHIZE_PUSH_READINESS_REQUIRED' });
  assert.equal(f.provider.requests, 0);
});

test('a partially populated canonical snapshot must not fall back to legacy cart lines', () => {
  assert.equal(expectedReleaseItems({
    canonicalOrderSnapshot: null,
    canonicalOrderSnapshotVersion: 'canonical',
    canonicalOrderSnapshotHash: null,
    cartSnapshot: [{ itemDetail: { sku: 'TEST-M' }, quantity: 1 }],
  }), null);
});

test('an inconsistent command reply does not prove the push was rejected', () => {
  assert.equal(classifyMerchizePushReply({ success: false, data: true }), 'unconfirmed');
  assert.equal(classifyMerchizePushReply({ success: true, data: false }), 'unconfirmed');
  assert.equal(classifyMerchizePushReply({ success: false, data: false }), 'rejected');
});
