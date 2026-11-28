import 'server-only';
import { resolveCatalogImportArtwork } from '@/lib/merchizeFulfillmentOps/catalogImportArtwork';
import type { CanonicalOrderSnapshot } from '@/lib/paypal/orderSnapshot/types';
import { CheckoutRequestError } from './serverRequest';

// Check the same print sources used for handoff. Never store or return their signed URLs here.
export async function requireCheckoutArtwork(
  snapshot: CanonicalOrderSnapshot | null,
  signal: AbortSignal,
) {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(7_000)]);
  try {
    if (snapshot?.lines.length) {
      await resolveCatalogImportArtwork(snapshot.lines, deadline);
      if (!deadline.aborted) return;
    }
  } catch {
    // Missing files and unreadable provider data both stop payment without exposing provider details.
  }
  throw new CheckoutRequestError(
    'We could not confirm the print files for every item. Please try again or choose another option.',
    503,
    'CHECKOUT_ARTWORK_UNVERIFIED',
  );
}
