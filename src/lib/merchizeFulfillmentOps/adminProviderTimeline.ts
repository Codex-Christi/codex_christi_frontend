import 'server-only';

import { projectAdminPackageProgress } from './adminPackageProgress';
import { object } from './customerTracking';
import {
  matchExternalOrderProgress,
  providerTimestamp,
  readExternalOrderProgress,
  uniqueProgressEvent,
  type ExternalOrderProgressReference,
} from './externalOrderProgress';
import { isMerchizeFulfillmentCanceled } from './status';
import { readSupplierInvoice } from './supplierInvoice';

const historyLabels = {
  order_paid: 'Buyer payment recorded by Merchize',
  map_item: 'Items mapped to the catalog',
  processed_item: 'Item processing updated',
  push_merchize_fulfill: 'Sent to fulfillment',
  manual_push_fulfillment: 'Manual push requested',
  manual_push_fulfillment_failed: 'Manual push failed',
  push_to_fulfillment_failed: 'Fulfillment push failed',
  fulfillment_created: 'Fulfillment packages created',
  fulfillment_tracking_updated: 'Package tracking updated',
} as const;

type ProviderTimelineInput = ExternalOrderProgressReference & {
  merchizeSendToFulfillmentPayload: unknown;
  merchizeFulfillmentCostPayload: unknown;
  merchizeProgressPayload: unknown;
  merchizeTrackingPayload: unknown;
  merchizeHistoryPayload: unknown;
  heldAt?: Date | null;
  deliveryStatus?: string | null;
  suppressPackages?: boolean;
};

export function projectAdminProviderTimeline(row: ProviderTimelineInput, now = new Date()) {
  const actual = (value: unknown) => {
    const date = providerTimestamp(value);
    return date && Date.parse(date) <= now.getTime() ? date : null;
  };
  const push = object(row.merchizeSendToFulfillmentPayload);
  const pushState = object(push?.data);
  const pushedAt = push?.success === true && pushState?.is_pushed === true &&
    pushState.is_failed !== true ? actual(pushState.push_at) : null;
  const supplierPaidAt = actual(readSupplierInvoice(row.merchizeFulfillmentCostPayload, row).paidAt);
  const progress = readExternalOrderProgress(row.merchizeProgressPayload, row);
  const productionStartedAt = actual(progress?.completedAt.in_production?.toISOString());
  const matchedProgress = matchExternalOrderProgress(row.merchizeProgressPayload, row);
  const imported = uniqueProgressEvent(matchedProgress?.order_progress, 'order_imported');
  const importedAt = imported?.status === 'done' ? actual(imported.actual) : null;
  const packages = row.suppressPackages
    ? []
    : projectAdminPackageProgress(
        matchedProgress,
        row.merchizeTrackingPayload,
        row,
        !row.heldAt && !isMerchizeFulfillmentCanceled(row.deliveryStatus),
        now,
      );

  const history = object(row.merchizeHistoryPayload);
  const events = history?.success === true && Array.isArray(history.data) ? history.data : [];
  const entries = events.flatMap((value) => {
    const event = object(value);
    const name = event?.event;
    const at = actual(event?.created);
    if (typeof name !== 'string' || !Object.hasOwn(historyLabels, name) || !at) return [];
    const label = name === 'push_merchize_fulfill' && object(event?.value)?.type === 'automate'
      ? 'Automatically sent to fulfillment'
      : historyLabels[name as keyof typeof historyLabels];
    return [{ label, at }];
  }).sort((a, b) => b.at.localeCompare(a.at)).slice(0, 12);

  return { importedAt, pushedAt, supplierPaidAt, productionStartedAt, packages, entries };
}

export type AdminProviderTimeline = ReturnType<typeof projectAdminProviderTimeline>;
