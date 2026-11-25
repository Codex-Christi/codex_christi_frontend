'use client';

import { createContext, useCallback, useEffect, useRef, useState } from 'react';
import {
  checkoutAuthenticationScope,
  originalCheckoutScope,
} from '@/lib/hooks/shopHooks/checkout/originalCheckout';
import {
  isCurrentCheckoutAttempt,
  usePayPalIntentStore,
  type CheckoutAttempt,
} from '@/stores/shop_stores/checkoutStore/paypalIntentStore';

export const CheckoutRecoveryFocusContext = createContext<(attempt: CheckoutAttempt) => void>(
  () => {},
);

type CancellationFocus = { attempt: CheckoutAttempt; checkoutScope: string };

function isCurrentCancellation(request: CancellationFocus) {
  const state = usePayPalIntentStore.getState();
  return (
    originalCheckoutScope() === request.checkoutScope &&
    isCurrentCheckoutAttempt(request.attempt) &&
    Boolean(request.attempt.orderToken) &&
    state.checkoutAttempt?.orderToken === request.attempt.orderToken &&
    state.activeCheckout?.orderToken === request.attempt.orderToken &&
    state.activeCheckout?.stage === 'paypal_cancelled'
  );
}

export function useCheckoutRecoveryFocus(scope: string) {
  const statusButtonRef = useRef<HTMLButtonElement>(null);
  const [request, setRequest] = useState<CancellationFocus | null>(null);
  const authenticationScope = checkoutAuthenticationScope();
  const requestStatusFocus = useCallback(
    (attempt: CheckoutAttempt) => {
      if (checkoutAuthenticationScope() !== authenticationScope) return;
      const cancellation = { attempt: { ...attempt }, checkoutScope: originalCheckoutScope() };
      if (isCurrentCancellation(cancellation)) setRequest(cancellation);
    },
    [authenticationScope],
  );

  useEffect(() => {
    if (!request || !isCurrentCancellation(request)) return;
    let frame = 0;
    let finished = false;
    const focusStatus = () => {
      if (finished || !document.hasFocus()) return;
      const target = statusButtonRef.current;
      if (target?.isConnected && !target.disabled && isCurrentCancellation(request)) {
        target.focus();
      }
      finished = true;
      window.removeEventListener('focus', scheduleFocus);
    };
    const scheduleFocus = () => {
      if (finished) return;
      window.cancelAnimationFrame(frame);
      frame = window.requestAnimationFrame(focusStatus);
    };
    // Wait for the provider controls to unmount and the merchant window to regain focus.
    window.addEventListener('focus', scheduleFocus);
    scheduleFocus();
    return () => {
      finished = true;
      window.cancelAnimationFrame(frame);
      window.removeEventListener('focus', scheduleFocus);
    };
  }, [request, scope]);

  return { statusButtonRef, requestStatusFocus };
}
