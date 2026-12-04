import assert from 'node:assert/strict';
import test, { describe } from 'node:test';
import { findMatchingVariantForSelections } from '@/components/UI/Shop/ProductDetails/currentVariantStore';
import serialize from 'serialize-javascript';
import {
  supplierVariantRecord,
  type SupplierShippingBand,
} from '@/lib/merchizeCatalog/currentEvidence';
import { isMerchizeStorefrontProductAvailable } from '@/lib/paypal/orderSnapshot/merchizeAvailability';
import { calculateStrictShippingQuoteUsd } from '@/lib/paypal/orderSnapshot/strictShipping';
import {
  resolveCurrentProductLineCompatibility,
  type CurrentProductLineCompatibilityDependencies,
  type StorefrontVariantCompatibilityScanSummary,
} from './currentProductLineCompatibility';
import { evaluateDestinationOptions } from './destinationAvailability';
import { getVariantGalleryImageUrls, resolveProductGalleryImages } from './imageUrls';
import {
  canUseSavedListing,
  InvalidStorefrontListingPayloadError,
  parseStorefrontCategoryMetadata,
  parseStorefrontCollections,
  parseStorefrontListing,
} from './listingPayload';
import { createBrowseShippingExtrasLoader } from './productDestinationVerification';
import {
  isManualRepairProductLineReason,
  matchStorefrontVariantToCurrentPresets,
  parseCurrentProductLinePresetSearchResponse,
  parseStorefrontAllVariantsResponse,
  planCompatibilityIncidentMutation,
  resultFromCurrentCatalogSku,
  type CurrentProductLinePreset,
  type ProductLineSupplierIdentity,
  type StorefrontVariant,
} from './productLineCompatibility';
import { getProductOptionGroups, getProductOptionLayout } from './productOptionLayout';
import { fetchProductOptions, ProductOptionsError } from './productOptions';
import { createProductSearch, normalizeSearchQuery } from './productSearch';
import { getProductStructuredData } from './productStructuredData';
import type {
  BasicProductInterface,
  ClothingSizeValue,
  ProductVariantOptions,
  ProductVariantsInterface,
} from './productTypes';
import { fetchMerchizeJson, MerchizeProviderError } from './providerErrors';
import { getStorefrontPublication } from './publication';
import {
  scanPublishedStorefrontVariantCompatibilityInBatches,
  type PublishedVariantCompatibilityBatchOptions,
} from './publishedVariantCompatibilityAudit';
import { fetchStrictLiveStorefrontProductDetails } from './strictLiveProduct';

describe('Publication', () => {
  const published = {
    is_active: true,
    is_private: false,
    is_deleted: false,
    is_taken_down: false,
    approval_status: 'approved',
  };

  test('display publication requires actual negative evidence, not missing legacy fields', () => {
    for (const product of [
      null,
      undefined,
      [],
      {},
      { title: 'Legacy product' },
      { is_active: 'false' },
    ]) {
      assert.equal(getStorefrontPublication(product), 'unknown');
    }
    assert.equal(isMerchizeStorefrontProductAvailable({}), false);
    assert.equal(getStorefrontPublication(published), 'published');
    for (const change of [
      { is_active: false },
      { is_private: true },
      { is_deleted: true },
      { is_taken_down: true },
      { approval_status: ' PENDING ' },
      { status: 'draft' },
      { _storefront_not_found: true },
    ]) {
      assert.equal(getStorefrontPublication({ ...published, ...change }), 'unpublished');
    }
    assert.equal(getStorefrontPublication({ ...published, status: ' Active ' }), 'published');
  });
});

describe('Listing payloads', () => {
  test('category payloads require meaningful identities but permit an intentional empty collection', () => {
    assert.deepEqual(parseStorefrontCollections({ success: true, data: { collections: [] } }), []);
    for (const value of [
      null,
      {},
      { data: { collections: [{}] } },
      { success: false, data: { collections: [] } },
    ]) {
      assert.throws(() => parseStorefrontCollections(value), InvalidStorefrontListingPayloadError);
    }
    assert.throws(
      () => parseStorefrontCategoryMetadata({ data: {} }),
      InvalidStorefrontListingPayloadError,
    );
    assert.throws(
      () => parseStorefrontCategoryMetadata({ data: { name: ' ' } }),
      InvalidStorefrontListingPayloadError,
    );
    assert.equal(
      parseStorefrontCategoryMetadata({ data: { name: 'Hoodies', cover: null } }).name,
      'Hoodies',
    );
  });

  test('listings reject bad rows, duplicate identities, wrong pages, and oversized responses', () => {
    const product = { _id: 'p1', title: 'Hoodie', retail_price: '30' };
    const data = { total: 1, pages: 1, page: 1, products: [product] };
    assert.equal(
      parseStorefrontListing({ success: true, data }, 1, 15).products[0].retail_price,
      '30',
    );
    for (const override of [
      { products: null },
      { products: [{}] },
      { page: 2 },
      { pages: -1 },
      { total: 0 },
      { products: [product, product], total: 2 },
      { products: [{ ...product, retail_price: 'NaN' }] },
    ])
      assert.throws(
        () => parseStorefrontListing({ data: { ...data, ...override } }, 1, 15),
        InvalidStorefrontListingPayloadError,
      );
    assert.throws(
      () => parseStorefrontListing({ data }, 1, 0),
      InvalidStorefrontListingPayloadError,
    );
    assert.deepEqual(
      parseStorefrontListing({ data: { page: 1, pages: 0, total: 0, products: [] } }, 1, 15)
        .products,
      [],
    );
  });

  test('saved listings never override confirmed missing or invalid-request responses', () => {
    for (const status of [404, 410, 400, 422])
      assert.equal(canUseSavedListing(new MerchizeProviderError({ url: '', status })), false);
    for (const status of [null, 403, 408, 429, 503])
      assert.equal(canUseSavedListing(new MerchizeProviderError({ url: '', status })), true);
    assert.equal(canUseSavedListing(new InvalidStorefrontListingPayloadError()), true);
    assert.equal(canUseSavedListing(new SyntaxError('Invalid JSON')), true);
    assert.equal(canUseSavedListing(new Error('Programming error')), false);
  });
});

describe('Product search', () => {
  const products = [
    'Classic White Logo T-shirt',
    'Classic Black Hoodie',
    'Photographer For Christ Hoodie',
    'Café Cap',
  ].map((title, id) => ({ id: String(id), title, image: null, price: 30 }));
  const search = createProductSearch(products);

  test('search supports word prefixes, reordered words, and punctuation', () => {
    assert.deepEqual(
      search('white cla').map((item) => item.id),
      ['0'],
    );
    assert.deepEqual(
      search('t-shirt').map((item) => item.id),
      ['0'],
    );
    assert.deepEqual(
      search('cafe').map((item) => item.id),
      ['3'],
    );
  });

  test('fuzzy suggestions tolerate a typo but require every query word', () => {
    assert.deepEqual(
      search('hodie').map((item) => item.id),
      ['1', '2'],
    );
    assert.deepEqual(
      search('clasik white').map((item) => item.id),
      ['0'],
    );
    assert.deepEqual(search('hoodie unicorn'), []);
    assert.deepEqual(search('   '), []);
    assert.deepEqual(search('!!!'), []);
    assert.equal(search('classic', 1).length, 1);
  });

  test('queries are normalized and bounded before matching or supplier lookup', () => {
    assert.equal(normalizeSearchQuery('  Classic\n  White\u0000Logo  '), 'Classic White Logo');
    assert.equal(normalizeSearchQuery('a'.repeat(500)).length, 100);
  });
});

describe('Gallery images', () => {
  const cdn = 'https://d2dytk4tvgwhb4.cloudfront.net';
  const legacy = `${cdn}/store/products/product-1/front/thumb.jpg`;

  test('supplier gallery images replace rejected legacy previews before options load', () => {
    assert.deepEqual(
      resolveProductGalleryImages({
        metadata: { image: legacy, gallery_uris: ['store/gallery/front', 'store/gallery/back'] },
      }),
      [`${cdn}/store/gallery/front/thumb.jpg`, `${cdn}/store/gallery/back/thumb.jpg`],
    );
  });

  test('saved default-variant images give live and snapshot data the same initial gallery', () => {
    const variants = [
      { image_uris: ['store/other/front'], is_default: false },
      { image_uris: ['store/default/front', 'store/default/back'], is_default: true },
    ];
    const live = resolveProductGalleryImages({ metadata: { image: legacy }, variants });
    const snapshot = resolveProductGalleryImages({
      metadata: { image: `${cdn}/store/default/front/thumb.jpg` },
      variants,
    });
    assert.deepEqual(live, snapshot);
    assert.deepEqual(live, [
      `${cdn}/store/default/front/thumb.jpg`,
      `${cdn}/store/default/back/thumb.jpg`,
    ]);
  });

  test('a default variant without usable images does not hide another variant image', () => {
    assert.deepEqual(
      resolveProductGalleryImages({
        variants: [
          { image_uris: [legacy], is_default: true },
          { image_uris: ['store/valid/front'] },
        ],
      }),
      [`${cdn}/store/valid/front/thumb.jpg`],
    );
  });

  test('server-provided and known local images stay local through gallery hydration', () => {
    const fallbackImageUrl = '/Jesus_hoodie.png';
    const images = resolveProductGalleryImages({ metadata: { image: legacy }, fallbackImageUrl });
    assert.deepEqual(images, [fallbackImageUrl]);
    assert.deepEqual(
      resolveProductGalleryImages({
        metadata: { image: legacy },
        initialImageUrls: images,
      }),
      images,
    );
  });

  test('image selection ignores malformed, blank, duplicate and legacy entries', () => {
    assert.deepEqual(
      resolveProductGalleryImages({
        metadata: {
          gallery_uris: [
            null,
            1,
            '',
            ' ',
            legacy,
            '/store/products/id/front',
            'store/valid.jpg',
            'store/valid.jpg',
          ],
        },
      }),
      [`${cdn}/store/valid.jpg`],
    );
    assert.deepEqual(getVariantGalleryImageUrls({ image_uris: 'not-an-array' }), []);
    assert.deepEqual(resolveProductGalleryImages({ metadata: { image: legacy } }), []);
  });
});

describe('Product structured data', () => {
  const product: BasicProductInterface['data'] = {
    _id: 'product-1',
    slug: 'product-1',
    title: 'Actual product',
    description: '',
    image: '',
    retail_price: '35.00',
    is_active: true,
    is_deleted: false,
    is_private: false,
    is_taken_down: false,
    approval_status: 'approved',
    status: 'active',
  };
  const details = {
    description: 'Actual supplier description',
    url: 'https://shop.example/product/1',
  };

  test('published display data describes the listed price without inventing stock or reviews', () => {
    const data = getProductStructuredData({
      product,
      ...details,
      image: 'https://images.example/model.jpg',
    });
    assert.equal(data.name, product.title);
    assert.equal(data.image, 'https://images.example/model.jpg');
    assert.deepEqual(data.offers, {
      '@type': 'Offer',
      url: details.url,
      price: '35',
      priceCurrency: 'USD',
    });
    for (const field of ['availability', 'itemCondition', 'shippingDetails', 'priceValidUntil'])
      assert.ok(!(field in data.offers!));
    assert.ok(!('review' in data));
    assert.ok(!('aggregateRating' in data));
  });

  test('missing or explicitly unavailable publication data never describes an active offer', () => {
    for (const patch of [
      { is_active: undefined },
      { is_deleted: undefined },
      { is_private: undefined },
      { is_taken_down: undefined },
      { approval_status: undefined },
      { is_active: false },
      { is_deleted: true },
      { is_private: true },
      { is_taken_down: true },
      { approval_status: 'pending' },
      { status: 'retired' },
    ]) {
      const data = getProductStructuredData({ product: { ...product, ...patch }, ...details });
      assert.ok(!('offers' in data), JSON.stringify(patch));
      assert.equal(data.name, product.title);
      assert.ok(!('availability' in data));
    }
  });

  test('unknown, zero, negative and non-finite display prices are not advertised as offers', () => {
    for (const retail_price of ['', ' ', '0', '-1', 'NaN', 'Infinity', 'not a price']) {
      const data = getProductStructuredData({ product: { ...product, retail_price }, ...details });
      assert.ok(!('offers' in data), retail_price);
    }
  });

  test('structured data keeps the existing safe script serialization', () => {
    const title = '</script><script>alert("not executable")</script>';
    const data = getProductStructuredData({ product: { ...product, title }, ...details });
    const json = serialize(data);
    assert.doesNotMatch(json, /<\/script/i);
    assert.equal(JSON.parse(json).name, title);
  });
});

describe('Product options', () => {
  const signal = new AbortController().signal;

  test('product options use an encoded product/country URL, no-store and the caller signal', async () => {
    const result = await fetchProductOptions(
      'product/1',
      'NGA&other=USA',
      signal,
      async (url, init) => {
        assert.equal(url, '/next-api/shop/products/product%2F1/variants?country=NGA%26other%3DUSA');
        assert.equal(init?.cache, 'no-store');
        assert.equal(init?.credentials, 'same-origin');
        assert.equal(init?.signal, signal);
        return Response.json({
          data: [],
          countryName: 'Nigeria',
          unavailabilityReason: 'shipping_unavailable',
        });
      },
    );
    assert.equal(result.countryName, 'Nigeria');
    assert.equal(result.unavailabilityReason, 'shipping_unavailable');
    assert.deepEqual(result.data, []);
  });

  test('a confirmed empty destination is distinct from an incomplete verification', async () => {
    await assert.rejects(
      fetchProductOptions('product-1', 'USA', signal, async () =>
        Response.json({ data: [], verificationIncomplete: true }),
      ),
      (error: unknown) => error instanceof ProductOptionsError && error.retryable,
    );
    const result = await fetchProductOptions('product-1', 'USA', signal, async () =>
      Response.json({
        data: [{ _id: 'verified-option' }],
        verificationIncomplete: true,
      }),
    );
    assert.equal(result.data.length, 1);
    assert.equal(result.verificationIncomplete, true);
  });

  test('only transient HTTP errors qualify for an automatic retry', async () => {
    for (const status of [400, 401, 403, 404, 429, 500, 503]) {
      await assert.rejects(
        fetchProductOptions('product-1', 'USA', signal, async () =>
          Response.json({ error: 'Please try again.' }, { status }),
        ),
        (error: unknown) =>
          error instanceof ProductOptionsError &&
          error.message === 'Please try again.' &&
          error.retryable === (status === 429 || status >= 500),
      );
    }
  });

  test('malformed success responses cannot enable option selection', async () => {
    for (const payload of [null, [], {}, { data: null }, { data: 'not options' }]) {
      await assert.rejects(
        fetchProductOptions('product-1', 'USA', signal, async () => Response.json(payload)),
        ProductOptionsError,
      );
    }
  });

  test('an HTML error page retains its HTTP retry policy', async () => {
    for (const status of [404, 503]) {
      await assert.rejects(
        fetchProductOptions(
          'product-1',
          'USA',
          signal,
          async () => new Response('<html>Unavailable</html>', { status }),
        ),
        (error: unknown) =>
          error instanceof ProductOptionsError && error.retryable === (status === 503),
      );
    }
  });

  test('aborting a response read is not converted into a new retryable error', async () => {
    const controller = new AbortController();
    const cancelled = new Error('Request cancelled');
    await assert.rejects(
      fetchProductOptions(
        'product-1',
        'USA',
        controller.signal,
        async () =>
          ({
            ok: true,
            json: async () => {
              controller.abort();
              throw cancelled;
            },
          }) as unknown as Response,
      ),
      (error: unknown) => error === cancelled,
    );
  });
});

describe('Product option layout', () => {
  function variant(options: ProductVariantOptions): ProductVariantsInterface['data'][number] {
    return {
      _id: 'variant',
      image_uris: [],
      retail_price: 20,
      is_default: false,
      title: 'Test',
      options,
      sku: 'sku',
      product: 'product',
    };
  }

  test('layout hints preserve selector order, deduplicate values, and omit empty groups', () => {
    const variants = [
      variant([
        { name: 'XL', value: 'XL', slug: 'xl', attribute: { name: 'Size', value_type: 'size' } },
        { name: 'White', value: '#ffffff', attribute: { name: 'Color', value_type: 'color' } },
      ]),
      variant([
        { name: 'S', value: 'S', slug: 's', attribute: { name: 'Size', value_type: 'size' } },
        { name: 'Black', value: '#000000', attribute: { name: 'Color', value_type: 'color' } },
      ]),
      variant([
        { name: 'M', value: 'M', slug: 'm', attribute: { name: 'Size', value_type: 'size' } },
        { name: 'Black', value: '#000000', attribute: { name: 'Color', value_type: 'color' } },
      ]),
    ];
    const layout = getProductOptionLayout(variants);
    assert.deepEqual(
      layout.map((group) => group.attribute),
      ['size', 'color'],
    );
    assert.deepEqual(
      layout[0].options.map((option) => option.label),
      ['S', 'M', 'XL'],
    );
    assert.deepEqual(
      layout[1].options.map((option) => option.label),
      ['Black', 'White'],
    );
    assert.equal(getProductOptionGroups(variants)[0].options[0], variants[0].options[0]);
  });

  test('layout serialization contains geometry labels only, not sellability or money', () => {
    const layout = getProductOptionLayout([
      variant([
        {
          name: 'Printed label',
          value: 'printed',
          attribute: { name: 'label', value_type: 'label' },
        },
      ]),
    ]);
    assert.deepEqual(layout, [
      {
        attribute: 'label',
        title: 'Label:',
        options: [{ label: 'Printed label', value: 'printed', key: 'printed-label' }],
      },
    ]);
    assert.doesNotMatch(JSON.stringify(layout), /retail_price|is_default|sku|image_uris|is_active/);
  });

  test('a missing variant snapshot does not invent product options', () => {
    assert.deepEqual(getProductOptionLayout([]), []);
  });

  test('grouping reads each variant once and preserves the original selection objects', () => {
    const original = variant([
      { name: 'White', value: '#ffffff', attribute: { name: 'Color', value_type: 'color' } },
      { name: 'M', value: 'M', slug: 'm', attribute: { name: 'Size', value_type: 'size' } },
      { name: 'Product', value: 'shirt', attribute: { name: 'Product', value_type: 'product' } },
    ]);
    let reads = 0;
    const groups = getProductOptionGroups([
      {
        ...original,
        get options() {
          reads += 1;
          return original.options;
        },
      },
    ]);

    assert.equal(reads, 1);
    assert.deepEqual(
      groups.map((group) => group.attribute),
      ['size', 'color'],
    );
    assert.equal(groups[0].options[0], original.options[1]);
    assert.equal(groups[1].options[0], original.options[0]);
  });

  test('duplicate values keep their first position and latest metadata', () => {
    const original = variant([
      {
        name: 'Black',
        value: '#000000',
        slug: 'old',
        attribute: { name: 'Color', value_type: 'color' },
      },
      { name: 'White', value: '#ffffff', attribute: { name: 'Color', value_type: 'color' } },
    ]);
    const updated = variant([
      {
        name: 'Jet black',
        value: '#000000',
        slug: 'updated',
        attribute: { name: 'Color', value_type: 'color' },
      },
    ]);
    const [colors] = getProductOptionGroups([original, updated]);

    assert.deepEqual(colors.options, [updated.options[0], original.options[1]]);
    assert.equal(original.options[0].slug, 'old');
  });
});

describe('Destination availability', () => {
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
    const options = [
      { variantId: 'v', sku: 'SKU' },
      { variantId: 'us-only', sku: 'SKU-US' },
    ];

    await Promise.all(
      (['USA', 'CAN', 'NGA'] as const).map(async (countryIso3) => {
        const cachedExtras = await load();
        const input = { options, catalogRows, countryIso3 };
        const availability = evaluateDestinationOptions({ ...input, extrasBySku: cachedExtras });
        assert.deepEqual(
          availability,
          evaluateDestinationOptions({ ...input, extrasBySku: extras }),
        );
        assert.deepEqual(
          availability.availableVariantIds,
          countryIso3 === 'USA' ? ['v', 'us-only'] : ['v'],
        );
        assert.deepEqual(
          availability.unsupportedVariantIds,
          countryIso3 === 'USA' ? [] : ['us-only'],
        );

        const lines = [{ lineId: 'v', sku: 'SKU', quantity: 1 }];
        const inputQuote = { catalogRows, countryIso3, lines };
        const quote = calculateStrictShippingQuoteUsd({ ...inputQuote, extrasBySku: cachedExtras });
        assert.deepEqual(
          quote,
          calculateStrictShippingQuoteUsd({ ...inputQuote, extrasBySku: extras }),
        );
        assert.equal(quote.totalUsdCents, countryIso3 === 'USA' ? 900 : 1_000);
      }),
    );
  });
});

function storefrontVariant(): StorefrontVariant {
  return {
    _id: 'storefront-variant-1',
    product: 'storefront-product-1',
    sku: 'STORE-SKU-1',
    title: 'Medium / Chalky Mint',
    retail_price: 29,
    image_uris: [],
    is_default: false,
    options: [
      {
        name: 'long_sleeve_db',
        value: 'long_sleeve_db',
        attribute: { name: 'Product', value_type: 'product' },
      },
      {
        name: 'M',
        value: 'M',
        slug: 'm',
        attribute: { name: 'Size', value_type: 'size' },
      },
      {
        name: 'Chalky Mint',
        value: 'Chalky Mint',
        slug: 'chalky-mint',
        attribute: { name: 'Color', value_type: 'color' },
      },
    ],
  } as StorefrontVariant;
}

function currentPreset(
  variants: Array<{ _id: string; sku: string; options: unknown[] }>,
  overrides: Partial<CurrentProductLinePreset> = {},
): CurrentProductLinePreset {
  return {
    _id: 'supplier-product-1',
    sku: 'long_sleeve_db',
    title: 'Long Sleeve DB',
    variants,
    ...overrides,
  };
}

const matchingOptions = [
  { attribute_type: 'size', value: 'M' },
  { attribute_type: 'color', value: 'Chalky Mint' },
];

describe('Product line compatibility', () => {
  function labeledVariant(overrides: Partial<StorefrontVariant> = {}): StorefrontVariant {
    const variant = storefrontVariant();
    variant.options.push({
      name: 'Christi',
      value: 'Christi',
      slug: 'christi',
      attribute: { name: 'label', value_type: 'label' },
    });
    return { ...variant, ...overrides };
  }

  test('proves a storefront variant only through an exact current product line and options', () => {
    const result = matchStorefrontVariantToCurrentPresets(labeledVariant(), [
      currentPreset([
        { _id: 'supplier-variant-1', sku: 'SUPPLIER-SKU-9', options: matchingOptions },
      ]),
    ]);

    assert.equal(result.status, 'available');
    assert.equal(result.reasonCode, 'EXACT_CURRENT_PRESET_MATCH');
    assert.equal(result.storefrontSku, 'STORE-SKU-1');
    assert.equal(result.supplierProductId, 'supplier-product-1');
    assert.equal(result.supplierVariantId, 'supplier-variant-1');
    assert.equal(result.supplierSku, 'SUPPLIER-SKU-9');
    assert.deepEqual(result.selectedOptions, {
      size: 'm',
      color: 'chalkymint',
      label: 'christi',
    });
  });

  test('maps the six 6014 Blues Spruce sizes to Blue Spruce without fuzzy matching', () => {
    const title = 'Long Sleeve T-shirt Comfort Colors 6014 (Made in US)';
    const sizes = ['S', 'M', 'L', 'XL', '2XL', '3XL'] as const;
    const options = (size: string, color: string) => [
      { attribute_type: 'size', value: size },
      { attribute_type: 'color', value: color },
    ];
    const supplierVariants = sizes.map((size, i) => ({
      _id: `fixture-supplier-${i}`,
      sku: `6014US000BSPAA0${i + 1}`,
      options: options(size, 'Blue Spruce'),
    }));
    const preset = currentPreset(supplierVariants, { sku: '6014US', title });
    const variant = (size: ClothingSizeValue, productLine = title) =>
      labeledVariant({
        options: [
          {
            name: productLine,
            value: productLine,
            attribute: { name: 'Product', value_type: 'product' },
          },
          {
            name: size,
            value: size,
            slug: size.toLowerCase() as Lowercase<ClothingSizeValue>,
            attribute: { name: 'Size', value_type: 'size' },
          },
          {
            name: 'Blues Spruce',
            value: 'Blues Spruce',
            attribute: { name: 'Color', value_type: 'color' },
          },
        ],
      });
    sizes.forEach((size, i) => {
      const result = matchStorefrontVariantToCurrentPresets(variant(size), [preset]);
      assert.equal(result.status, 'available');
      assert.equal(result.supplierSku, `6014US000BSPAA0${i + 1}`);
      assert.equal(result.selectedOptions.color, 'bluesspruce');
    });
    assert.equal(
      matchStorefrontVariantToCurrentPresets(variant('XS'), [preset]).status,
      'unavailable',
    );
    assert.equal(
      matchStorefrontVariantToCurrentPresets(variant('M'), [{ ...preset, sku: 'OTHER' }]).status,
      'unavailable',
    );
    assert.equal(
      matchStorefrontVariantToCurrentPresets(variant('M', 'Another product'), [
        { ...preset, title: 'Another product' },
      ]).status,
      'unavailable',
    );
    const duplicate = {
      _id: 'other-variant',
      sku: 'other-sku',
      options: options('M', 'Blue Spruce'),
    };
    assert.equal(
      matchStorefrontVariantToCurrentPresets(variant('M'), [
        { ...preset, variants: [...supplierVariants, duplicate] },
      ]).reasonCode,
      'CURRENT_PRESET_MATCH_AMBIGUOUS',
    );
    const exact = { ...duplicate, options: options('M', 'Blues Spruce') };
    assert.equal(
      matchStorefrontVariantToCurrentPresets(variant('M'), [
        { ...preset, variants: [...supplierVariants, exact] },
      ]).supplierSku,
      exact.sku,
    );
  });

  test('does not accept an option match from a fuzzy product-line search result', () => {
    const result = matchStorefrontVariantToCurrentPresets(labeledVariant(), [
      currentPreset(
        [{ _id: 'supplier-variant-1', sku: 'SUPPLIER-SKU-9', options: matchingOptions }],
        { sku: 'long_sleeve_db_old', title: 'Long Sleeve DB Old' },
      ),
    ]);

    assert.equal(result.status, 'unavailable');
    assert.equal(result.reasonCode, 'CURRENT_PRESET_MATCH_NOT_FOUND');
    assert.equal(result.evidence.exactProductLinePresetCount, 0);
  });

  test('requires an unambiguous exact production-option match', () => {
    const result = matchStorefrontVariantToCurrentPresets(labeledVariant(), [
      currentPreset([
        { _id: 'supplier-variant-1', sku: 'SUPPLIER-SKU-1', options: matchingOptions },
        { _id: 'supplier-variant-2', sku: 'SUPPLIER-SKU-2', options: matchingOptions },
      ]),
    ]);

    assert.equal(result.status, 'unavailable');
    assert.equal(result.reasonCode, 'CURRENT_PRESET_MATCH_AMBIGUOUS');
    assert.equal(result.candidateCount, 2);
    assert.deepEqual(
      (result.evidence.ambiguousCandidates as Array<{ supplierVariantId: string }>).map(
        (candidate) => candidate.supplierVariantId,
      ),
      ['supplier-variant-1', 'supplier-variant-2'],
    );
  });

  test('rejects a changed current production option while ignoring non-production label metadata', () => {
    const result = matchStorefrontVariantToCurrentPresets(labeledVariant(), [
      currentPreset([
        {
          _id: 'supplier-variant-1',
          sku: 'SUPPLIER-SKU-1',
          options: [
            { attribute_type: 'size', value: 'M' },
            { attribute_type: 'color', value: 'White' },
          ],
        },
      ]),
    ]);

    assert.equal(result.status, 'unavailable');
    assert.equal(result.reasonCode, 'CURRENT_PRESET_MATCH_NOT_FOUND');
  });

  test('rejects an obsolete storefront production option that the current line no longer defines', () => {
    const variant = labeledVariant({
      options: [
        ...labeledVariant().options,
        {
          name: 'Vintage',
          value: 'Vintage',
          slug: 'vintage',
          attribute: { name: 'Material', value_type: 'material' },
        },
      ] as unknown as StorefrontVariant['options'],
    });
    const result = matchStorefrontVariantToCurrentPresets(variant, [
      currentPreset([
        { _id: 'supplier-variant-1', sku: 'SUPPLIER-SKU-1', options: matchingOptions },
      ]),
    ]);

    assert.equal(result.status, 'unavailable');
    assert.equal(result.reasonCode, 'CURRENT_PRESET_MATCH_NOT_FOUND');
  });

  test('missing Product option needs exact SKU membership in a complete catalog generation', () => {
    const variant = labeledVariant({
      options: labeledVariant().options.filter(
        (option) => option.attribute?.value_type !== 'product',
      ) as StorefrontVariant['options'],
    });
    const identity = {
      supplierProductId: 'supplier-product-2',
      supplierVariantId: 'supplier-variant-2',
      supplierSku: 'STORE-SKU-1',
    };

    assert.equal(resultFromCurrentCatalogSku(variant, identity, true).status, 'available');
    assert.equal(
      resultFromCurrentCatalogSku(variant, null, true).reasonCode,
      'CURRENT_CATALOG_SKU_NOT_FOUND',
    );
    assert.equal(
      resultFromCurrentCatalogSku(variant, identity, false).reasonCode,
      'CURRENT_CATALOG_GENERATION_UNAVAILABLE',
    );
  });

  test('malformed provider preset shapes are transient errors, not empty current catalogs', () => {
    assert.throws(
      () =>
        parseCurrentProductLinePresetSearchResponse({
          success: false,
          data: { presets: [] },
        }),
      /unsuccessful/,
    );
    assert.throws(() => parseCurrentProductLinePresetSearchResponse({}), /data object/);
    assert.throws(() => parseCurrentProductLinePresetSearchResponse({ data: {} }), /presets array/);
    assert.throws(
      () => parseCurrentProductLinePresetSearchResponse({ data: { presets: [{ sku: 'line' }] } }),
      /variants array/,
    );
    assert.throws(
      () =>
        parseCurrentProductLinePresetSearchResponse({
          data: { presets: [{ sku: 'line', variants: [null] }] },
        }),
      /malformed variant/,
    );
    assert.deepEqual(parseCurrentProductLinePresetSearchResponse({ data: { presets: [] } }), []);
  });

  test('incident planning avoids healthy/transient clutter and advances only a reopened episode', () => {
    assert.deepEqual(
      planCompatibilityIncidentMutation(
        { status: 'available', reasonCode: 'EXACT_CURRENT_PRESET_MATCH' },
        null,
      ),
      { action: 'none' },
    );
    assert.deepEqual(
      planCompatibilityIncidentMutation(
        { status: 'unverified', reasonCode: 'CURRENT_PRESET_PROVIDER_UNAVAILABLE' },
        { status: 'unavailable', incidentEpisode: 4 },
      ),
      { action: 'none' },
    );
    assert.deepEqual(
      planCompatibilityIncidentMutation(
        { status: 'available', reasonCode: 'EXACT_CURRENT_PRESET_MATCH' },
        { status: 'unavailable', incidentEpisode: 4 },
      ),
      { action: 'resolve', incidentEpisode: 4 },
    );
    assert.deepEqual(
      planCompatibilityIncidentMutation(
        { status: 'unavailable', reasonCode: 'CURRENT_PRESET_MATCH_NOT_FOUND' },
        { status: 'resolved', incidentEpisode: 4 },
      ),
      { action: 'update', incidentEpisode: 5 },
    );
  });

  test('malformed all-variants payload cannot masquerade as an empty current response', () => {
    assert.throws(() => parseStorefrontAllVariantsResponse({ data: null }), /variants array/);
    assert.throws(() => parseStorefrontAllVariantsResponse({ data: [null] }), /malformed variant/);
    assert.deepEqual(parseStorefrontAllVariantsResponse({ data: [] }), []);
  });
});

describe('Current product line compatibility', () => {
  const EXPECTED_IDENTITY: ProductLineSupplierIdentity = {
    supplierProductId: 'supplier-product-1',
    supplierVariantId: 'supplier-variant-1',
    supplierSku: 'SUPPLIER-SKU-9',
  };

  async function resolveWithCatalog(
    resolveCurrentCatalogVariants: CurrentProductLineCompatibilityDependencies['resolveCurrentCatalogVariants'],
  ) {
    const requestedCatalogSkus: string[][] = [];
    const resolution = await resolveCurrentProductLineCompatibility([storefrontVariant()], {
      persist: false,
      dependencies: {
        async fetchCurrentPresets() {
          return [
            currentPreset([
              {
                _id: EXPECTED_IDENTITY.supplierVariantId,
                sku: EXPECTED_IDENTITY.supplierSku,
                options: matchingOptions,
              },
            ]),
          ];
        },
        async resolveCurrentCatalogVariants(skus) {
          requestedCatalogSkus.push(skus);
          return resolveCurrentCatalogVariants(skus);
        },
      },
    });
    return { resolution, requestedCatalogSkus };
  }

  test('keeps a preset-backed variant sellable only when the completed catalog identity matches exactly', async () => {
    const { resolution, requestedCatalogSkus } = await resolveWithCatalog(async () => ({
      generationAvailable: true,
      variants: [EXPECTED_IDENTITY],
    }));

    assert.deepEqual(requestedCatalogSkus, [[EXPECTED_IDENTITY.supplierSku]]);
    assert.equal(resolution.results[0].status, 'available');
    assert.equal(resolution.results[0].reasonCode, 'EXACT_CURRENT_PRESET_AND_CATALOG_MATCH');
    assert.equal(resolution.sellableVariants.length, 1);
  });

  test('blocks and diagnoses a preset-backed variant whose supplier SKU is absent from the completed catalog', async () => {
    const { resolution } = await resolveWithCatalog(async () => ({
      generationAvailable: true,
      variants: [],
    }));

    const result = resolution.results[0];
    assert.equal(result.status, 'unavailable');
    assert.equal(result.reasonCode, 'CURRENT_PRESET_CATALOG_SKU_NOT_FOUND');
    assert.equal(isManualRepairProductLineReason(result.reasonCode), true);
    assert.deepEqual(result.evidence.presetSupplierIdentity, EXPECTED_IDENTITY);
    assert.equal(result.evidence.currentCatalogIdentity, null);
    assert.equal(resolution.sellableVariants.length, 0);
  });

  test('blocks and diagnoses a preset/catalog supplier product ID mismatch', async () => {
    const catalogIdentity = {
      ...EXPECTED_IDENTITY,
      supplierProductId: 'different-supplier-product',
    };
    const { resolution } = await resolveWithCatalog(async () => ({
      generationAvailable: true,
      variants: [catalogIdentity],
    }));

    const result = resolution.results[0];
    assert.equal(result.status, 'unavailable');
    assert.equal(result.reasonCode, 'CURRENT_PRESET_CATALOG_PRODUCT_ID_MISMATCH');
    assert.equal(isManualRepairProductLineReason(result.reasonCode), true);
    assert.deepEqual(result.evidence.currentCatalogIdentity, catalogIdentity);
    assert.equal(resolution.sellableVariants.length, 0);
  });

  test('blocks and diagnoses a preset/catalog supplier variant ID mismatch', async () => {
    const catalogIdentity = {
      ...EXPECTED_IDENTITY,
      supplierVariantId: 'different-supplier-variant',
    };
    const { resolution } = await resolveWithCatalog(async () => ({
      generationAvailable: true,
      variants: [catalogIdentity],
    }));

    const result = resolution.results[0];
    assert.equal(result.status, 'unavailable');
    assert.equal(result.reasonCode, 'CURRENT_PRESET_CATALOG_VARIANT_ID_MISMATCH');
    assert.equal(isManualRepairProductLineReason(result.reasonCode), true);
    assert.deepEqual(result.evidence.currentCatalogIdentity, catalogIdentity);
    assert.equal(resolution.sellableVariants.length, 0);
  });

  test('fails closed as unverified when no completed supplier-catalog generation is available', async () => {
    const { resolution } = await resolveWithCatalog(async () => ({
      generationAvailable: false,
      variants: [],
    }));

    assert.equal(resolution.results[0].status, 'unverified');
    assert.equal(resolution.results[0].reasonCode, 'CURRENT_CATALOG_GENERATION_UNAVAILABLE');
    assert.equal(resolution.sellableVariants.length, 0);
  });

  test('fails closed as unverified when the completed-catalog lookup throws', async () => {
    const { resolution } = await resolveWithCatalog(async () => {
      throw new Error('catalog unavailable');
    });

    assert.equal(resolution.results[0].status, 'unverified');
    assert.equal(resolution.results[0].reasonCode, 'CURRENT_CATALOG_LOOKUP_UNAVAILABLE');
    assert.deepEqual(resolution.results[0].evidence.presetSupplierIdentity, EXPECTED_IDENTITY);
    assert.equal(resolution.sellableVariants.length, 0);
  });
});

describe('Published variant audit', () => {
  function productId(index: number) {
    return `product-${String(index).padStart(3, '0')}`;
  }

  test('audits every discovered product in deterministic sequential bounded batches', async () => {
    const uniqueProductIds = Array.from({ length: 205 }, (_, index) => productId(index));
    const input = [
      ...uniqueProductIds.toReversed(),
      ` ${productId(104)} `,
      productId(0),
      '',
      '   ',
    ];
    const batches: string[][] = [];
    let activeBatches = 0;
    let maxActiveBatches = 0;

    const scanBatch: NonNullable<PublishedVariantCompatibilityBatchOptions['scanBatch']> = async (
      productIds,
    ) => {
      activeBatches += 1;
      maxActiveBatches = Math.max(maxActiveBatches, activeBatches);
      await Promise.resolve();
      batches.push([...productIds]);
      const batchNumber = batches.length;
      activeBatches -= 1;

      return {
        scannedAt: `2026-08-06T00:00:0${batchNumber}.000Z`,
        productCount: productIds.length,
        variantCount: productIds.length,
        availableCount: productIds.length - 2,
        unavailableCount: 1,
        unverifiedCount: 1,
        autoResolvedCount: batchNumber,
        errors: [{ productId: productIds[0], message: `batch-${batchNumber}-provider-error` }],
        results: productIds.map(
          (id) =>
            ({
              storefrontProductId: id,
            }) as StorefrontVariantCompatibilityScanSummary['results'][number],
        ),
      };
    };

    const summary = await scanPublishedStorefrontVariantCompatibilityInBatches(input, {
      scanBatch,
      maxProductCountPerBatch: 100,
    });

    assert.deepEqual(
      batches.map((batch) => batch.length),
      [100, 100, 5],
    );
    assert.deepEqual(batches.flat(), uniqueProductIds);
    assert.equal(maxActiveBatches, 1);
    assert.equal(summary.scannedAt, '2026-08-06T00:00:03.000Z');
    assert.equal(summary.productCount, 205);
    assert.equal(summary.variantCount, 205);
    assert.equal(summary.availableCount, 199);
    assert.equal(summary.unavailableCount, 3);
    assert.equal(summary.unverifiedCount, 3);
    assert.equal(summary.autoResolvedCount, 6);
    assert.equal(summary.results.length, 205);
    assert.deepEqual(
      summary.results.map((result) => result.storefrontProductId),
      uniqueProductIds,
    );
    assert.deepEqual(summary.errors, [
      { productId: productId(0), message: 'batch-1-provider-error' },
      { productId: productId(100), message: 'batch-2-provider-error' },
      { productId: productId(200), message: 'batch-3-provider-error' },
    ]);
  });

  test('rejects batch sizes outside the scanner bound before invoking the scanner', async () => {
    let invoked = false;
    const scanBatch: NonNullable<
      PublishedVariantCompatibilityBatchOptions['scanBatch']
    > = async () => {
      invoked = true;
      throw new Error('must not run');
    };

    await assert.rejects(
      scanPublishedStorefrontVariantCompatibilityInBatches(['product-1'], {
        maxProductCountPerBatch: 0,
        scanBatch,
      }),
      /integer between 1 and 100/,
    );
    await assert.rejects(
      scanPublishedStorefrontVariantCompatibilityInBatches(['product-1'], {
        maxProductCountPerBatch: 101,
        scanBatch,
      }),
      /integer between 1 and 100/,
    );
    assert.equal(invoked, false);
  });
});

describe('Live product reads', () => {
  test('strict storefront reads use no-store, a deadline, and cross-check product identity', async () => {
    const originalFetch = globalThis.fetch;
    const originalBaseUrl = process.env.MERCHIZE_BASE_URL;
    const originalApiKey = process.env.MERCHIZE_API_KEY;
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    process.env.MERCHIZE_BASE_URL = 'https://storefront.example';
    process.env.MERCHIZE_API_KEY = 'test-key';

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, init });
      const body = url.endsWith('/all-variants')
        ? {
            success: true,
            data: [
              {
                _id: 'variant-1',
                product: 'product-1',
                sku: 'STORE-SKU-1',
                title: 'Medium',
                retail_price: 20,
                image_uris: [],
                is_default: true,
                options: [],
              },
            ],
          }
        : {
            data: {
              _id: 'product-1',
              slug: 'product-one',
              title: 'Product One',
              description: '',
              image: '',
              retail_price: '20',
            },
          };
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof fetch;

    try {
      const details = await fetchStrictLiveStorefrontProductDetails('product-1');
      assert.equal(details.product._id, 'product-1');
      assert.equal(details.variants[0]._id, 'variant-1');
      assert.equal(calls.length, 2);
      assert.ok(calls.every((call) => call.init?.cache === 'no-store'));
      assert.ok(calls.every((call) => call.init?.signal instanceof AbortSignal));

      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        const body = url.endsWith('/all-variants')
          ? {
              data: [
                {
                  _id: 'variant-1',
                  product: 'different-product',
                  sku: 'STORE-SKU-1',
                  title: 'Medium',
                  retail_price: 20,
                  image_uris: [],
                  is_default: true,
                  options: [],
                },
              ],
            }
          : {
              data: {
                _id: 'product-1',
                slug: 'product-one',
                title: 'Product One',
                retail_price: '20',
              },
            };
        void init;
        return new Response(JSON.stringify(body), { status: 200 });
      }) as typeof fetch;

      await assert.rejects(
        () => fetchStrictLiveStorefrontProductDetails('product-1'),
        /mismatched product identity/,
      );
    } finally {
      globalThis.fetch = originalFetch;
      if (originalBaseUrl === undefined) delete process.env.MERCHIZE_BASE_URL;
      else process.env.MERCHIZE_BASE_URL = originalBaseUrl;
      if (originalApiKey === undefined) delete process.env.MERCHIZE_API_KEY;
      else process.env.MERCHIZE_API_KEY = originalApiKey;
    }
  });
});

describe('Provider errors', () => {
  test('an opt-in Merchize request timeout aborts and remains a transient provider error', async () => {
    const originalFetch = globalThis.fetch;
    let observedSignal: AbortSignal | null | undefined;

    globalThis.fetch = ((_: string | URL | Request, init?: RequestInit) => {
      observedSignal = init?.signal;
      return new Promise<Response>((_, reject) => {
        if (!observedSignal) {
          reject(new Error('Expected the bounded request to include an abort signal.'));
          return;
        }
        observedSignal.addEventListener(
          'abort',
          () => reject(observedSignal?.reason ?? new Error('Request aborted.')),
          { once: true },
        );
      });
    }) as typeof fetch;

    try {
      await assert.rejects(
        fetchMerchizeJson('https://example.invalid/merchize', undefined, { timeoutMs: 5 }),
        (error: unknown) => {
          assert.ok(error instanceof MerchizeProviderError);
          assert.equal(error.kind, 'network');
          assert.match(error.message, /timed out after 5ms/);
          return true;
        },
      );
      assert.equal(observedSignal?.aborted, true);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

describe('Verified variant selection', () => {
  type Variant = ProductVariantsInterface['data'][number];

  function variant(id: string, color: string, size: string): Variant {
    return {
      _id: id,
      image_uris: [],
      retail_price: 25,
      is_default: false,
      title: `${color} ${size}`,
      sku: `STORE-${id}`,
      product: 'product-1',
      options: [
        {
          slug: color.toLowerCase(),
          value: color,
          name: color,
          attribute: { name: 'Color', value_type: 'color' },
        },
        {
          slug: size.toLowerCase() as 'm',
          value: size as 'M',
          name: size as 'M',
          attribute: { name: 'Size', value_type: 'size' },
        },
      ],
    };
  }

  test('matches only variants present in the verified selector input', () => {
    const verifiedVariants = [variant('verified-red-medium', 'Red', 'M')];

    assert.equal(
      findMatchingVariantForSelections(verifiedVariants, { color: 'Red', size: 'M' })?._id,
      'verified-red-medium',
    );
    assert.equal(
      findMatchingVariantForSelections(verifiedVariants, { color: 'Blue', size: 'M' }),
      undefined,
    );
  });

  test('does not return a variant until every selectable attribute is chosen', () => {
    const verifiedVariants = [variant('verified-red-medium', 'Red', 'M')];

    assert.equal(
      findMatchingVariantForSelections(verifiedVariants, { color: 'Red', size: null }),
      undefined,
    );
  });

  test('auto-resolves one verified variant when there are no customer-selectable attributes', () => {
    const onlyVariant: Variant = {
      ...variant('verified-single', 'Red', 'M'),
      options: [
        {
          value: 'Classic Tee',
          name: 'Classic Tee',
          attribute: { name: 'Product', value_type: 'product' },
        },
      ],
    };

    assert.equal(findMatchingVariantForSelections([onlyVariant], {})?._id, 'verified-single');
    assert.equal(
      findMatchingVariantForSelections([onlyVariant, { ...onlyVariant, _id: 'second' }], {}),
      undefined,
    );
  });
});
