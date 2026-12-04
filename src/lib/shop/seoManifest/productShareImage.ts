import 'server-only';

import { createHash } from 'node:crypto';
import { getShopSiteUrl } from '@/lib/siteBaseUrls';
import { readProductShareImageCacheState } from './productShareImageCache';

export const PRODUCT_SHARE_IMAGE_SIZE = { width: 1200, height: 630 };

export async function getProductShareImageMetadata(
  productId: string,
  title: string,
  image?: string,
) {
  const { revision } = await readProductShareImageCacheState();
  // A fresh title, photo URL, template, or admin reset gets a new CDN cache key.
  const version = createHash('sha256')
    .update(
      JSON.stringify([
        'jpeg-v1',
        productId,
        title,
        image?.startsWith('/') ? getShopSiteUrl(image) : (image ?? ''),
        revision,
      ]),
    )
    .digest('hex')
    .slice(0, 20);
  return {
    url: getShopSiteUrl(`/product/${encodeURIComponent(productId)}/opengraph-image/${version}`),
    ...PRODUCT_SHARE_IMAGE_SIZE,
    type: 'image/jpeg',
    alt: `${title} by Codex Christi`,
  };
}
