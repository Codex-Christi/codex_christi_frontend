import type {
  BasicProductInterface,
  ProductVariantsInterface,
} from '@/lib/merchizeStorefront/productTypes';
import type { CartVariant } from '@/lib/cart/types';
import { calculateOrderPreviewTotals } from '@/lib/shop/checkout/orderMoney';
export const scenario = () => new URLSearchParams(location.search).get('state') || 'ready';
export const productId = 'synthetic-hoodie';
export const product: BasicProductInterface['data'] = {
  _id: productId,
  title: 'Faith and hope embroidered cotton hoodie with a longer product name',
  slug: 'faith-hope-hoodie',
  description: '',
  image: '/fixture/front.png',
  retail_price: '39.50',
  is_active: true,
};
export const variants: ProductVariantsInterface['data'] = (['m', 'l'] as const).flatMap((size) =>
  ['Black', 'Heather gray'].map((color) => ({
    _id: `synthetic-${size}-${color.replace(' ', '-').toLowerCase()}`,
    product: productId,
    title: `${size.toUpperCase()} / ${color}`,
    sku: `SYNTHETIC-${size}-${color}`,
    retail_price: 39.5,
    is_default: false,
    is_active: true,
    image_uris: ['/fixture/front.png', '/fixture/back.png', '/fixture/detail.png'],
    options: [
      {
        slug: size,
        value: size === 'm' ? 'M' : 'L',
        name: size === 'm' ? 'M' : 'L',
        attribute: { name: 'Size', value_type: 'size' },
      },
      {
        value: color.toLowerCase(),
        name: color,
        attribute: { name: 'Color', value_type: 'color' },
      },
    ],
  })),
);
export const products = Array.from({ length: 4 }, (_, i) => ({
  _id: i ? `synthetic-product-${i + 1}` : productId,
  id: i ? `synthetic-product-${i + 1}` : productId,
  title: i
    ? ['Hope cotton T-shirt', 'Faith embroidered baseball cap', 'Grace crew-neck sweatshirt'][i - 1]
    : product.title,
  slug: `synthetic-product-${i + 1}`,
  image: ['/fixture/front.png', '/fixture/back.png', '/fixture/detail.png', '/fixture/front.png'][
    i
  ],
  retail_price: String([39.5, 24, 28, 42][i]),
  price: [39.5, 24, 28, 42][i],
}));
export const lines: CartVariant[] = variants.slice(0, 2).map((variant, i) => ({
  variantId: variant._id,
  quantity: i ? 1 : 2,
  title: i ? 'Grace embroidered hoodie' : product.title,
  slug: product.slug,
  itemDetail: variant,
}));
export function categoryData() {
  return {
    categoryMetaData: { name: 'Hoodies', description: 'Faith-inspired hoodies, made to order.' },
    initialProductFetchResp: {
      products: scenario() === 'empty' ? [] : products,
      totalPages: scenario() === 'empty' ? 1 : 8,
    },
  };
}
export function searchResults(_query: string, page = 1) {
  const state = scenario();
  return {
    products: ['empty', 'unavailable'].includes(state) || page > 3 ? [] : products,
    source:
      state === 'saved'
        ? 'saved'
        : state === 'unavailable'
          ? 'unavailable'
          : state === 'similar'
            ? 'similar'
            : 'live',
    totalPages: state === 'empty' ? 1 : 3,
  };
}

declare global {
  interface Window {
    __storefrontCartQuoteReview: {
      pending: () => boolean;
      release: () => void;
    };
  }
}

let cartQuoteReleased = false;
const pendingCartQuotes = new Set<() => void>();
window.__storefrontCartQuoteReview = {
  pending: () => pendingCartQuotes.size > 0,
  release: () => {
    cartQuoteReleased = true;
    for (const resolve of pendingCartQuotes) resolve();
    pendingCartQuotes.clear();
  },
};

export async function cartOverview(cartItems: CartVariant[]) {
  const state = scenario();
  if (state === 'loading' && !cartQuoteReleased)
    await new Promise<void>((resolve) => pendingCartQuotes.add(resolve));
  return {
    cartItems,
    availabilityByVariantId: Object.fromEntries(
      cartItems.map((line, i) => [
        line.variantId,
        {
          status:
            state === 'unavailable' && i === 0
              ? 'unavailable'
              : state === 'error'
                ? 'unverified'
                : 'available',
        },
      ]),
    ),
    totals:
      state === 'error'
        ? null
        : calculateOrderPreviewTotals(
            cartItems.map((line) => ({
              variantId: line.variantId,
              unitPriceUsd: line.itemDetail.retail_price,
              quantity: line.quantity,
            })),
            650,
            { currency: 'USD', multiplier: 1 },
          ),
    quoteError: state === 'error' ? 'We could not confirm delivery. Please try again.' : null,
  };
}
export const homeProducts = products.map((item, i) => ({
  productId: item.id,
  img_alt: item.title,
  image_name: ['fixture/front.png', 'fixture/back.png', 'fixture/detail.png', 'fixture/front.png'][
    i
  ],
  usdCentsBase: Math.round(item.price * 100),
}));
export const categoriesObj = {
  hoodies: { headerTitle: 'Hoodies', content: homeProducts.slice(0, 2) },
  tshirts: { headerTitle: 'T-shirts', content: homeProducts.slice(2) },
};
