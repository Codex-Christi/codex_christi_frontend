import { getShopSiteUrl } from '@/lib/siteBaseUrls';

export const PRODUCT_SHARE_IMAGE_SIZE = { width: 1200, height: 630 };

export function getProductShareImageMetadata(productId: string, title: string) {
  return {
    url: getShopSiteUrl(`/product/${encodeURIComponent(productId)}/opengraph-image`),
    ...PRODUCT_SHARE_IMAGE_SIZE,
    type: 'image/jpeg',
    alt: `${title} by Codex Christi`,
  };
}
