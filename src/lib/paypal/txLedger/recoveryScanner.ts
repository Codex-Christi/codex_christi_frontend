import 'server-only';

import {
  getRecoveryScannerBatchSize,
  getRecoveryScannerMinAgeMinutes,
  isRecoveryScannerEnabled,
  isPayPalLedgerModeAllowed,
  payPalLedgerModeWhere,
} from '@/lib/paypal/txLedger/processingPolicy';
import { getConfiguredPayPalPaymentMode } from '@/lib/paypal/ledgerWebhookConfig';
import { runPaidFulfillmentProcessing } from '@/lib/paypal/txLedger/runPaidFulfillmentProcessing';
import {
  AUTOMATIC_RECOVERY_STATUSES,
  hasAutomaticRecoveryEvidence,
} from './automaticRecoveryPolicy';
import { getPayPalCaptureCompletion } from '@/lib/paypal/txLedger/captureCompletion';
import { reconcileCanonicalPayPalPaymentChain } from '@/lib/paypal/txLedger/canonicalPaymentReconciliation';
import type { CanonicalOrderSnapshotLedgerEnvelope } from '@/lib/paypal/orderSnapshot/canonicalize';
import { paypalTxLedger } from '@/lib/prisma/shop/paypal/paypalTxLedger';
import { Prisma } from '@/lib/prisma/shop/paypal/txLedger/generated/paypalTxLedger/client';
import {
  ADMIN_NOTIFICATION_SEVERITY,
  ADMIN_NOTIFICATION_STAGE,
  ADMIN_NOTIFICATION_TYPE,
  enqueueAdminRecoveryNotification,
} from '@/lib/paypal/txLedger/adminNotificationOutbox';
import {
  assertAlignedShopOpsDataTarget,
  assertShopOpsMutationAllowed,
} from '@/lib/prisma/shop/shopOpsDataTarget';

const MAX_BATCH_SIZE = 25;
const MAX_CANDIDATE_PAGES = 4;

export type PayPalRecoveryScanCandidate = {
  orderToken: string;
  status: string;
  customerEmail: string;
  customerName: string;
  paypalOrderId: string | null;
  receiptLink: string | null;
  createdAt: string;
  updatedAt: string;
  reason: string;
  lastErrorCode: string | null;
  lastErrorMessage: string | null;
  customerRecoveryRequested?: boolean;
};

export type PayPalRecoveryScanResult = {
  orderToken: string;
  previousStatus: string;
  status: string | null;
  processingCompletedAt: string | null;
  ok: boolean;
  error: string | null;
};

export type PayPalRecoveryScannerRunResult = {
  ok: boolean;
  enabled: boolean;
  dryRun: boolean;
  minAgeMinutes: number;
  batchSize: number;
  scannedAt: string;
  candidateSearchLimited?: boolean;
  candidateAlertFailures?: number;
  candidates: PayPalRecoveryScanCandidate[];
  results: PayPalRecoveryScanResult[];
  skipped: Array<{
    orderToken: string;
    reason: string;
  }>;
};

function clampBatchSize(batchSize: number) {
  return Math.min(batchSize, MAX_BATCH_SIZE);
}

function toCandidate(
  row: CanonicalOrderSnapshotLedgerEnvelope & {
    orderToken: string;
    status: string;
    customerEmail: string;
    customerName: string;
    paypalOrderId: string | null;
    receiptLink: string | null;
    authorizePayload: unknown;
    capturePayload: unknown;
    createdAt: Date;
    updatedAt: Date;
    lastErrorCode: string | null;
    lastErrorMessage: string | null;
    customerRecoveryRequestedAt?: Date | null;
  },
) {
  const captureCompletion = getPayPalCaptureCompletion(row.capturePayload);
  const paymentChain = reconcileCanonicalPayPalPaymentChain(
    row,
    row.authorizePayload,
    row.capturePayload,
  );

  return {
    orderToken: row.orderToken,
    status: row.status,
    customerEmail: row.customerEmail,
    customerName: row.customerName,
    paypalOrderId: row.paypalOrderId,
    receiptLink: row.receiptLink,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    reason: `${paymentChain.ok ? captureCompletion.reason : paymentChain.reconciliation.reason} Post-capture ledger row is still ${row.status}.`,
    lastErrorCode: row.lastErrorCode,
    lastErrorMessage: row.lastErrorMessage,
    customerRecoveryRequested: Boolean(row.customerRecoveryRequestedAt),
  };
}

async function scanPayPalRecoveryCandidates(args?: {
  batchSize?: number;
  minAgeMinutes?: number;
  now?: Date;
  orderTokens?: string[];
}) {
  const now = args?.now ?? new Date();
  const minAgeMinutes = args?.minAgeMinutes ?? getRecoveryScannerMinAgeMinutes();
  const batchSize = clampBatchSize(args?.batchSize ?? getRecoveryScannerBatchSize());
  const cutoff = new Date(now.getTime() - minAgeMinutes * 60_000);
  const orderTokens = args?.orderTokens?.map((orderToken) => orderToken.trim()).filter(Boolean);
  const candidates: PayPalRecoveryScanCandidate[] = [];
  if (orderTokens?.length === 0) return { candidates, limited: false };
  const paymentMode = getConfiguredPayPalPaymentMode();
  const pageSize = batchSize * 3;
  let cursor: string | undefined;
  for (let page = 0; page < MAX_CANDIDATE_PAGES; page++) {
    const rows = await paypalTxLedger.paypalIntent.findMany({
      where: {
        ...(orderTokens?.length ? { orderToken: { in: orderTokens } } : {}),
        status: { in: [...AUTOMATIC_RECOVERY_STATUSES] },
        processingCompletedAt: null,
        updatedAt: { lte: cutoff },
        authorizePayload: { not: Prisma.AnyNull },
        capturePayload: { not: Prisma.AnyNull },
        AND: [payPalLedgerModeWhere(paymentMode)],
        OR: [{ postProcessingLockExpiresAt: null }, { postProcessingLockExpiresAt: { lt: now } }],
      },
      orderBy: [{ updatedAt: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }],
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      take: pageSize,
      select: {
        id: true,
        orderToken: true,
        paypalPaymentMode: true,
        status: true,
        customerEmail: true,
        customerName: true,
        paypalOrderId: true,
        receiptLink: true,
        authorizePayload: true,
        capturePayload: true,
        djangoPaymentSaveCustomId: true,
        djangoPaymentSaveResponsePayload: true,
        djangoOrderIntentOrderId: true,
        merchizeFulfillmentResponsePayload: true,
        canonicalOrderSnapshot: true,
        canonicalOrderSnapshotVersion: true,
        canonicalOrderSnapshotHash: true,
        shippingSnapshot: true,
        createdAt: true,
        updatedAt: true,
        lastErrorCode: true,
        lastErrorMessage: true,
        customerRecoveryRequestedAt: true,
      },
    });

    for (const row of rows) {
      if (
        isPayPalLedgerModeAllowed(row.paypalPaymentMode, paymentMode) &&
        hasAutomaticRecoveryEvidence(row)
      ) {
        candidates.push(toCandidate(row));
      }
      if (candidates.length === batchSize) return { candidates, limited: false };
    }
    if (rows.length < pageSize) return { candidates, limited: false };
    cursor = rows.at(-1)?.id;
  }
  return { candidates, limited: true };
}

export async function findPayPalRecoveryCandidates(
  args?: Parameters<typeof scanPayPalRecoveryCandidates>[0],
) {
  return (await scanPayPalRecoveryCandidates(args)).candidates;
}

async function notifyScheduledRecoveryCandidates({
  candidates,
  minAgeMinutes,
}: {
  candidates: PayPalRecoveryScanCandidate[];
  minAgeMinutes: number;
}) {
  let failures = 0;
  for (const candidate of candidates) {
    try {
      await enqueueAdminRecoveryNotification({
        orderToken: candidate.orderToken,
        paypalOrderId: candidate.paypalOrderId,
        customerName: candidate.customerName,
        customerEmail: candidate.customerEmail,
        ledgerStatus: candidate.status,
        errorCode: 'PAID_ORDER_RECOVERY_SCANNER_CANDIDATE',
        errorMessage: `A paid checkout has not completed post-payment processing. It was at ${candidate.status} when the scanner checked rows at least ${minAgeMinutes} minutes old.`,
        issueSummary: [
          `Recovery scanner found this paid row at status ${candidate.status}.`,
          'Receipt generation, Django payment save, or fulfillment handoff has not completed yet.',
          'The scheduled attempt did not complete the order. Review its latest checkpoint before taking action.',
        ],
        receiptLink: candidate.receiptLink,
        type: ADMIN_NOTIFICATION_TYPE.PAID_ORDER_RECOVERY_SCANNER_CANDIDATE,
        stage: ADMIN_NOTIFICATION_STAGE.PAYMENT,
        severity: ADMIN_NOTIFICATION_SEVERITY.WARNING,
      });
    } catch {
      failures++;
    }
  }
  return failures;
}

export async function runPayPalRecoveryScanner(args?: {
  dryRun?: boolean;
  batchSize?: number;
  minAgeMinutes?: number;
}) {
  const enabled = isRecoveryScannerEnabled();
  if (args?.dryRun || !enabled) {
    assertAlignedShopOpsDataTarget();
  } else {
    assertShopOpsMutationAllowed();
  }

  const minAgeMinutes = args?.minAgeMinutes ?? getRecoveryScannerMinAgeMinutes();
  const batchSize = clampBatchSize(args?.batchSize ?? getRecoveryScannerBatchSize());
  const scannedAt = new Date();
  const { candidates, limited } =
    enabled || args?.dryRun
      ? await scanPayPalRecoveryCandidates({ batchSize, minAgeMinutes, now: scannedAt })
      : { candidates: [], limited: false };

  const result: PayPalRecoveryScannerRunResult = {
    ok: true,
    enabled,
    dryRun: args?.dryRun ?? false,
    minAgeMinutes,
    batchSize,
    scannedAt: scannedAt.toISOString(),
    candidateSearchLimited: limited,
    candidates,
    results: [],
    skipped: [],
  };

  if (!enabled || result.dryRun) return result;

  for (const candidate of candidates) {
    try {
      await runPaidFulfillmentProcessing(candidate.orderToken, {
        triggerDetail: candidate.customerRecoveryRequested
          ? 'customer_requested_recovery_scan'
          : 'scheduled_recovery_scan',
        triggerSource: 'recovery_scanner',
      });

      const updated = await paypalTxLedger.paypalIntent.findUnique({
        where: { orderToken: candidate.orderToken },
        select: {
          status: true,
          processingCompletedAt: true,
          lastErrorMessage: true,
        },
      });
      const rowCompleted = Boolean(updated?.processingCompletedAt);

      if (!rowCompleted) {
        result.ok = false;
      }

      result.results.push({
        orderToken: candidate.orderToken,
        previousStatus: candidate.status,
        status: updated?.status ?? null,
        processingCompletedAt: updated?.processingCompletedAt?.toISOString() ?? null,
        ok: rowCompleted,
        error: updated?.lastErrorMessage ?? null,
      });
    } catch (error) {
      result.ok = false;
      result.results.push({
        orderToken: candidate.orderToken,
        previousStatus: candidate.status,
        status: null,
        processingCompletedAt: null,
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  const incomplete = new Set(
    result.results.filter((order) => !order.ok).map((order) => order.orderToken),
  );
  result.candidateAlertFailures = await notifyScheduledRecoveryCandidates({
    candidates: candidates.filter((candidate) => incomplete.has(candidate.orderToken)),
    minAgeMinutes,
  });
  return result;
}

export async function runSelectedPayPalRecoveryScanner(args: {
  orderTokens: string[];
  dryRun?: boolean;
}) {
  const enabled = isRecoveryScannerEnabled();
  if (args.dryRun || !enabled) {
    assertAlignedShopOpsDataTarget();
  } else {
    assertShopOpsMutationAllowed();
  }

  const selectedOrderTokens = [...new Set(args.orderTokens.map((token) => token.trim()))].filter(
    Boolean,
  );
  const minAgeMinutes = getRecoveryScannerMinAgeMinutes();
  const batchSize = clampBatchSize(getRecoveryScannerBatchSize());
  const scannedAt = new Date();
  const { candidates, limited } = await scanPayPalRecoveryCandidates({
    batchSize,
    minAgeMinutes,
    now: scannedAt,
    orderTokens: selectedOrderTokens,
  });
  const candidateTokens = new Set(candidates.map((candidate) => candidate.orderToken));
  const result: PayPalRecoveryScannerRunResult = {
    ok: true,
    enabled,
    dryRun: args.dryRun ?? false,
    minAgeMinutes,
    batchSize,
    scannedAt: scannedAt.toISOString(),
    candidateSearchLimited: limited,
    candidates,
    results: [],
    skipped: selectedOrderTokens
      .filter((orderToken) => !candidateTokens.has(orderToken))
      .map((orderToken) => ({
        orderToken,
        reason: 'Row is no longer eligible for automatic recovery.',
      })),
  };

  if (!result.enabled || result.dryRun) return result;

  for (const candidate of candidates) {
    try {
      await runPaidFulfillmentProcessing(candidate.orderToken, {
        triggerDetail: 'selected_recovery_scan',
        triggerSource: 'recovery_scanner',
      });

      const updated = await paypalTxLedger.paypalIntent.findUnique({
        where: { orderToken: candidate.orderToken },
        select: {
          status: true,
          processingCompletedAt: true,
          lastErrorMessage: true,
        },
      });
      const rowCompleted = Boolean(updated?.processingCompletedAt);

      if (!rowCompleted) {
        result.ok = false;
      }

      result.results.push({
        orderToken: candidate.orderToken,
        previousStatus: candidate.status,
        status: updated?.status ?? null,
        processingCompletedAt: updated?.processingCompletedAt?.toISOString() ?? null,
        ok: rowCompleted,
        error: updated?.lastErrorMessage ?? null,
      });
    } catch (error) {
      result.ok = false;
      result.results.push({
        orderToken: candidate.orderToken,
        previousStatus: candidate.status,
        status: null,
        processingCompletedAt: null,
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  return result;
}
