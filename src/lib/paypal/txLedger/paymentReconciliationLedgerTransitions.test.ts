import assert from 'node:assert/strict';
import test, { describe, type TestContext } from 'node:test';
import {
  finalizeCanonicalOrderSnapshot,
  type CanonicalOrderSnapshotLedgerEnvelope,
} from '@/lib/paypal/orderSnapshot/canonicalize';
import {
  CANONICAL_ORDER_SNAPSHOT_HASH_ALGORITHM,
  CANONICAL_ORDER_SNAPSHOT_VERSION,
  type CanonicalOrderSnapshot,
} from '@/lib/paypal/orderSnapshot/types';
import {
  getPayPalAuthorizationMoney,
  getPayPalCaptureMoney,
  reconcileCanonicalPayPalPaymentChain,
  reconcileCanonicalPayPalAuthorization,
  reconcileCanonicalPayPalCapture,
} from './canonicalPaymentReconciliation';
import {
  buildPayPalOrderCreatePayload,
  type BuildPayPalOrderCreatePayloadInput,
} from '../createPayPalOrderPayload';
import { commitOptimisticLedgerTransition } from './optimisticLedgerTransition';
import {
  attachPayPalAuthorizationEvidence,
  getProcessingAuthorizePayload,
} from './paymentReconciliationEvidence';
import {
  buildMissingPaymentReferenceLedgerDecision,
  buildReconciledAuthorizationLedgerDecision,
  buildReconciledCaptureLedgerDecision,
} from './paymentReconciliationLedgerTransitions';
import type { PaymentLedgerRow } from './paymentReconciliationTypes';
import { PAYPAL_LEDGER_STATUS } from './status';
import { hasChangedPayPalReviewAddress } from './payPalReviewAddress';
import {
  buildPayPalAuthorizationFailureLedgerTransition,
  buildPayPalAuthorizationLedgerTransition,
  type PayPalAuthorizationTransitionRow,
} from './payPalAuthorizationLedgerTransition';
import { reconcilePayPalMoney } from './payPalMoneyReconciliation';
import { getCanonicalPaymentProjectionState } from './canonicalPaymentProjectionState';
import {
  mapLedgerToProcessingState,
  type PayPalTxPaymentStatusResponse,
} from './mapLedgerToProcessingState';
import { isPaymentReconciliationCandidate } from './paymentReconciliationDashboard';
import { OrdersController, PaymentsController } from '@paypal/paypal-server-sdk';
import { NextRequest } from 'next/server';
import { createRequestStoreForAPI } from 'next/dist/server/async-storage/request-store';
import {
  workAsyncStorage,
  type WorkStore,
} from 'next/dist/server/app-render/work-async-storage.external';
import { workUnitAsyncStorage } from 'next/dist/server/app-render/work-unit-async-storage.external';
import { POST as capture } from '@/app/api/paypal/orders/capture/route';
import { POST as authorize } from '@/app/api/paypal/orders/authorize/route';
import { POST as receiveWebhook } from '@/app/api/paypal/webhooks/ledger-transaction-events/route';
import { checkoutGrantCookieName, createCheckoutGrant } from '@/lib/shop/checkout/checkoutProof';
import type { PrismaClient } from '@/lib/prisma/shop/paypal/txLedger/generated/paypalTxLedger/client';
import { canonicalReviewItemsHash } from '@/lib/shop/checkout/checkoutReviewLines';
import {
  mockPayPalCheckoutLookup,
  mockSavedCheckoutCatalog,
} from '@/lib/shop/checkout/paypalCheckoutRecoveryTestSupport';
import { setupMixedSizeCheckout } from './testFixtures/mixedSizeCheckout';
import { runPayPalRecoveryScanner, runSelectedPayPalRecoveryScanner } from './recoveryScanner';
import { runPaidFulfillmentProcessing } from './runPaidFulfillmentProcessing';
import {
  runPayPalPaymentReconciliationScanner,
  runSelectedPayPalPaymentReconciliation,
} from './paymentReconciliation';
import { getCustomerRecoveryRequestState } from '@/lib/shop/checkout/customerRecoveryRequestServer';

describe('PayPal mode isolation', () => {
  async function fakeCheckout(t: TestContext) {
    const fixture = await setupMixedSizeCheckout(t);
    Object.assign(process.env, {
      PAYPAL_PAYMENT_MODE: 'live',
      PAYPAL_LIVE_CLIENT_ID: 'fake-live-client',
      PAYPAL_LIVE_CLIENT_SECRET: 'fake-live-secret',
      PAYPAL_LIVE_PRODUCTION_WEBHOOK_ID: 'fake-live-webhook',
      PAYPAL_LIVE_WEBHOOK_PROCESSING_OWNER: 'live_production',
      PAYPAL_LEDGER_WEBHOOK_ACTIVATION_SOURCE: 'env',
      PAYPAL_WEBHOOK_SIGNATURE_VERIFICATION: 'required',
    });
    const response = await fixture.start();
    assert.equal(response.status, 200);
    const { data } = await response.json();
    const row = fixture.rows[0];
    assert.equal(row.paypalPaymentMode, 'live', 'Record the server mode at intent creation');
    return { fixture, row, pay: fixture.payWithGrant(data.orderToken, response) };
  }

  test('live recovery accepts a matching live order without picking up sandbox or unknown rows', async (t) => {
    const { fixture, row, pay } = await fakeCheckout(t);
    assert.equal((await pay('authorize')).status, 200);
    assert.equal((await pay('capture')).status, 200);
    row.updatedAt = new Date(Date.now() - 180_000);

    for (const mode of ['sandbox', null, 'LIVE']) {
      row.paypalPaymentMode = mode;
      const before = structuredClone(row);
      const token = String(row.orderToken);
      assert.deepEqual((await runPayPalRecoveryScanner()).candidates, []);
      const selected = await runSelectedPayPalRecoveryScanner({ orderTokens: [token] });
      assert.deepEqual(selected.results, []);
      assert.equal(selected.skipped.length, 1);
      await assert.rejects(runPaidFulfillmentProcessing(token, { triggerSource: 'manual_admin' }), {
        code: 'PAYPAL_PAYMENT_MODE_MISMATCH',
      });
      for (const response of [await fixture.start(), await pay('authorize'), await pay('capture')]) {
        assert.equal(response.status, 409);
        assert.equal((await response.json()).code, 'PAYPAL_PAYMENT_MODE_MISMATCH');
      }
      assert.deepEqual(row, before);
    }
    assert.equal(fixture.createPayment.mock.callCount(), 1);
    assert.equal(fixture.authorizePayment.mock.callCount(), 1);
    assert.equal(fixture.capturePayment.mock.callCount(), 1);
    assert.equal(fixture.receipts.mock.callCount(), 0);
    assert.deepEqual(fixture.djangoWrites, []);

    row.paypalPaymentMode = 'live';
    process.env.PAYPAL_PAYMENT_MODE = 'sandbox';
    assert.deepEqual((await runPayPalRecoveryScanner({ dryRun: true })).candidates, []);
    process.env.PAYPAL_PAYMENT_MODE = 'live';
    const run = await runPayPalRecoveryScanner();
    assert.deepEqual(run.candidates.map(({ orderToken }) => orderToken), [row.orderToken]);
    assert.equal(fixture.receipts.mock.callCount(), 1);
    assert.deepEqual(fixture.djangoWrites, ['/orders/order-payment', '/orders/process/paid-1']);
    assert.equal(fixture.capturePayment.mock.callCount(), 1);

  });

  test('live reconciliation only looks up a saved live payment, even after a candidate changes', async (t) => {
    const { row, pay, fixture } = await fakeCheckout(t);
    assert.equal((await pay('authorize')).status, 200);
    row.updatedAt = new Date(Date.now() - 180_000);
    const lookup = t.mock.method(OrdersController.prototype, 'getOrder', async () => {
      throw new Error('Fake PayPal lookup unavailable');
    });
    const authorizationLookup = t.mock.method(PaymentsController.prototype, 'getAuthorizedPayment', async () => {
      throw new Error('Fake PayPal authorization lookup unavailable');
    });
    for (const mode of ['sandbox', null, 'LIVE']) {
      row.paypalPaymentMode = mode;
      assert.deepEqual((await runPayPalPaymentReconciliationScanner()).candidates, []);
      const selected = await runSelectedPayPalPaymentReconciliation({
        orderTokens: [String(row.orderToken)],
      });
      assert.deepEqual(selected.candidates, []);
      assert.equal(selected.skipped.length, 1);
    }
    assert.equal(lookup.mock.callCount(), 0);
    assert.equal(authorizationLookup.mock.callCount(), 0);
    row.paypalPaymentMode = 'live';
    const table = global.__paypalTxLedger__!.paypalIntent;
    const load = table.findUnique.bind(table);
    const changed = t.mock.method(table, 'findUnique', async (query: Parameters<typeof load>[0]) => {
      const current = await load(query);
      return current && { ...current, paypalPaymentMode: null };
    });
    assert.equal((await runPayPalPaymentReconciliationScanner()).skipped.length, 1);
    assert.equal(lookup.mock.callCount(), 0);
    changed.mock.restore();
    const result = await runPayPalPaymentReconciliationScanner();
    assert.equal(result.candidates.length, 1);
    assert.equal(result.results[0].action, 'scanner_failed');
    assert.equal(lookup.mock.callCount(), 1);
    assert.equal(authorizationLookup.mock.callCount(), 1);
    assert.equal(fixture.capturePayment.mock.callCount(), 0);
    assert.deepEqual(fixture.djangoWrites, []);
  });

  test('a verified live webhook and buyer recovery do not change a sandbox or unknown order', async (t) => {
    const { fixture, row, pay } = await fakeCheckout(t);
    assert.equal((await pay('authorize')).status, 200);
    assert.equal((await pay('capture')).status, 200);
    const verify = t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      assert.equal(url.origin, 'https://api-m.paypal.com');
      if (url.pathname === '/v1/oauth2/token') return Response.json({ access_token: 'fake' });
      assert.equal(url.pathname, '/v1/notifications/verify-webhook-signature');
      return Response.json({ verification_status: 'SUCCESS' });
    });
    const events = global.__paypalTxLedger__!.paypalWebhookEvent;
    for (const mode of ['sandbox', null]) {
      row.paypalPaymentMode = mode;
      const before = structuredClone(row);
      const eventId = `fixture-webhook-${mode}`;
      const response = await receiveWebhook(new Request('https://example.test/webhook', {
        method: 'POST',
        headers: {
          'paypal-auth-algo': 'fake', 'paypal-cert-url': 'https://example.test/signature',
          'paypal-transmission-id': 'fake', 'paypal-transmission-sig': 'fake',
          'paypal-transmission-time': 'fake',
        },
        body: JSON.stringify({
          id: eventId, event_type: 'PAYMENT.CAPTURE.REFUNDED',
          resource: { custom_id: row.orderToken },
        }),
      }));
      assert.equal(response.status, 200);
      assert.equal((await events.findUnique({ where: { eventId } }))?.processingStatus, 'ignored');
      const read = await global.__paypalTxLedger__!.paypalIntent.findUnique({
        where: { orderToken: String(row.orderToken) },
      });
      assert.equal(getCustomerRecoveryRequestState(read!), 'review_required');
      assert.deepEqual(row, before);
    }
    assert.equal(verify.mock.callCount(), 4);
    assert.equal(fixture.receipts.mock.callCount(), 0);
    assert.deepEqual(fixture.djangoWrites, []);
  });
});

function usdOrderSnapshot() {
  return finalizeCanonicalOrderSnapshot({
    version: CANONICAL_ORDER_SNAPSHOT_VERSION,
    hashAlgorithm: CANONICAL_ORDER_SNAPSHOT_HASH_ALGORITHM,
    createdAt: '2026-08-06T00:00:00.000Z',
    destination: { countryIso3: 'USA', region: 'CA' },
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
        title: 'Product',
        selectedOptions: [],
        imageUrl: 'https://example.test/product.jpg',
        quantity: 1,
        unitAmount: { currency: 'USD', value: '20.00' },
        lineAmount: { currency: 'USD', value: '20.00' },
        shippingAllocation: { currency: 'USD', value: '5.00' },
      },
    ],
    subtotal: { currency: 'USD', value: '20.00' },
    shipping: { currency: 'USD', value: '5.00' },
    total: { currency: 'USD', value: '25.00' },
  });
}

function canonicalRow(
  overrides: Partial<Pick<PaymentLedgerRow, 'status' | 'authorizePayload'>> = {},
): PaymentLedgerRow {
  const snapshot = usdOrderSnapshot();

  return {
    orderToken: 'order-token',
    paypalOrderId: 'paypal-order',
    paypalAuthorizationId: 'authorization-id',
    customerName: 'Customer',
    customerEmail: 'customer@example.test',
    initialCurrency: 'USD',
    canonicalOrderSnapshot: snapshot,
    canonicalOrderSnapshotVersion: snapshot.version,
    canonicalOrderSnapshotHash: snapshot.hash,
    authorizePayload: {
      purchaseUnits: [
        {
          customId: 'order-token',
          payments: {
            authorizations: [
              {
                id: 'authorization-id',
                amount: { value: '25.00', currencyCode: 'USD' },
              },
            ],
          },
        },
      ],
    },
    capturePayload: null,
    status: PAYPAL_LEDGER_STATUS.AUTHORIZED,
    lastErrorCode: null,
    lastErrorMessage: null,
    processingCompletedAt: null,
    createdAt: new Date('2026-08-06T00:00:00.000Z'),
    updatedAt: new Date('2026-08-06T00:01:00.000Z'),
    ...overrides,
  };
}

const matchingCapture = {
  id: 'capture-id',
  status: 'COMPLETED',
  finalCapture: true,
  amount: { value: '25.00', currencyCode: 'USD' },
};

describe('PayPal evidence resolution', () => {
  const postCaptureOrder = {
    id: 'paypal-order',
    purchaseUnits: [
      {
        customId: 'order-token',
        amount: { value: '25.00', currencyCode: 'USD' },
        payments: { captures: [] },
      },
    ],
  };

  const missingAuthorization = { status: PAYPAL_LEDGER_STATUS.ERROR, authorizePayload: null };

  test('combines a post-capture order/customId shape with direct authorization evidence', () => {
    const row = canonicalRow(missingAuthorization);
    const authorizePayload = getProcessingAuthorizePayload({
      row,
      orderPayload: postCaptureOrder,
      paymentPayload: matchingCapture,
      authorizationPayload: {
        id: 'authorization-id',
        status: 'CAPTURED',
        amount: { value: '25.00', currencyCode: 'USD' },
      },
    });

    assert.deepEqual(getPayPalAuthorizationMoney(authorizePayload), {
      value: '25.00',
      currency: 'USD',
    });
    assert.equal(
      reconcileCanonicalPayPalPaymentChain(row, authorizePayload, matchingCapture).ok,
      true,
    );
  });

  test('preserves stored authorization proof when a newer order response omits it', () => {
    const row = canonicalRow({ status: PAYPAL_LEDGER_STATUS.ERROR });

    const authorizePayload = getProcessingAuthorizePayload({
      row,
      orderPayload: postCaptureOrder,
      paymentPayload: matchingCapture,
    });

    assert.deepEqual(getPayPalAuthorizationMoney(authorizePayload), {
      value: '25.00',
      currency: 'USD',
    });
  });

  test('does not invent authorization proof from a post-capture order total', () => {
    const row = canonicalRow(missingAuthorization);
    const authorizePayload = getProcessingAuthorizePayload({
      row,
      orderPayload: postCaptureOrder,
      paymentPayload: matchingCapture,
    });

    assert.equal(getPayPalAuthorizationMoney(authorizePayload), null);
    const chain = reconcileCanonicalPayPalPaymentChain(row, authorizePayload, matchingCapture);
    assert.equal(chain.ok, false);
    assert.equal(chain.failedAt, 'authorization');
  });

  test('refreshes nested order authorization money from direct webhook evidence', () => {
    const storedOrder = {
      ...postCaptureOrder,
      purchaseUnits: [
        {
          ...postCaptureOrder.purchaseUnits[0],
          payments: {
            authorizations: [
              {
                id: 'authorization-id',
                amount: { value: '25.00', currencyCode: 'USD' },
              },
            ],
          },
        },
      ],
    };

    const refreshed = attachPayPalAuthorizationEvidence(storedOrder, {
      id: 'authorization-id',
      amount: { value: '24.99', currencyCode: 'USD' },
    });

    assert.deepEqual(getPayPalAuthorizationMoney(refreshed), {
      value: '24.99',
      currency: 'USD',
    });
  });
});

describe('PayPal reconciliation transitions', () => {
  test('direct authorization reconciliation checks its order address and preserves a mismatch', () => {
    const current = canonicalRow();
    current.shippingSnapshot = {
      shipping_address_line_1: '12 Example Street',
      shipping_city: 'Example City',
      shipping_state: 'CA',
      zip_code: '90001',
      shipping_country: 'USA',
    };
    const payment = {
      id: 'authorization-id',
      status: 'CREATED',
      amount: { value: '25.00', currencyCode: 'USD' },
    };
    const order = {
      purchaseUnits: [
        {
          customId: current.orderToken,
          shipping: {
            address: {
              addressLine1: '99 Changed Street',
              adminArea2: 'Example City',
              adminArea1: 'CA',
              postalCode: '90001',
              countryCode: 'US',
            },
          },
        },
      ],
    };
    const first = buildReconciledAuthorizationLedgerDecision({
      row: current,
      payload: payment,
      orderPayload: order,
    });
    assert.equal(first.errorCode, 'PAYPAL_REVIEW_ADDRESS_CHANGED');
    assert.equal(first.shouldResumeFulfillment, false);
    const retained = buildReconciledAuthorizationLedgerDecision({
      row: { ...current, ...first.data } as PaymentLedgerRow,
      payload: payment,
    });
    assert.equal(retained.errorCode, 'PAYPAL_REVIEW_ADDRESS_CHANGED');
    assert.equal(retained.shouldResumeFulfillment, false);
  });

  test('a matching stored order amount cannot replace missing direct authorization evidence', () => {
    const result = buildReconciledAuthorizationLedgerDecision({
      row: canonicalRow(),
      payload: { id: 'authorization-id', status: 'CREATED' },
    });
    assert.equal(result.errorCode, 'PAYPAL_AUTHORIZATION_AMOUNT_MISMATCH');
    assert.equal(result.shouldResumeFulfillment, false);
  });

  test('matching reconciliation authorization and capture cannot erase a durable auth mismatch', () => {
    const mismatch = {
      ...canonicalRow(),
      status: PAYPAL_LEDGER_STATUS.ERROR,
      authorizePayload: {
        id: 'authorization-id',
        amount: { value: '24.99', currencyCode: 'USD' },
      },
      lastErrorCode: 'PAYPAL_AUTHORIZATION_AMOUNT_MISMATCH',
      lastErrorMessage: 'Authorization mismatch',
    };
    const authorization = buildReconciledAuthorizationLedgerDecision({
      row: mismatch,
      payload: {
        id: 'authorization-id',
        status: 'CREATED',
        amount: { value: '25.00', currencyCode: 'USD' },
      },
    });
    const afterAuthorization = {
      ...mismatch,
      ...authorization.data,
    } as PaymentLedgerRow;
    const capture = buildReconciledCaptureLedgerDecision({
      row: afterAuthorization,
      payload: matchingCapture,
      authorizationPayload: {
        id: 'authorization-id',
        status: 'CAPTURED',
        amount: { value: '25.00', currencyCode: 'USD' },
      },
    });

    assert.equal(authorization.status, PAYPAL_LEDGER_STATUS.ERROR);
    assert.deepEqual(getPayPalAuthorizationMoney(authorization.data.authorizePayload), {
      value: '24.99',
      currency: 'USD',
    });
    assert.equal(capture.status, PAYPAL_LEDGER_STATUS.ERROR);
    assert.equal(capture.errorCode, 'PAYPAL_AUTHORIZATION_AMOUNT_MISMATCH');
    assert.equal(capture.shouldResumeFulfillment, false);
  });

  test('a capture CAS retry preserves a concurrently committed signed capture mismatch', async () => {
    const initial = canonicalRow();
    const signedMismatch = {
      ...initial,
      status: PAYPAL_LEDGER_STATUS.ERROR,
      capturePayload: {
        id: 'mismatched-capture-id',
        status: 'COMPLETED',
        finalCapture: true,
        amount: { value: '24.99', currencyCode: 'USD' },
      },
      lastErrorCode: 'PAYPAL_CAPTURE_AMOUNT_MISMATCH',
      lastErrorMessage: 'Capture mismatch',
    };
    let loadCount = 0;
    const committed = await commitOptimisticLedgerTransition({
      load: async () => (loadCount++ === 0 ? initial : signedMismatch),
      build: (row) => buildReconciledCaptureLedgerDecision({ row, payload: matchingCapture }),
      commit: async (_row, decision) => decision.status === PAYPAL_LEDGER_STATUS.ERROR,
    });

    assert.equal(committed.attempts, 2);
    assert.equal(committed.transition.errorCode, 'PAYPAL_CAPTURE_AMOUNT_MISMATCH');
    assert.equal(committed.transition.shouldResumeFulfillment, false);
    assert.deepEqual(getPayPalCaptureMoney(committed.transition.data.capturePayload), {
      value: '24.99',
      currency: 'USD',
    });
  });

  test('a durable authorization mismatch retains an already completed capture evidence set', () => {
    const signedEvidence = {
      ...canonicalRow(),
      status: PAYPAL_LEDGER_STATUS.ERROR,
      authorizePayload: {
        id: 'authorization-id',
        amount: { value: '24.99', currencyCode: 'USD' },
      },
      capturePayload: {
        id: 'signed-capture-id',
        status: 'COMPLETED',
        finalCapture: true,
        amount: { value: '24.99', currencyCode: 'USD' },
      },
      lastErrorCode: 'PAYPAL_AUTHORIZATION_AMOUNT_MISMATCH',
      lastErrorMessage: 'Authorization mismatch',
    };
    const transition = buildReconciledCaptureLedgerDecision({
      row: signedEvidence,
      payload: matchingCapture,
    });

    assert.equal(transition.errorCode, 'PAYPAL_AUTHORIZATION_AMOUNT_MISMATCH');
    assert.equal(transition.shouldResumeFulfillment, false);
    assert.deepEqual(getPayPalCaptureMoney(transition.data.capturePayload), {
      value: '24.99',
      currency: 'USD',
    });
  });

  test('fresh ledger authorization identity wins over a conflicting fetched identity', () => {
    const transition = buildReconciledAuthorizationLedgerDecision({
      row: canonicalRow(),
      payload: {
        id: 'stale-authorization-id',
        status: 'CREATED',
        amount: { value: '25.00', currencyCode: 'USD' },
      },
    });

    assert.equal(transition.data.paypalAuthorizationId, 'authorization-id');
  });

  test('matching reconciliation observations preserve advanced payment state without resuming', () => {
    const advanced = {
      ...canonicalRow(),
      status: PAYPAL_LEDGER_STATUS.PAYMENT_SAVED,
      capturePayload: matchingCapture,
      lastErrorCode: 'FULFILLMENT_RETRY_REQUIRED',
      lastErrorMessage: 'Keep this fulfillment evidence.',
    };
    const capture = buildReconciledCaptureLedgerDecision({
      row: advanced,
      payload: { ...matchingCapture, id: 'stale-matching-capture' },
    });
    const authorization = buildReconciledAuthorizationLedgerDecision({
      row: advanced,
      payload: {
        id: 'stale-authorization',
        status: 'CAPTURED',
        amount: { value: '25.00', currencyCode: 'USD' },
      },
    });

    assert.deepEqual(capture.data, { status: PAYPAL_LEDGER_STATUS.PAYMENT_SAVED });
    assert.equal(capture.shouldResumeFulfillment, false);
    assert.equal(capture.shouldNotify, false);
    assert.deepEqual(authorization.data, { status: PAYPAL_LEDGER_STATUS.PAYMENT_SAVED });
    assert.equal(authorization.shouldNotify, false);
  });

  test('stale incomplete and missing-reference outcomes cannot regress a completed row', () => {
    const completed = {
      ...canonicalRow(),
      status: PAYPAL_LEDGER_STATUS.COMPLETED,
      capturePayload: matchingCapture,
      processingCompletedAt: new Date('2026-08-06T00:05:00.000Z'),
    };
    const incomplete = buildReconciledCaptureLedgerDecision({
      row: completed,
      payload: { id: 'capture-id', status: 'PENDING' },
    });
    const missing = buildMissingPaymentReferenceLedgerDecision(completed);

    assert.deepEqual(incomplete.data, { status: PAYPAL_LEDGER_STATUS.COMPLETED });
    assert.equal(incomplete.shouldResumeFulfillment, false);
    assert.equal(incomplete.shouldNotify, false);
    assert.deepEqual(missing.data, { status: PAYPAL_LEDGER_STATUS.COMPLETED });
    assert.equal(missing.shouldNotify, false);
  });

  test('an order ID alone does not hide a genuinely missing authorization or capture reference', () => {
    const orderOnly = {
      ...canonicalRow(),
      paypalAuthorizationId: null,
      authorizePayload: null,
      capturePayload: null,
      status: PAYPAL_LEDGER_STATUS.INTENT_CREATED,
    };
    const missing = buildMissingPaymentReferenceLedgerDecision(orderOnly);

    assert.equal(missing.ok, false);
    assert.equal(missing.errorCode, 'PAYPAL_PAYMENT_REFERENCE_MISSING');
    assert.equal(missing.status, PAYPAL_LEDGER_STATUS.ERROR);
    assert.equal(missing.shouldNotify, true);
  });
});

describe('Canonical payment chain', () => {
  function canonicalEnvelope(): CanonicalOrderSnapshotLedgerEnvelope {
    const snapshot = finalizeCanonicalOrderSnapshot({
      version: CANONICAL_ORDER_SNAPSHOT_VERSION,
      hashAlgorithm: CANONICAL_ORDER_SNAPSHOT_HASH_ALGORITHM,
      createdAt: '2026-08-06T00:00:00.000Z',
      destination: { countryIso3: 'USA', region: 'CA' },
      currency: 'EUR',
      lines: [
        {
          lineId: 'product-1:variant-1',
          productId: 'product-1',
          variantId: 'variant-1',
          supplierProductId: 'supplier-product-1',
          supplierVariantId: 'supplier-variant-1',
          sku: 'MERCHIZE-SKU-1',
          sellerSku: 'SELLER-SKU-1',
          title: 'Canonical product',
          selectedOptions: [{ name: 'Size', value: 'Large' }],
          imageUrl: 'https://example.test/image.png',
          quantity: 2,
          unitAmount: { currency: 'EUR', value: '25.00' },
          lineAmount: { currency: 'EUR', value: '50.00' },
          shippingAllocation: { currency: 'EUR', value: '7.00' },
        },
      ],
      subtotal: { currency: 'EUR', value: '50.00' },
      shipping: { currency: 'EUR', value: '7.00' },
      total: { currency: 'EUR', value: '57.00' },
    });

    return {
      canonicalOrderSnapshot: snapshot,
      canonicalOrderSnapshotVersion: snapshot.version,
      canonicalOrderSnapshotHash: snapshot.hash,
    };
  }

  const reviewedAddress = {
    shipping_address_line_1: '12 Example Street',
    shipping_address_line_2: 'Unit 4',
    shipping_city: 'Example City',
    shipping_state: 'CA',
    zip_code: '90001-1234',
    shipping_country: 'USA',
  };
  const returnedAddress = {
    addressLine1: '12 Example Street',
    addressLine2: 'Unit 4',
    adminArea2: 'Example City',
    adminArea1: 'CA',
    postalCode: '90001-1234',
    countryCode: 'US',
  };
  const authorizationWithAddress = (address = returnedAddress) => ({
    purchaseUnits: [
      {
        shipping: { address },
        payments: { authorizations: [{ amount: { value: '57.00', currencyCode: 'EUR' } }] },
      },
    ],
  });

  test('returned shipping preserves case, whitespace, postal formatting and country-code equivalence', () => {
    const envelope = { ...canonicalEnvelope(), shippingSnapshot: reviewedAddress };
    const camel = reconcileCanonicalPayPalAuthorization(
      envelope,
      authorizationWithAddress({
        ...returnedAddress,
        addressLine1: ' 12 EXAMPLE  STREET ',
        postalCode: '90001 1234',
        countryCode: 'us',
      }),
    );
    const snake = reconcileCanonicalPayPalAuthorization(envelope, {
      purchase_units: [
        {
          shipping: {
            address: {
              address_line_1: '12 Example Street',
              address_line_2: 'Unit 4',
              admin_area_2: 'Example City',
              admin_area_1: 'CA',
              postal_code: '900011234',
              country_code: 'US',
            },
          },
          payments: { authorizations: [{ amount: { value: '57.00', currency_code: 'EUR' } }] },
        },
      ],
    });
    assert.equal(camel.ok, true);
    assert.equal(snake.ok, true);
  });

  test('the same U.S. state matches full names and postal codes in either direction', () => {
    for (const [savedState, returnedState] of [
      ['California', 'CA'],
      ['CA', 'California'],
      ['  california  ', ' ca '],
      ['cA', 'CALIFORNIA'],
    ]) {
      const envelope = {
        ...canonicalEnvelope(),
        shippingSnapshot: { ...reviewedAddress, shipping_state: savedState },
      };
      const camel = reconcileCanonicalPayPalAuthorization(
        envelope,
        authorizationWithAddress({ ...returnedAddress, adminArea1: returnedState }),
      );
      const snake = reconcileCanonicalPayPalAuthorization(envelope, {
        purchase_units: [
          {
            shipping: {
              address: {
                address_line_1: returnedAddress.addressLine1,
                address_line_2: returnedAddress.addressLine2,
                admin_area_2: returnedAddress.adminArea2,
                admin_area_1: returnedState,
                postal_code: returnedAddress.postalCode,
                country_code: 'US',
              },
            },
            payments: { authorizations: [{ amount: { value: '57.00', currency_code: 'EUR' } }] },
          },
        ],
      });
      assert.equal(camel.ok, true, `${savedState} should match ${returnedState}`);
      assert.equal(snake.ok, true, `${savedState} should match ${returnedState}`);
    }
  });

  test('U.S. alias matching still blocks different, missing, and unrecognized state differences', () => {
    for (const [savedState, returnedState] of [
      ['California', 'NY'],
      ['CA', 'New York'],
      ['California', ''],
      ['', 'CA'],
      ['Calif', 'CA'],
      ['CA', 'Calif'],
      ['Unknown One', 'Unknown Two'],
    ]) {
      const result = reconcileCanonicalPayPalAuthorization(
        {
          ...canonicalEnvelope(),
          shippingSnapshot: { ...reviewedAddress, shipping_state: savedState },
        },
        authorizationWithAddress({ ...returnedAddress, adminArea1: returnedState }),
      );
      assert.equal(result.ok, false, `${savedState} must not match ${returnedState}`);
      assert.equal(result.errorCode, 'PAYPAL_REVIEW_ADDRESS_CHANGED');
    }
  });

  test('U.S. state aliases do not change how non-U.S. regions are compared', () => {
    const saved = { ...reviewedAddress, shipping_country: 'CAN', shipping_state: 'CA' };
    assert.equal(
      hasChangedPayPalReviewAddress(
        saved,
        authorizationWithAddress({
          ...returnedAddress,
          countryCode: 'CA',
          adminArea1: 'California',
        }),
      ),
      true,
    );
    assert.equal(
      hasChangedPayPalReviewAddress(
        { ...saved, shipping_state: 'Ontario' },
        authorizationWithAddress({
          ...returnedAddress,
          countryCode: 'CA',
          adminArea1: ' ontario ',
        }),
      ),
      false,
    );
  });

  test('a changed returned address blocks capture and fulfillment even when payment amounts match', () => {
    const envelope = { ...canonicalEnvelope(), shippingSnapshot: reviewedAddress };
    for (const changed of [
      { addressLine1: '99 Changed Street' },
      { addressLine2: '' },
      { adminArea2: 'Different City' },
      { adminArea1: 'NY' },
      { postalCode: '10001' },
      { countryCode: 'CA' },
    ]) {
      const result = reconcileCanonicalPayPalPaymentChain(
        envelope,
        authorizationWithAddress({ ...returnedAddress, ...changed }),
        {
          id: 'capture-1',
          status: 'COMPLETED',
          amount: { value: '57.00', currencyCode: 'EUR' },
        },
      );
      assert.equal(result.ok, false);
      assert.equal(result.failedAt, 'authorization');
      assert.equal(result.reconciliation?.errorCode, 'PAYPAL_REVIEW_ADDRESS_CHANGED');
      assert.doesNotMatch(result.reconciliation?.reason ?? '', /99 Changed|Different City|10001/u);
    }
  });

  test('a supplied PayPal address needs a complete original saved address', () => {
    const result = reconcileCanonicalPayPalAuthorization(
      {
        ...canonicalEnvelope(),
        shippingSnapshot: { ...reviewedAddress, shipping_city: '' },
      },
      authorizationWithAddress(),
    );
    assert.equal(result.ok, false);
    assert.equal(result.errorCode, 'PAYPAL_REVIEW_ADDRESS_CHANGED');
  });

  test('preserves existing behavior only for an all-null legacy envelope', () => {
    const result = reconcileCanonicalPayPalAuthorization(
      {
        canonicalOrderSnapshot: null,
        canonicalOrderSnapshotVersion: null,
        canonicalOrderSnapshotHash: null,
      },
      null,
    );

    assert.equal(result.ok, true);
    assert.equal(result.mode, 'legacy');
  });

  test('fails closed for partial canonical ledger metadata', () => {
    const envelope = canonicalEnvelope();
    const result = reconcileCanonicalPayPalCapture(
      { ...envelope, canonicalOrderSnapshotHash: null },
      {
        id: 'capture-1',
        status: 'COMPLETED',
        finalCapture: true,
        amount: { value: '57.00', currencyCode: 'EUR' },
      },
    );

    assert.equal(result.ok, false);
    assert.equal(result.errorCode, 'CANONICAL_ORDER_SNAPSHOT_INVALID');
  });

  test('fails closed when external ledger hash metadata does not match the sealed snapshot', () => {
    const result = reconcileCanonicalPayPalAuthorization(
      { ...canonicalEnvelope(), canonicalOrderSnapshotHash: 'f'.repeat(64) },
      { amount: { value: '57.00', currencyCode: 'EUR' } },
    );

    assert.equal(result.ok, false);
    assert.equal(result.errorCode, 'CANONICAL_ORDER_SNAPSHOT_INVALID');
  });

  test('reads authorization money from camelCase, snake_case, and direct resources', () => {
    assert.deepEqual(
      getPayPalAuthorizationMoney({
        purchaseUnits: [
          { payments: { authorizations: [{ amount: { value: '57.00', currencyCode: 'EUR' } }] } },
        ],
      }),
      { value: '57.00', currency: 'EUR' },
    );
    assert.deepEqual(
      getPayPalAuthorizationMoney({
        purchase_units: [
          { payments: { authorizations: [{ amount: { value: '57.00', currency_code: 'EUR' } }] } },
        ],
      }),
      { value: '57.00', currency: 'EUR' },
    );
    assert.deepEqual(
      getPayPalAuthorizationMoney({ amount: { value: '57.00', currency_code: 'EUR' } }),
      { value: '57.00', currency: 'EUR' },
    );
  });

  test('accepts an exact canonical authorization and capture amount', () => {
    const envelope = canonicalEnvelope();
    const authorization = reconcileCanonicalPayPalAuthorization(envelope, {
      amount: { value: '57.0', currencyCode: 'eur' },
    });
    const capture = reconcileCanonicalPayPalCapture(envelope, {
      id: 'capture-1',
      status: 'COMPLETED',
      finalCapture: true,
      amount: { value: '57.00', currencyCode: 'EUR' },
    });

    assert.equal(authorization.ok, true);
    assert.equal(authorization.mode, 'canonical');
    assert.equal(capture.ok, true);
    assert.equal(capture.mode, 'canonical');
  });

  test('returns durable stage-specific codes for value and currency mismatches', () => {
    const envelope = canonicalEnvelope();
    const authorization = reconcileCanonicalPayPalAuthorization(envelope, {
      amount: { value: '56.99', currencyCode: 'EUR' },
    });
    const capture = reconcileCanonicalPayPalCapture(envelope, {
      id: 'capture-1',
      status: 'COMPLETED',
      finalCapture: true,
      amount: { value: '57.00', currencyCode: 'USD' },
    });

    assert.equal(authorization.ok, false);
    assert.equal(authorization.errorCode, 'PAYPAL_AUTHORIZATION_AMOUNT_MISMATCH');
    assert.equal(capture.ok, false);
    assert.equal(capture.errorCode, 'PAYPAL_CAPTURE_AMOUNT_MISMATCH');
  });

  test('canonical evidence with a missing PayPal amount fails instead of becoming legacy', () => {
    const result = reconcileCanonicalPayPalAuthorization(canonicalEnvelope(), {
      status: 'CREATED',
    });

    assert.equal(result.ok, false);
    assert.equal(result.mode, 'canonical');
    assert.equal(result.errorCode, 'PAYPAL_AUTHORIZATION_AMOUNT_MISMATCH');
    assert.equal(result.money?.code, 'ACTUAL_AMOUNT_MISSING');
  });

  test('an exact late capture cannot hide a mismatched authorization', () => {
    const envelope = canonicalEnvelope();
    const result = reconcileCanonicalPayPalPaymentChain(
      envelope,
      { amount: { value: '56.99', currencyCode: 'EUR' } },
      {
        id: 'capture-1',
        status: 'COMPLETED',
        finalCapture: true,
        amount: { value: '57.00', currencyCode: 'EUR' },
      },
    );

    assert.equal(result.ok, false);
    assert.equal(result.failedAt, 'authorization');
    assert.equal(result.reconciliation.errorCode, 'PAYPAL_AUTHORIZATION_AMOUNT_MISMATCH');
  });
});

describe('Authorization transitions', () => {
  test('a later matching authorization cannot replace a saved changed-address incident', () => {
    const current = canonicalRow();
    current.shippingSnapshot = {
      shipping_address_line_1: '12 Example Street',
      shipping_address_line_2: '',
      shipping_city: 'Example City',
      shipping_state: 'CA',
      zip_code: '90001',
      shipping_country: 'USA',
    };
    const changed = {
      amount: { value: '25.00', currencyCode: 'USD' },
      shipping: {
        address: {
          addressLine1: '99 Changed Street',
          adminArea2: 'Example City',
          adminArea1: 'CA',
          postalCode: '90001',
          countryCode: 'US',
        },
      },
    };
    const rejected = buildPayPalAuthorizationLedgerTransition(current, changed);
    assert.equal(rejected.reconciliation.errorCode, 'PAYPAL_REVIEW_ADDRESS_CHANGED');
    const retained = buildPayPalAuthorizationLedgerTransition(
      {
        ...current,
        ...rejected.data,
        authorizePayload: rejected.data.authorizePayload,
      } as PayPalAuthorizationTransitionRow,
      { amount: { value: '25.00', currencyCode: 'USD' } },
    );
    assert.equal(retained.reconciliation.errorCode, 'PAYPAL_REVIEW_ADDRESS_CHANGED');
    assert.deepEqual(retained.data.authorizePayload, changed);
  });

  function canonicalRow(): PayPalAuthorizationTransitionRow {
    const snapshot = usdOrderSnapshot();

    return {
      status: PAYPAL_LEDGER_STATUS.INTENT_CREATED,
      paypalAuthorizationId: null,
      authorizePayload: null,
      canonicalOrderSnapshot: snapshot,
      canonicalOrderSnapshotVersion: snapshot.version,
      canonicalOrderSnapshotHash: snapshot.hash,
      lastErrorCode: null,
      lastErrorMessage: null,
    };
  }

  test('a CAS retry preserves a concurrently committed authorization mismatch', async () => {
    const initial = canonicalRow();
    const mismatch = {
      ...initial,
      status: PAYPAL_LEDGER_STATUS.ERROR,
      paypalAuthorizationId: 'authorization-id',
      authorizePayload: {
        id: 'authorization-id',
        amount: { value: '24.99', currencyCode: 'USD' },
      },
      lastErrorCode: 'PAYPAL_AUTHORIZATION_AMOUNT_MISMATCH',
      lastErrorMessage: 'A signed authorization event did not match the canonical total.',
    };
    const matchingOrderResponse = {
      purchaseUnits: [
        {
          payments: {
            authorizations: [
              {
                id: 'authorization-id',
                amount: { value: '25.00', currencyCode: 'USD' },
              },
            ],
          },
        },
      ],
    };
    let loadCount = 0;
    const committed = await commitOptimisticLedgerTransition({
      load: async () => (loadCount++ === 0 ? initial : mismatch),
      build: (row) => buildPayPalAuthorizationLedgerTransition(row, matchingOrderResponse),
      commit: async (_row, transition) => transition.data.status === PAYPAL_LEDGER_STATUS.ERROR,
    });

    assert.equal(committed.attempts, 2);
    assert.equal(committed.transition.data.status, PAYPAL_LEDGER_STATUS.ERROR);
    assert.equal(
      committed.transition.reconciliationFailure?.errorCode,
      'PAYPAL_AUTHORIZATION_AMOUNT_MISMATCH',
    );
    assert.deepEqual(getPayPalAuthorizationMoney(committed.transition.data.authorizePayload), {
      value: '24.99',
      currency: 'USD',
    });
  });

  test('a stale route failure cannot erase mismatched evidence before a matching resync', () => {
    const initial = canonicalRow();
    const mismatchedAuthorization = {
      id: 'authorization-id',
      amount: { value: '24.99', currencyCode: 'USD' },
    };
    const mismatch = buildPayPalAuthorizationLedgerTransition(initial, mismatchedAuthorization);
    const afterMismatch = {
      ...initial,
      ...mismatch.data,
    } as PayPalAuthorizationTransitionRow;
    const staleFailure = buildPayPalAuthorizationFailureLedgerTransition(afterMismatch, {
      code: 'AUTHORIZE_FAILED',
      message: 'A stale authorize request failed after the webhook committed.',
    });
    const afterFailure = {
      ...afterMismatch,
      ...staleFailure.data,
      // Prove the invariant comes from durable evidence, even if an older/stale writer has already
      // replaced the diagnostic label before this code is deployed or retried.
      lastErrorCode: 'AUTHORIZE_FAILED',
      lastErrorMessage: 'A stale authorize request failed after the webhook committed.',
    } as PayPalAuthorizationTransitionRow;
    const matchingResync = buildPayPalAuthorizationLedgerTransition(afterFailure, {
      purchaseUnits: [
        {
          payments: {
            authorizations: [
              {
                id: 'authorization-id',
                amount: { value: '25.00', currencyCode: 'USD' },
              },
            ],
          },
        },
      ],
    });

    assert.equal(staleFailure.data.status, PAYPAL_LEDGER_STATUS.ERROR);
    assert.equal(staleFailure.data.lastErrorCode, 'PAYPAL_AUTHORIZATION_AMOUNT_MISMATCH');
    assert.equal(matchingResync.data.status, PAYPAL_LEDGER_STATUS.ERROR);
    assert.equal(
      matchingResync.reconciliationFailure?.errorCode,
      'PAYPAL_AUTHORIZATION_AMOUNT_MISMATCH',
    );
    assert.deepEqual(getPayPalAuthorizationMoney(matchingResync.data.authorizePayload), {
      value: '24.99',
      currency: 'USD',
    });
  });
});

describe('Concurrent ledger writes', () => {
  test('rebuilds a payment transition after a concurrent evidence write wins the first race', async () => {
    const versions = [
      { version: 1, authorizationMatches: true },
      { version: 2, authorizationMatches: false },
    ];
    let loadIndex = 0;
    const committed: string[] = [];

    const result = await commitOptimisticLedgerTransition({
      load: async () => versions[Math.min(loadIndex++, versions.length - 1)],
      build: (row) => (row.authorizationMatches ? 'captured' : 'error'),
      commit: async (row, transition) => {
        if (row.version === 1) return false;
        committed.push(transition);
        return true;
      },
    });

    assert.equal(result.attempts, 2);
    assert.deepEqual(committed, ['error']);
  });
});

describe('Money reconciliation', () => {
  test('matches equivalent decimal and currency formatting without floating-point conversion', () => {
    const result = reconcilePayPalMoney(
      { value: '00012345678901234567890.5000', currency: ' usd ' },
      { value: '12345678901234567890.5', currency: 'USD' },
    );

    assert.deepEqual(result, {
      ok: true,
      code: 'MATCH',
      expected: { value: '12345678901234567890.5', currency: 'USD' },
      actual: { value: '12345678901234567890.5', currency: 'USD' },
      reason: 'PayPal amount matches the expected 12345678901234567890.5 USD.',
    });
  });

  test('reports an exact value mismatch', () => {
    const result = reconcilePayPalMoney(
      { value: '57.00', currency: 'EUR' },
      { value: '56.99', currency: 'EUR' },
    );

    assert.equal(result.ok, false);
    assert.equal(result.code, 'VALUE_MISMATCH');
    assert.deepEqual(result.expected, { value: '57', currency: 'EUR' });
    assert.deepEqual(result.actual, { value: '56.99', currency: 'EUR' });
  });

  test('reports a currency mismatch before comparing values', () => {
    const result = reconcilePayPalMoney(
      { value: '57.00', currency: 'GBP' },
      { value: '57.01', currency: 'USD' },
    );

    assert.equal(result.ok, false);
    assert.equal(result.code, 'CURRENCY_MISMATCH');
    assert.deepEqual(result.expected, { value: '57', currency: 'GBP' });
    assert.deepEqual(result.actual, { value: '57.01', currency: 'USD' });
  });

  test('distinguishes missing PayPal evidence from malformed PayPal evidence', () => {
    const missing = reconcilePayPalMoney({ value: '10.00', currency: 'USD' }, null);
    const malformed = reconcilePayPalMoney(
      { value: '10.00', currency: 'USD' },
      { value: '1e1', currency: 'USD' },
    );

    assert.equal(missing.code, 'ACTUAL_AMOUNT_MISSING');
    assert.equal(malformed.code, 'ACTUAL_AMOUNT_INVALID');
  });

  test('fails closed when the server-owned expected amount is absent or invalid', () => {
    assert.equal(
      reconcilePayPalMoney(undefined, { value: '10', currency: 'USD' }).code,
      'EXPECTED_AMOUNT_MISSING',
    );
    assert.equal(
      reconcilePayPalMoney(
        { value: '-10.00', currency: 'USD' },
        { value: '-10.00', currency: 'USD' },
      ).code,
      'EXPECTED_AMOUNT_INVALID',
    );
    assert.equal(
      reconcilePayPalMoney({ value: '10.00', currency: 'US' }, { value: '10.00', currency: 'US' })
        .code,
      'EXPECTED_AMOUNT_INVALID',
    );
  });

  test('supports exact zero-decimal amounts without inventing a currency restriction', () => {
    const result = reconcilePayPalMoney(
      { value: '4200', currency: 'JPY' },
      { value: '4200.0', currency: 'jpy' },
    );

    assert.equal(result.ok, true);
    assert.equal(result.code, 'MATCH');
    assert.deepEqual(result.expected, { value: '4200', currency: 'JPY' });
  });
});

describe('Payment projection', () => {
  function canonicalEnvelope() {
    const snapshot = usdOrderSnapshot();

    return {
      canonicalOrderSnapshot: snapshot,
      canonicalOrderSnapshotVersion: snapshot.version,
      canonicalOrderSnapshotHash: snapshot.hash,
    };
  }

  for (const status of [
    PAYPAL_LEDGER_STATUS.INTENT_CREATING,
    PAYPAL_LEDGER_STATUS.INTENT_CREATED,
  ]) {
    test(`${status} is not a false payment mismatch before PayPal evidence exists`, () => {
      const state = getCanonicalPaymentProjectionState({
        ...canonicalEnvelope(),
        status,
        authorizePayload: null,
        capturePayload: null,
      });

      assert.equal(state.requiresPaymentChain, false);
      assert.equal(state.paymentFailure, null);
      assert.equal(state.paymentSafeForPostProcessing, false);
      assert.equal(state.isPaid, false);
    });
  }

  test('a completed capture with mismatched canonical money is a projection failure', () => {
    const state = getCanonicalPaymentProjectionState({
      ...canonicalEnvelope(),
      status: PAYPAL_LEDGER_STATUS.ERROR,
      authorizePayload: { amount: { value: '25.00', currencyCode: 'USD' } },
      capturePayload: {
        id: 'capture-1',
        status: 'COMPLETED',
        finalCapture: true,
        amount: { value: '0.01', currencyCode: 'USD' },
      },
    });

    assert.equal(state.requiresPaymentChain, true);
    assert.equal(state.paymentSafeForPostProcessing, false);
    assert.equal(state.paymentFailure?.errorCode, 'PAYPAL_CAPTURE_AMOUNT_MISMATCH');
    assert.equal(state.isPaid, true);
  });
});

describe('Customer processing status', () => {
  const receipt: PayPalTxPaymentStatusResponse = {
    orderToken: 'checkout-reference',
    status: 'receipt_uploaded',
    receiptLink: 'https://receipts.example/receipt.pdf',
    receiptFile: 'receipt.pdf',
  };

  test('a downloadable receipt is done while fulfillment remains pending', () => {
    const state = mapLedgerToProcessingState(receipt);

    assert.equal(state.flowStatus, 'processing');
    assert.deepEqual(
      state.steps.map((step) => step.status),
      ['success', 'success', 'idle'],
    );
    assert.equal(state.receiptLink, receipt.receiptLink);
    assert.equal(state.receiptFileName, receipt.receiptFile);
  });

  test('receipt preparation stays in progress if either download field is missing', () => {
    for (const missing of ['receiptLink', 'receiptFile'] as const) {
      const state = mapLedgerToProcessingState({ ...receipt, [missing]: null });

      assert.equal(state.flowStatus, 'processing');
      assert.deepEqual(
        state.steps.map((step) => step.status),
        ['success', 'pending', 'idle'],
      );
    }
  });

  test('stalled processing after receipt upload keeps the receipt done and requests review', () => {
    const reason = 'Payment-save or fulfillment handoff did not finish.';
    const state = mapLedgerToProcessingState({
      ...receipt,
      customerRecoveryStatus: 'paid_unresolved',
      recoveryReason: reason,
    });

    assert.equal(state.flowStatus, 'error');
    assert.equal(state.needsManualReview, true);
    assert.deepEqual(
      state.steps.map((step) => step.status),
      ['success', 'success', 'error'],
    );
    assert.equal(state.steps[2].errorMessage, reason);
  });

  test('stalled processing after payment save requests review instead of staying in progress', () => {
    const state = mapLedgerToProcessingState({
      ...receipt,
      status: 'payment_saved',
      paymentSaved: true,
      customerRecoveryStatus: 'paid_unresolved',
    });

    assert.equal(state.flowStatus, 'error');
    assert.equal(state.needsManualReview, true);
    assert.deepEqual(
      state.steps.map((step) => step.status),
      ['success', 'success', 'error'],
    );
  });

  test('an error takes precedence over normal receipt and payment checkpoints', () => {
    for (const status of ['receipt_uploaded', 'payment_saved']) {
      const state = mapLedgerToProcessingState({
        ...receipt,
        status,
        error: { message: 'Processing stopped.' },
      });

      assert.equal(state.flowStatus, 'error');
      assert.deepEqual(
        state.steps.map((step) => step.status),
        ['success', 'success', 'error'],
      );
      assert.equal(state.steps[2].errorMessage, 'Processing stopped.');
    }
  });

  test('an unfinished receipt needs attention when paid processing stalls', () => {
    const state = mapLedgerToProcessingState({
      ...receipt,
      receiptFile: null,
      customerRecoveryStatus: 'paid_unresolved',
    });

    assert.equal(state.flowStatus, 'error');
    assert.deepEqual(
      state.steps.map((step) => step.status),
      ['success', 'error', 'idle'],
    );
  });

  test('completed and missing records retain their terminal states', () => {
    const completed = mapLedgerToProcessingState({ ...receipt, status: 'completed' });
    const missing = mapLedgerToProcessingState({
      orderToken: receipt.orderToken,
      status: 'not_found',
    });

    assert.equal(completed.flowStatus, 'completed');
    assert.deepEqual(
      completed.steps.map((step) => step.status),
      ['success', 'success', 'success'],
    );
    assert.equal(missing.flowStatus, 'idle');
    assert.deepEqual(
      missing.steps.map((step) => step.status),
      ['idle', 'idle', 'idle'],
    );
  });

  test('receipt availability uses the explicit customer flag when present', () => {
    const state = mapLedgerToProcessingState({ ...receipt, receiptReady: false });
    assert.equal(state.receiptLink, undefined);
    assert.equal(state.receiptFileName, undefined);
    assert.equal(state.steps[1].status, 'pending');
  });

  test('order support reference and record update time do not depend on internal IDs', () => {
    const updatedAt = '2026-11-21T14:32:00.000Z';
    const state = mapLedgerToProcessingState({ ...receipt, updatedAt });
    assert.equal(state.supportReference, receipt.orderToken);
    assert.equal(state.shortSupportReference, receipt.orderToken.slice(0, 8));
    assert.equal(state.updatedAt, updatedAt);
    assert.equal('orderCustomId' in state, false);
  });
});

describe('Reconciliation dashboard', () => {
  function completedCapture(value: string) {
    return {
      id: 'capture-1',
      status: 'COMPLETED',
      finalCapture: true,
      amount: { value, currencyCode: 'EUR' },
    };
  }

  function canonicalRow(): PaymentLedgerRow {
    const snapshot = finalizeCanonicalOrderSnapshot({
      version: CANONICAL_ORDER_SNAPSHOT_VERSION,
      hashAlgorithm: CANONICAL_ORDER_SNAPSHOT_HASH_ALGORITHM,
      createdAt: '2026-08-06T00:00:00.000Z',
      destination: { countryIso3: 'USA', region: 'CA' },
      currency: 'EUR',
      lines: [
        {
          lineId: 'product-1:variant-1',
          productId: 'product-1',
          variantId: 'variant-1',
          supplierProductId: 'supplier-product-1',
          supplierVariantId: 'supplier-variant-1',
          sku: 'MERCHIZE-SKU-1',
          sellerSku: null,
          title: 'Canonical product',
          selectedOptions: [],
          imageUrl: 'https://example.test/image.png',
          quantity: 1,
          unitAmount: { currency: 'EUR', value: '57.00' },
          lineAmount: { currency: 'EUR', value: '57.00' },
          shippingAllocation: { currency: 'EUR', value: '0.00' },
        },
      ],
      subtotal: { currency: 'EUR', value: '57.00' },
      shipping: { currency: 'EUR', value: '0.00' },
      total: { currency: 'EUR', value: '57.00' },
    });

    return {
      orderToken: 'order-token-1',
      paypalOrderId: 'paypal-order-1',
      paypalAuthorizationId: null,
      customerName: 'Customer',
      customerEmail: 'customer@example.test',
      initialCurrency: 'EUR',
      canonicalOrderSnapshot: snapshot,
      canonicalOrderSnapshotVersion: snapshot.version,
      canonicalOrderSnapshotHash: snapshot.hash,
      authorizePayload: { amount: { value: '57.00', currencyCode: 'EUR' } },
      capturePayload: completedCapture('56.99'),
      status: 'captured',
      lastErrorCode: null,
      lastErrorMessage: null,
      processingCompletedAt: null,
      createdAt: new Date('2026-08-06T00:00:00.000Z'),
      updatedAt: new Date('2026-08-06T00:01:00.000Z'),
    };
  }

  test('completed capture with canonical mismatch is a candidate before ERROR is persisted', () => {
    const row = canonicalRow();

    assert.equal(row.paypalAuthorizationId, null);
    assert.equal(row.lastErrorCode, null);
    assert.equal(isPaymentReconciliationCandidate(row), true);
  });

  test('completed capture with matching canonical amount is not a reconciliation candidate', () => {
    const row = canonicalRow();
    row.capturePayload = completedCapture('57.00');

    assert.equal(isPaymentReconciliationCandidate(row), false);
  });

  test('completed matching capture remains a candidate when authorization money mismatches', () => {
    const row = canonicalRow();
    row.capturePayload = completedCapture('57.00');
    row.authorizePayload = { amount: { value: '56.99', currencyCode: 'EUR' } };

    assert.equal(isPaymentReconciliationCandidate(row), true);
  });
});

describe('Address review at payment routes', () => {
  function preserveTestState(t: TestContext) {
    const previousClient = global.__paypalTxLedger__;
    const previousSecret = process.env.SESSION_SECRET;
    const previousMode = process.env.PAYPAL_PAYMENT_MODE;
    process.env.SESSION_SECRET = 'address-review-boundary-test-secret-at-least-32-bytes';
    process.env.PAYPAL_PAYMENT_MODE = 'sandbox';
    t.after(() => {
      global.__paypalTxLedger__ = previousClient;
      if (previousSecret === undefined) delete process.env.SESSION_SECRET;
      else process.env.SESSION_SECRET = previousSecret;
      if (previousMode === undefined) delete process.env.PAYPAL_PAYMENT_MODE;
      else process.env.PAYPAL_PAYMENT_MODE = previousMode;
    });
  }

  function canonicalIntent() {
    const snapshot = finalizeCanonicalOrderSnapshot({
      version: 'shop-alpha-order-v1',
      hashAlgorithm: 'sha256',
      createdAt: '2026-11-21T00:00:00.000Z',
      destination: { countryIso3: 'USA', region: 'CA' },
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
          title: 'Example shirt',
          selectedOptions: [],
          imageUrl: 'https://example.test/shirt.jpg',
          quantity: 1,
          unitAmount: { currency: 'USD', value: '20.00' },
          lineAmount: { currency: 'USD', value: '20.00' },
          shippingAllocation: { currency: 'USD', value: '5.00' },
        },
      ],
      subtotal: { currency: 'USD', value: '20.00' },
      shipping: { currency: 'USD', value: '5.00' },
      total: { currency: 'USD', value: '25.00' },
    });
    return {
      orderToken: 'example-order',
      userId: null,
      paypalOrderId: 'example-provider-order',
      paypalAuthorizationId: 'example-authorization',
      status: 'authorized',
      canonicalOrderSnapshot: snapshot,
      canonicalOrderSnapshotVersion: snapshot.version,
      canonicalOrderSnapshotHash: snapshot.hash,
      capturePayload: null,
      djangoOrderIntentVerifyPayload: null as unknown,
      updatedAt: new Date(),
      shippingSnapshot: {
        shipping_address_line_1: '12 Example Street',
        shipping_city: 'Example City',
        shipping_state: 'CA',
        zip_code: '90001',
        shipping_country: 'USA',
      },
      authorizePayload: {
        purchaseUnits: [
          {
            shipping: {
              address: {
                addressLine1: '12 Example Street',
                adminArea2: 'Example City',
                adminArea1: 'CA',
                postalCode: '90001',
                countryCode: 'US',
              },
            },
            payments: { authorizations: [{ amount: { value: '25.00', currencyCode: 'USD' } }] },
          },
        ],
      },
    };
  }

  async function runRoute(
    row: Pick<ReturnType<typeof canonicalIntent>, 'orderToken' | 'userId' | 'paypalOrderId'> & {
      paypalAuthorizationId: string | null;
    },
    stage: 'authorize' | 'capture',
  ) {
    const req = new NextRequest(`http://localhost:3001/next-api/paypal/orders/${stage}`, {
      method: 'POST',
      headers: {
        host: 'localhost:3001',
        origin: 'http://localhost:3001',
        'content-type': 'application/json',
        cookie: `${checkoutGrantCookieName(row.orderToken)}=${createCheckoutGrant(row, 'payment')}`,
      },
      body: JSON.stringify({
        orderToken: row.orderToken,
        ...(stage === 'authorize'
          ? { orderID: row.paypalOrderId }
          : { authorizationId: row.paypalAuthorizationId }),
      }),
    });
    const requestStore = createRequestStoreForAPI(
      req,
      req.nextUrl,
      { tags: [], expirationsByCacheKind: new Map() },
      undefined,
      undefined,
      undefined,
    );
    return workAsyncStorage.run({ route: '/test' } as WorkStore, () =>
      workUnitAsyncStorage.run(requestStore, () =>
        stage === 'authorize' ? authorize(req) : capture(req),
      ),
    );
  }

  test('the capture route stops a changed PayPal address before any provider capture', async (t) => {
    preserveTestState(t);
    const row = canonicalIntent();
    row.authorizePayload.purchaseUnits[0].shipping.address.addressLine1 = '99 Changed Street';
    global.__paypalTxLedger__ = {
      paypalIntent: {
        findUnique: async () => row,
        // Model a concurrent write; no database or notification work is needed for this assertion.
        updateMany: async () => ({ count: 0 }),
      },
    } as unknown as PrismaClient;
    const provider = t.mock.method(
      PaymentsController.prototype,
      'captureAuthorizedPayment',
      async () => assert.fail('A changed address must never dispatch capture'),
    );
    const network = t.mock.method(globalThis, 'fetch', async () =>
      assert.fail('No network call allowed'),
    );
    const response = await runRoute(row, 'capture');
    assert.equal(response.status, 409);
    assert.equal((await response.json()).error.code, 'PAYPAL_REVIEW_ADDRESS_CHANGED');
    assert.equal(provider.mock.callCount(), 0);
    assert.equal(network.mock.callCount(), 0);
  });

  test('an already-open PayPal popup cannot authorize when a saved variant no longer matches', async (t) => {
    preserveTestState(t);
    const row = canonicalIntent();
    row.djangoOrderIntentVerifyPayload = {
      verified: true,
      review: {
        version: 'checkout-review-v2',
        acknowledgedAt: '2026-11-21T00:00:00.000Z',
        canonicalSnapshotHash: row.canonicalOrderSnapshot.hash,
        itemsHash: canonicalReviewItemsHash(row.canonicalOrderSnapshot),
        requestFingerprint: 'a'.repeat(64),
        quote: { currency: 'USD', subtotal: 20, shipping: 5, total: 25 },
      },
    };
    const unpaid = {
      ...row,
      status: 'intent_created',
      paypalAuthorizationId: null,
      authorizePayload: null,
    };
    const paypal = mockPayPalCheckoutLookup(t, unpaid);
    const merchize = mockSavedCheckoutCatalog(t, row.canonicalOrderSnapshot.lines[0]);
    global.__paypalTxLedger__ = {
      paypalIntent: {
        findUnique: async () => unpaid,
        updateMany: async () =>
          assert.fail('A rejected availability check must not mutate the ledger'),
      },
    } as unknown as PrismaClient;
    for (const scenario of ['unmapped', 'retired', 'changed', 'unverified'] as const) {
      merchize.setScenario(scenario);
      const response = await runRoute(unpaid, 'authorize');
      assert.equal(response.status, scenario === 'unverified' ? 503 : 409);
      assert.equal(
        (await response.json()).code,
        scenario === 'unverified'
          ? 'CHECKOUT_AVAILABILITY_UNVERIFIED'
          : 'CHECKOUT_ITEMS_UNAVAILABLE',
      );
    }
    assert.equal(paypal.lookup.mock.callCount(), 0);
  });

  for (const stage of ['authorize', 'capture'] as const) {
    for (const reviewCase of ['missing', 'malformed', 'changed'] as const) {
      test(`${stage} stops a ${reviewCase} saved review before any payment call`, async (t) => {
        preserveTestState(t);
        const row = canonicalIntent();
        row.djangoOrderIntentVerifyPayload =
          reviewCase === 'missing'
            ? null
            : {
                verified: true,
                review:
                  reviewCase === 'malformed'
                    ? { version: 'checkout-review-v2' }
                    : {
                        version: 'checkout-review-v2',
                        acknowledgedAt: '2026-11-21T00:00:00.000Z',
                        canonicalSnapshotHash: '0'.repeat(64),
                        itemsHash: canonicalReviewItemsHash(row.canonicalOrderSnapshot),
                        requestFingerprint: 'a'.repeat(64),
                        quote: { currency: 'USD', subtotal: 20, shipping: 5, total: 25 },
                      },
              };
        const intent =
          stage === 'authorize'
            ? {
                ...row,
                status: 'intent_created',
                paypalAuthorizationId: null,
                authorizePayload: null,
              }
            : row;
        let reads = 0;
        let writes = 0;
        global.__paypalTxLedger__ = {
          paypalIntent: {
            findUnique: async () => {
              reads += 1;
              return intent;
            },
            updateMany: async () => {
              writes += 1;
              assert.fail('A rejected saved review must not write to the ledger');
            },
          },
        } as unknown as PrismaClient;
        const authorization = t.mock.method(
          OrdersController.prototype,
          'authorizeOrder',
          async () => assert.fail('A rejected saved review must not dispatch authorization'),
        );
        const payment = t.mock.method(
          PaymentsController.prototype,
          'captureAuthorizedPayment',
          async () => assert.fail('A rejected saved review must not dispatch capture'),
        );
        const lookup = t.mock.method(OrdersController.prototype, 'getOrder', async () =>
          assert.fail('A fresh unpaid review must not dispatch a provider lookup'),
        );
        const network = t.mock.method(globalThis, 'fetch', async () =>
          assert.fail('No network call allowed'),
        );
        const response = await runRoute(intent, stage);
        assert.equal(response.status, 409);
        assert.equal(
          (await response.json()).code,
          reviewCase === 'changed' ? 'CHECKOUT_REVIEW_CHANGED' : 'CHECKOUT_REVIEW_REQUIRED',
        );
        assert.equal(reads, 1);
        assert.equal(writes, 0);
        assert.equal(authorization.mock.callCount(), 0);
        assert.equal(payment.mock.callCount(), 0);
        assert.equal(lookup.mock.callCount(), 0);
        assert.equal(network.mock.callCount(), 0);
      });
    }
  }
});

describe('PayPal order creation', () => {
  function euroSnapshot(): CanonicalOrderSnapshot {
    return {
      version: 'shop-alpha-order-v1',
      hashAlgorithm: 'sha256',
      hash: 'a'.repeat(64),
      createdAt: '2026-08-06T12:30:00.000Z',
      destination: { countryIso3: 'DEU', region: 'BE' },
      currency: 'EUR',
      lines: [
        {
          lineId: 'product-a:variant-a',
          productId: 'product-a',
          variantId: 'variant-a',
          supplierProductId: 'supplier-product-a',
          supplierVariantId: 'supplier-variant-a',
          sku: 'SUPPLIER-SKU-A',
          sellerSku: 'SELLER-SKU-A',
          title: 'Alpha Shirt',
          selectedOptions: [{ name: 'Size', value: 'Large' }],
          imageUrl: 'https://example.com/alpha-shirt.jpg',
          quantity: 2,
          unitAmount: { currency: 'EUR', value: '15.25' },
          lineAmount: { currency: 'EUR', value: '30.50' },
          shippingAllocation: { currency: 'EUR', value: '4.25' },
        },
        {
          lineId: 'product-b:variant-b',
          productId: 'product-b',
          variantId: 'variant-b',
          supplierProductId: 'supplier-product-b',
          supplierVariantId: 'supplier-variant-b',
          sku: 'SUPPLIER-SKU-B',
          sellerSku: null,
          title: 'Beta Tote',
          selectedOptions: [],
          imageUrl: 'https://example.com/beta-tote.jpg',
          quantity: 1,
          unitAmount: { currency: 'EUR', value: '15.00' },
          lineAmount: { currency: 'EUR', value: '15.00' },
          shippingAllocation: { currency: 'EUR', value: '3.00' },
        },
      ],
      subtotal: { currency: 'EUR', value: '45.50' },
      shipping: { currency: 'EUR', value: '7.25' },
      total: { currency: 'EUR', value: '52.75' },
    };
  }

  function buildInput(
    canonicalOrderSnapshot: CanonicalOrderSnapshot = euroSnapshot(),
  ): BuildPayPalOrderCreatePayloadInput {
    return {
      orderToken: 'order-token-123',
      canonicalOrderSnapshot,
      customer: { name: 'Test Customer', email: 'customer@example.com' },
      country: 'DE',
      delivery_address: {
        shipping_address_line_1: 'Teststrasse 1',
        shipping_address_line_2: 'Apartment 2',
        shipping_city: 'Berlin',
        shipping_state: 'BE',
        shipping_country: 'DEU',
        zip_code: '10115',
      },
    };
  }

  test('builds multi-currency PayPal items and exact totals only from the canonical snapshot', () => {
    const payload = buildPayPalOrderCreatePayload(buildInput());
    const purchaseUnit = payload.body.purchaseUnits[0];

    assert.deepEqual(purchaseUnit.amount, {
      currencyCode: 'EUR',
      value: '52.75',
      breakdown: {
        itemTotal: { currencyCode: 'EUR', value: '45.50' },
        shipping: { currencyCode: 'EUR', value: '7.25' },
      },
    });
    assert.deepEqual(
      purchaseUnit.items?.map((item) => ({
        name: item.name,
        quantity: item.quantity,
        unitAmount: item.unitAmount,
        sku: item.sku,
      })),
      [
        {
          name: 'Alpha Shirt',
          quantity: '2',
          unitAmount: { currencyCode: 'EUR', value: '15.25' },
          sku: 'SELLER-SKU-A',
        },
        {
          name: 'Beta Tote',
          quantity: '1',
          unitAmount: { currencyCode: 'EUR', value: '15.00' },
          sku: 'SUPPLIER-SKU-B',
        },
      ],
    );
  });

  test('provider creation uses one stable request ID per immutable checkout attempt', () => {
    const input = buildInput();
    assert.equal(
      buildPayPalOrderCreatePayload(input).paypalRequestId,
      `create:${input.orderToken}`,
    );
    assert.equal(
      buildPayPalOrderCreatePayload(input).paypalRequestId,
      buildPayPalOrderCreatePayload(input).paypalRequestId,
    );
    assert.notEqual(
      buildPayPalOrderCreatePayload(input).paypalRequestId,
      buildPayPalOrderCreatePayload({ ...input, orderToken: 'another-attempt' }).paypalRequestId,
    );
  });

  test('passes zero-decimal snapshot amounts to PayPal without adding decimal precision', () => {
    const snapshot = euroSnapshot();
    snapshot.currency = 'JPY';
    snapshot.lines = [
      {
        ...snapshot.lines[0],
        quantity: 1,
        unitAmount: { currency: 'JPY', value: '4200' },
        lineAmount: { currency: 'JPY', value: '4200' },
        shippingAllocation: { currency: 'JPY', value: '500' },
      },
    ];
    snapshot.subtotal = { currency: 'JPY', value: '4200' };
    snapshot.shipping = { currency: 'JPY', value: '500' };
    snapshot.total = { currency: 'JPY', value: '4700' };

    const purchaseUnit = buildPayPalOrderCreatePayload(buildInput(snapshot)).body.purchaseUnits[0];

    assert.equal(purchaseUnit.amount.value, '4700');
    assert.equal(purchaseUnit.amount.currencyCode, 'JPY');
    assert.equal(purchaseUnit.amount.breakdown?.itemTotal?.value, '4200');
    assert.equal(purchaseUnit.amount.breakdown?.shipping?.value, '500');
    assert.equal(purchaseUnit.items?.[0]?.unitAmount.value, '4200');
  });

  test('emits no item tax or PayPal tax-total field', () => {
    const purchaseUnit = buildPayPalOrderCreatePayload(buildInput()).body.purchaseUnits[0];

    assert.equal('taxTotal' in (purchaseUnit.amount.breakdown ?? {}), false);
    assert.equal(
      purchaseUnit.items?.some((item) => 'tax' in item),
      false,
    );
    assert.equal(JSON.stringify(purchaseUnit).toLowerCase().includes('tax'), false);
  });

  test('keeps supplier image URLs out of PayPal items', () => {
    const snapshot = euroSnapshot();
    snapshot.lines[0].imageUrl =
      'https://d2dytk4tvgwhb4.cloudfront.net/attributes-size:s,background:ffffff/mockup.jpg';

    const purchaseUnit = buildPayPalOrderCreatePayload(buildInput(snapshot)).body.purchaseUnits[0];

    assert.equal('imageUrl' in (purchaseUnit.items?.[0] ?? {}), false);
    assert.equal(
      snapshot.lines[0].imageUrl,
      'https://d2dytk4tvgwhb4.cloudfront.net/attributes-size:s,background:ffffff/mockup.jpg',
    );
  });

  test('cannot override snapshot money with obsolete browser-cart or request-level money fields', () => {
    const input = {
      ...buildInput(),
      initialCurrency: 'USD',
      total: { value: '0.01', currency: 'USD' },
      cart: [
        {
          title: 'Tampered title',
          quantity: 999,
          itemDetail: { retail_price: 0.01, sku: 'TAMPERED-SKU' },
        },
      ],
    } as BuildPayPalOrderCreatePayloadInput & Record<string, unknown>;

    const purchaseUnit = buildPayPalOrderCreatePayload(input).body.purchaseUnits[0];

    assert.equal(purchaseUnit.amount.currencyCode, 'EUR');
    assert.equal(purchaseUnit.amount.value, '52.75');
    assert.equal(purchaseUnit.items?.[0]?.name, 'Alpha Shirt');
    assert.equal(purchaseUnit.items?.[0]?.sku, 'SELLER-SKU-A');
    assert.equal(purchaseUnit.items?.[0]?.unitAmount.value, '15.25');
  });

  test('preserves the provided PayPal shipping address and local order token', () => {
    const purchaseUnit = buildPayPalOrderCreatePayload(buildInput()).body.purchaseUnits[0];

    assert.equal(purchaseUnit.customId, 'order-token-123');
    assert.deepEqual(purchaseUnit.shipping, {
      name: { fullName: 'Test Customer' },
      address: {
        addressLine1: 'Teststrasse 1',
        addressLine2: 'Apartment 2',
        adminArea1: 'BE',
        adminArea2: 'Berlin',
        postalCode: '10115',
        countryCode: 'DE',
      },
      emailAddress: 'customer@example.com',
    });
  });

  test('the PayPal button sends only PayPal with the merchant-provided shipping address', () => {
    const input = buildInput();
    const payPalOnly = buildPayPalOrderCreatePayload({ ...input, paymentSource: 'paypal' });
    const existing = buildPayPalOrderCreatePayload(input);
    const { paymentSource: previousSources, ...expectedBody } = existing.body;

    assert.deepEqual(payPalOnly, {
      ...existing,
      body: {
        ...expectedBody,
        paymentSource: {
          paypal: {
            experienceContext: {
              shippingPreference: 'SET_PROVIDED_ADDRESS',
              brandName: 'Codex Christi',
            },
          },
        },
      },
    });
    assert.deepEqual(Object.keys(previousSources ?? {}).sort(), ['card', 'paypal', 'venmo']);
    assert.equal(previousSources?.card?.attributes?.verification?.method, 'SCA_WHEN_REQUIRED');
    assert.equal(
      previousSources?.venmo?.experienceContext?.shippingPreference,
      'SET_PROVIDED_ADDRESS',
    );
  });
});
