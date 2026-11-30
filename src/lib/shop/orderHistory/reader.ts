import 'server-only';
import { z } from 'zod';
import type { Prisma } from '@/lib/prisma/shop/paypal/txLedger/generated/paypalTxLedger/client';
import type { AuthSessionState } from '@/lib/auth/session-snapshot';
import { isFreshServerSession } from '@/lib/auth/session-snapshot';
import { getCanonicalPaymentProjectionState } from '@/lib/paypal/txLedger/canonicalPaymentProjectionState';
import { customerFulfillmentHold } from '@/lib/shop/checkout/customerFulfillmentHold';
import { customerPostPurchaseTitles } from '@/lib/shop/checkout/customerPostPurchaseStage';
import {
  getCustomerFulfillmentLookup,
  getCustomerPostPurchaseStage,
} from '@/lib/shop/checkout/customerRecoveryCopy';
import type {
  CustomerFulfillmentLookup,
  SavedFulfillmentMilestone,
} from '@/lib/shop/checkout/readCustomerFulfillmentMilestone';
import {
  HISTORY_PAGE_SIZE,
  HISTORY_POST_CAPTURE_STATUSES,
  historyListOrderSelect,
  toHistoryOrder,
  type HistoryLedgerRow,
  type HistoryListLedgerRow,
  type HistoryFulfillment,
} from './model';
import { receiptObjectKey } from './receiptReference';

export class AccountHistoryAccessError extends Error {}
export class InvalidHistoryQueryError extends Error {}

const querySchema = z.object({
  filter: z.enum(['all', 'refunds']).default('all'),
  sort: z.enum(['newest', 'oldest']).default('newest'),
  cursor: z
    .string()
    .max(256)
    .regex(/^[A-Za-z0-9_-]+$/u)
    .optional(),
});
type HistorySort = z.infer<typeof querySchema>['sort'];
const cursorSchema = z.object({
  date: z.iso.datetime(),
  sort: querySchema.shape.sort,
  id: z
    .string()
    .min(1)
    .max(80)
    .regex(/^[A-Za-z0-9_-]+$/u),
});

function parseHistoryQuery(input: { filter?: unknown; sort?: unknown; cursor?: unknown }) {
  try {
    const query = querySchema.parse(input);
    const cursor = query.cursor
      ? cursorSchema.parse(JSON.parse(Buffer.from(query.cursor, 'base64url').toString('utf8')))
      : null;
    if (cursor && cursor.sort !== query.sort) throw new Error('Order sort changed.');
    return { filter: query.filter, sort: query.sort, cursor };
  } catch {
    throw new InvalidHistoryQueryError('This order-history link is invalid.');
  }
}

function cursorFor(row: HistoryLedgerRow, sort: HistorySort) {
  return Buffer.from(
    JSON.stringify({ date: row.createdAt.toISOString(), id: row.id, sort }),
  ).toString('base64url');
}

// Include reported post-capture records even when damaged evidence requires review.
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

type ListQuery = {
  where: Prisma.PaypalIntentWhereInput;
  select: typeof historyListOrderSelect;
  take: number;
  orderBy: Prisma.PaypalIntentOrderByWithRelationInput[];
};
type DetailQuery = { where: ListQuery['where']; select: typeof historyListOrderSelect };
type Dependencies = {
  session: () => Promise<AuthSessionState>;
  list: (query: ListQuery) => Promise<HistoryListLedgerRow[]>;
  detail: (query: DetailQuery) => Promise<HistoryListLedgerRow | null>;
  milestones: (orders: CustomerFulfillmentLookup[]) => Promise<Map<string, SavedFulfillmentMilestone>>;
  fulfillment: (lookup: CustomerFulfillmentLookup) => Promise<HistoryFulfillment[]>;
};

export function createAccountOrderReader(deps: Dependencies) {
  async function owner() {
    const session = await deps.session();
    if (!isFreshServerSession(session))
      throw new AccountHistoryAccessError('Sign in to view your orders.');
    return session;
  }
  async function shipmentUpdates(lookup: CustomerFulfillmentLookup | null) {
    if (!lookup) return { updates: [], unavailable: false };
    try {
      const updates = await deps.fulfillment(lookup);
      return {
        updates: updates.filter((update) => lookup.orderToken === update.orderToken),
        unavailable: false,
      };
    } catch {
      return { updates: [] as HistoryFulfillment[], unavailable: true };
    }
  }
  async function ownedOrder(orderToken: string) {
    const session = await owner();
    if (!/^[A-Za-z0-9_-]{1,128}$/u.test(orderToken)) return { session, row: null };
    const row = await deps.detail({
      where: { userId: session.user_id, orderToken, AND: [purchaseWhere()] },
      select: historyListOrderSelect,
    });
    return {
      session,
      row: row?.userId === session.user_id && row.orderToken === orderToken ? row : null,
    };
  }

  async function listOrders(page: HistoryListLedgerRow[]) {
    const purchases = page.map((row) => {
      const payment = getCanonicalPaymentProjectionState(row);
      const paymentConfirmed = payment.captureCompletion.ok && payment.paymentSafeForPostProcessing;
      return {
        row,
        order: toHistoryOrder(row, payment),
        lookup: getCustomerFulfillmentLookup(row, paymentConfirmed),
      };
    });
    const lookups = purchases.flatMap(({ lookup }) => lookup ? [lookup] : []);
    if (!lookups.length) return purchases.map(({ order }) => order);

    const milestones = await deps.milestones(lookups);
    return purchases.map(({ row, order, lookup }) => {
      if (!lookup) return order;
      const milestone = milestones.get(row.orderToken);
      if (milestone?.onHold) {
        return { ...order, status: customerFulfillmentHold.title, needsReview: true };
      }
      const stage = milestone?.stage ?? getCustomerPostPurchaseStage({
        status: row.status,
        lastErrorCode: row.lastErrorCode,
        fulfillmentResponse: row.merchizeFulfillmentResponsePayload,
        paymentConfirmed: true,
        postPaymentComplete: Boolean(row.processingCompletedAt),
      });
      return stage
        ? {
            ...order,
            status: customerPostPurchaseTitles[stage],
            needsReview: stage === 'preparation_under_review',
          }
        : order;
    });
  }

  return {
    async list(input: { filter?: unknown; sort?: unknown; cursor?: unknown } = {}) {
      const session = await owner();
      const { filter, sort, cursor } = parseHistoryQuery(input);
      const direction = sort === 'oldest' ? 'asc' : 'desc';
      const comparison = sort === 'oldest' ? 'gt' : 'lt';
      const conditions: Prisma.PaypalIntentWhereInput[] = [purchaseWhere()];
      if (filter === 'refunds') conditions.push({ status: 'refunded' });
      if (cursor)
        conditions.push({
          OR: [
            { createdAt: { [comparison]: new Date(cursor.date) } },
            { createdAt: new Date(cursor.date), id: { [comparison]: cursor.id } },
          ],
        });
      const rows = await deps.list({
        where: { userId: session.user_id, AND: conditions },
        select: historyListOrderSelect,
        orderBy: [{ createdAt: direction }, { id: direction }],
        take: HISTORY_PAGE_SIZE + 1,
      });
      const page = rows.slice(0, HISTORY_PAGE_SIZE);
      if (rows.some((row) => row.userId !== session.user_id))
        throw new AccountHistoryAccessError('Order ownership could not be verified.');
      return {
        session,
        filter,
        sort,
        orders: await listOrders(page),
        nextCursor: rows.length > HISTORY_PAGE_SIZE ? cursorFor(page[page.length - 1], sort) : null,
      };
    },
    async owned(orderToken: string) {
      const { row } = await ownedOrder(orderToken);
      return row;
    },
    async detail(orderToken: string) {
      const { session, row } = await ownedOrder(orderToken);
      if (!row) return null;
      const payment = getCanonicalPaymentProjectionState(row);
      const lookup = getCustomerFulfillmentLookup(
        row,
        payment.captureCompletion.ok && payment.paymentSafeForPostProcessing,
      );
      return {
        session,
        order: toHistoryOrder(row, payment),
        ...(await shipmentUpdates(lookup)),
      };
    },
    async receipt(orderToken: string) {
      const { row } = await ownedOrder(orderToken);
      return row && receiptObjectKey(row)
        ? { orderToken: row.orderToken, receiptLink: row.receiptLink, receiptFile: row.receiptFile }
        : null;
    },
  };
}
