import 'server-only';
import { z } from 'zod';
import { paypalTxLedger } from '@/lib/prisma/shop/paypal/paypalTxLedger';
import { getMerchizeFulfillmentOpsPrisma } from '@/lib/prisma/shop/merchizeFulfillmentOps/merchizeFulfillmentOpsPrisma';
import { assertShopOpsMutationAllowed } from '@/lib/prisma/shop/shopOpsDataTarget';
import { findUnconfirmedMerchizeMatch } from './checkUnconfirmedMerchizeImport';
import {
  existingImportLinkAction as action,
  existingImportLinkId as linkId,
} from '@/lib/merchizeFulfillmentOps/existingImportLink';

export async function linkExistingMerchizeOrder(
  orderToken: string,
  version: string,
  actor: string,
) {
  const { target } = assertShopOpsMutationAllowed();
  if (!target || !z.uuid().safeParse(orderToken).success || !actor) return 'review';
  try {
    const match = await findUnconfirmedMerchizeMatch(orderToken, version);
    if (!match) return 'review';
    const processingId = match.djangoProcessingId;
    if (!processingId) return 'django_review';
    const { merchizeOrderId, externalNumber, customId } = match;
    // The action record IS the link. Nothing creates a runnable Ops order or clears Django's hold.
    const save = () =>
      getMerchizeFulfillmentOpsPrisma().$transaction(
        async (tx) => {
          const existing = await tx.merchizeFulfillmentAdminAction.findMany({
            where: {
              action,
              OR: [
                { orderToken },
                { metadata: { path: ['merchizeOrderId'], equals: merchizeOrderId } },
                { metadata: { path: ['externalNumber'], equals: externalNumber } },
                { metadata: { path: ['djangoProcessingId'], equals: processingId } },
              ],
            },
            take: 2,
            select: { id: true, status: true, metadata: true },
          });
          const prior = existing[0]?.metadata;
          if (existing.length)
            return existing.length === 1 &&
              existing[0].id === linkId(orderToken) &&
              existing[0].status === 'linked_release_blocked' &&
              prior &&
              typeof prior === 'object' &&
              !Array.isArray(prior) &&
              prior.merchizeOrderId === merchizeOrderId &&
              prior.djangoProcessingId === processingId &&
              prior.externalNumber === externalNumber &&
              prior.djangoPaymentSaveCustomId === customId &&
              prior.dataTarget === target
              ? ('linked' as const)
              : ('review' as const);
          if (
            await tx.merchizeFulfillmentOrder.findFirst({
              where: {
                OR: [
                  { orderToken },
                  { merchizeOrderId },
                  { merchizeExternalOrderNumber: externalNumber },
                ],
              },
              select: { id: true },
            })
          )
            return 'review' as const;
          if (
            !(await paypalTxLedger.paypalIntent.findFirst({
              where: { orderToken, updatedAt: new Date(version) },
              select: { orderToken: true },
            }))
          )
            return 'review' as const;
          await tx.merchizeFulfillmentAdminAction.create({
            data: {
              id: linkId(orderToken),
              orderToken,
              actor,
              action,
              status: 'linked_release_blocked',
              metadata: {
                dataTarget: target,
                merchizeOrderId,
                externalNumber,
                djangoProcessingId: processingId,
                confirmationSource: 'payment_ledger_django_handoff',
                djangoPaymentSaveCustomId: customId,
                ledgerVersion: version,
              },
            },
          });
          return 'linked' as const;
        },
        { isolationLevel: 'Serializable' },
      );
    try {
      return await save();
    } catch (error) {
      if (!(
        error instanceof Error &&
        'code' in error &&
        (error.code === 'P2034' || error.code === 'P2002')
      ))
        throw error;
      // Concurrent operators can see the winner's identical audit entry on the second read.
      return await save();
    }
  } catch {
    // An unavailable source or concurrent change is not evidence that the write succeeded.
    return 'review';
  }
}
