import 'server-only';

import { namedShipmentPackages, object, scopeSingleOrderTracking } from './customerTracking';
import {
  knownMerchizeOrderCode,
  providerTimestamp,
  uniqueProgressEvent,
  type ExternalOrderProgressReference,
} from './externalOrderProgress';
import { redactText } from './redaction';

const packageSteps = [
  ['order_imported', 'Imported'],
  ['fulfillment_cost_paid', 'Supplier cost paid'],
  ['in_production', 'In production'],
  ['shipment_started', 'Shipment started'],
  ['in_transit', 'In transit'],
  ['delivered', 'Delivered'],
] as const;

const maxPackages = 50;
const maxHistoryEvents = 200;
const providerId = /^[a-f0-9]{24}$/iu;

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

function scopedPackages(trackingPayload: unknown, reference: ExternalOrderProgressReference) {
  const scoped = scopeSingleOrderTracking(trackingPayload, {
    ...reference,
    merchizeOrderCode: knownMerchizeOrderCode(reference),
    merchizeIdentifier: reference.merchizeIdentifier ?? null,
  });
  return namedShipmentPackages(scoped, reference.merchizeExternalOrderNumber);
}

export function resolveAdminShipmentPackage(
  order: ExternalOrderProgressReference & {
    merchizeOrderId: string | null;
    pushVerifiedAt: Date | null;
    duplicateDetectedAt: Date | null;
    merchizeIsDeleted: boolean | null;
    merchizeTrackingPayload: unknown;
  },
  packageName: string,
) {
  if (
    !order.pushVerifiedAt || order.duplicateDetectedAt || order.merchizeIsDeleted ||
    !order.merchizeOrderId || !providerId.test(order.merchizeOrderId) || !safePackageName(packageName)
  ) return null;
  const matches = scopedPackages(order.merchizeTrackingPayload, order).filter(
    (entry) => entry.name === packageName,
  );
  if (matches.length !== 1 || !providerId.test(matches[0].pack.id)) return null;
  return { orderId: order.merchizeOrderId, packageId: matches[0].pack.id };
}

function scanText(value: unknown, maxLength: number) {
  if (typeof value !== 'string') return '';
  return redactText(value.replace(/https?:\/\/\S+/giu, '[redacted link]'))
    .replace(/[\u0000-\u001f\u007f]/gu, ' ')
    .trim()
    .slice(0, maxLength);
}

export function projectAdminShipmentHistory(payload: unknown, now = new Date()) {
  const envelope = object(payload);
  const events = envelope?.success === true ? object(envelope.data)?.histories : null;
  if (!Array.isArray(events)) return null;
  const unique = new Map<string, { at: string; message: string; location: string }>();
  let omitted = 0;
  for (const event of events) {
    const entry = object(event);
    const at = providerTimestamp(entry?.time);
    const message = scanText(entry?.message, 300);
    if (!at || Date.parse(at) > now.getTime() || !message) {
      omitted++;
      continue;
    }
    const location = scanText(entry?.location, 120);
    const key = JSON.stringify([at, message, location]);
    if (!unique.has(key)) unique.set(key, { at, message, location });
  }
  const entries = [...unique.values()].sort((a, b) => b.at.localeCompare(a.at));
  return {
    entries: entries.slice(0, maxHistoryEvents),
    omitted: omitted + Math.max(0, entries.length - maxHistoryEvents),
  };
}

export type AdminShipmentHistoryResult =
  | { ok: true; history: NonNullable<ReturnType<typeof projectAdminShipmentHistory>> }
  | { ok: false; message: string };

function packageProgressEvent(progress: unknown, event: string, now: Date) {
  if (event !== 'in_transit' || !Array.isArray(progress)) return uniqueProgressEvent(progress, event);

  // The provider repeats in_transit for individual scans. Keep the first confirmed milestone.
  const scans = progress.map(object).filter((entry) => entry?.event === event);
  if (scans.length <= 1) return scans[0] ?? null;
  if (scans.some((entry) => entry?.status !== 'done')) return null;
  let first: string | null = null;
  for (const scan of scans) {
    const at = providerTimestamp(scan?.actual);
    if (at && Date.parse(at) <= now.getTime() && (!first || at < first)) first = at;
  }
  return first ? { status: 'done', actual: first, expected: null, expected_days: null } : null;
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

  const tracked = scopedPackages(trackingPayload, reference);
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
      const step = packageProgressEvent(row?.progress, event, now);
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
