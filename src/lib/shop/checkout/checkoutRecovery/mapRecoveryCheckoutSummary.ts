import {
  parseCanonicalOrderSnapshotFromLedger,
  type CanonicalOrderSnapshotLedgerEnvelope,
} from '@/lib/paypal/orderSnapshot/canonicalize';
import type {
  CanonicalOrderDestination,
  CanonicalOrderSnapshot,
} from '@/lib/paypal/orderSnapshot/types';
import { reconcileCanonicalPayPalPaymentChain } from '@/lib/paypal/txLedger/canonicalPaymentReconciliation';
import {
  asNumber,
  asRecord,
  asString,
  getRecoveryCaptureAmountLabel,
} from '@/lib/paypal/txLedger/paymentReconciliationEvidence';

type RecoveryLedgerRow = CanonicalOrderSnapshotLedgerEnvelope & {
  orderToken: string;
  status: string;
  cartSnapshot: unknown;
  shippingSnapshot: unknown;
  authorizePayload: unknown;
  capturePayload: unknown;
  receiptLink: string | null;
  receiptFile: string | null;
  djangoPaymentSaveCustomId: string | null;
  lastErrorCode: string | null;
  lastErrorMessage: string | null;
  createdAt: Date;
  updatedAt: Date;
};

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function getCartSummary(cartSnapshot: unknown) {
  const cart = asArray(cartSnapshot);
  const itemCount = cart.reduce<number>((total, item) => {
    const quantity = asNumber(asRecord(item)?.quantity);
    return total + (quantity ?? 0);
  }, 0);
  const itemTitles = cart
    .map((item) => asString(asRecord(item)?.title) ?? asString(asRecord(item)?.itemDetail))
    .filter(Boolean)
    .slice(0, 2) as string[];

  return {
    itemCount,
    itemTitles,
    label:
      itemTitles.length > 0
        ? `${itemTitles.join(', ')}${cart.length > itemTitles.length ? ` +${cart.length - itemTitles.length} more` : ''}`
        : itemCount
          ? `${itemCount} item${itemCount === 1 ? '' : 's'}`
          : null,
  };
}

function getCanonicalOrderSummary(snapshot: CanonicalOrderSnapshot) {
  const itemCount = snapshot.lines.reduce((total, line) => total + line.quantity, 0);
  const itemTitles = snapshot.lines.slice(0, 2).map((line) => line.title);

  return {
    itemCount,
    itemTitles,
    label:
      itemTitles.length > 0
        ? `${itemTitles.join(', ')}${snapshot.lines.length > itemTitles.length ? ` +${snapshot.lines.length - itemTitles.length} more` : ''}`
        : null,
  };
}

function getShippingSummary(
  shippingSnapshot: unknown,
  canonicalDestination?: CanonicalOrderDestination,
) {
  const shipping = asRecord(shippingSnapshot);

  const city = asString(shipping?.shipping_city);
  const state = canonicalDestination
    ? canonicalDestination.region
    : asString(shipping?.shipping_state);
  const country = canonicalDestination
    ? canonicalDestination.countryIso3
    : asString(shipping?.shipping_country);
  const parts = [city, state, country].filter(Boolean);

  return parts.length ? parts.join(', ') : null;
}

function getStepLabel(row: RecoveryLedgerRow) {
  if (row.lastErrorMessage || row.status === 'error') {
    if (row.receiptLink) return 'Receipt ready; order needs review';
    return 'Payment received; order needs review';
  }

  if (row.status === 'payment_saved') return 'Payment received; order confirmation is pending';
  if (row.status === 'receipt_uploaded') return 'Receipt ready; order confirmation is pending';
  if (row.status === 'captured') return 'Payment received; receipt is being prepared';
  return 'Payment received; checkout is still being reviewed';
}

function formatPlacedAt(date: Date) {
  return new Intl.DateTimeFormat('en', {
    dateStyle: 'medium',
    timeStyle: 'short',
  }).format(date);
}

export function mapRecoveryCheckoutSummary(row: RecoveryLedgerRow) {
  let canonicalSnapshot: CanonicalOrderSnapshot | null = null;
  let canonicalEnvelopeInvalid = false;
  try {
    canonicalSnapshot = parseCanonicalOrderSnapshotFromLedger(row).snapshot;
  } catch {
    // A customer can still receive a support reference and actual PayPal capture amount, but
    // corrupt canonical metadata must never revive mutable cart/address values as order truth.
    canonicalEnvelopeInvalid = true;
  }
  const canonicalPaymentChain = reconcileCanonicalPayPalPaymentChain(
    row,
    row.authorizePayload,
    row.capturePayload,
  );
  const cartSummary = canonicalEnvelopeInvalid
    ? { itemCount: 0, itemTitles: [], label: null }
    : canonicalSnapshot
      ? getCanonicalOrderSummary(canonicalSnapshot)
      : getCartSummary(row.cartSnapshot);

  return {
    orderToken: row.orderToken,
    status: row.status,
    statusLabel: getStepLabel(row),
    receiptLink: row.receiptLink,
    receiptFile: row.receiptLink ? row.receiptFile : null,
    djangoPaymentSaveCustomId: row.djangoPaymentSaveCustomId,
    supportReference: row.orderToken,
    shortSupportReference: row.orderToken.slice(0, 8),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    placedAtLabel: formatPlacedAt(row.createdAt),
    // This label describes money PayPal actually captured. The canonical total remains the
    // expected order value and must never be presented as paid when the two disagree.
    paidAmountLabel: getRecoveryCaptureAmountLabel(row.capturePayload),
    itemCount: cartSummary.itemCount,
    itemSummaryLabel: cartSummary.label,
    itemTitles: cartSummary.itemTitles,
    shippingSummaryLabel: canonicalEnvelopeInvalid
      ? null
      : getShippingSummary(row.shippingSnapshot, canonicalSnapshot?.destination),
    message: !canonicalPaymentChain.ok
      ? canonicalPaymentChain.reconciliation.errorCode === 'PAYPAL_REVIEW_ADDRESS_CHANGED'
        ? 'Your payment was received, but the delivery address needs review before preparation can continue.'
        : 'Your payment was received, but its amount requires review before fulfillment.'
      : row.lastErrorMessage || row.status === 'error'
        ? 'Your payment was received, but fulfillment needs review.'
        : 'Your payment was received and is still being processed.',
  };
}
