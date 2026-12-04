'use client';

import { use, useCallback, useEffect, useRef, useState } from 'react';
import CheckoutConfirmationView from '@/components/UI/Shop/Checkout/CheckoutConfirmationView';
import CheckOrderTracking from '@/components/UI/Shop/GlobalShopComponents/CheckOrderTracking';
import CheckoutAccessRecovery from '@/components/UI/Shop/Checkout/CheckoutAccessRecovery';
import CustomerRecoveryRequest from '@/components/UI/Shop/Checkout/CustomerRecoveryRequest';
import CustomerAddressCorrection from '@/components/UI/Shop/Checkout/CustomerAddressCorrection';
import {
  confirmationPollingPlan,
  createConfirmationPollingAllowance,
} from '@/lib/shop/checkout/confirmationPolling';
import {
  orderHistoryDetailPath,
  orderStatusBackLink,
  type OrderStatusLocation,
} from '@/lib/shop/checkout/customerOrderPaths';
import CheckoutStorageNotice from '@/components/UI/Shop/Checkout/CheckoutStorageNotice';
import RestoreOriginalCheckout from '@/components/UI/Shop/Checkout/RestoreOriginalCheckout';
import { useAuthStore } from '@/stores/authStore';
import { claimCurrentCheckout } from '@/lib/hooks/shopHooks/checkout/claimCurrentCheckout';
import { readCheckoutStatus } from '@/lib/hooks/shopHooks/checkout/readCheckoutStatus';
import { useCartStore } from '@/stores/shop_stores/cartStore';
import { useShopCheckoutStore } from '@/stores/shop_stores/checkoutStore';
import { clearLegacyCheckoutCaches } from '@/stores/shop_stores/checkoutStore/storage';
import { useDjangoOrderIntentStore } from '@/stores/shop_stores/checkoutStore/djangoOrderIntentStore';
import {
  captureCheckoutAttempt,
  clearCheckoutAttempt,
  isCurrentCheckoutAttempt,
} from '@/stores/shop_stores/checkoutStore/paypalIntentStore';
import {
  mapLedgerToProcessingState,
  type PayPalTxPaymentStatusResponse,
} from '@/lib/paypal/txLedger/mapLedgerToProcessingState';

type PageProps = {
  params: Promise<{ orderToken: string }>;
  searchParams: Promise<OrderStatusLocation & { view?: string | string[] }>;
};

type LookupResult = {
  orderToken: string;
  owner: string | null;
  outcome: 'access_required' | 'not_found' | null;
  error: string | null;
};

export default function CheckoutConfirmationPage({ params, searchParams }: PageProps) {
  const { orderToken } = use(params);
  const location = use(searchParams);
  const viewingEarlierOrder = location.view === 'details';
  const authenticatedOwner = useAuthStore((state) =>
    state.isAuthenticated ? state.accountOwnerId : null,
  );
  const [payloadOwner, setPayloadOwner] = useState<string | null | undefined>(undefined);
  const [payload, setPayload] = useState<PayPalTxPaymentStatusResponse | null>(null);
  const [lookupResult, setLookupResult] = useState<LookupResult | null>(null);
  const [cartError, setCartError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [copied, setCopied] = useState(false);
  const consumed = useRef(new Set<string>());
  const refreshStatus = useRef<(() => void) | null>(null);
  const consumePurchase = useCartStore((state) => state.consumePurchase);
  const data =
    payload?.orderToken === orderToken && payloadOwner === authenticatedOwner ? payload : null;
  const lookup =
    lookupResult?.orderToken === orderToken && lookupResult.owner === authenticatedOwner
      ? lookupResult
      : null;
  const state = data ? mapLedgerToProcessingState(data) : null;
  const paid = Boolean(data?.cartPurchase || data?.paidAmountLabel);
  const refunded = data?.status === 'refunded';
  const savedCheckoutAvailability =
    authenticatedOwner &&
    data?.status === 'intent_created' &&
    data.paymentProgressed === false &&
    !paid
      ? data.savedCheckoutAvailability
      : undefined;
  const canCheckTracking =
    data?.canViewOrderHistory &&
    ['sent_for_preparation', 'production_started', 'shipped', 'delivered'].some(
      (stage) => stage === state?.postPurchaseStage,
    );
  const refresh = () => refreshStatus.current?.();

  const consumeConfirmedPurchase = useCallback(
    async (purchase: NonNullable<PayPalTxPaymentStatusResponse['cartPurchase']>) => {
      if (purchase.orderId !== orderToken || consumed.current.has(purchase.orderId)) return;
      const attempt = captureCheckoutAttempt(orderToken);
      await consumePurchase(purchase.orderId, purchase.lines);
      consumed.current.add(purchase.orderId);
      // Returning to an older order must not erase the details of a newer checkout.
      if (attempt && isCurrentCheckoutAttempt(attempt)) {
        void clearLegacyCheckoutCaches();
        useDjangoOrderIntentStore.getState().clearDjangoOrderIntent();
        useShopCheckoutStore.getState().resetCheckoutToStoreDefaults();
        clearCheckoutAttempt(attempt);
      }
    },
    [consumePurchase, orderToken],
  );

  useEffect(() => {
    let cancelled = false;
    const allowance = createConfirmationPollingAllowance();
    let plan: ReturnType<typeof confirmationPollingPlan> = {
      phase: 'payment',
      delay: 5000,
      limit: 24,
    };
    let reading = false;
    let manualQueued = false;
    let hidden = document.hidden;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const controller = new AbortController();
    const schedule = () => {
      clearTimeout(timer);
      if (!plan || cancelled || document.hidden || reading || !allowance.canRead(plan)) return;
      timer = setTimeout(() => void poll(false), plan.delay);
    };
    const poll = async (manual: boolean) => {
      if (cancelled || (!manual && document.hidden)) return;
      if (reading) {
        if (manual) {
          manualQueued = true;
          setRefreshing(true);
        }
        return;
      }
      if (!manual && !allowance.takeRead(plan)) return;
      clearTimeout(timer);
      reading = true;
      if (manual) setRefreshing(true);
      try {
        if (authenticatedOwner && !viewingEarlierOrder)
          await claimCurrentCheckout();
        if (cancelled) return;
        const response = await readCheckoutStatus(orderToken, {
          signal: controller.signal,
        });
        if (cancelled) return;
        if (response.status === 403 || response.status === 404) {
          plan = null;
          setPayload(null);
          setLookupResult({
            orderToken,
            owner: authenticatedOwner,
            outcome: response.status === 403 ? 'access_required' : 'not_found',
            error: null,
          });
          setCartError(null);
          return;
        }
        const next = response.data;
        if (!next) throw new Error('Status unavailable');
        if (cancelled) return;
        setPayloadOwner(authenticatedOwner);
        setPayload(next);
        setLookupResult(null);
        if (next.cartPurchase && !viewingEarlierOrder) {
          try {
            await consumeConfirmedPurchase(next.cartPurchase);
            if (!cancelled) setCartError(null);
          } catch {
            console.warn('[checkout] Cart update pending');
            if (!cancelled)
              setCartError(
                'Your payment is confirmed, but this device’s cart could not be updated. Keep this page open and try again.',
              );
          }
        }
        plan = confirmationPollingPlan(next, mapLedgerToProcessingState(next).flowStatus);
      } catch {
        if (cancelled || controller.signal.aborted) return;
        console.warn('[checkout] Status unavailable');
        setLookupResult({
          orderToken,
          owner: authenticatedOwner,
          outcome: null,
          error: 'We couldn’t load the order status. Please try again.',
        });
      } finally {
        reading = false;
        if (!cancelled) {
          if (manualQueued) {
            manualQueued = false;
            void poll(true);
          } else {
            if (manual) setRefreshing(false);
            schedule();
          }
        }
      }
    };
    const onVisibilityChange = () => {
      if (hidden === document.hidden) return;
      hidden = document.hidden;
      clearTimeout(timer);
      if (!hidden && !reading && allowance.canRead(plan)) {
        void poll(false);
      }
    };
    const requestRefresh = () => void poll(true);
    refreshStatus.current = requestRefresh;
    document.addEventListener('visibilitychange', onVisibilityChange);
    void poll(true);
    return () => {
      cancelled = true;
      manualQueued = false;
      if (refreshStatus.current === requestRefresh) refreshStatus.current = null;
      controller.abort();
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [orderToken, consumeConfirmedPurchase, authenticatedOwner, viewingEarlierOrder]);

  const downloadReceipt = () => {
    if (!state?.receiptLink || !state.receiptFileName) return;
    // Native attachment downloads follow the authorized redirect without CORS or PDF buffering.
    const link = document.createElement('a');
    link.href = state.receiptLink;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.click();
  };

  return (
    <CheckoutConfirmationView
      orderToken={orderToken}
      state={state}
      paid={paid}
      hasData={Boolean(data)}
      accessRequired={lookup?.outcome === 'access_required'}
      orderNotFound={lookup?.outcome === 'not_found'}
      refunded={refunded}
      lookupError={lookup?.error}
      cartError={viewingEarlierOrder || !data ? null : cartError}
      refreshing={refreshing}
      fulfillmentCheckedAt={data?.fulfillmentCheckedAt}
      orderDetails={data?.orderDetails}
      trackingAction={
        canCheckTracking ? (
          <CheckOrderTracking
            key={orderToken}
            orderToken={orderToken}
            onChecked={refresh}
            className='mt-1'
            buttonClassName='inline-flex min-h-11 items-center gap-2 text-sm font-medium underline underline-offset-4 focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-white disabled:opacity-55'
            messageClassName='text-xs leading-5 text-white/75 empty:hidden'
          />
        ) : undefined
      }
      backLink={data?.canViewOrderHistory ? orderStatusBackLink(orderToken, location) : null}
      orderHistoryLink={
        data?.canViewOrderHistory
          ? `${orderHistoryDetailPath(orderToken, location)}#delivery-updates`
          : null
      }
      copied={copied}
      storageNotice={<CheckoutStorageNotice />}
      resumeCheckout={
        savedCheckoutAvailability === 'available' ? (
          <RestoreOriginalCheckout
            key={`${orderToken}:${authenticatedOwner}`}
            orderToken={orderToken}
          />
        ) : savedCheckoutAvailability === 'incomplete' ? (
          <p className='text-sm leading-6 text-white/75'>
            This saved checkout is missing details needed to continue. Keep your order reference if
            you contact support.
          </p>
        ) : null
      }
      recovery={
        <CheckoutAccessRecovery
          key={`${orderToken}:${authenticatedOwner ?? 'guest'}`}
          orderToken={orderToken}
          onVerified={refresh}
        />
      }
      addressCorrectionState={data?.addressCorrection}
      addressCorrection={
        data?.addressCorrection && (
          <CustomerAddressCorrection
            key={`${orderToken}:${authenticatedOwner ?? 'guest'}`}
            orderToken={orderToken}
            state={data.addressCorrection}
            onRefresh={refresh}
          />
        )
      }
      recoveryRequest={
        data?.recoveryRequest && (
          <CustomerRecoveryRequest
            key={`${orderToken}:${authenticatedOwner ?? 'guest'}`}
            orderToken={orderToken}
            state={data.recoveryRequest}
            onRefresh={refresh}
          />
        )
      }
      onRefresh={refresh}
      onDownload={() => void downloadReceipt()}
      onCopy={() => {
        void navigator.clipboard.writeText(state?.supportReference ?? orderToken).then(
          () => setCopied(true),
          () => setCopied(false),
        );
      }}
    />
  );
}
