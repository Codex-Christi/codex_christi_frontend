import type { TrackingOrder } from '@/lib/shop/orderTracking/types';

export type OrderFilter = 'all' | 'active' | 'attention' | 'delivered' | 'refunded';

export function orderGroup(order: TrackingOrder): Exclude<OrderFilter, 'all'> {
  if (order.refunded) return 'refunded';
  if (
    order.needsReview ||
    order.fulfillmentOnHold ||
    order.postPurchaseStage === 'fulfillment_canceled'
  )
    return 'attention';
  return order.postPurchaseStage === 'delivered' ? 'delivered' : 'active';
}

export function filterOrders(orders: TrackingOrder[], query: string, filter: OrderFilter) {
  const search = query.trim().toLocaleLowerCase('en').slice(0, 200);
  return orders.filter(
    (order) =>
      (filter === 'all' || orderGroup(order) === filter) &&
      [
        order.reference,
        order.customerName,
        order.paidAmount,
        order.displayDate,
        formatOrderDate(order.displayDate),
        ...order.lines.map((line) => `${line.title} ${line.options}`),
      ]
        .filter(Boolean)
        .join(' ')
        .toLocaleLowerCase('en')
        .includes(search),
  );
}

const shortDate = new Intl.DateTimeFormat('en', { dateStyle: 'medium', timeZone: 'UTC' });
const longDate = new Intl.DateTimeFormat('en', {
  dateStyle: 'medium',
  timeStyle: 'short',
  timeZone: 'UTC',
});

export function formatOrderDate(value: string, withTime = false) {
  const date = new Date(value);
  return Number.isFinite(date.getTime())
    ? `${(withTime ? longDate : shortDate).format(date)}${withTime ? ' UTC' : ''}`
    : 'Date unavailable';
}
