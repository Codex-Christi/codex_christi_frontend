import 'server-only';
import { getAdminOpsLedgerPrisma } from '@/lib/prisma/adminOpsLedger/adminOpsLedgerPrisma';
import { paypalTxLedger } from '@/lib/prisma/shop/paypal/paypalTxLedger';
import { assertAlignedShopOpsDataTarget, assertShopOpsMutationAllowed } from '@/lib/prisma/shop/shopOpsDataTarget';

const action = 'shop.recovery.scheduled_run';
type RunSummary = {
  outcome: 'success' | 'partial' | 'disabled';
  paymentCandidates: number | null; fulfillmentCandidates: number | null; emailsSent: number;
};

// No order references, addresses, provider payloads, or recipient emails in the run log.
export async function recordScheduledRecoveryHealth({ outcome, ...counts }: RunSummary) {
  const { target } = assertShopOpsMutationAllowed();
  await getAdminOpsLedgerPrisma().adminAuditLog.create({
    data: { action, targetType: 'shop_ops_data_target', targetId: target, outcome, metadata: counts },
  });
}

export async function readScheduledRecoveryHealth() {
  const { target } = assertAlignedShopOpsDataTarget();
  const audit = getAdminOpsLedgerPrisma().adminAuditLog;
  const where = { action, targetType: 'shop_ops_data_target', targetId: target };
  const [last, success, buyers, admins] = await Promise.all([
    audit.findFirst({ where, orderBy: { createdAt: 'desc' }, select: { outcome: true, metadata: true, createdAt: true } }),
    audit.findFirst({ where: { ...where, outcome: 'success' }, orderBy: { createdAt: 'desc' }, select: { createdAt: true } }),
    paypalTxLedger.customerNotificationOutbox.count({ where: { status: 'pending' } }),
    paypalTxLedger.adminNotificationOutbox.count({ where: { status: 'pending' } }),
  ]);
  const counts = last?.metadata;
  const count = (key: string) => {
    const n = counts && typeof counts === 'object' && !Array.isArray(counts) ? counts[key] : null;
    return typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 ? n : null;
  };
  return {
    lastRun: last?.createdAt.toISOString() ?? null, outcome: last?.outcome ?? null,
    lastSuccess: success?.createdAt.toISOString() ?? null,
    paymentCandidates: count('paymentCandidates'), fulfillmentCandidates: count('fulfillmentCandidates'),
    emailsSent: count('emailsSent'), buyers, admins,
  };
}
