import { redirect } from 'next/navigation';
import { adminOrderDetailsPath } from '@/lib/admin/admin-paths';

export default async function LegacyPaidOrderRecoveryDetailPage({
  params,
}: {
  params: Promise<{ orderToken: string }>;
}) {
  const { orderToken } = await params;
  redirect(adminOrderDetailsPath(orderToken));
}
