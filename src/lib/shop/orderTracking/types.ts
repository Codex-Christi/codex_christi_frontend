import type { HistoryOrder } from '@/lib/shop/orderHistory/model';
import type { DeliveryMilestone } from '@/lib/shop/orderHistory/deliveryTimeline';
import type { CustomerPostPurchaseStage } from '@/lib/shop/checkout/customerPostPurchaseStage';

export type TrackingOrder = HistoryOrder & {
  customerName: string | null;
  updatedAt: string;
  paymentReceived: boolean;
  orderReceived: boolean;
  postPurchaseStage: CustomerPostPurchaseStage | null;
  fulfillmentCheckedAt: string | null;
  fulfillmentOnHold: boolean;
  milestones: DeliveryMilestone[];
  packages: TrackingPackage[];
};

export type TrackingList = {
  ok: true;
  access: 'account' | 'email' | 'none';
  viewerKey: string;
  expiresAt: number | null;
  email: string | null;
  orders: TrackingOrder[];
  nextCursor: string | null;
};

export type TrackingDetail = {
  ok: true;
  expiresAt: number;
  order: TrackingOrder;
};
export type TrackingScope =
  { kind: 'account'; userId: string } | { kind: 'email'; email: string; reference: string | null };
export type TrackingPackage = {
  carrier: string | null;
  status: string;
  trackingNumber: string | null;
  trackingUrl: string | null;
};
