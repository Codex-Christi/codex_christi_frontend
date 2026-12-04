import 'server-only';
import { createHash } from 'node:crypto';
import { paypalTxLedger } from '@/lib/prisma/shop/paypal/paypalTxLedger';
import type { Prisma } from '@/lib/prisma/shop/paypal/txLedger/generated/paypalTxLedger/client';
import {
  moneyToMinor,
  parseCanonicalOrderSnapshotFromLedger,
} from '@/lib/paypal/orderSnapshot/canonicalize';
import type { CanonicalMoney } from '@/lib/paypal/orderSnapshot/types';
import { PAYPAL_LEDGER_STATUS } from '@/lib/paypal/txLedger/status';
import { getCheckoutSurfaceProvenance } from '@/lib/paypal/txLedger/checkoutSurfaceProvenance';
import { getServerSessionState } from '@/lib/session/server-session';
import {
  normalizeCountryToIso2,
  normalizeCountryToIso3,
} from '@/lib/utils/shop/checkout/normalizeCountryToIso3';
import { checkoutAddressHash } from './checkoutProof';
import { currencyExponent } from './orderMoney';
import {
  ORIGINAL_CHECKOUT_REVIEW_REQUIRED,
  type OriginalCheckout,
  type SavedCheckoutAvailability,
} from './originalCheckout';
import { requireCheckoutAccess } from './serverAccess';
import { checkoutEmail, checkoutString, CheckoutRequestError, record } from './serverRequest';
import { CHECKOUT_REVIEW_VERSION, canonicalReviewItemsHash } from './checkoutReviewLines';
import { checkoutInputFingerprint } from './checkoutReview';
import {
  isUnprogressedCheckoutPayment,
  requireResumablePayPalCheckout,
} from './paypalCheckoutRecoveryServer';

const originalCheckoutSelect = {
  paypalPaymentMode: true,
  orderToken: true,
  userId: true,
  paypalOrderId: true,
  paypalAuthorizationId: true,
  djangoOrderIntentUuid: true,
  djangoOrderIntentOrderId: true,
  djangoOrderIntentPayload: true,
  djangoOrderIntentVerifyPayload: true,
  updatedAt: true,
  customerName: true,
  customerEmail: true,
  countryIso2: true,
  countryIso3: true,
  shippingSnapshot: true,
  canonicalOrderSnapshot: true,
  canonicalOrderSnapshotVersion: true,
  canonicalOrderSnapshotHash: true,
  status: true,
  authorizePayload: true,
  capturePayload: true,
  lastEventType: true,
  lastErrorCode: true,
  lastErrorMessage: true,
  receiptLink: true,
  receiptFile: true,
  djangoPaymentSaveCustomId: true,
  djangoPaymentSaveResponsePayload: true,
  merchizeFulfillmentRequestPayload: true,
  merchizeFulfillmentResponsePayload: true,
  merchizeFulfillmentProcessingId: true,
  merchizeProviderOrderId: true,
  merchizeProviderOrderCode: true,
  fulfillmentAddressOverride: true,
  fulfillmentAddressOverrideReason: true,
  fulfillmentAddressOverriddenBy: true,
  fulfillmentAddressOverriddenAt: true,
  retryCount: true,
  processingTriggerSource: true,
  processingTriggerDetail: true,
  processingTriggeredAt: true,
  processingCompletedAt: true,
  postProcessingLockId: true,
  postProcessingLockedAt: true,
  postProcessingLockExpiresAt: true,
} satisfies Prisma.PaypalIntentSelect;

export type OriginalCheckoutRow = Prisma.PaypalIntentGetPayload<{
  select: typeof originalCheckoutSelect;
}>;

function reviewRequired(): never {
  throw new CheckoutRequestError(
    'This checkout needs a payment status check before it can continue.',
    409,
    ORIGINAL_CHECKOUT_REVIEW_REQUIRED,
  );
}

function amount(value: CanonicalMoney) {
  const minor = moneyToMinor(value);
  if (minor > BigInt(Number.MAX_SAFE_INTEGER)) reviewRequired();
  const divisor = currencyExponent(value.currency) === 0 ? 1 : 100;
  const number = Number(minor) / divisor;
  if (!Number.isFinite(number) || Math.round(number * divisor) !== Number(minor)) reviewRequired();
  return number;
}

function imageUrl(value: string) {
  try {
    const url = new URL(value, 'https://checkout.invalid');
    if (value.startsWith('/media/') && !/[\\\u0000-\u001f]/u.test(value))
      return url.pathname.startsWith('/media/') ? `${url.pathname}${url.search}` : null;
    return url.protocol === 'https:' &&
      !url.username &&
      !url.password &&
      !url.port &&
      ['d2dytk4tvgwhb4.cloudfront.net', 'mainmedia.codexchristi.org'].includes(url.hostname)
      ? url.href
      : null;
  } catch {
    return null;
  }
}

/** Display the saved order without repricing it or checking live availability. */
export function toOriginalCheckout(row: OriginalCheckoutRow): OriginalCheckout {
  try {
    if (!isUnprogressedCheckoutPayment(row)) reviewRequired();
    const parsed = parseCanonicalOrderSnapshotFromLedger(row);
    if (!parsed.snapshot) reviewRequired();
    const snapshot = parsed.snapshot;
    const shipping = record(row.shippingSnapshot);
    if (!shipping) reviewRequired();
    const deliveryAddress = {
      shipping_address_line_1: checkoutString(shipping.shipping_address_line_1, 500),
      shipping_address_line_2:
        shipping.shipping_address_line_2 == null || shipping.shipping_address_line_2 === ''
          ? ''
          : checkoutString(shipping.shipping_address_line_2, 500),
      shipping_city: checkoutString(shipping.shipping_city, 500),
      shipping_state: checkoutString(shipping.shipping_state, 500),
      shipping_country: checkoutString(shipping.shipping_country, 500),
      zip_code: checkoutString(shipping.zip_code, 500),
    };
    const countryIso3 = normalizeCountryToIso3(deliveryAddress.shipping_country);
    const countryCode = normalizeCountryToIso2(countryIso3);
    const region = (value: string) => value.trim().replace(/\s+/gu, ' ').toLowerCase();
    if (
      !countryCode ||
      countryIso3 !== snapshot.destination.countryIso3 ||
      (row.countryIso3 && normalizeCountryToIso3(row.countryIso3) !== countryIso3) ||
      (row.countryIso2 && normalizeCountryToIso2(row.countryIso2) !== countryCode) ||
      (snapshot.destination.region &&
        region(snapshot.destination.region) !== region(deliveryAddress.shipping_state))
    )
      reviewRequired();
    const customer = {
      name: checkoutString(row.customerName, 200),
      email: checkoutEmail(row.customerEmail),
    };
    const intentUuid = checkoutString(row.djangoOrderIntentUuid, 128);
    const orderId = checkoutString(row.djangoOrderIntentOrderId, 128);
    const proof = record(record(row.djangoOrderIntentPayload)?.proof);
    if (
      proof?.verified !== true ||
      proof.intentUuid !== intentUuid ||
      proof.orderId !== orderId ||
      proof.email !== customer.email ||
      proof.addressHash !== checkoutAddressHash(deliveryAddress)
    )
      reviewRequired();
    const orderToken = checkoutString(row.orderToken, 128);
    const paypalOrderId = checkoutString(row.paypalOrderId, 128);
    const reviewKey = createHash('sha256')
      .update(
        JSON.stringify({
          orderToken,
          paypalOrderId,
          hash: snapshot.hash,
          customer,
          deliveryAddress,
        }),
      )
      .digest('hex');
    return {
      orderToken,
      paypalOrderId,
      reviewKey,
      customer,
      deliveryAddress,
      countryCode,
      quote: {
        currency: snapshot.currency,
        subtotal: amount(snapshot.subtotal),
        shipping: amount(snapshot.shipping),
        total: amount(snapshot.total),
      },
      lines: snapshot.lines.map((line) => ({
        id: line.lineId,
        title: line.title,
        image: imageUrl(line.imageUrl),
        quantity: line.quantity,
        options: line.selectedOptions.map(({ name, value }) => `${name}: ${value}`).join(', '),
        unitAmount: line.unitAmount.value,
        lineAmount: line.lineAmount.value,
      })),
    };
  } catch {
    return reviewRequired();
  }
}

/** Check saved details only. The caller checks ownership; PayPal is checked when continuing. */
export function getOriginalCheckoutAvailability(
  row: OriginalCheckoutRow,
): SavedCheckoutAvailability | undefined {
  if (!isUnprogressedCheckoutPayment(row)) return undefined;
  try {
    toOriginalCheckout(row);
    return 'available';
  } catch (error) {
    if (error instanceof CheckoutRequestError && error.code === ORIGINAL_CHECKOUT_REVIEW_REQUIRED)
      return 'incomplete';
    throw error;
  }
}

export async function getOriginalCheckout(orderToken: string, accountOwnerOnly = false) {
  const row = await readOriginalCheckoutRow(orderToken, accountOwnerOnly);
  return toOriginalCheckout(row);
}

async function readOriginalCheckoutRow(orderToken: string, accountOwnerOnly = false) {
  const token = checkoutString(orderToken, 128);
  const row = await paypalTxLedger.paypalIntent.findUnique({
    where: { orderToken: token },
    select: originalCheckoutSelect,
  });
  if (!row)
    throw new CheckoutRequestError('This checkout could not be found.', 404, 'CHECKOUT_NOT_FOUND');
  // A GET must never claim ownership or issue a new payment grant.
  const access = await requireCheckoutAccess(row, true);
  if (accountOwnerOnly && !access.accountOwnsOrder)
    throw new CheckoutRequestError(
      'Sign in to the account that owns this checkout to continue.',
      403,
      'CHECKOUT_ACCESS_REQUIRED',
    );
  return row;
}

/** Save a fresh review of an existing unpaid purchase, without creating or paying for an order. */
export async function acknowledgeOriginalCheckout(
  orderToken: string,
  input: Record<string, unknown>,
  request: Request,
) {
  if (input.acknowledged !== true || typeof input.reviewKey !== 'string')
    throw new CheckoutRequestError(
      'Review and confirm the original purchase before paying.',
      409,
      'CHECKOUT_REVIEW_REQUIRED',
    );
  const row = await readOriginalCheckoutRow(orderToken);
  const checkout = toOriginalCheckout(row);
  if (input.reviewKey !== checkout.reviewKey)
    throw new CheckoutRequestError(
      'The saved purchase changed. Reopen it and review the details again.',
      409,
      'CHECKOUT_REVIEW_CHANGED',
    );
  const snapshot = parseCanonicalOrderSnapshotFromLedger(row).snapshot!;
  await requireResumablePayPalCheckout(row, snapshot, request.signal);
  const session = await getServerSessionState();
  const saved = record(row.djangoOrderIntentVerifyPayload) ?? {};
  const review = {
    version: CHECKOUT_REVIEW_VERSION,
    acknowledgedAt: new Date().toISOString(),
    originalReviewKey: checkout.reviewKey,
    canonicalSnapshotHash: snapshot.hash,
    itemsHash: canonicalReviewItemsHash(snapshot),
    quote: checkout.quote,
    requestFingerprint: checkoutInputFingerprint({
      selections: snapshot.lines.map(({ productId, variantId, quantity }) => ({
        productId,
        variantId,
        quantity,
      })),
      email: checkout.customer.email,
      name: checkout.customer.name,
      address: checkout.deliveryAddress,
      quote: checkout.quote,
    }),
    userId: session.isAuthenticated ? (session.userID ?? null) : null,
    surface: getCheckoutSurfaceProvenance(request),
  };
  const savedReview = await paypalTxLedger.paypalIntent.updateMany({
    where: {
      orderToken: row.orderToken,
      userId: row.userId,
      status: PAYPAL_LEDGER_STATUS.INTENT_CREATED,
      updatedAt: row.updatedAt,
      canonicalOrderSnapshotHash: snapshot.hash,
    },
    data: {
      djangoOrderIntentVerifyPayload: JSON.parse(
        JSON.stringify({
          ...saved,
          verified: true,
          intentUuid: row.djangoOrderIntentUuid,
          email: checkout.customer.email,
          review,
        }),
      ),
    },
  });
  if (savedReview.count !== 1)
    throw new CheckoutRequestError(
      'This checkout changed while you reviewed it. Reopen its status before paying.',
      409,
      'CHECKOUT_REVIEW_CHANGED',
    );
  return { ok: true, reviewKey: checkout.reviewKey, paypalOrderId: checkout.paypalOrderId };
}
