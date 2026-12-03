import 'server-only';
import { getAdminOpsLedgerPrisma } from '@/lib/prisma/adminOpsLedger/adminOpsLedgerPrisma';
import { paypalTxLedger } from '@/lib/prisma/shop/paypal/paypalTxLedger';
import {
  assertAlignedShopOpsDataTarget,
  assertShopOpsMutationAllowed,
} from '@/lib/prisma/shop/shopOpsDataTarget';

const action = 'shop.recovery.scheduled_run';
type RunSummary = {
  outcome: 'success' | 'partial' | 'disabled';
  paymentCandidates: number | null;
  fulfillmentCandidates: number | null;
  emailsSent: number;
  candidateAlertFailures?: number;
  candidateSearchLimited?: boolean;
  holdReadsUnavailable?: number | null;
};

const emailReviewStatuses = ['pending', 'failed', 'delivery_unknown'];
const staleSendingMs = 60 * 60_000;

function emailQueueCounts(rows: Array<{ status: string; _count: { _all: number } }>) {
  const count = (status: string) => rows.find((row) => row.status === status)?._count._all ?? 0;
  return {
    pending: count('pending'),
    failed: count('failed'),
    unconfirmed: count('delivery_unknown'),
    staleSending: count('sending'),
  };
}

// No order references, addresses, provider payloads, or recipient emails in the run log.
export async function recordScheduledRecoveryHealth({ outcome, ...counts }: RunSummary) {
  const { target } = assertShopOpsMutationAllowed();
  await getAdminOpsLedgerPrisma().adminAuditLog.create({
    data: {
      action,
      targetType: 'shop_ops_data_target',
      targetId: target,
      outcome,
      metadata: counts,
    },
  });
}

export async function readScheduledRecoveryHealth() {
  const { target } = assertAlignedShopOpsDataTarget();
  const audit = getAdminOpsLedgerPrisma().adminAuditLog;
  const where = { action, targetType: 'shop_ops_data_target', targetId: target };
  const staleSendingAt = new Date(Date.now() - staleSendingMs);
  const emailCounts = {
    by: 'status' as const,
    where: {
      OR: [
        { status: { in: emailReviewStatuses } },
        {
          status: 'sending',
          OR: [
            { lastAttemptAt: { lte: staleSendingAt } },
            { lastAttemptAt: null, updatedAt: { lte: staleSendingAt } },
          ],
        },
      ],
    },
    _count: { _all: true as const },
  };
  const [last, success, buyerRows, adminRows] = await Promise.all([
    audit.findFirst({
      where,
      orderBy: { createdAt: 'desc' },
      select: { outcome: true, metadata: true, createdAt: true },
    }),
    audit.findFirst({
      where: { ...where, outcome: 'success' },
      orderBy: { createdAt: 'desc' },
      select: { createdAt: true },
    }),
    paypalTxLedger.customerNotificationOutbox.groupBy(emailCounts),
    paypalTxLedger.adminNotificationOutbox.groupBy(emailCounts),
  ]);
  const counts = last?.metadata;
  const summary = counts && typeof counts === 'object' && !Array.isArray(counts) ? counts : null;
  const count = (key: string) => {
    const n = summary?.[key];
    return typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 ? n : null;
  };
  const buyerEmails = emailQueueCounts(buyerRows);
  const adminEmails = emailQueueCounts(adminRows);
  return {
    lastRun: last?.createdAt.toISOString() ?? null,
    outcome: last?.outcome ?? null,
    lastSuccess: success?.createdAt.toISOString() ?? null,
    paymentCandidates: count('paymentCandidates'),
    fulfillmentCandidates: count('fulfillmentCandidates'),
    emailsSent: count('emailsSent'),
    candidateAlertFailures: count('candidateAlertFailures'),
    candidateSearchLimited: summary?.candidateSearchLimited === true,
    holdReadsUnavailable: count('holdReadsUnavailable'),
    buyers: buyerEmails.pending,
    admins: adminEmails.pending,
    buyerEmails,
    adminEmails,
  };
}
