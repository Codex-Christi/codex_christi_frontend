'use client';

import Link from 'next/link';
import { createContext, useContext, useMemo, type ReactNode } from 'react';
import { useHasMounted } from '@/lib/hooks/useHasMounted';
import { isShopSiteHostname } from '@/lib/siteBaseUrls';
import { useCurrencyCookie } from '@/lib/utils/shop/globalFXProductPrice/currencyCookieStore';

const ProductPathPrefix = createContext('/shop/product/');
const CategoryPriceFormatter = createContext<(usdAmount: number) => string>(
  (usdAmount) => `$ ${usdAmount.toFixed(2)}`,
);

export function CategoryGridPresentation({ children }: { children: ReactNode }) {
  const hasMounted = useHasMounted();
  const prefix = useMemo(() => {
    if (!hasMounted) return '/shop/product/';
    const hostname = window.location.hostname;
    return hostname !== 'localhost' && isShopSiteHostname(hostname) ? '/product/' : '/shop/product/';
  }, [hasMounted]);
  const fx = useCurrencyCookie((state) => state.fx);
  const convertUSDCents = useCurrencyCookie((state) => state.convertUSDCents);
  const currency = fx ? fx.currency : 'USD';
  const formatter = useMemo(() => {
    try {
      return currency ? new Intl.NumberFormat(undefined, { style: 'currency', currency }) : null;
    } catch {
      return null;
    }
  }, [currency]);

  const formatPrice = useMemo(
    () => (usdAmount: number) => {
      const baseCents = Math.round(usdAmount * 100);
      const amount = (fx ? convertUSDCents(baseCents) : baseCents) / 100;
      return formatter
        ? formatter.format(amount)
        : `${fx?.currency_symbol || '$'} ${amount.toFixed(2)}`;
    },
    [formatter, fx, convertUSDCents],
  );

  // Separate contexts so an FX update doesn't rerender all the product links.
  return (
    <ProductPathPrefix.Provider value={prefix}>
      <CategoryPriceFormatter.Provider value={formatPrice}>
        {children}
      </CategoryPriceFormatter.Provider>
    </ProductPathPrefix.Provider>
  );
}

export function CategoryProductLink({
  productId,
  label,
  className,
}: {
  productId: string;
  label: string;
  className: string;
}) {
  const prefix = useContext(ProductPathPrefix);
  return <Link href={prefix + productId} aria-label={label} className={className} />;
}

export function CategoryProductPrice({ usdAmount }: { usdAmount: number }) {
  const formatPrice = useContext(CategoryPriceFormatter);
  return <span suppressHydrationWarning>{formatPrice(usdAmount)}</span>;
}
