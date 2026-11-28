// MainStage.tsx
import { useEffect, useMemo, useState } from 'react';
import {
  Carousel,
  CarouselApi,
  CarouselContent,
  CarouselItem,
} from '@/components/UI/primitives/carousel';
import {
  LoadingOverlay,
  type ImageListLoaderReturnType,
  imagePreventDefaults,
  mainGalleryImageProps,
} from './galleryShared';
import Image from 'next/image';
import { GalleryPrevButton } from '../GalleryPrevButton';
import { GalleryNextButton } from '../GalleryNextButton';
import styles from '../ProductDetails.module.css';

function MainStage({
  images,
  activeIndex,
  metaTitle,
  setOpen,
  api,
  setApi,
  loader,
}: {
  images: string[];
  activeIndex: number;
  metaTitle?: string;
  setOpen: (v: boolean) => void;
  api: CarouselApi | null;
  setApi: (api: CarouselApi) => void;
  loader: ImageListLoaderReturnType;
}) {
  const imageKey = useMemo(() => images.join('|'), [images]);
  const [deferredImageKey, setDeferredImageKey] = useState('');
  const renderDeferredImages = deferredImageKey === imageKey;

  useEffect(() => {
    const scheduleDeferredImages = () => setDeferredImageKey(imageKey);

    if ('requestIdleCallback' in window) {
      const idleId = window.requestIdleCallback(scheduleDeferredImages, { timeout: 1200 });
      return () => window.cancelIdleCallback(idleId);
    }

    const timeoutId = setTimeout(scheduleDeferredImages, 400);
    return () => clearTimeout(timeoutId);
  }, [imageKey]);

  return (
    <div className={styles.mainStage}>
      <Carousel
        className='w-full min-w-0'
        opts={{ align: 'start', watchDrag: true, loop: true }}
        setApi={setApi}
      >
        <CarouselContent>
          {images.map((src, i) => {
            const isActive = i === activeIndex;
            const shouldRenderImage = i === 0 || isActive || renderDeferredImages;

            return (
              <CarouselItem key={i} className='basis-full'>
                <div
                  className={styles.mainImageFrame}
                  onClick={() => setOpen(true)}
                >
                  {shouldRenderImage ? (
                    <Image
                      {...imagePreventDefaults}
                      {...mainGalleryImageProps}
                      priority={i === 0}
                      fetchPriority={i === 0 ? 'high' : isActive ? 'auto' : 'low'}
                      loading={i === 0 || isActive ? 'eager' : 'lazy'}
                      className={styles.mediaFill}
                      fill
                      src={loader.srcWithRetry(src, i)}
                      alt={metaTitle || 'Product image'}
                      onLoad={() => loader.markLoaded(i, src)}
                      onError={() => loader.markFailed(i)}
                    />
                  ) : (
                    <div aria-hidden='true' className='size-full bg-black/10' />
                  )}
                  <LoadingOverlay
                    show={
                      shouldRenderImage && (loader.failed[i] || (i !== 0 && !loader.loaded[i]))
                    }
                    onRetry={loader.failed[i] ? () => loader.retryOne(i) : undefined}
                  />
                </div>
              </CarouselItem>
            );
          })}
        </CarouselContent>

        {images.length > 1 && (
          <>
            <GalleryPrevButton onClick={() => api?.scrollPrev()} />
            <GalleryNextButton onClick={() => api?.scrollNext()} />
          </>
        )}
      </Carousel>
    </div>
  );
}

export default MainStage;
