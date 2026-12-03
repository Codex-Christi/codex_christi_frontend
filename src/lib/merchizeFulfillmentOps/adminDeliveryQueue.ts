import 'server-only';

import type { Prisma } from '@/lib/prisma/shop/merchizeFulfillmentOps/generated/merchizeFulfillmentOps/client';
import {
  getMerchizeFulfillmentOpsPrisma,
  isMerchizeFulfillmentOpsDatabaseConfigured,
} from '@/lib/prisma/shop/merchizeFulfillmentOps/merchizeFulfillmentOpsPrisma';
import { ADMIN_DELIVERY_RECONCILIATION_PATH } from '@/lib/admin/admin-paths';
import {
  scopeSingleOrderTracking,
  shipmentSummary,
  VERIFIED_MERCHIZE_DELIVERY_STATUS,
} from './customerTracking';
import { knownMerchizeOrderCode, readExternalOrderProgress } from './externalOrderProgress';
import { isMerchizeFulfillmentCanceled, MERCHIZE_CANCELLATION_STATUSES } from './status';

const pageSize = 25;
const staleProgressMs = 48 * 60 * 60 * 1000;
const exceptionCodes = [
  'exception',
  'failed_attempt',
  'returned_to_sender',
  'cancelled',
  'canceled',
];

export const adminDeliveryViews = [
  ['attention', 'Needs attention'],
  ['all', 'All released'],
  ['delivered', 'Delivered'],
] as const;

type DeliveryView = (typeof adminDeliveryViews)[number][0];
type DeliveryFilters = { view: DeliveryView; search: string; page: number };

export function normalizeAdminDeliveryFilters(
  input: Record<string, string | string[] | undefined>,
): DeliveryFilters {
  const view = input.view === 'all' || input.view === 'delivered' ? input.view : 'attention';
  const search = typeof input.search === 'string' ? input.search.trim().slice(0, 128) : '';
  const page =
    typeof input.page === 'string' && /^\d{1,6}$/u.test(input.page) ? Number(input.page) : 1;
  return { view, search, page: Math.max(1, page) };
}

export function adminDeliveryQueueHref({ view, search, page }: DeliveryFilters) {
  const params = new URLSearchParams();
  if (view !== 'attention') params.set('view', view);
  if (search) params.set('search', search);
  if (page > 1) params.set('page', String(page));
  return params.size
    ? `${ADMIN_DELIVERY_RECONCILIATION_PATH}?${params}`
    : ADMIN_DELIVERY_RECONCILIATION_PATH;
}

const select = {
  id: true,
  orderToken: true,
  merchizeExternalOrderNumber: true,
  merchizeOrderCode: true,
  merchizeIdentifier: true,
  merchizeProgressPayload: true,
  merchizeTrackingPayload: true,
  deliveryStatus: true,
  pushVerifiedAt: true,
  duplicateDetectedAt: true,
  merchizeIsDeleted: true,
  heldAt: true,
  lastProgressSyncAt: true,
  lastTrackingSyncAt: true,
} satisfies Prisma.MerchizeFulfillmentOrderSelect;

type SavedDelivery = Prisma.MerchizeFulfillmentOrderGetPayload<{ select: typeof select }>;

// The tracking writer stores either flat package rows or an order envelope with packages.
function carrierExceptionFilters(): Prisma.MerchizeFulfillmentOrderWhereInput[] {
  return exceptionCodes.flatMap((shipment_status) => [
    { merchizeTrackingPayload: { path: ['data'], array_contains: [{ shipment_status }] } },
    {
      merchizeTrackingPayload: {
        path: ['data'],
        array_contains: [{ packages: [{ shipment_status }] }],
      },
    },
    { merchizeTrackingPayload: { path: ['data', 'shipment_status'], equals: shipment_status } },
    {
      merchizeTrackingPayload: {
        path: ['data', 'packages'],
        array_contains: [{ shipment_status }],
      },
    },
  ]);
}

export function adminDeliveryQueueWhere(
  filters: DeliveryFilters,
  now: Date,
): Prisma.MerchizeFulfillmentOrderWhereInput {
  const and: Prisma.MerchizeFulfillmentOrderWhereInput[] = [];
  if (filters.search) {
    and.push({
      OR: [
        { orderToken: { startsWith: filters.search, mode: 'insensitive' } },
        { merchizeOrderCode: { startsWith: filters.search, mode: 'insensitive' } },
        { merchizeExternalOrderNumber: { startsWith: filters.search, mode: 'insensitive' } },
      ],
    });
  }
  if (filters.view === 'delivered') {
    and.push({ deliveryStatus: VERIFIED_MERCHIZE_DELIVERY_STATUS, duplicateDetectedAt: null });
    and.push({ OR: [{ merchizeIsDeleted: null }, { merchizeIsDeleted: false }] });
  }
  if (filters.view === 'attention') {
    const cutoff = new Date(now.getTime() - staleProgressMs);
    and.push({
      OR: [
        { duplicateDetectedAt: { not: null } },
        { merchizeIsDeleted: true },
        {
          AND: [
            {
              OR: [
                { deliveryStatus: null },
                {
                  deliveryStatus: {
                    notIn: [VERIFIED_MERCHIZE_DELIVERY_STATUS, ...MERCHIZE_CANCELLATION_STATUSES],
                  },
                },
              ],
            },
            {
              OR: [
                { heldAt: { not: null } },
                { lastProgressSyncAt: { lte: cutoff } },
                { lastProgressSyncAt: null, pushVerifiedAt: { lte: cutoff } },
                {
                  deliveryStatus: null,
                  merchizeProgressPayload: {
                    path: ['data'],
                    array_contains: [
                      { order_progress: [{ event: 'shipment_started', status: 'done' }] },
                    ],
                  },
                },
                ...carrierExceptionFilters(),
              ],
            },
          ],
        },
      ],
    });
  }
  return { pushVerifiedAt: { not: null }, AND: and };
}

export function projectAdminDeliveryRow(order: SavedDelivery, now: Date) {
  const cancelled = isMerchizeFulfillmentCanceled(order.deliveryStatus);
  const ambiguous = Boolean(order.duplicateDetectedAt || order.merchizeIsDeleted);
  const progress = ambiguous
    ? null
    : readExternalOrderProgress(order.merchizeProgressPayload, order);
  const deliveryRecorded = order.deliveryStatus === VERIFIED_MERCHIZE_DELIVERY_STATUS;
  const tracking = ambiguous
    ? null
    : shipmentSummary(
        scopeSingleOrderTracking(order.merchizeTrackingPayload, {
          ...order,
          merchizeOrderCode: knownMerchizeOrderCode(order),
        }),
        order.merchizeExternalOrderNumber,
        { orderDeliveryConfirmed: deliveryRecorded },
      );
  const packages = tracking?.packages ?? [];
  const deliveredPackages = packages.filter((pack) => pack.delivered).length;
  const trackedPackages = packages.filter((pack) => pack.trackingNumber || pack.trackingUrl).length;
  const allDelivered =
    deliveryRecorded && progress?.completed.includes('delivered') && tracking?.delivered;
  const shipmentStarted = Boolean(progress?.completed.includes('shipment_started'));
  const exception = packages.some((pack) =>
    ['Delivery needs attention', 'Shipment cancelled'].includes(pack.status),
  );
  const lastCheck = order.lastProgressSyncAt ?? order.pushVerifiedAt;
  const stale = Boolean(lastCheck && now.getTime() - lastCheck.getTime() >= staleProgressMs);

  let status = 'Released';
  const issues: string[] = [];
  if (ambiguous) {
    status = 'Review order link';
    issues.push(
      order.merchizeIsDeleted ? 'Provider record marked deleted' : 'Duplicate provider match',
    );
  } else if (cancelled) {
    status = 'Fulfillment cancelled';
  } else if (allDelivered) {
    status = 'Delivered';
  } else {
    if (order.heldAt) status = 'On hold';
    else if (exception) status = 'Delivery exception';
    else if (deliveredPackages > 0) {
      status =
        deliveredPackages < packages.length ? 'Partially delivered' : 'Package delivery reported';
    } else if (packages.some((pack) => pack.status === 'Out for delivery'))
      status = 'Out for delivery';
    else if (packages.some((pack) => pack.status === 'On the way')) status = 'In transit';
    else if (packages.some((pack) => pack.status === 'Shipping label created'))
      status = 'Label created';
    else if (shipmentStarted) status = 'Shipment started';
    else if (progress?.completed.includes('in_production')) status = 'In production';

    if (order.heldAt) issues.push('Fulfillment is on hold');
    if (exception) issues.push('Carrier reported an exception');
    if (stale)
      issues.push(
        order.lastProgressSyncAt ? 'Progress check over 48 hours old' : 'No saved progress check',
      );
    if (shipmentStarted && !trackedPackages)
      issues.push('Tracking not saved after shipment started');
    if (deliveryRecorded || (deliveredPackages > 0 && deliveredPackages === packages.length))
      issues.push('Whole-order delivery not confirmed by matching evidence');
  }
  const candidates = [
    { label: 'Release verified', at: order.pushVerifiedAt },
    { label: 'In production', at: progress?.completedAt.in_production },
    { label: 'Shipment started', at: progress?.completedAt.shipment_started },
    { label: 'Delivered', at: allDelivered ? progress?.completedAt.delivered : null },
  ];
  const milestone = candidates.reverse().find(({ at }) => at && at <= now);

  return {
    id: order.id,
    orderToken: order.orderToken,
    orderCode: order.merchizeOrderCode ?? order.merchizeExternalOrderNumber,
    status,
    issues,
    packageCount: packages.length,
    trackedPackages,
    deliveredPackages,
    milestone: milestone?.at ? { label: milestone.label, at: milestone.at.toISOString() } : null,
    progressCheckedAt: order.lastProgressSyncAt?.toISOString() ?? null,
    trackingCheckedAt: order.lastTrackingSyncAt?.toISOString() ?? null,
  };
}

export async function countAdminDeliveryQueue(view: DeliveryView) {
  if (!isMerchizeFulfillmentOpsDatabaseConfigured()) return null;
  return getMerchizeFulfillmentOpsPrisma().merchizeFulfillmentOrder.count({
    where: adminDeliveryQueueWhere(normalizeAdminDeliveryFilters({ view }), new Date()),
  });
}

export async function readAdminDeliveryQueue(filters: DeliveryFilters) {
  if (!isMerchizeFulfillmentOpsDatabaseConfigured()) return null;
  const now = new Date();
  const rows = await getMerchizeFulfillmentOpsPrisma().merchizeFulfillmentOrder.findMany({
    where: adminDeliveryQueueWhere(filters, now),
    orderBy: [{ pushVerifiedAt: 'desc' }, { id: 'desc' }],
    skip: (filters.page - 1) * pageSize,
    take: pageSize + 1,
    select,
  });
  return {
    rows: rows.slice(0, pageSize).map((row) => projectAdminDeliveryRow(row, now)),
    hasNext: rows.length > pageSize,
  };
}
