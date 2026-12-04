import { create } from 'zustand';
import type { UserProfileDataInterface } from '@/lib/types/user-profile/main-user-profile';
import type { IUserShopProfile } from '@/lib/types/user-shop-interface';
import type { WishlistProduct, WishlistResponse } from '@/lib/wishlist/types';
import type { AuthState } from '@/stores/authStore';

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
const profile: UserProfileDataInterface | null =
  state === 'loading' || state === 'error'
    ? null
    : isEmpty
      ? { id: 'fixture-account', email: 'maya@example.test', first_name: 'Maya' }
      : fixtureProfile;
type ProfileFixtureState<T> = {
  isLoading: boolean;
  error: string | null;
  setProfileFromServer: () => Promise<void>;
} & T;

export const useUserMainProfileStore = create<
  ProfileFixtureState<{
    userMainProfile: UserProfileDataInterface | null;
    setUserMainProfile: (profile: UserProfileDataInterface | null) => void;
  }>
>((set) => ({
  userMainProfile: profile,
  isLoading: state === 'loading',
  error: state === 'error' ? 'Your profile could not load. Please try again.' : null,
  setProfileFromServer: async () => {},
  setUserMainProfile: (userMainProfile) => set({ userMainProfile }),
}));
export const fixtureShopProfile: IUserShopProfile = {
  status: 200,
  message: '',
  success: true,
  data: {
    first_name: 'Maya',
    last_name: 'Review',
    bio: '',
    profile_pic: '',
    username: fixtureProfile.username,
    shipping_address: '123 Fixture Lane',
    shipping_city: 'Test City',
    shipping_state: 'CA',
    shipping_country: 'US',
  },
};
export const useUserShopProfile = create<
  ProfileFixtureState<{
    userShopProfile: IUserShopProfile | null;
    setUserShopProfile: (profile: IUserShopProfile | null) => void;
  }>
>((set) => ({
  userShopProfile:
    state === 'loading' || state === 'error'
      ? null
      : isEmpty
        ? {
            ...fixtureShopProfile,
            data: {
              ...fixtureShopProfile.data,
              shipping_address: null,
              shipping_city: null,
              shipping_state: null,
              shipping_country: null,
            },
          }
        : fixtureShopProfile,
  isLoading: state === 'loading',
  error: state === 'error' ? 'Your shop details could not load. Please try again.' : null,
  setProfileFromServer: async () => {},
  setUserShopProfile: (userShopProfile) => set({ userShopProfile }),
}));
export const useAuthStore = create<
  Pick<AuthState, 'isAuthenticated' | 'accountOwnerId' | 'userSessionInfo' | 'setSessionState'>
>((set) => ({
  isAuthenticated: state !== 'signed-out',
  accountOwnerId: 'fixture-account',
  userSessionInfo: { user_id: 'fixture-account' },
  setSessionState: ({ isAuthenticated }) => set({ isAuthenticated }),
}));
export default useAuthStore;
const wishlistItems: WishlistProduct[] = [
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
function fixtureWishlist(data: WishlistProduct[]): WishlistResponse {
  return { status: 200, success: true, message: '', data, userId: 'fixture-account' };
}

const getWishlist = async () => {
  if (state === 'loading') return new Promise<void>(() => {});
  useWishlist.setState({
    wishlist: fixtureWishlist(state === 'empty' ? [] : wishlistItems),
    isLoading: false,
    error:
      state === 'error' || state === 'stale-error'
        ? 'Your wishlist could not refresh. Please try again.'
        : null,
    authRequired: state === 'signed-out',
  });
  if (state === 'error') useWishlist.setState({ wishlist: fixtureWishlist([]) });
};

type WishlistFixtureState = {
  wishlist: WishlistResponse | null;
  isLoading: boolean;
  error: string | null;
  authRequired: boolean;
  pendingProductIds: string[];
  getWishlist: () => Promise<void>;
  clearWishlist: () => void;
  removeWishlistItem: (id: string) => Promise<void>;
};

export const useWishlist = create<WishlistFixtureState>((set) => ({
  wishlist: null,
  isLoading: state === 'loading',
  error: null,
  authRequired: false,
  pendingProductIds: state === 'pending' ? ['fixture-product-1'] : [],
  getWishlist,
  clearWishlist: () => {},
  removeWishlistItem: async (id) => {
    set(({ wishlist }) =>
      wishlist
        ? { wishlist: { ...wishlist, data: wishlist.data.filter((item) => item.productId !== id) } }
        : {},
    );
  },
}));
export const useCartStore = create(() => ({
  addToCart: async () => ({ success: true }),
  conflicts: [],
  items: [],
}));
export const useCurrencyCookie = create(() => ({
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
