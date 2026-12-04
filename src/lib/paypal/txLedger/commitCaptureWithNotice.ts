import 'server-only';
import { paypalTxLedger } from '@/lib/prisma/shop/paypal/paypalTxLedger';
import type { Prisma } from '@/lib/prisma/shop/paypal/txLedger/generated/paypalTxLedger/client';
import { enqueueCustomerFulfillmentMilestoneNotification, trySendQueuedUrgentCustomerNotification } from './customerNotificationOutbox';

type CaptureContact = {
  orderToken: string; status: string; updatedAt: Date;
  paypalOrderId: string | null; customerName: string; customerEmail: string;
};

/** Only called for a reconciled transition to captured, never for authorization or a stale event. */
export async function commitCaptureWithNotice(
  row: CaptureContact,
  data: Prisma.PaypalIntentUpdateManyMutationInput,
  afterResponse?: (send: () => Promise<void>) => void,
) {
  const queued = await paypalTxLedger.$transaction(async (db) => {
    const updated = await db.paypalIntent.updateMany({
      where: { orderToken: row.orderToken, status: row.status, updatedAt: row.updatedAt }, data,
    });
    if (updated.count !== 1) return null;
    return enqueueCustomerFulfillmentMilestoneNotification('received', { ...row, db });
  });
  if (!queued) return false;
  if (queued.queuedKey) {
    const send = () => trySendQueuedUrgentCustomerNotification(queued);
    if (!afterResponse) await send();
    else {
      try { afterResponse(send); } catch {
        // Capture and notice are already durable. The existing scheduled sender can take over.
        console.warn('[paypal.capture.notice_deferred]');
      }
    }
  }
  return true;
}
