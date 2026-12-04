import type { Metadata } from 'next';
import Link from 'next/link';
import { ArrowLeft, ArrowRight, ChevronRight, Search } from 'lucide-react';
import AdminGlassPanel from '@/components/UI/Admin/dashboard/AdminGlassPanel';
import { requireAdminPage } from '@/lib/admin/require-admin';
import { formatAdminSystemTimestamp } from '@/lib/admin/formatAdminSystemTimestamp';
import { ADMIN_DELIVERY_RECONCILIATION_PATH, adminOrderDetailsPath } from '@/lib/admin/admin-paths';
import {
  adminDeliveryQueueHref,
  adminDeliveryViews,
  normalizeAdminDeliveryFilters,
  readAdminDeliveryQueue,
} from '@/lib/merchizeFulfillmentOps/adminDeliveryQueue';
import { getShopOpsDataTargetView } from '@/lib/prisma/shop/shopOpsDataTarget';

export const metadata: Metadata = { title: 'Delivery & reconciliation | Codex Christi Admin' };

const control =
  'inline-flex min-h-11 items-center justify-center gap-2 rounded-md border border-white/20 px-3 text-sm font-medium text-slate-100 hover:bg-white/10 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-cyan-200';

function SavedTime({ value }: { value: string | null }) {
  return value ? (
    <time dateTime={value}>{formatAdminSystemTimestamp(new Date(value))}</time>
  ) : (
    'Not saved'
  );
}

export default async function AdminDeliveryReconciliationPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const filters = normalizeAdminDeliveryFilters(await searchParams);
  const href = adminDeliveryQueueHref(filters);
  await requireAdminPage({ scope: 'shop.view', returnPath: href });
  const target = getShopOpsDataTargetView();
  const result = target.aligned ? await readAdminDeliveryQueue(filters).catch(() => null) : null;

  return (
    <div className='mx-auto w-full max-w-[1500px] px-3 pb-6 pt-4 sm:px-5'>
      <AdminGlassPanel className='overflow-hidden'>
        <div className='flex flex-wrap items-center justify-between gap-x-5 gap-y-3 p-4 sm:px-5'>
          <div>
            <h2 className='text-base font-semibold text-white'>Released orders</h2>
            <p className='mt-1 text-sm text-slate-300'>
              {target.target === 'prod'
                ? 'Production data'
                : target.target === 'dev'
                  ? 'Development data'
                  : 'Data target not configured'}
            </p>
          </div>
          <form
            action={ADMIN_DELIVERY_RECONCILIATION_PATH}
            className='flex w-full min-w-0 gap-2 sm:w-auto'
          >
            <input type='hidden' name='view' value={filters.view} />
            <label className='min-w-0 flex-1'>
              <span className='sr-only'>Order reference</span>
              <input
                type='search'
                name='search'
                placeholder='Order reference'
                maxLength={128}
                defaultValue={filters.search}
                className='min-h-11 w-full rounded-md border border-white/25 bg-black/20 px-3 text-sm text-white placeholder:text-slate-300 focus-visible:outline-2 focus-visible:outline-cyan-200'
              />
            </label>
            <button type='submit' className={control}>
              <Search size={16} aria-hidden='true' /> Search
            </button>
          </form>
        </div>
        <nav
          aria-label='Delivery views'
          className='flex flex-wrap gap-2 border-y border-white/10 px-4 py-2 sm:px-5'
        >
          {adminDeliveryViews.map(([view, label]) => (
            <Link
              key={view}
              href={adminDeliveryQueueHref({ ...filters, view, page: 1 })}
              prefetch={false}
              aria-current={filters.view === view ? 'page' : undefined}
              className={`${control} ${filters.view === view ? 'border-cyan-300/50 bg-cyan-300/10 text-cyan-100' : ''}`}
            >
              {label}
            </Link>
          ))}
        </nav>
        {!result ? (
          <p role='status' className='p-5 text-sm text-amber-100'>
            Saved delivery data is unavailable. Try again later.
          </p>
        ) : !result.rows.length ? (
          <p role='status' className='p-5 text-sm text-slate-300'>
            {filters.page > 1
              ? 'No orders on this page.'
              : filters.search
                ? 'No released orders match this reference and view.'
                : filters.view === 'attention'
                  ? 'No released orders need attention.'
                  : filters.view === 'delivered'
                    ? 'No verified deliveries saved yet.'
                    : 'No verified releases saved yet.'}
          </p>
        ) : (
          <ul role='list' className='divide-y divide-white/10'>
            {result.rows.map((order) => (
              <li
                key={order.id}
                className='grid min-w-0 grid-cols-1 gap-3 px-4 py-4 text-sm sm:grid-cols-2 sm:px-5 lg:grid-cols-[minmax(0,1fr)_minmax(0,0.8fr)_minmax(0,1fr)_minmax(0,1fr)]'
              >
                <div className='min-w-0 [overflow-wrap:anywhere]'>
                  <Link
                    href={`${adminOrderDetailsPath(order.orderToken, href)}#delivery`}
                    prefetch={false}
                    aria-label={`View order ${order.orderCode}`}
                    className='inline-flex min-h-11 items-center gap-2 rounded-sm font-semibold text-cyan-100 underline-offset-4 hover:underline focus-visible:outline-2 focus-visible:outline-cyan-200'
                  >
                    <span>{order.orderCode}</span>
                    <ChevronRight className='shrink-0' size={15} aria-hidden='true' />
                  </Link>
                  <p className='text-xs text-slate-300'>{order.orderToken}</p>
                </div>
                <div className='min-w-0'>
                  <p className='font-medium text-white'>{order.status}</p>
                  {order.issues.length > 0 && (
                    <ul className='mt-1 space-y-1 text-xs text-amber-100'>
                      {order.issues.map((issue) => (
                        <li key={issue}>{issue}</li>
                      ))}
                    </ul>
                  )}
                </div>
                <dl className='space-y-1'>
                  <dt className='text-xs font-medium text-slate-300'>Saved packages</dt>
                  <dd className='text-slate-100'>
                    {order.packageCount
                      ? `${order.trackedPackages}/${order.packageCount} tracked · ${order.deliveredPackages}/${order.packageCount} delivered`
                      : 'No packages saved'}
                  </dd>
                  <dt className='pt-1 text-xs font-medium text-slate-300'>
                    Last confirmed milestone
                  </dt>
                  <dd className='text-slate-100'>
                    {order.milestone ? (
                      <>
                        {order.milestone.label}
                        <br />
                        <SavedTime value={order.milestone.at} />
                      </>
                    ) : (
                      'Not saved'
                    )}
                  </dd>
                </dl>
                <dl className='space-y-1'>
                  <dt className='text-xs font-medium text-slate-300'>Progress last checked</dt>
                  <dd className='text-slate-100'>
                    <SavedTime value={order.progressCheckedAt} />
                  </dd>
                  <dt className='pt-1 text-xs font-medium text-slate-300'>Tracking last saved</dt>
                  <dd className='text-slate-100'>
                    <SavedTime value={order.trackingCheckedAt} />
                  </dd>
                </dl>
              </li>
            ))}
          </ul>
        )}
        {result && (filters.page > 1 || result.hasNext) && (
          <nav
            aria-label='Delivery queue pages'
            className='flex flex-wrap items-center gap-3 border-t border-white/10 px-4 py-3 sm:px-5'
          >
            {filters.page > 1 && (
              <Link
                prefetch={false}
                className={control}
                href={adminDeliveryQueueHref({ ...filters, page: filters.page - 1 })}
              >
                <ArrowLeft size={16} aria-hidden='true' /> Previous
              </Link>
            )}
            <span className='text-sm text-slate-300'>Page {filters.page}</span>
            {result.hasNext && (
              <Link
                prefetch={false}
                className={control}
                href={adminDeliveryQueueHref({ ...filters, page: filters.page + 1 })}
              >
                Next <ArrowRight size={16} aria-hidden='true' />
              </Link>
            )}
          </nav>
        )}
      </AdminGlassPanel>
    </div>
  );
}
