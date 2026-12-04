import 'server-only';

import { assertAlignedShopOpsDataTarget } from '@/lib/prisma/shop/shopOpsDataTarget';
import { getMerchizeFulfillmentOpsPrisma } from '@/lib/prisma/shop/merchizeFulfillmentOps/merchizeFulfillmentOpsPrisma';
import { PAYPAL_LEDGER_STATUS } from '@/lib/paypal/txLedger/status';
import {
  getMerchizeInDepthOrderDetail,
  getMerchizeOrderHistory,
  getMerchizeSendToFulfillmentDate,
} from './merchizeClient';
import { asRecord } from './merchizeMapper';
import { MERCHIZE_PUSH_ACTION } from './status';

export function localFirstPushCostLimit(orderToken: string) {
  if (process.env.NODE_ENV !== 'development' ||
    process.env.MERCHIZE_LOCAL_FIRST_PUSH_ORDER_TOKEN !== orderToken ||
    process.env.MERCHIZE_FULFILLMENT_PUSH_ENABLED !== 'false') return null;
  const rawLimit = process.env.MERCHIZE_LOCAL_FIRST_PUSH_MAX_COST_USD;
  if (!rawLimit || !/^\d+(?:\.\d{1,2})?$/u.test(rawLimit)) return null;
  const limit = Number(rawLimit);
  if (!Number.isFinite(limit) || limit <= 0) return null;
  try {
    return assertAlignedShopOpsDataTarget().target === 'dev' ? limit : null;
  } catch {
    return null;
  }
}

export function isLocalFirstPushLedgerCandidate(row: { status: string; lastErrorCode: string | null }) {
  return (row.status === PAYPAL_LEDGER_STATUS.PAYMENT_SAVED &&
    row.lastErrorCode === 'MERCHIZE_PUSH_VERIFICATION_PENDING') ||
    (row.status === PAYPAL_LEDGER_STATUS.FULFILLMENT_ATTENTION_REQUIRED &&
      row.lastErrorCode === 'MERCHIZE_PUSH_DISABLED_BY_CONFIG');
}

export function priorPushAttemptWhere(orderToken: string, opsOrderId: string) {
  return {
    action: MERCHIZE_PUSH_ACTION,
    OR: [{ orderToken }, { merchizeFulfillmentOrderId: opsOrderId }],
    AND: [{ OR: [
      { status: { not: 'skipped' } },
      { errorCode: null },
      { errorCode: { not: 'MERCHIZE_PUSH_DISABLED_BY_CONFIG' } },
    ] }],
  };
}

export function assessLocalFirstPushEvidence(
  merchizeOrderId: string,
  detail: unknown,
  sendState: unknown,
  history: unknown,
  maxCost: number,
) {
  const data = (payload: unknown) => {
    const root = asRecord(payload);
    return root?.success === true ? root.data : null;
  };
  const order = asRecord(data(detail));
  const release = asRecord(data(sendState));
  const events = data(history);
  const estimate = asRecord(order?.estimated_ffm_cost)?.total;
  if (order?._id !== merchizeOrderId || order.order_status !== 'open' ||
    order.fulfillment_status !== 'unfulfilled' || order.has_push_fulfill !== false ||
    order.validate_shipping_address !== 'valid' || order.push_to_fulfillment_progress !== 'validating' ||
    release?.is_failed !== false || release.pushed === true || release.is_pushed === true ||
    (release.pushed !== false && release.is_pushed !== false) || release.push_at ||
    !Array.isArray(events) ||
    !events.some((entry) => asRecord(entry)?.event === 'order_imported') ||
    !events.every((entry) => ['order_imported', 'map_item'].includes(String(asRecord(entry)?.event))) ||
    typeof estimate !== 'number' || !Number.isFinite(estimate) || estimate <= 0 || estimate > maxCost)
    return null;
  return estimate;
}

export async function readLocalFirstPushEvidence(merchizeOrderId: string, maxCost: number) {
  const [detail, sendState, history] = await Promise.all([
    getMerchizeInDepthOrderDetail(merchizeOrderId),
    getMerchizeSendToFulfillmentDate(merchizeOrderId),
    getMerchizeOrderHistory(merchizeOrderId),
  ]);
  return assessLocalFirstPushEvidence(merchizeOrderId, detail, sendState, history, maxCost);
}

/** Read-only eligibility to show the review controls; release repeats the checks before dispatch. */
export async function readLocalFirstPushReview(orderToken: string, paymentSaveCustomId: string | null) {
  const maxCost = localFirstPushCostLimit(orderToken);
  if (!maxCost || !paymentSaveCustomId) return null;
  try {
    const db = getMerchizeFulfillmentOpsPrisma();
    const rows = await db.merchizeFulfillmentOrder.findMany({
      where: { orderToken },
      take: 2,
      select: {
        id: true, merchizeOrderId: true, djangoPaymentSaveCustomId: true,
        heldAt: true, duplicateDetectedAt: true, pushAcknowledgedAt: true, pushVerifiedAt: true,
      },
    });
    const row = rows[0];
    if (rows.length !== 1 || !row?.merchizeOrderId ||
      row.djangoPaymentSaveCustomId !== paymentSaveCustomId || row.heldAt ||
      row.duplicateDetectedAt || row.pushAcknowledgedAt || row.pushVerifiedAt) return null;
    const prior = await db.merchizeFulfillmentSyncAttempt.findFirst({
      where: priorPushAttemptWhere(orderToken, row.id),
      select: { id: true },
    });
    if (prior) return null;
    return await readLocalFirstPushEvidence(row.merchizeOrderId, maxCost);
  } catch {
    return null;
  }
}
