import 'server-only';
import { getImageProps } from 'next/image';
import { mainGalleryImageProps } from '@/components/UI/Shop/ProductDetails/ProductImageGallery/galleryShared';
import { launchMerchProducts } from '@/lib/utils/shopHomePageProductsData';

export type BrowseImage = {
  productId: string;
  src: string;
  placement: 'gallery' | 'card';
};

const IMAGE_BATCH_TIMEOUT_MS = 8_000;
const IMAGE_REQUEST_TIMEOUT_MS = 2_000;
const MAX_IMAGE_REQUESTS = 20;
const localLaunchImages = new Set(launchMerchProducts.map(({ image_name }) => `/${image_name}`));

function isWarmableSource(src: string) {
  const url = URL.parse(src, 'http://storefront.invalid');
  if (!url || !/\.(?:jpe?g|png|webp|avif)$/i.test(url.pathname)) return false;
  if (src.startsWith('/') && url.origin === 'http://storefront.invalid') {
    return (
      !src.startsWith('//') &&
      !/%(?:2f|5c)/i.test(url.pathname) &&
      (localLaunchImages.has(url.pathname) || url.pathname.startsWith('/media/img/shop/'))
    );
  }
  return (
    url.protocol === 'https:' &&
    url.host === 'd2dytk4tvgwhb4.cloudfront.net' &&
    !url.username &&
    !url.password
  );
}

function getImageRequests(images: readonly BrowseImage[]) {
  const galleryImages = images.filter(({ placement }) => placement === 'gallery');
  const eligibleProductIds = new Set(galleryImages.map(({ productId }) => productId));
  const cards = images.filter(
    ({ placement, productId }) => placement === 'card' && eligibleProductIds.has(productId),
  );
  const requests = new Set<string>();
  for (const { src, placement } of [...galleryImages, ...cards]) {
    if (!isWarmableSource(src)) continue;
    // Selected by the browser at 390px/2x and 1440px/1x with the existing sizes.
    const widths = placement === 'gallery' ? [768, 640] : [640, 375];
    for (const width of widths) {
      const { props } = getImageProps({
        src,
        alt: '',
        width,
        height: width,
        quality: placement === 'gallery' ? mainGalleryImageProps.quality : undefined,
      });
      // Fixed-width props give 1x and 2x candidates. Only warm the requested 1x width.
      const url = props.srcSet?.split(' ', 1)[0];
      if (url?.startsWith('/_next/image?')) requests.add(url);
    }
  }
  return [...requests].slice(0, MAX_IMAGE_REQUESTS);
}

export async function warmBrowseImages(origin: string, images: readonly BrowseImage[]) {
  const requests = getImageRequests(images);
  if (!requests.length) return;
  const startedAt = Date.now();
  const budget = AbortSignal.timeout(IMAGE_BATCH_TIMEOUT_MS);
  let warmed = 0;
  let failed = 0;
  for (const path of requests) {
    if (budget.aborted) break;
    const signal = AbortSignal.any([budget, AbortSignal.timeout(IMAGE_REQUEST_TIMEOUT_MS)]);
    try {
      const response = await fetch(origin + path, {
        cache: 'no-store',
        credentials: 'omit',
        redirect: 'manual',
        headers: { Accept: 'image/avif' },
        signal,
      });
      if (!response.ok || !response.headers.get('content-type')?.startsWith('image/')) {
        await response.body?.cancel();
        failed += 1;
        continue;
      }
      await response.arrayBuffer();
      warmed += 1;
    } catch {
      failed += 1;
      // The encoder may still be working after the HTTP request is canceled.
      if (signal.aborted) break;
    }
  }
  console.info('[storefront.browseImageWarmup]', {
    warmed,
    failed,
    targets: requests.length,
    elapsedMs: Date.now() - startedAt,
  });
}
