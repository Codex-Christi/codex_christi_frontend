import assert from 'node:assert/strict';
import test, { type TestContext, describe } from 'node:test';
import { getDjangoHandoffReview, runDjangoHandoff } from './djangoHandoff';
import { DjangoOrderError } from './djangoOrderContract';
import {
  FulfillmentPayloadValidationError,
  sendMerchizeFulfillmentOrder,
} from './sendMerchizeFulfillmentOrder';
import {
  isAcceptedDjangoFulfillmentProcessResponse,
  parseDjangoFulfillmentProcessResponse,
} from './fulfillmentProcessResponse';
import { SendMailClient } from 'zeptomail';
import type { PrismaClient } from '@/lib/prisma/shop/paypal/txLedger/generated/paypalTxLedger/client';
import { runPaidFulfillmentProcessing } from './runPaidFulfillmentProcessing';
import { postDjangoOrder } from './djangoOrderRequest';
import { parsePaymentSaveResponse, InvalidPaymentSaveResponseError } from './paymentSaveResponse';
import {
  ProcessingLeaseLostError,
  requireProcessingLease,
  startProcessingLease,
} from './processingLease';
import {
  getMerchizeFulfillmentRetryEligibility,
  getMerchizeReadyRefreshFeedback,
  getMerchizeReleaseReview,
  getPendingFulfillmentRetryMessage,
  getPushVerificationPendingMessage,
} from './fulfillmentRetryPolicy';
import { resolvePaidOrderRecoveryIssue } from './recoveryIssuePrecedence';
import { resolveCatalogImportArtwork } from '@/lib/merchizeFulfillmentOps/catalogImportArtwork';
import { finalizeCanonicalOrderSnapshot } from '../orderSnapshot/canonicalize';
import { runMerchizeProductionReadinessChecks } from '@/lib/merchizeFulfillmentOps/runMerchizeProductionReadinessChecks';
import {
  classifyMerchizePushReply,
  pushMerchizeFulfillmentOrderToProduction,
} from '@/lib/merchizeFulfillmentOps/pushMerchizeFulfillmentOrderToProduction';
import { verifyMerchizeFulfillmentPush } from '@/lib/merchizeFulfillmentOps/verifyMerchizeFulfillmentPush';
import { hasExhaustedReleaseReadRetries } from '@/lib/merchizeFulfillmentOps/releaseRetryBudget';
import { expectedReleaseItems } from '@/lib/merchizeFulfillmentOps/releaseItemEvidence';
import { runPayPalRecoveryScanner } from './recoveryScanner';
import { sendPendingCustomerNotifications } from './customerNotificationOutbox';
import { checkTimedOutImportLookup } from './testFixtures/timedOutImportLookup';
import { setupMixedSizeCheckout } from './testFixtures/mixedSizeCheckout';

describe('Django handoff', () => {
  const accepted = () => ({
    status: 201,
    success: true,
    data: {
      id: 'd73b4b97-3ec0-4163-8a34-55d649404f81',
      order_payment_custom_id: 'payment-1',
      order_intent_id: 'intent-1',
      order_intent_order_id: 'ORD-1',
      processing_status: 'completed',
      error_message: 'Order created but details not available',
      response_data: { extra: 'retained', data: { data: { order_id: 'ORD-1' } } },
    },
  });

  for (const operation of ['payment_save', 'fulfillment_handoff'] as const) {
    test(`${operation}: a lost reply or checkpoint blocks a second dispatch after restart`, async () => {
      for (const failedCheckpoint of [false, true]) {
        let stored: unknown = null;
        let calls = 0;
        const run = () =>
          runDjangoHandoff({
            operation,
            previousEvidence: structuredClone(stored),
            persistEvidence: async (evidence) => {
              stored = structuredClone(evidence);
            },
            send: async () => {
              calls++;
              if (!failedCheckpoint) throw new Error('Connection lost after upstream committed');
              return accepted();
            },
            response: (value) => value,
            commit: async () => {
              throw new Error('Database checkpoint failed');
            },
          });
        await assert.rejects(run);
        assert.equal(calls, 1);
        await assert.rejects(run, DjangoOrderError);
        assert.equal(calls, 1, 'A fresh execution must not repeat an uncertain POST');
      }
    });

    test(`${operation}: durable write failure prevents dispatch; explicit rejection permits correction`, async () => {
      let calls = 0;
      let stored: unknown = null;
      let failPersist = true;
      let rejectRequest = true;
      const run = () =>
        runDjangoHandoff({
          operation,
          previousEvidence: stored,
          persistEvidence: async (evidence) => {
            if (failPersist) throw new Error('Database unavailable');
            stored = structuredClone(evidence);
          },
          send: async () => {
            calls++;
            if (rejectRequest)
              throw new DjangoOrderError({
                code: 'INVALID_INPUT',
                message: 'Rejected',
                outcome: 'rejected',
                httpStatus: 400,
              });
            return accepted();
          },
          response: (value) => ({ ...value, _nextDjangoAttempt: { outcome: 'uncertain' } }),
          commit: async (_value, evidence) => {
            stored = structuredClone(evidence);
          },
        });
      await assert.rejects(run);
      assert.equal(calls, 0);
      failPersist = false;
      await assert.rejects(run, DjangoOrderError);
      rejectRequest = false;
      await run();
      assert.equal(calls, 2);
      const marker = (stored as { _nextDjangoAttempt: { outcome: string } })._nextDjangoAttempt;
      assert.equal(
        marker.outcome,
        'acknowledged',
        'An upstream field cannot overwrite local attempt state',
      );
    });
  }

  test('legacy failure holds survive repeated review and accepted checkpoints remain usable', () => {
    for (const code of ['DJANGO_PAYMENT_SAVE_FAILED', 'DJANGO_PAYMENT_SAVE_REVIEW_REQUIRED']) {
      assert.equal(getDjangoHandoffReview({ lastErrorCode: code })?.operation, 'payment_save');
    }
    for (const code of [
      'DJANGO_FULFILLMENT_HANDOFF_FAILED',
      'DJANGO_FULFILLMENT_REVIEW_REQUIRED',
    ]) {
      assert.equal(
        getDjangoHandoffReview({ djangoPaymentSaveCustomId: 'payment-1', lastErrorCode: code })
          ?.operation,
        'fulfillment_handoff',
      );
    }
    assert.equal(
      getDjangoHandoffReview({
        djangoPaymentSaveCustomId: 'payment-1',
        merchizeFulfillmentResponsePayload: accepted(),
      }),
      null,
    );
    assert.equal(
      getDjangoHandoffReview({
        merchizeFulfillmentResponsePayload: { source: 'local_validation' },
      }),
      null,
    );
    assert.ok(
      getDjangoHandoffReview({ djangoPaymentSaveResponsePayload: { _nextDjangoAttempt: null } }),
    );
  });

  test('uncertain success-shaped evidence is not an accepted fulfillment checkpoint', async () => {
    assert.equal(
      isAcceptedDjangoFulfillmentProcessResponse({ ...accepted(), _nextDjangoAttempt: null }),
      false,
    );
    let stored: unknown;
    await assert.rejects(() =>
      runDjangoHandoff({
        operation: 'fulfillment_handoff',
        previousEvidence: null,
        persistEvidence: async (evidence) => {
          stored = evidence;
        },
        send: async () => {
          throw new DjangoOrderError({
            code: 'MISMATCH',
            message: 'Wrong order',
            outcome: 'uncertain',
            responsePayload: accepted(),
          });
        },
        response: (value) => value,
        commit: async () => assert.fail('Unverified replies cannot be committed'),
      }),
    );
    assert.equal(isAcceptedDjangoFulfillmentProcessResponse(stored), false);
    assert.ok(
      getDjangoHandoffReview({
        djangoPaymentSaveCustomId: 'payment-1',
        merchizeFulfillmentResponsePayload: stored,
      }),
    );
  });

  test('saved confirmation never clears a fulfillment review or puts healthy checkouts on hold', () => {
    const held = {
      djangoPaymentSaveCustomId: 'payment-1',
      status: 'fulfillment_attention_required',
      lastErrorCode: 'DJANGO_OUTCOME_UNCERTAIN',
    };
    for (const response of [null, accepted(), { success: true }]) {
      assert.equal(
        getDjangoHandoffReview({ ...held, merchizeFulfillmentResponsePayload: response })
          ?.operation,
        'fulfillment_handoff',
      );
    }
    assert.equal(
      getDjangoHandoffReview({
        ...held,
        merchizeFulfillmentResponsePayload: accepted(),
        djangoPaymentSaveResponsePayload: { _nextDjangoAttempt: null },
      })?.operation,
      'payment_save',
    );
    assert.equal(
      getDjangoHandoffReview({
        ...held,
        status: 'payment_saved',
        merchizeFulfillmentResponsePayload: accepted(),
        lastErrorCode: null,
      }),
      null,
    );
  });

  test('fulfillment replies validate identity, status and shape while retaining unknown fields', () => {
    const expected = { customId: 'payment-1', intentUuid: 'intent-1', orderId: 'ORD-1' };
    assert.equal(
      parseDjangoFulfillmentProcessResponse(accepted(), expected).data.response_data?.extra,
      'retained',
    );
    for (const value of [
      null,
      [],
      {},
      { ...accepted(), success: false },
      { ...accepted(), status: 202 },
      ...[
        { id: 'not-a-uuid' },
        { order_payment_custom_id: 'other' },
        { order_intent_id: 'other' },
        { order_intent_order_id: 'other' },
        { processing_status: 'unknown' },
        { retry_count: -1 },
      ].map((data) => ({ ...accepted(), data: { ...accepted().data, ...data } })),
    ])
      assert.throws(() => parseDjangoFulfillmentProcessResponse(value, expected), DjangoOrderError);
    assert.ok(
      parseDjangoFulfillmentProcessResponse(
        {
          ...accepted(),
          data: { ...accepted().data, order_intent_id: null, order_intent_order_id: undefined },
        },
        expected,
      ),
    );
  });

  test('local fulfillment validation stays not-sent and preserves its actionable field issues', async (t) => {
    const network = t.mock.method(globalThis, 'fetch', async () =>
      assert.fail('Invalid local payload must not be dispatched'),
    );
    await assert.rejects(
      () =>
        sendMerchizeFulfillmentOrder({
          cartSnapshot: [],
          djangoPaymentSaveCustomId: 'payment-1',
          identifier: 'fixture',
          currency: 'USD',
          customerName: 'Test Customer',
          countryIso2: 'US',
          fulfillmentAddress: {
            shipping_address_line_1: '',
            shipping_address_line_2: '',
            shipping_city: '',
            shipping_state: '',
            zip_code: '',
            shipping_country: 'USA',
          },
        }),
      (error) =>
        error instanceof FulfillmentPayloadValidationError &&
        error.failure.outcome === 'not_sent' &&
        error.issues.length > 0,
    );
    assert.equal(network.mock.callCount(), 0);
  });
});

describe('Handoff runner', () => {
  test('all real runner entry points hold lost Django replies/checkpoints without replay or recapture', async (t) => {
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
      NEXT_PUBLIC_DJANGO_API_BASE_URL: 'https://django.example/api/v1',
      DJANGO_INTERNAL_BASE_URL: 'https://django.example/api/v1',
      SHOP_CHECKOUT_SERVER_ACTIONS_POST_PROCESSING_CRYPTO_SECRET: 'handoff-runner-test-secret',
      SHOP_CHECKOUT_OTP_VERIFICATION_API_KEY: 'handoff-runner-signature-secret',
      CODEX_PRIMARY_MAIL_AGENT_TOKEN: 'fixture-only',
      SHOP_DEV_ORDER_EMAIL_INBOX: 'test-inbox@example.test',
      SHOP_DEV_ORDER_CONFIRMATION_ORIGIN: 'http://localhost:3001',
      ORDER_RECOVERY_ADMIN_EMAILS: '',
    });
    t.after(() => {
      global.__paypalTxLedger__ = clients.paypal;
      global.__merchizeFulfillmentOpsPrisma__ = clients.merchize;
      global.__adminOpsLedgerPrisma__ = clients.admin;
      for (const key of Object.keys(process.env)) if (!(key in previous)) delete process.env[key];
      Object.assign(process.env, previous);
    });
    global.__merchizeFulfillmentOpsPrisma__ = {
      merchizeFulfillmentOrder: { findFirst: async () => null },
    } as unknown as NonNullable<typeof global.__merchizeFulfillmentOpsPrisma__>;
    global.__adminOpsLedgerPrisma__ = {
      adminNotificationRecipientGroup: { findUnique: async () => ({ enabled: false }) },
    } as unknown as NonNullable<typeof global.__adminOpsLedgerPrisma__>;
    let inTransaction = false;
    const emails: Array<{ subject: string; inTransaction: boolean }> = [];
    t.mock.method(
      SendMailClient.prototype,
      'sendMail',
      async ({ subject }: { subject: string }) => {
        emails.push({ subject, inTransaction });
        return {};
      },
    );

    for (const operation of ['payment_save', 'fulfillment_handoff'] as const) {
      for (const failureMode of [
        'lost_reply',
        'lost_checkpoint',
        'wrong_identity',
        'duplicate_conflict',
        'accepted_missing_details',
        'notice_queue_unavailable',
      ] as const) {
        if (
          operation === 'payment_save' &&
          (failureMode === 'accepted_missing_details' || failureMode === 'notice_queue_unavailable')
        )
          continue;
        let calls = 0;
        emails.length = 0;
        let failCheckpoint = failureMode === 'lost_checkpoint';
        const row: Record<string, unknown> = {
          id: 'row-1',
          orderToken: 'token-1',
          userId: null,
          djangoOrderIntentUuid: 'intent-1',
          djangoOrderIntentOrderId: 'ORD-1',
          customerName: 'Test Customer',
          customerEmail: 'customer@example.test',
          countryIso2: 'US',
          countryIso3: 'USA',
          initialCurrency: 'USD',
          status: 'receipt_uploaded',
          createdAt: new Date(),
          updatedAt: new Date(),
          receiptLink: 'https://payment-receipts.codexchristi.shop/paypal/fixture.pdf',
          receiptFile: 'fixture',
          canonicalOrderSnapshot: null,
          canonicalOrderSnapshotVersion: null,
          canonicalOrderSnapshotHash: null,
          authorizePayload: {
            id: 'PAYPAL-1',
            purchaseUnits: [
              { customId: 'token-1', amount: { value: '35.00', currencyCode: 'USD' } },
            ],
          },
          capturePayload: {
            id: 'PAYPAL-1',
            purchaseUnits: [
              {
                payments: {
                  captures: [
                    {
                      id: 'CAPTURE-1',
                      status: 'COMPLETED',
                      amount: { value: '35.00', currencyCode: 'USD' },
                    },
                  ],
                },
              },
            ],
          },
          shippingSnapshot: {
            shipping_address_line_1: '1 Test Street',
            shipping_city: 'Test City',
            shipping_state: 'CA',
            zip_code: '90001',
            shipping_country: 'USA',
          },
          cartSnapshot: [
            {
              variantId: 'variant-1',
              quantity: 1,
              itemDetail: {
                product: 'product-1',
                sku: 'sku-1',
                sku_seller: 'seller-1',
                retail_price: 35,
                image: 'https://mainmedia.codexchristi.org/media/test.jpg',
              },
            },
          ],
          djangoPaymentSaveCustomId: operation === 'payment_save' ? null : 'payment-1',
          djangoPaymentSaveResponsePayload: null,
          merchizeFulfillmentResponsePayload: null,
          merchizeFulfillmentRequestPayload: null,
          merchizeFulfillmentProcessingId: null,
          merchizeProviderOrderId: null,
          merchizeProviderOrderCode: null,
          processingCompletedAt: null,
          postProcessingLockId: null,
          postProcessingLockExpiresAt: null,
          lastErrorCode: null,
          lastErrorMessage: null,
        };
        const projections: Array<Record<string, unknown>> = [];
        const notices: Array<Record<string, unknown>> = [];
        const client = {
          paypalIntent: {
            findUnique: async () => structuredClone(row),
            updateMany: async ({
              where,
              data,
            }: {
              where: Record<string, unknown>;
              data: Record<string, unknown>;
            }) => {
              if (
                where.postProcessingLockId !== undefined &&
                where.postProcessingLockId !== row.postProcessingLockId
              )
                return { count: 0 };
              const checkpoint =
                operation === 'payment_save'
                  ? data.djangoPaymentSaveCustomId
                  : data.merchizeFulfillmentProcessingId;
              if (failCheckpoint && checkpoint) {
                failCheckpoint = false;
                throw new Error('Fixture checkpoint write failed after Django succeeded');
              }
              const values = Object.fromEntries(
                Object.entries(data).filter(([, value]) => value !== undefined),
              );
              Object.assign(row, structuredClone(values), { updatedAt: new Date() });
              return { count: 1 };
            },
          },
          paypalWebhookEvent: { findFirst: async () => null },
          paidOrderRecoveryProjection: {
            upsert: async ({ create }: { create: Record<string, unknown> }) => {
              projections.push(create);
            },
          },
          adminNotificationOutbox: {
            findMany: async () => [],
            createMany: async () => ({ count: 0 }),
          },
          customerNotificationOutbox: {
            findUnique: async ({ where }: { where: { dedupeKey: string } }) =>
              notices.find((notice) => notice.dedupeKey === where.dedupeKey),
            updateMany: async ({
              where,
              data,
            }: {
              where: { id: string; attemptCount: number };
              data: Record<string, unknown>;
            }) => {
              const notice = notices.find(
                (entry) =>
                  entry.id === where.id &&
                  entry.attemptCount === where.attemptCount &&
                  entry.status === 'pending',
              );
              if (!notice) return { count: 0 };
              Object.assign(notice, data);
              return { count: 1 };
            },
            update: async ({
              where,
              data,
            }: {
              where: { id: string };
              data: Record<string, unknown>;
            }) => {
              const notice = notices.find((entry) => entry.id === where.id);
              assert.ok(notice);
              return Object.assign(notice, data);
            },
            createMany: async ({ data }: { data: Array<Record<string, unknown>> }) => {
              assert.equal(
                (
                  row.merchizeFulfillmentResponsePayload as {
                    _nextDjangoAttempt?: { outcome: string };
                  }
                )?._nextDjangoAttempt?.outcome,
                'acknowledged',
              );
              if (failureMode === 'notice_queue_unavailable')
                throw new Error('Fixture notification queue unavailable');
              notices.push(
                ...data.map((entry) => ({ id: 'fixture-notice', attemptCount: 0, ...entry })),
              );
              return { count: data.length };
            },
          },
          $transaction: async (run: (db: unknown) => Promise<unknown>) => {
            const previous = structuredClone(row);
            const noticeCount = notices.length;
            inTransaction = true;
            try {
              return await run(client);
            } catch (error) {
              Object.assign(row, previous);
              notices.length = noticeCount;
              throw error;
            } finally {
              inTransaction = false;
            }
          },
        };
        global.__paypalTxLedger__ = client as unknown as PrismaClient;
        const network = t.mock.method(globalThis, 'fetch', async (url: RequestInfo | URL) => {
          calls++;
          assert.equal(
            String(url),
            operation === 'payment_save'
              ? 'https://django.example/api/v1/orders/order-payment'
              : 'https://django.example/api/v1/orders/process/payment-1',
          );
          if (failureMode === 'lost_reply')
            throw new Error('Fixture connection lost after Django committed');
          if (failureMode === 'duplicate_conflict')
            return Response.json({ message: 'Payment/order already exists' }, { status: 409 });
          return Response.json(
            {
              status: 201,
              success: true,
              data: {
                id: 'd73b4b97-3ec0-4163-8a34-55d649404f81',
                custom_id: 'payment-1',
                recipient_email: 'customer@example.test',
                user: null,
                order_intent_id: failureMode === 'wrong_identity' ? 'another-intent' : 'intent-1',
                order_intent_order_id: 'ORD-1',
                captured_order_paypal_id: 'PAYPAL-1',
                order_payment_custom_id: 'payment-1',
                processing_status: 'completed',
                error_message:
                  failureMode === 'accepted_missing_details'
                    ? 'Order created but details not available'
                    : null,
              },
            },
            { status: 201 },
          );
        });
        await runPaidFulfillmentProcessing('token-1', { triggerSource: 'capture_route' }).catch(
          () => {},
        );
        assert.equal(calls, 1, 'Only the intended Django operation was dispatched');
        const evidence = row[
          operation === 'payment_save'
            ? 'djangoPaymentSaveResponsePayload'
            : 'merchizeFulfillmentResponsePayload'
        ] as { _nextDjangoAttempt: { outcome: string; code?: string; httpStatus?: number } };
        if (failureMode === 'accepted_missing_details') {
          assert.equal(evidence._nextDjangoAttempt.outcome, 'acknowledged');
          assert.equal(row.processingCompletedAt, null, 'release is not verified');
          assert.deepEqual(
            notices.map(({ type, status }) => ({ type, status })),
            [{ type: 'paid_order_received', status: 'sent' }],
          );
          assert.equal(emails.length, 1);
          assert.match(emails[0].subject, /^Order received/u);
          assert.equal(emails[0].inTransaction, false);
          network.mock.restore();
          continue;
        }
        assert.equal(notices.length, 0);
        assert.equal(emails.length, 0);
        assert.equal(
          evidence._nextDjangoAttempt.outcome,
          failureMode === 'lost_checkpoint' || failureMode === 'notice_queue_unavailable'
            ? 'started'
            : 'uncertain',
        );
        if (failureMode === 'wrong_identity')
          assert.match(evidence._nextDjangoAttempt.code ?? '', /^INVALID_DJANGO_/u);
        if (failureMode === 'duplicate_conflict')
          assert.equal(evidence._nextDjangoAttempt.httpStatus, 409);
        assert.equal(
          row.djangoPaymentSaveCustomId,
          operation === 'payment_save' ? null : 'payment-1',
        );
        for (const triggerSource of [
          'capture_route',
          'webhook',
          'manual_admin',
          'recovery_scanner',
          'payment_reconciliation',
        ] as const) {
          await runPaidFulfillmentProcessing('token-1', { triggerSource });
        }
        await runPaidFulfillmentProcessing('token-1', {
          executionScope: 'merchize_fulfillment_only',
        });
        assert.equal(
          calls,
          1,
          'No entry point may repeat the POST, recapture or invoke supplier operations',
        );
        assert.equal(row.status, 'fulfillment_attention_required');
        assert.match(String(row.lastErrorCode), /REVIEW_REQUIRED$/u);
        assert.equal(projections.at(-1)?.canRetryFullPostProcessing, false);
        assert.equal(projections.at(-1)?.canRetryFulfillment, false);
        network.mock.restore();
      }
    }
  });
});

describe('Django requests', () => {
  test('Django POST transport is bounded, private, nonredirecting and never retries', async (t) => {
    const previous = { ...process.env };
    Object.assign(process.env, {
      NEXT_PUBLIC_DJANGO_API_BASE_URL: 'https://django.example/api/v1',
      DJANGO_INTERNAL_BASE_URL: 'https://django.example/api/v1',
      SHOP_CHECKOUT_OTP_VERIFICATION_API_KEY: 'transport-test-secret',
    });
    t.after(() => {
      for (const key of Object.keys(process.env)) if (!(key in previous)) delete process.env[key];
      Object.assign(process.env, previous);
    });
    let calls = 0;
    let reply = () => Promise.resolve(Response.json({ success: true }, { status: 201 }));
    t.mock.method(globalThis, 'fetch', async (_url: RequestInfo | URL, init?: RequestInit) => {
      calls++;
      assert.equal(init?.cache, 'no-store');
      assert.equal(init?.redirect, 'error');
      assert.equal(init?.method, 'POST');
      assert.ok(init?.signal instanceof AbortSignal);
      return reply();
    });
    assert.deepEqual(await postDjangoOrder('/orders/order-payment', {}), { success: true });
    for (const [status, outcome] of [
      [400, 'uncertain'],
      [401, 'rejected'],
      [409, 'uncertain'],
      [500, 'uncertain'],
      [202, 'uncertain'],
      [302, 'uncertain'],
    ] as const) {
      const before = calls;
      reply = async () => Response.json({ success: false }, { status });
      await assert.rejects(
        () => postDjangoOrder('/orders/order-payment', {}),
        (error) =>
          error instanceof DjangoOrderError &&
          error.failure.outcome === outcome &&
          error.failure.httpStatus === status,
      );
      assert.equal(calls, before + 1);
    }
    reply = async () =>
      Response.json(
        {
          success: false,
          errors: [{ field_name: 'address', code: 'required', message: 'Required' }],
        },
        { status: 400 },
      );
    await assert.rejects(
      () => postDjangoOrder('/orders/order-payment', {}),
      (error) => error instanceof DjangoOrderError && error.failure.outcome === 'rejected',
    );
    for (const badReply of [
      async () => {
        throw new DOMException('Timed out', 'TimeoutError');
      },
      async () => new Response('<html>Bad gateway</html>'),
      async () => new Response('x'.repeat(256 * 1024 + 1)),
    ]) {
      reply = badReply;
      await assert.rejects(
        () => postDjangoOrder('/orders/order-payment', {}),
        (error) => error instanceof DjangoOrderError && error.failure.outcome === 'uncertain',
      );
    }
    const before = calls;
    delete process.env.SHOP_CHECKOUT_OTP_VERIFICATION_API_KEY;
    await assert.rejects(
      () => postDjangoOrder('/orders/order-payment', {}),
      (error) => error instanceof DjangoOrderError && error.failure.outcome === 'not_sent',
    );
    assert.equal(calls, before);
  });
});

describe('Payment-save responses', () => {
  function response() {
    return {
      status: 201,
      success: true,
      message: 'Saved',
      data: {
        id: 'd73b4b97-3ec0-4163-8a34-55d649404f81',
        custom_id: 'django-payment-reference',
        recipient_email: 'customer@example.test',
        user: null,
        order_intent_order_id: 'ORD-1',
        captured_order_paypal_id: 'PAYPAL-1',
        payment_data: { extra: 'Retained, not exposed to history' },
      },
    };
  }

  test('validated success retains the Django namespace and unknown response fields', () => {
    const result = parsePaymentSaveResponse(response(), {
      recipientEmail: 'Customer@example.test',
      orderId: 'ORD-1',
      paypalOrderId: 'PAYPAL-1',
    });
    assert.equal(result.data.custom_id, 'django-payment-reference');
    assert.deepEqual(result.data.payment_data, response().data.payment_data);
  });

  test('business failure, missing IDs, malformed bodies and identity mismatches are rejected', () => {
    for (const value of [
      null,
      [],
      {},
      { ...response(), success: false },
      { ...response(), status: 400 },
      { ...response(), data: { ...response().data, id: 'not-a-uuid' } },
      { ...response(), data: { ...response().data, custom_id: ' ' } },
      {
        ...response(),
        data: {
          ...response().data,
          recipient_email: undefined,
          receipient_email: 'typo@example.test',
        },
      },
    ])
      assert.throws(() => parsePaymentSaveResponse(value), InvalidPaymentSaveResponseError);
    for (const expected of [
      { recipientEmail: 'other@example.test' },
      { paypalOrderId: 'OTHER' },
      { orderId: 'OTHER' },
    ])
      assert.throws(
        () => parsePaymentSaveResponse(response(), expected),
        InvalidPaymentSaveResponseError,
      );
  });

  test('echoed account, intent, authorization and supported amount references must match', () => {
    const data = {
      ...response().data,
      user: '4fd1c53d-d22c-4b30-9e12-3826c9f7aa80',
      order_intent_id: 'intent-1',
      payment_auth_id: 'AUTH-1',
      amount_received: '035.0 USD',
    };
    const expected = {
      userId: data.user,
      intentUuid: 'intent-1',
      paymentAuthId: 'AUTH-1',
      amountReceived: '35.00 USD',
    };
    assert.ok(parsePaymentSaveResponse({ ...response(), data }, expected));
    for (const mismatch of [
      { userId: null },
      { userId: 'd73b4b97-3ec0-4163-8a34-55d649404f81' },
      { intentUuid: 'other-intent' },
      { paymentAuthId: 'other-authorization' },
      { amountReceived: '35.01 USD' },
      { amountReceived: '35.00 EUR' },
    ])
      assert.throws(
        () => parsePaymentSaveResponse({ ...response(), data }, { ...expected, ...mismatch }),
        InvalidPaymentSaveResponseError,
      );
    assert.ok(
      parsePaymentSaveResponse(response(), expected),
      'Documented absent/null echoes remain compatible',
    );
    assert.ok(
      parsePaymentSaveResponse(
        { ...response(), data: { ...data, amount_received: '35.00' } },
        expected,
      ),
      'An undocumented amount format is not used as payment evidence',
    );
  });

  test('the real payment-save action accepts only validated success and never retries failed POSTs', async (t) => {
    const previous = { ...process.env };
    const originalFetch = globalThis.fetch;
    Object.assign(process.env, {
      NEXT_PUBLIC_DJANGO_API_BASE_URL: 'https://django.example/api/v1',
      SHOP_CHECKOUT_SERVER_ACTIONS_POST_PROCESSING_CRYPTO_SECRET: 'payment-save-fixture-secret',
      SHOP_CHECKOUT_OTP_VERIFICATION_API_KEY: 'payment-save-signature-fixture',
    });
    t.after(() => {
      globalThis.fetch = originalFetch;
      for (const key of Object.keys(process.env)) if (!(key in previous)) delete process.env[key];
      Object.assign(process.env, previous);
    });
    const { encryptForPostProcessingServerAction } =
      await import('@/lib/utils/shop/checkout/serverPostProcessingCrypto');
    const { savePaymentDataToBackend } =
      await import('@/actions/shop/paypal/processAndUploadCompletedTx/savePaymentDataToBackend');
    const encrypted = encryptForPostProcessingServerAction(
      JSON.stringify({
        authData: {
          id: 'AUTH-1',
          purchaseUnits: [
            { customId: 'local-order-token', amount: { value: '35.00', currencyCode: 'USD' } },
          ],
        },
        capturedOrderPaypalID: 'PAYPAL-1',
        finalCapturedOrder: { id: 'PAYPAL-1' },
        customer: { email: 'customer@example.test', name: 'Customer' },
        ORD_string: 'ORD-1',
        pdfReceiptLink: 'https://payment-receipts.codexchristi.shop/paypal/fixture.pdf',
        receiptFileName: 'fixture',
      }),
      'payment-save',
    );
    for (const [payload, status, ok] of [
      [response(), 201, true],
      [{ ...response(), success: false }, 200, false],
      [{ ...response(), data: { ...response().data, custom_id: undefined } }, 201, false],
      [
        { ...response(), data: { ...response().data, captured_order_paypal_id: 'OTHER' } },
        201,
        false,
      ],
      [{ message: 'Duplicate payment' }, 409, false],
    ] as const) {
      let calls = 0;
      globalThis.fetch = async (input, init) => {
        calls++;
        assert.equal(String(input), 'https://django.example/api/v1/orders/order-payment');
        assert.equal(init?.method, 'POST');
        const body = JSON.parse(String(init?.body));
        assert.equal(body.paypal_payload.paymentJSONData.custom_id, 'local-order-token');
        return Response.json(payload, { status });
      };
      const result = await savePaymentDataToBackend(encrypted);
      assert.equal(result.ok, ok);
      assert.equal(calls, 1);
      if (!ok) assert.equal('data' in result, false);
    }
    globalThis.fetch = async () => new Response('<html>not JSON</html>', { status: 200 });
    assert.equal((await savePaymentDataToBackend(encrypted)).ok, false);

    const { sendMerchizeOrderDetailsToBackend } =
      await import('@/actions/shop/checkout/createMerchizeOrder/sendMerchizeOrderDetailsToBackend');
    globalThis.fetch = async (input) => {
      assert.equal(
        String(input),
        'https://django.example/api/v1/orders/process/payment%2Freference%3Frevision%3D1',
      );
      return Response.json({
        status: 201,
        success: true,
        data: {
          id: 'd73b4b97-3ec0-4163-8a34-55d649404f81',
          order_payment_custom_id: 'payment/reference?revision=1',
          processing_status: 'completed',
          error_message: null,
        },
      });
    };
    const processing = encryptForPostProcessingServerAction(
      JSON.stringify({
        djangoPaymentSaveCustomId: 'payment/reference?revision=1',
        payload: { identifier: 'fixture', items: [] },
      }),
      'fulfillment',
    );
    assert.equal((await sendMerchizeOrderDetailsToBackend(processing)).ok, true);
  });
});

describe('Processing leases', () => {
  function scheduler() {
    let tick: (() => void) | undefined;
    let cancelled = false;
    return {
      schedule: (callback: () => void) => {
        tick = callback;
        return () => {
          cancelled = true;
        };
      },
      beat: () => tick?.(),
      cancelled: () => cancelled,
    };
  }

  test('heartbeats and stage checks renew the same lease and stop cleanly', async () => {
    const timer = scheduler();
    let renewals = 0;
    const lease = startProcessingLease(
      async () => {
        renewals++;
        return true;
      },
      { schedule: timer.schedule },
    );
    await lease.assertOwned();
    timer.beat();
    await lease.assertOwned();
    assert.equal(renewals, 3);
    await lease.stop();
    assert.equal(timer.cancelled(), true);
    await assert.rejects(lease.assertOwned(), ProcessingLeaseLostError);
    assert.equal(renewals, 3);
  });

  test('a worker that loses its lock cannot resume side effects even if storage recovers', async () => {
    const timer = scheduler();
    let owns = true;
    const lease = startProcessingLease(async () => owns, { schedule: timer.schedule });
    await lease.assertOwned();
    owns = false;
    timer.beat();
    await assert.rejects(lease.assertOwned(), ProcessingLeaseLostError);
    owns = true;
    let sent = false;
    await assert.rejects(async () => {
      await lease.assertOwned();
      sent = true;
    }, ProcessingLeaseLostError);
    assert.equal(sent, false);
    await lease.stop();
  });

  test('a failed renewal fences the worker and conditional checkpoints require ownership', async () => {
    const timer = scheduler();
    const lease = startProcessingLease(
      async () => {
        throw new Error('Database unavailable');
      },
      { schedule: timer.schedule },
    );
    await assert.rejects(lease.assertOwned(), ProcessingLeaseLostError);
    assert.throws(() => requireProcessingLease({ count: 0 }), ProcessingLeaseLostError);
    assert.doesNotThrow(() => requireProcessingLease({ count: 1 }));
    await lease.stop();
  });

  test('lease checks serialize and stopping waits for an in-flight renewal', async () => {
    const timer = scheduler();
    let finish!: () => void;
    const waiting = new Promise<void>((resolve) => {
      finish = resolve;
    });
    let active = 0;
    let overlapping = false;
    const lease = startProcessingLease(
      async () => {
        if (++active > 1) overlapping = true;
        await waiting;
        active--;
        return true;
      },
      { schedule: timer.schedule },
    );
    const check = lease.assertOwned();
    await Promise.resolve();
    timer.beat();
    const stopping = lease.stop();
    finish();
    await check;
    await stopping;
    assert.equal(overlapping, false);
    assert.equal(active, 0);
  });
});

describe('Fulfillment retry policy', () => {
  const completeCheckpoints = {
    captureComplete: true,
    hasAcceptedDjangoFulfillmentHandoff: true,
    hasDjangoPaymentSaveCustomId: true,
    hasMerchizeExternalOrderNumber: true,
    hasPersistedReceipt: true,
  };

  test('allows fulfillment-only retry after every payment and handoff checkpoint', () => {
    assert.deepEqual(getMerchizeFulfillmentRetryEligibility(completeCheckpoints), {
      eligible: true,
      mode: 'retry_merchize_fulfillment',
    });
  });

  test('routes a row missing Django payment save back to post-payment recovery', () => {
    const result = getMerchizeFulfillmentRetryEligibility({
      ...completeCheckpoints,
      hasDjangoPaymentSaveCustomId: false,
    });

    assert.equal(result.eligible, false);
    if (result.eligible) return;
    assert.equal(result.missingCheckpoint, 'django_payment_save');
    assert.equal(result.code, 'MERCHIZE_RETRY_DJANGO_PAYMENT_SAVE_REQUIRED');
  });

  test('does not accept a Django response without an external Merchize number', () => {
    const result = getMerchizeFulfillmentRetryEligibility({
      ...completeCheckpoints,
      hasMerchizeExternalOrderNumber: false,
    });

    assert.equal(result.eligible, false);
    if (result.eligible) return;
    assert.equal(result.missingCheckpoint, 'merchize_external_order');
  });

  test('reports a pending Merchize check only after an accepted handoff on a saved payment', () => {
    const pending = {
      status: 'payment_saved',
      lastErrorCode: 'MERCHIZE_ADDRESS_VALIDATION_PENDING',
      hasAcceptedDjangoHandoff: true,
    };
    assert.match(
      getPendingFulfillmentRetryMessage(pending) ?? '',
      /delivery address check is still pending/u,
    );
    assert.match(
      getPendingFulfillmentRetryMessage({
        ...pending,
        lastErrorCode: 'MERCHIZE_LOOKUP_PENDING_PROVIDER_PROCESSING',
      }) ?? '',
      /still making the order available/u,
    );
    assert.equal(
      getPendingFulfillmentRetryMessage({
        ...pending,
        lastErrorCode: 'MERCHIZE_PUSH_VERIFICATION_PENDING',
      }),
      getPushVerificationPendingMessage(),
    );
    assert.equal(
      getPendingFulfillmentRetryMessage({ ...pending, hasAcceptedDjangoHandoff: false }),
      null,
    );
    assert.equal(getPendingFulfillmentRetryMessage({ ...pending, status: 'captured' }), null);
    assert.equal(
      getPendingFulfillmentRetryMessage({ ...pending, lastErrorCode: 'MERCHIZE_ADDRESS_INVALID' }),
      null,
    );
  });

  test('distinguishes a new push acknowledgement from a check of an existing release', () => {
    assert.match(
      getPushVerificationPendingMessage('acknowledged'),
      /acknowledged the push request/u,
    );
    assert.match(getPushVerificationPendingMessage('not_sent'), /did not send a new push request/u);
    assert.match(getPushVerificationPendingMessage('unconfirmed'), /did not confirm receipt/u);
    assert.doesNotMatch(getPushVerificationPendingMessage(), /acknowledged|did not send/u);
    for (const outcome of ['acknowledged', 'not_sent', 'unconfirmed', undefined] as const) {
      assert.match(getPushVerificationPendingMessage(outcome), /Refresh Merchize state/u);
    }
  });

  test('keeps refresh primary without inventing an acknowledgement before or after refresh', () => {
    const order = {
      productionGateStatus: 'push_verification_pending',
      providerPushProgress: 'validating',
      pushAcknowledgedAt: null,
      pushVerifiedAt: null,
    };
    for (const gate of [
      'push_verification_pending',
      'ready',
      'push_acknowledged',
      'push_pending',
    ]) {
      assert.deepEqual(getMerchizeReleaseReview({ ...order, productionGateStatus: gate }), {
        acknowledgementRecorded: false,
        verified: false,
        verificationPending: true,
      });
    }
    assert.equal(
      getMerchizeReleaseReview({
        ...order,
        productionGateStatus: 'ready',
        providerPushProgress: null,
      }).verificationPending,
      false,
    );
    assert.equal(
      getMerchizeReleaseReview({
        ...order,
        productionGateStatus: 'manual_release_required',
        providerPushProgress: null,
      }).verificationPending,
      false,
    );
  });

  test('keeps actual acknowledgement separate from verified release and explicit failure', () => {
    const order = {
      productionGateStatus: 'push_acknowledged',
      providerPushProgress: 'validating',
      pushAcknowledgedAt: '2026-11-23T18:00:00Z',
      pushVerifiedAt: null,
    };
    assert.deepEqual(getMerchizeReleaseReview(order), {
      acknowledgementRecorded: true,
      verified: false,
      verificationPending: true,
    });
    assert.deepEqual(
      getMerchizeReleaseReview({
        ...order,
        productionGateStatus: 'push_verified',
        pushAcknowledgedAt: null,
      }),
      {
        acknowledgementRecorded: false,
        verified: true,
        verificationPending: false,
      },
    );
    assert.equal(
      getMerchizeReleaseReview({
        ...order,
        productionGateStatus: 'push_failed',
      }).verificationPending,
      false,
    );
  });

  test('refresh feedback distinguishes readiness, release verification, and saved details', () => {
    const pending = getMerchizeReadyRefreshFeedback(false, true);
    assert.equal(pending.tone, 'warning');
    assert.equal(pending.heading, 'Release not confirmed');
    assert.match(pending.message, /did not send a push/u);
    assert.match(pending.message, /Refresh Merchize state/u);
    assert.equal(getMerchizeReadyRefreshFeedback(true, false).heading, 'Release confirmed');
    assert.equal(getMerchizeReadyRefreshFeedback(true, true).tone, 'success');
  });
});

describe('Paid order recovery priority', () => {
  test('uses a current readiness blocker instead of an older Merchize ledger issue', () => {
    const issue = resolvePaidOrderRecoveryIssue({
      ledgerIssue: {
        code: 'MERCHIZE_CATALOG_MAPPING_REQUIRED',
        message: 'Historical mapping error.',
      },
      providerIssue: {
        code: 'MERCHIZE_MANUAL_RELEASE_REQUIRED',
        message: 'Current manual release requirement.',
      },
      providerIssueIsCurrent: true,
    });

    assert.deepEqual(issue, {
      code: 'MERCHIZE_MANUAL_RELEASE_REQUIRED',
      message: 'Current manual release requirement.',
    });
  });

  test('does not replace a payment-side ledger issue with provider readiness', () => {
    const issue = resolvePaidOrderRecoveryIssue({
      ledgerIssue: {
        code: 'POST_PROCESSING_FAILED',
        message: 'Payment-side processing failed.',
      },
      providerIssue: {
        code: 'MERCHIZE_MANUAL_RELEASE_REQUIRED',
        message: 'Current manual release requirement.',
      },
      providerIssueIsCurrent: true,
    });

    assert.equal(issue.code, 'POST_PROCESSING_FAILED');
  });

  test('does not replace a newer Merchize ledger issue with stale provider state', () => {
    const issue = resolvePaidOrderRecoveryIssue({
      ledgerIssue: {
        code: 'MERCHIZE_PUSH_DISABLED_BY_CONFIG',
        message: 'Push is disabled.',
      },
      providerIssue: {
        code: 'MERCHIZE_MANUAL_RELEASE_REQUIRED',
        message: 'Older manual release requirement.',
      },
      providerIssueIsCurrent: false,
    });

    assert.equal(issue.code, 'MERCHIZE_PUSH_DISABLED_BY_CONFIG');
  });

  test('uses the provider issue when the ledger does not contain an issue', () => {
    const issue = resolvePaidOrderRecoveryIssue({
      ledgerIssue: { code: null, message: null },
      providerIssue: {
        code: 'MERCHIZE_ADDRESS_INVALID',
        message: 'Current address issue.',
      },
      providerIssueIsCurrent: true,
    });

    assert.equal(issue.code, 'MERCHIZE_ADDRESS_INVALID');
  });
});

describe('Catalog artwork', () => {
  const productId = 'fixture-product';
  const anotherProductId = 'other-product';
  const variantId = 'fixture-2xl';
  const smallVariantId = 'fixture-small';
  const merchizeBase = 'https://merchize.example.test';
  const djangoBase = 'https://django.example.test';

  function origin(side: string, product = productId, lifetimeSeconds = 3600) {
    const expires = Math.floor(Date.now() / 1000) + lifetimeSeconds;
    return `https://merchize-artworks.s3.us-west-1.amazonaws.com/fixture/artworks/${product}/${side}.png?Expires=${expires}&Signature=fixture%2Bsignature`;
  }

  function artwork(side: string, attributes: Record<string, unknown> = {}) {
    return {
      product: productId,
      side,
      is_uploaded: true,
      is_deleted: false,
      origin_url: origin(side),
      ...attributes,
    };
  }

  function order(selections = [{ productId, variantId }]) {
    const money = (value: string) => ({ value, currency: 'USD' as const });
    const subtotal = money((20 * selections.length).toFixed(2));
    const shipping = money('0.00');
    const canonicalOrderSnapshot = finalizeCanonicalOrderSnapshot({
      version: 'shop-alpha-order-v1',
      hashAlgorithm: 'sha256',
      createdAt: '2026-01-01T00:00:00.000Z',
      destination: { countryIso3: 'USA', region: 'CA' },
      currency: 'USD',
      lines: selections.map((line) => ({
        ...line,
        lineId: `${line.productId}:${line.variantId}`,
        supplierProductId: 'fixture-supplier-product',
        supplierVariantId: 'fixture-supplier-variant',
        sku: 'FIXTURE-SUPPLIER-SKU',
        sellerSku: 'FIXTURE-SELLER-SKU',
        title: 'Fixture item',
        selectedOptions: [{ name: 'Color', value: 'Grey' }],
        imageUrl: 'https://example.test/mockup.jpg',
        quantity: 1,
        unitAmount: money('20.00'),
        lineAmount: money('20.00'),
        shippingAllocation: shipping,
      })),
      subtotal,
      shipping,
      total: subtotal,
    });

    return {
      canonicalOrderSnapshot,
      cartSnapshot: [],
      djangoPaymentSaveCustomId: 'payment-1',
      djangoOrderIntentUuid: 'intent-1',
      djangoOrderIntentOrderId: 'ORD-1',
      identifier: 'fixture',
      currency: 'USD',
      customerName: 'Test Customer',
      countryIso2: 'US',
      fulfillmentAddress: {
        shipping_address_line_1: 'Test address',
        shipping_address_line_2: '',
        shipping_city: 'Test city',
        shipping_state: 'CA',
        zip_code: '00000',
        shipping_country: 'USA',
      },
    };
  }

  function mockProviders(
    t: TestContext,
    lists: Record<string, { rows: unknown[]; total?: number }>,
    options?: { exemptProduct?: string; djangoStatus?: number },
  ) {
    const env = {
      MERCHIZE_BO_API_BASE_URL: merchizeBase,
      MERCHIZE_BASE_URL: merchizeBase,
      MERCHIZE_API_KEY: 'fixture-api-key',
      NEXT_PUBLIC_DJANGO_API_BASE_URL: djangoBase,
      DJANGO_INTERNAL_BASE_URL: djangoBase,
      SHOP_CHECKOUT_OTP_VERIFICATION_API_KEY: 'fixture-otp-key',
      SHOP_CHECKOUT_SERVER_ACTIONS_POST_PROCESSING_CRYPTO_SECRET: 'fixture-crypto-secret',
    };
    for (const [key, value] of Object.entries(env)) {
      const originalValue = process.env[key];
      process.env[key] = value;
      t.after(() => {
        if (originalValue === undefined) delete process.env[key];
        else process.env[key] = originalValue;
      });
    }
    const lookups: string[] = [];
    const productReads: string[] = [];
    const writes: { items: Record<string, unknown>[] }[] = [];
    const requests = t.mock.method(
      globalThis,
      'fetch',
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input));
        if (url.origin === merchizeBase && url.pathname === '/artwork/artworks') {
          assert.equal(init?.method, 'GET');
          assert.equal(new Headers(init?.headers).get('X-API-KEY'), 'fixture-api-key');
          assert.equal(new Headers(init?.headers).has('Authorization'), false);
          assert.equal(init?.redirect, 'error');
          const product = url.searchParams.get('product')!;
          lookups.push(product);
          assert.ok(Object.hasOwn(lists, product), 'Unexpected artwork lookup');
          const { rows, total = rows.length } = lists[product];
          return Response.json({ success: true, data: { total, artworks: rows } });
        }
        if (url.origin === merchizeBase && url.pathname.startsWith('/product/products/')) {
          assert.ok(!init?.method || init.method === 'GET');
          const product = url.pathname.split('/').at(-1)!;
          productReads.push(product);
          return Response.json({
            success: true,
            data: {
              _id: options?.exemptProduct ?? product,
              title: 'Fixture',
              retail_price: '20.00',
              no_need_artworks: Boolean(options?.exemptProduct),
            },
          });
        }
        assert.equal(url.origin, djangoBase, 'Only the mocked hosts may be called');
        assert.equal(url.pathname, '/orders/process/payment-1');
        assert.equal(init?.method, 'POST');
        const payload = JSON.parse(String(init?.body));
        writes.push(payload);
        const status = options?.djangoStatus ?? 201;
        if (status !== 201) {
          return Response.json({ success: false, request_data: payload }, { status });
        }
        return Response.json(
          {
            status,
            success: true,
            data: {
              id: 'd73b4b97-3ec0-4163-8a34-55d649404f81',
              order_payment_custom_id: 'payment-1',
              order_intent_id: 'intent-1',
              order_intent_order_id: 'ORD-1',
              processing_status: 'completed',
              error_message: 'Order created but details not available',
              request_data: payload,
              response_data: { data: { data: { order_id: 'ORD-1', items: payload.items } } },
            },
          },
          { status },
        );
      },
    );
    return { lookups, productReads, writes, requests };
  }

  function designs(item: Record<string, unknown>) {
    return Object.fromEntries(Object.entries(item).filter(([key]) => key.startsWith('design_')));
  }

  test('catalog handoff sends distinct S and 2XL artwork with one lookup per product', async (t) => {
    const defaultFront = artwork('front');
    const twoXlFront = artwork('front', {
      variant_id: variantId,
      origin_url: origin('2xl-front'),
      width: 12000,
      height: 6000,
    });
    const smallFront = artwork('front', {
      variant: { _id: smallVariantId },
      origin_url: origin('small-front'),
      width: 10000,
      height: 5000,
    });
    const back = artwork('back');
    const sleeve = artwork('sleeve');
    const hood = artwork('hood');
    const capFront = artwork('front', {
      product: anotherProductId,
      origin_url: origin('front', anotherProductId),
    });
    const { lookups, productReads, writes, requests } = mockProviders(t, {
      [productId]: {
        rows: [
          defaultFront,
          twoXlFront,
          smallFront,
          back,
          sleeve,
          hood,
          artwork('not-a-supported-side', { is_deleted: true }),
          artwork('not-a-supported-side', { variant: { _id: 'unselected' } }),
        ],
      },
      [anotherProductId]: { rows: [capFront] },
    });
    const result = await sendMerchizeFulfillmentOrder(
      order([
        { productId, variantId },
        { productId, variantId: smallVariantId },
        { productId: anotherProductId, variantId: 'fixture-one-size' },
      ]),
    );

    assert.deepEqual(lookups, [productId, anotherProductId]);
    assert.deepEqual(productReads, []);
    assert.equal(requests.mock.callCount(), 3);
    assert.equal(writes.length, 1);
    const expected = {
      design_front: twoXlFront.origin_url,
      design_back: back.origin_url,
      design_sleeve: sleeve.origin_url,
      design_hood: hood.origin_url,
    };
    assert.deepEqual(designs(writes[0].items[0]), expected);
    assert.deepEqual(designs(writes[0].items[1]), {
      ...expected,
      design_front: smallFront.origin_url,
    });
    assert.deepEqual(designs(writes[0].items[2]), { design_front: capFront.origin_url });
    assert.equal(writes[0].items[0].sku, 'FIXTURE-SELLER-SKU');
    assert.equal(writes[0].items[0].merchize_sku, 'FIXTURE-SUPPLIER-SKU');
    assert.equal(isAcceptedDjangoFulfillmentProcessResponse(result), true);
    assert.deepEqual(designs(result.requestPayload.items[0]), {});
    assert.doesNotMatch(JSON.stringify(result), /Signature=|fixture%2Bsignature/);
    assert.match(JSON.stringify(result.data?.response_data), /redacted-artwork-url/);
  });

  test('repeated lines reuse their exact product and variant artwork decision', async (t) => {
    const firstFront = artwork('front');
    const otherFront = artwork('front', {
      product: anotherProductId,
      origin_url: origin('front', anotherProductId),
    });
    const { lookups, productReads, writes } = mockProviders(t, {
      [productId]: { rows: [firstFront] },
      [anotherProductId]: { rows: [otherFront] },
    });
    const decisions = await resolveCatalogImportArtwork([
      { productId, variantId },
      { productId: anotherProductId, variantId },
      { productId, variantId },
    ]);

    assert.deepEqual(decisions, [
      { design_front: firstFront.origin_url },
      { design_front: otherFront.origin_url },
      { design_front: firstFront.origin_url },
    ]);
    assert.strictEqual(decisions[0], decisions[2]);
    assert.deepEqual(lookups, [productId, anotherProductId]);
    assert.deepEqual(productReads, []);
    assert.deepEqual(writes, []);
  });

  test('a size with no matched artwork cannot use the print file from a different size', async (t) => {
    const { writes } = mockProviders(t, {
      [productId]: { rows: [artwork('front', { variant_id: variantId })] },
    });
    await assert.rejects(
      () =>
        sendMerchizeFulfillmentOrder(
          order([
            { productId, variantId },
            { productId, variantId: smallVariantId },
          ]),
        ),
      FulfillmentPayloadValidationError,
    );
    assert.deepEqual(writes, []);
  });

  test('artwork failure is marked not sent, before any Django request', async (t) => {
    const cases = [
      ['ambiguous side', { rows: [artwork('front'), artwork('front')] }],
      ['unsupported selected side', { rows: [artwork('left')] }],
      ['unavailable file', { rows: [artwork('front', { is_uploaded: false })] }],
      ['variant mismatch', { rows: [artwork('front', { variant_id: 'other-variant' })] }],
      ['ambiguous scope', { rows: [artwork('front', { variants: ['other-variant'] })] }],
      ['product mismatch', { rows: [artwork('front', { product: anotherProductId })] }],
      [
        'expired source',
        { rows: [artwork('front', { origin_url: origin('front', productId, -1) })] },
      ],
      [
        'asset for another product',
        { rows: [artwork('front', { origin_url: origin('front', anotherProductId) })] },
      ],
      [
        'preview instead of source',
        { rows: [artwork('front', { origin_url: 'https://example.test/preview.png' })] },
      ],
      ['incomplete provider reply', { rows: [artwork('front')], total: 2 }],
      ['no matching artwork', { rows: [] }],
    ] as const;
    for (const [name, { rows, ...metadata }] of cases) {
      await t.test(name, async (t) => {
        const { writes } = mockProviders(t, { [productId]: { rows: [...rows], ...metadata } });
        await assert.rejects(
          () => sendMerchizeFulfillmentOrder(order()),
          (error) =>
            error instanceof FulfillmentPayloadValidationError &&
            error.failure.outcome === 'not_sent' &&
            error.issues.some(({ field }) => field === 'items.artwork'),
        );
        assert.equal(writes.length, 0);
      });
    }
  });

  test('a product can proceed without artwork only on an exact explicit exemption', async (t) => {
    for (const id of [productId, anotherProductId]) {
      await t.test(id, async (t) => {
        const { writes, productReads } = mockProviders(
          t,
          { [productId]: { rows: [] } },
          {
            exemptProduct: id,
          },
        );
        if (id === productId) {
          await sendMerchizeFulfillmentOrder(order());
          assert.deepEqual(designs(writes[0].items[0]), {});
        } else {
          await assert.rejects(
            () => sendMerchizeFulfillmentOrder(order()),
            FulfillmentPayloadValidationError,
          );
          assert.equal(writes.length, 0);
        }
        assert.deepEqual(productReads, [productId]);
      });
    }
  });

  test('Django error evidence also removes echoed artwork sources', async (t) => {
    const { writes } = mockProviders(
      t,
      { [productId]: { rows: [artwork('front')] } },
      { djangoStatus: 422 },
    );
    await assert.rejects(
      () => sendMerchizeFulfillmentOrder(order()),
      (error: unknown) => {
        assert.doesNotMatch(JSON.stringify(error), /Signature=|fixture%2Bsignature/);
        assert.match(JSON.stringify(error), /redacted-artwork-url/);
        return true;
      },
    );
    assert.equal(writes.length, 1);
  });

  test('the worker cannot dispatch if it lost the order lock during the artwork lookup', async (t) => {
    const { lookups, writes } = mockProviders(t, { [productId]: { rows: [artwork('front')] } });
    let lookupsBeforeLockCheck: string[] | undefined;
    await assert.rejects(
      () =>
        sendMerchizeFulfillmentOrder({
          ...order(),
          assertProcessingLease: async () => {
            lookupsBeforeLockCheck = [...lookups];
            throw new Error('Order lock expired');
          },
        }),
      (error) => error instanceof DjangoOrderError && error.failure.outcome === 'not_sent',
    );
    assert.deepEqual(lookupsBeforeLockCheck, [productId]);
    assert.equal(writes.length, 0);
  });
});

describe('Merchize release checks', () => {
  function fixture(t: TestContext) {
    t.mock.timers.enable({ apis: ['Date'], now: new Date() });
    const env = {
      SHOP_OPS_DATA_TARGET: 'dev',
      PAYPAL_PAYMENT_MODE: 'sandbox',
      PAYPAL_TX_LEDGER_NEON_POOLED_DB_DEV_STRING: 'postgresql://fixture:fixture@localhost:1/unused',
      MERCHIZE_FULFILLMENT_OPS_NEON_POOLED_DB_DEV_STRING:
        'postgresql://fixture:fixture@localhost:1/unused',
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
      merchizeFulfillmentResponsePayload: {
        status: 201,
        success: true,
        data: { processing_status: 'completed' },
      },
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
      ...purchase,
      orderToken,
      status: 'payment_saved',
      createdAt: new Date(),
      updatedAt: new Date(),
      paypalOrderId: 'paypal-fixture',
      djangoOrderIntentUuid: 'intent-fixture',
      customerName: 'Fixture Buyer',
      customerEmail: 'buyer@example.test',
      receiptLink: 'https://receipt.example.test/fixture.pdf',
      receiptFile: 'fixture.pdf',
      authorizePayload: { id: 'paypal-fixture' },
      capturePayload: {
        id: 'capture-fixture',
        status: 'COMPLETED',
        amount: { value: '30.00', currency_code: 'USD' },
      },
      shippingSnapshot: {
        shipping_address_line_1: address.address,
        shipping_city: address.city,
        shipping_state: address.state,
        zip_code: address.postal_code,
        shipping_country: address.country_code,
      },
      postProcessingLockId: null,
      postProcessingLockExpiresAt: null,
      processingCompletedAt: null,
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
        findMany: async ({ include }: { include?: unknown }) => [
          {
            ...order,
            ...(include
              ? {
                  syncAttempts: attempts.filter(
                    (attempt) =>
                      attempt.action === 'push_to_fulfillment' &&
                      ['running', 'unconfirmed'].includes(String(attempt.status)),
                  ),
                }
              : {}),
          },
        ],
        update: async ({ data }: { data: Record<string, unknown> }) => Object.assign(order, data),
        updateMany: async ({
          where,
          data,
        }: {
          where: Record<string, unknown>;
          data: Record<string, unknown>;
        }) => {
          const matches = Object.entries(where).every(([key, value]) => order[key] === value);
          if (matches)
            Object.assign(
              order,
              Object.fromEntries(Object.entries(data).filter(([, value]) => value !== undefined)),
            );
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
        update: async ({
          where,
          data,
        }: {
          where: { id: string };
          data: Record<string, unknown>;
        }) => {
          const attempt = attempts.find(({ id }) => id === where.id);
          assert.ok(attempt);
          return Object.assign(attempt, data);
        },
        findFirst: async ({ where }: { where: { action: string; status: { in: string[] } } }) =>
          attempts.find(
            ({ action, status }) =>
              action === where.action && where.status.in.includes(String(status)),
          ),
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
        updateMany: async ({
          where,
          data,
        }: {
          where: Record<string, unknown>;
          data: Record<string, unknown>;
        }) => {
          assert.equal(where.orderToken, orderToken);
          assert.ok(!('capturePayload' in data), 'Recovery must never rewrite the saved payment');
          if (
            where.postProcessingLockId !== undefined &&
            where.postProcessingLockId !== paid.postProcessingLockId
          ) {
            return { count: 0 };
          }
          Object.assign(
            paid,
            Object.fromEntries(Object.entries(data).filter(([, value]) => value !== undefined)),
          );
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
          assert.ok(
            order.pushVerifiedAt instanceof Date,
            'No customer notice before release is verified',
          );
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
          return Response.json({
            success: true,
            data: {
              validate_shipping_address: 'valid',
              order_status: 'open',
              artwork_status: 'ready',
              paid_at: provider.paidAt,
            },
          });
        case '/order/orders/provider-fixture/buyerdetails':
          return Response.json({ success: true, data: address });
        case '/order/orders/provider-fixture/unfulfilled':
          return Response.json({ success: true, data: provider.items });
        case '/order/orders/provider-fixture/require-attention':
          return Response.json(provider.attention);
        case '/order/orders/provider-fixture/send-to-fulfillment-date':
          return Response.json({ success: true, data: provider.sendState });
        case '/order/external/orders/order-detail':
          return Response.json({
            success: true,
            data: {
              _id: order.merchizeOrderId,
              external_number: externalNumber,
              order_status: 'unfulfilled',
            },
          });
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
      order,
      provider,
      purchase,
      orderToken,
      paid,
      alerts,
      buyerNotices,
      check: (allowStaleOrderManualRelease = false) =>
        runMerchizeProductionReadinessChecks(orderToken, {
          expectedBuyerAddress: address,
          allowStaleOrderManualRelease,
        }),
      push: () =>
        pushMerchizeFulfillmentOrderToProduction({
          orderToken,
          merchizeExternalOrderNumber: externalNumber,
        }),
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
      assert.equal(
        await hasExhaustedReleaseReadRetries(f.orderToken, 'push_verification'),
        i === 3,
      );
    }
    await assert.rejects(
      async () => {
        f.order.lastLookupAt = null;
        await f.push();
      },
      { code: 'MERCHIZE_PUSH_READINESS_REQUIRED' },
    );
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
      assert.equal(
        await hasExhaustedReleaseReadRetries(f.orderToken, 'production_readiness'),
        i === 3,
      );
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
      assert.equal(
        f.paid.status,
        i < 3 ? 'payment_saved' : 'fulfillment_attention_required',
        JSON.stringify({ code: f.paid.lastErrorCode, message: f.paid.lastErrorMessage }),
      );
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
      const options = manual
        ? {
            triggerSource: 'manual_admin' as const,
            executionScope: 'merchize_fulfillment_only' as const,
            allowStaleMerchizeOrderManualRelease: true,
            overrideMerchizeFulfillmentPushDisabled: true,
          }
        : { triggerSource: 'recovery_scanner' as const };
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
    assert.equal(
      expectedReleaseItems({
        canonicalOrderSnapshot: null,
        canonicalOrderSnapshotVersion: 'canonical',
        canonicalOrderSnapshotHash: null,
        cartSnapshot: [{ itemDetail: { sku: 'TEST-M' }, quantity: 1 }],
      }),
      null,
    );
  });

  test('an inconsistent command reply does not prove the push was rejected', () => {
    assert.equal(classifyMerchizePushReply({ success: false, data: true }), 'unconfirmed');
    assert.equal(classifyMerchizePushReply({ success: true, data: false }), 'unconfirmed');
    assert.equal(classifyMerchizePushReply({ success: false, data: false }), 'rejected');
  });
});

describe('Mixed-size checkout', () => {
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
});
