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
    const isPageFocusLost = () => {
      const active = document.activeElement;
      return (
        !active ||
        active === document.body ||
        active === document.documentElement ||
        !active.isConnected
      );
    };
    const release = () => {
      cleanup();
      setRequest((current) => (current === request ? null : current));
    };
    const focusStatus = () => {
      if (finished) return false;
      if (!isCurrentCancellation(request)) {
        release();
        return false;
      }
      if (document.visibilityState === 'hidden') return false;
      const target = statusButtonRef.current;
      if (!target?.isConnected || target.disabled) return false;
      if (document.activeElement === target) return true;
      // The provider can still own focus while its frame is being removed.
      if (document.activeElement?.tagName === 'IFRAME') return false;
      if (!isPageFocusLost()) {
        release();
        return false;
      }
      target.focus();
      return document.activeElement === target;
    };
    const scheduleFocus = () => {
      if (finished || frame) return;
      frame = window.requestAnimationFrame(() => {
        frame = 0;
        focusStatus();
      });
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (['Shift', 'Control', 'Alt', 'Meta'].includes(event.key)) return;
      if (event.key === 'Tab' && isPageFocusLost() && focusStatus()) event.preventDefault();
      release();
    };
    const onFocusIn = () => {
      if (
        document.activeElement !== statusButtonRef.current &&
        document.activeElement?.tagName !== 'IFRAME' &&
        !isPageFocusLost()
      ) {
        release();
      } else {
        scheduleFocus();
      }
    };
    const observer = new window.MutationObserver(scheduleFocus);
    const cleanup = () => {
      finished = true;
      window.cancelAnimationFrame(frame);
      observer.disconnect();
      window.removeEventListener('focus', scheduleFocus);
      document.removeEventListener('visibilitychange', scheduleFocus);
      document.removeEventListener('focusout', scheduleFocus);
      document.removeEventListener('focusin', onFocusIn);
      document.removeEventListener('keydown', onKeyDown, true);
      document.removeEventListener('pointerdown', release, true);
    };
    // SDK cleanup can remove focus again after the first successful restoration.
    // Stay ready until the customer deliberately continues, without moving window focus.
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['disabled'],
    });
    window.addEventListener('focus', scheduleFocus);
    document.addEventListener('visibilitychange', scheduleFocus);
    document.addEventListener('focusout', scheduleFocus);
    document.addEventListener('focusin', onFocusIn);
    document.addEventListener('keydown', onKeyDown, true);
    document.addEventListener('pointerdown', release, true);
    scheduleFocus();
    return cleanup;
  }, [request, scope]);

  return { statusButtonRef, requestStatusFocus };
}
