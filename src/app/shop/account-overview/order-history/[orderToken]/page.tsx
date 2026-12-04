import { notFound } from 'next/navigation';
import { accountOrders } from '@/lib/shop/orderHistory/server';
import { AccountHistoryAccessError } from '@/lib/shop/orderHistory/reader';
import {
  HistoryHeader,
  HistoryUnavailable,
  OrderIdentity,
  OrderLines,
  OrderStatusLink,
  ReceiptLink,
} from '../_components/orders';
import HistoryOwnerBoundary from '../_components/history-owner-boundary';
import styles from '../orderHistory.module.css';
import { orderHistoryMetadata } from '../metadata';
import { CopyReference } from '../_components/history-actions';
import DeliveryUpdates from '../_components/delivery-updates';
import type { OrderHistoryLocation } from '@/lib/shop/checkout/customerOrderPaths';

export const metadata = orderHistoryMetadata;

export default async function AccountOrderDetails({
  params,
  searchParams,
}: {
  params: Promise<{ orderToken: string }>;
  searchParams: Promise<OrderHistoryLocation>;
}) {
  const { orderToken } = await params;
  const location = await searchParams;
  let result;
  try {
    result = await accountOrders.detail(orderToken);
  } catch (error) {
    if (error instanceof AccountHistoryAccessError)
      return <p role='status'>Sign in to view your orders.</p>;
    return <HistoryUnavailable />;
  }
  if (!result) notFound();
  const { order } = result;
  return (
    <HistoryOwnerBoundary session={result.session}>
      <HistoryHeader detail location={location} />
      <article className={styles.details}>
        <OrderIdentity order={order} />
        <div className={styles.orderLinks}>
          <OrderStatusLink
            orderToken={order.orderToken}
            location={{ ...location, from: 'details' }}
          />
          <ReceiptLink order={order} />
        </div>
        {order.needsReview && (
          <p role='status' className={styles.warning}>
            This purchase needs review. Keep your order reference when contacting support.
          </p>
        )}
        <DeliveryUpdates
          orderToken={orderToken}
          updates={result.updates}
          unavailable={result.unavailable}
          showHold={!order.refunded && Boolean(order.paidAmount)}
        />
        <section className={styles.detailSection}>
          <h2>Items</h2>
          <OrderLines order={order} />
        </section>
        {order.detailsSource === 'payment_record' && (
          <p className={styles.muted}>
            Some original product details are unavailable for this older order.
          </p>
        )}
        <dl className={styles.amounts}>
          <div>
            <dt>Payment received</dt>
            <dd>{order.paidAmount ?? 'Not verified'}</dd>
          </div>
          {order.expectedAmount && (
            <div>
              <dt>Order total</dt>
              <dd>{order.expectedAmount}</dd>
            </div>
          )}
          {order.shippingAmount && (
            <div>
              <dt>Shipping included</dt>
              <dd>{order.shippingAmount}</dd>
            </div>
          )}
          {order.refunded && (
            <div>
              <dt>Refund status</dt>
              <dd>Refund recorded</dd>
            </div>
          )}
        </dl>
        <details className={styles.fullReference}>
          <summary>Full order reference</summary>
          <div className={styles.reference}>
            <span className={styles.referenceText}>{order.reference}</span>
            <CopyReference value={order.reference} />
          </div>
        </details>
      </article>
    </HistoryOwnerBoundary>
  );
}
