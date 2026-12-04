import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import {
  CheckoutPaymentIntent,
  LinkHttpMethod,
  OrderStatus,
  OrdersController,
  type Order,
} from '@paypal/paypal-server-sdk';
import type { CanonicalOrderLine } from '@/lib/paypal/orderSnapshot/types';

function setEnvironment(t: TestContext, values: Record<string, string>) {
  for (const [key, value] of Object.entries(values)) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
}

export function awaitingPayPalApproval(row: { orderToken: string; paypalOrderId: string }): Order {
  return {
    id: row.paypalOrderId,
    intent: CheckoutPaymentIntent.Authorize,
    status: OrderStatus.PayerActionRequired,
    purchaseUnits: [{ customId: row.orderToken }],
    links: [
      {
        rel: 'payer-action',
        href: `https://www.sandbox.paypal.com/checkoutnow?token=${row.paypalOrderId}`,
        method: LinkHttpMethod.Get,
      },
    ],
  };
}

export function mockPayPalCheckoutLookup(
  t: TestContext,
  row: { orderToken: string; paypalOrderId: string | null },
) {
  assert.ok(row.paypalOrderId);
  const id = row.paypalOrderId;
  setEnvironment(t, {
    PAYPAL_PAYMENT_MODE: 'sandbox',
    PAYPAL_SANDBOX_CLIENT_ID: 'offline-test-client-id',
    PAYPAL_SANDBOX_CLIENT_SECRET: 'offline-test-client-secret',
  });
  const order = awaitingPayPalApproval({ orderToken: row.orderToken, paypalOrderId: id });
  let result: Order | Error = order;
  const getOrder: OrdersController['getOrder'] = async (input, options) => {
    assert.deepEqual(input, { id });
    assert.ok(options?.abortSignal);
    if (result instanceof Error) throw result;
    return {
      request: { method: 'GET', url: `https://api-m.sandbox.paypal.com/v2/checkout/orders/${id}` },
      result,
      statusCode: 200,
      headers: {},
      body: '',
    };
  };
  const lookup = t.mock.method(OrdersController.prototype, 'getOrder', getOrder);
  t.mock.method(OrdersController.prototype, 'createOrder', async () =>
    assert.fail('Recovery must not create a PayPal order'),
  );
  t.mock.method(OrdersController.prototype, 'authorizeOrder', async () =>
    assert.fail('Recovery must not authorize a PayPal order'),
  );
  t.mock.method(OrdersController.prototype, 'captureOrder', async () =>
    assert.fail('Recovery must not capture a PayPal order'),
  );
  return {
    order,
    lookup,
    setResult: (next: Order | Error) => {
      result = next;
    },
  };
}

type TestVariant = Pick<CanonicalOrderLine, 'variantId' | 'productId' | 'supplierProductId' | 'supplierVariantId' | 'sku'>;

export function mockSavedCheckoutCatalog(t: TestContext, line: TestVariant, moreSizes: TestVariant[] = []) {
  setEnvironment(t, {
    MERCHIZE_BASE_URL: 'https://storefront.example.test',
    MERCHIZE_BO_API_BASE_URL: 'https://storefront.example.test',
    MERCHIZE_CATALOG_URL: 'https://supplier.example.test/catalog',
    MERCHIZE_API_KEY: 'fixture-key',
    MERCHIZE_OFFLINE_CATALOG_DATABASE_URL: ':memory:',
  });
  type Scenario = 'available' | 'retired' | 'unmapped' | 'changed' | 'missing-sku' | 'unverified' | 'missing-artwork';
  let scenario: Scenario = 'available';
  const reads: string[] = [];
  const fetch = t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) => {
    const url = new URL(input instanceof Request ? input.url : input);
    const variants = [line, ...moreSizes];
    const size = (index: number) => (moreSizes.length ? ['S', '2XL'][index] : 'M');
    const suppliers = variants.map((v) => ({
      _id: scenario === 'changed' ? 'replacement-variant' : v.supplierVariantId, sku: v.sku,
      shipping_prices: [{ to_zone: 'US', to_country: 'all', first_item: 5, additional_item: 5 }],
    }));
    if (url.href === `https://storefront.example.test/artwork/artworks?product=${line.productId}`) {
      reads.push('artwork');
      const artworks = variants.filter((_, i) => scenario !== 'missing-artwork' || i < variants.length - 1)
        .map((v) => ({
          product: v.productId, variant_id: v.variantId, side: 'front', is_uploaded: true, is_deleted: false,
          origin_url: `https://merchize-artworks.s3.us-west-1.amazonaws.com/fixture/artworks/${v.productId}/${v.variantId}.png?Expires=${Math.floor(Date.now()/1000)+3600}&Signature=fixture`,
        }));
      return Response.json({ success: true, data: { total: artworks.length, artworks } });
    }
    if (url.href === `https://storefront.example.test/product/products/${line.productId}`) {
      reads.push('product');
      return Response.json({ data: {
        _id: line.productId,
        title: 'Fixture product',
        retail_price: 99,
        is_active: true,
        is_deleted: false,
        is_private: false,
        is_taken_down: false,
        approval_status: 'approved',
      } });
    }
    if (url.href === `https://storefront.example.test/product/products/${line.productId}/all-variants`) {
      reads.push('variants');
      return Response.json({ data: scenario === 'retired' ? [] : variants.map((v, i) => ({
        _id: v.variantId,
        product: line.productId,
        sku: scenario === 'missing-sku' ? line.sku : 'FIXTURE-SELLER-SKU',
        title: size(i), retail_price: 15, image_uris: ['https://images.example.test/mockup.jpg'],
        options: [
          ...(scenario === 'missing-sku' ? [] : [
            { name: 'Fixture preset', value: 'Fixture preset', attribute: { name: 'Product', value_type: 'product' } },
          ]),
          { name: size(i), value: size(i), attribute: { name: 'Size', value_type: 'size' } },
        ],
      })) });
    }
    if (url.href === 'https://seller.merchize.com/api/product-line/catalog-products/preset/v2/search') {
      reads.push('preset');
      return Response.json({ success: true, data: { presets: [{
        _id: line.supplierProductId,
        title: 'Fixture preset',
        sku: 'FIXTURE-LINE',
        variants: suppliers.map((v, i) => ({
          ...v, options: [{ attribute_type: 'size', value: scenario === 'unmapped' ? 'L' : size(i) }],
        })),
      }] } });
    }
    if (url.origin === 'https://supplier.example.test' && url.pathname === '/catalog') {
      reads.push('catalog');
      assert.equal(url.searchParams.get('search'), scenario === 'missing-sku' ? line.sku.slice(0, 6) : 'FIXTURE-LINE');
      if (scenario === 'unverified') return Response.json({}, { status: 503 });
      return Response.json({ success: true, data: { page: 1, limit: 50, total: 1, products: [{
        _id: line.supplierProductId,
        sku: 'FIXTURE-LINE',
        variants: scenario === 'missing-sku' ? [] : suppliers,
      }] } });
    }
    return assert.fail('Unexpected network request during saved checkout verification');
  });
  return { fetch, reads, setScenario: (value: Scenario) => { scenario = value; } };
}
