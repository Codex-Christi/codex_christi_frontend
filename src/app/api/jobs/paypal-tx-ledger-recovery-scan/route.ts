import { NextRequest, NextResponse } from 'next/server';
import { runPayPalRecoveryScanner } from '@/lib/paypal/txLedger/recoveryScanner';
import { runMerchizeFulfillmentLifecycleScanner } from '@/lib/merchizeFulfillmentOps/fulfillmentLifecycleScanner';
import { recoverMerchizeDeliveryNotices } from '@/lib/merchizeFulfillmentOps/notifyMerchizeLifecycle';
import { sendPendingCustomerNotifications } from '@/lib/paypal/txLedger/customerNotificationOutbox';
import { sendPendingAdminRecoveryNotifications } from '@/lib/paypal/txLedger/adminNotificationOutbox';
import { recordScheduledRecoveryHealth } from '@/lib/paypal/txLedger/scheduledRecoveryHealth';
import { isRecoveryScannerEnabled } from '@/lib/paypal/txLedger/processingPolicy';
import { assertShopOpsMutationAllowed } from '@/lib/prisma/shop/shopOpsDataTarget';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(req: NextRequest) {
  const cronSecret = process.env.PAYPAL_TX_LEDGER_RECOVERY_SCANNER_SECRET;
  const headerSecret = req.headers.get('x-cron-secret');

  if (!cronSecret || headerSecret !== cronSecret) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  try {
    assertShopOpsMutationAllowed();
    const [payment, fulfillment] = await Promise.allSettled([
      runPayPalRecoveryScanner(),
      runMerchizeFulfillmentLifecycleScanner(),
    ]);
    const paymentRecovery = payment.status === 'fulfilled' ? payment.value : { ok: false };
    const fulfillmentLifecycle =
      fulfillment.status === 'fulfilled' ? fulfillment.value : { ok: false };
    const candidateAlertFailures =
      payment.status === 'fulfilled' ? (payment.value.candidateAlertFailures ?? 0) : 0;
    const candidateSearchLimited =
      payment.status === 'fulfilled' && payment.value.candidateSearchLimited === true;
    let customerNotifications = {
      ok: true,
      enabled: false,
      sent: 0,
      failed: 0,
      suppressed: 0,
      deliveryNoticesDeferred: 0,
    };
    let adminNotifications = { ok: true, sent: 0 };
    if (isRecoveryScannerEnabled()) {
      const delivery = await recoverMerchizeDeliveryNotices().catch(() => null);
      const emails = await sendPendingCustomerNotifications().catch(() => null);
      const admin = await sendPendingAdminRecoveryNotifications(25, true).catch(() => null);
      adminNotifications = {
        ok: !!admin && admin.every((r) => r.ok || 'skipped' in r),
        sent: admin?.filter((r) => r.ok).length ?? 0,
      };
      const sent = emails?.filter((email) => email.ok).length ?? 0;
      const suppressed = emails?.filter((email) => 'suppressed' in email && email.suppressed).length ?? 0;
      const failed = emails?.filter((email) => !email.ok && !('skipped' in email) && !('suppressed' in email)).length ?? 0;
      customerNotifications = {
        ok: delivery !== null && emails !== null && failed === 0,
        enabled: true,
        sent,
        suppressed,
        failed,
        deliveryNoticesDeferred: delivery?.deferred ?? 0,
      };
    }
    const result = {
      ok:
        paymentRecovery.ok &&
        !candidateSearchLimited &&
        fulfillmentLifecycle.ok &&
        customerNotifications.ok &&
        adminNotifications.ok &&
        candidateAlertFailures === 0,
      paymentRecovery,
      fulfillmentLifecycle,
      customerNotifications,
      adminNotifications: {
        ...adminNotifications,
        ok: adminNotifications.ok && candidateAlertFailures === 0,
        candidateAlertFailures,
      },
    };
    const bothEnabled =
      payment.status === 'fulfilled' &&
      payment.value.enabled &&
      fulfillment.status === 'fulfilled' &&
      fulfillment.value.enabled;
    const healthRecorded = await recordScheduledRecoveryHealth({
      outcome: !result.ok ? 'partial' : bothEnabled ? 'success' : 'disabled',
      paymentCandidates: payment.status === 'fulfilled' ? payment.value.candidates.length : null,
      fulfillmentCandidates:
        fulfillment.status === 'fulfilled'
          ? fulfillment.value.candidates.length + (fulfillment.value.holdSync?.candidates ?? 0)
          : null,
      emailsSent: customerNotifications.sent + adminNotifications.sent,
      candidateAlertFailures,
      candidateSearchLimited,
      holdReadsUnavailable:
        fulfillment.status === 'fulfilled' ? (fulfillment.value.holdSync?.unavailable ?? 0) : null,
    }).then(
      () => true,
      () => false,
    );
    return NextResponse.json(
      { ...result, ok: result.ok && healthRecorded, healthRecorded },
      { status: result.ok && healthRecorded ? 200 : 207 },
    );
  } catch {
    console.error('[paypal.recovery_scanner.failed]');
    return NextResponse.json(
      { ok: false, error: 'The scheduled recovery run could not complete.' },
      { status: 500 },
    );
  }
}
