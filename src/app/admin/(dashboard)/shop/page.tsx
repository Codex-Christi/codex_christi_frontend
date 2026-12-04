import type { Metadata } from 'next';
import AdminShopOverview from '@/components/UI/Admin/AdminShopOverview';
import { requireAdminPage } from '@/lib/admin/require-admin';
import { countAdminDeliveryQueue } from '@/lib/merchizeFulfillmentOps/adminDeliveryQueue';
import { countOpenAdminPaidOrderRecoveryRows } from '@/lib/paypal/txLedger/adminPaidOrderRecovery';
import { getPayPalPaymentReconciliationDashboardSummary } from '@/lib/paypal/txLedger/paymentReconciliation';
import { getShopOpsDataTargetView } from '@/lib/prisma/shop/shopOpsDataTarget';

export const metadata: Metadata = {
  title: 'Shop Admin | Codex Christi',
  description:
    'Shop operations dashboard for checkout recovery, ledger repair, and fulfillment support.',
};

export default async function ShopAdminPage() {
  await requireAdminPage({
    scope: 'shop',
    returnPath: '/admin/shop',
  });
  const target = getShopOpsDataTargetView();
  const [openRecovery, deliveryAttention, releasedOrders, paypalReview] = target.aligned
    ? await Promise.all([
        countOpenAdminPaidOrderRecoveryRows().catch(() => null),
        countAdminDeliveryQueue('attention').catch(() => null),
        countAdminDeliveryQueue('all').catch(() => null),
        getPayPalPaymentReconciliationDashboardSummary()
          .then(({ total }) => total)
          .catch(() => null),
      ])
    : [null, null, null, null];

  return (
    <AdminShopOverview
      target={target}
      openRecovery={openRecovery}
      deliveryAttention={deliveryAttention}
      releasedOrders={releasedOrders}
      paypalReview={paypalReview}
    />
  );
}
