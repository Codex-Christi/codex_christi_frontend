import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { ArrowLeft } from 'lucide-react';
import PaidOrderRecoveryDetailPanel from '@/components/UI/Admin/dashboard/PaidOrderRecoveryDetailPanel';
import { formatAdminSystemTimestamp } from '@/lib/admin/formatAdminSystemTimestamp';
import { requireAdminPage } from '@/lib/admin/require-admin';
import { isMasterAdminRole } from '@/lib/admin/admin-config';
import { adminOrderDetailsPath, getAdminOrderBackLink } from '@/lib/admin/admin-paths';
import { getAdminPaidOrderRecoveryDetail } from '@/lib/paypal/txLedger/adminPaidOrderRecovery';
import { getShopOpsDataTargetView } from '@/lib/prisma/shop/shopOpsDataTarget';

type AdminOrderDetailsPageProps = {
  params: Promise<{ orderToken: string }>;
  searchParams: Promise<{ back?: string | string[] }>;
};

export const metadata: Metadata = {
  title: 'Order details | Codex Christi Admin',
  description: 'Payment, fulfillment, delivery, and activity for one order.',
};

export default async function AdminOrderDetailsPage({
  params,
  searchParams,
}: AdminOrderDetailsPageProps) {
  const { orderToken } = await params;
  const { back } = await searchParams;
  const backLink = getAdminOrderBackLink(typeof back === 'string' ? back : null);
  const admin = await requireAdminPage({
    scope: 'shop.view',
    returnPath: adminOrderDetailsPath(orderToken, backLink.href),
  });

  if (!/^[A-Za-z0-9_-]{1,128}$/u.test(orderToken)) notFound();

  const recovery = await getAdminPaidOrderRecoveryDetail(orderToken, {
    includeLocalFirstPushReview: isMasterAdminRole(admin.role),
  });
  const shopOpsDataTarget = getShopOpsDataTargetView();

  if (!recovery) {
    notFound();
  }

  return (
    <div className='px-3 pb-[calc(env(safe-area-inset-bottom)+1rem)] pt-4 sm:px-5'>
      <section className='mx-auto max-w-[1500px] space-y-4'>
        <Link
          href={backLink.href}
          className='inline-flex items-center gap-2 rounded-lg border border-white/10 bg-white/[0.04] px-3 py-2 text-sm text-slate-200 transition hover:border-cyan-300/30 hover:text-cyan-100'
        >
          <ArrowLeft size={16} aria-hidden='true' />
          {backLink.label}
        </Link>

        <PaidOrderRecoveryDetailPanel
          recovery={recovery.row}
          detail={recovery.detail}
          masterCanReviewLink={isMasterAdminRole(admin.role) && shopOpsDataTarget.aligned && !shopOpsDataTarget.isLocalProductionTarget}
          timeline={recovery.timeline}
          notifications={recovery.notifications.map((notification) => ({
            id: notification.id,
            type: notification.type,
            errorCode: notification.errorCode,
            severity: notification.severity,
            status: notification.status,
            recipient: notification.recipient,
            createdAt: formatAdminSystemTimestamp(notification.createdAt) ?? 'Unknown time',
            sentAt: formatAdminSystemTimestamp(notification.sentAt),
            lastErrorMessage: notification.lastErrorMessage,
          }))}
          customerNotifications={recovery.customerNotifications.map((notification) => ({
            id: notification.id,
            type: notification.type,
            status: notification.status,
            recipient: notification.recipient,
            createdAt: formatAdminSystemTimestamp(notification.createdAt) ?? 'Unknown time',
            sentAt: formatAdminSystemTimestamp(notification.sentAt),
            lastErrorMessage: notification.lastErrorMessage,
          }))}
          shopOpsDataTarget={shopOpsDataTarget}
          variant='page'
        />
      </section>
    </div>
  );
}
