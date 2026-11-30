import ProductDetailsShell from '@/components/UI/Shop/ProductDetails/ProductDetailsShell';
import { Metadata } from 'next';
import { getProductMetaDataOnly, merchizeAPIKey, merchizeBaseURL } from './productDetailsSSR';
import { notFound } from 'next/navigation';
import serialize from 'serialize-javascript';
import { extractProductMetaDescriptionFromHtml } from '@/lib/utils/extract-plain-text-from-html';
import {
  assertBasicStorefrontProductData,
  getBasicProductFromSnapshot,
  getProductVariantsFromSnapshot,
} from '@/lib/merchizeStorefront/snapshot';
import {
  coerceMerchizeProviderError,
  fetchMerchizeJson,
} from '@/lib/merchizeStorefront/providerErrors';
import type { BasicProductInterface } from '@/lib/merchizeStorefront/productTypes';
import { ProductDescriptionSection } from '@/components/UI/Shop/ProductDetails/ProductStaticSections';
import { getShopSiteUrl } from '@/lib/siteBaseUrls';
import { getPublishedShopProductPreview } from '@/lib/utils/shopHomePageProductsData';
import { readProductSeoManifestEntry } from '@/lib/shop/seoManifest/read';
import type { ProductSeoManifestEntry } from '@/lib/shop/seoManifest/types';
import { recordShopMetadataSource } from '@/lib/shop/seoManifest/metadataObservability';
import { resolveProductGalleryImages } from '@/lib/merchizeStorefront/imageUrls';
import { getProductOptionLayout } from '@/lib/merchizeStorefront/productOptionLayout';
import { STRICT_STOREFRONT_PROVIDER_TIMEOUT_MS } from '@/lib/merchizeStorefront/strictLiveProduct';
import { getProductStructuredData } from '@/lib/merchizeStorefront/productStructuredData';
import { getUnpublishedProductMetadata } from '@/lib/shop/seoManifest/productVisibility';
import { getProductShareImageMetadata } from '@/lib/shop/seoManifest/productShareImage';
import { initialProductOptionsScript } from '@/lib/merchizeStorefront/initialProductOptionsScript';
import { productOptionsPath } from '@/lib/merchizeStorefront/productOptions';

type PageProps = {
  params: Promise<{ id: string }>;
};

export const revalidate = 3600;
export const dynamicParams = true;
const SHOP_SITE_NAME = 'Codex Christi Shop';

export async function generateStaticParams() {
  return [];
}

function resolveProductImageUrl(image: string | undefined | null) {
  const url = resolveProductGalleryImages({ metadata: { image } })[0];
  return url?.startsWith('/') ? getShopSiteUrl(url) : url;
}

async function getSnapshotMissProductMetadata(productId: string): Promise<Metadata> {
  const publishedProduct = getPublishedShopProductPreview(productId);

  if (publishedProduct) {
    return toProductMetadata({
      productId,
      title: publishedProduct.title,
      description: '',
      image: resolveProductImageUrl(publishedProduct.imagePath),
      price: publishedProduct.retailPrice,
    });
  }

  return {
    title: `Product metadata unavailable | ${SHOP_SITE_NAME}`,
    description: 'This product page is not ready for search indexing.',
    robots: {
      index: false,
      follow: false,
    },
    openGraph: {
      title: `Product metadata unavailable | ${SHOP_SITE_NAME}`,
      description: 'This product page is not ready for search indexing.',
      url: getShopSiteUrl(`/product/${productId}`),
      locale: 'en_US',
      siteName: SHOP_SITE_NAME,
    },
  };
}

async function toProductMetadata({
  productId,
  title,
  description,
  image,
  price,
}: {
  productId: string;
  title: string;
  description: string;
  image?: string;
  price: string | number | null | undefined;
}): Promise<Metadata> {
  const priceAmount = price === null || price === undefined ? null : price.toString();
  const pageTitle = `${title} | ${SHOP_SITE_NAME}`;
  const metaDescription = extractProductMetaDescriptionFromHtml(description, title);
  const canonical = getShopSiteUrl(`/product/${encodeURIComponent(productId)}`);
  const images = [await getProductShareImageMetadata(productId, title, image)];

  return {
    title: pageTitle,
    description: metaDescription,
    alternates: { canonical },
    openGraph: {
      type: 'website',
      title: pageTitle,
      description: metaDescription,
      images,
      url: canonical,
      locale: 'en_US',
      siteName: SHOP_SITE_NAME,
    },
    twitter: {
      card: 'summary_large_image',
      title: pageTitle,
      description: metaDescription,
      images,
    },
    other: {
      ...(priceAmount ? { 'product:price:amount': priceAmount } : {}),
      'product:price:currency': 'USD',
    },
  };
}

function toProductMetadataFromManifest(entry: ProductSeoManifestEntry): Promise<Metadata> {
  return toProductMetadata({
    productId: entry.id,
    title: entry.title,
    description: entry.description,
    image: resolveProductImageUrl(entry.image),
    price: entry.price,
  });
}

async function getDevLiveProductMetadata(productId: string) {
  if (process.env.NODE_ENV === 'production') return null;

  try {
    const json = await fetchMerchizeJson<BasicProductInterface>(
      `${merchizeBaseURL}/product/products/${productId}`,
      {
        headers: {
          'X-API-KEY': `${merchizeAPIKey}`,
        },
      },
      { timeoutMs: STRICT_STOREFRONT_PROVIDER_TIMEOUT_MS },
    );
    return assertBasicStorefrontProductData(json.data, `Merchize product ${productId}`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.warn('[product.generateMetadata] dev live metadata fetch failed:', message);
    return null;
  }
}

export async function generateMetadata({ params }: PageProps): Promise<Metadata> {
  const startedAt = Date.now();
  const { id } = await params;
  const snapshotOptions = { reuseWithinRender: true };
  const unpublishedMetadata = await getUnpublishedProductMetadata(id, snapshotOptions).catch((err) => {
    console.warn(
      '[product.generateMetadata] snapshot metadata lookup failed:',
      err instanceof Error ? err.message : String(err),
    );
    return null;
  });
  if (unpublishedMetadata) {
    recordShopMetadataSource({
      targetKind: 'product',
      targetId: id,
      source: 'snapshot',
      startedAt,
      shouldIndex: false,
    });
    return unpublishedMetadata;
  }

  const manifestEntry = await readProductSeoManifestEntry(id).catch((err) => {
    const errorMessage = err instanceof Error ? err.message : String(err);
    console.warn('[product.generateMetadata] manifest metadata lookup failed:', errorMessage);
    return null;
  });
  if (manifestEntry) {
    recordShopMetadataSource({
      targetKind: 'product',
      targetId: id,
      source: 'manifest',
      startedAt,
      shouldIndex: true,
    });
    return toProductMetadataFromManifest(manifestEntry);
  }

  const productMetaData = await getBasicProductFromSnapshot(id, snapshotOptions).catch((err) => {
    console.warn(
      '[product.generateMetadata] snapshot metadata lookup failed:',
      err instanceof Error ? err.message : String(err),
    );
    return null;
  });
  if (productMetaData) {
    recordShopMetadataSource({
      targetKind: 'product',
      targetId: id,
      source: 'snapshot',
      startedAt,
      shouldIndex: true,
    });
    return toProductMetadata({
      productId: productMetaData._id,
      title: productMetaData.title,
      description: productMetaData.description,
      image: resolveProductGalleryImages({ metadata: productMetaData })[0],
      price: productMetaData.retail_price,
    });
  }

  const liveProductMetaData = await getDevLiveProductMetadata(id);
  if (liveProductMetaData) {
    recordShopMetadataSource({
      targetKind: 'product',
      targetId: id,
      source: 'dev_live',
      startedAt,
      shouldIndex: true,
    });
    return toProductMetadata({
      productId: liveProductMetaData._id,
      title: liveProductMetaData.title,
      description: liveProductMetaData.description,
      image: resolveProductGalleryImages({ metadata: liveProductMetaData })[0],
      price: liveProductMetaData.retail_price,
    });
  }

  const publishedProductFallback = getPublishedShopProductPreview(id);
  recordShopMetadataSource({
    targetKind: 'product',
    targetId: id,
    source: publishedProductFallback ? 'published_fallback' : 'unknown_noindex',
    startedAt,
    shouldIndex: Boolean(publishedProductFallback),
  });
  return getSnapshotMissProductMetadata(id);
}

const ProductDetails = async ({ params }: PageProps) => {
  const { id: productID } = await params;

  const [productMetaData, displayVariants] = await Promise.all([
    getProductMetaDataOnly(productID).catch((error) => {
      if (coerceMerchizeProviderError(error)?.kind === 'not_found') notFound();
      throw error;
    }),
    getProductVariantsFromSnapshot(productID).catch(() => null),
  ]);

  const { description, title } = productMetaData;
  const optionLayoutHints = getProductOptionLayout(displayVariants ?? []);

  // Saved images are display hints only; purchase options still require live verification.
  const initialImageUrls = resolveProductGalleryImages({
    metadata: productMetaData,
    variants: displayVariants,
    fallbackImageUrl: getPublishedShopProductPreview(productID)?.imagePath,
  });
  const firstImageUrl = resolveProductImageUrl(initialImageUrls[0]);
  // Keep supplier-only fields out of the client payload.
  const clientProductMetaData: BasicProductInterface['data'] = {
    _id: productMetaData._id,
    title,
    description: '',
    image: productMetaData.image,
    retail_price: productMetaData.retail_price,
    slug: productMetaData.slug,
    no_need_artworks: productMetaData.no_need_artworks,
    is_active: productMetaData.is_active,
    is_deleted: productMetaData.is_deleted,
    is_private: productMetaData.is_private,
    is_taken_down: productMetaData.is_taken_down,
    approval_status: productMetaData.approval_status,
    status: productMetaData.status,
  };
  const trimmedDescription = extractProductMetaDescriptionFromHtml(description, title);

  const productStructuredData = serialize(
    getProductStructuredData({
      product: productMetaData,
      description: trimmedDescription,
      image: firstImageUrl,
      url: getShopSiteUrl(`/product/${encodeURIComponent(productMetaData._id)}`),
    }),
  );

  return (
    <>
      {process.env.NODE_ENV === 'production' ? (
        <script
          data-product-options-id={productID}
          data-product-options-url={productOptionsPath(productID)}
          dangerouslySetInnerHTML={{ __html: initialProductOptionsScript }}
        />
      ) : null}
      <ProductDetailsShell
        productId={productID}
        fetchedProductData={{ productMetaData: clientProductMetaData, productVariants: [] }}
        initialImageUrls={initialImageUrls}
        optionLayoutHints={optionLayoutHints}
        descriptionSection={<ProductDescriptionSection description={description} />}
      />
      <script type='application/ld+json'>{productStructuredData}</script>
    </>
  );
};

export default ProductDetails;
