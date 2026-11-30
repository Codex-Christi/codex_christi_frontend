import assert from 'node:assert/strict';
import test, { describe } from 'node:test';
import {
  buildStrictCatalogGenerationWhere,
  isCatalogRowInCompletedGeneration,
  isMerchizeCatalogGenerationCurrent,
} from '@/lib/datasetSearchers/merchize/catalog';
import { countries } from 'country-data-list';
import {
  normalizeCountryToIso2,
  normalizeCountryToIso3,
} from '@/lib/utils/shop/checkout/normalizeCountryToIso3';
import {
  createSupplierEvidenceResolver,
  type SupplierEvidenceDependencies,
  type SupplierProductEvidence,
} from './currentEvidence';
import { createBoundedProviderReader } from './providerReads';
import { selectSupplierShippingBand } from './shippingBands';
import {
  buildShippingBandPruneWhere,
  createCatalogRefreshSingleFlight,
  getCatalogGenerationCommitPolicy,
  MerchizeCatalogRefreshInProgressError,
  MerchizeCatalogRefreshLeaseLostError,
  runCatalogLeaseFencedOperation,
} from './sync';

describe('Supplier evidence', () => {
  const product: SupplierProductEvidence = {
    _id: 'supplier-product',
    sku: '6014US',
    variants: [
      {
        _id: 'supplier-variant',
        sku: '6014US000BERAA01',
        shipping_prices: [{ to_zone: 'US', to_country: 'all', first_item: 7, additional_item: 2 }],
      },
    ],
  };
  const sku = product.variants[0].sku;
  const now = new Date('2026-10-26T12:00:00Z');
  function setup(overrides: Partial<SupplierEvidenceDependencies> = {}) {
    let calls = 0;
    let writes = 0;
    const resolver = createSupplierEvidenceResolver({
      read: async () => null,
      write: async () => {
        writes += 1;
      },
      locate: async () => new Map([[sku, { productSku: product.sku }]]),
      fetchPage: async () => {
        calls += 1;
        return { success: true, data: { page: 1, limit: 50, total: 1, products: [product] } };
      },
      now: () => now,
      ttlMs: 1000,
      ...overrides,
    });
    return { resolver, counts: () => ({ calls, writes }) };
  }
  test('fresh product evidence avoids provider requests independently of full-catalog generation', async () => {
    const { resolver, counts } = setup({ read: async () => ({ product, verifiedAt: now }) });
    assert.equal((await resolver.resolve([sku])).variants.length, 1);
    assert.equal(counts().calls, 0);
  });
  test('expired evidence is renewed once and shared by pricing/shipping lookups', async () => {
    const { resolver, counts } = setup({
      read: async () => ({ product, verifiedAt: new Date(now.getTime() - 2000) }),
    });
    const [a, b] = await Promise.all([resolver.resolve([sku]), resolver.resolve([sku])]);
    assert.equal(a.variants[0].supplierVariantId, 'supplier-variant');
    assert.equal(b.variants[0].catalogRow.shippingBands?.length, 1);
    assert.deepEqual(counts(), { calls: 1, writes: 1 });
  });
  test('valid live proof survives an unavailable supplier cache', async () => {
    const { resolver } = setup({
      read: async () => {
        throw Error('offline');
      },
      write: async () => {
        throw Error('offline');
      },
    });
    assert.equal((await resolver.resolve([sku])).generationAvailable, true);
  });
  test('a confirmed removed SKU is unavailable, never served from old evidence', async () => {
    const { resolver } = setup({
      fetchPage: async () => ({
        success: true,
        data: { page: 1, limit: 50, total: 1, products: [{ ...product, variants: [] }] },
      }),
    });
    const result = await resolver.resolve([sku]);
    assert.equal(result.generationAvailable, true);
    assert.deepEqual(result.variants, []);
  });
  test('unresolved discovery is unverified, not a fabricated missing-SKU verdict', async () => {
    const { resolver } = setup({
      locate: async () => new Map(),
      fetchPage: async () => ({
        success: true,
        data: { page: 1, limit: 50, total: 0, products: [] },
      }),
    });
    assert.deepEqual((await resolver.resolve([sku])).unverifiedSkus, [sku]);
  });
  test('discovery only approves an exact full SKU in a validated current product', async () => {
    const { resolver } = setup({ locate: async () => new Map() });
    assert.equal((await resolver.resolve([sku])).variants[0].sku, sku);
  });
  for (const [name, response] of [
    [
      'malformed variants',
      {
        success: true,
        data: { page: 1, limit: 50, total: 1, products: [{ ...product, variants: null }] },
      },
    ],
    [
      'duplicate variant identities',
      {
        success: true,
        data: {
          page: 1,
          limit: 50,
          total: 1,
          products: [{ ...product, variants: [...product.variants, ...product.variants] }],
        },
      },
    ],
    [
      'truncated pagination',
      { success: true, data: { page: 1, limit: 50, total: 2, products: [] } },
    ],
  ] as const)
    test(`${name} cannot become availability evidence`, async () => {
      const { resolver, counts } = setup({ fetchPage: async () => response });
      const result = await resolver.resolve([sku]);
      assert.deepEqual(result.unverifiedSkus, [sku]);
      assert.equal(counts().writes, 0);
    });
  test('provider failures remain unverified without promoting stale data', async () => {
    const { resolver } = setup({
      fetchPage: async () => {
        throw Error('timeout');
      },
    });
    assert.deepEqual((await resolver.resolve([sku])).unverifiedSkus, [sku]);
  });
  test('manual product rechecks bypass even fresh positive or negative evidence', async () => {
    for (const saved of [product, null]) {
      const { resolver, counts } = setup({
        forceRefresh: true,
        read: async () => ({ product: saved, verifiedAt: now }),
      });
      assert.equal((await resolver.resolve([sku])).variants.length, 1);
      assert.equal(counts().calls, 1);
    }
  });
  test('one product failure does not disable another product with current evidence', async () => {
    const otherSku = 'OTHER-1';
    const { resolver } = setup({
      locate: async () =>
        new Map([
          [sku, { productSku: product.sku }],
          [otherSku, { productSku: 'OTHER' }],
        ]),
      fetchPage: async ([query]) => {
        if (query === 'OTHER') throw Error('supplier failure');
        return { success: true, data: { page: 1, limit: 50, total: 1, products: [product] } };
      },
    });
    const result = await resolver.resolve([sku, otherSku]);
    assert.deepEqual(
      result.variants.map((v) => v.sku),
      [sku],
    );
    assert.deepEqual(result.unverifiedSkus, [otherSku]);
  });
  test('current preset hints avoid historical variant lookups', async () => {
    const { resolver } = setup({
      locate: async () => {
        throw Error('should not be called');
      },
    });
    resolver.remember(product);
    assert.equal((await resolver.resolve([sku])).variants.length, 1);
  });
});

describe('Provider reads', () => {
  function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((done) => {
      resolve = done;
    });
    return { promise, resolve };
  }

  test('canceling one subscriber leaves another subscriber and the shared request alive', async () => {
    const read = createBoundedProviderReader();
    const first = new AbortController();
    const response = deferred<string>();
    let signal!: AbortSignal;
    let calls = 0;
    const request = (value: AbortSignal) => {
      calls++;
      signal = value;
      return response.promise;
    };
    const a = read('product', request, first.signal);
    const b = read('product', request);
    await Promise.resolve();
    first.abort();
    await assert.rejects(a, { name: 'AbortError' });
    assert.equal(signal.aborted, false);
    response.resolve('verified');
    assert.equal(await b, 'verified');
    assert.equal(calls, 1);
  });

  test('canceling the last subscriber stops upstream and does not poison a subsequent request', async () => {
    const read = createBoundedProviderReader();
    const controller = new AbortController();
    const started = deferred<void>();
    let signal!: AbortSignal;
    const result = read(
      'product',
      (value) => {
        signal = value;
        started.resolve();
        return new Promise<string>((_resolve, reject) =>
          value.addEventListener('abort', () => reject(value.reason), { once: true }),
        );
      },
      controller.signal,
    );
    await started.promise;
    controller.abort();
    await assert.rejects(result, { name: 'AbortError' });
    assert.equal(signal.aborted, true);
    assert.equal(await read('product', async () => 'fresh'), 'fresh');
  });

  test('queued cancellation removes its request without using a slot or starting provider work', async () => {
    const read = createBoundedProviderReader();
    const response = deferred<string>();
    let active = 0;
    const held = Array.from({ length: 4 }, (_, i) =>
      read(String(i), async () => {
        active++;
        return response.promise;
      }),
    );
    await Promise.resolve();
    assert.equal(active, 4);
    const controller = new AbortController();
    const queued = read(
      'queued',
      async () => {
        assert.fail('Canceled queued request must not start');
      },
      controller.signal,
    );
    controller.abort();
    await assert.rejects(queued, { name: 'AbortError' });
    response.resolve('done');
    await Promise.all(held);
    assert.equal(await read('next', async () => 'ready'), 'ready');
  });

  test('a real provider failure still shares the existing cooldown policy', async () => {
    const read = createBoundedProviderReader();
    await assert.rejects(
      read('failure', async () => {
        throw new Error('provider down');
      }),
      /provider down/,
    );
    await assert.rejects(
      read('failure', async () => 'not called'),
      /cooling down/,
    );
  });

  test('a pre-aborted caller creates no provider request', async () => {
    const read = createBoundedProviderReader();
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(
      read('none', async () => assert.fail('No request expected'), controller.signal),
      { name: 'AbortError' },
    );
  });

  test('queued reads keep their deadline and release their timer and slot on timeout', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    t.after(() => t.mock.timers.reset());
    const read = createBoundedProviderReader();
    const response = deferred<string>();
    const held = Array.from({ length: 4 }, (_, i) => read(String(i), async () => response.promise));
    const queued = read('queued', async () => assert.fail('Timed-out request must not start'));
    const rejected = assert.rejects(queued, /queue timed out/);
    t.mock.timers.tick(15_000);
    await rejected;
    response.resolve('done');
    await Promise.all(held);
    assert.equal(await read('after timeout', async () => 'ready'), 'ready');
  });
});

describe('Shipping bands', () => {
  const band = (to_country: string, first_item: number) => ({
    to_zone: 'EU',
    to_country,
    first_item,
    additional_item: 2,
  });
  test('country and country-group bands take precedence over generic zones', () => {
    const bands = [band('all', 10), band('DE', 7), band('NL, AT, BE', 8), band('Rest of EU', 9)];
    assert.equal(selectSupplierShippingBand(bands, 'EU', 'DEU')?.first_item, 7);
    assert.equal(selectSupplierShippingBand(bands, 'EU', 'NLD')?.first_item, 8);
    assert.equal(selectSupplierShippingBand(bands, 'EU', 'FRA')?.first_item, 9);
  });
  test('conflicting rates fail closed; identical duplicate bands are harmless', () => {
    assert.throws(
      () => selectSupplierShippingBand([band('DE', 7), band('DE', 8)], 'EU', 'DEU'),
      /conflicting/,
    );
    assert.equal(
      selectSupplierShippingBand([band('DE', 7), band('DE', 7)], 'EU', 'DEU')?.first_item,
      7,
    );
  });

  test('country codes and names retain the first source match, including historical aliases', () => {
    for (const country of countries.all) {
      for (const alias of [country.alpha2, country.alpha3, country.name]) {
        if (!alias) continue;
        const normalized = alias.toUpperCase();
        const first = countries.all.find((candidate) =>
          [candidate.alpha2, candidate.alpha3, candidate.name].some(
            (value) => value?.toUpperCase() === normalized,
          ),
        )!;
        const input = ` ${alias.toLowerCase()} `;
        assert.equal(normalizeCountryToIso2(input), first.alpha2?.toUpperCase() ?? null, alias);
        assert.equal(normalizeCountryToIso3(input), first.alpha3?.toUpperCase() ?? null, alias);
      }
    }
  });

  test('unknown or empty countries cannot resolve to a shipping destination', () => {
    for (const input of [undefined, null, '', '   ', 'ZZZ', 'not a country']) {
      assert.equal(normalizeCountryToIso2(input), null);
      assert.equal(normalizeCountryToIso3(input), null);
    }
  });
});

describe('Catalog refresh', () => {
  test('partial or capped traversal avoids retirement and invalidates mixed generation proof', () => {
    assert.deepEqual(getCatalogGenerationCommitPolicy(false), {
      markSeenRowsCurrent: false,
      retireUnseenRows: false,
      replaceCompletedGeneration: false,
      invalidateCompletedGeneration: true,
    });
  });

  test('complete catalog traversal promotes seen rows and retires unseen rows', () => {
    assert.deepEqual(getCatalogGenerationCommitPolicy(true), {
      markSeenRowsCurrent: true,
      retireUnseenRows: true,
      replaceCompletedGeneration: true,
      invalidateCompletedGeneration: false,
    });
  });

  test('shipping refresh deletes removed zones and deletes every old zone for an empty payload', () => {
    assert.deepEqual(buildShippingBandPruneWhere('variant-1', ['US', 'ROW']), {
      variantId: 'variant-1',
      toZone: { notIn: ['US', 'ROW'] },
    });
    assert.deepEqual(buildShippingBandPruneWhere('variant-1', []), {
      variantId: 'variant-1',
    });
  });

  test('overlapping in-process catalog refreshes are rejected and the guard releases afterward', async () => {
    let releaseFirst!: () => void;
    const firstCanFinish = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let calls = 0;
    const refresh = createCatalogRefreshSingleFlight(async () => {
      calls += 1;
      if (calls === 1) await firstCanFinish;
      return calls;
    });

    const first = refresh();
    await assert.rejects(refresh(), MerchizeCatalogRefreshInProgressError);
    releaseFirst();
    assert.equal(await first, 1);
    assert.equal(await refresh(), 2);
  });

  test('late run A cannot execute a fenced write after run B commits and clears the lease', async () => {
    const state: { activeRunId: string | null; lastCompletedRunId: string | null } = {
      activeRunId: 'run-a',
      lastCompletedRunId: null,
    };
    let staleWriteExecuted = false;

    // Deterministically model run B taking over and committing before run A resumes.
    state.activeRunId = null;
    state.lastCompletedRunId = 'run-b';

    await assert.rejects(
      runCatalogLeaseFencedOperation({
        renewLease: async () => state.activeRunId === 'run-a',
        write: async () => {
          staleWriteExecuted = true;
        },
      }),
      MerchizeCatalogRefreshLeaseLostError,
    );
    assert.equal(staleWriteExecuted, false);
    assert.equal(state.lastCompletedRunId, 'run-b');
  });
});

describe('Catalog generation proof', () => {
  const now = new Date('2026-08-06T12:00:00.000Z');

  test('catalog proof requires both a completed generation id and completion timestamp', () => {
    assert.equal(isMerchizeCatalogGenerationCurrent(null, now), false);
    assert.equal(
      isMerchizeCatalogGenerationCurrent(
        { lastCompletedRunId: 'run-1', lastCompletedAt: null },
        now,
      ),
      false,
    );
  });

  test('catalog proof expires after the configured currentness window', () => {
    assert.equal(
      isMerchizeCatalogGenerationCurrent(
        { lastCompletedRunId: 'run-1', lastCompletedAt: new Date('2026-08-06T11:00:00.000Z') },
        now,
        2 * 60 * 60 * 1_000,
      ),
      true,
    );
    assert.equal(
      isMerchizeCatalogGenerationCurrent(
        { lastCompletedRunId: 'run-1', lastCompletedAt: new Date('2026-08-06T09:00:00.000Z') },
        now,
        2 * 60 * 60 * 1_000,
      ),
      false,
    );
  });

  test('catalog proof is unavailable while an in-place refresh is active', () => {
    assert.equal(
      isMerchizeCatalogGenerationCurrent(
        {
          lastCompletedRunId: 'run-1',
          lastCompletedAt: new Date('2026-08-06T11:00:00.000Z'),
          activeRunId: 'run-2',
        },
        now,
        2 * 60 * 60 * 1_000,
      ),
      false,
    );
  });

  test('late run A writes are fenced out after run B commits', () => {
    const completedRunId = 'run-b';
    const product = { catalogCurrent: true, catalogLastSeenRunId: completedRunId };
    let variant = { catalogCurrent: true, catalogLastSeenRunId: completedRunId };

    assert.equal(isCatalogRowInCompletedGeneration(variant, product, completedRunId), true);

    // Run B has committed and cleared its lease. Expired run A then resumes an already-started
    // write and stamps the row with A. The completed-generation fence must exclude it even though
    // the historical catalogCurrent flag is still true.
    variant = { ...variant, catalogLastSeenRunId: 'run-a' };
    assert.equal(isCatalogRowInCompletedGeneration(variant, product, completedRunId), false);

    assert.deepEqual(buildStrictCatalogGenerationWhere(['SKU-1'], completedRunId), {
      sku: { in: ['SKU-1'] },
      catalogCurrent: true,
      catalogLastSeenRunId: completedRunId,
      product: {
        catalogCurrent: true,
        catalogLastSeenRunId: completedRunId,
      },
    });
  });

  test('late run A parent writes also fence out otherwise untouched run B variants', () => {
    const completedRunId = 'run-b';
    const variant = { catalogCurrent: true, catalogLastSeenRunId: completedRunId };
    const staleParent = { catalogCurrent: true, catalogLastSeenRunId: 'run-a' };

    assert.equal(isCatalogRowInCompletedGeneration(variant, staleParent, completedRunId), false);
  });
});
