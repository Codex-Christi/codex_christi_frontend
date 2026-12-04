'use client';

import { Button } from '@/components/UI/primitives/button';
import useAuthStore from '@/stores/authStore';
import { useCallback, useEffect, useMemo } from 'react';
import successToast from '@/lib/success-toast';
import errorToast from '@/lib/error-toast';
import { useParams } from 'next/navigation';
import { useWishlist } from '@/stores/shop_stores/use-wishlist';
import { useHasMounted } from '@/lib/hooks/useHasMounted';

type IdleWindow = Window & {
  requestIdleCallback?: (callback: () => void, options?: { timeout?: number }) => number;
  cancelIdleCallback?: (handle: number) => void;
};

export default function ActionButtons({ productTitle }: { productTitle: string }) {
  const { id } = useParams();
  const productId = typeof id === 'string' ? id : null;

  const addWishlistItem = useWishlist((state) => state.addWishlistItem);
  const removeWishlistItem = useWishlist((state) => state.removeWishlistItem);
  const getWishlist = useWishlist((state) => state.getWishlist);
  const isSaved = useWishlist((state) =>
    Boolean(productId && state.wishlist?.data.some((item) => item.productId === productId)),
  );
  const wishlistPending = useWishlist((state) =>
    Boolean(productId && state.pendingProductIds.includes(productId)),
  );
  const hasMounted = useHasMounted();

  // Hooks
  const isAuthenticated = useAuthStore((s) => s.isAuthenticated);
  const currentUrl = hasMounted ? window.location.href : '';

  // Vars
  const shareData = useMemo(() => {
    return {
      title: `${productTitle} | Codex Christi Shop`,
      text: `Check out this amazing merch from Codex Christi`,
      url: currentUrl,
    };
  }, [currentUrl, productTitle]);

  // Funcs
  const shareContent = useCallback(async () => {
    if (navigator.share) {
      try {
        await navigator.share(shareData);
        successToast({ message: 'Content shared successfully!' });
      } catch (error) {
        console.error('Error sharing content:', error);
        errorToast({ message: `Error sharing content: ${error}` });
      }
    } else {
      errorToast({ message: 'Web Share API not supported in this browser.' });
      // Provide a fallback, e.g., copy to clipboard
      if (currentUrl && !(currentUrl.includes('localhost') || currentUrl.includes('192.168'))) {
        await navigator.clipboard.writeText(shareData.url);
        successToast({ message: 'URL copied to clipboard!' });
      }
    }
  }, [currentUrl, shareData]);

  useEffect(() => {
    if (!isAuthenticated) return;

    const idleWindow = window as IdleWindow;
    if (idleWindow.requestIdleCallback) {
      const idleId = idleWindow.requestIdleCallback(() => void getWishlist(), { timeout: 2500 });
      return () => idleWindow.cancelIdleCallback?.(idleId);
    }

    const timeoutId = window.setTimeout(() => void getWishlist(), 900);
    return () => window.clearTimeout(timeoutId);
  }, [getWishlist, isAuthenticated]);

  return (
    <div className='grid min-w-[30px] grid-cols-3 gap-6 sm:grid-cols-1 sm:gap-8'>
      {/* Favorite Button */}
      {isAuthenticated && (
        <Button
          name={isSaved ? 'Remove from wishlist' : 'Add to wishlist'}
          aria-label={isSaved ? 'Remove from wishlist' : 'Add to wishlist'}
          aria-pressed={isSaved}
          aria-busy={wishlistPending}
          disabled={!productId || wishlistPending}
          type='button'
          className='h-10 w-[30px] p-0 bg-transparent'
          onClick={async () => {
            if (!productId) return;
            if (isSaved) {
              await removeWishlistItem(productId);
            } else {
              await addWishlistItem(productId);
            }
          }}
        >
          <svg
            width='30'
            height='26'
            viewBox='0 0 30 26'
            fill={isSaved ? 'white' : 'none'}
            aria-hidden='true'
          >
            <path
              d='M15.8468 24.41C15.4671 24.7464 14.8958 24.7453 14.5175 24.4075L13.2477 23.2736C6.38099 17.1657 1.84766 13.1373 1.84766 8.19346C1.84766 4.16512 5.07432 1 9.18099 1C11.1006 1 12.9564 1.72531 14.363 2.92401C14.8259 3.31848 15.5361 3.31848 15.999 2.92402C17.4056 1.72531 19.2614 1 21.181 1C25.2877 1 28.5143 4.16512 28.5143 8.19346C28.5143 13.1373 23.981 17.1657 17.1143 23.2866L15.8468 24.41Z'
              stroke='white'
              strokeWidth='2'
              strokeLinecap='round'
              strokeLinejoin='round'
            />
          </svg>
        </Button>
      )}

      {/* Share button */}
      <Button
        onClick={shareContent}
        name='Share Product button'
        aria-label='Share this product'
        className='h-10 w-[30px] p-0 bg-transparent'
      >
        <svg width='22' height='26' viewBox='0 0 22 26' fill='none'>
          <path
            fillRule='evenodd'
            clipRule='evenodd'
            d='M20.6682 21.9967C20.6147 20.4055 19.295 19.1537 17.7084 19.1896C16.1218 19.2253 14.8593 20.5351 14.8771 22.1271C14.8951 23.7189 16.1866 25.0001 17.7735 25.0001C19.3993 24.9717 20.6949 23.6276 20.6682 21.9967Z'
            stroke='white'
            strokeWidth='2'
            strokeLinecap='round'
            strokeLinejoin='round'
          />
          <path
            fillRule='evenodd'
            clipRule='evenodd'
            d='M10.5341 12.9862C10.574 15.4334 8.62967 17.45 6.19032 17.4913C3.75163 17.4491 1.80825 15.4327 1.84826 12.9862C1.80825 10.5399 3.75163 8.52351 6.19032 8.4812C8.62967 8.52256 10.574 10.5392 10.5341 12.9862Z'
            stroke='white'
            strokeWidth='2'
            strokeLinecap='round'
            strokeLinejoin='round'
          />
          <path
            fillRule='evenodd'
            clipRule='evenodd'
            d='M19.2197 3.97618C19.2452 5.03077 18.6989 6.01641 17.7925 6.55124C16.8862 7.08607 15.762 7.08607 14.8556 6.55124C13.9492 6.01641 13.4029 5.03077 13.4286 3.97618C13.4029 2.92159 13.9492 1.93597 14.8556 1.40112C15.762 0.866293 16.8862 0.866293 17.7925 1.40112C18.6989 1.93597 19.2452 2.92159 19.2197 3.97618Z'
            stroke='white'
            strokeWidth='2'
            strokeLinecap='round'
            strokeLinejoin='round'
          />
          <line
            x1='9.14055'
            y1='9.79228'
            x2='13.6136'
            y2='5.31922'
            stroke='white'
            strokeWidth='2'
          />
          <path d='M9.80273 15.4656L15.5117 20.2808' stroke='white' strokeWidth='2' />
        </svg>
      </Button>
    </div>
  );
}
