import { create } from 'zustand';
import { CartController, initialCartView, type CartView } from '@/lib/cart/controller';
import { CartRepository } from '@/lib/cart/repository';
import type {
  CartCheckoutSnapshot,
  CartOwner,
  CartPurchaseLine,
  CartVariant,
} from '@/lib/cart/types';

export type { CartVariant, VariantDetail, VariantOption } from '@/lib/cart/types';

export type CartSyncPage = 'browse' | 'cart' | 'checkout' | 'outside-shop';

const BROWSE_POLL_MS = 120_000;
const UNFOCUSED_BROWSE_POLL_MS = 300_000;
const CART_POLL_MS = 30_000;
const UNFOCUSED_CART_POLL_MS = 60_000;
const FOREGROUND_EVENT_WINDOW_MS = 150;

function cartPollInterval(page: CartSyncPage, focused: boolean) {
  if (page === 'browse') return focused ? BROWSE_POLL_MS : UNFOCUSED_BROWSE_POLL_MS;
  if (page === 'cart' && !focused) return UNFOCUSED_CART_POLL_MS;
  return CART_POLL_MS;
}

interface CartState extends CartView {
  addToCart: (line: CartVariant) => Promise<void>;
  setQuantity: (variantId: string, quantity: number) => Promise<void>;
  reduceFromCart: (variantId: string, quantity?: number) => Promise<void>;
  removeFromCart: (variantId: string) => Promise<void>;
  clearCart: () => Promise<void>;
  resolveConflict: (variantId: string, choice: 'local' | 'remote') => Promise<void>;
  retrySync: () => Promise<void>;
  createCheckoutSnapshot: () => CartCheckoutSnapshot;
  recordCheckout: (orderId: string, snapshot: CartCheckoutSnapshot) => Promise<void>;
  consumePurchase: (orderId: string, lines: CartPurchaseLine[]) => Promise<void>;
}

let broadcast: (() => void) | undefined;
export const cartController = new CartController(
  new CartRepository(undefined, undefined, () => broadcast?.()),
  (view) => useCartStore.setState(view),
);

export const useCartStore = create<CartState>(() => ({
  ...initialCartView,
  addToCart: (line) => cartController.command({ type: 'add', line }),
  setQuantity: (variantId, quantity) =>
    cartController.command({ type: 'setQuantity', variantId, quantity }),
  reduceFromCart: (variantId, quantity = 1) => cartController.reduce(variantId, quantity),
  removeFromCart: (variantId) => cartController.command({ type: 'remove', variantId }),
  clearCart: () => cartController.command({ type: 'clear' }),
  resolveConflict: (variantId, choice) => cartController.resolveConflict(variantId, choice),
  retrySync: () => cartController.retry(),
  createCheckoutSnapshot: () => cartController.checkoutSnapshot(),
  recordCheckout: (orderId, snapshot) => cartController.recordCheckout(orderId, snapshot),
  consumePurchase: (orderId, lines) => cartController.consumePurchase(orderId, lines),
}));

export function connectCartLifecycle(
  readSession: () => { owner: CartOwner | null; authenticated: boolean },
  subscribe: (listener: () => void) => () => void,
  initialPage: CartSyncPage,
) {
  let page = initialPage;
  let pollTimer: ReturnType<typeof setTimeout> | undefined;
  let pageEnteredAt = performance.now();
  let lastRefreshAt = -Infinity;
  const syncSession = () => {
    const session = readSession();
    void cartController.activate(session.owner, session.authenticated);
  };
  let channel: BroadcastChannel | undefined;
  try {
    channel = new BroadcastChannel('codex-cart');
    channel.onmessage = () => {
      void cartController.refresh();
    };
    broadcast = () => channel?.postMessage('changed');
  } catch {
    /* IndexedDB transactions still preserve writes when messaging is unavailable. */
  }
  const refresh = () => {
    if (document.visibilityState !== 'hidden') {
      lastRefreshAt = performance.now();
      void cartController.refresh();
      cartController.schedule(0);
    }
  };
  const resetPoll = () => {
    clearTimeout(pollTimer);
    if (document.visibilityState === 'hidden') return;
    const interval = cartPollInterval(page, document.hasFocus());
    // Repeated focus events should not postpone the next check without a refresh.
    const dueAt = Math.max(pageEnteredAt, lastRefreshAt) + interval;
    pollTimer = setTimeout(() => {
      refresh();
      resetPoll();
    }, Math.max(0, dueAt - performance.now()));
  };
  const onForeground = () => {
    if (performance.now() - lastRefreshAt >= FOREGROUND_EVENT_WINDOW_MS) refresh();
    resetPoll();
  };
  const onNetworkChange = () => {
    refresh();
    resetPoll();
  };
  const unsubscribe = subscribe(syncSession);
  window.addEventListener('online', onNetworkChange);
  window.addEventListener('offline', onNetworkChange);
  window.addEventListener('blur', resetPoll);
  window.addEventListener('focus', onForeground);
  document.addEventListener('visibilitychange', onForeground);
  resetPoll();
  syncSession();
  return {
    setPage(nextPage: CartSyncPage) {
      if (page === nextPage) return;
      page = nextPage;
      pageEnteredAt = performance.now();
      if (page === 'cart' && useCartStore.getState().hydrated) refresh();
      resetPoll();
    },
    dispose() {
      unsubscribe();
      channel?.close();
      broadcast = undefined;
      clearTimeout(pollTimer);
      cartController.dispose();
      window.removeEventListener('online', onNetworkChange);
      window.removeEventListener('offline', onNetworkChange);
      window.removeEventListener('blur', resetPoll);
      window.removeEventListener('focus', onForeground);
      document.removeEventListener('visibilitychange', onForeground);
    },
  };
}
