import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { PutObjectCommand } from '@aws-sdk/client-s3';
import { r2 } from '@/lib/cloudflare/r2';
import { opaqueReceiptFile, receiptObjectKey } from '@/lib/shop/orderHistory/receiptReference';
import type { PrismaClient } from '@/lib/prisma/shop/paypal/txLedger/generated/paypalTxLedger/client';
import { runPayPalRecoveryScanner, runSelectedPayPalRecoveryScanner } from './recoveryScanner';
import { runPaidFulfillmentProcessing } from './runPaidFulfillmentProcessing';
import { matches, type Row } from './testFixtures/inMemoryTable';

test('scanner resumes after a saved receipt without replaying payment or an uncertain handoff', (t) =>
  checkReceiptInterruption(t, 'after_reference_saved'));

test('scanner reuses the same private file when interrupted after upload but before saving the receipt link', (t) =>
  checkReceiptInterruption(t, 'before_reference_saved'));

async function checkReceiptInterruption(
  t: TestContext,
  checkpoint: 'after_reference_saved' | 'before_reference_saved',
) {
  t.mock.timers.enable({ apis: ['Date'], now: new Date() });
  const previous = { ...process.env };
  const clients = {
    paypal: global.__paypalTxLedger__,
    merchize: global.__merchizeFulfillmentOpsPrisma__,
    admin: global.__adminOpsLedgerPrisma__,
  };
  Object.assign(process.env, {
    SHOP_OPS_DATA_TARGET: 'dev',
    PAYPAL_PAYMENT_MODE: 'sandbox',
    PAYPAL_TX_LEDGER_NEON_POOLED_DB_DEV_STRING: 'postgresql://fixture:fixture@localhost:1/unused',
    MERCHIZE_FULFILLMENT_OPS_NEON_POOLED_DB_DEV_STRING:
      'postgresql://fixture:fixture@localhost:1/unused',
    PAYPAL_TX_LEDGER_RECOVERY_SCANNER_ENABLED: 'false',
    PAYPAL_TX_LEDGER_RECOVERY_SCANNER_MIN_AGE_MINUTES: '1',
    PAYPAL_TX_LEDGER_RECOVERY_SCANNER_BATCH_SIZE: '1',
    MERCHIZE_FULFILLMENT_PUSH_ENABLED: 'false',
    DJANGO_INTERNAL_BASE_URL: 'https://django.example/api/v1',
    NEXT_PUBLIC_DJANGO_API_BASE_URL: 'https://django.example/api/v1',
    SHOP_CHECKOUT_SERVER_ACTIONS_POST_PROCESSING_CRYPTO_SECRET: 'offline-recovery-test',
    SHOP_CHECKOUT_OTP_VERIFICATION_API_KEY: 'offline-recovery-signature',
    R2_PAYMENT_DOCS_BUCKET_NAME: 'offline-receipt',
    ORDER_RECOVERY_ADMIN_EMAILS: '',
  });
  t.after(() => {
    global.__paypalTxLedger__ = clients.paypal;
    global.__merchizeFulfillmentOpsPrisma__ = clients.merchize;
    global.__adminOpsLedgerPrisma__ = clients.admin;
    for (const key of Object.keys(process.env)) if (!(key in previous)) delete process.env[key];
    Object.assign(process.env, previous);
  });

  const token = 'fixture-paid-recovery';
  const aged = () => new Date(Date.now() - 120_000);
  const row: Record<string, unknown> = {
    id: 'fixture-row',
    orderToken: token,
    paypalOrderId: 'PAYPAL-FIXTURE',
    userId: null,
    status: 'captured',
    updatedAt: aged(),
    createdAt: aged(),
    djangoOrderIntentUuid: 'intent-1',
    djangoOrderIntentOrderId: 'ORD-FIXTURE',
    customerName: 'Test Customer',
    customerEmail: 'customer@example.test',
    countryIso2: 'US',
    countryIso3: 'USA',
    initialCurrency: 'USD',
    receiptLink: null,
    receiptFile: null,
    authorizePayload: {
      id: 'PAYPAL-FIXTURE',
      purchaseUnits: [{ customId: token, amount: { value: '40.00', currencyCode: 'USD' } }],
    },
    capturePayload: {
      id: 'PAYPAL-FIXTURE',
      purchaseUnits: [
        {
          payments: {
            captures: [
              {
                id: 'CAPTURE-FIXTURE',
                status: 'COMPLETED',
                amount: { value: '40.00', currencyCode: 'USD' },
              },
            ],
          },
        },
      ],
    },
    canonicalOrderSnapshot: null,
    canonicalOrderSnapshotVersion: null,
    canonicalOrderSnapshotHash: null,
    shippingSnapshot: {
      shipping_address_line_1: '1 Example Street',
      shipping_city: 'Example City',
      shipping_state: 'CA',
      zip_code: '90001',
      shipping_country: 'USA',
    },
    cartSnapshot: [
      {
        variantId: 'variant-1',
        quantity: 1,
        itemDetail: {
          product: 'fixture',
          sku: 'sku',
          sku_seller: 'seller',
          retail_price: 40,
          image: 'https://mainmedia.codexchristi.org/media/example.jpg',
        },
      },
    ],
    processingCompletedAt: null,
    postProcessingLockId: null,
    postProcessingLockExpiresAt: null,
  };
  const capture = structuredClone(row.capturePayload);
  let interrupt = true;
  let lostLease = false;
  let ledgerWrites = 0;
  const fakeDb = {
    paypalIntent: {
      findUnique: async () => structuredClone(row),
      findMany: async ({ where }: { where: Row }) =>
        matches(row, where) ? [structuredClone(row)] : [],
      updateMany: async ({
        where,
        data,
      }: {
        where: Record<string, unknown>;
        data: Record<string, unknown>;
      }) => {
        assert.equal(where.orderToken, token);
        assert.ok(!('capturePayload' in data), 'Recovery must never write a second capture');
        // A lost process cannot renew or clear the durable lock in its finally block.
        if (lostLease || !matches(row, where)) return { count: 0 };
        ledgerWrites++;
        const fields = Object.fromEntries(
          Object.entries(data).filter(([, value]) => value !== undefined),
        );
        Object.assign(row, structuredClone(fields), { updatedAt: new Date() });
        if (
          interrupt &&
          checkpoint === 'after_reference_saved' &&
          data.status === 'receipt_uploaded'
        )
          lostLease = true;
        return { count: 1 };
      },
    },
    paypalWebhookEvent: { findFirst: async () => null },
    paidOrderRecoveryProjection: { upsert: async () => {} },
    adminNotificationOutbox: { findMany: async () => [], createMany: async () => ({ count: 0 }) },
    $transaction: async (run: (client: unknown) => Promise<unknown>) => run(fakeDb),
  };
  global.__paypalTxLedger__ = fakeDb as unknown as PrismaClient;
  global.__merchizeFulfillmentOpsPrisma__ = {
    merchizeFulfillmentOrder: { findFirst: async () => null },
  } as unknown as NonNullable<typeof global.__merchizeFulfillmentOpsPrisma__>;
  global.__adminOpsLedgerPrisma__ = {
    adminNotificationRecipientGroup: { findUnique: async () => ({ enabled: false }) },
  } as unknown as NonNullable<typeof global.__adminOpsLedgerPrisma__>;

  const uploaded = new Set<string>();
  const receipt = t.mock.method(r2, 'send', async (command: unknown) => {
    assert.ok(command instanceof PutObjectCommand);
    assert.equal(command.input.Bucket, 'offline-receipt');
    assert.ok(opaqueReceiptFile(row.receiptFile), 'The private file name must precede upload');
    assert.equal(command.input.Key, `paypal/${row.receiptFile}.pdf`);
    uploaded.add(command.input.Key);
    if (interrupt && checkpoint === 'before_reference_saved') lostLease = true;
    return {};
  });
  const attempted: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) => {
    const destination = String(input);
    attempted.push(destination);
    if (destination === 'https://django.example/api/v1/orders/order-payment') {
      return Response.json(
        {
          status: 201,
          success: true,
          data: {
            id: 'd73b4b97-3ec0-4163-8a34-55d649404f81',
            custom_id: 'payment-1',
            recipient_email: 'customer@example.test',
            user: null,
            order_intent_id: 'intent-1',
            order_intent_order_id: 'ORD-FIXTURE',
            captured_order_paypal_id: 'PAYPAL-FIXTURE',
          },
        },
        { status: 201 },
      );
    }
    assert.equal(destination, 'https://django.example/api/v1/orders/process/payment-1');
    throw new Error('Fixture lost the reply after the Django handoff');
  });

  const dry = await runPayPalRecoveryScanner({ dryRun: true });
  assert.equal(dry.enabled, false);
  assert.equal(dry.candidates[0]?.orderToken, token);
  assert.equal(ledgerWrites, 0);
  assert.equal(receipt.mock.callCount(), 0);
  assert.deepEqual(attempted, []);
  t.diagnostic('recovery-step: preview');

  process.env.PAYPAL_TX_LEDGER_RECOVERY_SCANNER_ENABLED = 'true';
  row.customerRecoveryRequestedAt = new Date();
  const first = await runPayPalRecoveryScanner();
  assert.equal(first.candidates[0]?.customerRecoveryRequested, true);
  assert.equal(row.processingTriggerDetail, 'customer_requested_recovery_scan');
  assert.equal(
    first.results[0]?.status,
    checkpoint === 'after_reference_saved' ? 'receipt_uploaded' : 'captured',
    JSON.stringify(first.results),
  );
  assert.equal(receipt.mock.callCount(), 1);
  const reservedFile = row.receiptFile;
  assert.ok(opaqueReceiptFile(reservedFile));
  if (checkpoint === 'before_reference_saved') {
    assert.equal(row.receiptLink, null);
    assert.equal(
      receiptObjectKey({ orderToken: token, receiptLink: null, receiptFile: reservedFile }),
      null,
    );
  }
  assert.deepEqual(attempted, []);
  const abandonedLock = row.postProcessingLockId;
  assert.equal(typeof abandonedLock, 'string');
  t.diagnostic('recovery-step: interrupted');

  interrupt = false;
  lostLease = false;
  t.mock.timers.tick(2 * 60_000);
  const beforeExpiry = await runPayPalRecoveryScanner();
  assert.deepEqual(beforeExpiry.candidates, []);
  await runPaidFulfillmentProcessing(token, { triggerSource: 'manual_admin' });
  assert.equal(row.postProcessingLockId, abandonedLock);
  assert.equal(receipt.mock.callCount(), 1);
  assert.deepEqual(attempted, []);

  t.mock.timers.tick(4 * 60_000);
  const second = await runSelectedPayPalRecoveryScanner({ orderTokens: [token] });
  assert.equal(
    second.results[0]?.status,
    'fulfillment_attention_required',
    JSON.stringify(second.results),
  );
  assert.equal(row.djangoPaymentSaveCustomId, 'payment-1');
  assert.equal(row.lastErrorCode, 'DJANGO_OUTCOME_UNCERTAIN');
  assert.equal(row.receiptFile, reservedFile);
  assert.equal(typeof row.receiptLink, 'string');
  t.diagnostic('recovery-step: resumed');

  row.updatedAt = aged();
  // A worker can lose the status update after persisting evidence of the attempt.
  // A nominally eligible stage still must not be selected for an uncertain POST.
  row.status = 'payment_saved';
  const replay = await runSelectedPayPalRecoveryScanner({ orderTokens: [token] });
  assert.equal(replay.candidates.length, 0);
  await runPaidFulfillmentProcessing(token, { triggerSource: 'manual_admin' });
  assert.equal(receipt.mock.callCount(), checkpoint === 'before_reference_saved' ? 2 : 1);
  assert.deepEqual([...uploaded], [`paypal/${reservedFile}.pdf`]);
  assert.deepEqual(attempted, [
    'https://django.example/api/v1/orders/order-payment',
    'https://django.example/api/v1/orders/process/payment-1',
  ]);
  assert.deepEqual(row.capturePayload, capture);
  t.diagnostic('recovery-step: replay_blocked');
}
