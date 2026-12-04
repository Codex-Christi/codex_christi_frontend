import 'server-only';
import { createHash, randomUUID } from 'node:crypto';
import {
  CHECKOUT_BROWSER_COOKIE,
  openCheckoutValue,
  sealCheckoutValue,
} from '@/lib/shop/checkout/checkoutProof';
import {
  checkoutEmail,
  checkoutString,
  CheckoutRequestError,
} from '@/lib/shop/checkout/serverRequest';

export const TRACKING_PENDING_COOKIE = 'order-tracking-pending';
export const TRACKING_ACCESS_COOKIE = 'order-tracking-access';
export const TRACKING_ACCESS_SECONDS = 30 * 60;
export { CHECKOUT_BROWSER_COOKIE };

export type TrackingPending = {
  email: string;
  reference: string | null;
  browserId: string;
  viewerId: string | null;
  expiresAt: number;
};
export type TrackingGrant = TrackingPending & { id: string };

const browserPattern = /^[a-f0-9-]{36}$/iu;
export function trackingReference(value: unknown) {
  if (value == null || value === '') return null;
  const reference = checkoutString(value, 128);
  if (!/^[A-Za-z0-9_-]+$/u.test(reference))
    throw new CheckoutRequestError('Enter the order number from your confirmation email.');
  return reference;
}

export function newTrackingBrowser() {
  const id = randomUUID();
  return { id, token: sealCheckoutValue(id, 'browser', 30 * 24 * 60 * 60) };
}

export function trackingBrowser(token: string | undefined) {
  const id = openCheckoutValue<unknown>(token, 'browser');
  return typeof id === 'string' && browserPattern.test(id) ? id : null;
}

export function trackingChallengeScope(pending: TrackingPending) {
  return `order-tracking:v1:${createHash('sha256')
    .update(JSON.stringify([pending.email, pending.reference, pending.browserId, pending.viewerId]))
    .digest('hex')}`;
}

function validPending(value: unknown): value is TrackingPending {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const row = value as Record<string, unknown>;
  try {
    return (
      checkoutEmail(row.email) === row.email &&
      trackingReference(row.reference) === row.reference &&
      typeof row.browserId === 'string' &&
      browserPattern.test(row.browserId) &&
      (row.viewerId === null ||
        (typeof row.viewerId === 'string' &&
          row.viewerId.length > 0 &&
          row.viewerId.length <= 256)) &&
      typeof row.expiresAt === 'number' &&
      Number.isFinite(row.expiresAt) &&
      row.expiresAt > Date.now()
    );
  } catch {
    return false;
  }
}

export function sealTrackingPending(value: TrackingPending) {
  return sealCheckoutValue(
    value,
    'order-tracking/pending',
    Math.max(1, Math.ceil((value.expiresAt - Date.now()) / 1000)),
  );
}

export function readTrackingPending(
  token: string | undefined,
  browserId: string | null,
  viewerId: string | null,
) {
  const value = openCheckoutValue<unknown>(token, 'order-tracking/pending');
  return validPending(value) && value.browserId === browserId && value.viewerId === viewerId
    ? value
    : null;
}

export function createTrackingGrant(pending: TrackingPending): TrackingGrant {
  return { ...pending, id: randomUUID(), expiresAt: Date.now() + TRACKING_ACCESS_SECONDS * 1000 };
}

export function sealTrackingGrant(value: TrackingGrant) {
  return sealCheckoutValue(value, 'order-tracking/access', TRACKING_ACCESS_SECONDS);
}

export function readTrackingGrant(
  token: string | undefined,
  browserId: string | null,
  viewerId: string | null,
) {
  const value = openCheckoutValue<unknown>(token, 'order-tracking/access');
  return validPending(value) &&
    'id' in value &&
    typeof value.id === 'string' &&
    browserPattern.test(value.id) &&
    value.browserId === browserId &&
    value.viewerId === viewerId
    ? (value as TrackingGrant)
    : null;
}
