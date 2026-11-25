import 'server-only';
import { getServerAuthSnapshot } from '@/lib/session/server-session';
import { paypalTxLedger } from '@/lib/prisma/shop/paypal/paypalTxLedger';
import {
  getMerchizeFulfillmentOpsPrisma,
  isMerchizeFulfillmentOpsDatabaseConfigured,
} from '@/lib/prisma/shop/merchizeFulfillmentOps/merchizeFulfillmentOpsPrisma';
import { createAccountOrderReader } from './reader';
import { projectDeliveryTimeline } from './deliveryTimeline';
import { readCustomerFulfillmentMilestones } from '@/lib/shop/checkout/readCustomerFulfillmentMilestone';
import { customerHoldSelect, savedFulfillmentHoldCheck } from '@/lib/shop/checkout/readCustomerFulfillmentHold';
import { isMerchizeFulfillmentCanceled } from '@/lib/merchizeFulfillmentOps/status';
import {
  namedShipmentPackages,
  shipmentLabel,
  shipmentSummary,
  snapshotCheckedAt,
  VERIFIED_MERCHIZE_DELIVERY_STATUS,
} from '@/lib/merchizeFulfillmentOps/customerTracking';

export const accountOrders = createAccountOrderReader({
  session: getServerAuthSnapshot,
  list: (query) => paypalTxLedger.paypalIntent.findMany(query),
  detail: (query) => paypalTxLedger.paypalIntent.findFirst(query),
  milestones: readCustomerFulfillmentMilestones,
  fulfillment: async (lookup) => {
    if (!isMerchizeFulfillmentOpsDatabaseConfigured())
      throw new Error('Shipment updates unavailable.');
    const rows = await getMerchizeFulfillmentOpsPrisma().merchizeFulfillmentOrder.findMany({
      where: { orderToken: lookup.orderToken },
      take: 2,
      select: {
        orderToken: true,
        djangoPaymentSaveCustomId: true,
        merchizeExternalOrderNumber: true,
        merchizeIdentifier: true,
        merchizeOrderCode: true,
        pushVerifiedAt: true,
        productionGateStatus: true,
        progressStatus: true,
        lastTrackingSyncAt: true,
        ...customerHoldSelect,
        merchizeProgressPayload: true,
        merchizeTrackingPayload: true,
        deliveryStatus: true,
      },
    });
    const row = rows[0];
    if (rows.length !== 1 || !row || row.orderToken !== lookup.orderToken ||
      row.djangoPaymentSaveCustomId !== lookup.djangoPaymentSaveCustomId || row.duplicateDetectedAt)
      return [];
    const releaseVerified =
      Boolean(row.pushVerifiedAt) && row.productionGateStatus === 'push_verified' &&
      !isMerchizeFulfillmentCanceled(row.deliveryStatus);
    const holdCheckedAt = savedFulfillmentHoldCheck(row)?.toISOString() ?? null;
    const orderDeliveryConfirmed =
      releaseVerified && row.deliveryStatus === VERIFIED_MERCHIZE_DELIVERY_STATUS;
    const shipment = shipmentSummary(
      row.merchizeTrackingPayload,
      row.merchizeExternalOrderNumber,
      { orderDeliveryConfirmed },
    );
    const delivered = orderDeliveryConfirmed && shipment.delivered;
    const packageNames = new Map(releaseVerified
      ? namedShipmentPackages(row.merchizeTrackingPayload, row.merchizeExternalOrderNumber)
          .map(({ name, pack }) => [pack.id, name] as const)
      : []);
    const packages = releaseVerified
      ? shipment.packages.map((pack) => ({ ...pack, providerPackageName: packageNames.get(pack.id) }))
      : [];
    const timeline = projectDeliveryTimeline(row, packages, {
      releaseVerified,
      delivered,
      onHold: Boolean(holdCheckedAt),
    });
    return [{
      orderToken: row.orderToken,
      reference: row.merchizeExternalOrderNumber,
      progress: row.progressStatus ? shipmentLabel(row.progressStatus.split(':')[0]) : null,
      tracking: releaseVerified ? shipment.label : null,
      progressCheckedAt: snapshotCheckedAt(row.merchizeProgressPayload),
      trackingCheckedAt: releaseVerified
        ? snapshotCheckedAt(row.merchizeTrackingPayload) ?? row.lastTrackingSyncAt?.toISOString() ?? null
        : null,
      holdCheckedAt,
      ...timeline,
      delivered,
    }];
  },
});
