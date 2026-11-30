import React from 'react';
import { createRoot } from 'react-dom/client';
import Shop from '@/app/shop/page';
import AllCategories from '@/components/UI/Shop/Categories/AllCategories';
import CategoryPageView from '@/app/shop/category/[id]/CategoryPageView';
import SearchPage from '@/app/shop/search/page';
import ProductDetailsShell from '@/components/UI/Shop/ProductDetails/ProductDetailsShell';
import { ProductDescriptionSection } from '@/components/UI/Shop/ProductDetails/ProductStaticSections';
import CartPage from '@/app/shop/cart/page';
import WishlistPage from '@/app/shop/my-wishlist/page';
import ShopNav from '@/components/UI/Shop/Nav/Navbar';
import Footer from '@/components/UI/Shop/Footer';
import CometsContainer from '@/components/UI/general/CometsContainer';
import { CurrencyCookieProvider } from '@/lib/utils/shop/globalFXProductPrice/currencyCookieStore';
import { useCartStore } from '@/stores/shop_stores/cartStore';
import useAuthStore from '@/stores/authStore';
import { Toaster } from '@/components/UI/primitives/sonner';
import { getProductOptionLayout } from '@/lib/merchizeStorefront/productOptionLayout';
import { product, productId, variants, lines, scenario, products } from './storefront-fixtures';

declare global {
  interface Window {
    __storefrontReview: {
      cart: () => { variantId: string; quantity: number }[];
      products: string[];
    };
  }
}
const state = scenario();
const inCart = location.pathname === '/shop/cart';
useAuthStore.setState({
  isAuthenticated: location.pathname.includes('wishlist'),
  accountOwnerId: 'synthetic-user',
  status: location.pathname.includes('wishlist') ? 'authenticated' : 'anonymous',
  userSessionInfo: location.pathname.includes('wishlist') ? { user_id: 'synthetic-user' } : null,
});
const save = async () => {
  if (state === 'write-error') throw new Error('This change could not be saved. Please try again.');
};
useCartStore.setState({
  owner: 'guest',
  hydrated: state !== 'hydrating',
  variants: inCart && state !== 'empty' ? lines : [],
  conflicts:
    state === 'conflict'
      ? [
          {
            variantId: lines[0].variantId,
            title: lines[0].title,
            localQuantity: 2,
            remoteQuantity: 3,
            line: lines[0],
          },
        ]
      : [],
  syncStatus: state === 'offline' ? 'offline' : 'idle',
  storageError:
    state === 'storage-error' ? 'Device storage is unavailable. Please try again.' : null,
  syncError: null,
  addToCart: async (line) => {
    await save();
    const all = useCartStore.getState().variants;
    const found = all.find((item) => item.variantId === line.variantId);
    useCartStore.setState({
      variants: found
        ? all.map((item) =>
            item === found ? { ...item, quantity: item.quantity + line.quantity } : item,
          )
        : [...all, line],
    });
  },
  reduceFromCart: async (id, amount = 1) => {
    await save();
    useCartStore.setState({
      variants: useCartStore
        .getState()
        .variants.map((item) =>
          item.variantId === id ? { ...item, quantity: Math.max(1, item.quantity - amount) } : item,
        ),
    });
  },
  removeFromCart: async (id) => {
    await save();
    useCartStore.setState({
      variants: useCartStore.getState().variants.filter((item) => item.variantId !== id),
    });
  },
  resolveConflict: async (id, choice) => {
    await save();
    const data = useCartStore.getState();
    useCartStore.setState({
      conflicts: data.conflicts.filter((item) => item.variantId !== id),
      variants: data.variants.map((item) =>
        item.variantId === id ? { ...item, quantity: choice === 'remote' ? 3 : 2 } : item,
      ),
    });
  },
  retrySync: async () => {
    await save();
    useCartStore.setState({ storageError: null, syncStatus: 'idle' });
  },
});
const wishlistItems = products.map((item, i) => ({
  productId: item.id,
  title: item.title,
  image: item.image,
  price: item.price,
  available: i !== 3,
  slug: item.slug,
}));
let wishlist = state === 'empty' ? [] : wishlistItems;
window.fetch = async (input, init) => {
  const url = String(input);
  if (url.includes('/variants')) {
    if (state === 'loading') return new Promise(() => {});
    if (state === 'error')
      return Response.json(
        { error: 'Product options are temporarily unavailable.' },
        { status: 400 },
      );
    return Response.json({
      data:
        state === 'unavailable'
          ? []
          : variants.map((v) => ({
              ...v,
              image_uris:
                state === 'many-images'
                  ? Array.from({ length: 6 }, (_, index) => `/fixture/front.png?view=${index}`)
                  : v.image_uris,
              product: url.split('/products/')[1]?.split('/')[0] || productId,
            })),
      countryName: 'United States',
      unavailabilityReason: state === 'unavailable' ? 'shipping_unavailable' : null,
    });
  }
  if (url.includes('/wishlist')) {
    if (state === 'denied')
      return Response.json(
        { success: false, message: 'Sign in to view your wishlist.' },
        { status: 401 },
      );
    if (state === 'error')
      return Response.json(
        { success: false, message: 'Your wishlist is temporarily unavailable.' },
        { status: 503 },
      );
    if (state === 'loading') return new Promise(() => {});
    if (init?.method === 'POST') {
      if (state === 'write-error')
        return Response.json(
          { success: false, message: 'We could not update your wishlist. Please try again.' },
          { status: 503 },
        );
      const body = JSON.parse(String(init.body));
      wishlist = wishlist.filter((item) => !body.product_ids.includes(item.productId));
      return Response.json({
        success: true,
        message: 'Wishlist updated',
        userId: 'synthetic-user',
      });
    }
    return Response.json({
      success: true,
      status: 200,
      message: 'Saved products',
      userId: 'synthetic-user',
      data: wishlist,
    });
  }
  if (url.includes('search-index'))
    return Response.json({
      products: products.map((p) => ({ id: p.id, title: p.title, image: p.image, price: p.price })),
      truncated: false,
    });
  if (url.includes('currency/multiplier'))
    return Response.json({ multiplier: 1, currency: 'USD', currency_symbol: '$' });
  throw new Error('Unmocked local review request');
};
window.__storefrontReview = {
  cart: () =>
    useCartStore.getState().variants.map(({ variantId, quantity }) => ({ variantId, quantity })),
  products: products.map((p) => p.id),
};
function View() {
  const path = location.pathname;
  if (path === '/shop') return <Shop />;
  if (path === '/shop/categories' || path === '/shop/categories/all') return <AllCategories />;
  if (path.startsWith('/shop/category/'))
    return <CategoryPageView categoryName='hoodies' page={path.includes('/page/') ? 2 : 1} />;
  if (path.startsWith('/shop/search'))
    return (
      <SearchPage
        searchParams={Object.fromEntries(new URLSearchParams(location.search)) as never}
      />
    );
  if (path.startsWith('/shop/product/'))
    return (
      <ProductDetailsShell
        productId={productId}
        fetchedProductData={{ productMetaData: product, productVariants: [] }}
        initialImageUrls={['/fixture/front.png', '/fixture/back.png', '/fixture/detail.png']}
        optionLayoutHints={getProductOptionLayout(variants)}
        descriptionSection={
          <ProductDescriptionSection description='<h2>Made for everyday wear</h2><p>A soft cotton blend with embroidered detail. Made to order after checkout.</p><h3>Size chart</h3><table><thead><tr><th>Size</th><th>Chest width</th><th>Body length</th></tr></thead><tbody><tr><td>M</td><td>56 cm</td><td>71 cm</td></tr><tr><td>L</td><td>61 cm</td><td>74 cm</td></tr></tbody></table>' />
        }
      />
    );
  if (inCart) return <CartPage />;
  if (path.includes('wishlist')) return <WishlistPage />;
  return (
    <main className='p-8'>
      <h1>Local destination preview</h1>
      <p>The link reached its destination.</p>
    </main>
  );
}
createRoot(document.getElementById('root')!).render(
  <CurrencyCookieProvider
    serverSideData={{
      v: 1,
      iso3: 'USA',
      updatedAt: 0,
      fx: { multiplier: 1, currency: 'USD', currency_symbol: '$' },
    }}
  >
    <CometsContainer cometMotion='static'>
      <ShopNav />
      <View />
      <Footer />
    </CometsContainer>
    <Toaster />
  </CurrencyCookieProvider>,
);
