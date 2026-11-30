import { ArrowUpRight } from 'lucide-react';
import type { ReactNode } from 'react';
import type { CustomerOrderDetails } from '@/lib/shop/checkout/customerOrderStatus';

export default function CheckoutOrderDetails({
  details, trackingAction,
}: { details: CustomerOrderDetails; trackingAction?: ReactNode }) {
  const date = new Date(details.purchasedAt);
  const placedOn = Number.isFinite(date.getTime())
    ? new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' }).format(date)
    : null;

  return (
    <div className='mt-4 space-y-3'>
      <section aria-labelledby='confirmation-items' className='border-b border-white/15 pb-3'>
        <div className='flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1'>
          <h2 id='confirmation-items' className='text-sm font-semibold'>Order details</h2>
          {placedOn && (
            <time dateTime={details.purchasedAt} className='text-xs text-white/70'>{placedOn}</time>
          )}
        </div>
        {details.items.length ? (
          <ul className='mt-1 divide-y divide-white/10' role='list'>
            {details.items.map((item, index) => (
              <li key={index} className='grid grid-cols-[minmax(0,1fr)_auto] gap-3 py-2 text-sm'>
                <div className='min-w-0 [overflow-wrap:anywhere]'>
                  <p className='font-medium'>{item.title}</p>
                  <p className='mt-0.5 text-xs text-white/70'>
                    Qty {item.quantity}{item.options && ` · ${item.options}`}
                  </p>
                </div>
                {item.lineAmount && <span className='tabular-nums'>{item.lineAmount}</span>}
              </li>
            ))}
          </ul>
        ) : (
          <p className='mt-2 text-sm text-white/70'>Item details are unavailable.</p>
        )}
        {details.shippingAmount && (
          <dl className='flex flex-wrap justify-between gap-x-3 pt-2 text-xs text-white/75'>
            <dt>Shipping</dt><dd className='tabular-nums'>{details.shippingAmount}</dd>
          </dl>
        )}
      </section>
      {(!!details.packages?.length || trackingAction) && (
        <section aria-labelledby='confirmation-packages' className='border-b border-white/15 pb-2'>
          <h2 id='confirmation-packages' className='text-sm font-semibold'>Packages</h2>
          {!!details.packages?.length ? (
            <ul className='divide-y divide-white/10' role='list'>
              {details.packages.map((pack, index) => (
                <li key={index} className='flex flex-wrap items-center justify-between gap-x-3 gap-y-1 py-2 text-sm'>
                  <div className='min-w-0 [overflow-wrap:anywhere]'>
                    <p className='font-medium'>Package {index + 1}: {pack.status}</p>
                    {(pack.carrier || pack.trackingNumber) && (
                      <p className='text-xs text-white/70'>{[pack.carrier, pack.trackingNumber].filter(Boolean).join(' · ')}</p>
                    )}
                  </div>
                  {pack.trackingUrl && (
                    <a href={pack.trackingUrl} target='_blank' rel='noopener noreferrer'
                      className='inline-flex min-h-11 items-center gap-1.5 text-sm font-medium underline underline-offset-4 focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-white'>
                      Track package <ArrowUpRight size={15} aria-hidden='true' />
                    </a>
                  )}
                </li>
              ))}
            </ul>
          ) : (
            <p className='mt-2 text-sm text-white/70'>No tracking information yet.</p>
          )}
          {trackingAction}
        </section>
      )}
    </div>
  );
}
