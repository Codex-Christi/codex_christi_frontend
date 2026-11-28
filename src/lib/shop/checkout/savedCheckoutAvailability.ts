import 'server-only';
import {
  createStorefrontVerificationContext,
  resolveProviderStorefrontProductCompatibility,
} from '@/lib/merchizeStorefront/currentProductLineCompatibility';
import { MerchizeProviderError } from '@/lib/merchizeStorefront/providerErrors';
import { CANONICAL_ORDER_RESOLUTION_LIMITS } from '@/lib/paypal/orderSnapshot/resolver';
import type { CanonicalOrderLine, CanonicalOrderSnapshot } from '@/lib/paypal/orderSnapshot/types';
import { CheckoutRequestError } from './serverRequest';
import { requireCheckoutArtwork } from './checkoutArtwork';

const unavailable = () =>
  new CheckoutRequestError(
    'An item in this checkout is no longer available. Return to your cart to choose another option.',
    409,
    'CHECKOUT_ITEMS_UNAVAILABLE',
  );
const unverified = () =>
  new CheckoutRequestError(
    'We could not check whether your items are available. Try again before paying.',
    503,
    'CHECKOUT_AVAILABILITY_UNVERIFIED',
  );

/** Check the exact saved supplier variants without repricing or changing the payment snapshot. */
export async function requireSavedCheckoutAvailability(
  snapshot: CanonicalOrderSnapshot | null,
  signal: AbortSignal,
) {
  const { maxSelectionCount, maxConcurrentProductResolutions } = CANONICAL_ORDER_RESOLUTION_LIMITS;
  if (!snapshot || !snapshot.lines.length || snapshot.lines.length > maxSelectionCount)
    throw new CheckoutRequestError(
      'We could not verify the items in this saved checkout. Check its payment status before starting again.',
      409,
      'CHECKOUT_REVIEW_REQUIRED',
    );

  const deadline = AbortSignal.any([signal, AbortSignal.timeout(7_000)]);
  const context = createStorefrontVerificationContext({
    forceRefresh: true,
    persistCatalogEvidence: false,
    signal: deadline,
  });
  const linesByProduct = new Map<string, CanonicalOrderLine[]>();
  for (const line of snapshot.lines) {
    const group = linesByProduct.get(line.productId);
    if (group) group.push(line);
    else linesByProduct.set(line.productId, [line]);
  }

  const groups = [...linesByProduct];
  for (let i = 0; i < groups.length; i += maxConcurrentProductResolutions) {
    await Promise.all(
      groups.slice(i, i + maxConcurrentProductResolutions).map(async ([productId, lines]) => {
        const { compatibility } = await resolveProviderStorefrontProductCompatibility(productId, {
          selectedVariantIds: lines.map((line) => line.variantId),
          dependencies: context.dependencies,
          loadProduct: context.loadProduct,
          persist: false,
          signal: deadline,
        }).catch((error: unknown) => {
          throw error instanceof MerchizeProviderError && error.kind === 'not_found'
            ? unavailable()
            : unverified();
        });
        const byVariant = new Map(compatibility.results.map((row) => [row.storefrontVariantId, row]));
        for (const line of lines) {
          const row = byVariant.get(line.variantId);
          if (row?.status === 'unverified') throw unverified();
          if (
            row?.status !== 'available' ||
            row.supplierSku !== line.sku ||
            row.supplierProductId !== line.supplierProductId ||
            row.supplierVariantId !== line.supplierVariantId
          ) {
            throw unavailable();
          }
        }
      }),
    );
  }
  if (deadline.aborted) throw unverified();
  await requireCheckoutArtwork(snapshot, deadline);
}
