import 'server-only';
import type { Prisma } from '@/lib/prisma/shop/paypal/txLedger/generated/paypalTxLedger/client';
import { getCanonicalPaymentProjectionState } from '@/lib/paypal/txLedger/canonicalPaymentProjectionState';
import { getPayPalCaptureCompletion } from '@/lib/paypal/txLedger/captureCompletion';
import { isAcceptedDjangoFulfillmentProcessResponse } from '@/lib/paypal/txLedger/fulfillmentProcessResponse';
import {
  historyListOrderSelect,
  HISTORY_POST_CAPTURE_STATUSES,
  toHistoryOrder,
} from '@/lib/shop/orderHistory/model';
import { customerPostPurchaseTitles } from '@/lib/shop/checkout/customerPostPurchaseStage';
import { customerFulfillmentHold } from '@/lib/shop/checkout/customerFulfillmentHold';
import {
  getCustomerFulfillmentLookup,
  getCustomerPostPurchaseStage,
} from '@/lib/shop/checkout/customerRecoveryCopy';
import type { CustomerFulfillmentLookup } from '@/lib/shop/checkout/readCustomerFulfillmentMilestone';
import type { TrackingMilestone } from './savedMilestones';
import { CheckoutRequestError } from '@/lib/shop/checkout/serverRequest';
import { receiptObjectKey } from '@/lib/shop/orderHistory/receiptReference';
import type { TrackingOrder, TrackingScope } from './types';

export const TRACKING_PAGE_SIZE = 5;
export const trackingOrderSelect = {
  ...historyListOrderSelect,
  customerEmail: true,
  customerName: true,
  updatedAt: true,
} satisfies Prisma.PaypalIntentSelect;
export type TrackingRow = Prisma.PaypalIntentGetPayload<{ select: typeof trackingOrderSelect }>;
export type TrackingQuery = {
  where: Prisma.PaypalIntentWhereInput;
  select: typeof trackingOrderSelect;
  take: number;
  orderBy: Prisma.PaypalIntentOrderByWithRelationInput[];
};
type Dependencies = {
  rows: (query: TrackingQuery) => Promise<TrackingRow[]>;
  milestones: (orders: CustomerFulfillmentLookup[]) => Promise<Map<string, TrackingMilestone>>;
};

function purchaseWhere(): Prisma.PaypalIntentWhereInput {
  return {
    OR: [
      { status: { in: HISTORY_POST_CAPTURE_STATUSES } },
      ...[
        ['status'],
        ['purchaseUnits', '0', 'payments', 'captures', '0', 'status'],
        ['purchase_units', '0', 'payments', 'captures', '0', 'status'],
      ].map((path) => ({ capturePayload: { path, equals: 'COMPLETED' } })),
    ],
  };
}

function scopeWhere(scope: TrackingScope): Prisma.PaypalIntentWhereInput {
  if (scope.kind === 'account') return { userId: scope.userId };
  return {
    customerEmail: { equals: scope.email, mode: 'insensitive' },
    ...(scope.reference
      ? {
          OR: [
            { orderToken: { equals: scope.reference, mode: 'insensitive' } },
            { djangoOrderIntentOrderId: { equals: scope.reference, mode: 'insensitive' } },
          ],
        }
      : {}),
  };
}

function matchesScope(row: TrackingRow, scope: TrackingScope) {
  if (scope.kind === 'account') return row.userId === scope.userId;
  return (
    row.customerEmail.trim().toLowerCase() === scope.email &&
    (!scope.reference ||
      [row.orderToken, row.djangoOrderIntentOrderId].some(
        (value) => value?.toLowerCase() === scope.reference?.toLowerCase(),
      ))
  );
}

function parseCursor(value: string | null) {
  if (!value) return null;
  try {
    if (value.length > 256 || !/^[A-Za-z0-9_-]+$/u.test(value)) throw new Error();
    const cursor = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
    if (
      typeof cursor.id !== 'string' ||
      !/^[A-Za-z0-9_-]{1,80}$/u.test(cursor.id) ||
      typeof cursor.date !== 'string' ||
      !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/u.test(cursor.date) ||
      !Number.isFinite(Date.parse(cursor.date))
    )
      throw new Error();
    return { id: cursor.id as string, date: new Date(cursor.date) };
  } catch {
    throw new CheckoutRequestError('This order page is invalid. Start again from your orders.');
  }
}

function customerName(row: TrackingRow) {
  const value = row.customerName;
  return typeof value === 'string' && value.trim().length <= 200 ? value.trim() || null : null;
}

export function createTrackingReader(deps: Dependencies) {
  async function project(rows: TrackingRow[]): Promise<TrackingOrder[]> {
    const prepared = rows.map((row) => {
      const payment = getCanonicalPaymentProjectionState(row);
      const confirmed = payment.captureCompletion.ok && payment.paymentSafeForPostProcessing;
      return { row, payment, confirmed, lookup: getCustomerFulfillmentLookup(row, confirmed) };
    });
    const milestones = await deps.milestones(
      prepared.flatMap((item) => (item.lookup ? [item.lookup] : [])),
    );
    return prepared.map(({ row, payment, confirmed, lookup }) => {
      const base = toHistoryOrder(row, payment);
      const milestone = lookup ? milestones.get(row.orderToken) : null;
      const stage =
        milestone?.stage ??
        getCustomerPostPurchaseStage({
          status: row.status,
          lastErrorCode: row.lastErrorCode,
          fulfillmentResponse: row.merchizeFulfillmentResponsePayload,
          paymentConfirmed: confirmed,
          postPaymentComplete: Boolean(row.processingCompletedAt),
        });
      return {
        ...base,
        ...(milestone?.onHold
          ? { status: customerFulfillmentHold.title, needsReview: true }
          : stage
            ? {
                status: customerPostPurchaseTitles[stage],
                needsReview: stage === 'preparation_under_review',
              }
            : {}),
        customerName: customerName(row),
        updatedAt: row.updatedAt.toISOString(),
        paymentReceived: payment.captureCompletion.ok,
        orderReceived:
          payment.captureCompletion.ok &&
          isAcceptedDjangoFulfillmentProcessResponse(row.merchizeFulfillmentResponsePayload),
        postPurchaseStage: stage,
        fulfillmentCheckedAt: milestone?.checkedAt?.toISOString() ?? null,
        fulfillmentOnHold: milestone?.onHold === true,
        milestones: (milestone?.milestones ?? []).map(({ label, at }) => ({ label, at })),
        packages: (milestone?.packages ?? []).map(
          ({ carrier, status, trackingNumber, trackingUrl }) => ({
            carrier,
            status,
            trackingNumber,
            trackingUrl,
          }),
        ),
      };
    });
  }
  async function read(scope: TrackingScope, token: string | null, cursorValue: string | null) {
    const cursor = parseCursor(cursorValue);
    const exact = token !== null || (scope.kind === 'email' && scope.reference !== null);
    const rows = await deps.rows({
      where: {
        AND: [
          scopeWhere(scope),
          purchaseWhere(),
          ...(token ? [{ orderToken: token }] : []),
          ...(cursor && !exact
            ? [
                {
                  OR: [
                    { createdAt: { lt: cursor.date } },
                    { createdAt: cursor.date, id: { lt: cursor.id } },
                  ],
                },
              ]
            : []),
        ],
      },
      select: trackingOrderSelect,
      take: exact ? 2 : TRACKING_PAGE_SIZE + 1,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    });
    if (
      rows.some((row) => !matchesScope(row, scope) || (token !== null && row.orderToken !== token))
    )
      throw new CheckoutRequestError(
        'Order access could not be verified.',
        403,
        'TRACKING_ACCESS_REQUIRED',
      );
    if (exact && rows.length > 1)
      throw new CheckoutRequestError(
        'More than one order matches that reference. Check the full order number and try again.',
        409,
        'TRACKING_REFERENCE_AMBIGUOUS',
      );
    const page = rows.slice(0, TRACKING_PAGE_SIZE);
    const eligible =
      scope.kind === 'email'
        ? page.filter((row) => getPayPalCaptureCompletion(row.capturePayload).ok)
        : page;
    const last = page.at(-1);
    return {
      rows: eligible,
      nextCursor:
        !exact && rows.length > TRACKING_PAGE_SIZE && last
          ? Buffer.from(
              JSON.stringify({ id: last.id, date: last.createdAt.toISOString() }),
            ).toString('base64url')
          : null,
    };
  }
  return {
    async list(scope: TrackingScope, cursor: string | null = null) {
      const result = await read(scope, null, cursor);
      return { orders: await project(result.rows), nextCursor: result.nextCursor };
    },
    async detail(scope: TrackingScope, token: string) {
      const result = await read(scope, token, null);
      return result.rows.length === 1 ? (await project(result.rows))[0] : null;
    },
    async receipt(scope: TrackingScope, token: string) {
      const result = await read(scope, token, null);
      const row = result.rows[0];
      return row && receiptObjectKey(row)
        ? { orderToken: row.orderToken, receiptLink: row.receiptLink, receiptFile: row.receiptFile }
        : null;
    },
  };
}
