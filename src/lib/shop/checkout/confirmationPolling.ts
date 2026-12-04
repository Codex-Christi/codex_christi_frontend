import type { PayPalTxPaymentStatusResponse } from '@/lib/paypal/txLedger/mapLedgerToProcessingState';

type ConfirmationPollingPhase = 'payment' | 'recovery' | 'fulfillment';
type ConfirmationPollingPlan = {
  phase: ConfirmationPollingPhase;
  delay: number;
  limit: number;
} | null;

/** Each stage keeps its allowance for this order view, including after manual checks. */
export function createConfirmationPollingAllowance() {
  const reads = new Map<ConfirmationPollingPhase, number>();
  const canRead = (plan: ConfirmationPollingPlan) =>
    Boolean(plan && (reads.get(plan.phase) ?? 0) < plan.limit);
  return {
    canRead,
    takeRead(plan: ConfirmationPollingPlan) {
      if (!plan || !canRead(plan)) return false;
      reads.set(plan.phase, (reads.get(plan.phase) ?? 0) + 1);
      return true;
    },
  };
}

export function confirmationPollingPlan(
  order: PayPalTxPaymentStatusResponse & { recoveryRequest?: unknown },
  flowStatus: 'idle' | 'processing' | 'completed' | 'error',
): ConfirmationPollingPlan {
  if (
    order.status === 'refunded' ||
    (order.postPurchaseStage === 'delivered' && !order.fulfillmentOnHold)
  )
    return null;
  if (order.recoveryRequest === 'queued' || order.recoveryRequest === 'processing')
    return { phase: 'recovery', delay: 15_000, limit: 8 };
  if (
    order.fulfillmentOnHold ||
    order.postPurchaseStage ||
    flowStatus === 'completed' ||
    order.paidAmountLabel
  )
    return { phase: 'fulfillment', delay: 30_000, limit: 20 };
  if (flowStatus === 'error') return null;
  return { phase: 'payment', delay: 5000, limit: 24 };
}
