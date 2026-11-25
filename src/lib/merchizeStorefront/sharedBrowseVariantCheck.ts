import 'server-only';
import type { verifyProductForDestination } from './productDestinationVerification';

type CheckResult = Awaited<ReturnType<typeof verifyProductForDestination>>;
type VerifyProduct = (
  productId: string,
  countryIso3: string,
  options: { signal?: AbortSignal },
) => Promise<CheckResult>;
type PendingCheck = {
  controller: AbortController;
  promise: Promise<CheckResult>;
  callers: number;
};

const MAX_SHARED_CHECKS = 64;

/** Share unfinished browse checks only, never completed availability results. */
export function createSharedBrowseVariantCheck(verify: VerifyProduct) {
  const pending = new Map<string, PendingCheck>();

  return async function verifyBrowseProductForDestination(
    productId: string,
    countryIso3: string,
    { signal }: { signal?: AbortSignal } = {},
  ) {
    signal?.throwIfAborted();
    const key = JSON.stringify([
      process.env.MERCHIZE_BASE_URL ?? '',
      process.env.MERCHIZE_CATALOG_URL ?? '',
      process.env.MERCHIZE_STORE_SLUG ?? '27mkjsl',
      productId,
      countryIso3,
    ]);
    let check = pending.get(key);
    if (!check) {
      // At capacity, preserve the existing live check rather than skip verification.
      if (pending.size >= MAX_SHARED_CHECKS) return verify(productId, countryIso3, { signal });
      const controller = new AbortController();
      const current: PendingCheck = {
        controller,
        callers: 0,
        promise: Promise.resolve()
          .then(() => {
            controller.signal.throwIfAborted();
            return verify(productId, countryIso3, { signal: controller.signal });
          })
          .finally(() => {
            if (pending.get(key) === current) pending.delete(key);
          }),
      };
      pending.set(key, current);
      check = current;
    }
    const current = check;
    return new Promise<CheckResult>((resolve, reject) => {
      current.callers++;
      let finished = false;
      const finish = (callback: () => void) => {
        if (finished) return;
        finished = true;
        signal?.removeEventListener('abort', abort);
        current.callers--;
        if (!current.callers && pending.get(key) === current) {
          // Remove before aborting so a new caller cannot join the canceled check.
          pending.delete(key);
          current.controller.abort(new DOMException('No active browse callers.', 'AbortError'));
        }
        callback();
      };
      const abort = () => finish(() => reject(signal?.reason));
      signal?.addEventListener('abort', abort, { once: true });
      current.promise.then(
        (value) => finish(() => resolve(value)),
        (error) => finish(() => reject(error)),
      );
      if (signal?.aborted) abort();
    });
  };
}
