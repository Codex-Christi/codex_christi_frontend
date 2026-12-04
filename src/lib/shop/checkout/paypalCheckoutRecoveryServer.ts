import 'server-only';
import { OrdersController, type Order } from '@paypal/paypal-server-sdk';
import { getPayPalClient } from '@/lib/paymentClients/paypalClient';
import {
  getConfiguredPayPalPaymentMode,
  getOptionalConfiguredPayPalPaymentMode,
} from '@/lib/paypal/ledgerWebhookConfig';
import { isPayPalLedgerModeAllowed } from '@/lib/paypal/txLedger/processingPolicy';
import { PAYPAL_LEDGER_STATUS } from '@/lib/paypal/txLedger/status';
import type { PayPalCheckoutRecoveryState } from '@/lib/paypal/txLedger/mapLedgerToProcessingState';
import type { CanonicalOrderSnapshot } from '@/lib/paypal/orderSnapshot/types';
import { CheckoutRequestError, PayPalCheckoutRecoveryError } from './serverRequest';
import { requireSavedCheckoutAvailability } from './savedCheckoutAvailability';

const progressedFields = [
  'paypalAuthorizationId',
  'authorizePayload',
  'capturePayload',
  'lastErrorCode',
  'lastErrorMessage',
  'receiptLink',
  'receiptFile',
  'djangoPaymentSaveCustomId',
  'djangoPaymentSaveResponsePayload',
  'merchizeFulfillmentRequestPayload',
  'merchizeFulfillmentResponsePayload',
  'merchizeFulfillmentProcessingId',
  'merchizeProviderOrderId',
  'merchizeProviderOrderCode',
  'fulfillmentAddressOverride',
  'fulfillmentAddressOverrideReason',
  'fulfillmentAddressOverriddenBy',
  'fulfillmentAddressOverriddenAt',
  'processingTriggerSource',
  'processingTriggerDetail',
  'processingTriggeredAt',
  'processingCompletedAt',
  'postProcessingLockId',
  'postProcessingLockedAt',
  'postProcessingLockExpiresAt',
] as const;

type RecoveryOrder = {
  orderToken: string;
  paypalOrderId: string | null;
  paypalPaymentMode?: string | null;
  status: string;
  retryCount: number;
  lastEventType: string | null;
} & Record<(typeof progressedFields)[number], unknown>;

export function isUnprogressedCheckoutPayment(row: RecoveryOrder) {
  return (
    row.status === PAYPAL_LEDGER_STATUS.INTENT_CREATED &&
    row.retryCount === 0 &&
    (!row.lastEventType || row.lastEventType === 'CHECKOUT.ORDER.CREATED') &&
    !progressedFields.some((field) => row[field] != null)
  );
}

export function requirePayPalCheckoutMode(
  savedMode: unknown,
  activeMode = getConfiguredPayPalPaymentMode(),
) {
  if (!isPayPalLedgerModeAllowed(savedMode, activeMode))
    throw new CheckoutRequestError(
      'This payment attempt cannot continue here. Check the existing order status before trying again.',
      409,
      'PAYPAL_PAYMENT_MODE_MISMATCH',
    );
}

function hasHostedApprovalLink(order: Order, orderId: string) {
  return order.links?.some(({ rel, href, method }) => {
    if ((rel !== 'approve' && rel !== 'payer-action') || (method && method !== 'GET')) return false;
    try {
      const url = new URL(href);
      return (
        ['https://www.paypal.com', 'https://www.sandbox.paypal.com'].includes(url.origin) &&
        url.pathname === '/checkoutnow' &&
        url.searchParams.get('token') === orderId
      );
    } catch {
      return false;
    }
  });
}

export function classifyPayPalCheckoutOrder(
  order: Order,
  row: Pick<RecoveryOrder, 'orderToken' | 'paypalOrderId'>,
): PayPalCheckoutRecoveryState {
  const unit = order.purchaseUnits?.[0];
  if (
    !order.id ||
    order.id !== row.paypalOrderId ||
    order.intent !== 'AUTHORIZE' ||
    order.purchaseUnits?.length !== 1 ||
    unit?.customId !== row.orderToken
  )
    return 'uncertain';

  const payments = unit.payments;
  if (
    payments?.authorizations?.length ||
    payments?.captures?.length ||
    payments?.refunds?.length ||
    order.status === 'APPROVED' ||
    order.status === 'COMPLETED' ||
    order.status === 'SAVED'
  )
    return 'progressed';
  if (order.status === 'VOIDED') return 'closed_unpaid';
  if (
    (order.status === 'CREATED' || order.status === 'PAYER_ACTION_REQUIRED') &&
    hasHostedApprovalLink(order, order.id)
  )
    return 'resumable';
  return 'uncertain';
}

/** Fetches provider evidence without changing the order or exposing the approval URL. */
export async function checkPayPalCheckoutRecovery(
  row: RecoveryOrder,
  signal?: AbortSignal,
): Promise<PayPalCheckoutRecoveryState> {
  if (!isUnprogressedCheckoutPayment(row)) return 'progressed';
  if (!row.paypalOrderId || signal?.aborted) return 'uncertain';
  const { paymentMode } = getOptionalConfiguredPayPalPaymentMode();
  if (!paymentMode || !isPayPalLedgerModeAllowed(row.paypalPaymentMode, paymentMode))
    return 'uncertain';
  const timeout = AbortSignal.timeout(7_000);
  const abortSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  try {
    const orders = new OrdersController(getPayPalClient());
    const { result } = await orders.getOrder({ id: row.paypalOrderId }, { abortSignal });
    return abortSignal.aborted ? 'uncertain' : classifyPayPalCheckoutOrder(result, row);
  } catch {
    return 'uncertain';
  }
}

export async function requireResumablePayPalCheckout(
  row: RecoveryOrder,
  snapshot: CanonicalOrderSnapshot | null,
  signal: AbortSignal,
) {
  const state = await checkPayPalCheckoutRecovery(row, signal);
  if (state === 'resumable') return requireSavedCheckoutAvailability(snapshot, signal);
  throw new PayPalCheckoutRecoveryError(state);
}
