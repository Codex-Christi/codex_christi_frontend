import { object } from './customerTracking';

export function successfulProviderRecord(payload: unknown) {
  const response = object(payload);
  return response?.success === true ? object(response.data) : null;
}

export function readMerchizePushEvidence(detail: unknown, sendToFulfillment: unknown) {
  const order = successfulProviderRecord(detail);
  const send = successfulProviderRecord(sendToFulfillment);
  const progress = typeof order?.push_to_fulfillment_progress === 'string'
    ? order.push_to_fulfillment_progress.trim().toLowerCase() || null
    : null;
  const flags = [send?.pushed, send?.is_pushed].filter((flag) => flag != null);
  if (!order || !send || flags.some((flag) => typeof flag !== 'boolean') ||
    (order.push_to_fulfillment_progress != null &&
      typeof order.push_to_fulfillment_progress !== 'string') ||
    (send.is_failed != null && typeof send.is_failed !== 'boolean')) {
    return { state: 'unknown' as const, progress, conflicting: false };
  }

  const sent = flags.includes(true);
  const notSent = flags.includes(false);
  const failed = progress === 'failed' || send.is_failed === true;
  if ((sent && notSent) || (failed && (sent || progress === 'pushed')) ||
    (notSent && progress === 'pushed')) {
    return { state: 'unknown' as const, progress, conflicting: true };
  }
  if (failed) return { state: 'failed' as const, progress: progress ?? 'failed', conflicting: false };
  if (!flags.length) return { state: 'unknown' as const, progress, conflicting: false };
  if (sent || progress === 'pushed') {
    return { state: 'pushed' as const, progress: progress ?? 'pushed', conflicting: false };
  }
  if (progress && ['validating', 'scheduled', 'paused'].includes(progress)) {
    return { state: 'pending' as const, progress, conflicting: false };
  }
  if (notSent && (!progress || progress === 'not_pushed')) {
    return { state: 'not_pushed' as const, progress, conflicting: false };
  }
  return { state: 'unknown' as const, progress, conflicting: false };
}
