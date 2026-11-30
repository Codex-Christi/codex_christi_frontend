import 'server-only';
import { after } from 'next/server';
import { merchizeCatalogPrisma as db } from '@/lib/prisma/shop/merchize/merchizeCatalogPrisma';
import { getCategoryPagePath } from '@/lib/utils/shop/categoryPagePath';
import { launchMerchProducts } from '@/lib/utils/shopHomePageProductsData';
import { CATEGORY_PAGE_SIZE, STOREFRONT_SNAPSHOT_CATEGORY_SLUGS } from './categories';
import { getStorefrontPublication } from './publication';
import {
  getBasicProductSnapshotState,
  getCategoryMetadataSnapshotState,
  getCategoryProductsSnapshotState,
} from './snapshot';

const BATCH_TIMEOUT_MS = 8_000;
const PAGE_TIMEOUT_MS = 1_500;
let warming = false;

async function canWarmCategory(category: string) {
  const [metadata, listing] = await Promise.all([
    getCategoryMetadataSnapshotState(category),
    getCategoryProductsSnapshotState({ category, page: 1, page_size: CATEGORY_PAGE_SIZE }),
  ]);
  return Boolean(metadata?.isFresh && listing?.isFresh);
}

async function canWarmProduct(productId: string) {
  const snapshot = await getBasicProductSnapshotState(productId);
  if (!snapshot?.isFresh || getStorefrontPublication(snapshot.product) !== 'published') return false;
  const check = await db.storefrontProductCheck.findUnique({
    where: { merchizeProductId: productId },
    select: { completed: true, productAvailable: true, checkedAt: true },
  });
  return (
    !check?.completed ||
    check.productAvailable ||
    check.checkedAt.getTime() < (snapshot.lastFetchedAt?.getTime() ?? 0)
  );
}

const browseTargets: readonly { path: string; isReady?: () => Promise<boolean> }[] = [
  { path: '/shop' },
  ...STOREFRONT_SNAPSHOT_CATEGORY_SLUGS.map((category) => ({
    path: getCategoryPagePath(category, 1),
    isReady: () => canWarmCategory(category),
  })),
  ...launchMerchProducts.map(({ productId }) => ({
    path: `/shop/product/${encodeURIComponent(productId)}`,
    isReady: () => canWarmProduct(productId),
  })),
];

export function scheduleStorefrontBrowseWarmup(revalidatedPaths: readonly string[]) {
  if (process.env.NODE_ENV !== 'production') return;
  const port = Number(process.env.PORT ?? 3000);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return;
  // Both public hosts map to the same internal routes. Never use request headers or forwarded URLs.
  const origin = `http://127.0.0.1:${port}`;
  const invalidated = new Set(revalidatedPaths);
  const targets = browseTargets.filter(({ path }) => invalidated.has(path));
  if (!targets.length) return;

  after(async () => {
    if (warming) return;
    warming = true;
    const startedAt = Date.now();
    const budget = AbortSignal.timeout(BATCH_TIMEOUT_MS);
    const counts = { warmed: 0, skipped: 0, failed: 0 };
    try {
      for (const { path, isReady } of targets) {
        if (budget.aborted) break;
        try {
          if (isReady && !(await isReady())) {
            counts.skipped += 1;
            continue;
          }
          budget.throwIfAborted();
          const response = await fetch(origin + path, {
            cache: 'no-store',
            credentials: 'omit',
            redirect: 'manual',
            headers: { Accept: 'text/html' },
            signal: AbortSignal.any([budget, AbortSignal.timeout(PAGE_TIMEOUT_MS)]),
          });
          if (response.status !== 200 || !response.headers.get('content-type')?.includes('text/html')) {
            await response.body?.cancel();
            counts.failed += 1;
            continue;
          }
          await response.arrayBuffer();
          counts.warmed += 1;
        } catch {
          counts.failed += 1;
        }
      }
    } finally {
      warming = false;
      console.info('[storefront.browseWarmup]', {
        ...counts,
        targets: targets.length,
        elapsedMs: Date.now() - startedAt,
      });
    }
  });
}
