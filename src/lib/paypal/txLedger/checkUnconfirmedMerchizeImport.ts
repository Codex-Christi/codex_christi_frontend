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
import { getDjangoHandoffReview, hasUnconfirmedFulfillmentAttempt } from './djangoHandoff';
import { isAcceptedDjangoFulfillmentProcessResponse } from './fulfillmentProcessResponse';

// A match is a point-in-time observation, never a replacement for Django's acknowledgement.
export async function checkUnconfirmedMerchizeImport(orderToken: string, version: string) {
  if (!z.uuid().safeParse(orderToken).success || !z.iso.datetime().safeParse(version).success)
    return 'review';
  try {
    assertAlignedShopOpsDataTarget();
    const intents = paypalTxLedger.paypalIntent;
    const currentVersion = { orderToken, updatedAt: new Date(version) };
    const row = await intents.findFirst({
      where: currentVersion,
      select: {
        status: true,
        processingCompletedAt: true,
        postProcessingLockExpiresAt: true,
        djangoOrderIntentOrderId: true,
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
      !hasUnconfirmedFulfillmentAttempt(row.merchizeFulfillmentResponsePayload) ||
      isAcceptedDjangoFulfillmentProcessResponse(row.merchizeFulfillmentResponsePayload) ||
      !getPayPalCaptureCompletion(row.capturePayload).ok ||
      !reconcileCanonicalPayPalPaymentChain(row, row.authorizePayload, row.capturePayload).ok
    )
      return 'review';

    const expected = expectedReleaseItems({ ...row, cartSnapshot: null });
    if (!expected?.length) return 'review';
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
      !Array.isArray(order.items) ||
      !order.items.every((line) => asRecord(line)) ||
      compareReleaseItems(expected, order.items) !== 'matched'
    )
      return 'review';

    // A reused reference, an existing Ops registration, or a changed ledger row needs review.
    const other = await intents.findFirst({
      where: { djangoOrderIntentOrderId: ref, orderToken: { not: orderToken } },
      select: { orderToken: true },
    });
    if (other) return 'review';
    const registered = await getMerchizeFulfillmentOpsPrisma().merchizeFulfillmentOrder.findFirst({
      where: {
        OR: [{ orderToken }, { merchizeExternalOrderNumber: ref }, { merchizeOrderId: order._id }],
      },
      select: { id: true },
    });
    if (registered) return 'review';
    return (await intents.findFirst({ where: currentVersion, select: { orderToken: true } }))
      ? 'matched'
      : 'review';
  } catch {
    return 'review';
  }
}
