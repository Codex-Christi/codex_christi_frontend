'use client';

import dynamic from 'next/dynamic';
import Link from 'next/link';
import type { FC } from 'react';
import { FaAngleRight } from 'react-icons/fa6';
import CustomShopLink from '../../HelperComponents/CustomShopLink';
import { Button } from '@/components/UI/primitives/button';
import { Skeleton } from '@/components/UI/primitives/skeleton';
import { formatOrderMoney, type OrderPreviewTotals } from '@/lib/shop/checkout/orderMoney';
import { useCartStore } from '@/stores/shop_stores/cartStore';

type OrderSummaryProps = {
  /** ISO-3 destination country code, e.g. 'USA', 'GBR', 'CAN'. Defaults to 'USA'. */
  countryIso3?: string;
  checkoutBlocked?: boolean;
  totals: OrderPreviewTotals | null;
  quotePending?: boolean;
  quoteError?: string | null;
  onRetryQuote?: () => void;
};

const DeliveryCountryDropdown = dynamic(() => import('../../Index/CountryDropDownClientFloating'));

const OrderSummary: FC<OrderSummaryProps> = ({
  countryIso3 = 'USA',
  checkoutBlocked = false,
  totals,
  quotePending = false,
  quoteError,
  onRetryQuote,
}) => {
  const hasConflicts = useCartStore((state) => state.conflicts.length > 0);
  const canCheckout = Boolean(
    totals && !hasConflicts && !checkoutBlocked && !quotePending && !quoteError,
  );
  const statusMessage = hasConflicts
    ? 'Please review the highlighted cart changes before checkout.'
    : quotePending
      ? 'Checking item availability and shipping…'
      : (quoteError ?? 'Please remove unavailable items or choose another option before checkout.');
  const price = (amount?: number) => {
    if (quotePending)
      return (
        <Skeleton
          aria-hidden='true'
          className='inline-block h-3 w-16 max-w-full animate-none rounded-sm bg-white/20'
        />
      );
    return totals && amount != null ? formatOrderMoney(amount, totals.currency) : '—';
  };
  const checkoutLabel = (
    <>
      <span className='min-w-0'>Proceed to Checkout</span>
      <FaAngleRight aria-hidden='true' className='shrink-0' size={20} />
    </>
  );

  return (
    <section className='flex w-full min-w-0 max-w-full select-none flex-col rounded-[20px] bg-[#3D3D3D4D] px-4 py-6 text-white backdrop-blur-[5px] sm:px-5 sm:py-8 lg:sticky lg:top-6 lg:self-start'>
      {/* Header */}
      <h1 className='mb-4 min-w-0 break-words text-left font-ocr text-[clamp(1.5rem,4vw,2rem)] font-light leading-snug text-white'>
        Order Summary
      </h1>

      <div className='grid min-w-0 grid-cols-[minmax(0,1fr)_minmax(0,1fr)] items-start gap-3 pt-6 text-lg font-semibold'>
        <span className='min-w-0 break-words'>Subtotal</span>
        <div className='min-w-0 text-right [overflow-wrap:anywhere]'>
          {price(totals?.retailPriceTotalNum)}
        </div>
      </div>

      <div className='grid min-w-0 grid-cols-[minmax(0,1fr)_minmax(0,1fr)] items-start gap-3 pt-2 text-base font-semibold'>
        <span className='min-w-0 break-words'>
          Est. Shipping Fee <span className='font-extrabold'>**</span>
        </span>
        <div className='min-w-0 text-right [overflow-wrap:anywhere]'>
          {price(totals?.shippingPriceNum)}
        </div>
      </div>
      <div className='mt-4 min-h-10 min-w-0 break-words text-sm leading-5 text-white/80'>
        {canCheckout ? (
          <p>
            <span className='font-extrabold'>**</span> Shipping fee varies by location.
            <br />
            <Link
              className='text-blue-200 underline underline-offset-2'
              href='/shop/help/shipping-rates-and-supported-countries'
              target='_blank'
            >
              Learn more
            </Link>
          </p>
        ) : (
          <p role='status'>{statusMessage}</p>
        )}
      </div>

      <div className='mt-3 grid min-w-0 grid-cols-[minmax(0,1fr)_minmax(0,1fr)] items-start gap-3 border-t border-white/10 pt-6 text-lg font-semibold'>
        <span className='min-w-0 break-words'>Estimated Total</span>
        <div className='min-w-0 text-right [overflow-wrap:anywhere]'>
          {price(totals?.totalPriceNum)}
        </div>
      </div>

      {quoteError && !quotePending && (
        <div className='mt-3 space-y-3'>
          <button type='button' className='underline underline-offset-4' onClick={onRetryQuote}>
            Try again
          </button>
          <DeliveryCountryDropdown
            initialIso3={countryIso3}
            wrapperClassName=''
            classNames={{
              trigger:
                'flex min-h-10 w-full min-w-0 max-w-full items-center gap-2 rounded-md border border-white/20 bg-black/40 px-3 text-white',
              popover: 'w-[min(320px,calc(100vw-2rem))] p-0 !z-[500]',
            }}
          />
        </div>
      )}
      <Button
        asChild={canCheckout}
        type={canCheckout ? undefined : 'button'}
        disabled={canCheckout ? undefined : true}
        className='mt-6 flex h-auto min-h-14 w-full min-w-0 items-center justify-center gap-2 whitespace-normal rounded-3xl bg-white px-3 py-4 text-center text-base text-black hover:bg-gray-200 sm:text-lg'
      >
        {canCheckout ? (
          <CustomShopLink href='/shop/checkout'>{checkoutLabel}</CustomShopLink>
        ) : (
          checkoutLabel
        )}
      </Button>
    </section>
  );
};

export default OrderSummary;
