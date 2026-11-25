import 'server-only';

import { object, type ShipmentPackage } from '@/lib/merchizeFulfillmentOps/customerTracking';
import {
  matchExternalOrderProgress,
  providerTimestamp,
  uniqueProgressEvent,
  type ExternalOrderProgressReference,
} from '@/lib/merchizeFulfillmentOps/externalOrderProgress';

const orderSteps = [
  ['in_production', 'In production'],
  ['shipment_started', 'Shipment started'],
  ['delivered', 'Order delivered'],
] as const;

export type DeliveryMilestone = { label: (typeof orderSteps)[number][1]; at: string };
type TimelinePackage = ShipmentPackage & { providerPackageName?: string };
export type DeliveryPackage = Omit<TimelinePackage, 'providerPackageName'> & {
  estimatedShipmentAt: string | null;
  estimatedDeliveryAt: string | null;
};

export function projectDeliveryTimeline(
  order: ExternalOrderProgressReference & { merchizeProgressPayload: unknown },
  packages: TimelinePackage[],
  state: { releaseVerified: boolean; delivered: boolean; onHold: boolean },
  now = new Date(),
): { milestones: DeliveryMilestone[]; packages: DeliveryPackage[] } {
  const match = state.releaseVerified
    ? matchExternalOrderProgress(order.merchizeProgressPayload, order)
    : null;
  const milestones = orderSteps.flatMap(([event, label]): DeliveryMilestone[] => {
    if (event === 'delivered' && !state.delivered) return [];
    const step = uniqueProgressEvent(match?.order_progress, event);
    const at = step?.status === 'done' ? providerTimestamp(step.actual) : null;
    return at && Date.parse(at) <= now.getTime() ? [{ label, at }] : [];
  });
  if (!packages.length) return { milestones, packages: [] };

  const packageProgress = Array.isArray(match?.package_progresses)
    ? match.package_progresses.map(object)
    : [];
  const updates = packages.map(({ providerPackageName, ...pack }): DeliveryPackage => {
    const matching = providerPackageName
      ? packageProgress.filter((row) => row?.name === providerPackageName)
      : [];
    const uniquelyNamed = packages.filter((row) => row.providerPackageName === providerPackageName).length === 1;
    const progress = matching.length === 1 && uniquelyNamed ? matching[0]?.progress : null;
    const estimate = (name: string) => {
      const step = uniqueProgressEvent(progress, name);
      const at = step?.status === 'pending' ? providerTimestamp(step.expected) : null;
      return at && Date.parse(at) > now.getTime() ? at : null;
    };
    const canShowDates = !state.onHold && !pack.delivered &&
      !['Shipment cancelled', 'Delivery needs attention'].includes(pack.status);
    const carrierHasPackage = ['On the way', 'Out for delivery'].includes(pack.status);
    return {
      ...pack,
      estimatedShipmentAt: canShowDates && !carrierHasPackage && !state.delivered
        ? estimate('shipment_started') : null,
      estimatedDeliveryAt: canShowDates && !state.delivered ? estimate('delivered') : null,
    };
  });
  return { milestones, packages: updates };
}
