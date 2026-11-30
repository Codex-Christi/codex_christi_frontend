'use client';
import type { ProductResult } from '@/lib/merchizeStorefront/productTypes';
import { createContext, useContext, FC, ReactNode, useEffect, useMemo } from 'react';
import dynamic from 'next/dynamic';
import { useHasMounted } from '@/lib/hooks/useHasMounted';
import {
  prepareInitialProductOptions,
  useProductVariants,
} from '@/lib/hooks/shopHooks/products/variants/useProductVariants';
import { getDefaultISO3 } from '@/lib/utils/shop/geo/getDefaultISO3.client';
import { useCurrencyCookie } from '@/lib/utils/shop/globalFXProductPrice/currencyCookieStore';
import type { ProductUnavailabilityReason } from '@/lib/merchizeStorefront/destinationAvailability';
import type { ProductOptionLayoutGroup } from '@/lib/merchizeStorefront/productOptionLayout';

const ProductTitleAndSizesEtc = dynamic(() => import('./ProductTitleAndSizesEtc'));
prepareInitialProductOptions();

export interface ProductDetailsProps {
  productId: string;
  fetchedProductData: ProductResult;
  initialImageUrls: string[];
  descriptionSection?: ReactNode;
  children?: ReactNode;
  optionLayoutHints?: ProductOptionLayoutGroup[];
}

type VariantLoadState = 'loading' | 'ready' | 'error';
const EMPTY_OPTION_LAYOUT: ProductOptionLayoutGroup[] = [];

export type ProductDetailsContextValue = ProductResult & {
  productId: string;
  initialImageUrls: string[];
  variantLoadState: VariantLoadState;
  variantLoadError: string | null;
  retryVariants: () => void;
  deliveryCountry: string;
  deliveryCountryName: string;
  unavailabilityReason: ProductUnavailabilityReason;
  optionLayoutHints: ProductOptionLayoutGroup[];
};

export const ProductDetailsContext = createContext<ProductDetailsContextValue | undefined>(
  undefined,
);

export const useProductDetailsContext = () => {
  const context = useContext(ProductDetailsContext);
  if (!context) {
    throw new Error('useProductDetailsContext must be used within ProductDetailsProvider');
  }
  return context;
};

export const ProductDetailsProvider: FC<ProductDetailsProps> = ({
  productId,
  fetchedProductData,
  initialImageUrls,
  children,
  optionLayoutHints = EMPTY_OPTION_LAYOUT,
}) => {
  const hasMounted = useHasMounted();
  const storedCountry = useCurrencyCookie((state) => state.iso3);
  const hasSavedCountry = useCurrencyCookie((state) => state.updatedAt > 0);
  const initializeDeliveryCountry = useCurrencyCookie((state) => state.initializeDeliveryCountry);
  const initialCountry = hasMounted && !hasSavedCountry ? getDefaultISO3() : storedCountry;
  const countryReady = initialCountry === storedCountry;

  useEffect(() => {
    if (!countryReady) initializeDeliveryCountry(initialCountry);
  }, [countryReady, initialCountry, initializeDeliveryCountry]);

  const {
    variants: productVariants,
    isLoading,
    error,
    country,
    countryName: deliveryCountryName,
    unavailabilityReason,
    retry: retryVariants,
  } = useProductVariants(productId, countryReady, { reuseInitialPageRequest: true });
  const variantLoadState: VariantLoadState =
    !countryReady || isLoading ? 'loading' : error ? 'error' : 'ready';
  const variantLoadError = error?.message ?? null;

  const contextValue = useMemo<ProductDetailsContextValue>(
    () => ({
      productId,
      initialImageUrls,
      productMetaData: fetchedProductData.productMetaData,
      productVariants,
      variantLoadState,
      variantLoadError,
      retryVariants,
      deliveryCountry: country,
      deliveryCountryName,
      unavailabilityReason,
      optionLayoutHints,
    }),
    [
      fetchedProductData.productMetaData,
      initialImageUrls,
      productId,
      productVariants,
      variantLoadError,
      variantLoadState,
      country,
      deliveryCountryName,
      unavailabilityReason,
      optionLayoutHints,
      retryVariants,
    ],
  );

  return (
    <ProductDetailsContext.Provider value={contextValue}>
      <span hidden data-initial-product-options={productId} />
      {children ?? <ProductTitleAndSizesEtc />}
    </ProductDetailsContext.Provider>
  );
};

export const ProductPurchasePanelContent = () => <ProductTitleAndSizesEtc />;

const ProductDetails: FC<ProductDetailsProps> = (props) => {
  return (
    <ProductDetailsProvider {...props}>
      <ProductPurchasePanelContent />
    </ProductDetailsProvider>
  );
};

export default ProductDetails;
