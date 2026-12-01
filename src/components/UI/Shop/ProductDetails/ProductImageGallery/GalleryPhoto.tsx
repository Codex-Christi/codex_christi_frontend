'use client';

import Image from 'next/image';
import { Maximize2 } from 'lucide-react';
import type { Ref } from 'react';
import { imagePreventDefaults, mainGalleryImageProps } from './galleryShared';
import styles from '../ProductDetails.module.css';
import photoStyles from './GalleryPhoto.module.css';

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
  return (
    <button
      ref={buttonRef}
      type='button'
      className={photoStyles.photoButton}
      aria-label='Open fullscreen'
      aria-haspopup='dialog'
      aria-hidden={active ? undefined : true}
      tabIndex={active ? undefined : -1}
      onClick={onOpenFullscreen}
    >
      <Image
        {...imagePreventDefaults}
        {...mainGalleryImageProps}
        priority={priority}
        fetchPriority={priority ? 'high' : active ? 'auto' : 'low'}
        loading='eager'
        className={styles.mediaFill}
        fill
        src={src}
        alt={alt}
        onLoad={onLoad}
        onError={onError}
      />
      {active && (
        <span className={photoStyles.expand} aria-hidden='true'>
          <Maximize2 size={19} />
        </span>
      )}
    </button>
  );
}
