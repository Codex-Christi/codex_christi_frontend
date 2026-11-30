import assert from 'node:assert/strict';
import test from 'node:test';
import { evaluateDestinationOptions } from './destinationAvailability';
import { createBrowseShippingExtrasLoader } from './productDestinationVerification';
import {
  supplierVariantRecord,
  type SupplierShippingBand,
} from '@/lib/merchizeCatalog/currentEvidence';
import { calculateStrictShippingQuoteUsd } from '@/lib/paypal/orderSnapshot/strictShipping';

function evaluate(bands: SupplierShippingBand[] | undefined, countryIso3 = 'USA') {
  const row = supplierVariantRecord(
    { _id: 'p', sku: 'P', variants: [] },
    { _id: 'v', sku: 'SKU', shipping_prices: bands },
  ).catalogRow;
  return evaluateDestinationOptions({
    options: [{ variantId: 'variant', sku: 'SKU' }],
    catalogRows: [row],
    countryIso3,
  });
}
test('destination availability uses the same trusted shipping rules as checkout', () => {
  assert.deepEqual(
    evaluate([{ to_zone: 'US', to_country: 'all', first_item: 7, additional_item: 2 }])
      .availableVariantIds,
    ['variant'],
  );
});
test('country checks preserve checkout regional-to-ROW fallback', () => {
  assert.deepEqual(
    evaluate([{ to_zone: 'ROW', to_country: 'all', first_item: 10, additional_item: 4 }], 'NGA')
      .availableVariantIds,
    ['variant'],
  );
});
test('complete evidence without a destination band is unsupported', () => {
  assert.deepEqual(
    evaluate([{ to_zone: 'US', to_country: 'all', first_item: 7, additional_item: 2 }], 'NGA')
      .unsupportedVariantIds,
    ['variant'],
  );
  assert.deepEqual(evaluate([]).unsupportedVariantIds, ['variant']);
});
test('missing shipping evidence is unverified, not a confirmed country restriction', () => {
  assert.deepEqual(evaluate(undefined).unverifiedVariantIds, ['variant']);
});
test('conflicting destination fees are unverified, never silently chosen', () => {
  assert.deepEqual(
    evaluate([
      { to_zone: 'US', to_country: 'US', first_item: 7, additional_item: 2 },
      { to_zone: 'US', to_country: 'US', first_item: 9, additional_item: 2 },
    ]).unverifiedVariantIds,
    ['variant'],
  );
});

test('the browse lookup loads lazily, shares a cold load, and reuses the warm result', async () => {
  const extras = new Map([['SKU', { us_post_service_added_fee: 2 }]]);
  let finish!: (value: typeof extras) => void;
  const coldLoad = new Promise<typeof extras>((resolve) => {
    finish = resolve;
  });
  let reads = 0;
  const load = createBrowseShippingExtrasLoader(() => {
    reads++;
    return coldLoad;
  });
  assert.equal(reads, 0);

  const first = load();
  const second = load();
  await Promise.resolve();
  assert.equal(reads, 1);
  assert.equal(first, second);
  finish(extras);
  assert.equal(await first, extras);
  assert.equal(await load(), extras);
  assert.equal(reads, 1);
});

test('a failed shared load is retried without caching the error', async () => {
  const extras = new Map();
  let reads = 0;
  const load = createBrowseShippingExtrasLoader(async () => {
    if (++reads === 1) throw new Error('Lookup unavailable');
    return extras;
  });

  await Promise.all([
    assert.rejects(load(), /Lookup unavailable/),
    assert.rejects(load(), /Lookup unavailable/),
  ]);
  assert.equal(reads, 1);
  assert.equal(await load(), extras);
  assert.equal(await load(), extras);
  assert.equal(reads, 2);
});

test('a shared lookup preserves country-specific options and US-only surcharges', async () => {
  const extras = new Map([['SKU', { us_post_service_added_fee: 2 }]]);
  const load = createBrowseShippingExtrasLoader(async () => extras);
  const catalogRows = [
    supplierVariantRecord(
      { _id: 'p', sku: 'P', variants: [] },
      {
        _id: 'v',
        sku: 'SKU',
        shipping_prices: [
          { to_zone: 'US', first_item: 7, additional_item: 2 },
          { to_zone: 'ROW', first_item: 10, additional_item: 4 },
        ],
      },
    ).catalogRow,
    supplierVariantRecord(
      { _id: 'p', sku: 'P', variants: [] },
      {
        _id: 'us-only',
        sku: 'SKU-US',
        shipping_prices: [{ to_zone: 'US', first_item: 7, additional_item: 2 }],
      },
    ).catalogRow,
  ];
  const options = [{ variantId: 'v', sku: 'SKU' }, { variantId: 'us-only', sku: 'SKU-US' }];

  await Promise.all(
    (['USA', 'CAN', 'NGA'] as const).map(async (countryIso3) => {
      const cachedExtras = await load();
      const input = { options, catalogRows, countryIso3 };
      const availability = evaluateDestinationOptions({ ...input, extrasBySku: cachedExtras });
      assert.deepEqual(availability, evaluateDestinationOptions({ ...input, extrasBySku: extras }));
      assert.deepEqual(
        availability.availableVariantIds,
        countryIso3 === 'USA' ? ['v', 'us-only'] : ['v'],
      );
      assert.deepEqual(availability.unsupportedVariantIds, countryIso3 === 'USA' ? [] : ['us-only']);

      const lines = [{ lineId: 'v', sku: 'SKU', quantity: 1 }];
      const inputQuote = { catalogRows, countryIso3, lines };
      const quote = calculateStrictShippingQuoteUsd({ ...inputQuote, extrasBySku: cachedExtras });
      assert.deepEqual(quote, calculateStrictShippingQuoteUsd({ ...inputQuote, extrasBySku: extras }));
      assert.equal(quote.totalUsdCents, countryIso3 === 'USA' ? 900 : 1_000);
    }),
  );
});
