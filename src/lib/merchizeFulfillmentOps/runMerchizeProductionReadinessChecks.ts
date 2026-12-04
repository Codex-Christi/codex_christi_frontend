import 'server-only';

import {
  getMerchizeAddressSuggestion,
  getMerchizeBuyerDetails,
  getMerchizeExternalOrderInvoice,
  getMerchizeInDepthOrderDetail,
  getMerchizeRequireAttention,
  getMerchizeSendToFulfillmentDate,
  getMerchizeUnfulfilledItems,
  MerchizeApiError,
  type MerchizeExternalOrderReference,
} from './merchizeClient';
import {
  getMerchizeFulfillmentOpsPrisma,
  isMerchizeFulfillmentOpsDatabaseConfigured,
} from '@/lib/prisma/shop/merchizeFulfillmentOps/merchizeFulfillmentOpsPrisma';
import {
  extractMerchizeExternalOrderNumberFromDjangoProcessResponse,
  summarizeProviderRequest,
  summarizeProviderResponse,
  toOptionalPrismaJson,
  toPrismaJson,
} from './merchizeMapper';
import { classifyMerchizeProductionReadiness } from './productionReadiness';
import { readMerchizePushEvidence, successfulProviderRecord } from './pushEvidence';
import { expectedReleaseItems } from './releaseItemEvidence';
import { paypalTxLedger } from '@/lib/prisma/shop/paypal/paypalTxLedger';
import { isAcceptedDjangoFulfillmentProcessResponse } from '@/lib/paypal/txLedger/fulfillmentProcessResponse';
import { safeLogErrorMessage } from './redaction';
import {
  MERCHIZE_FULFILLMENT_PRODUCTION_GATE_STATUS,
  MERCHIZE_FULFILLMENT_SYNC_ATTEMPT_STATUS,
  MERCHIZE_FULFILLMENT_SYNC_STATUS,
  MERCHIZE_UNCONFIRMED_PUSH_ATTEMPT,
} from './status';
import { refreshPaidOrderRecoveryProjectionSafely } from '@/lib/paypal/txLedger/paidOrderRecoveryProjection';
import {
  getMerchizeBuyerAddressMismatchFields,
  type MerchizeBuyerAddressExpectation,
} from './addressCorrectionVerification';

type ReadinessOptions = {
  allowStaleOrderManualRelease?: boolean;
  expectedBuyerAddress?: MerchizeBuyerAddressExpectation | null;
};

async function readExpectedItems(order: {
  orderToken: string;
  djangoPaymentSaveCustomId: string;
  merchizeExternalOrderNumber: string;
}) {
  const row = await paypalTxLedger.paypalIntent.findUnique({
    where: { orderToken: order.orderToken },
    select: {
      djangoPaymentSaveCustomId: true,
      djangoOrderIntentOrderId: true,
      merchizeFulfillmentResponsePayload: true,
      canonicalOrderSnapshot: true,
      canonicalOrderSnapshotVersion: true,
      canonicalOrderSnapshotHash: true,
      cartSnapshot: true,
    },
  });
  if (!row || row.djangoPaymentSaveCustomId !== order.djangoPaymentSaveCustomId ||
    !isAcceptedDjangoFulfillmentProcessResponse(row.merchizeFulfillmentResponsePayload) ||
    extractMerchizeExternalOrderNumberFromDjangoProcessResponse(
      row.merchizeFulfillmentResponsePayload, row.djangoOrderIntentOrderId,
    ) !== order.merchizeExternalOrderNumber) return null;
  return expectedReleaseItems(row);
}

export type MerchizeProductionReadinessCheckResult =
  | {
      ok: true;
      orderToken: string;
      merchizeOrderId: string;
      pushAcknowledgedAt: Date | null;
      pushVerifiedAt: Date | null;
      hasUnconfirmedPush: boolean;
      providerAddressUpdatedAt: Date | null;
      readiness: ReturnType<typeof classifyMerchizeProductionReadiness>;
    }
  | {
      ok: false;
      orderToken: string;
      errorCode: string;
      errorMessage: string;
      retryable: boolean;
    };

function getError(error: unknown) {
  if (error instanceof MerchizeApiError) {
    return {
      code: error.code,
      message: error.message,
      responseSummary: error.responseSummary,
      retryable: !['MERCHIZE_CONFIG_MISSING', 'MERCHIZE_AUTH_MISSING'].includes(error.code) &&
        (error.status === null || error.status >= 500 || error.status === 408 || error.status === 429),
    };
  }

  return {
    code: 'MERCHIZE_READINESS_CHECK_FAILED',
    message: safeLogErrorMessage(error),
    responseSummary: null,
    retryable: true,
  };
}

export async function runMerchizeProductionReadinessChecks(
  orderToken: string,
  options: ReadinessOptions = {},
): Promise<MerchizeProductionReadinessCheckResult> {
  if (!isMerchizeFulfillmentOpsDatabaseConfigured()) {
    return {
      ok: false,
      orderToken,
      errorCode: 'MERCHIZE_FULFILLMENT_OPS_DB_NOT_CONFIGURED',
      errorMessage: 'Merchize Fulfillment Ops database is not configured.',
      retryable: false,
    };
  }

  const prisma = getMerchizeFulfillmentOpsPrisma();
  const orders = await prisma.merchizeFulfillmentOrder.findMany({
    where: { orderToken },
    take: 2,
    include: {
      syncAttempts: {
        where: MERCHIZE_UNCONFIRMED_PUSH_ATTEMPT,
        select: { id: true },
        take: 1,
      },
    },
  });

  const order = orders[0];
  if (orders.length > 1 || order?.duplicateDetectedAt) {
    return {
      ok: false, orderToken, errorCode: 'MERCHIZE_RELEASE_ORDER_AMBIGUOUS',
      errorMessage: 'More than one provider order may match this purchase. Review before release.',
      retryable: false,
    };
  }
  if (!order?.merchizeOrderId) {
    return {
      ok: false,
      orderToken,
      errorCode: 'MERCHIZE_ORDER_ID_MISSING',
      errorMessage: 'Merchize platform order ID is missing before production-readiness checks.',
      retryable: false,
    };
  }
  const providerReleaseAlreadyVerified = Boolean(order.pushVerifiedAt);
  const hasUnconfirmedPush = Boolean(order.syncAttempts?.length) ||
    order.productionGateStatus === MERCHIZE_FULFILLMENT_PRODUCTION_GATE_STATUS.PUSH_VERIFICATION_PENDING;
  const invoiceReference = {
    externalNumber: order.merchizeExternalOrderNumber,
    identifier: order.merchizeIdentifier,
  } satisfies MerchizeExternalOrderReference;

  const attempt = await prisma.merchizeFulfillmentSyncAttempt.create({
    data: {
      merchizeFulfillmentOrderId: order.id,
      orderToken,
      action: 'production_readiness',
      status: MERCHIZE_FULFILLMENT_SYNC_ATTEMPT_STATUS.RUNNING,
      requestSummary: summarizeProviderRequest({
        merchizeOrderId: order.merchizeOrderId,
        invoiceReference,
        allowStaleOrderManualRelease: options.allowStaleOrderManualRelease === true,
        buyerAddressReadbackRequired: true,
        buyerAddressExpectationAvailable: Boolean(options.expectedBuyerAddress),
      }),
    },
  });

  await prisma.merchizeFulfillmentOrder.update({
    where: { id: order.id },
    data: {
      syncStatus: MERCHIZE_FULFILLMENT_SYNC_STATUS.READINESS_CHECKING,
      productionGateStatus: providerReleaseAlreadyVerified
        ? MERCHIZE_FULFILLMENT_PRODUCTION_GATE_STATUS.PUSH_VERIFIED
        : hasUnconfirmedPush
          ? MERCHIZE_FULFILLMENT_PRODUCTION_GATE_STATUS.PUSH_VERIFICATION_PENDING
          : MERCHIZE_FULFILLMENT_PRODUCTION_GATE_STATUS.CHECKING,
      lastSyncErrorCode: null,
      lastSyncErrorMessage: null,
    },
  });

  try {
    const [
      detail,
      addressSuggestion,
      unfulfilledItems,
      fulfillmentInvoice,
      requireAttention,
      sendToFulfillment,
      buyerDetails,
    ] = await Promise.all([
      getMerchizeInDepthOrderDetail(order.merchizeOrderId),
      getMerchizeAddressSuggestion(order.merchizeOrderId),
      getMerchizeUnfulfilledItems(order.merchizeOrderId),
      getMerchizeExternalOrderInvoice(invoiceReference),
      getMerchizeRequireAttention(order.merchizeOrderId),
      getMerchizeSendToFulfillmentDate(order.merchizeOrderId),
      options.expectedBuyerAddress
        ? getMerchizeBuyerDetails(order.merchizeOrderId)
        : Promise.resolve(null),
    ]);
    const buyerAddressMismatchFields = options.expectedBuyerAddress && successfulProviderRecord(buyerDetails)
      ? getMerchizeBuyerAddressMismatchFields(buyerDetails, options.expectedBuyerAddress)
      : null;
    const push = readMerchizePushEvidence(detail, sendToFulfillment);
    const requiresVerification = hasUnconfirmedPush || push.conflicting || push.state === 'pushed';
    const readiness = classifyMerchizeProductionReadiness({
      detail,
      addressSuggestion,
      unfulfilledItems,
      expectedItems: requiresVerification || providerReleaseAlreadyVerified ? null : await readExpectedItems(order),
      fulfillmentInvoice,
      invoiceReference: order,
      requireAttention,
      sendToFulfillment,
      buyerAddressMismatchFields,
      buyerAddressCountryCode: options.expectedBuyerAddress?.country_code ?? null,
      providerOrderOnHold: Boolean(order.heldAt),
      allowStaleOrderManualRelease: options.allowStaleOrderManualRelease,
    });
    const checkedAt = new Date();
    const productionGateStatus =
      providerReleaseAlreadyVerified
        ? MERCHIZE_FULFILLMENT_PRODUCTION_GATE_STATUS.PUSH_VERIFIED
        : requiresVerification || order.pushAcknowledgedAt
          ? MERCHIZE_FULFILLMENT_PRODUCTION_GATE_STATUS.PUSH_VERIFICATION_PENDING
          : readiness.status === 'ready'
          ? MERCHIZE_FULFILLMENT_PRODUCTION_GATE_STATUS.READY
          : readiness.status === 'manual_release_required'
            ? MERCHIZE_FULFILLMENT_PRODUCTION_GATE_STATUS.MANUAL_RELEASE_REQUIRED
            : MERCHIZE_FULFILLMENT_PRODUCTION_GATE_STATUS.BLOCKED;
    const syncStatus =
      productionGateStatus === MERCHIZE_FULFILLMENT_PRODUCTION_GATE_STATUS.PUSH_VERIFIED
        ? MERCHIZE_FULFILLMENT_SYNC_STATUS.PUSH_VERIFIED
        : hasUnconfirmedPush
          ? MERCHIZE_FULFILLMENT_SYNC_STATUS.PUSH_VERIFICATION_PENDING
          : readiness.ready
            ? MERCHIZE_FULFILLMENT_SYNC_STATUS.READINESS_READY
            : MERCHIZE_FULFILLMENT_SYNC_STATUS.READINESS_BLOCKED;
    const readinessSummary = {
      status: readiness.status,
      blockers: readiness.blockers,
      addressValidationStatus: readiness.addressValidationStatus,
      addressMarkedValid: readiness.addressMarkedValid,
      addressReadbackStatus: readiness.addressReadbackStatus,
      addressReadbackMismatchFields: readiness.addressReadbackMismatchFields,
      addressReviewStatus: readiness.addressReviewStatus,
      itemReviewStatus: readiness.itemReviewStatus,
      artworkReviewStatus: readiness.artworkReviewStatus,
      costReviewStatus: readiness.costReviewStatus,
      attentionReviewStatus: readiness.attentionReviewStatus,
      providerPushProgress: readiness.providerPushProgress,
      providerPushState: readiness.providerPushState,
      manualReleaseRequired: readiness.manualReleaseRequired,
      checkedAt: checkedAt.toISOString(),
    };

    await prisma.$transaction(async (tx) => {
      await tx.merchizeFulfillmentOrder.update({
        where: { id: order.id },
        data: {
          syncStatus,
          productionGateStatus,
          addressReviewStatus: readiness.addressReviewStatus,
          itemReviewStatus: readiness.itemReviewStatus,
          artworkReviewStatus: readiness.artworkReviewStatus,
          costReviewStatus: readiness.costReviewStatus,
          attentionReviewStatus: readiness.attentionReviewStatus,
          providerPushProgress: readiness.providerPushProgress,
          manualReleaseRequired: readiness.manualReleaseRequired,
          providerPaidAt: readiness.providerPaidAt,
          lastReadinessCheckAt: checkedAt,
          lastAddressCheckAt: checkedAt,
          ...(readiness.costReviewStatus !== 'provider_error' ? {
            lastCostCheckAt: checkedAt,
            merchizeFulfillmentCostPayload: toOptionalPrismaJson(fulfillmentInvoice),
          } : {}),
          merchizeInDepthOrderDetailPayload: toOptionalPrismaJson(detail),
          merchizeAddressSuggestionPayload: toOptionalPrismaJson(addressSuggestion),
          merchizeUnfulfilledItemsPayload: toOptionalPrismaJson(unfulfilledItems),
          merchizeRequireAttentionPayload: toOptionalPrismaJson(requireAttention),
          merchizeSendToFulfillmentPayload: toOptionalPrismaJson(sendToFulfillment),
          merchizeProductionReadinessPayload: toPrismaJson(readinessSummary),
          lastSyncErrorCode: readiness.primaryBlocker?.code ?? null,
          lastSyncErrorMessage: readiness.primaryBlocker?.message ?? null,
        },
      });

      await tx.merchizeFulfillmentSyncAttempt.update({
        where: { id: attempt.id },
        data: {
          status: readiness.ready
            ? MERCHIZE_FULFILLMENT_SYNC_ATTEMPT_STATUS.SUCCEEDED
            : MERCHIZE_FULFILLMENT_SYNC_ATTEMPT_STATUS.SKIPPED,
          errorCode: readiness.primaryBlocker?.code ?? null,
          errorMessage: readiness.primaryBlocker?.message ?? null,
          responseSummary: summarizeProviderResponse({
            success: readiness.ready,
            status: readiness.status,
            message: readiness.primaryBlocker?.message ?? (push.state === 'pushed'
              ? 'Merchize reports release. Independent verification is required.'
              : 'Production readiness passed.'),
            data: readinessSummary,
          }),
          finishedAt: checkedAt,
        },
      });
    });

    await refreshPaidOrderRecoveryProjectionSafely(orderToken);
    return {
      ok: true,
      orderToken,
      merchizeOrderId: order.merchizeOrderId,
      pushAcknowledgedAt: order.pushAcknowledgedAt,
      pushVerifiedAt: order.pushVerifiedAt,
      hasUnconfirmedPush: requiresVerification,
      providerAddressUpdatedAt: order.providerAddressUpdatedAt,
      readiness,
    };
  } catch (error) {
    const readinessError = getError(error);
    const failedAt = new Date();

    await prisma.$transaction(async (tx) => {
      await tx.merchizeFulfillmentOrder.update({
        where: { id: order.id },
        data: {
          syncStatus: providerReleaseAlreadyVerified
            ? MERCHIZE_FULFILLMENT_SYNC_STATUS.PUSH_VERIFIED
            : hasUnconfirmedPush
              ? MERCHIZE_FULFILLMENT_SYNC_STATUS.PUSH_VERIFICATION_PENDING
              : MERCHIZE_FULFILLMENT_SYNC_STATUS.READINESS_BLOCKED,
          productionGateStatus: providerReleaseAlreadyVerified
            ? MERCHIZE_FULFILLMENT_PRODUCTION_GATE_STATUS.PUSH_VERIFIED
            : hasUnconfirmedPush
              ? MERCHIZE_FULFILLMENT_PRODUCTION_GATE_STATUS.PUSH_VERIFICATION_PENDING
              : MERCHIZE_FULFILLMENT_PRODUCTION_GATE_STATUS.BLOCKED,
          lastReadinessCheckAt: failedAt,
          lastSyncErrorCode: readinessError.code,
          lastSyncErrorMessage: readinessError.message,
        },
      });
      await tx.merchizeFulfillmentSyncAttempt.update({
        where: { id: attempt.id },
        data: {
          status: MERCHIZE_FULFILLMENT_SYNC_ATTEMPT_STATUS.FAILED,
          errorCode: readinessError.code,
          errorMessage: readinessError.message,
          responseSummary: summarizeProviderResponse(readinessError.responseSummary),
          finishedAt: failedAt,
        },
      });
    });

    await refreshPaidOrderRecoveryProjectionSafely(orderToken);
    return {
      ok: false,
      orderToken,
      errorCode: readinessError.code,
      errorMessage: readinessError.message,
      retryable: readinessError.retryable,
    };
  }
}
