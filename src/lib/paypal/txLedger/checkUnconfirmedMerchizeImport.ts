import 'server-only';
import { z } from 'zod';
import { CODEX_CHRISTI_FULFILLMENT_IDENTIFIER as identifier } from '@/lib/merchizeFulfillmentOps/fulfillmentIdentifier';
import { getMerchizeOrderByExternalNumber } from '@/lib/merchizeFulfillmentOps/merchizeClient';
import { asRecord } from '@/lib/merchizeFulfillmentOps/merchizeMapper';
import {
  compareReleaseItems,
  expectedReleaseItems,
} from '@/lib/merchizeFulfillmentOps/releaseItemEvidence';
import { paypalTxLedger } from '@/lib/prisma/shop/paypal/paypalTxLedger';
import { getMerchizeFulfillmentOpsPrisma } from '@/lib/prisma/shop/merchizeFulfillmentOps/merchizeFulfillmentOpsPrisma';
import { assertAlignedShopOpsDataTarget } from '@/lib/prisma/shop/shopOpsDataTarget';
import { reconcileCanonicalPayPalPaymentChain } from './canonicalPaymentReconciliation';
import { getPayPalCaptureCompletion } from './captureCompletion';
import {
  getDjangoHandoffReview,
  hasUnconfirmedFulfillmentAttempt,
  savedDjangoImportConfirmation,
} from './djangoHandoff';

// A match is a point-in-time observation, never a replacement for Django's acknowledgement.
export async function checkUnconfirmedMerchizeImport(orderToken: string, version: string) {
  return (await findUnconfirmedMerchizeMatch(orderToken, version)) ? 'matched' : 'review';
}

export async function findUnconfirmedMerchizeMatch(orderToken: string, version: string) {
  if (!z.uuid().safeParse(orderToken).success || !z.iso.datetime().safeParse(version).success)
    return null;
  try {
    assertAlignedShopOpsDataTarget();
    const intents = paypalTxLedger.paypalIntent;
    const currentVersion = { orderToken, updatedAt: new Date(version) };
    const row = await intents.findFirst({
      where: currentVersion,
      select: {
        status: true,
        paypalOrderId: true,
        processingCompletedAt: true,
        postProcessingLockExpiresAt: true,
        djangoOrderIntentOrderId: true,
        djangoOrderIntentUuid: true,
        merchizeFulfillmentProcessingId: true,
        djangoPaymentSaveCustomId: true,
        djangoPaymentSaveResponsePayload: true,
        merchizeFulfillmentResponsePayload: true,
        lastErrorCode: true,
        canonicalOrderSnapshot: true,
        canonicalOrderSnapshotHash: true,
        canonicalOrderSnapshotVersion: true,
        authorizePayload: true,
        capturePayload: true,
        shippingSnapshot: true,
      },
    });
    const ref = row?.djangoOrderIntentOrderId;
    const confirmation = row && savedDjangoImportConfirmation(row);
    if (
      !row ||
      !ref ||
      !/^ORD-[A-Za-z0-9_-]+$/u.test(ref) ||
      !row.djangoPaymentSaveCustomId?.trim() ||
      ref === row.djangoPaymentSaveCustomId ||
      !['payment_saved', 'fulfillment_attention_required'].includes(row.status) ||
      row.processingCompletedAt ||
      (row.postProcessingLockExpiresAt && row.postProcessingLockExpiresAt > new Date()) ||
      getDjangoHandoffReview(row)?.operation !== 'fulfillment_handoff' ||
      (!confirmation &&
        !hasUnconfirmedFulfillmentAttempt(row.merchizeFulfillmentResponsePayload)) ||
      !getPayPalCaptureCompletion(row.capturePayload).ok ||
      !reconcileCanonicalPayPalPaymentChain(row, row.authorizePayload, row.capturePayload).ok
    )
      return null;

    const expected = expectedReleaseItems({ ...row, cartSnapshot: null });
    if (!expected?.length) return null;
    const reply = await getMerchizeOrderByExternalNumber(ref, identifier);
    const order = asRecord(reply?.data);
    if (
      reply?.success !== true ||
      reply.message ||
      asRecord(reply)?.error ||
      !order ||
      order.is_deleted ||
      typeof order._id !== 'string' ||
      !order._id.trim() ||
      order.external_number !== ref ||
      order.identifier !== identifier ||
      (confirmation?.providerId != null && confirmation.providerId !== order._id) ||
      (confirmation?.providerCode != null &&
        confirmation.providerCode !== ref &&
        confirmation.providerCode !== order.code) ||
      !Array.isArray(order.items) ||
      !order.items.every((line) => asRecord(line)) ||
      compareReleaseItems(expected, order.items) !== 'matched'
    )
      return null;

    // A reused reference, an existing Ops registration, or a changed ledger row needs review.
    const other = await intents.findFirst({
      where: { djangoOrderIntentOrderId: ref, orderToken: { not: orderToken } },
      select: { orderToken: true },
    });
    if (other) return null;
    const registered = await getMerchizeFulfillmentOpsPrisma().merchizeFulfillmentOrder.findFirst({
      where: {
        OR: [{ orderToken }, { merchizeExternalOrderNumber: ref }, { merchizeOrderId: order._id }],
      },
      select: { id: true },
    });
    if (registered) return null;
    const captureId = getPayPalCaptureCompletion(row.capturePayload).captureId;
    const paymentEcho = asRecord(
      asRecord(row.djangoPaymentSaveResponsePayload)?.data,
    )?.captured_order_paypal_id;
    return (await intents.findFirst({ where: currentVersion, select: { orderToken: true } }))
      ? {
          externalNumber: ref,
          merchizeOrderId: order._id,
          customId: row.djangoPaymentSaveCustomId,
          djangoProcessingId:
            captureId &&
            (paymentEcho == null || paymentEcho === captureId || paymentEcho === row.paypalOrderId)
              ? (confirmation?.processingId ?? null)
              : null,
        }
      : null;
  } catch {
    return null;
  }
}
