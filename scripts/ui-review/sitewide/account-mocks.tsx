import { create } from 'zustand';
const state = new URLSearchParams(location.search).get('state') || 'populated';
export const fixtureState = state;
export const fixtureProfile = {
  id: 'fixture-account',
  first_name: 'Maya',
  last_name: 'Review',
  email: 'maya@example.test',
  username: 'maya_review',
  country: 'US',
  bio: 'A synthetic profile for local interface review.',
  gender: 'female',
  mobile_phone: '+12025550123',
  date_of_birth: '1995-04-16',
  website: 'https://example.test',
  profile_pic: null,
};
const isEmpty = state === 'empty';
const profile =
  state === 'loading' || state === 'error'
    ? null
    : isEmpty
      ? { id: 'fixture-account', email: 'maya@example.test', first_name: 'Maya' }
      : fixtureProfile;
export const useUserMainProfileStore = create<any>((set) => ({
  userMainProfile: profile,
  isLoading: state === 'loading',
  error: state === 'error' ? 'Your profile could not load. Please try again.' : null,
  setProfileFromServer: async () => {},
  setUserMainProfile: (p: any) => set({ userMainProfile: p }),
}));
const shopProfile = {
  data: {
    first_name: 'Maya',
    last_name: 'Review',
    shipping_address: '123 Fixture Lane',
    shipping_city: 'Test City',
    shipping_state: 'CA',
    shipping_country: 'US',
  },
};
export const useUserShopProfile = create<any>((set) => ({
  userShopProfile:
    state === 'loading' || state === 'error'
      ? null
      : isEmpty
        ? { data: { first_name: 'Maya', last_name: 'Review' } }
        : shopProfile,
  isLoading: state === 'loading',
  error: state === 'error' ? 'Your shop details could not load. Please try again.' : null,
  setProfileFromServer: async () => {},
  setUserShopProfile: (p: any) => set({ userShopProfile: p }),
}));
export const useAuthStore = create<any>((set) => ({
  isAuthenticated: state !== 'signed-out',
  accountOwnerId: 'fixture-account',
  userSessionInfo: { user_id: 'fixture-account' },
  setSessionState: (p: any) => set({ isAuthenticated: p.isAuthenticated }),
}));
export default useAuthStore;
const wishlistItems = [
  {
    productId: 'fixture-product-1',
    title: 'Faith in action — a deliberately long saved product name for wrapping',
    image: '/media/favicons/brand-180.png',
    price: 25,
    available: true,
  },
  {
    productId: 'fixture-product-2',
    title: 'Saved product no longer available',
    image: null,
    price: null,
    available: false,
  },
];
const getWishlist = async () => {
  if (state === 'loading') return new Promise<void>(() => {});
  useWishlist.setState({
    wishlist: { data: state === 'empty' ? [] : wishlistItems, userId: 'fixture-account' },
    isLoading: false,
    error:
      state === 'error' || state === 'stale-error'
        ? 'Your wishlist could not refresh. Please try again.'
        : null,
    authRequired: state === 'signed-out',
  });
  if (state === 'error')
    useWishlist.setState({ wishlist: { data: [], userId: 'fixture-account' } });
};
export const useWishlist = create<any>((set) => ({
  wishlist: null,
  isLoading: state === 'loading',
  error: null,
  authRequired: false,
  pendingProductIds: state === 'pending' ? ['fixture-product-1'] : [],
  getWishlist,
  clearWishlist: () => {},
  removeWishlistItem: async (id: string) => {
    set((s: any) => ({
      wishlist: { ...s.wishlist, data: s.wishlist.data.filter((x: any) => x.productId !== id) },
    }));
  },
}));
export const useCartStore = create<any>(() => ({
  addToCart: async () => ({ success: true }),
  conflicts: [],
  items: [],
}));
export const useCurrencyCookie = create<any>(() => ({
  fx: { currency: 'USD', currency_symbol: '$' },
  country: 'USA',
  iso3: 'USA',
  changeCountry: () => {},
  convertUSDCents: (c: number) => c,
  init: () => {},
}));
export function isGuestSession() {
  return false;
}
export async function clearPrivateClientState() {}
export function publishSessionChange() {}
