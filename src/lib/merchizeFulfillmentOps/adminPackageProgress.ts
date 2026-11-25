import 'server-only';

import { namedShipmentPackages, object, scopeSingleOrderTracking } from './customerTracking';
import {
  knownMerchizeOrderCode,
  providerTimestamp,
  uniqueProgressEvent,
  type ExternalOrderProgressReference,
} from './externalOrderProgress';

const packageSteps = [
  ['order_imported', 'Imported'],
  ['fulfillment_cost_paid', 'Supplier cost paid'],
  ['in_production', 'In production'],
  ['shipment_started', 'Shipment started'],
  ['in_transit', 'In transit'],
  ['delivered', 'Delivered'],
] as const;

const maxPackages = 50;

function safePackageName(value: unknown) {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9-]{0,63}$/.test(value)
    ? value
    : null;
}

function estimatedBusinessDays(value: unknown) {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 366
    ? value
    : null;
}

export function projectAdminPackageProgress(
  orderProgress: Record<string, unknown> | null,
  trackingPayload: unknown,
  reference: ExternalOrderProgressReference,
  showEstimates: boolean,
  now: Date,
) {
  const raw = orderProgress?.package_progresses;
  if (!Array.isArray(raw) || !raw.length || raw.length > maxPackages) return [];

  const scopedTracking = scopeSingleOrderTracking(trackingPayload, {
    ...reference,
    merchizeOrderCode: knownMerchizeOrderCode(reference),
    merchizeIdentifier: reference.merchizeIdentifier ?? null,
  });
  const tracked = namedShipmentPackages(scopedTracking, reference.merchizeExternalOrderNumber);
  const byName = new Map<string, (typeof tracked)[number]['pack'] | null>();
  for (const { name: rawName, pack } of tracked) {
    const name = safePackageName(rawName);
    if (name) byName.set(name, byName.has(name) ? null : pack);
  }

  const rows = raw.map(object);
  const names = rows.map((row) => safePackageName(row?.name));
  return rows.flatMap((row, index) => {
    const name = names[index];
    if (!name || names.indexOf(name) !== names.lastIndexOf(name)) return [];
    const steps = packageSteps.flatMap(([event, label]) => {
      const step = uniqueProgressEvent(row?.progress, event);
      if (step?.status !== 'done' && step?.status !== 'pending') return [];
      const actual = step.status === 'done' ? providerTimestamp(step.actual) : null;
      const actualAt = actual && Date.parse(actual) <= now.getTime() ? actual : null;
      const forecast = showEstimates && step.status === 'pending' &&
        (event === 'shipment_started' || event === 'delivered');
      const expectedAt = forecast ? providerTimestamp(step.expected) : null;
      return [{
        event,
        label,
        done: step.status === 'done',
        actualAt,
        expectedAt,
        pastEstimate: Boolean(expectedAt && Date.parse(expectedAt) <= now.getTime()),
        expectedBusinessDays: forecast ? estimatedBusinessDays(step.expected_days) : null,
      }];
    });
    if (!steps.length) return [];

    const pack = byName.get(name);
    const carrier = pack?.carrier && /^[A-Za-z0-9][A-Za-z0-9 .&()+-]{0,79}$/.test(pack.carrier)
      ? pack.carrier
      : null;
    const trackingNumber = pack?.trackingNumber && /^[A-Za-z0-9][A-Za-z0-9 -]{3,79}$/.test(pack.trackingNumber)
      ? pack.trackingNumber
      : null;
    return [{
      name,
      steps,
      tracking: pack ? { status: pack.status, carrier, trackingNumber, url: pack.trackingUrl } : null,
    }];
  });
}
