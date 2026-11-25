import 'server-only';
import {
  getMerchizeFulfillmentOpsPrisma,
  isMerchizeFulfillmentOpsDatabaseConfigured,
} from '@/lib/prisma/shop/merchizeFulfillmentOps/merchizeFulfillmentOpsPrisma';
import {
  projectCustomerFulfillmentMilestone,
  type CustomerFulfillmentLookup,
  type SavedFulfillmentMilestone,
} from '@/lib/shop/checkout/readCustomerFulfillmentMilestone';
import {
  shipmentSummary,
  VERIFIED_MERCHIZE_DELIVERY_STATUS,
} from '@/lib/merchizeFulfillmentOps/customerTracking';
import { isMerchizeFulfillmentCanceled } from '@/lib/merchizeFulfillmentOps/status';
import { projectDeliveryTimeline, type DeliveryMilestone } from '@/lib/shop/orderHistory/deliveryTimeline';
import type { TrackingPackage } from './types';

export type TrackingMilestone = SavedFulfillmentMilestone & {
  milestones: DeliveryMilestone[];
  packages: TrackingPackage[];
};
export type TrackingSavedRow = Parameters<typeof projectCustomerFulfillmentMilestone>[0] & {
  orderToken: string;
  djangoPaymentSaveCustomId: string;
};
const select = {
  orderToken: true,
  djangoPaymentSaveCustomId: true,
  merchizeExternalOrderNumber: true,
  merchizeIdentifier: true,
  merchizeOrderCode: true,
  merchizeProgressPayload: true,
  merchizeTrackingPayload: true,
  deliveryStatus: true,
  lastProgressSyncAt: true,
  pushVerifiedAt: true,
  duplicateDetectedAt: true,
  productionGateStatus: true,
  addressReviewStatus: true,
  lastReadinessCheckAt: true,
  merchizeProductionReadinessPayload: true,
  heldAt: true,
  lastLookupAt: true,
} as const;
type Query = {
  where: { OR: Array<{ orderToken: string; djangoPaymentSaveCustomId: string }> };
  select: typeof select;
  take: number;
};
type Dependencies = {
  configured: () => boolean;
  rows: (query: Query) => Promise<TrackingSavedRow[]>;
};

/** Read saved evidence only; this never refreshes the supplier or changes an order. */
export function createTrackingMilestoneReader(deps: Dependencies) {
  return async (lookups: CustomerFulfillmentLookup[]): Promise<Map<string, TrackingMilestone>> => {
    const result = new Map<string, TrackingMilestone>();
    if (!lookups.length || lookups.length > 20 || !deps.configured()) return result;
    const requested = new Map(lookups.map((lookup) => [lookup.orderToken, lookup]));
    if (requested.size !== lookups.length) return result;
    try {
      const take = requested.size * 2 + 1;
      const rows = await deps.rows({
        where: {
          OR: [...requested.values()].map(({ orderToken, djangoPaymentSaveCustomId }) => ({
            orderToken,
            djangoPaymentSaveCustomId,
          })),
        },
        select,
        take,
      });
      // A truncated result cannot rule out another matching row.
      if (rows.length >= take) return result;
      const seen = new Set<string>();
      for (const row of rows) {
        const lookup = requested.get(row.orderToken);
        if (!lookup || row.djangoPaymentSaveCustomId !== lookup.djangoPaymentSaveCustomId) continue;
        if (seen.has(row.orderToken)) {
          result.delete(row.orderToken);
          continue;
        }
        seen.add(row.orderToken);
        const milestone = projectCustomerFulfillmentMilestone(row, lookup.addressChangedAt);
        if (!milestone) continue;
        const released =
          Boolean(row.pushVerifiedAt) && row.productionGateStatus === 'push_verified' &&
          !isMerchizeFulfillmentCanceled(row.deliveryStatus);
        const packages =
          released
            ? shipmentSummary(row.merchizeTrackingPayload, row.merchizeExternalOrderNumber, {
                orderDeliveryConfirmed: row.deliveryStatus === VERIFIED_MERCHIZE_DELIVERY_STATUS,
              }).packages.map(({ carrier, status, trackingNumber, trackingUrl }) => ({
                carrier,
                status,
                trackingNumber,
                trackingUrl,
              }))
            : [];
        result.set(row.orderToken, {
          stage: milestone.stage,
          checkedAt: milestone.checkedAt,
          onHold: milestone.onHold,
          milestones: projectDeliveryTimeline(row, [], {
            releaseVerified: released,
            delivered: milestone.stage === 'delivered',
            onHold: milestone.onHold,
          }).milestones,
          packages,
        });
      }
      return result;
    } catch {
      return new Map();
    }
  };
}

export const readTrackingMilestones = createTrackingMilestoneReader({
  configured: isMerchizeFulfillmentOpsDatabaseConfigured,
  rows: (query) => getMerchizeFulfillmentOpsPrisma().merchizeFulfillmentOrder.findMany(query),
});
