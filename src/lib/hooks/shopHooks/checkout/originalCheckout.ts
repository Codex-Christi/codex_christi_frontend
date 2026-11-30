import useAuthStore from '@/stores/authStore';
import { getAuthGeneration } from '@/lib/auth/session-generation';
import {
  captureCheckoutAttempt,
  isCurrentCheckoutAttempt,
  restoreCheckoutAttempt,
  usePayPalIntentStore,
  type ActivePayPalCheckoutStage,
  type CheckoutAttempt,
} from '@/stores/shop_stores/checkoutStore/paypalIntentStore';
import {
  getPayPalCheckoutRecoveryMessage,
  ORIGINAL_CHECKOUT_REVIEW_REQUIRED,
  PAYPAL_CHECKOUT_NOT_RESUMABLE,
  type OriginalCheckout,
} from '@/lib/shop/checkout/originalCheckout';
import { boundedCheckoutRequest } from './boundedCheckoutRequest';
import { claimCurrentCheckout } from './claimCurrentCheckout';
import { readCheckoutStatus } from './readCheckoutStatus';

const REVIEW_LOAD_FAILED = 'We couldn’t load your purchase review. Please try again.';

export const canReopenCheckoutPayment = (stage?: ActivePayPalCheckoutStage) =>
  !stage || ['paypal_order_created', 'paypal_window_opened', 'paypal_cancelled'].includes(stage);

export function checkoutAuthenticationScope() {
  const auth = useAuthStore.getState();
  return `${getAuthGeneration()}:${auth.isAuthenticated ? auth.accountOwnerId : 'guest'}`;
}

export function originalCheckoutScope() {
  return `${checkoutAuthenticationScope()}:${captureCheckoutAttempt()?.attemptId ?? ''}`;
}

function isOriginalCheckout(value: unknown): value is OriginalCheckout {
  if (!value || typeof value !== 'object') return false;
  const checkout = value as OriginalCheckout;
  return Boolean(
    typeof checkout.orderToken === 'string' &&
    checkout.orderToken.length > 0 &&
    typeof checkout.paypalOrderId === 'string' &&
    checkout.paypalOrderId.length > 0 &&
    typeof checkout.reviewKey === 'string' &&
    checkout.reviewKey &&
    typeof checkout.customer?.name === 'string' &&
    typeof checkout.customer.email === 'string' &&
    checkout.deliveryAddress &&
    [
      'shipping_address_line_1',
      'shipping_city',
      'shipping_state',
      'shipping_country',
      'zip_code',
    ].every(
      (key) =>
        typeof checkout.deliveryAddress[key as keyof OriginalCheckout['deliveryAddress']] ===
        'string',
    ) &&
    typeof checkout.countryCode === 'string' &&
    /^[A-Z]{2}$/u.test(checkout.countryCode) &&
    typeof checkout.quote?.currency === 'string' &&
    /^[A-Z]{3}$/u.test(checkout.quote.currency) &&
    [checkout.quote.subtotal, checkout.quote.shipping, checkout.quote.total].every(
      (amount) => typeof amount === 'number' && Number.isFinite(amount) && amount >= 0,
    ) &&
    Array.isArray(checkout.lines) &&
    checkout.lines.length > 0 &&
    checkout.lines.every(
      (line) =>
        line !== null &&
        typeof line === 'object' &&
        typeof line.id === 'string' &&
        typeof line.title === 'string' &&
        (line.image === null || typeof line.image === 'string') &&
        typeof line.options === 'string' &&
        Number.isSafeInteger(line.quantity) &&
        line.quantity > 0 &&
        typeof line.unitAmount === 'string' &&
        typeof line.lineAmount === 'string' &&
        /^\d+(?:\.\d+)?$/u.test(line.unitAmount) &&
        /^\d+(?:\.\d+)?$/u.test(line.lineAmount),
    ),
  );
}

/** Restore only an owned, still-unpaid purchase; never create or approve a payment. */
export async function restoreOriginalCheckout(
  orderToken: string,
  options: { request?: typeof fetch; timeoutMs?: number } = {},
): Promise<OriginalCheckout> {
  const owner = useAuthStore.getState();
  if (!owner.isAuthenticated || !owner.accountOwnerId)
    throw new Error('Sign in to the account that owns this checkout to continue.');
  const scope = checkoutAuthenticationScope();
  const expected = captureCheckoutAttempt();
  const assertCurrent = () => {
    const state = usePayPalIntentStore.getState();
    if (
      checkoutAuthenticationScope() !== scope ||
      (state.checkoutAttempt?.attemptId ?? null) !== (expected?.attemptId ?? null) ||
      (state.checkoutAttempt && !state.checkoutAttempt.orderToken) ||
      (state.checkoutAttempt?.orderToken && state.checkoutAttempt.orderToken !== orderToken) ||
      (state.orderToken && state.orderToken !== orderToken) ||
      (state.activeCheckout &&
        (state.activeCheckout.orderToken !== orderToken ||
          !canReopenCheckoutPayment(state.activeCheckout.stage)))
    )
      throw new Error('This checkout changed. Reopen its order status.');
  };
  assertCurrent();
  const { data: status, status: statusCode } = await readCheckoutStatus(orderToken, {
    ...options,
    verifyPayPal: true,
  }).catch(() => {
    assertCurrent();
    throw new Error(getPayPalCheckoutRecoveryMessage('uncertain'));
  });
  assertCurrent();
  if (statusCode === 401 || statusCode === 403)
    throw new Error('Sign in to the account that owns this checkout to continue.');
  if (!status) throw new Error(getPayPalCheckoutRecoveryMessage('uncertain'));
  if (
    status.status !== 'intent_created' ||
    status.paymentProgressed === true ||
    status.cartPurchase ||
    status.paidAmountLabel
  )
    throw new Error(getPayPalCheckoutRecoveryMessage('progressed'));
  if (status.paymentProgressed !== false)
    throw new Error(getPayPalCheckoutRecoveryMessage('uncertain'));
  if (status.paypalRecoveryState !== 'resumable')
    throw new Error(getPayPalCheckoutRecoveryMessage(status.paypalRecoveryState));
  const result = await boundedCheckoutRequest(async (signal) => {
    const response = await (options.request ?? fetch)(
      `/next-api/shop/checkout/${encodeURIComponent(orderToken)}/resume?restore=1`,
      { cache: 'no-store', signal },
    );
    if (response.status === 403)
      throw new Error('Sign in to the account that owns this checkout to continue.');
    if (response.status === 409) {
      const failure = (await response.json().catch(() => null)) as { code?: string } | null;
      if (failure?.code === ORIGINAL_CHECKOUT_REVIEW_REQUIRED)
        throw new Error(
          'This saved checkout can’t be reopened. Check your order status before trying another payment.',
        );
    }
    if (!response.ok) throw new Error(REVIEW_LOAD_FAILED);
    return (await response.json()) as { checkout?: unknown };
  }, options.timeoutMs);
  assertCurrent();
  const checkout = result.checkout;
  if (
    !isOriginalCheckout(checkout) ||
    checkout.orderToken !== orderToken ||
    !restoreCheckoutAttempt(checkout, expected)
  )
    throw new Error('The original purchase could not be confirmed. Open its order status.');
  return checkout;
}

/** Read the bound purchase independently of the live cart, quote, and delivery draft. */
export async function loadOriginalCheckout(
  attempt: CheckoutAttempt,
  { request = fetch, timeoutMs }: { request?: typeof fetch; timeoutMs?: number } = {},
): Promise<OriginalCheckout> {
  const scope = originalCheckoutScope();
  const current = () => {
    const stored = captureCheckoutAttempt();
    return (
      isCurrentCheckoutAttempt(attempt) &&
      originalCheckoutScope() === scope &&
      stored?.orderToken === attempt.orderToken &&
      stored?.paypalOrderId === attempt.paypalOrderId
    );
  };
  const assertCurrent = () => {
    if (!current()) throw new Error('This checkout changed. Reopen its order status.');
    if (!canReopenCheckoutPayment(usePayPalIntentStore.getState().activeCheckout?.stage))
      throw new Error('This payment already needs checking. Open its order status before paying.');
  };
  assertCurrent();
  if (!attempt.orderToken || !attempt.paypalOrderId)
    throw new Error('Reopen the original checkout using its order reference.');
  if (
    useAuthStore.getState().isAuthenticated &&
    !(await claimCurrentCheckout(request, { timeoutMs }))
  )
    throw new Error('We couldn’t link this checkout yet. Check your connection and try again.');
  assertCurrent();
  const result = await boundedCheckoutRequest(async (signal) => {
    const response = await request(
      `/next-api/shop/checkout/${encodeURIComponent(attempt.orderToken!)}/resume`,
      { cache: 'no-store', signal },
    );
    return {
      ok: response.ok,
      status: response.status,
      body: response.ok ? ((await response.json()) as { checkout?: unknown }) : null,
    };
  }, timeoutMs).catch(() => {
    assertCurrent();
    throw new Error(REVIEW_LOAD_FAILED);
  });
  assertCurrent();
  if (!result.ok) {
    if (result.status === 401 || result.status === 403)
      throw new Error('Sign in or verify your email to reopen this checkout.');
    const retryable = result.status === 408 || result.status === 429 || result.status >= 500;
    throw new Error(
      retryable
        ? REVIEW_LOAD_FAILED
        : 'This checkout needs a status check before payment can continue.',
    );
  }
  const checkout = result.body?.checkout;
  if (
    !isOriginalCheckout(checkout) ||
    checkout.orderToken !== attempt.orderToken ||
    checkout.paypalOrderId !== attempt.paypalOrderId
  )
    throw new Error('The original purchase could not be confirmed. Open its order status.');
  return checkout;
}

/** Recheck the saved purchase immediately before returning its existing provider order. */
export async function resumeOriginalPayPalOrder(
  reviewed: OriginalCheckout,
  attempt: CheckoutAttempt,
  options?: Parameters<typeof loadOriginalCheckout>[1],
) {
  const scope = originalCheckoutScope();
  const current = await loadOriginalCheckout(attempt, options);
  if (current.reviewKey !== reviewed.reviewKey)
    throw new Error('The saved purchase changed. Reopen it and review the details again.');
  const isCurrent = () =>
    originalCheckoutScope() === scope &&
    isCurrentCheckoutAttempt(attempt) &&
    canReopenCheckoutPayment(usePayPalIntentStore.getState().activeCheckout?.stage);
  if (!isCurrent()) throw new Error('This checkout changed. Reopen its order status.');
  const confirmed = await boundedCheckoutRequest(async (signal) => {
    const response = await (options?.request ?? fetch)(
      `/next-api/shop/checkout/${encodeURIComponent(current.orderToken)}/resume`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ acknowledged: true, reviewKey: reviewed.reviewKey }),
        signal,
      },
    );
    if (!response.ok) {
      const failure = (await response.json().catch(() => null)) as {
        code?: string;
        paypalRecoveryState?: unknown;
      } | null;
      if (failure?.code === PAYPAL_CHECKOUT_NOT_RESUMABLE)
        throw new Error(getPayPalCheckoutRecoveryMessage(failure.paypalRecoveryState));
      throw new Error('We couldn’t save your review. Reopen the purchase and try again.');
    }
    return (await response.json()) as {
      ok?: boolean;
      reviewKey?: string;
      paypalOrderId?: string;
    };
  }, options?.timeoutMs);
  if (
    !isCurrent() ||
    confirmed.ok !== true ||
    confirmed.reviewKey !== reviewed.reviewKey ||
    confirmed.paypalOrderId !== current.paypalOrderId
  )
    throw new Error('This checkout changed. Reopen it and review the details again.');
  return current.paypalOrderId;
}
