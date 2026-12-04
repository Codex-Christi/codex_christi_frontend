'use client';

import Image from 'next/image';
import { useContext, useEffect, useMemo, useRef, useState, type ComponentType } from 'react';
import { ProductDetailsContext } from '..';
import type {
  BasicProductInterface,
  ProductVariantsInterface,
} from '@/lib/merchizeStorefront/productTypes';
import { imagePreventDefaults } from './galleryShared';
import GalleryPhoto from './GalleryPhoto';
import { useCurrentVariant } from '../currentVariantStore';
import { resolveProductGalleryImages } from '@/lib/merchizeStorefront/imageUrls';
import styles from '../ProductDetails.module.css';
import photoStyles from './GalleryPhoto.module.css';

type ProductImageGalleryProps = {
  productMetaData?: BasicProductInterface['data'];
  initialImageUrls?: string[];
  initialOpen?: boolean;
  initialIndex?: number;
};

type InteractiveGalleryComponent = ComponentType<ProductImageGalleryProps>;

const EMPTY_IMAGE_URLS: string[] = [];

function resolveInitialImages(
  metadata?: BasicProductInterface['data'],
  initialImageUrls?: string[],
  variants?: ProductVariantsInterface['data'],
) {
  return resolveProductGalleryImages({ metadata, initialImageUrls, variants });
}

function ProductImageGalleryPreview({
  productMetaData,
  initialImageUrls,
  onOpenFullscreen,
  onSwipe,
  onShare,
  productVariants,
}: ProductImageGalleryProps & {
  onOpenFullscreen: () => void;
  onSwipe: (index: number) => void;
  onShare: () => void;
  productVariants?: ProductVariantsInterface['data'];
}) {
  const images = resolveInitialImages(productMetaData, initialImageUrls, productVariants);
  const firstImageSrc = images[0];
  const title = productMetaData?.title || 'Product image';
  const touchStart = useRef<{ x: number; y: number } | null>(null);
  const didSwipe = useRef(false);

  return (
    <div className={styles.galleryPanel} id='mainGallery'>
      <div
        className='grid w-full min-w-0 grid-cols-5 gap-4 order-2 sm:w-auto sm:grid-cols-1 sm:order-1 lg:w-full lg:grid-cols-5 xl:w-auto xl:grid-cols-1 xl:order-1'
        aria-hidden='true'
      >
        <div className={styles.thumbFrame}>
          {firstImageSrc && (
            <Image
              {...imagePreventDefaults}
              alt=''
              className={styles.thumbImage}
              src={firstImageSrc}
              width={80}
              height={80}
              quality={75}
              loading='lazy'
            />
          )}
        </div>
      </div>

      <div className={styles.galleryMainColumn}>
        <div className={styles.mainStage}>
          <div
            className={
              images.length > 1
                ? `${styles.mainImageFrame} ${photoStyles.swipePreview}`
                : styles.mainImageFrame
            }
            onPointerDown={() => {
              didSwipe.current = false;
            }}
            onTouchStart={(event) => {
              const touch = event.touches.length === 1 ? event.touches[0] : null;
              touchStart.current = touch ? { x: touch.clientX, y: touch.clientY } : null;
            }}
            onTouchCancel={() => {
              touchStart.current = null;
            }}
            onTouchEnd={(event) => {
              const start = touchStart.current;
              touchStart.current = null;
              if (!start || images.length < 2) return;
              const touch = event.changedTouches[0];
              const dx = touch.clientX - start.x;
              const dy = touch.clientY - start.y;
              if (Math.abs(dx) < 44 || Math.abs(dx) <= Math.abs(dy)) return;
              didSwipe.current = true;
              onSwipe(dx < 0 ? 1 : images.length - 1);
            }}
            onClickCapture={(event) => {
              // A touch swipe must not also trigger the photo button's click.
              if (event.detail && didSwipe.current) event.stopPropagation();
            }}
          >
            {firstImageSrc ? (
              <GalleryPhoto
                key={firstImageSrc}
                src={firstImageSrc}
                alt={title}
                priority
                onOpenFullscreen={onOpenFullscreen}
              />
            ) : (
              <div className='grid size-full place-items-center text-sm text-white/60'>
                Product image unavailable
              </div>
            )}
          </div>
        </div>

        <div className='grid min-w-[30px] grid-cols-3 gap-6 sm:grid-cols-1 sm:gap-8'>
          <button
            type='button'
            name='Share Product button'
            aria-label='Share this product'
            className='grid h-10 w-[30px] place-items-center bg-transparent p-0'
            onClick={onShare}
          >
            <svg width='22' height='26' viewBox='0 0 22 26' fill='none' aria-hidden='true'>
              <circle cx='17.5' cy='4' r='3' stroke='currentColor' strokeWidth='2' />
              <circle cx='5.5' cy='13' r='4' stroke='currentColor' strokeWidth='2' />
              <circle cx='17.5' cy='22' r='3' stroke='currentColor' strokeWidth='2' />
              <path d='m8.7 10.6 6.4-4.8M8.7 15.4l6.4 4.8' stroke='currentColor' strokeWidth='2' />
            </svg>
          </button>
        </div>
      </div>
    </div>
  );
}

export const ProductImageGallery: React.FC<ProductImageGalleryProps> = ({
  productMetaData,
  initialImageUrls,
}) => {
  const productDetailsContext = useContext(ProductDetailsContext);
  const metadata = productMetaData ?? productDetailsContext?.productMetaData;
  const productVariants = productDetailsContext?.productVariants;
  const hasVariantSelection = useCurrentVariant((state) =>
    Object.values(state.currentVariantOptions).some(Boolean),
  );
  const stableInitialImageUrls = useMemo(
    () => initialImageUrls ?? productDetailsContext?.initialImageUrls ?? EMPTY_IMAGE_URLS,
    [initialImageUrls, productDetailsContext?.initialImageUrls],
  );
  const [interactiveRequested, setInteractiveRequested] = useState(false);
  const [openInteractiveOnLoad, setOpenInteractiveOnLoad] = useState(false);
  const [interactiveStartIndex, setInteractiveStartIndex] = useState(0);
  const [InteractiveGallery, setInteractiveGallery] = useState<InteractiveGalleryComponent | null>(
    null,
  );
  const shouldLoadInteractive = interactiveRequested || hasVariantSelection;

  useEffect(() => {
    if (shouldLoadInteractive) return;

    const requestInteractiveGallery = () => setInteractiveRequested(true);
    const listenerOptions = { once: true, passive: true } as const;

    window.addEventListener('scroll', requestInteractiveGallery, listenerOptions);

    return () => {
      window.removeEventListener('scroll', requestInteractiveGallery);
    };
  }, [shouldLoadInteractive]);

  useEffect(() => {
    if (!shouldLoadInteractive || InteractiveGallery) return;

    let cancelled = false;

    void import('./InteractiveProductImageGallery').then((module) => {
      if (!cancelled) {
        setInteractiveGallery(() => module.InteractiveProductImageGallery);
      }
    });

    return () => {
      cancelled = true;
    };
  }, [InteractiveGallery, shouldLoadInteractive]);

  const preview = useMemo(
    () => (
      <ProductImageGalleryPreview
        productMetaData={metadata}
        initialImageUrls={stableInitialImageUrls}
        productVariants={productVariants}
        onOpenFullscreen={() => {
          setOpenInteractiveOnLoad(true);
          setInteractiveRequested(true);
        }}
        onSwipe={(index) => {
          setInteractiveStartIndex(index);
          setInteractiveRequested(true);
        }}
        onShare={() => {
          void shareProduct(metadata?.title ?? 'Product');
        }}
      />
    ),
    [metadata, productVariants, stableInitialImageUrls],
  );

  if (!InteractiveGallery) return preview;

  return (
    <InteractiveGallery
      productMetaData={metadata}
      initialImageUrls={stableInitialImageUrls}
      initialOpen={openInteractiveOnLoad}
      initialIndex={interactiveStartIndex}
    />
  );
};

async function shareProduct(productTitle: string) {
  const shareData = {
    title: `${productTitle} | Codex Christi Shop`,
    text: 'Check out this merch from Codex Christi.',
    url: window.location.href,
  };

  try {
    if (navigator.share) {
      await navigator.share(shareData);
      return;
    }

    await navigator.clipboard.writeText(shareData.url);
    const { default: successToast } = await import('@/lib/success-toast');
    successToast({ message: 'Product URL copied to clipboard.' });
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') return;

    const { default: errorToast } = await import('@/lib/error-toast');
    errorToast({ message: 'Unable to share this product right now.' });
  }
}
