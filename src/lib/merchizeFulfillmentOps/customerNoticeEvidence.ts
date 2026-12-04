import 'server-only';
import { getMerchizeFulfillmentOpsPrisma } from '@/lib/prisma/shop/merchizeFulfillmentOps/merchizeFulfillmentOpsPrisma';
import { readExternalOrderProgress } from './externalOrderProgress';
import { shipmentSummary, VERIFIED_MERCHIZE_DELIVERY_STATUS } from './customerTracking';
import { extractMerchizeExternalOrderNumberFromDjangoProcessResponse } from './merchizeMapper';
import { isMerchizeFulfillmentCanceled } from './status';
import { assertAlignedShopOpsDataTarget } from '@/lib/prisma/shop/shopOpsDataTarget';

type Notice = 'preparation' | 'production' | 'tracking' | 'shipment' | 'delivery';
type Purchase = {
  orderToken: string; djangoPaymentSaveCustomId: string | null;
  djangoOrderIntentOrderId: string | null; merchizeFulfillmentResponsePayload: unknown;
};

/** Recheck saved facts after claiming the email. Never call the supplier from the sender. */
export async function customerNoticeEvidence(notice: Notice, purchase: Purchase) {
  assertAlignedShopOpsDataTarget();
  const orders = await getMerchizeFulfillmentOpsPrisma().merchizeFulfillmentOrder.findMany({
    where: { orderToken: purchase.orderToken }, take: 2,
    select: {
      merchizeExternalOrderNumber: true, merchizeIdentifier: true, merchizeOrderCode: true,
      djangoPaymentSaveCustomId: true, duplicateDetectedAt: true, merchizeIsDeleted: true,
      deliveryStatus: true, heldAt: true, productionGateStatus: true, pushVerifiedAt: true,
      releasedToProductionAt: true, merchizeProgressPayload: true, merchizeTrackingPayload: true,
    },
  });
  const [order] = orders;
  if (!order || orders.length !== 1 || order.duplicateDetectedAt ||
    order.djangoPaymentSaveCustomId !== purchase.djangoPaymentSaveCustomId ||
    order.merchizeExternalOrderNumber !== extractMerchizeExternalOrderNumberFromDjangoProcessResponse(
      purchase.merchizeFulfillmentResponsePayload, purchase.djangoOrderIntentOrderId,
    )) return 'defer';
  if (order.merchizeIsDeleted || isMerchizeFulfillmentCanceled(order.deliveryStatus)) return 'suppress';
  if (order.heldAt || !order.pushVerifiedAt || order.productionGateStatus !== 'push_verified') return 'defer';
  const progress = readExternalOrderProgress(order.merchizeProgressPayload, order);
  const delivered = order.deliveryStatus === VERIFIED_MERCHIZE_DELIVERY_STATUS;
  if (notice !== 'delivery' && (delivered || progress?.completed.includes('delivered'))) return 'suppress';
  if (notice === 'preparation') return progress?.completed.length ? 'suppress' : 'send';
  if (!progress) return 'defer';
  const shipped = progress.completed.includes('shipment_started');
  if (notice === 'production' && shipped) return 'suppress';
  if (notice === 'tracking' || notice === 'delivery') {
    const summary = shipmentSummary(order.merchizeTrackingPayload, order.merchizeExternalOrderNumber, {
      orderDeliveryConfirmed: delivered,
    });
    if (notice === 'tracking') {
      if (!summary.packages.some((p) => p.status !== 'Shipment cancelled' && (p.trackingNumber || p.trackingUrl))) return 'defer';
      return shipped ? 'check_shipment_notice' : 'send';
    }
    if (!delivered || !summary.delivered) return 'defer';
  }
  const event = notice === 'production' ? 'in_production' : notice === 'shipment' ? 'shipment_started' : 'delivered';
  const actual = progress.completedAt[event];
  return actual && actual >= (order.releasedToProductionAt ?? order.pushVerifiedAt) &&
    actual.getTime() <= Date.now() ? 'send' : 'defer';
}
