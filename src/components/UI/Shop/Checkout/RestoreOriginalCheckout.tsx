'use client';

import { useEffect, useRef, useState } from 'react';
import { useShopRouter } from '@/lib/hooks/useShopRouter';
import {
  checkoutAuthenticationScope,
  restoreOriginalCheckout,
} from '@/lib/hooks/shopHooks/checkout/originalCheckout';
import {
  flushCheckoutStorage,
  getCheckoutStorageIssues,
} from '@/stores/shop_stores/checkoutStore/storage';

function restorationErrorMessage(failure: unknown) {
  if (!(failure instanceof Error) || !failure.message.trim())
    return 'We couldn’t reopen this checkout. Please try again.';
  if (
    /^(?:failed to fetch|fetch failed|load failed|network request failed|networkerror when attempting to fetch resource)\.?$/iu.test(
      failure.message.trim(),
    )
  )
    return 'We couldn’t reopen this checkout. Check your connection and try again.';
  return failure.message;
}

export default function RestoreOriginalCheckout({ orderToken }: { orderToken: string }) {
  const { push } = useShopRouter();
  const inFlight = useRef(false);
  const sequence = useRef(0);
  useEffect(
    () => () => {
      sequence.current += 1;
    },
    [],
  );
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const restore = async () => {
    if (inFlight.current) return;
    inFlight.current = true;
    const request = ++sequence.current;
    const scope = checkoutAuthenticationScope();
    const current = () => sequence.current === request && checkoutAuthenticationScope() === scope;
    setPending(true);
    setError(null);
    try {
      await restoreOriginalCheckout(orderToken);
      if (!current()) return;
      try {
        await flushCheckoutStorage();
      } catch (failure) {
        const reported =
          failure instanceof Error &&
          getCheckoutStorageIssues().some(
            (issue) => issue.severity === 'error' && issue.message === failure.message,
          );
        if (current() && !reported)
          setError(
            'We couldn’t save this checkout on this device. Keep this page open and try again.',
          );
        return;
      }
      if (current()) push(`/shop/checkout?resume=${encodeURIComponent(orderToken)}`);
    } catch (failure) {
      if (current()) setError(restorationErrorMessage(failure));
    } finally {
      inFlight.current = false;
      if (current()) setPending(false);
    }
  };
  return (
    <div className='min-w-0 space-y-2'>
      <p className='text-sm leading-6 text-white/75'>
        Continue with the saved items, delivery details, and total for this order.
      </p>
      <button
        type='button'
        onClick={() => void restore()}
        aria-disabled={pending}
        aria-busy={pending}
        className='inline-flex min-h-11 w-full items-center justify-center rounded-lg border border-white/50 px-3 py-2 text-sm font-semibold hover:bg-white/5 focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-white aria-disabled:cursor-wait aria-disabled:opacity-60'
      >
        {pending ? 'Opening saved checkout…' : 'Continue this checkout'}
      </button>
      {error && (
        <p role='alert' className='text-sm leading-6 text-amber-100'>
          {error}
        </p>
      )}
    </div>
  );
}
