import React from 'react';
import { createRoot } from 'react-dom/client';
import Checkout from '@/components/UI/Shop/Checkout/ProductCheckout';
import { CheckoutPaymentView } from '@/components/UI/Shop/Checkout/PaymentSection';
import { CheckoutOrderSummaryView } from '@/components/UI/Shop/Checkout/CheckoutPageOrderSummary';
import { DjangoOrderIntentOtpModal } from '@/components/UI/Shop/Checkout/UserCheckoutSummary/DjangoOrderIntentOtpModal';
import Confirmation from '@/components/UI/Shop/Checkout/CheckoutConfirmationView';
import OrderDesk from '@/app/shop/track-order/_components/OrderDesk';
import AccountDetail from '@/app/shop/account-overview/order-history/[orderToken]/page';
import { CurrencyCookieProvider } from '@/lib/utils/shop/globalFXProductPrice/currencyCookieStore';
import { useAuthStore } from '@/stores/authStore';
import { useCartStore } from '@/stores/shop_stores/cartStore';
import { useShopCheckoutStore } from '@/stores/shop_stores/checkoutStore';
import { useDjangoOrderIntentStore } from '@/stores/shop_stores/checkoutStore/djangoOrderIntentStore';
import { cart, quote, contact, confirmed, detailPath, buyer, token } from './fixtures.mjs';

const { pathname } = location;
const screen = new URLSearchParams(location.search).get('state');
const signedIn = pathname === detailPath;
const noop = () => {};
await Promise.all([
  useShopCheckoutStore.persist.rehydrate(),
  useDjangoOrderIntentStore.persist.rehydrate(),
]);
useAuthStore.setState({
  status: signedIn ? 'authenticated' : 'anonymous',
  isAuthenticated: signedIn,
  accountOwnerId: signedIn ? buyer : null,
  expiresAt: Date.now() + 600000,
});
useCartStore.setState({ hydrated: true, variants: cart, conflicts: [], owner: 'guest' });
useShopCheckoutStore.setState({
  first_name: '',
  last_name: '',
  email: '',
  delivery_address: {
    ...Object.fromEntries(Object.keys(contact.delivery_address).map((k) => [k, null])),
    shipping_country: 'USA',
  },
});
const record = (name) => () => {
  document.body.dataset.lastAction = name;
};
async function content() {
  if (signedIn)
    return (
      <main className='mx-auto w-full max-w-4xl px-4 py-5'>
        {await AccountDetail({
          params: Promise.resolve({ orderToken: token }),
          searchParams: Promise.resolve({}),
        })}
      </main>
    );
  if (pathname === '/shop/track-order') return <OrderDesk />;
  if (pathname.includes('/confirmation/'))
    return (
      <Confirmation
        orderToken={token}
        paid
        hasData
        state={confirmed}
        orderHistoryLink={detailPath + '#delivery-updates'}
        onRefresh={record('refresh')}
        onCopy={record('copy')}
        onDownload={record('receipt')}
      />
    );
  if (screen === 'payment')
    return (
      <main className='mx-auto max-w-[1280px] px-3 py-6 sm:px-5'>
        <h1>Checkout</h1>
        <div className='grid items-start gap-5 lg:grid-cols-[minmax(0,1.35fr)_minmax(20rem,1fr)]'>
          <CheckoutOrderSummaryView
            reviewLines={quote.reviewLines}
            prices={quote.finalPricesWithShippingFee}
          />
          <section className='min-w-0 p-4 sm:p-6'>
            <CheckoutPaymentView
              cart={cart}
              checkout={contact}
              details={quote}
              canContinue
              onEdit={noop}
              onRefreshQuote={noop}
              onVerificationRequired={noop}
              renderPayment={() => <p data-mocked-payment>Test payment method</p>}
            />
          </section>
        </div>
      </main>
    );
  return (
    <>
      <Checkout />
      {screen === 'verification' && (
        <DjangoOrderIntentOtpModal
          isOpen
          title='Verify your email'
          email={contact.email}
          onOpenChange={noop}
          onComplete={async () => {
            throw Error('Test rejection');
          }}
          onResendOTP={noop}
        />
      )}
    </>
  );
}
createRoot(document.getElementById('root')).render(
  <CurrencyCookieProvider
    serverSideData={{
      v: 1,
      iso3: 'USA',
      fx: { multiplier: 1, currency: 'USD', currency_symbol: '$' },
      updatedAt: 0,
    }}
  >
    {await content()}
  </CurrencyCookieProvider>,
);
