import 'server-only';
import { randomBytes } from 'node:crypto';
import { decryptServerText, encryptServerText } from '@/lib/crypto/serverAesGcm';
import { isCompletedPayPalCapture } from '@/lib/paypal/txLedger/captureCompletion';

export const ORDER_VIEW_LINK_SECONDS = 90 * 24 * 60 * 60;
export const ORDER_VIEW_BROWSER_SECONDS = 30 * 24 * 60 * 60;
const LINK_MS = ORDER_VIEW_LINK_SECONDS * 1000;
const BROWSER_MS = ORDER_VIEW_BROWSER_SECONDS * 1000;
const LINK_PURPOSE = 'order-view';
const BROWSER_PURPOSE = 'order-view-browser';

export type OrderViewingRecord = {
  orderToken: string;
  ownerIdAtIssue: string | null;
  generationId: string;
  formatVersion: 1;
  keyId: string;
  issuedAt: number;
  expiresAt: number;
  disabledAt: number | null;
};

export type OrderViewingStore = {
  read(orderToken: string): Promise<OrderViewingRecord | null>;
  /** Atomically compare every record field, or insert only if absent. Never upsert blindly. */
  compareAndSwap(expected: OrderViewingRecord | null, next: OrderViewingRecord): Promise<boolean>;
};

export type OrderViewingOrder = {
  orderToken: string;
  userId: string | null;
  capturePayload: unknown;
};
type Options = {
  store: OrderViewingStore;
  activeKeyId: string;
  keys: Readonly<Record<string, string>>;
  now?: () => number;
};
type Claims = Pick<
  OrderViewingRecord,
  'orderToken' | 'generationId' | 'formatVersion' | 'keyId' | 'issuedAt' | 'expiresAt'
>;

const isTime = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const isId = (value: unknown): value is string =>
  typeof value === 'string' &&
  value.length > 0 &&
  value.length <= 128 &&
  value.trim() === value &&
  !/[\u0000-\u001f\u007f]/u.test(value);
const isOwner = (value: unknown): value is string | null => value === null || isId(value);
const isKeyId = (value: string) => /^[A-Za-z0-9_-]{1,40}$/u.test(value);
const isGeneration = (value: unknown): value is string =>
  typeof value === 'string' &&
  /^[A-Za-z0-9_-]{43}$/u.test(value) &&
  Buffer.from(value, 'base64url').toString('base64url') === value;
const object = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;

function claims(record: Claims): Claims {
  return {
    orderToken: record.orderToken,
    generationId: record.generationId,
    formatVersion: record.formatVersion,
    keyId: record.keyId,
    issuedAt: record.issuedAt,
    expiresAt: record.expiresAt,
  };
}

async function attempt<T>(fallback: T, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch {
    // Storage/configuration failures must not reveal tokens, provider data, or raw errors.
    return fallback;
  }
}

/** Offline-ready core. Callers supply trusted saved rows; no route, email, or database is wired. */
export function createOrderViewingAccess({ store, activeKeyId, keys, now = Date.now }: Options) {
  const secrets = new Map(Object.entries(keys));
  if (
    !secrets.has(activeKeyId) ||
    [...secrets].some(
      ([key, secret]) =>
        !isKeyId(key) || typeof secret !== 'string' || Buffer.byteLength(secret) < 32,
    )
  )
    throw new Error('Order viewing keys are not configured.');

  function clock() {
    const at = now();
    if (!isTime(at) || !isTime(at + LINK_MS)) throw new Error('Invalid viewing-access clock.');
    return at;
  }

  function eligible(order: OrderViewingOrder) {
    return (
      isId(order.orderToken) &&
      isOwner(order.userId) &&
      isCompletedPayPalCapture(order.capturePayload)
    );
  }

  function validClaims(
    value: Record<string, unknown>,
    at: number,
  ): value is Record<string, unknown> & Claims {
    return (
      isId(value.orderToken) &&
      isGeneration(value.generationId) &&
      value.formatVersion === 1 &&
      typeof value.keyId === 'string' &&
      isKeyId(value.keyId) &&
      isTime(value.issuedAt) &&
      isTime(value.expiresAt) &&
      value.issuedAt <= at &&
      value.expiresAt === value.issuedAt + LINK_MS
    );
  }

  function readRecord(value: unknown, orderToken: string): OrderViewingRecord | null {
    const record = object(value);
    if (
      !record ||
      !validClaims(record, clock()) ||
      record.orderToken !== orderToken ||
      !isOwner(record.ownerIdAtIssue) ||
      !(
        record.disabledAt === null ||
        (isTime(record.disabledAt) && record.disabledAt >= record.issuedAt)
      )
    )
      return null;
    return {
      ...claims(record),
      ownerIdAtIssue: record.ownerIdAtIssue,
      disabledAt: record.disabledAt,
    };
  }

  function active(record: OrderViewingRecord, order: OrderViewingOrder) {
    const at = clock();
    return (
      record.disabledAt === null &&
      secrets.has(record.keyId) &&
      record.ownerIdAtIssue === order.userId &&
      record.issuedAt <= at &&
      record.expiresAt > at
    );
  }

  function seal<T extends Claims & { purpose: string }>(value: T) {
    return `ov1.${value.keyId}.${encryptServerText(JSON.stringify(value), {
      secret: secrets.get(value.keyId)!,
      purpose: `checkout/${value.purpose}`,
    })}`;
  }

  function open(token: unknown, purpose: string) {
    if (typeof token !== 'string' || token.length > 3800) return null;
    const [prefix, keyId, ...cipher] = token.split('.');
    if (prefix !== 'ov1' || !secrets.has(keyId)) return null;
    const value = object(
      JSON.parse(
        decryptServerText(cipher.join('.'), {
          secret: secrets.get(keyId)!,
          purpose: `checkout/${purpose}`,
        }),
      ),
    );
    return value &&
      value.purpose === purpose &&
      value.keyId === keyId &&
      validClaims(value, clock())
      ? value
      : null;
  }

  function newRecord(order: OrderViewingOrder): OrderViewingRecord {
    const issuedAt = clock();
    return {
      orderToken: order.orderToken,
      ownerIdAtIssue: order.userId,
      generationId: randomBytes(32).toString('base64url'),
      formatVersion: 1,
      keyId: activeKeyId,
      issuedAt,
      expiresAt: issuedAt + LINK_MS,
      disabledAt: null,
    };
  }

  async function current(order: OrderViewingOrder) {
    if (!eligible(order)) return null;
    const record = readRecord(await store.read(order.orderToken), order.orderToken);
    return record && active(record, order) ? record : null;
  }

  async function matching(order: OrderViewingOrder, value: Claims) {
    if (value.orderToken !== order.orderToken) return null;
    const record = await current(order);
    return record &&
      record.generationId === value.generationId &&
      record.keyId === value.keyId &&
      record.formatVersion === value.formatVersion &&
      record.issuedAt === value.issuedAt &&
      record.expiresAt === value.expiresAt
      ? record
      : null;
  }

  async function exchangeLink(order: OrderViewingOrder, token: unknown, viewerId: string | null) {
    if (!isOwner(viewerId)) return null;
    const value = open(token, LINK_PURPOSE);
    const record = value && (await matching(order, value));
    if (!record) return null;
    const browserIssuedAt = clock();
    if (record.expiresAt <= browserIssuedAt) return null;
    const expiresAt = Math.min(browserIssuedAt + BROWSER_MS, record.expiresAt);
    return {
      credential: seal({
        ...claims(record),
        purpose: BROWSER_PURPOSE,
        ownerId: order.userId,
        viewerId,
        browserIssuedAt,
        browserExpiresAt: expiresAt,
      }),
      expiresAt,
    };
  }

  return {
    /** Issuance/delivery retry reuses the current generation and dates. It never renews access. */
    issue: (order: OrderViewingOrder) =>
      attempt<string | null>(null, async () => {
        if (!eligible(order)) return null;
        const saved = await store.read(order.orderToken);
        let record: OrderViewingRecord | null;
        if (saved === null) {
          const next = newRecord(order);
          record = (await store.compareAndSwap(null, next)) ? next : await current(order);
        } else record = readRecord(saved, order.orderToken);
        return record && active(record, order)
          ? seal({ ...claims(record), purpose: LINK_PURPOSE })
          : null;
      }),

    /** Caller must first complete fresh owner step-up or consume a checkout-email recovery code. */
    replaceAfterVerification: (order: OrderViewingOrder, expectedGenerationId: string) =>
      attempt<string | null>(null, async () => {
        if (!eligible(order) || !isGeneration(expectedGenerationId)) return null;
        const saved = readRecord(await store.read(order.orderToken), order.orderToken);
        if (!saved || saved.generationId !== expectedGenerationId) return null;
        const next = newRecord(order);
        return (await store.compareAndSwap(saved, next)) && active(next, order)
          ? seal({ ...claims(next), purpose: LINK_PURPOSE })
          : null;
      }),

    /** Caller must authorize disabling separately; a viewing credential alone is insufficient. */
    disableAfterVerification: (order: OrderViewingOrder, expectedGenerationId: string) =>
      attempt(false, async () => {
        if (!eligible(order) || !isGeneration(expectedGenerationId)) return false;
        const saved = readRecord(await store.read(order.orderToken), order.orderToken);
        if (!saved || saved.generationId !== expectedGenerationId) return false;
        return saved.disabledAt !== null
          ? true
          : store.compareAndSwap(saved, { ...saved, disabledAt: clock() });
      }),

    validateLink: (order: OrderViewingOrder, token: unknown) =>
      attempt(false, async () => {
        const value = open(token, LINK_PURPOSE);
        return Boolean(value && (await matching(order, value)));
      }),

    /** Called only by a future explicit same-origin POST, never by a GET or email-link scanner. */
    redeemLink: (order: OrderViewingOrder, token: unknown, viewerId: string | null) =>
      attempt<string | null>(null, async () => {
        return (await exchangeLink(order, token, viewerId))?.credential ?? null;
      }),

    /** Supplies checked expiry metadata so an HTTP caller need not decrypt or extend the cookie. */
    exchangeLink: (order: OrderViewingOrder, token: unknown, viewerId: string | null) =>
      attempt<{ credential: string; expiresAt: number } | null>(null, () =>
        exchangeLink(order, token, viewerId),
      ),

    /** Use for every link-derived status/receipt read. It writes nothing and grants no payment access. */
    validateBrowserAccess: (order: OrderViewingOrder, token: unknown, viewerId: string | null) =>
      attempt(false, async () => {
        if (!isOwner(viewerId)) return false;
        const value = open(token, BROWSER_PURPOSE);
        if (
          !value ||
          value.viewerId !== viewerId ||
          value.ownerId !== order.userId ||
          !isTime(value.browserIssuedAt) ||
          !isTime(value.browserExpiresAt) ||
          value.browserIssuedAt < value.issuedAt ||
          value.browserIssuedAt > clock() ||
          value.browserExpiresAt !== Math.min(value.browserIssuedAt + BROWSER_MS, value.expiresAt)
        )
          return false;
        const record = await matching(order, value);
        return Boolean(record && value.browserExpiresAt > clock());
      }),
  };
}
