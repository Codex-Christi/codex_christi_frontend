import 'server-only';
import { getMerchizeFulfillmentOpsPrisma } from '@/lib/prisma/shop/merchizeFulfillmentOps/merchizeFulfillmentOpsPrisma';
import { assertShopOpsMutationAllowed } from '@/lib/prisma/shop/shopOpsDataTarget';
import {
  getMerchizeExternalOrderProgress,
  getMerchizeExternalOrderTracking,
} from './merchizeClient';
import {
  externalOrderLifecycleReference,
  externalOrderLifecycleWriter,
} from './saveExternalOrderLifecycle';

export const TRACKING_REFRESH_SECONDS = 60;

/** Explicit customer command: reads supplier tracking only, never creation or fulfillment. */
export async function refreshCustomerTracking(orderToken: string) {
  assertShopOpsMutationAllowed();
  const db = getMerchizeFulfillmentOpsPrisma();
  const attempt = await db.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`customer-tracking:${orderToken}`}, 0))`;
    const latest = await tx.merchizeFulfillmentSyncAttempt.findFirst({
      where: {
        orderToken,
        action: 'customer_tracking_refresh',
        startedAt: { gt: new Date(Date.now() - TRACKING_REFRESH_SECONDS * 1000) },
      },
      orderBy: { startedAt: 'desc' },
      select: { id: true },
    });
    if (latest) return null;
    return tx.merchizeFulfillmentSyncAttempt.create({
      data: { orderToken, action: 'customer_tracking_refresh', status: 'running' },
      select: { id: true },
    });
  });
  if (!attempt)
    return {
      refreshed: false,
      retryAfter: TRACKING_REFRESH_SECONDS,
      message: 'Tracking was checked recently. Please wait a minute before checking again.',
    };
  let failed = false;
  let hasCarrierTracking = false;
  let noNewTracking = false;
  try {
    const rows = await db.merchizeFulfillmentOrder.findMany({
      where: { orderToken, duplicateDetectedAt: null },
      take: 5,
      orderBy: { id: 'asc' },
      select: {
        id: true,
        orderToken: true,
        merchizeExternalOrderNumber: true,
        merchizeIdentifier: true,
        merchizeOrderCode: true,
      },
    });
    await Promise.all(
      rows.map(async (row) => {
        const reference = externalOrderLifecycleReference(row);
        const writer = externalOrderLifecycleWriter(db, row);
        const progress = getMerchizeExternalOrderProgress(reference).then(writer.saveProgress);
        const results = await Promise.allSettled([
          progress,
          getMerchizeExternalOrderTracking(reference).then((payload) =>
            writer.saveTracking(
              payload,
              progress.catch(() => false),
            ),
          ),
        ]);
        failed ||= results.some((result) => result.status === 'rejected');
        hasCarrierTracking ||= results[1].status === 'fulfilled' && results[1].value === 'available';
        noNewTracking ||= results[1].status === 'fulfilled' && results[1].value === 'unchanged';
      }),
    );
    return {
      refreshed: true,
      retryAfter: TRACKING_REFRESH_SECONDS,
      message: !rows.length
        ? 'Shipping details are not available yet.'
        : failed
          ? 'Some tracking updates are unavailable. Your last saved updates are still shown.'
          : hasCarrierTracking
            ? 'Tracking checked.'
            : noNewTracking
              ? 'No new carrier tracking. Your saved updates are still shown.'
              : 'No carrier tracking yet.',
    };
  } catch {
    failed = true;
    throw new Error('Tracking could not be refreshed. Your saved order is still available.');
  } finally {
    await db.merchizeFulfillmentSyncAttempt.update({
      where: { id: attempt.id },
      data: { status: failed ? 'failed' : 'succeeded', finishedAt: new Date() },
    });
  }
}
