// MainStage.tsx
import { useState, type Ref } from 'react';
import {
  Carousel,
  CarouselApi,
  CarouselContent,
  CarouselItem,
} from '@/components/UI/primitives/carousel';
import { LoadingOverlay, type ImageListLoaderReturnType } from './galleryShared';
import GalleryPhoto from './GalleryPhoto';
import { GalleryPrevButton } from '../GalleryPrevButton';
import { GalleryNextButton } from '../GalleryNextButton';
import styles from '../ProductDetails.module.css';

function MainStage({
  images,
  activeIndex,
  initialIndex,
  metaTitle,
  onOpenFullscreen,
  activePhotoButton,
  api,
  setApi,
  loader,
}: {
  images: string[];
  activeIndex: number;
  initialIndex: number;
  metaTitle?: string;
  onOpenFullscreen: () => void;
  activePhotoButton: Ref<HTMLButtonElement>;
  api: CarouselApi | null;
  setApi: (api: CarouselApi) => void;
  loader: ImageListLoaderReturnType;
}) {
  const [engagedImages, setEngagedImages] = useState<string[] | null>(null);
  const prepareNeighbors = () => setEngagedImages(images);

  return (
    <div className={styles.mainStage}>
      <Carousel
        className='w-full min-w-0'
        opts={{ align: 'start', watchDrag: true, loop: true, startIndex: initialIndex }}
        setApi={setApi}
        onPointerDownCapture={prepareNeighbors}
        onFocusCapture={prepareNeighbors}
      >
        <CarouselContent>
          {images.map((src, i) => {
            const isActive = i === activeIndex;
            const distance = Math.abs(i - activeIndex);
            // Prepare the adjacent slides when the shopper engages with the gallery.
            const isNeighbor = distance === 1 || distance === images.length - 1;
            const shouldRenderImage =
              i === 0 || isActive || (engagedImages === images && isNeighbor);

            return (
              <CarouselItem key={i} className='basis-full'>
                <div className={styles.mainImageFrame}>
                  {shouldRenderImage ? (
                    <GalleryPhoto
                      key={src}
                      priority={i === 0}
                      active={isActive}
                      buttonRef={isActive ? activePhotoButton : undefined}
                      onOpenFullscreen={onOpenFullscreen}
                      src={loader.srcWithRetry(src, i)}
                      alt={metaTitle || 'Product image'}
                      onLoad={() => loader.markLoaded(i, src)}
                      onError={() => loader.markFailed(i)}
                    />
                  ) : (
                    <div aria-hidden='true' className='size-full bg-black/10' />
                  )}
                  <LoadingOverlay
                    show={shouldRenderImage && (loader.failed[i] || (i !== 0 && !loader.loaded[i]))}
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
