import 'server-only';
import { getMerchizeFulfillmentOpsPrisma } from '@/lib/prisma/shop/merchizeFulfillmentOps/merchizeFulfillmentOpsPrisma';

export const existingImportLinkAction = 'link_existing_merchize_order';
export const existingImportLinkId = (token: string) => existingImportLinkAction + ':' + token;
export function readMerchizeImportLink(
  orderToken: string,
  order?: { merchizeOrderId: string | null; merchizeExternalOrderNumber: string },
) {
  return getMerchizeFulfillmentOpsPrisma().merchizeFulfillmentAdminAction.findFirst({
    where: {
      action: existingImportLinkAction,
      status: 'linked_release_blocked',
      ...(order
        ? {
            OR: [
              { orderToken },
              { metadata: { path: ['externalNumber'], equals: order.merchizeExternalOrderNumber } },
              ...(order.merchizeOrderId
                ? [{ metadata: { path: ['merchizeOrderId'], equals: order.merchizeOrderId } }]
                : []),
            ],
          }
        : { id: existingImportLinkId(orderToken), orderToken }),
    },
    select: { createdAt: true, actor: true, metadata: true },
  });
}
