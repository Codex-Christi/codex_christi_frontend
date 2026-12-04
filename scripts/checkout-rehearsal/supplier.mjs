import assert from 'node:assert/strict';
const providerId = '000000000000000000000001';
export function readProvider(url, init, p, imports) {
  assert.equal(imports.length, 1);
  const imp = imports[0];
  const method = init?.method ?? 'GET',
    route = url.pathname.split('/').at(-1);
  assert.ok(
    method === 'GET' || (method === 'POST' && route === 'list-orders-ticket'),
    'Unexpected supplier write: ' + url.pathname,
  );
  p.reads.push(method + ' ' + route);
  const id = { code: 'RX-FIX', external_number: imp.external_number, identifier: imp.identifier };
  const items = imp.items.map((x, i) => ({
    ...x,
    _id: 'line-' + i,
    ffm_mapped_catalog_sku: x.merchize_sku,
    ffm_map_item_status: 'mapped',
    variant: { is_active: true },
  }));
  const ok = (data) => Response.json({ success: true, data });
  if (
    route === 'order-detail' ||
    (route === providerId && !url.pathname.includes('get-order-progress'))
  )
    return ok({
      ...id,
      _id: providerId,
      order_status: 'open',
      items,
      validate_shipping_address: 'valid',
      artwork_status: 'ready',
      paid_at: p.start,
      push_to_fulfillment_progress: 'pushed',
    });
  if (route === 'buyerdetails')
    return ok({
      address: '1 Example St',
      city: 'Example City',
      state: 'CA',
      postal_code: '90001',
      country_code: 'US',
    });
  if (route === 'unfulfilled') return ok(items);
  if (route === 'send-to-fulfillment-date')
    return ok({ is_pushed: true, is_failed: false, push_at: p.start });
  if (route === 'order-invoice')
    return ok([
      {
        ...id,
        fulfillment_cost: { status: 'paid', paid_at: p.start, amount: 20, currency: 'USD' },
      },
    ]);
  if (route === 'order-progress')
    return ok([
      {
        ...id,
        order_progress: [
          { event: 'pushed_order', status: 'done', actual: p.start },
          ...['in_production', 'shipment_started', 'delivered'].map((event, i) => ({
            event,
            status: p.phase >= i + 1 ? 'done' : 'pending',
            actual: p.stamps[i],
          })),
        ],
      },
    ]);
  if (route === 'tracking')
    return ok(
      p.phase < 2
        ? []
        : [1, 2].map((i) => ({
            ...id,
            _id: 'pkg-' + i,
            name: 'RX-FIX-F' + i,
            status: 'fulfilled',
            shipment_status:
              p.phase === 4 || (p.phase === 3 && i === 1) ? 'delivered' : 'in_transit',
            has_tracking: true,
            tracking_number: 'FIX-NUM-' + i,
            tracking_company: 'USPS',
            tracking_url: 'https://tools.usps.com/go/TrackConfirmAction?tLabels=FIX-NUM-' + i,
          })),
    );
  if (
    [
      'histories',
      'address-suggestion',
      'require-attention',
      'list-orders-ticket',
      'transaction-fee',
      providerId,
    ].includes(route)
  )
    return ok([]);
  throw new Error('Unexpected provider read: ' + url.pathname);
}
