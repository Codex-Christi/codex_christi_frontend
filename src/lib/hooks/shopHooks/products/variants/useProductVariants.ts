'use client';

import { useCallback, useEffect, useState } from 'react';
import { useHasMounted } from '@/lib/hooks/useHasMounted';
import { useCurrencyCookie } from '@/lib/utils/shop/globalFXProductPrice/currencyCookieStore';
import { readCurrencyCookieClient } from '@/lib/utils/shop/globalFXProductPrice/cookies/clientCookie';
import {
  fetchProductOptions,
  ProductOptionsError,
  type ProductOptionsResponse,
} from '@/lib/merchizeStorefront/productOptions';
import type { ProductVariantsInterface } from '@/lib/merchizeStorefront/productTypes';

const EMPTY_VARIANTS: ProductVariantsInterface['data'] = [];
type OptionsState = {
  key: string;
  data?: ProductOptionsResponse;
  error?: Error;
};

type InitialOptionsRequest = {
  marker: HTMLElement;
  productId: string;
  country: string;
  controller: AbortController;
  result: Promise<ProductOptionsResponse>;
  release: () => void;
};

let initialRequest: InitialOptionsRequest | undefined;

// Let the product page start one verified request before hydration, without caching its result.
export function prepareInitialProductOptions() {
  if (typeof window === 'undefined' || process.env.NODE_ENV !== 'production' || initialRequest) {
    return;
  }
  const marker = document.querySelector<HTMLElement>('[data-initial-product-options]');
  const productId = marker?.dataset.initialProductOptions;
  if (!marker || !productId) return;
  const productPath = '/product/' + encodeURIComponent(productId);
  const pathname = window.location.pathname.replace(/\/$/, '');
  if (pathname !== productPath && pathname !== '/shop' + productPath) return;
  const cookie = readCurrencyCookieClient();
  if (!cookie || cookie.updatedAt <= 0) return;

  const controller = new AbortController();
  const release = () => {
    window.clearTimeout(deadline);
    window.removeEventListener('pagehide', discard);
    initialRequest = undefined;
  };
  const discard = () => {
    release();
    controller.abort();
  };
  const deadline = window.setTimeout(discard, 3_000);
  window.addEventListener('pagehide', discard, { once: true });
  const result = fetchProductOptions(productId, cookie.iso3, controller.signal);
  void result.catch(() => {});
  initialRequest = { marker, productId, country: cookie.iso3, controller, result, release };
}

function takeInitialProductOptions(productId: string, country: string) {
  const request = initialRequest;
  if (!request) return;
  request.release();
  if (request.marker.isConnected && request.productId === productId && request.country === country) {
    return request;
  }
  request.controller.abort();
}

export function useProductVariants(
  productId: string,
  shouldFetch: boolean,
  { reuseInitialPageRequest = false }: { reuseInitialPageRequest?: boolean } = {},
) {
  const hasMounted = useHasMounted();
  const country = useCurrencyCookie((state) => state.iso3) || 'USA';
  const [retrySequence, setRetrySequence] = useState(0);
  const [response, setResponse] = useState<OptionsState | null>(null);
  const requestKey = `${productId}:${country}:${retrySequence}`;
  const enabled = shouldFetch && Boolean(productId);
  // Never expose a previous country's options, even before the next effect runs.
  const current = enabled && response?.key === requestKey ? response : null;
  const retry = useCallback(() => setRetrySequence((sequence) => sequence + 1), []);

  useEffect(() => {
    // The hydration render still sees the server's default country.
    if (!enabled || !hasMounted) return;
    const initial =
      reuseInitialPageRequest && retrySequence === 0
        ? takeInitialProductOptions(productId, country)
        : undefined;
    const controller = initial?.controller ?? new AbortController();
    let retryTimeoutId: ReturnType<typeof setTimeout> | undefined;

    async function load(attempt = 0) {
      try {
        const data = await (attempt === 0 && initial
          ? initial.result
          : fetchProductOptions(productId, country, controller.signal));
        if (!controller.signal.aborted) setResponse({ key: requestKey, data });
      } catch (error) {
        if (controller.signal.aborted) return;
        if (attempt === 0 && (!(error instanceof ProductOptionsError) || error.retryable)) {
          retryTimeoutId = setTimeout(() => void load(1), 5_000);
          return;
        }
        setResponse({
          key: requestKey,
          error: error instanceof Error ? error : new Error('Unable to load product options.'),
        });
      }
    }

    void load();
    return () => {
      controller.abort();
      if (retryTimeoutId !== undefined) clearTimeout(retryTimeoutId);
    };
  }, [enabled, hasMounted, productId, country, requestKey, retrySequence, reuseInitialPageRequest]);

  return {
    data: current?.data,
    error: current?.error,
    isLoading: enabled && !current,
    variants: current?.data?.data ?? EMPTY_VARIANTS,
    country,
    countryName: current?.data?.countryName ?? country,
    unavailabilityReason: current?.data?.unavailabilityReason ?? null,
    retry,
  };
}
