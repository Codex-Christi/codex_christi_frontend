import assert from 'node:assert/strict';
import test, { describe } from 'node:test';
import {
  computeCanonicalOrderSnapshotHash,
  currencyExponent,
  finalizeCanonicalOrderSnapshot,
  formatMinorAmount,
  InvalidCanonicalOrderSnapshotError,
  parseCanonicalOrderSnapshot,
  parseCanonicalOrderSnapshotFromLedger,
} from './canonicalize';
import {
  CANONICAL_ORDER_SNAPSHOT_HASH_ALGORITHM,
  CANONICAL_ORDER_SNAPSHOT_VERSION,
  type CanonicalOrderSnapshotDraft,
  type CanonicalOrderSnapshot,
} from './types';
import {
  getCanonicalFulfillmentItems,
  getCanonicalInvoicePricing,
  getCanonicalPaymentAmountReceived,
} from './consumerData';
import {
  isMerchizeStorefrontProductAvailable,
  isMerchizeStorefrontVariantAvailable,
} from './merchizeAvailability';
import type { ProductVariantsInterface } from '@/lib/merchizeStorefront/productTypes';
import type { StorefrontVariantCompatibilityResult } from '@/lib/merchizeStorefront/productLineCompatibility';
import { mapCompatibleMerchizeVariants } from './mapCompatibleMerchizeVariants';
import type { CatalogItem } from '@/lib/datasetSearchers/merchize/catalog';
import { calculateStrictShippingQuoteUsd, StrictShippingResolutionError } from './strictShipping';
import {
  CANONICAL_ORDER_RESOLUTION_LIMITS,
  CanonicalOrderResolutionError,
  extractCanonicalOrderSelectionsFromCart,
  resolveCanonicalOrderSnapshot,
  type CanonicalOrderResolverDependencies,
} from './resolver';

describe('Canonical snapshots', () => {
  test('uses PayPal zero-digit precision for HUF, JPY, and TWD', () => {
    for (const currency of ['HUF', 'JPY', 'TWD']) {
      assert.equal(currencyExponent(currency), 0);
      assert.equal(formatMinorAmount(currency, 1234), '1234');
    }

    assert.equal(currencyExponent('EUR'), 2);
    assert.equal(formatMinorAmount('EUR', 1234), '12.34');
  });

  function draft(): CanonicalOrderSnapshotDraft {
    return {
      version: CANONICAL_ORDER_SNAPSHOT_VERSION,
      hashAlgorithm: CANONICAL_ORDER_SNAPSHOT_HASH_ALGORITHM,
      createdAt: '2026-08-06T12:00:00.000Z',
      destination: { countryIso3: 'USA', region: 'CA' },
      currency: 'USD',
      lines: [
        {
          lineId: 'product:variant',
          productId: 'product',
          variantId: 'variant',
          supplierProductId: 'supplier-product',
          supplierVariantId: 'supplier-variant',
          sku: 'MERCHIZE-SKU',
          sellerSku: 'SELLER-SKU',
          title: 'Trusted title',
          selectedOptions: [{ name: 'Size', value: 'M' }],
          imageUrl: 'https://images.example/item.jpg',
          quantity: 2,
          unitAmount: { currency: 'USD', value: '10.00' },
          lineAmount: { currency: 'USD', value: '20.00' },
          shippingAllocation: { currency: 'USD', value: '8.00' },
        },
      ],
      subtotal: { currency: 'USD', value: '20.00' },
      shipping: { currency: 'USD', value: '8.00' },
      total: { currency: 'USD', value: '28.00' },
    };
  }

  test('finalizes, hashes, parses, and freezes a canonical order snapshot', () => {
    const snapshot = finalizeCanonicalOrderSnapshot(draft());

    assert.equal(snapshot.hash.length, 64);
    assert.equal(
      parseCanonicalOrderSnapshot(JSON.parse(JSON.stringify(snapshot))).hash,
      snapshot.hash,
    );
    assert.equal(Object.isFrozen(snapshot), true);
    assert.equal(Object.isFrozen(snapshot.lines), true);
    assert.equal(Object.isFrozen(snapshot.lines[0]), true);
    assert.equal('tax' in snapshot, false);
  });

  test('stable hashing is independent of object key insertion order', () => {
    const first = draft();
    const second = JSON.parse(JSON.stringify(first)) as CanonicalOrderSnapshotDraft;
    second.destination = {
      region: first.destination.region,
      countryIso3: first.destination.countryIso3,
    };

    assert.equal(
      computeCanonicalOrderSnapshotHash(first),
      computeCanonicalOrderSnapshotHash(second),
    );
  });

  test('rejects arithmetic changes even when the payload still matches its old hash', () => {
    const snapshot = finalizeCanonicalOrderSnapshot(draft());
    const altered = JSON.parse(JSON.stringify(snapshot)) as Record<string, unknown>;
    (altered.total as { value: string }).value = '27.00';

    assert.throws(() => parseCanonicalOrderSnapshot(altered), InvalidCanonicalOrderSnapshotError);
  });

  test('strict parser rejects a tax field', () => {
    const snapshot = JSON.parse(JSON.stringify(finalizeCanonicalOrderSnapshot(draft()))) as Record<
      string,
      unknown
    >;
    snapshot.tax = { currency: 'USD', value: '1.00' };

    assert.throws(() => parseCanonicalOrderSnapshot(snapshot), InvalidCanonicalOrderSnapshotError);
  });

  test('ledger envelope recognizes only an entirely null legacy state', () => {
    assert.deepEqual(
      parseCanonicalOrderSnapshotFromLedger({
        canonicalOrderSnapshot: null,
        canonicalOrderSnapshotVersion: null,
        canonicalOrderSnapshotHash: null,
      }),
      { mode: 'legacy', snapshot: null },
    );

    assert.throws(
      () =>
        parseCanonicalOrderSnapshotFromLedger({
          canonicalOrderSnapshot: null,
          canonicalOrderSnapshotVersion: CANONICAL_ORDER_SNAPSHOT_VERSION,
          canonicalOrderSnapshotHash: null,
        }),
      InvalidCanonicalOrderSnapshotError,
    );
  });

  test('ledger envelope requires external version and hash to match the sealed snapshot', () => {
    const snapshot = finalizeCanonicalOrderSnapshot(draft());
    const result = parseCanonicalOrderSnapshotFromLedger({
      canonicalOrderSnapshot: snapshot,
      canonicalOrderSnapshotVersion: snapshot.version,
      canonicalOrderSnapshotHash: snapshot.hash,
    });
    assert.equal(result.mode, 'canonical');

    assert.throws(
      () =>
        parseCanonicalOrderSnapshotFromLedger({
          canonicalOrderSnapshot: snapshot,
          canonicalOrderSnapshotVersion: snapshot.version,
          canonicalOrderSnapshotHash: '0'.repeat(64),
        }),
      InvalidCanonicalOrderSnapshotError,
    );
  });
});

describe('Receipt and fulfillment projections', () => {
  function snapshot(currency = 'EUR', unit = '12.34'): CanonicalOrderSnapshot {
    const lineAmount = currency === 'JPY' ? String(Number(unit) * 2) : '24.68';
    const shipping = currency === 'JPY' ? '500' : '5.00';
    const total = currency === 'JPY' ? String(Number(lineAmount) + Number(shipping)) : '29.68';

    return {
      version: 'shop-alpha-order-v1',
      hashAlgorithm: 'sha256',
      hash: 'a'.repeat(64),
      createdAt: '2026-08-06T00:00:00.000Z',
      destination: { countryIso3: 'DEU', region: null },
      currency,
      lines: [
        {
          lineId: 'seller-product:seller-variant',
          productId: 'seller-product',
          variantId: 'seller-variant',
          supplierProductId: 'catalog-product',
          supplierVariantId: 'catalog-variant',
          sku: 'MERCHIZE-SKU',
          sellerSku: 'SELLER-SKU',
          title: 'Trusted shirt',
          selectedOptions: [{ name: 'Size', value: 'M' }],
          imageUrl: 'https://example.test/trusted.jpg',
          quantity: 2,
          unitAmount: { value: unit, currency },
          lineAmount: { value: lineAmount, currency },
          shippingAllocation: { value: shipping, currency },
        },
      ],
      subtotal: { value: lineAmount, currency },
      shipping: { value: shipping, currency },
      total: { value: total, currency },
    };
  }

  test('receipt and Django projections preserve the canonical strings exactly', () => {
    const input = snapshot();

    assert.deepEqual(getCanonicalInvoicePricing(input), {
      currencyCode: 'EUR',
      items: [
        {
          name: 'Trusted shirt',
          sku: 'SELLER-SKU',
          quantity: '2',
          unitAmount: { value: '12.34', currencyCode: 'EUR' },
          lineAmount: '24.68',
        },
      ],
      subtotal: '24.68',
      shipping: '5.00',
      total: '29.68',
    });
    assert.equal(getCanonicalPaymentAmountReceived(input), '29.68 EUR');
  });

  test('zero-decimal receipt values stay zero-decimal', () => {
    const pricing = getCanonicalInvoicePricing(snapshot('JPY', '1200'));

    assert.equal(pricing.items[0].unitAmount.value, '1200');
    assert.equal(pricing.items[0].lineAmount, '2400');
    assert.equal(pricing.shipping, '500');
    assert.equal(pricing.total, '2900');
  });

  test('fulfillment uses only canonical seller identity and catalog-proven production fields', () => {
    assert.deepEqual(getCanonicalFulfillmentItems(snapshot()), [
      {
        product_id: 'seller-product',
        sku: 'SELLER-SKU',
        merchize_sku: 'MERCHIZE-SKU',
        quantity: 2,
        price: 12.34,
        currency: 'EUR',
        image: 'https://example.test/trusted.jpg',
      },
    ]);
  });

  test('fulfillment rejects a canonical value that cannot cross the numeric wire safely', () => {
    const input = snapshot();
    input.lines[0].unitAmount.value = '9'.repeat(400);

    assert.throws(() => getCanonicalFulfillmentItems(input), /unsafe for fulfillment/);
  });
});

describe('Merchize availability', () => {
  const activeProduct = {
    is_active: true,
    is_deleted: false,
    is_private: false,
    is_taken_down: false,
    approval_status: 'approved',
    status: 'active',
  };

  test('accepts only complete active Merchize product publication evidence', () => {
    assert.equal(isMerchizeStorefrontProductAvailable(activeProduct), true);
    assert.equal(
      isMerchizeStorefrontProductAvailable({
        is_active: true,
        is_deleted: false,
        is_private: false,
        is_taken_down: false,
        approval_status: 'approved',
      }),
      true,
    );

    for (const unavailable of [
      { ...activeProduct, is_active: false },
      { ...activeProduct, is_deleted: true },
      { ...activeProduct, is_private: true },
      { ...activeProduct, is_taken_down: true },
      { ...activeProduct, approval_status: 'under_review' },
      { ...activeProduct, status: 'draft' },
      { ...activeProduct, status: 'retired' },
      { ...activeProduct, is_active: undefined },
    ]) {
      assert.equal(isMerchizeStorefrontProductAvailable(unavailable), false);
    }
  });

  test('rejects variants explicitly marked hidden, inactive, deleted, draft, or retired', () => {
    assert.equal(isMerchizeStorefrontVariantAvailable({}), true);
    assert.equal(isMerchizeStorefrontVariantAvailable({ status: 'active' }), true);

    for (const unavailable of [
      { is_active: false },
      { is_deleted: true },
      { is_hidden: true },
      { status: 'draft' },
      { status: 'retired' },
    ]) {
      assert.equal(isMerchizeStorefrontVariantAvailable(unavailable), false);
    }
  });
});

describe('Merchize variant mapping', () => {
  const variants = [
    {
      _id: 'storefront-variant-1',
      product: 'storefront-product-1',
      sku: 'SUPPLIER-SKU-9',
      sku_seller: ' STOREFRONT-SKU-1 ',
      title: 'Medium / White',
      retail_price: 25,
      image_uris: ['https://example.test/hoodie.jpg'],
      is_default: true,
      options: [
        {
          name: 'M',
          value: 'M',
          slug: 'm',
          attribute: { name: 'Size', value_type: 'size' },
        },
      ],
    },
    {
      _id: 'storefront-variant-2',
      product: 'storefront-product-1',
      sku: 'STOREFRONT-SKU-2',
      title: 'Large / Removed',
      retail_price: 25,
      image_uris: [],
      is_default: false,
      options: [
        {
          name: 'L',
          value: 'L',
          slug: 'l',
          attribute: { name: 'Size', value_type: 'size' },
        },
      ],
    },
  ] as ProductVariantsInterface['data'];

  function compatibility(
    variantId: string,
    status: StorefrontVariantCompatibilityResult['status'],
    supplierSku: string | null,
  ): StorefrontVariantCompatibilityResult {
    return {
      status,
      reasonCode:
        status === 'available' ? 'EXACT_CURRENT_PRESET_MATCH' : 'CURRENT_PRESET_MATCH_NOT_FOUND',
      storefrontProductId: 'storefront-product-1',
      storefrontVariantId: variantId,
      storefrontSku: `STOREFRONT-${variantId}`,
      productLineName: 'line',
      selectedOptions: { size: 'm' },
      supplierProductId: status === 'available' ? 'supplier-product-1' : null,
      supplierVariantId: status === 'available' ? 'supplier-variant-1' : null,
      supplierSku,
      candidateCount: status === 'available' ? 1 : 0,
      evidence: {},
    };
  }

  test('checkout maps only compatible variants and keeps supplier and storefront SKUs separate', () => {
    const result = mapCompatibleMerchizeVariants({
      variants,
      livePrices: new Map([['storefront-variant-1', 27.5]]),
      compatibilityResults: [
        compatibility('storefront-variant-1', 'available', 'SUPPLIER-SKU-9'),
        compatibility('storefront-variant-2', 'unavailable', null),
      ],
    });

    assert.equal(result.length, 1);
    assert.equal(result[0].supplierProductId, 'supplier-product-1');
    assert.equal(result[0].supplierVariantId, 'supplier-variant-1');
    assert.equal(result[0].sku, 'SUPPLIER-SKU-9');
    assert.equal(result[0].sellerSku, 'STOREFRONT-SKU-1');
    assert.equal(result[0].unitPriceUsd, 27.5);
  });

  test('the Django fulfillment payload preserves the seller SKU from the provider variant', () => {
    const [variant] = mapCompatibleMerchizeVariants({
      variants: variants.slice(0, 1),
      livePrices: new Map([['storefront-variant-1', 27.5]]),
      compatibilityResults: [compatibility('storefront-variant-1', 'available', 'SUPPLIER-SKU-9')],
    });
    const subtotal = { value: '27.50', currency: 'USD' };
    const shipping = { value: '0.00', currency: 'USD' };
    const snapshot = finalizeCanonicalOrderSnapshot({
      version: 'shop-alpha-order-v1',
      hashAlgorithm: 'sha256',
      createdAt: '2026-08-06T00:00:00.000Z',
      destination: { countryIso3: 'USA', region: 'CA' },
      currency: 'USD',
      lines: [
        {
          lineId: `${variant.productId}:${variant.variantId}`,
          productId: variant.productId,
          variantId: variant.variantId,
          supplierProductId: variant.supplierProductId,
          supplierVariantId: variant.supplierVariantId,
          sku: variant.sku,
          sellerSku: variant.sellerSku,
          title: variant.title,
          selectedOptions: variant.selectedOptions,
          imageUrl: variant.imageUrl,
          quantity: 1,
          unitAmount: subtotal,
          lineAmount: subtotal,
          shippingAllocation: shipping,
        },
      ],
      subtotal,
      shipping,
      total: subtotal,
    });

    assert.deepEqual(getCanonicalFulfillmentItems(snapshot), [
      {
        product_id: 'storefront-product-1',
        sku: 'STOREFRONT-SKU-1',
        merchize_sku: 'SUPPLIER-SKU-9',
        quantity: 1,
        price: 27.5,
        currency: 'USD',
        image: 'https://example.test/hoodie.jpg',
      },
    ]);
  });

  test('a missing seller SKU falls back only to a distinct storefront SKU', () => {
    for (const [sku, expected] of [
      [' legacy-storefront-sku ', 'legacy-storefront-sku'],
      [' supplier-sku-9 ', null],
    ] as const) {
      const [variant] = mapCompatibleMerchizeVariants({
        variants: [{ ...variants[0], sku, sku_seller: ' ' }],
        livePrices: new Map([['storefront-variant-1', 27.5]]),
        compatibilityResults: [
          compatibility('storefront-variant-1', 'available', 'SUPPLIER-SKU-9'),
        ],
      });

      assert.equal(variant.sellerSku, expected);
      assert.equal(variant.sku, 'SUPPLIER-SKU-9');
    }
  });

  test('checkout excludes an available result that lacks supplier SKU proof', () => {
    const result = mapCompatibleMerchizeVariants({
      variants: variants.slice(0, 1),
      livePrices: new Map([['storefront-variant-1', 27.5]]),
      compatibilityResults: [compatibility('storefront-variant-1', 'available', null)],
    });

    assert.deepEqual(result, []);
  });

  test('checkout excludes available results with incomplete supplier identity proof', () => {
    const incomplete = compatibility('storefront-variant-1', 'available', 'SUPPLIER-SKU-9');
    incomplete.supplierVariantId = null;

    const result = mapCompatibleMerchizeVariants({
      variants: variants.slice(0, 1),
      livePrices: new Map([['storefront-variant-1', 27.5]]),
      compatibilityResults: [incomplete],
    });

    assert.deepEqual(result, []);
  });
});

describe('Shipping quotes', () => {
  function row(overrides: Partial<CatalogItem> = {}): CatalogItem {
    return {
      SKU_product: 'PRODUCT',
      SKU_variant: 'SKU-1',
      tier_1_price: null,
      tier_2_price: null,
      tier_3_price: null,
      US_shipping_fee: 6,
      US_additional_shipping_fee: 2,
      EU_shipping_fee: 8,
      EU_additional_shipping_fee: 3,
      GB_shipping_fee: 9,
      GB_additional_shipping_fee: 4,
      CA_shipping_fee: null,
      CA_additional_shipping_fee: null,
      AU_shipping_fee: 10,
      AU_additional_shipping_fee: 5,
      ROW_shipping_fee: 11,
      ROW_additional_shipping_fee: 6,
      ...overrides,
    };
  }

  test('uses catalog shipping and preserves the existing per-unit minimum', () => {
    const quote = calculateStrictShippingQuoteUsd({
      lines: [{ lineId: 'line-1', sku: 'SKU-1', quantity: 2 }],
      catalogRows: [row()],
      countryIso3: 'USA',
    });

    assert.equal(quote.source, 'MERCHIZE_CATALOG');
    assert.equal(quote.totalUsdCents, 1_000);
    assert.deepEqual(quote.allocationsUsdCents, { 'line-1': 1_000 });
    assert.deepEqual(quote.rowFallbackSkus, []);
  });

  test('preserves checkout ROW-band behavior without inventing a flat rate', () => {
    const quote = calculateStrictShippingQuoteUsd({
      lines: [{ lineId: 'line-1', sku: 'SKU-1', quantity: 1 }],
      catalogRows: [row()],
      countryIso3: 'CAN',
    });

    assert.equal(quote.totalUsdCents, 1_100);
    // CAN maps directly to the existing ROW destination, so this is not a secondary fallback.
    assert.deepEqual(quote.rowFallbackSkus, []);
  });

  test('uses the existing ROW fallback when a mapped destination band is absent', () => {
    const quote = calculateStrictShippingQuoteUsd({
      lines: [{ lineId: 'line-1', sku: 'SKU-1', quantity: 1 }],
      catalogRows: [row({ GB_shipping_fee: null, GB_additional_shipping_fee: null })],
      countryIso3: 'GBR',
    });

    assert.equal(quote.totalUsdCents, 1_100);
    assert.deepEqual(quote.rowFallbackSkus, ['SKU-1']);
  });

  test('rejects missing SKU rows instead of using the historical $7/$5 fallback', () => {
    assert.throws(
      () =>
        calculateStrictShippingQuoteUsd({
          lines: [{ lineId: 'line-1', sku: 'MISSING', quantity: 1 }],
          catalogRows: [],
          countryIso3: 'USA',
        }),
      (error: unknown) =>
        error instanceof StrictShippingResolutionError &&
        error.code === 'MISSING_SHIPPING_CATALOG_ROW',
    );
  });

  test('rejects a missing destination and ROW band instead of fabricating shipping', () => {
    assert.throws(
      () =>
        calculateStrictShippingQuoteUsd({
          lines: [{ lineId: 'line-1', sku: 'SKU-1', quantity: 1 }],
          catalogRows: [
            row({
              EU_shipping_fee: null,
              EU_additional_shipping_fee: null,
              ROW_shipping_fee: null,
              ROW_additional_shipping_fee: null,
            }),
          ],
          countryIso3: 'FRA',
        }),
      (error: unknown) =>
        error instanceof StrictShippingResolutionError && error.code === 'INVALID_SHIPPING_BAND',
    );
  });
});

describe('Order snapshot resolution', () => {
  const catalogRow: CatalogItem = {
    SKU_product: 'SUPPLIER',
    SKU_variant: 'TRUSTED-SKU',
    tier_1_price: null,
    tier_2_price: null,
    tier_3_price: null,
    US_shipping_fee: 6,
    US_additional_shipping_fee: 2,
    EU_shipping_fee: 8,
    EU_additional_shipping_fee: 3,
    GB_shipping_fee: 9,
    GB_additional_shipping_fee: 4,
    CA_shipping_fee: null,
    CA_additional_shipping_fee: null,
    AU_shipping_fee: 10,
    AU_additional_shipping_fee: 5,
    ROW_shipping_fee: 11,
    ROW_additional_shipping_fee: 6,
  };

  function dependencies(
    overrides: Partial<CanonicalOrderResolverDependencies> = {},
  ): CanonicalOrderResolverDependencies {
    return {
      resolveProduct: async () => ({
        productId: 'trusted-product',
        title: 'Trusted product title',
        variants: [
          {
            variantId: 'trusted-variant',
            productId: 'trusted-product',
            supplierProductId: 'supplier-product',
            supplierVariantId: 'supplier-variant',
            sku: 'TRUSTED-SKU',
            sellerSku: 'TRUSTED-SELLER-SKU',
            title: 'Medium',
            selectedOptions: [
              { name: 'Size', value: 'M' },
              { name: 'Color', value: 'Blue' },
            ],
            imageUrl: 'https://images.example/trusted.jpg',
            unitPriceUsd: 10,
            priceSource: 'live',
            isAvailable: true,
          },
        ],
        isAvailable: true,
      }),
      resolveCatalogVariants: async () => [
        {
          sku: 'TRUSTED-SKU',
          supplierProductId: 'supplier-product',
          supplierVariantId: 'supplier-variant',
          catalogRow,
        },
      ],
      resolveCurrency: async () => ({ currency: 'USD', multiplier: 1 }),
      resolveShipping: async ({ lines, catalogVariants, countryIso3 }) =>
        calculateStrictShippingQuoteUsd({
          lines,
          catalogRows: catalogVariants.map((variant) => variant.catalogRow),
          countryIso3,
        }),
      now: () => new Date('2026-08-06T12:00:00.000Z'),
      ...overrides,
    };
  }

  const input = {
    selections: [
      { productId: 'browser-product-lookup', variantId: 'trusted-variant', quantity: 2 },
    ],
    destination: { countryIso3: 'USA', region: 'CA' },
  };

  test('cart bridge ignores browser price, SKU, title, and option metadata', () => {
    const selections = extractCanonicalOrderSelectionsFromCart([
      {
        variantId: 'trusted-variant',
        quantity: 2,
        title: 'ATTACKER TITLE',
        itemDetail: {
          product: 'browser-product-lookup',
          retail_price: 0.01,
          sku: 'ATTACKER-SKU',
          sku_seller: 'ATTACKER-SELLER-SKU',
          options: [{ name: 'ATTACKER OPTION' }],
        },
      },
    ]);

    assert.deepEqual(selections, [
      { productId: 'browser-product-lookup', variantId: 'trusted-variant', quantity: 2 },
    ]);
  });

  test('builds one sealed snapshot only from trusted provider and catalog data', async () => {
    const snapshot = await resolveCanonicalOrderSnapshot(input, dependencies());

    assert.equal(snapshot.currency, 'USD');
    assert.equal(snapshot.subtotal.value, '20.00');
    assert.equal(snapshot.shipping.value, '10.00');
    assert.equal(snapshot.total.value, '30.00');
    assert.equal(snapshot.lines[0].productId, 'trusted-product');
    assert.equal(snapshot.lines[0].variantId, 'trusted-variant');
    assert.equal(snapshot.lines[0].supplierProductId, 'supplier-product');
    assert.equal(snapshot.lines[0].supplierVariantId, 'supplier-variant');
    assert.equal(snapshot.lines[0].sku, 'TRUSTED-SKU');
    assert.equal(snapshot.lines[0].sellerSku, 'TRUSTED-SELLER-SKU');
    assert.equal(snapshot.lines[0].title, 'Trusted product title');
    assert.equal(snapshot.lines[0].imageUrl, 'https://images.example/trusted.jpg');
    assert.equal('tax' in snapshot, false);
  });

  test('preserves supported multi-currency calculation in the canonical values', async () => {
    const snapshot = await resolveCanonicalOrderSnapshot(
      input,
      dependencies({ resolveCurrency: async () => ({ currency: 'EUR', multiplier: 0.9 }) }),
    );

    assert.equal(snapshot.currency, 'EUR');
    assert.equal(snapshot.lines[0].unitAmount.value, '9.00');
    assert.equal(snapshot.subtotal.value, '18.00');
    assert.equal(snapshot.shipping.value, '9.00');
    assert.equal(snapshot.total.value, '27.00');
  });

  test('emits PayPal-valid zero-digit HUF and TWD amounts', async () => {
    for (const currency of ['HUF', 'TWD']) {
      const snapshot = await resolveCanonicalOrderSnapshot(
        input,
        dependencies({ resolveCurrency: async () => ({ currency, multiplier: 100 }) }),
      );

      assert.equal(snapshot.currency, currency);
      assert.equal(snapshot.lines[0].unitAmount.value, '1000');
      assert.equal(snapshot.subtotal.value, '2000');
      assert.equal(snapshot.shipping.value, '1000');
      assert.equal(snapshot.total.value, '3000');
      assert.equal(snapshot.total.value.includes('.'), false);
    }
  });

  test('merges duplicate selections before sealing and produces a deterministic hash', async () => {
    const first = await resolveCanonicalOrderSnapshot(input, dependencies());
    const second = await resolveCanonicalOrderSnapshot(
      {
        ...input,
        selections: [
          { productId: 'browser-product-lookup', variantId: 'trusted-variant', quantity: 1 },
          { productId: 'browser-product-lookup', variantId: 'trusted-variant', quantity: 1 },
        ],
      },
      dependencies(),
    );

    assert.equal(second.lines.length, 1);
    assert.equal(second.lines[0].quantity, 2);
    assert.equal(second.hash, first.hash);
  });

  test('rejects a variant that is not returned by the selected server product', async () => {
    await assert.rejects(
      () =>
        resolveCanonicalOrderSnapshot(
          { ...input, selections: [{ ...input.selections[0], variantId: 'made-up' }] },
          dependencies(),
        ),
      (error: unknown) =>
        error instanceof CanonicalOrderResolutionError && error.code === 'VARIANT_UNAVAILABLE',
    );
  });

  test('rejects trusted products marked hidden, draft, retired, or otherwise unavailable', async () => {
    const deps = dependencies();
    const original = deps.resolveProduct;
    deps.resolveProduct = async (lookup) => ({
      ...(await original(lookup)),
      isAvailable: false,
    });

    await assert.rejects(
      () => resolveCanonicalOrderSnapshot(input, deps),
      (error: unknown) =>
        error instanceof CanonicalOrderResolutionError && error.code === 'PRODUCT_UNAVAILABLE',
    );
  });

  test('rejects trusted variants marked unavailable', async () => {
    const deps = dependencies();
    const original = deps.resolveProduct;
    deps.resolveProduct = async (lookup) => {
      const product = await original(lookup);
      product.variants[0].isAvailable = false;
      return product;
    };

    await assert.rejects(
      () => resolveCanonicalOrderSnapshot(input, deps),
      (error: unknown) =>
        error instanceof CanonicalOrderResolutionError && error.code === 'VARIANT_UNAVAILABLE',
    );
  });

  test('rejects a server variant whose product relationship does not match', async () => {
    const deps = dependencies();
    const original = deps.resolveProduct;
    deps.resolveProduct = async (lookup) => {
      const product = await original(lookup);
      product.variants[0].productId = 'other-product';
      return product;
    };

    await assert.rejects(
      () => resolveCanonicalOrderSnapshot(input, deps),
      (error: unknown) =>
        error instanceof CanonicalOrderResolutionError && error.code === 'VARIANT_PRODUCT_MISMATCH',
    );
  });

  test('rejects missing catalog proof for a provider-resolved SKU', async () => {
    await assert.rejects(
      () =>
        resolveCanonicalOrderSnapshot(
          input,
          dependencies({ resolveCatalogVariants: async () => [] }),
        ),
      (error: unknown) =>
        error instanceof CanonicalOrderResolutionError && error.code === 'MISSING_CATALOG_VARIANT',
    );
  });

  test('rejects catalog proof whose supplier product or variant identity conflicts', async () => {
    for (const identityOverride of [
      { supplierProductId: 'other-supplier-product' },
      { supplierVariantId: 'other-supplier-variant' },
    ]) {
      await assert.rejects(
        () =>
          resolveCanonicalOrderSnapshot(
            input,
            dependencies({
              resolveCatalogVariants: async () => [
                {
                  sku: 'TRUSTED-SKU',
                  supplierProductId: 'supplier-product',
                  supplierVariantId: 'supplier-variant',
                  catalogRow,
                  ...identityOverride,
                },
              ],
            }),
          ),
        (error: unknown) =>
          error instanceof CanonicalOrderResolutionError &&
          error.code === 'CATALOG_VARIANT_IDENTITY_MISMATCH',
      );
    }
  });

  test('rejects unavailable live pricing', async () => {
    const deps = dependencies();
    const original = deps.resolveProduct;
    deps.resolveProduct = async (lookup) => {
      const product = await original(lookup);
      product.variants[0].unitPriceUsd = Number.NaN;
      return product;
    };

    await assert.rejects(
      () => resolveCanonicalOrderSnapshot(input, deps),
      (error: unknown) =>
        error instanceof CanonicalOrderResolutionError && error.code === 'LIVE_PRICE_UNAVAILABLE',
    );
  });

  test('rejects the unsafe flat shipping fallback', async () => {
    await assert.rejects(
      () =>
        resolveCanonicalOrderSnapshot(
          input,
          dependencies({
            resolveShipping: async () => ({
              source: 'FLAT_7',
              totalUsdCents: 1_200,
              allocationsUsdCents: { 'trusted-product:trusted-variant': 1_200 },
              rowFallbackSkus: [],
            }),
          }),
        ),
      (error: unknown) =>
        error instanceof CanonicalOrderResolutionError && error.code === 'UNSAFE_SHIPPING_FALLBACK',
    );
  });

  test('rejects oversized carts before any provider lookup', async () => {
    let productCalls = 0;
    const deps = dependencies({
      resolveProduct: async () => {
        productCalls += 1;
        throw new Error('should not run');
      },
    });
    const selections = Array.from(
      { length: CANONICAL_ORDER_RESOLUTION_LIMITS.maxSelectionCount + 1 },
      (_, index) => ({ productId: `product-${index}`, variantId: `variant-${index}`, quantity: 1 }),
    );

    await assert.rejects(
      () => resolveCanonicalOrderSnapshot({ ...input, selections }, deps),
      (error: unknown) =>
        error instanceof CanonicalOrderResolutionError && error.code === 'INVALID_ORDER_SELECTION',
    );
    assert.equal(productCalls, 0);
  });

  test('rejects duplicate lines whose aggregate quantity exceeds the line limit', async () => {
    await assert.rejects(
      () =>
        resolveCanonicalOrderSnapshot(
          {
            ...input,
            selections: [
              {
                productId: 'browser-product-lookup',
                variantId: 'trusted-variant',
                quantity: CANONICAL_ORDER_RESOLUTION_LIMITS.maxLineQuantity,
              },
              {
                productId: 'browser-product-lookup',
                variantId: 'trusted-variant',
                quantity: 1,
              },
            ],
          },
          dependencies(),
        ),
      (error: unknown) =>
        error instanceof CanonicalOrderResolutionError && error.code === 'INVALID_ORDER_SELECTION',
    );
  });

  test('bounds concurrent trusted-product resolution work', async () => {
    let active = 0;
    let peak = 0;
    let calls = 0;
    const selections = Array.from({ length: 10 }, (_, index) => ({
      productId: `product-${index}`,
      variantId: `variant-${index}`,
      quantity: 1,
    }));
    const deps = dependencies({
      resolveProduct: async (lookup) => {
        calls += 1;
        active += 1;
        peak = Math.max(peak, active);
        await new Promise((resolve) => setTimeout(resolve, 2));
        active -= 1;
        const index = lookup.slice('product-'.length);
        return {
          productId: lookup,
          title: `Product ${index}`,
          isAvailable: true,
          variants: [
            {
              variantId: `variant-${index}`,
              productId: lookup,
              supplierProductId: 'supplier-product',
              supplierVariantId: 'supplier-variant',
              sku: 'TRUSTED-SKU',
              sellerSku: null,
              title: `Variant ${index}`,
              selectedOptions: [],
              imageUrl: 'https://images.example/trusted.jpg',
              unitPriceUsd: 10,
              priceSource: 'live',
              isAvailable: true,
            },
          ],
        };
      },
      resolveShipping: async ({ lines }) => ({
        source: 'MERCHIZE_CATALOG',
        totalUsdCents: lines.length * 100,
        allocationsUsdCents: Object.fromEntries(lines.map((line) => [line.lineId, 100])),
        rowFallbackSkus: [],
      }),
    });

    const snapshot = await resolveCanonicalOrderSnapshot({ ...input, selections }, deps);

    assert.equal(snapshot.lines.length, 10);
    assert.equal(calls, 10);
    assert.ok(peak <= CANONICAL_ORDER_RESOLUTION_LIMITS.maxConcurrentProductResolutions);
  });
});
