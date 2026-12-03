import type { ComponentType, ReactNode } from 'react';
import type { PayPalLedgerSourceTone } from '@/lib/paypal/txLedger/paypalLedgerProvenance';
import type { PaidOrderRetryMode } from '@/lib/paypal/txLedger/fulfillmentRetryPolicy';

export type ToolTone = 'cyan' | 'emerald' | 'amber' | 'rose' | 'violet' | 'blue';
export type ToolState =
  'healthy' | 'action' | 'pending' | 'critical' | 'review' | 'ready' | 'open' | 'warning';

export type AdminIcon = ComponentType<{
  size?: number;
  className?: string;
}>;

export type MetricCard = {
  title: string;
  metric: string;
  caption: string;
  action: string;
  href?: string;
  icon: AdminIcon;
  state: ToolState;
  tone: ToolTone;
};

export type PaidOrderRecoveryRow = {
  orderToken: string;
  status: 'failed' | 'recovery' | 'pending' | 'completed' | 'sync' | 'attention';
  customer: string;
  amount: string;
  step: string;
  error: string;
  processingSourceLabel: string;
  processingSourceTone: PayPalLedgerSourceTone;
  supportRef: string;
  updated: string;
  needsProviderDetailSync?: boolean;
};

export type PaidOrderRecoveryStatusFilter = PaidOrderRecoveryRow['status'] | 'all' | 'open';

export type PaidOrderRecoveryFilters = {
  search: string;
  status: PaidOrderRecoveryStatusFilter;
};

export type PaidOrderRecoveryPagination = {
  currentPage: number;
  pageSize: number;
  totalRows: number;
  totalPages: number;
  pageStart: number;
  pageEnd: number;
};

export type PaidOrderRecoveryListResult = {
  rows: PaidOrderRecoveryRow[];
  filters: PaidOrderRecoveryFilters;
  pagination: PaidOrderRecoveryPagination;
};

export type TimelineItem = {
  label: string;
  time: string;
  state: 'done' | 'failed' | 'pending' | 'canceled';
};

export type PaidOrderRecoveryAddress = {
  line1: string;
  line2: string;
  city: string;
  state: string;
  postalCode: string;
  country: string;
};

export type PaidOrderRecoveryLineItem = {
  id: string;
  title: string;
  variant: string;
  quantity: number;
  unitPrice: string;
  image: string | null;
};

export type PaidOrderRecoveryReference = {
  label: string;
  value: string | null;
};

export type PaidOrderRecoveryWebhookEvent = {
  eventId: string;
  eventType: string;
  processingStatus: string;
  attemptCount: number;
  createdAt: string;
  processedAt: string | null;
  lastAttemptAt: string | null;
  occurredAtMs: number;
  lastErrorMessage: string | null;
  matchedWebhookBindingKey: string | null;
  matchedWebhookId: string | null;
  matchedWebhookLabel: string | null;
  matchedWebhookSource: string | null;
  orderToken: string | null;
  webhookVerificationMode: string | null;
};

export type PaidOrderRecoveryActivityItem = {
  label: string;
  description: string;
  time: string;
  tone: 'slate' | 'emerald' | 'amber' | 'rose' | 'cyan';
  kind: 'operator' | 'system';
};

export type PaidOrderRecoveryPaymentEvidence = {
  captured: boolean;
  status: string | null;
  captureId: string | null;
  paypalOrderId: string | null;
  amount: string | null;
  djangoPaymentSaved: boolean;
  proof: string;
};

export type MerchizeReadinessBlockerSummary = {
  code: string;
  message: string;
  category: string;
  retryable: boolean;
};

export type MerchizeFulfillmentOpsAdminSummary = {
  providerTimeline?: import('@/lib/merchizeFulfillmentOps/adminProviderTimeline').AdminProviderTimeline;
  syncStatus: string;
  productionGateStatus: string | null;
  readinessStatus: string | null;
  readinessBlockers: MerchizeReadinessBlockerSummary[];
  merchizeExternalOrderNumber: string;
  merchizeOrderId: string | null;
  merchizeStatus: string | null;
  addressValidationStatus: string | null;
  addressMarkedValid: boolean;
  addressReadbackStatus: string | null;
  addressReadbackMismatchFields: string[];
  addressReviewStatus: string | null;
  itemReviewStatus: string | null;
  artworkReviewStatus: string | null;
  progressStatus: string | null;
  deliveryStatus: string | null;
  costReviewStatus: string | null;
  attentionReviewStatus: string | null;
  providerPushProgress: string | null;
  manualReleaseRequired: boolean;
  itemCount: number;
  releasedToProductionAt: string | null;
  pushAcknowledgedAt: string | null;
  pushVerifiedAt: string | null;
  providerAddressUpdatedAt: string | null;
  lastReadinessCheckAt: string | null;
  lastAddressCheckAt: string | null;
  lastCostCheckAt: string | null;
  lastLookupAt: string | null;
  lastDetailSyncAt: string | null;
  lastProgressSyncAt: string | null;
  lastTrackingSyncAt: string | null;
  trackingPackageCount?: number;
  trackedPackageCount?: number;
  lastHistorySyncAt: string | null;
  lastTicketSyncAt: string | null;
  lastSyncErrorCode: string | null;
  lastSyncErrorMessage: string | null;
};

export type PaidOrderRecoveryScannerState = {
  eligible: boolean;
  reason: string;
};

export type PaidOrderRecoveryDetail = {
  localFirstPushEstimateUsd?: number | null;
  buyerAddressCorrectionState?: import('@/lib/shop/checkout/customerAddressCorrection').CustomerAddressCorrectionState | null;
  customerName: string;
  customerEmail: string;
  createdAt: string;
  updatedAt: string;
  receiptLink: string | null;
  originalAddress: PaidOrderRecoveryAddress | null;
  activeAddress: PaidOrderRecoveryAddress | null;
  hasAddressOverride: boolean;
  addressCorrectionProviderApplied: boolean;
  addressOverrideReason: string | null;
  addressOverriddenAt: string | null;
  addressOverriddenBy: string | null;
  items: PaidOrderRecoveryLineItem[];
  references: PaidOrderRecoveryReference[];
  activity: PaidOrderRecoveryActivityItem[];
  paymentEvidence: PaidOrderRecoveryPaymentEvidence;
  webhookEvents: PaidOrderRecoveryWebhookEvent[];
  scannerState: PaidOrderRecoveryScannerState;
  recoveryPreview: {
    scannerEnabled: boolean | null;
    checkpoint: string;
    nextStep: string;
  };
  retryMode: PaidOrderRetryMode;
  importReviewVersion?: string | null;
  hasSavedHandoffConfirmation?: boolean;
  importLinkedAt?: string;
  importLinkHistoryUnavailable?: boolean;
  merchizeFulfillmentOps: MerchizeFulfillmentOpsAdminSummary | null;
  rawDebug: Record<string, unknown>;
  needsProviderDetailSync: boolean;
  requiresManualRelease: boolean;
};

export type AdminNotificationHistoryItem = {
  id: string;
  type: string;
  errorCode: string | null;
  severity: string;
  status: string;
  recipient: string | null;
  createdAt: string;
  sentAt: string | null;
  lastErrorMessage: string | null;
};

export type CustomerNotificationHistoryItem = {
  id: string;
  type: string;
  status: string;
  recipient: string;
  createdAt: string;
  sentAt: string | null;
  lastErrorMessage: string | null;
};

export type AdminChildrenProps = {
  children: ReactNode;
};
