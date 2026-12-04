import Image from 'next/image';
import { ArrowLeft, ArrowRight, FileDown, ListChecks, Package } from 'lucide-react';
import CustomShopLink from '@/components/UI/Shop/HelperComponents/CustomShopLink';
import type { HistoryOrder } from '@/lib/shop/orderHistory/model';
import {
  orderHistoryDetailPath,
  orderHistoryListPath,
  orderHistoryPath,
  savedOrderStatusPath,
  type OrderHistoryLocation,
  type OrderStatusLocation,
} from '@/lib/shop/checkout/customerOrderPaths';
import styles from '../orderHistory.module.css';
import RefreshOrders from './refresh-orders';

export { orderHistoryPath as historyPath };

export function HistoryHeader({
  detail = false,
  location,
}: {
  detail?: boolean;
  location?: OrderHistoryLocation;
}) {
  return (
    <header className={styles.header}>
      <CustomShopLink
        href={detail ? orderHistoryListPath(location) : '/shop/account-overview'}
        prefetch={false}
        className={styles.backLink}
      >
        <ArrowLeft size={17} aria-hidden='true' />
        {detail ? 'Back to orders' : 'Back to account'}
      </CustomShopLink>
      <div className={styles.headerRow}>
        <h1>{detail ? 'Order details' : 'Your orders'}</h1>
        <RefreshOrders />
      </div>
    </header>
  );
}

export function HistoryEmpty({ paged = false }: { paged?: boolean }) {
  return (
    <div className={styles.empty}>
      <Package size={40} aria-hidden='true' />
      <h2>{paged ? 'No orders on this page' : 'No orders yet'}</h2>
      <CustomShopLink href={paged ? orderHistoryPath : '/shop'} prefetch={false}>
        {paged ? 'View all orders' : 'Browse the shop'}
      </CustomShopLink>
    </div>
  );
}

export function HistoryUnavailable({ invalid = false }: { invalid?: boolean }) {
  return (
    <>
      <HistoryHeader />
      <div className={styles.empty} role='alert'>
        <h2>
          {invalid
            ? 'This order-history link is invalid'
            : 'Your orders are temporarily unavailable'}
        </h2>
        <CustomShopLink href={orderHistoryPath} prefetch={false}>
          Return to order history
        </CustomShopLink>
      </div>
    </>
  );
}

export function orderDate(value: string, withTime = false) {
  return new Intl.DateTimeFormat('en', {
    dateStyle: 'medium',
    ...(withTime ? { timeStyle: 'short' as const } : {}),
    timeZone: 'UTC',
  }).format(new Date(value));
}

function OrderImage({ line }: { line: HistoryOrder['lines'][number] }) {
  return (
    <div className={styles.image}>
      {line.image ? (
        <Image src={line.image} alt='' width={80} height={80} sizes='80px' quality={75} />
      ) : (
        <Package size={21} aria-hidden='true' />
      )}
    </div>
  );
}

export function OrderLines({ order }: { order: HistoryOrder }) {
  return order.detailsAvailable ? (
    <ul className={styles.lines}>
      {order.lines.map((line) => (
        <li key={line.id} className={styles.line}>
          <OrderImage line={line} />
          <div className={styles.lineText}>
            <h3 title={line.title}>{line.title}</h3>
            {(line.lineAmount || line.unitAmount) && (
              <strong className={styles.linePrice}>
                {line.lineAmount ?? `${line.unitAmount} each`}
              </strong>
            )}
            {line.options && <p>{line.options}</p>}
            <p>
              Quantity: {line.quantity}
              {line.quantity > 1 && line.lineAmount && line.unitAmount
                ? ` · ${line.unitAmount} each`
                : ''}
            </p>
          </div>
        </li>
      ))}
    </ul>
  ) : (
    <p className={styles.muted}>The saved item details for this purchase are unavailable.</p>
  );
}

function OrderPreview({ order }: { order: HistoryOrder }) {
  const first = order.lines[0];
  if (!first || !order.detailsAvailable)
    return <p className={styles.muted}>Item details unavailable</p>;

  const otherProducts = order.lines.length - 1;
  return (
    <div className={styles.preview}>
      <OrderImage line={first} />
      <div>
        <p className={styles.previewTitle} title={first.title}>
          {first.title}
        </p>
        <p className={styles.muted}>
          {otherProducts > 0
            ? `+${otherProducts} more ${otherProducts === 1 ? 'product' : 'products'}`
            : `Quantity: ${first.quantity}`}
        </p>
      </div>
    </div>
  );
}

export function OrderIdentity({ order }: { order: HistoryOrder }) {
  return (
    <div className={styles.identity}>
      <div>
        <h2 title={order.reference}>Order {order.reference}</h2>
        <span className={styles.muted}>
          {order.dateLabel} <time dateTime={order.displayDate}>{orderDate(order.displayDate)}</time>
        </span>
      </div>
      <span className={order.needsReview ? styles.warning : styles.badge}>{order.status}</span>
    </div>
  );
}

export function ReceiptLink({ order }: { order: HistoryOrder }) {
  return order.receiptAvailable ? (
    <a
      className={styles.action}
      href={`/next-api/shop/account/orders/${encodeURIComponent(order.orderToken)}/receipt`}
      target='_blank'
      rel='noopener noreferrer'
    >
      <FileDown size={18} /> Receipt
    </a>
  ) : null;
}

export function OrderStatusLink({
  orderToken,
  location,
}: {
  orderToken: string;
  location?: OrderStatusLocation;
}) {
  return (
    <CustomShopLink
      href={savedOrderStatusPath(orderToken, location)}
      prefetch={false}
      className={styles.statusAction}
    >
      <ListChecks size={17} aria-hidden='true' /> View status
    </CustomShopLink>
  );
}

export default function Orders({
  orders,
  location,
}: {
  orders: HistoryOrder[];
  location: OrderHistoryLocation;
}) {
  return (
    <div className={styles.orders}>
      {orders.map((order) => (
        <article key={order.orderToken} className={styles.card}>
          <OrderIdentity order={order} />
          <OrderPreview order={order} />
          <div className={styles.actions}>
            <span>{order.paidAmount ? `Paid ${order.paidAmount}` : 'Payment requires review'}</span>
            <div className={styles.orderLinks}>
              <ReceiptLink order={order} />
              <CustomShopLink
                href={orderHistoryDetailPath(order.orderToken, location)}
                prefetch={false}
                className={styles.action}
              >
                Order details <ArrowRight size={16} aria-hidden='true' />
              </CustomShopLink>
              <OrderStatusLink orderToken={order.orderToken} location={location} />
            </div>
          </div>
        </article>
      ))}
    </div>
  );
}
