'use server';

import { requireAdminAction } from '@/lib/admin/require-admin';
import { checkUnconfirmedMerchizeImport } from '@/lib/paypal/txLedger/checkUnconfirmedMerchizeImport';

export async function checkMerchizeImportAction(orderToken: string, version: string) {
  await requireAdminAction('shop.view');
  return checkUnconfirmedMerchizeImport(orderToken, version);
}
