'use client';

import { useEffect, useRef } from 'react';
import { usePathname } from 'next/navigation';
import useAuthStore from '@/stores/authStore';
import { connectCartLifecycle, type CartSyncPage } from '@/stores/shop_stores/cartStore';
import type { CartOwner } from '@/lib/cart/types';
import { isShopSiteHostname } from '@/lib/siteBaseUrls';

export default function CartProvider({ active = true }: { active?: boolean }) {
  const pathname = usePathname();
  const page = useRef<CartSyncPage>('outside-shop');
  const lifecycle = useRef<ReturnType<typeof connectCartLifecycle> | null>(null);

  useEffect(() => {
    const path = pathname.replace(/\/$/, '');
    const shopPath = isShopSiteHostname(window.location.hostname) && !path.startsWith('/shop/')
      ? `/shop${path}`
      : path;
    page.current = !active
      ? 'outside-shop'
      : shopPath === '/shop/cart'
        ? 'cart'
        : shopPath === '/shop/checkout' || shopPath.startsWith('/shop/checkout/')
          ? 'checkout'
          : 'browse';
    lifecycle.current?.setPage(page.current);
  }, [active, pathname]);

  useEffect(() => {
    const connection = connectCartLifecycle(
      () => {
        const { status, userSessionInfo } = useAuthStore.getState();
        const authenticated = status === 'authenticated' && Boolean(userSessionInfo?.user_id);
        const owner: CartOwner | null = authenticated
          ? `user:${userSessionInfo!.user_id}`
          : status === 'anonymous'
            ? 'guest'
            : null;
        return { owner, authenticated: authenticated && active };
      },
      (listener) => useAuthStore.subscribe(listener),
      page.current,
    );
    lifecycle.current = connection;
    return () => {
      lifecycle.current = null;
      connection.dispose();
    };
  }, [active]);
  return null;
}
