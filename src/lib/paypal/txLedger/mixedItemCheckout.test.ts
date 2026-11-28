import assert from 'node:assert/strict';
import test from 'node:test';
import { NextRequest } from 'next/server';
import { createRequestStoreForAPI } from 'next/dist/server/async-storage/request-store';
import {
  workAsyncStorage,
  type WorkStore,
} from 'next/dist/server/app-render/work-async-storage.external';
import { workUnitAsyncStorage } from 'next/dist/server/app-render/work-unit-async-storage.external';
import { OrdersController, PaymentsController } from '@paypal/paypal-server-sdk';
import { SendMailClient } from 'zeptomail';
import { PutObjectCommand } from '@aws-sdk/client-s3';
import { r2 } from '@/lib/cloudflare/r2';
import { getMerchizeCatalogPrisma } from '@/lib/prisma/shop/merchize/merchizeCatalogPrisma';
import { POST as intent } from '@/app/api/paypal/tx-ledger/intent/route';
import { POST as authorize } from '@/app/api/paypal/orders/authorize/route';
import { POST as capture } from '@/app/api/paypal/orders/capture/route';
import {
  CHECKOUT_BROWSER_COOKIE,
  checkoutGrantCookieName,
  checkoutAddressHash,
  emailProofCookieName,
  sealCheckoutValue,
} from '@/lib/shop/checkout/checkoutProof';
import { canonicalReviewItemsHash } from '@/lib/shop/checkout/checkoutReviewLines';
import { mockSavedCheckoutCatalog } from '@/lib/shop/checkout/paypalCheckoutRecoveryTestSupport';
import { resolveCanonicalOrderSnapshotFromMerchize } from '../orderSnapshot/merchizeResolver';
import { runPayPalRecoveryScanner } from './recoveryScanner';
import { sendPendingCustomerNotifications } from './customerNotificationOutbox';
import { fixtureTable, type Row } from './testFixtures/inMemoryTable';
import {
  checkTimedOutImportLookup,
  type ImportedOrderFixture,
} from './testFixtures/timedOutImportLookup';

function post(route: typeof capture, path: string, body: unknown, cookie: string) {
  const origin = 'http://localhost:3001';
  const req = new NextRequest(origin + path, {
    method: 'POST',
    headers: { host: 'localhost:3001', origin, cookie, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const store = createRequestStoreForAPI(
    req,
    req.nextUrl,
    { tags: [], expirationsByCacheKind: new Map() },
    undefined,
    undefined,
    undefined,
  );
  return workAsyncStorage.run({ route: path } as WorkStore, () =>
    workUnitAsyncStorage.run(store, () => route(req)),
  );
}

test('mixed sizes: missing print blocks payment; a captured order recovers without replaying a timed-out import', async (t) => {
  const original = { ...process.env };
  const clients = [
    global.__paypalTxLedger__,
    global.__merchizeFulfillmentOpsPrisma__,
    global.__adminOpsLedgerPrisma__,
  ] as const;
  Object.assign(process.env, {
    SESSION_SECRET: 'offline-mixed-order-test-secret-32-bytes',
    SHOP_OPS_DATA_TARGET: 'dev',
    PAYPAL_PAYMENT_MODE: 'sandbox',
    PAYPAL_SANDBOX_CLIENT_ID: 'fixture',
    PAYPAL_SANDBOX_CLIENT_SECRET: 'fixture',
    PAYPAL_TX_LEDGER_NEON_POOLED_DB_DEV_STRING: 'postgresql://fixture@localhost:1/unused',
    MERCHIZE_FULFILLMENT_OPS_NEON_POOLED_DB_DEV_STRING: 'postgresql://fixture@localhost:1/unused',
    PAYPAL_TX_LEDGER_ENABLE_CAPTURE_ROUTE_RUNNER: 'false',
    PAYPAL_TX_LEDGER_RECOVERY_SCANNER_ENABLED: 'true',
    PAYPAL_TX_LEDGER_RECOVERY_SCANNER_MIN_AGE_MINUTES: '1',
    PAYPAL_TX_LEDGER_RECOVERY_SCANNER_BATCH_SIZE: '2',
    MERCHIZE_FULFILLMENT_PUSH_ENABLED: 'false',
    DJANGO_INTERNAL_BASE_URL: 'https://django.example.test',
    NEXT_PUBLIC_DJANGO_API_BASE_URL: 'https://django.example.test',
    SHOP_CHECKOUT_OTP_VERIFICATION_API_KEY: 'fixture',
    SHOP_CHECKOUT_SERVER_ACTIONS_POST_PROCESSING_CRYPTO_SECRET: 'offline-mixed-order',
    R2_PAYMENT_DOCS_BUCKET_NAME: 'fixture',
    CODEX_PRIMARY_MAIL_AGENT_TOKEN: 'fixture',
    ORDER_RECOVERY_ADMIN_EMAILS: '',
  });
  t.after(() => {
    [
      global.__paypalTxLedger__,
      global.__merchizeFulfillmentOpsPrisma__,
      global.__adminOpsLedgerPrisma__,
    ] = clients;
    for (const key of Object.keys(process.env)) if (!(key in original)) delete process.env[key];
    Object.assign(process.env, original);
  });
  const rows: Row[] = [],
    notices: Row[] = [];
  const table = fixtureTable(rows);
  const ledger = {
    paypalIntent: {
      ...table,
      create: ({ data }: { data: Row }) =>
        table.create({ data: { updatedAt: new Date(), retryCount: 0, userId: null, ...data } }),
    },
    customerNotificationOutbox: fixtureTable(notices),
    adminNotificationOutbox: fixtureTable([]),
    paypalWebhookEvent: fixtureTable([]),
    paidOrderRecoveryProjection: fixtureTable([]),
    $transaction: (run: (db: unknown) => Promise<unknown>) => run(ledger),
  };
  global.__paypalTxLedger__ = ledger as unknown as NonNullable<typeof global.__paypalTxLedger__>;
  const registered: Row[] = [];
  global.__merchizeFulfillmentOpsPrisma__ = {
    merchizeFulfillmentOrder: fixtureTable(registered),
  } as unknown as NonNullable<typeof global.__merchizeFulfillmentOpsPrisma__>;
  global.__adminOpsLedgerPrisma__ = {
    adminNotificationRecipientGroup: { findUnique: async () => ({ enabled: false }) },
  } as unknown as NonNullable<typeof global.__adminOpsLedgerPrisma__>;

  const sizes = ['S', '2XL'].map((size) => ({
    productId: 'shirt',
    variantId: size,
    supplierProductId: 'supplier-shirt',
    supplierVariantId: 'v-' + size,
    sku: 'FIXTURE-' + size,
  }));
  const catalog = mockSavedCheckoutCatalog(t, sizes[0], sizes.slice(1));
  const localCatalog = getMerchizeCatalogPrisma();
  const cache = {
    variant: fixtureTable([]),
    supplierCatalogProductEvidence: fixtureTable([]),
    supplierCatalogVariantEvidence: fixtureTable([]),
    storefrontProductCheck: fixtureTable([]),
    storefrontProductDestinationCheck: fixtureTable([]),
    storefrontVariantCompatibility: fixtureTable([]),
    storefrontProductSnapshot: fixtureTable([]),
    $transaction: (run: (db: unknown) => Promise<unknown>) => run(cache),
  };
  global.merchizeCatalogPrisma = cache as unknown as typeof localCatalog;
  t.after(() => {
    global.merchizeCatalogPrisma = localCatalog;
  });
  const catalogFetch = globalThis.fetch;
  const email = 'buyer@example.test',
    intentUuid = 'intent-1',
    external = 'ORD-FIXTURE';
  const djangoWrites: string[] = [];
  const supplierImports: ImportedOrderFixture[] = [];
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.origin !== 'https://django.example.test') return catalogFetch(input, init);
    assert.equal(init?.method, 'POST');
    djangoWrites.push(url.pathname);
    if (url.pathname === '/orders/order-payment')
      return Response.json(
        {
          status: 201,
          success: true,
          data: {
            id: 'd73b4b97-3ec0-4163-8a34-55d649404f81',
            custom_id: 'paid-1',
            recipient_email: email,
            user: null,
            order_intent_id: intentUuid,
            order_intent_order_id: external,
            captured_order_paypal_id: 'CAP-1',
          },
        },
        { status: 201 },
      );
    assert.equal(url.pathname, '/orders/process/paid-1');
    const { items, identifier } = JSON.parse(String(init?.body)) as {
      items: Array<{
        merchize_sku: string;
        quantity: number;
        design_front: string;
        design_back?: string;
      }>;
      identifier: string;
    };
    assert.deepEqual(
      items
        .map((item) => [item.merchize_sku, new URL(item.design_front).pathname.split('/').at(-1)])
        .sort(),
      [
        ['FIXTURE-2XL', '2XL.png'],
        ['FIXTURE-S', 'S.png'],
      ],
    );
    assert.ok(items.every((item) => !item.design_back));
    supplierImports.push({
      _id: '000000000000000000000001',
      external_number: external,
      identifier,
      items: items.map(({ merchize_sku, quantity }) => ({ merchize_sku, quantity })),
    });
    throw new DOMException('Fake import succeeded but the response was lost', 'TimeoutError');
  });
  const receipts = t.mock.method(r2, 'send', async (command: unknown) => {
    assert.ok(command instanceof PutObjectCommand);
    return {};
  });
  const inbox: string[] = [];
  t.mock.method(SendMailClient.prototype, 'sendMail', async (msg: { subject: string }) => {
    inbox.push(msg.subject);
    return {};
  });
  const amount = { currencyCode: 'USD', value: '40.00' };
  const createPayment = t.mock.method(OrdersController.prototype, 'createOrder', async () => ({
    result: { id: 'PP-1' },
  }));
  const authorizePayment = t.mock.method(
    OrdersController.prototype,
    'authorizeOrder',
    async () => ({
      result: {
        id: 'PP-1',
        purchaseUnits: [
          {
            customId: rows[0].orderToken,
            amount,
            payments: { authorizations: [{ id: 'AUTH-1', amount }] },
          },
        ],
      },
    }),
  );
  const capturePayment = t.mock.method(
    PaymentsController.prototype,
    'captureAuthorizedPayment',
    async () => ({
      result: { id: 'CAP-1', status: 'COMPLETED', amount },
    }),
  );
  const selections = sizes.map(({ productId, variantId }) => ({
    productId,
    variantId,
    quantity: 1,
  }));
  const address = {
    shipping_address_line_1: '1 Example St',
    shipping_address_line_2: '',
    shipping_city: 'Example City',
    shipping_state: 'CA',
    zip_code: '90001',
    shipping_country: 'USA',
  };
  const reviewed = await resolveCanonicalOrderSnapshotFromMerchize({
    selections,
    destination: { countryIso3: 'USA', region: 'CA' },
  });
  assert.equal(reviewed.total.value, '40.00');
  const proof = {
    browserId: 'test-browser',
    email,
    ownerId: null,
    intentUuid,
    orderId: external,
    verified: true,
    addressHash: checkoutAddressHash(address),
  };
  const cookie =
    CHECKOUT_BROWSER_COOKIE +
    '=' +
    sealCheckoutValue(proof.browserId, 'browser', 300) +
    '; ' +
    emailProofCookieName(intentUuid) +
    '=' +
    sealCheckoutValue(proof, 'email-proof', 300);
  const body = {
    attemptId: '305970f7-8dea-4b43-b83d-119b868ec9e7',
    djangoOrderIntentUuid: intentUuid,
    selections,
    delivery_address: address,
    customer: { name: 'Fixture Buyer', email },
    review: {
      acknowledged: true,
      itemsHash: canonicalReviewItemsHash(reviewed),
      quote: { currency: 'USD', subtotal: 30, shipping: 10, total: 40 },
    },
  };
  const start = () => post(intent, '/next-api/paypal/tx-ledger/intent', body, cookie);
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
  const grant = checkoutGrantCookieName(orderToken);
  const grantCookie = (created as import('next/server').NextResponse).cookies.get(grant);
  assert.ok(grantCookie);
  const pay = (stage: 'authorize' | 'capture') =>
    post(
      stage === 'capture' ? capture : authorize,
      '/next-api/paypal/orders/' + stage,
      stage === 'capture'
        ? { orderToken, authorizationId: 'AUTH-1' }
        : { orderToken, orderID: 'PP-1' },
      grant + '=' + grantCookie.value,
    );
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
  assert.match(inbox[0], /^Order received/u);
});
