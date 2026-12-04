import 'server-only';
import {
  ORDER_VIEW_LINK_SECONDS,
  type OrderViewingRecord,
  type OrderViewingStore,
} from './orderViewingAccess';

export type OrderViewingStoredRow = Omit<
  OrderViewingRecord,
  'formatVersion' | 'issuedAt' | 'expiresAt' | 'disabledAt'
> & {
  formatVersion: number;
  issuedAt: Date;
  expiresAt: Date;
  disabledAt: Date | null;
};

/** A future reviewed model delegate supplies these operations. No client is created here. */
export type OrderViewingPersistence = {
  findUnique(input: {
    where: { orderToken: string };
    select: Record<keyof OrderViewingStoredRow, true>;
  }): Promise<OrderViewingStoredRow | null>;
  /** Requires a unique orderToken constraint in the eventual database model. */
  createMany(input: {
    data: [OrderViewingStoredRow];
    skipDuplicates: true;
  }): Promise<{ count: number }>;
  updateMany(input: {
    where: OrderViewingStoredRow;
    data: OrderViewingStoredRow;
  }): Promise<{ count: number }>;
};

const select: Record<keyof OrderViewingStoredRow, true> = {
  orderToken: true,
  ownerIdAtIssue: true,
  generationId: true,
  formatVersion: true,
  keyId: true,
  issuedAt: true,
  expiresAt: true,
  disabledAt: true,
};
const failure = () => new Error('Order viewing storage is unavailable.');
const isId = (value: unknown): value is string =>
  typeof value === 'string' &&
  value.length > 0 &&
  value.length <= 128 &&
  value.trim() === value &&
  !/[\u0000-\u001f\u007f]/u.test(value);

function milliseconds(value: unknown): number {
  if (!(value instanceof Date)) throw failure();
  const time = value.getTime();
  if (!Number.isSafeInteger(time) || time < 0) throw failure();
  return time;
}

function date(value: unknown): Date {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw failure();
  const converted = new Date(value);
  if (converted.getTime() !== value) throw failure();
  return converted;
}

function normalize(value: unknown): OrderViewingRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw failure();
  const row = value as Record<string, unknown>;
  if (
    !isId(row.orderToken) ||
    !(row.ownerIdAtIssue === null || isId(row.ownerIdAtIssue)) ||
    typeof row.generationId !== 'string' ||
    !/^[A-Za-z0-9_-]{43}$/u.test(row.generationId) ||
    Buffer.from(row.generationId, 'base64url').toString('base64url') !== row.generationId ||
    row.formatVersion !== 1 ||
    typeof row.keyId !== 'string' ||
    !/^[A-Za-z0-9_-]{1,40}$/u.test(row.keyId)
  )
    throw failure();
  const issuedAt = milliseconds(date(row.issuedAt));
  const expiresAt = milliseconds(date(row.expiresAt));
  const disabledAt = row.disabledAt === null ? null : milliseconds(date(row.disabledAt));
  if (
    expiresAt !== issuedAt + ORDER_VIEW_LINK_SECONDS * 1000 ||
    (disabledAt !== null && disabledAt < issuedAt)
  )
    throw failure();
  return {
    orderToken: row.orderToken,
    ownerIdAtIssue: row.ownerIdAtIssue,
    generationId: row.generationId,
    formatVersion: 1,
    keyId: row.keyId,
    issuedAt,
    expiresAt,
    disabledAt,
  };
}

function stored(value: OrderViewingRecord): OrderViewingStoredRow {
  return {
    ...value,
    issuedAt: date(value.issuedAt),
    expiresAt: date(value.expiresAt),
    disabledAt: value.disabledAt === null ? null : date(value.disabledAt),
  };
}

async function safe<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch {
    throw failure();
  }
}

/** Prepared adapter only: no schema, migration, environment lookup, or connection is installed. */
export function createOrderViewingStore(delegate: OrderViewingPersistence): OrderViewingStore {
  return {
    read: (orderToken) =>
      safe(async () => {
        if (!isId(orderToken)) throw failure();
        const row = await delegate.findUnique({ where: { orderToken }, select: { ...select } });
        if (row === null) return null;
        if (row.orderToken !== orderToken) throw failure();
        return normalize({
          orderToken: row.orderToken,
          ownerIdAtIssue: row.ownerIdAtIssue,
          generationId: row.generationId,
          formatVersion: row.formatVersion,
          keyId: row.keyId,
          issuedAt: milliseconds(row.issuedAt),
          expiresAt: milliseconds(row.expiresAt),
          disabledAt: row.disabledAt === null ? null : milliseconds(row.disabledAt),
        });
      }),

    compareAndSwap: (expected, next) =>
      safe(async () => {
        const data = stored(normalize(next));
        const previous = expected === null ? null : stored(normalize(expected));
        if (previous && previous.orderToken !== data.orderToken) throw failure();
        const result = previous
          ? await delegate.updateMany({ where: previous, data })
          : await delegate.createMany({ data: [data], skipDuplicates: true });
        if (result.count !== 0 && result.count !== 1) throw failure();
        return result.count === 1;
      }),
  };
}
