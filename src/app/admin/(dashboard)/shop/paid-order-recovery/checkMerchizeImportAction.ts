'use server';

import { requireAdminAction, requireMasterAdminAction } from '@/lib/admin/require-admin';
import { checkUnconfirmedMerchizeImport } from '@/lib/paypal/txLedger/checkUnconfirmedMerchizeImport';
import { linkExistingMerchizeOrder } from '@/lib/paypal/txLedger/linkExistingMerchizeOrder';

export async function checkMerchizeImportAction(orderToken: string, version: string) {
  await requireAdminAction('shop.view');
  return checkUnconfirmedMerchizeImport(orderToken, version);
}

export async function linkMerchizeImportAction(orderToken: string, version: string) {
  const admin = await requireMasterAdminAction();
  return linkExistingMerchizeOrder(orderToken, version, admin.adminUserId);
}
