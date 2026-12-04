import type { ShopCheckoutStoreInterface } from '@/stores/shop_stores/checkoutStore';
import type { PayPalCheckoutRecoveryState } from '@/lib/paypal/txLedger/mapLedgerToProcessingState';

export const ORIGINAL_CHECKOUT_REVIEW_REQUIRED = 'ORIGINAL_CHECKOUT_REVIEW_REQUIRED';
export const PAYPAL_CHECKOUT_NOT_RESUMABLE = 'PAYPAL_CHECKOUT_NOT_RESUMABLE';

export type SavedCheckoutAvailability = 'available' | 'incomplete';
export type BlockedPayPalCheckoutState = Exclude<PayPalCheckoutRecoveryState, 'resumable'>;

const recoveryMessages = {
  closed_unpaid: 'PayPal closed this order without a payment. Check your original order status.',
  progressed: 'This payment needs review. Check your original order status before paying again.',
  uncertain: 'We couldn’t confirm this payment’s status with PayPal. Check again before paying.',
} satisfies Record<BlockedPayPalCheckoutState, string>;

export function getPayPalCheckoutRecoveryMessage(state: unknown): string {
  if (state === 'closed_unpaid' || state === 'progressed') return recoveryMessages[state];
  return recoveryMessages.uncertain;
}

/** Display-only projection of one existing, payment-authorized checkout. */
export type OriginalCheckout = {
  orderToken: string;
  paypalOrderId: string;
  reviewKey: string;
  customer: { name: string; email: string };
  deliveryAddress: ShopCheckoutStoreInterface['delivery_address'];
  countryCode: string;
  quote: { currency: string; subtotal: number; shipping: number; total: number };
  lines: {
    id: string;
    title: string;
    image: string | null;
    quantity: number;
    options: string;
    unitAmount: string;
    lineAmount: string;
  }[];
};
