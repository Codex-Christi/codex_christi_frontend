export const orderHistoryPath = '/shop/account-overview/order-history';

export type OrderHistoryLocation = { filter?: unknown; sort?: unknown; cursor?: unknown };
export type OrderStatusLocation = OrderHistoryLocation & { from?: unknown };

function appendHistoryLocation(query: URLSearchParams, location: OrderHistoryLocation) {
  if (location.filter === 'refunds') query.set('filter', 'refunds');
  if (location.sort === 'oldest') query.set('sort', 'oldest');
  if (typeof location.cursor === 'string' && /^[A-Za-z0-9_-]{1,256}$/u.test(location.cursor)) {
    query.set('cursor', location.cursor);
  }
}

function withHistoryLocation(path: string, location: OrderHistoryLocation) {
  const query = new URLSearchParams();
  appendHistoryLocation(query, location);
  return query.size ? `${path}?${query}` : path;
}

export function orderHistoryListPath(location: OrderHistoryLocation = {}) {
  return withHistoryLocation(orderHistoryPath, location);
}

export function orderHistoryDetailPath(orderToken: string, location: OrderHistoryLocation = {}) {
  return withHistoryLocation(`${orderHistoryPath}/${encodeURIComponent(orderToken)}`, location);
}

export function savedOrderStatusPath(orderToken: string, location: OrderStatusLocation = {}) {
  const query = new URLSearchParams({ view: 'details' });
  if (location.from === 'details') query.set('from', 'details');
  appendHistoryLocation(query, location);
  return `/shop/checkout/confirmation/${encodeURIComponent(orderToken)}?${query}`;
}

export function orderStatusBackLink(orderToken: string, location: OrderStatusLocation) {
  return location.from === 'details'
    ? { href: orderHistoryDetailPath(orderToken, location), label: 'Back to order details' }
    : { href: orderHistoryListPath(location), label: 'Back to orders' };
}
