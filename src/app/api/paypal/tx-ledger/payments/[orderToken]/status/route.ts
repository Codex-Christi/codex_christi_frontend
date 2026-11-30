import { requireCheckoutAccess } from '@/lib/shop/checkout/serverAccess';
import { checkPayPalCheckoutRecovery } from '@/lib/shop/checkout/paypalCheckoutRecoveryServer';
import { checkoutRequestFailure } from '@/lib/shop/checkout/serverRequest';
import { NextResponse } from 'next/server';
import { getPayPalCaptureCompletion } from '@/lib/paypal/txLedger/captureCompletion';
import { PAYPAL_LEDGER_STATUS } from '@/lib/paypal/txLedger/status';
import { paypalTxLedger } from '@/lib/prisma/shop/paypal/paypalTxLedger';
import { getCanonicalPaymentProjectionState } from '@/lib/paypal/txLedger/canonicalPaymentProjectionState';
import { getCapturedCartPurchase } from '@/lib/cart/purchase';
import { receiptObjectKey, receiptDownloadPath, receiptDownloadFilename } from '@/lib/shop/orderHistory/receiptReference';
import { toHistoryOrder } from '@/lib/shop/orderHistory/model';
import { toCustomerOrderStatus } from '@/lib/shop/checkout/customerOrderStatus';
import { getOriginalCheckoutAvailability } from '@/lib/shop/checkout/originalCheckoutServer';
import { getBuyerAddressCorrectionSetup } from '@/lib/shop/checkout/customerAddressCorrectionServer';
import { readCustomerFulfillmentMilestone } from '@/lib/shop/checkout/readCustomerFulfillmentMilestone';
import { customerPostPurchaseDescriptions } from '@/lib/shop/checkout/customerPostPurchaseStage';
import {
  getCustomerFulfillmentLookup,
  getCustomerPostPurchaseStage,
  getCustomerRecoveryReason,
} from '@/lib/shop/checkout/customerRecoveryCopy';
import {
  CUSTOMER_RECOVERY_GRACE_MS,
  getCustomerRecoveryRequestState,
} from '@/lib/shop/checkout/customerRecoveryRequestServer';

type PageProps = {
  params: Promise<{ orderToken: string }>;
};

const privateHeaders = { 'Cache-Control': 'private, no-store' };

const CUSTOMER_RECOVERY_LEDGER_STATUSES = new Set<string>([
  PAYPAL_LEDGER_STATUS.CAPTURED,
  PAYPAL_LEDGER_STATUS.RECEIPT_UPLOADED,
  PAYPAL_LEDGER_STATUS.PAYMENT_SAVED,
  PAYPAL_LEDGER_STATUS.FULFILLMENT_BLOCKED,
  PAYPAL_LEDGER_STATUS.FULFILLMENT_FAILED,
  PAYPAL_LEDGER_STATUS.FULFILLMENT_ATTENTION_REQUIRED,
  PAYPAL_LEDGER_STATUS.ERROR,
]);

function getPaidAmountLabel(capturePayload: unknown) {
  const completion = getPayPalCaptureCompletion(capturePayload);
  // A field labeled "Paid" must come from completed capture evidence, never an authorization,
  // pending capture, or the expected canonical order total.
  if (!completion.ok || !completion.amount) return null;

  const value = Number(completion.amount.value);
  if (!Number.isFinite(value)) {
    return `${completion.amount.currency} ${completion.amount.value}`;
  }

  try {
    return new Intl.NumberFormat('en', {
      currency: completion.amount.currency,
      style: 'currency',
    }).format(value);
  } catch {
    return `${completion.amount.currency} ${completion.amount.value}`;
  }
}

export async function GET(request: Request, { params }: PageProps) {
  const { orderToken } = await params;
  const verifyPayPal = new URL(request.url).searchParams.get('verifyPayPal') === '1';

  const row = await paypalTxLedger.paypalIntent.findUnique({ where: { orderToken } });
  if (!row) {
    return NextResponse.json({ error: 'Not found' }, { status: 404, headers: privateHeaders });
  }

  let accountOwnsOrder;
  try {
    ({ accountOwnsOrder } = await requireCheckoutAccess(row, verifyPayPal));
  } catch (error) {
    return checkoutRequestFailure(error);
  }

  const paymentState = getCanonicalPaymentProjectionState(row);
  const { captureCompletion, paymentFailure } = paymentState;
  const unresolvedAgeMs = Date.now() - row.updatedAt.getTime();
  const isResolved =
    !paymentFailure &&
    (row.status === PAYPAL_LEDGER_STATUS.COMPLETED ||
      row.status === PAYPAL_LEDGER_STATUS.REFUNDED ||
      Boolean(row.processingCompletedAt));
  const isCustomerProtectionVisible =
    captureCompletion.ok &&
    !isResolved &&
    (Boolean(paymentFailure) ||
      (CUSTOMER_RECOVERY_LEDGER_STATUSES.has(row.status) &&
        unresolvedAgeMs >= CUSTOMER_RECOVERY_GRACE_MS));
  const showDeliveryCheck =
    captureCompletion.ok &&
    !isResolved &&
    !paymentFailure &&
    row.lastErrorCode === 'MERCHIZE_ADDRESS_VALIDATION_PENDING';
  const effectiveStatus = paymentFailure ? PAYPAL_LEDGER_STATUS.ERROR : row.status;
  const receiptLink = receiptObjectKey(row) ? receiptDownloadPath(row.orderToken) : null;
  const recoveryReason = paymentFailure
    ? !captureCompletion.ok
      ? 'Your payment details need review before you can continue. Keep your order reference for support.'
      : paymentFailure.errorCode === 'PAYPAL_REVIEW_ADDRESS_CHANGED'
        ? 'Your payment was received, but the delivery address needs review before we can prepare the order.'
        : 'Your payment was received, but the amount needs review before we can prepare the order.'
    : getCustomerRecoveryReason(effectiveStatus, row.lastErrorCode, Boolean(receiptLink));
  const paypalRecoveryState = verifyPayPal
    ? paymentFailure
      ? 'progressed'
      : await checkPayPalCheckoutRecovery(row, request.signal)
    : undefined;
  const paymentConfirmed = captureCompletion.ok && paymentState.paymentSafeForPostProcessing;
  const lookup = !verifyPayPal ? getCustomerFulfillmentLookup(row, paymentConfirmed) : null;
  const fulfillment = lookup ? await readCustomerFulfillmentMilestone(lookup, accountOwnsOrder) : null;
  const postPurchaseStage =
    fulfillment?.stage ??
    getCustomerPostPurchaseStage({
      status: row.status,
      lastErrorCode: row.lastErrorCode,
      fulfillmentResponse: row.merchizeFulfillmentResponsePayload,
      paymentConfirmed,
      postPaymentComplete: Boolean(row.processingCompletedAt),
    });

  const fulfillmentCanceled = postPurchaseStage === 'fulfillment_canceled';
  const released = ['sent_for_preparation', 'production_started', 'shipped', 'delivered']
    .some((stage) => postPurchaseStage === stage);
  const purchase = paymentConfirmed && !verifyPayPal ? toHistoryOrder(row, paymentState) : null;
  const addressCorrection = !verifyPayPal && !released && !fulfillment?.onHold && !fulfillmentCanceled
    ? getBuyerAddressCorrectionSetup(row, paymentState)?.state
    : null;
  const customerStatus = toCustomerOrderStatus(row, {
    status: effectiveStatus,
    savedCheckoutAvailability:
      accountOwnsOrder && !verifyPayPal ? getOriginalCheckoutAvailability(row) : undefined,
    receiptLink,
    receiptFile: receiptLink ? receiptDownloadFilename(orderToken) : null,
    paidAmountLabel: getPaidAmountLabel(row.capturePayload),
    cartPurchase: getCapturedCartPurchase(row, paymentState),
    customerRecoveryStatus: isCustomerProtectionVisible && !released && !fulfillmentCanceled ? 'paid_unresolved' : null,
    recoveryReason:
      isCustomerProtectionVisible || showDeliveryCheck
        ? fulfillment?.stage
          ? customerPostPurchaseDescriptions[fulfillment.stage]
          : recoveryReason
        : null,
    addressCorrection,
    recoveryRequest: released || fulfillmentCanceled || fulfillment?.onHold || addressCorrection
      ? null
      : getCustomerRecoveryRequestState(row, { payment: paymentState }),
    postPurchaseStage,
    fulfillmentCheckedAt: fulfillment?.checkedAt,
    fulfillmentOnHold: fulfillment?.onHold,
    canViewOrderHistory: accountOwnsOrder && captureCompletion.ok,
    ...(purchase ? {
      orderDetails: {
        purchasedAt: purchase.displayDate,
        shippingAmount: purchase.shippingAmount,
        items: purchase.lines,
        packages: fulfillment?.packages,
      },
    } : {}),
    error: paymentFailure
      ? { message: recoveryReason }
      : row.lastErrorMessage && !fulfillmentCanceled
        ? {
            message:
              'Your payment or order needs review. Please keep your order reference and contact support.',
          }
        : null,
  });
  return NextResponse.json({ ...customerStatus, paypalRecoveryState }, { headers: privateHeaders });
}
