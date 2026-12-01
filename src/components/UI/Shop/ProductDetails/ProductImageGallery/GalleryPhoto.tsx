'use client';

import Image from 'next/image';
import { Maximize2 } from 'lucide-react';
import { useRef, type PointerEvent, type Ref } from 'react';
import { imagePreventDefaults, mainGalleryImageProps } from './galleryShared';
import styles from '../ProductDetails.module.css';
import zoomStyles from './GalleryPhoto.module.css';

type GalleryPhotoProps = {
  src: string;
  alt: string;
  active?: boolean;
  priority?: boolean;
  buttonRef?: Ref<HTMLButtonElement>;
  onOpenFullscreen: () => void;
  onLoad?: () => void;
  onError?: () => void;
};

function resetHoverZoom(button: HTMLButtonElement) {
  button.style.removeProperty('--gallery-hover-transform');
  button.style.removeProperty('--gallery-zoom-origin');
}

export default function GalleryPhoto({
  src,
  alt,
  active = true,
  priority = false,
  buttonRef,
  onOpenFullscreen,
  onLoad,
  onError,
}: GalleryPhotoProps) {
  const image = useRef<HTMLImageElement>(null);

  function aimHoverZoom(event: PointerEvent<HTMLButtonElement>) {
    if (!active || event.pointerType !== 'mouse' || event.buttons) return;
    if (!image.current?.complete || !image.current.naturalWidth) return;
    const button = event.currentTarget;
    const frame = button.getBoundingClientRect();
    const x = Math.min(frame.width, Math.max(0, event.clientX - frame.left));
    const y = Math.min(frame.height, Math.max(0, event.clientY - frame.top));
    button.style.setProperty('--gallery-hover-transform', 'scale(2.6)');
    button.style.setProperty('--gallery-zoom-origin', `${x}px ${y}px`);
  }

  return (
    <button
      ref={buttonRef}
      type='button'
      className={zoomStyles.photoButton}
      aria-label='Open fullscreen'
      aria-haspopup='dialog'
      aria-hidden={active ? undefined : true}
      tabIndex={active ? undefined : -1}
      data-active={active ? '' : undefined}
      onPointerMove={aimHoverZoom}
      onPointerLeave={(event) => resetHoverZoom(event.currentTarget)}
      onPointerDown={(event) => resetHoverZoom(event.currentTarget)}
      onPointerCancel={(event) => resetHoverZoom(event.currentTarget)}
      onClick={(event) => {
        resetHoverZoom(event.currentTarget);
        onOpenFullscreen();
      }}
    >
      <Image
        ref={image}
        {...imagePreventDefaults}
        {...mainGalleryImageProps}
        priority={priority}
        fetchPriority={priority ? 'high' : active ? 'auto' : 'low'}
        loading='eager'
        className={`${styles.mediaFill} ${zoomStyles.photo}`}
        fill
        src={src}
        alt={alt}
        onLoad={onLoad}
        onError={onError}
      />
      {active && (
        <span className={zoomStyles.expand} aria-hidden='true'>
          <Maximize2 size={19} />
        </span>
      )}
    </button>
  );
}
