import { notFound } from 'next/navigation';
import { accountOrders } from '@/lib/shop/orderHistory/server';
import { AccountHistoryAccessError } from '@/lib/shop/orderHistory/reader';
import {
  HistoryHeader,
  HistoryUnavailable,
  OrderIdentity,
  OrderLines,
  ReceiptLink,
} from '../_components/orders';
import HistoryOwnerBoundary from '../_components/history-owner-boundary';
import styles from '../orderHistory.module.css';
import { orderHistoryMetadata } from '../metadata';
import DeliveryUpdates from '../_components/delivery-updates';

export const metadata = orderHistoryMetadata;

export default async function AccountOrderDetails({
  params,
}: {
  params: Promise<{ orderToken: string }>;
}) {
  const { orderToken } = await params;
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
      <HistoryHeader detail />
      <article className={styles.details}>
        <OrderIdentity order={order} />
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
        <OrderLines order={order} />
        {order.detailsSource === 'payment_record' && (
          <p className={styles.muted}>
            Some original product details are unavailable for this older order.
          </p>
        )}
        <details className={styles.fullReference}>
          <summary>Full order reference</summary>
          <p className={styles.referenceText}>{order.reference}</p>
        </details>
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
        <div className={styles.actions}>
          <ReceiptLink order={order} />
          <a
            className={styles.action}
            href={`/shop/checkout/confirmation/${encodeURIComponent(order.orderToken)}?view=details`}
          >
            Open order confirmation
          </a>
        </div>
      </article>
    </HistoryOwnerBoundary>
  );
}
