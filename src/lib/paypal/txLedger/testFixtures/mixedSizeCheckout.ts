import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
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
import { resolveCanonicalOrderSnapshotFromMerchize } from '@/lib/paypal/orderSnapshot/merchizeResolver';
import { fixtureTable, matches, type Row } from './inMemoryTable';
import type { ImportedOrderFixture } from './timedOutImportLookup';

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

export interface FixtureMail {
  subject: string;
  htmlbody: string;
  textbody: string;
}
type ReadSupplierOrder = (
  url: URL,
  init: RequestInit | undefined,
  imports: ImportedOrderFixture[],
) => Response;

// Without a supplier read fixture, simulate a lost Django reply after import.
export async function setupMixedSizeCheckout(
  t: TestContext,
  readSupplierOrder?: ReadSupplierOrder,
) {
  const original = { ...process.env };
  const clients = [
    global.__paypalTxLedger__,
    global.__merchizeFulfillmentOpsPrisma__,
    global.__adminOpsLedgerPrisma__,
  ] as const;
  Object.assign(process.env, {
    SHOP_CHECKOUT_RECOVERY_OTP_SECRET: 'this-is-a-fake-secret-for-testing-only',
    NEXT_PUBLIC_SHOP_SITE_URL: 'https://shop.example.test',
    NEXT_PUBLIC_SITE_URL: 'https://main.example.test',
    R2_ACCOUNT_ID: 'fixture',
    R2_PAYMENT_DOCS_BUCKET_ACCESS_KEY_ID: 'test',
    R2_PAYMENT_DOCS_BUCKET_SECRET_ACCESS_KEY: 'test',
    PAYPAL_TX_LEDGER_RECOVERY_SCANNER_SECRET: 'job',
    NEON_ADMIN_OPS_LEDGER_POOLED_URL: 'postgresql://fixture@localhost:1/unused',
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
    SHOP_DEV_ORDER_EMAIL_INBOX: 'test-inbox@example.test',
    SHOP_DEV_ORDER_CONFIRMATION_ORIGIN: 'http://localhost:3001',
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
    checkoutRecoveryOtpChallenge: fixtureTable([]),
    $executeRaw: async () => 1,
    paypalWebhookEvent: fixtureTable([]),
    paidOrderRecoveryProjection: fixtureTable([]),
    $transaction: (run: (db: unknown) => Promise<unknown>) => run(ledger),
  };
  global.__paypalTxLedger__ = ledger as unknown as NonNullable<typeof global.__paypalTxLedger__>;
  const registered: Row[] = [];
  const orders = fixtureTable(registered),
    attempts: Row[] = [];
  const ops = {
    merchizeFulfillmentOrder: {
      ...orders,
      upsert: async ({ where, create, update }: { where: Row; create: Row; update: Row }) =>
        (await orders.findFirst({ where }))
          ? orders.update({ where, data: update })
          : orders.create({ data: create }),
      findMany: async (query: { where: Row; include?: { syncAttempts?: { where: Row } } }) =>
        (await orders.findMany(query)).map((row) => ({
          ...row,
          ...(query.include?.syncAttempts
            ? {
                syncAttempts: attempts.filter(
                  (a) =>
                    a.orderToken === row.orderToken &&
                    matches(a, query.include!.syncAttempts!.where),
                ),
              }
            : {}),
        })),
    },
    merchizeFulfillmentSyncAttempt: fixtureTable(attempts),
    merchizeFulfillmentItem: fixtureTable([]),
    merchizeFulfillmentAdminAction: fixtureTable([]),
    $transaction: (fn: (tx: unknown) => Promise<unknown>) => fn(ops),
  };
  global.__merchizeFulfillmentOpsPrisma__ = ops as unknown as NonNullable<
    typeof global.__merchizeFulfillmentOpsPrisma__
  >;
  global.__adminOpsLedgerPrisma__ = {
    adminAuditLog: fixtureTable([]),
    adminUser: fixtureTable([]),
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
    if (
      readSupplierOrder &&
      url.origin === 'https://storefront.example.test' &&
      url.pathname.startsWith('/order/')
    )
      return readSupplierOrder(url, init, supplierImports);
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
    if (!readSupplierOrder)
      throw new DOMException('Fake import succeeded but the response was lost', 'TimeoutError');
    return Response.json(
      {
        status: 201,
        success: true,
        data: {
          id: '101b3ae0-da12-4f21-b5fb-0ec3b2410267',
          order_payment_custom_id: 'paid-1',
          order_intent_id: intentUuid,
          order_intent_order_id: external,
          processing_status: 'completed',
          error_message: 'Order created but details not available',
          response_data: { success: true, data: { data: { order_id: external } } },
        },
      },
      { status: 201 },
    );
  });
  const bucket = new Map<string, Buffer>();
  const receipts = t.mock.method(r2, 'send', async (command: unknown) => {
    assert.ok(command instanceof PutObjectCommand);
    bucket.set(command.input.Key!, Buffer.from(command.input.Body as Uint8Array));
    return {};
  });
  const inbox: FixtureMail[] = [];
  t.mock.method(SendMailClient.prototype, 'sendMail', async (msg: FixtureMail) => {
    inbox.push(msg);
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
  function payWithGrant(orderToken: string, created: Response) {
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
    return pay;
  }
  return {
    start,
    payWithGrant,
    rows,
    registered,
    notices,
    bucket,
    inbox,
    receipts,
    supplierImports,
    createPayment,
    authorizePayment,
    capturePayment,
    djangoWrites,
    catalog,
  };
}
