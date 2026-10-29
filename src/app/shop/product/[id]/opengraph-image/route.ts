import { ImageResponse } from 'next/og';
import { createElement } from 'react';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import sharp from 'sharp';
import { readProductSeoManifestEntry } from '@/lib/shop/seoManifest/read';
import { getUnpublishedProductMetadata } from '@/lib/shop/seoManifest/productVisibility';
import { getBasicProductFromSnapshot } from '@/lib/merchizeStorefront/snapshot';
import { getPublishedShopProductPreview } from '@/lib/utils/shopHomePageProductsData';
import { resolveProductGalleryImages } from '@/lib/merchizeStorefront/imageUrls';
import {
  getProductShareImageMetadata,
  PRODUCT_SHARE_IMAGE_SIZE,
} from '@/lib/shop/seoManifest/productShareImage';
import {
  PRODUCT_SHARE_IMAGE_CACHE_SECONDS,
  PRODUCT_SHARE_IMAGE_SOURCE_TAG,
} from '@/lib/shop/seoManifest/productShareImageCache';
import ProductShareCard from '@/lib/shop/seoManifest/ProductShareCard';

export const runtime = 'nodejs';
export const dynamic = 'force-static';
// Keep this literal: Next statically reads segment configuration.
export const revalidate = 604800;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

async function readProductImage(image: string) {
  let buffer: Buffer;
  if (image.startsWith('/media/')) {
    const root = path.join(process.cwd(), 'public', 'media');
    const file = path.resolve(root, decodeURIComponent(image.slice('/media/'.length)));
    if (!file.startsWith(root + path.sep)) throw new Error('Unsupported product image path');
    buffer = await readFile(file);
  } else {
    const url = new URL(image);
    if (
      url.protocol !== 'https:' ||
      url.port ||
      url.username ||
      url.password ||
      !['d2dytk4tvgwhb4.cloudfront.net', 'mainmedia.codexchristi.org'].includes(url.hostname)
    )
      throw new Error('Unsupported product image origin');
    const response = await fetch(url, {
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
      next: {
        revalidate: PRODUCT_SHARE_IMAGE_CACHE_SECONDS,
        tags: [PRODUCT_SHARE_IMAGE_SOURCE_TAG],
      },
    });
    if (!response.ok || Number(response.headers.get('content-length')) > MAX_IMAGE_BYTES) {
      throw new Error('Product image could not be read');
    }
    buffer = Buffer.from(await response.arrayBuffer());
  }
  if (buffer.length > MAX_IMAGE_BYTES) throw new Error('Product image is too large');
  // Lossless, uncropped share-only derivative. Gallery files and quality stay unchanged.
  const png = await sharp(buffer, { limitInputPixels: 16_000_000 })
    .rotate()
    .resize(566, 566, { fit: 'contain', withoutEnlargement: true, background: '#fff' })
    .png()
    .toBuffer();
  return `data:image/png;base64,${png.toString('base64')}`;
}

export async function GET(
  _request: Request,
  { params }: { params: Promise<{ id: string; version?: string }> },
) {
  const { id, version } = await params;
  if (version && !/^[a-f0-9]{20}$/.test(version)) return new Response(null, { status: 404 });
  try {
    // Fail closed on publication lookup errors; do not expose a stale private manifest.
    if (await getUnpublishedProductMetadata(id)) return new Response(null, { status: 404 });
    const manifest = await readProductSeoManifestEntry(id);
    const snapshot = manifest ? null : await getBasicProductFromSnapshot(id);
    const fallback = manifest || snapshot ? null : getPublishedShopProductPreview(id);
    const title = manifest?.title || snapshot?.title || fallback?.title;
    if (!title) return new Response(null, { status: 404 });
    const image = resolveProductGalleryImages({
      metadata: manifest ? { image: manifest.image } : (snapshot ?? undefined),
      fallbackImageUrl: fallback?.imagePath,
    })[0];
    if (version) {
      const current = await getProductShareImageMetadata(
        manifest?.id || snapshot?._id || id,
        title,
        image,
      );
      // Old shared links still resolve; arbitrary versions do not trigger Sharp renders.
      if (!current.url.endsWith(`/${version}`)) return Response.redirect(current.url, 307);
    }
    const photo = image ? await readProductImage(image) : undefined;
    const card = new ImageResponse(createElement(ProductShareCard, { title, photo }), {
      ...PRODUCT_SHARE_IMAGE_SIZE,
    });
    const jpeg = await sharp(Buffer.from(await card.arrayBuffer()))
      .jpeg({ quality: 99, mozjpeg: true, chromaSubsampling: '4:4:4' })
      .toBuffer();
    return new Response(new Uint8Array(jpeg), {
      headers: {
        'Content-Type': 'image/jpeg',
        'Cache-Control': `public, max-age=0, s-maxage=${PRODUCT_SHARE_IMAGE_CACHE_SECONDS}, must-revalidate`,
      },
    });
  } catch (error) {
    console.warn('[product.shareImage] unavailable', {
      id,
      message: error instanceof Error ? error.message : 'Image generation failed',
    });
    // Returned error responses can enter ISR even with no-store headers.
    // Throwing keeps first-load errors uncached and preserves a prior good image on revalidation.
    throw error;
  }
}
