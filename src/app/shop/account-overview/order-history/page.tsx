import { ArrowRight } from 'lucide-react';
import CustomShopLink from '@/components/UI/Shop/HelperComponents/CustomShopLink';
import { accountOrders } from '@/lib/shop/orderHistory/server';
import {
  AccountHistoryAccessError,
  InvalidHistoryQueryError,
} from '@/lib/shop/orderHistory/reader';
import Orders, { HistoryEmpty, HistoryHeader, HistoryUnavailable } from './_components/orders';
import HistorySort from './_components/history-sort';
import HistoryOwnerBoundary from './_components/history-owner-boundary';
import styles from './orderHistory.module.css';
import { orderHistoryMetadata } from './metadata';
import { LinkGuestOrder } from './_components/history-actions';
import { orderHistoryListPath } from '@/lib/shop/checkout/customerOrderPaths';

export const metadata = orderHistoryMetadata;

export default async function OrderHistory({
  searchParams,
}: {
  searchParams: Promise<{
    filter?: string | string[];
    sort?: string | string[];
    cursor?: string | string[];
  }>;
}) {
  const { filter: legacyFilter, sort, cursor: requestedCursor } = await searchParams;
  const cursor = legacyFilter === 'refunds' ? undefined : requestedCursor;
  let result;
  try {
    result = await accountOrders.list({ sort, cursor });
  } catch (error) {
    if (error instanceof AccountHistoryAccessError)
      return <p role='status'>Sign in to view your orders.</p>;
    return <HistoryUnavailable invalid={error instanceof InvalidHistoryQueryError} />;
  }
  const listLocation = { sort: result.sort };
  const location = { ...listLocation, cursor };
  return (
    <HistoryOwnerBoundary session={result.session}>
      <HistoryHeader />
      <LinkGuestOrder />
      <div className={styles.toolbar}>
        <span className={styles.toolbarLabel}>All orders</span>
        <HistorySort {...listLocation} />
      </div>
      {result.orders.length ? (
        <Orders orders={result.orders} location={location} />
      ) : (
        <HistoryEmpty paged={Boolean(cursor)} />
      )}
      <nav aria-label='Order history pages' className={styles.pagination}>
        {cursor && (
          <CustomShopLink href={orderHistoryListPath(listLocation)} prefetch={false}>
            First page
          </CustomShopLink>
        )}
        {result.nextCursor && (
          <CustomShopLink
            href={orderHistoryListPath({ ...listLocation, cursor: result.nextCursor })}
            prefetch={false}
            className={styles.action}
          >
            Next page <ArrowRight size={18} aria-hidden='true' />
          </CustomShopLink>
        )}
      </nav>
    </HistoryOwnerBoundary>
  );
}
