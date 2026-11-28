import 'server-only';

import { getMerchizeFulfillmentOpsPrisma } from '@/lib/prisma/shop/merchizeFulfillmentOps/merchizeFulfillmentOpsPrisma';
import { MERCHIZE_FULFILLMENT_SYNC_ATTEMPT_STATUS as STATUS } from './status';

const MAX_CONSECUTIVE_READ_ATTEMPTS = 4;
export type ReleaseReadPhase = 'production_readiness' | 'push_verification';

export function releaseReadRetryExhausted(attempts: readonly { status: string }[]) {
  return attempts.length >= MAX_CONSECUTIVE_READ_ATTEMPTS &&
    attempts.slice(0, MAX_CONSECUTIVE_READ_ATTEMPTS).every(
      ({ status }) => status === STATUS.FAILED || status === STATUS.SKIPPED,
    );
}

export async function hasExhaustedReleaseReadRetries(orderToken: string, action: ReleaseReadPhase) {
  const attempts = await getMerchizeFulfillmentOpsPrisma().merchizeFulfillmentSyncAttempt.findMany({
    where: { orderToken, action },
    orderBy: [{ startedAt: 'desc' }, { id: 'desc' }],
    take: MAX_CONSECUTIVE_READ_ATTEMPTS,
    select: { status: true },
  });
  return releaseReadRetryExhausted(attempts);
}
