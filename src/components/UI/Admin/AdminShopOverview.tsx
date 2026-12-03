import Link from 'next/link';
import { ArrowRight, ClipboardList, CreditCard, Store, Truck, Webhook } from 'lucide-react';
import {
  ADMIN_DELIVERY_RECONCILIATION_PATH,
  ADMIN_PAID_ORDER_RECOVERY_PATH,
} from '@/lib/admin/admin-paths';
import type { ShopOpsDataTargetView } from '@/lib/prisma/shop/shopOpsDataTarget';
import AdminGlassPanel from './dashboard/AdminGlassPanel';

type QueueTotal = {
  label: string;
  href: string;
  count: number | null;
};

type ShopOverviewProps = {
  target: ShopOpsDataTargetView;
  openRecovery: number | null;
  deliveryAttention: number | null;
  releasedOrders: number | null;
  paypalReview: number | null;
};

const linkFocus =
  'focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-cyan-200';

export default function AdminShopOverview({
  target,
  openRecovery,
  deliveryAttention,
  releasedOrders,
  paypalReview,
}: ShopOverviewProps) {
  const sections = [
    {
      title: 'Paid order recovery',
      icon: ClipboardList,
      totals: [
        {
          label: 'Open orders',
          count: openRecovery,
          href: `${ADMIN_PAID_ORDER_RECOVERY_PATH}?status=open`,
        },
      ],
    },
    {
      title: 'Delivery & reconciliation',
      icon: Truck,
      totals: [
        {
          label: 'Needs attention',
          count: deliveryAttention,
          href: ADMIN_DELIVERY_RECONCILIATION_PATH,
        },
        {
          label: 'All released',
          count: releasedOrders,
          href: `${ADMIN_DELIVERY_RECONCILIATION_PATH}?view=all`,
        },
      ],
    },
    {
      title: 'PayPal reconciliation',
      icon: CreditCard,
      totals: [
        {
          label: 'In current review',
          count: paypalReview,
          href: '/admin/shop/paypal-reconciliation',
        },
      ],
      note: 'Current batch only, not a total for all payments.',
    },
  ] satisfies Array<{ title: string; icon: typeof Truck; totals: QueueTotal[]; note?: string }>;

  const tools = [
    { label: 'PayPal webhooks', href: '/admin/shop/paypal-webhooks', icon: Webhook },
    { label: 'Storefront health', href: '/admin/shop/storefront-data-health', icon: Store },
  ];

  return (
    <div className='mx-auto w-full max-w-[1500px] space-y-5 px-3 pb-6 pt-4 sm:px-5'>
      <section aria-labelledby='shop-queues'>
        <div className='mb-3 flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1'>
          <h2 id='shop-queues' className='text-base font-semibold text-white'>
            Order queues
          </h2>
          <p className='text-sm text-slate-300'>
            {!target.aligned
              ? 'Shop data target unavailable'
              : target.target === 'prod'
                ? 'Production data'
                : 'Development data'}
          </p>
        </div>
        <div className='grid gap-3 md:grid-cols-3'>
          {sections.map(({ title, icon: Icon, totals, note }) => (
            <AdminGlassPanel key={title} className='min-w-0 overflow-hidden'>
              <h3 className='flex items-center gap-2 px-4 py-3 text-sm font-semibold text-white'>
                <Icon size={16} className='shrink-0 text-cyan-200' aria-hidden='true' />
                {title}
              </h3>
              <ul className='divide-y divide-white/10 border-t border-white/10'>
                {totals.map(({ label, href, count }) => (
                  <li key={label}>
                    <Link
                      href={href}
                      prefetch={false}
                      className={`flex min-h-11 flex-wrap items-center justify-between gap-x-3 gap-y-1 px-4 py-2 text-sm text-slate-100 transition-colors hover:bg-white/5 ${linkFocus}`}
                    >
                      <span>{label}</span>
                      <span className='ml-auto flex shrink-0 items-center gap-2'>
                        <span
                          className={
                            count === null
                              ? 'text-amber-100'
                              : 'font-semibold tabular-nums text-white'
                          }
                        >
                          {count === null ? 'Unavailable' : count.toLocaleString('en-US')}
                        </span>
                        <ArrowRight size={14} className='text-cyan-200' aria-hidden='true' />
                      </span>
                    </Link>
                  </li>
                ))}
              </ul>
              {note && <p className='px-4 pb-3 text-xs leading-5 text-slate-300'>{note}</p>}
            </AdminGlassPanel>
          ))}
        </div>
      </section>
      <nav aria-label='Shop tools' className='flex flex-wrap gap-2'>
        {tools.map(({ label, href, icon: Icon }) => (
          <Link
            key={href}
            href={href}
            prefetch={false}
            className={`inline-flex min-h-11 items-center gap-2 rounded-md border border-white/15 px-3 py-2 text-sm text-slate-100 transition-colors hover:bg-white/5 ${linkFocus}`}
          >
            <Icon size={16} className='shrink-0 text-cyan-200' aria-hidden='true' />
            {label}
          </Link>
        ))}
      </nav>
    </div>
  );
}
