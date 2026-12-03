import 'server-only';

import { randomUUID } from 'crypto';

import {
  savePaymentDataToBackend,
  type PaymentSavingActionProps,
} from '@/actions/shop/paypal/processAndUploadCompletedTx/savePaymentDataToBackend';
import {
  savePaymentReceiptToCloud,
  type PaymentReceiptProps,
} from '@/actions/shop/paypal/processAndUploadCompletedTx/savePaymentReceiptToCloud';
import {
  FulfillmentPayloadValidationError,
  sendMerchizeFulfillmentOrder,
} from '@/lib/paypal/txLedger/sendMerchizeFulfillmentOrder';
import { registerAcceptedMerchizeFulfillmentProcess } from '@/lib/merchizeFulfillmentOps/registerAcceptedMerchizeFulfillmentProcess';
import {
  recordMerchizeFulfillmentPushDisabledByConfig,
  MerchizeFulfillmentPushError,
  pushMerchizeFulfillmentOrderToProduction,
  type MerchizePushRequestOutcome,
} from '@/lib/merchizeFulfillmentOps/pushMerchizeFulfillmentOrderToProduction';
import { isMerchizeFulfillmentPushEnabled } from '@/lib/merchizeFulfillmentOps/pushPolicy';
import { isLocalFirstPushLedgerCandidate, localFirstPushCostLimit } from '@/lib/merchizeFulfillmentOps/localFirstPushReview';
import { CODEX_CHRISTI_FULFILLMENT_IDENTIFIER } from '@/lib/merchizeFulfillmentOps/fulfillmentIdentifier';
import { syncMerchizeFulfillmentOrder } from '@/lib/merchizeFulfillmentOps/syncMerchizeFulfillmentOrder';
import { MERCHIZE_FULFILLMENT_CANCELED_CODE } from '@/lib/merchizeFulfillmentOps/status';
import {
  isMerchizeLookupPendingProviderProcessingError,
  MERCHIZE_LOOKUP_PENDING_PROVIDER_PROCESSING_ERROR_CODE,
} from '@/lib/merchizeFulfillmentOps/lookupPending';
import { syncMerchizeFulfillmentOperationalSnapshots } from '@/lib/merchizeFulfillmentOps/syncMerchizeFulfillmentOperationalSnapshots';
import { runMerchizeProductionReadinessChecks } from '@/lib/merchizeFulfillmentOps/runMerchizeProductionReadinessChecks';
import { hasExhaustedReleaseReadRetries, type ReleaseReadPhase } from '@/lib/merchizeFulfillmentOps/releaseRetryBudget';
import { verifyMerchizeFulfillmentPush } from '@/lib/merchizeFulfillmentOps/verifyMerchizeFulfillmentPush';
import { extractMerchizeExternalOrderNumberFromDjangoProcessResponse } from '@/lib/merchizeFulfillmentOps/merchizeMapper';
import { getMerchizeBuyerAddressExpectationFromLedger } from '@/lib/merchizeFulfillmentOps/addressCorrectionVerification';
import { applyMerchizeFulfillmentAddressCorrection } from '@/lib/merchizeFulfillmentOps/applyMerchizeFulfillmentAddressCorrection';
import {
  classifyBuyerCorrectionFlag,
  CUSTOMER_ADDRESS_CORRECTION_ACTOR,
  CUSTOMER_ADDRESS_CORRECTION_REQUESTED,
  CUSTOMER_ADDRESS_CORRECTION_REVIEW,
} from '@/lib/shop/checkout/customerAddressCorrection';
import {
  enqueueAdminFulfillmentPushVerifiedNotification,
  enqueueAdminRecoveryNotification,
  ADMIN_NOTIFICATION_SEVERITY,
  sendPendingAdminRecoveryNotificationsForOrder,
} from '@/lib/paypal/txLedger/adminNotificationOutbox';
import {
  enqueueCustomerAddressCorrectionNotification,
  enqueueCustomerFulfillmentMilestoneNotification,
  enqueueCustomerFulfillmentPushVerifiedNotification,
  trySendQueuedUrgentCustomerNotification,
} from '@/lib/paypal/txLedger/customerNotificationOutbox';
import { isAcceptedDjangoFulfillmentProcessResponse } from '@/lib/paypal/txLedger/fulfillmentProcessResponse';
import { PAYPAL_LEDGER_STATUS } from '@/lib/paypal/txLedger/status';
import { getPayPalCaptureCompletion } from '@/lib/paypal/txLedger/captureCompletion';
import { getConfiguredPayPalPaymentMode } from '@/lib/paypal/ledgerWebhookConfig';
import { isPayPalLedgerModeAllowed, payPalLedgerModeWhere } from './processingPolicy';
import { reconcileCanonicalPayPalPaymentChain } from '@/lib/paypal/txLedger/canonicalPaymentReconciliation';
import { refreshPaidOrderRecoveryProjectionSafely } from '@/lib/paypal/txLedger/paidOrderRecoveryProjection';
import { getMerchizeFulfillmentRetryEligibility } from '@/lib/paypal/txLedger/fulfillmentRetryPolicy';
import { paypalTxLedger } from '@/lib/prisma/shop/paypal/paypalTxLedger';
import { assertShopOpsMutationAllowed } from '@/lib/prisma/shop/shopOpsDataTarget';
import { encryptForPostProcessingServerAction } from '@/lib/utils/shop/checkout/serverPostProcessingCrypto';
import { opaqueReceiptFile } from '@/lib/shop/orderHistory/receiptReference';
import {
  ProcessingLeaseLostError,
  requireProcessingLease,
  startProcessingLease,
} from './processingLease';
import type { CartVariant } from '@/stores/shop_stores/cartStore';
import { DjangoOrderError, djangoOrderFailure } from './djangoOrderContract';
import { getDjangoHandoffReview, runDjangoHandoff } from './djangoHandoff';

const POST_PROCESSING_LEASE_MS = 5 * 60_000;

type RunPaidFulfillmentProcessingOptions = {
  overrideMerchizeFulfillmentPushDisabled?: boolean;
  allowStaleMerchizeOrderManualRelease?: boolean;
  localFirstPushEstimateUsd?: number;
  executionScope?: 'full_post_payment' | 'merchize_fulfillment_only';
  localProductionMasterConfirmed?: boolean;
  triggerDetail?: string;
  triggerSource?:
    'capture_route' | 'manual_admin' | 'payment_reconciliation' | 'recovery_scanner' | 'webhook';
};

export type PaidFulfillmentProcessingStage =
  | 'capture_validation'
  | 'completion'
  | 'django_fulfillment_handoff'
  | 'django_payment_save'
  | 'ledger_validation'
  | 'merchize_order_registration'
  | 'merchize_order_sync'
  | 'merchize_production_push'
  | 'merchize_push_verification'
  | 'merchize_readiness'
  | 'receipt_generation';

const PROCESSING_STAGE_DETAILS: Record<
  PaidFulfillmentProcessingStage,
  { code: string; label: string }
> = {
  capture_validation: {
    code: 'PAYPAL_CAPTURE_VALIDATION_FAILED',
    label: 'PayPal capture validation failed',
  },
  completion: {
    code: 'FULFILLMENT_COMPLETION_PERSISTENCE_FAILED',
    label: 'Fulfillment completion persistence failed',
  },
  django_fulfillment_handoff: {
    code: 'DJANGO_FULFILLMENT_HANDOFF_FAILED',
    label: 'Django fulfillment handoff failed',
  },
  django_payment_save: {
    code: 'DJANGO_PAYMENT_SAVE_FAILED',
    label: 'Django payment save failed',
  },
  ledger_validation: {
    code: 'PAID_LEDGER_VALIDATION_FAILED',
    label: 'Paid ledger validation failed',
  },
  merchize_order_registration: {
    code: 'MERCHIZE_ORDER_REGISTRATION_FAILED',
    label: 'Merchize Ops registration failed',
  },
  merchize_order_sync: {
    code: 'MERCHIZE_ORDER_SYNC_FAILED',
    label: 'Merchize order synchronization failed',
  },
  merchize_production_push: {
    code: 'MERCHIZE_PUSH_FAILED',
    label: 'Merchize production push failed',
  },
  merchize_push_verification: {
    code: 'MERCHIZE_PUSH_VERIFICATION_FAILED',
    label: 'Merchize push verification failed',
  },
  merchize_readiness: {
    code: 'MERCHIZE_READINESS_CHECK_FAILED',
    label: 'Merchize readiness check failed',
  },
  receipt_generation: {
    code: 'PAYMENT_RECEIPT_GENERATION_FAILED',
    label: 'Payment receipt generation failed',
  },
};

export class PaidFulfillmentProcessingError extends Error {
  readonly code: string;
  readonly stage: PaidFulfillmentProcessingStage;

  constructor({
    code,
    message,
    stage,
  }: {
    code: string;
    message: string;
    stage: PaidFulfillmentProcessingStage;
  }) {
    super(message);
    this.name = 'PaidFulfillmentProcessingError';
    this.code = code;
    this.stage = stage;
  }
}

function toPaidFulfillmentProcessingError(error: unknown, stage: PaidFulfillmentProcessingStage) {
  if (error instanceof PaidFulfillmentProcessingError) return error;

  const detail = PROCESSING_STAGE_DETAILS[stage];
  const providerMessage = error instanceof Error ? error.message : String(error);
  return new PaidFulfillmentProcessingError({
    code: error instanceof DjangoOrderError ? error.failure.code : detail.code,
    message: `${detail.label}: ${providerMessage}`,
    stage,
  });
}

function buildPaymentReceiptPayload(args: PaymentReceiptProps) {
  return encryptForPostProcessingServerAction(JSON.stringify(args), 'receipt');
}

function buildPaymentSavePayload(args: PaymentSavingActionProps) {
  try {
    return encryptForPostProcessingServerAction(JSON.stringify(args), 'payment-save');
  } catch (error) {
    throw new DjangoOrderError(djangoOrderFailure(error, 'not_sent'));
  }
}

function toLedgerJson(value: unknown) {
  return JSON.parse(JSON.stringify(value ?? null));
}

async function clearLock(orderToken: string, lockId: string) {
  const result = await paypalTxLedger.paypalIntent.updateMany({
    where: { orderToken, postProcessingLockId: lockId },
    data: {
      postProcessingLockId: null,
      postProcessingLockedAt: null,
      postProcessingLockExpiresAt: null,
    },
  });

  if (result.count > 0) await refreshPaidOrderRecoveryProjectionSafely(orderToken);
}

async function updateLockedRow<T>(
  orderToken: string,
  lockId: string,
  data: Parameters<typeof paypalTxLedger.paypalIntent.updateMany>[0]['data'],
  enqueue?: (tx: Pick<typeof paypalTxLedger, 'customerNotificationOutbox'>) => Promise<T>,
) {
  async function save(db: Pick<typeof paypalTxLedger, 'paypalIntent'>) {
    requireProcessingLease(await db.paypalIntent.updateMany({
      where: {
        orderToken,
        postProcessingLockId: lockId,
        postProcessingLockExpiresAt: { gt: new Date() },
      },
      data,
    }));
  }
  const queued = enqueue
    ? await paypalTxLedger.$transaction(async (tx) => {
        await save(tx);
        return enqueue(tx);
      })
    : await save(paypalTxLedger);
  await refreshPaidOrderRecoveryProjectionSafely(orderToken);
  return queued;
}

export async function reservePaidOrderReceiptFile(
  orderToken: string,
  lockId: string,
  currentFile: string | null,
) {
  const receiptFile = opaqueReceiptFile(currentFile) ? currentFile : `receipt-${randomUUID()}`;
  // Keep the same object key even if the upload succeeds but the ledger update does not.
  requireProcessingLease(await paypalTxLedger.paypalIntent.updateMany({
    where: {
      orderToken,
      postProcessingLockId: lockId,
      postProcessingLockExpiresAt: { gt: new Date() },
    },
    data: { receiptFile },
  }));
  return receiptFile;
}

async function markFulfillmentFailedAndNotify(args: {
  orderToken: string;
  lockId: string;
  row: {
    paypalOrderId: string | null;
    customerName: string;
    customerEmail: string;
    receiptLink: string | null;
  };
  errorCode: string;
  errorMessage: string;
  issueSummary?: string[];
  requestPayload?: unknown;
  responsePayload?: unknown;
  merchizeFulfillmentProcessingId?: string | null;
  merchizeProviderOrderId?: string | null;
  merchizeProviderOrderCode?: string | null;
}) {
  await paypalTxLedger.$transaction(async (tx) => {
    const updated = await tx.paypalIntent.updateMany({
      where: {
        orderToken: args.orderToken,
        postProcessingLockId: args.lockId,
        postProcessingLockExpiresAt: { gt: new Date() },
      },
      data: {
        status: PAYPAL_LEDGER_STATUS.FULFILLMENT_FAILED,
        lastErrorCode: args.errorCode,
        lastErrorMessage: args.errorMessage,
        merchizeFulfillmentRequestPayload:
          args.requestPayload === undefined ? undefined : toLedgerJson(args.requestPayload),
        merchizeFulfillmentResponsePayload:
          args.responsePayload === undefined ? undefined : toLedgerJson(args.responsePayload),
        merchizeFulfillmentProcessingId: args.merchizeFulfillmentProcessingId ?? undefined,
        merchizeProviderOrderId: args.merchizeProviderOrderId ?? undefined,
        merchizeProviderOrderCode: args.merchizeProviderOrderCode ?? undefined,
        postProcessingLockId: null,
        postProcessingLockedAt: null,
        postProcessingLockExpiresAt: null,
      } as Parameters<typeof paypalTxLedger.paypalIntent.updateMany>[0]['data'],
    });

    requireProcessingLease(updated);
    await enqueueAdminRecoveryNotification({
      db: tx,
      orderToken: args.orderToken,
      paypalOrderId: args.row.paypalOrderId,
      customerName: args.row.customerName,
      customerEmail: args.row.customerEmail,
      ledgerStatus: PAYPAL_LEDGER_STATUS.FULFILLMENT_FAILED,
      errorCode: args.errorCode,
      errorMessage: args.errorMessage,
      issueSummary: args.issueSummary ?? [args.errorMessage],
      receiptLink: args.row.receiptLink,
    });
  });
  await refreshPaidOrderRecoveryProjectionSafely(args.orderToken);

  await sendPendingAdminRecoveryNotificationsForOrder(args.orderToken).catch(
    (notificationError) => {
      console.error('[AdminNotificationOutbox] failed to send fulfillment failed alert', {
        orderToken: args.orderToken,
        error:
          notificationError instanceof Error
            ? notificationError.message
            : String(notificationError),
      });
    },
  );
}

async function markFulfillmentAttentionRequiredAndNotify(args: {
  orderToken: string;
  lockId: string;
  row: {
    paypalOrderId: string | null;
    customerName: string;
    customerEmail: string;
    receiptLink: string | null;
  };
  errorCode: string;
  errorMessage: string;
  notifyBuyerToCorrectAddress?: boolean;
  issueSummary?: string[];
  requestPayload?: unknown;
  responsePayload?: unknown;
  merchizeFulfillmentProcessingId?: string | null;
  merchizeProviderOrderId?: string | null;
  merchizeProviderOrderCode?: string | null;
}) {
  const queued = await paypalTxLedger.$transaction(async (tx) => {
    const updated = await tx.paypalIntent.updateMany({
      where: {
        orderToken: args.orderToken,
        postProcessingLockId: args.lockId,
        postProcessingLockExpiresAt: { gt: new Date() },
      },
      data: {
        status: PAYPAL_LEDGER_STATUS.FULFILLMENT_ATTENTION_REQUIRED,
        lastErrorCode: args.errorCode,
        lastErrorMessage: args.errorMessage,
        merchizeFulfillmentRequestPayload:
          args.requestPayload === undefined ? undefined : toLedgerJson(args.requestPayload),
        merchizeFulfillmentResponsePayload:
          args.responsePayload === undefined ? undefined : toLedgerJson(args.responsePayload),
        merchizeFulfillmentProcessingId: args.merchizeFulfillmentProcessingId ?? undefined,
        merchizeProviderOrderId: args.merchizeProviderOrderId ?? undefined,
        merchizeProviderOrderCode: args.merchizeProviderOrderCode ?? undefined,
        postProcessingLockId: null,
        postProcessingLockedAt: null,
        postProcessingLockExpiresAt: null,
      } as Parameters<typeof paypalTxLedger.paypalIntent.updateMany>[0]['data'],
    });

    requireProcessingLease(updated);
    await enqueueAdminRecoveryNotification({
      db: tx,
      orderToken: args.orderToken,
      paypalOrderId: args.row.paypalOrderId,
      customerName: args.row.customerName,
      customerEmail: args.row.customerEmail,
      ledgerStatus: PAYPAL_LEDGER_STATUS.FULFILLMENT_ATTENTION_REQUIRED,
      errorCode: args.errorCode,
      errorMessage: args.errorMessage,
      issueSummary: args.issueSummary ?? [args.errorMessage],
      receiptLink: args.row.receiptLink,
      severity: ADMIN_NOTIFICATION_SEVERITY.WARNING,
    });
    if (args.notifyBuyerToCorrectAddress) {
      return enqueueCustomerAddressCorrectionNotification({
        db: tx,
        orderToken: args.orderToken,
        paypalOrderId: args.row.paypalOrderId,
        customerName: args.row.customerName,
        customerEmail: args.row.customerEmail,
      });
    }
  });
  const sendAddressNotice = trySendQueuedUrgentCustomerNotification(queued);
  try {
    await refreshPaidOrderRecoveryProjectionSafely(args.orderToken);

    await sendPendingAdminRecoveryNotificationsForOrder(args.orderToken).catch(
      (notificationError) => {
        console.error('[AdminNotificationOutbox] failed to send fulfillment attention alert', {
          orderToken: args.orderToken,
          error:
            notificationError instanceof Error
              ? notificationError.message
              : String(notificationError),
        });
      },
    );
  } finally {
    await sendAddressNotice;
  }
}

async function markFulfillmentLookupPendingForAutomaticRetry(args: {
  orderToken: string;
  lockId: string;
  requestPayload?: unknown;
  responsePayload?: unknown;
  merchizeFulfillmentProcessingId?: string | null;
  merchizeProviderOrderId?: string | null;
  merchizeProviderOrderCode?: string | null;
}) {
  await updateLockedRow(args.orderToken, args.lockId, {
    status: PAYPAL_LEDGER_STATUS.PAYMENT_SAVED,
    lastErrorCode: MERCHIZE_LOOKUP_PENDING_PROVIDER_PROCESSING_ERROR_CODE,
    lastErrorMessage: null,
    merchizeFulfillmentRequestPayload:
      args.requestPayload === undefined ? undefined : toLedgerJson(args.requestPayload),
    merchizeFulfillmentResponsePayload:
      args.responsePayload === undefined ? undefined : toLedgerJson(args.responsePayload),
    merchizeFulfillmentProcessingId: args.merchizeFulfillmentProcessingId ?? undefined,
    merchizeProviderOrderId: args.merchizeProviderOrderId ?? undefined,
    merchizeProviderOrderCode: args.merchizeProviderOrderCode ?? undefined,
    postProcessingLockId: null,
    postProcessingLockedAt: null,
    postProcessingLockExpiresAt: null,
  } as Parameters<typeof paypalTxLedger.paypalIntent.updateMany>[0]['data']);

  console.info('[merchize.fulfillment_ops.lookup_pending_for_retry]', {
    orderToken: args.orderToken,
    errorCode: MERCHIZE_LOOKUP_PENDING_PROVIDER_PROCESSING_ERROR_CODE,
  });
}

async function markFulfillmentProviderPendingForAutomaticRetry(args: {
  orderToken: string;
  lockId: string;
  errorCode: string;
  requestPayload?: unknown;
  responsePayload?: unknown;
  merchizeFulfillmentProcessingId?: string | null;
  merchizeProviderOrderId?: string | null;
  merchizeProviderOrderCode?: string | null;
}) {
  await updateLockedRow(args.orderToken, args.lockId, {
    status: PAYPAL_LEDGER_STATUS.PAYMENT_SAVED,
    lastErrorCode: args.errorCode,
    lastErrorMessage: null,
    merchizeFulfillmentRequestPayload:
      args.requestPayload === undefined ? undefined : toLedgerJson(args.requestPayload),
    merchizeFulfillmentResponsePayload:
      args.responsePayload === undefined ? undefined : toLedgerJson(args.responsePayload),
    merchizeFulfillmentProcessingId: args.merchizeFulfillmentProcessingId ?? undefined,
    merchizeProviderOrderId: args.merchizeProviderOrderId ?? undefined,
    merchizeProviderOrderCode: args.merchizeProviderOrderCode ?? undefined,
    postProcessingLockId: null,
    postProcessingLockedAt: null,
    postProcessingLockExpiresAt: null,
  } as Parameters<typeof paypalTxLedger.paypalIntent.updateMany>[0]['data']);

  console.info('[merchize.fulfillment_ops.provider_state_pending_for_retry]', {
    orderToken: args.orderToken,
    errorCode: args.errorCode,
  });
}

async function notifyFulfillmentPushVerified(args: {
  orderToken: string;
  row: {
    paypalOrderId: string | null;
    customerName: string;
    customerEmail: string;
    receiptLink: string | null;
  };
  merchizeExternalOrderNumber?: string | null;
  merchizeOrderId?: string | null;
  merchizeOrderCode?: string | null;
}) {
  await enqueueAdminFulfillmentPushVerifiedNotification({
    orderToken: args.orderToken,
    paypalOrderId: args.row.paypalOrderId,
    customerName: args.row.customerName,
    customerEmail: args.row.customerEmail,
    receiptLink: args.row.receiptLink,
    merchizeExternalOrderNumber: args.merchizeExternalOrderNumber,
    merchizeOrderId: args.merchizeOrderId,
    merchizeOrderCode: args.merchizeOrderCode,
  }).catch((notificationError) => {
    console.error('[AdminNotificationOutbox] failed to enqueue fulfillment success alert', {
      orderToken: args.orderToken,
      error:
        notificationError instanceof Error ? notificationError.message : String(notificationError),
    });
  });

  await sendPendingAdminRecoveryNotificationsForOrder(args.orderToken).catch((notificationError) => {
    console.error('[AdminNotificationOutbox] failed to send fulfillment success alert', {
      orderToken: args.orderToken,
      error:
        notificationError instanceof Error ? notificationError.message : String(notificationError),
    });
  });
}

export async function runPaidFulfillmentProcessing(
  orderToken: string,
  options: RunPaidFulfillmentProcessingOptions = {},
) {
  assertShopOpsMutationAllowed({
    localProductionMasterConfirmed: options.localProductionMasterConfirmed === true,
  });

  const paymentMode = getConfiguredPayPalPaymentMode();
  const now = new Date();
  const lockId = randomUUID();
  const leaseExpiresAt = new Date(now.getTime() + POST_PROCESSING_LEASE_MS);

  // The lease prevents overlapping webhook retries from running the same side effects twice.
  const lease = await paypalTxLedger.paypalIntent.updateMany({
    where: {
      orderToken,
      processingCompletedAt: null,
      AND: [payPalLedgerModeWhere(paymentMode)],
      OR: [{ postProcessingLockExpiresAt: null }, { postProcessingLockExpiresAt: { lt: now } }],
    },
    data: {
      postProcessingLockId: lockId,
      postProcessingLockedAt: now,
      postProcessingLockExpiresAt: leaseExpiresAt,
      processingTriggerDetail: options.triggerDetail ?? null,
      processingTriggerSource: options.triggerSource ?? null,
      processingTriggeredAt: now,
    },
  });

  if (lease.count === 0) {
    if (options.triggerSource === 'manual_admin') {
      const row = await paypalTxLedger.paypalIntent.findUnique({
        where: { orderToken },
        select: { paypalPaymentMode: true },
      });
      if (row && !isPayPalLedgerModeAllowed(row.paypalPaymentMode, paymentMode)) {
        throw new PaidFulfillmentProcessingError({
          code: 'PAYPAL_PAYMENT_MODE_MISMATCH',
          message: 'This order was not verified for the active PayPal payment mode.',
          stage: 'ledger_validation',
        });
      }
    }
    return;
  }

  const row = await paypalTxLedger.paypalIntent.findUnique({ where: { orderToken } });
  if (!row) {
    throw new Error('Ledger row not found');
  }

  if (row.postProcessingLockId !== lockId) return;

  if (
    !isPayPalLedgerModeAllowed(row.paypalPaymentMode, paymentMode) ||
    row.processingCompletedAt ||
    row.status === PAYPAL_LEDGER_STATUS.COMPLETED
  ) {
    await clearLock(orderToken, lockId);
    return;
  }

  let activeStage: PaidFulfillmentProcessingStage = 'ledger_validation';
  let sendOrderReceivedNotice: Promise<void> | undefined;
  const processingLease = startProcessingLease(async () => {
    const now = new Date();
    const renewed = await paypalTxLedger.paypalIntent.updateMany({
      where: { orderToken, postProcessingLockId: lockId, postProcessingLockExpiresAt: { gt: now } },
      data: { postProcessingLockExpiresAt: new Date(now.getTime() + POST_PROCESSING_LEASE_MS) },
    });
    return renewed.count === 1;
  });

  try {
    await processingLease.assertOwned();
    const authData = row.authorizePayload as PaymentReceiptProps['authData'] | null;
    const finalCapturedOrder = row.capturePayload as
      PaymentSavingActionProps['finalCapturedOrder'] | null;

    if (!authData || !finalCapturedOrder) {
      throw new Error('Missing authorize/capture payload in ledger');
    }

    activeStage = 'capture_validation';
    const captureCompletion = getPayPalCaptureCompletion(finalCapturedOrder);
    if (!captureCompletion.ok) {
      await updateLockedRow(orderToken, lockId, {
        status:
          captureCompletion.status === 'PENDING'
            ? PAYPAL_LEDGER_STATUS.PENDING
            : PAYPAL_LEDGER_STATUS.ERROR,
        lastErrorCode: 'CAPTURE_NOT_COMPLETED',
        lastErrorMessage: captureCompletion.reason,
        postProcessingLockId: null,
        postProcessingLockedAt: null,
        postProcessingLockExpiresAt: null,
      });
      throw new Error(captureCompletion.reason);
    }

    // Final defense shared by capture-route, webhook, scanner, reconciliation, and admin triggers.
    // New rows must have an intact envelope and an exact captured amount/currency; all-null rows
    // remain on the legacy path. This runs before either full or fulfillment-only side effects.
    const canonicalPayment = reconcileCanonicalPayPalPaymentChain(
      row,
      authData,
      finalCapturedOrder,
    );
    if (!canonicalPayment.ok) {
      throw new PaidFulfillmentProcessingError({
        code: canonicalPayment.reconciliation.errorCode,
        message: canonicalPayment.reconciliation.reason,
        stage: 'capture_validation',
      });
    }
    const canonicalOrderSnapshot = canonicalPayment.snapshot;
    const djangoReview = getDjangoHandoffReview(row);
    if (djangoReview) {
      activeStage =
        djangoReview.operation === 'payment_save'
          ? 'django_payment_save'
          : 'django_fulfillment_handoff';
      throw new DjangoOrderError({ ...djangoReview, outcome: 'uncertain' });
    }

    const applyingBuyerCorrection = row.lastErrorCode === CUSTOMER_ADDRESS_CORRECTION_REQUESTED;
    if (row.lastErrorCode === CUSTOMER_ADDRESS_CORRECTION_REVIEW) return;
    if (options.executionScope === 'merchize_fulfillment_only' || applyingBuyerCorrection ||
      row.fulfillmentAddressOverriddenBy === CUSTOMER_ADDRESS_CORRECTION_ACTOR) {
      const acceptedDjangoHandoff = isAcceptedDjangoFulfillmentProcessResponse(
        row.merchizeFulfillmentResponsePayload,
      );
      const merchizeExternalOrderNumber = acceptedDjangoHandoff
        ? extractMerchizeExternalOrderNumberFromDjangoProcessResponse(
            row.merchizeFulfillmentResponsePayload, row.djangoOrderIntentOrderId,
          )
        : null;
      const eligibility = getMerchizeFulfillmentRetryEligibility({
        captureComplete: captureCompletion.ok,
        hasAcceptedDjangoFulfillmentHandoff: acceptedDjangoHandoff,
        hasDjangoPaymentSaveCustomId: Boolean(row.djangoPaymentSaveCustomId),
        hasMerchizeExternalOrderNumber: Boolean(merchizeExternalOrderNumber),
        hasPersistedReceipt: Boolean(row.receiptLink && row.receiptFile),
      });

      if (!eligibility.eligible) {
        throw new PaidFulfillmentProcessingError({
          code: eligibility.code,
          message: eligibility.message,
          stage:
            eligibility.missingCheckpoint === 'receipt'
              ? 'receipt_generation'
              : eligibility.missingCheckpoint === 'django_payment_save'
                ? 'django_payment_save'
                : eligibility.missingCheckpoint === 'capture'
                  ? 'capture_validation'
                  : 'django_fulfillment_handoff',
        });
      }
    }

    const customer = {
      name: row.customerName,
      email: row.customerEmail,
    };
    const ORD_string = row.djangoOrderIntentOrderId ?? row.orderToken;

    if (!row.receiptLink || !row.receiptFile) {
      activeStage = 'receipt_generation';
      await processingLease.assertOwned();
      const receiptFileName = await reservePaidOrderReceiptFile(orderToken, lockId, row.receiptFile);
      const receiptRes = await savePaymentReceiptToCloud(
        buildPaymentReceiptPayload({
          orderToken: row.orderToken,
          receiptFileName,
          authData,
          captureData: finalCapturedOrder,
          cart: canonicalOrderSnapshot ? undefined : (row.cartSnapshot as CartVariant[]),
          canonicalOrderSnapshot,
          customer,
          ORD_string,
          shippingAddressOverride:
            (row.fulfillmentAddressOverride as PaymentReceiptProps['shippingAddressOverride']) ??
            null,
        }),
      );
      await processingLease.assertOwned();

      if (!receiptRes.success) throw new Error(receiptRes.message);

      await updateLockedRow(orderToken, lockId, {
        status: PAYPAL_LEDGER_STATUS.RECEIPT_UPLOADED,
        receiptLink: receiptRes.pdfReceiptLink,
        lastErrorCode: null,
        lastErrorMessage: null,
      });

      row.receiptLink = receiptRes.pdfReceiptLink;
      row.receiptFile = receiptFileName;
    }

    if (!row.djangoPaymentSaveCustomId) {
      activeStage = 'django_payment_save';
      await processingLease.assertOwned();
      await runDjangoHandoff({
        operation: 'payment_save',
        previousEvidence: row.djangoPaymentSaveResponsePayload,
        lastErrorCode: row.lastErrorCode,
        persistEvidence: async (evidence) => {
          await updateLockedRow(orderToken, lockId, {
            djangoPaymentSaveResponsePayload: toLedgerJson(evidence),
          });
          row.djangoPaymentSaveResponsePayload = toLedgerJson(evidence);
        },
        send: async () => {
          const paymentSave = await savePaymentDataToBackend(
            buildPaymentSavePayload({
              authData,
              capturedOrder: finalCapturedOrder,
              finalCapturedOrder,
              capturedOrderPaypalID: finalCapturedOrder.id ?? row.paypalOrderId ?? row.orderToken,
              customer,
              delivery_address:
                row.shippingSnapshot as PaymentSavingActionProps['delivery_address'],
              userId: row.userId,
              djangoOrderIntentUuid: row.djangoOrderIntentUuid,
              ORD_string,
              country_iso2: row.countryIso2 ?? 'US',
              pdfReceiptLink: row.receiptLink ?? '',
              receiptFileName: row.receiptFile ?? '',
              canonicalOrderSnapshot,
            }),
          );
          if (!paymentSave.ok) throw new DjangoOrderError(paymentSave.error);
          return paymentSave;
        },
        response: (paymentSave) => paymentSave,
        commit: async (paymentSave, evidence) => {
          const djangoPaymentSaveCustomId = paymentSave.data.custom_id;
          await updateLockedRow(orderToken, lockId, {
            status: PAYPAL_LEDGER_STATUS.PAYMENT_SAVED,
            djangoPaymentSaveCustomId,
            djangoPaymentSaveResponsePayload: toLedgerJson(evidence),
            lastErrorCode: null,
            lastErrorMessage: null,
          });
          row.djangoPaymentSaveCustomId = djangoPaymentSaveCustomId;
          row.djangoPaymentSaveResponsePayload = toLedgerJson(evidence);
        },
      });
    }
    if (!row.djangoPaymentSaveCustomId) {
      activeStage = 'django_payment_save';
      throw new Error('Missing Django payment save custom_id before fulfillment push');
    }
    const djangoPaymentSaveCustomId = row.djangoPaymentSaveCustomId;

    const fulfillmentAddress =
      (row.fulfillmentAddressOverride as PaymentSavingActionProps['delivery_address'] | null) ??
      (row.shippingSnapshot as PaymentSavingActionProps['delivery_address']);
    let fulfillmentRequestPayload: unknown = row.merchizeFulfillmentRequestPayload;
    let fulfillmentResponsePayload: unknown = row.merchizeFulfillmentResponsePayload;
    let merchizeFulfillmentProcessingId = row.merchizeFulfillmentProcessingId;
    let merchizeProviderOrderId = row.merchizeProviderOrderId;
    let merchizeProviderOrderCode = row.merchizeProviderOrderCode;
    let merchizeProviderStatus: string | null = null;
    let merchizeExternalOrderNumber = isAcceptedDjangoFulfillmentProcessResponse(
      row.merchizeFulfillmentResponsePayload,
    )
      ? extractMerchizeExternalOrderNumberFromDjangoProcessResponse(
          row.merchizeFulfillmentResponsePayload,
          row.djangoOrderIntentOrderId,
        )
      : null;

    if (applyingBuyerCorrection) {
      activeStage = 'merchize_readiness';
      const address = getMerchizeBuyerAddressExpectationFromLedger(row.fulfillmentAddressOverride);
      const originalAddress = getMerchizeBuyerAddressExpectationFromLedger(row.shippingSnapshot);
      const correction = address?.country_code === 'US' && address.state && originalAddress?.country_code === 'US' && merchizeExternalOrderNumber &&
        row.fulfillmentAddressOverriddenBy === CUSTOMER_ADDRESS_CORRECTION_ACTOR
        ? await applyMerchizeFulfillmentAddressCorrection({
            orderToken,
            customerName: row.customerName,
            address: {
              line1: address.address,
              line2: address.address2,
              city: address.city,
              state: address.state,
              postalCode: address.postal_code,
              country: address.country_code,
            },
            buyerRequest: {
              externalNumber: merchizeExternalOrderNumber,
              djangoPaymentSaveCustomId,
              originalAddress,
              assertProcessingLease: processingLease.assertOwned,
            },
          })
        : null;

      await processingLease.assertOwned();
      if (!correction?.ok) {
        await markFulfillmentAttentionRequiredAndNotify({
          orderToken, lockId, row,
          errorCode: CUSTOMER_ADDRESS_CORRECTION_REVIEW,
          errorMessage: 'The buyer submitted an address correction, but Merchize could not verify it. Review before release.',
        });
        return;
      }
      // The provider saved the exact address. Give postal validation a separate check.
      await markFulfillmentProviderPendingForAutomaticRetry({
        orderToken, lockId, errorCode: 'MERCHIZE_ADDRESS_VALIDATION_PENDING',
      });
      await refreshPaidOrderRecoveryProjectionSafely(orderToken);
      return;
    }

    if (!merchizeExternalOrderNumber) {
      activeStage = 'django_fulfillment_handoff';
      await processingLease.assertOwned();
      const fulfillmentSend = await runDjangoHandoff({
        operation: 'fulfillment_handoff',
        previousEvidence: row.merchizeFulfillmentResponsePayload,
        lastErrorCode: row.lastErrorCode,
        persistEvidence: async (evidence) => {
          await updateLockedRow(orderToken, lockId, {
            merchizeFulfillmentResponsePayload: toLedgerJson(evidence),
          });
          row.merchizeFulfillmentResponsePayload = toLedgerJson(evidence);
        },
        send: () =>
          sendMerchizeFulfillmentOrder({
            cartSnapshot: row.cartSnapshot as CartVariant[],
            canonicalOrderSnapshot,
            djangoPaymentSaveCustomId,
            djangoOrderIntentUuid: row.djangoOrderIntentUuid,
            djangoOrderIntentOrderId: row.djangoOrderIntentOrderId,
            identifier: CODEX_CHRISTI_FULFILLMENT_IDENTIFIER,
            currency: canonicalOrderSnapshot?.currency ?? row.initialCurrency ?? 'USD',
            customerName: row.customerName,
            countryIso2: row.countryIso2,
            fulfillmentAddress,
            assertProcessingLease: processingLease.assertOwned,
          }),
        response: ({ ok, status, success, message, data }) => ({
          ok,
          status,
          success,
          message,
          data,
        }),
        commit: async (result, evidence) => {
          const enqueueReceived = isAcceptedDjangoFulfillmentProcessResponse(evidence)
            ? (db: Pick<typeof paypalTxLedger, 'customerNotificationOutbox'>) =>
                enqueueCustomerFulfillmentMilestoneNotification('received', {
                  db,
                  orderToken,
                  paypalOrderId: row.paypalOrderId,
                  customerName: row.customerName,
                  customerEmail: row.customerEmail,
                })
            : undefined;
          const queued = await updateLockedRow(orderToken, lockId, {
            merchizeFulfillmentRequestPayload: toLedgerJson(result.requestPayload),
            merchizeFulfillmentResponsePayload: toLedgerJson(evidence),
            merchizeFulfillmentProcessingId: result.data.id,
            merchizeProviderOrderId: result.merchizeOrderIdentifiers.merchizeProviderOrderId,
            merchizeProviderOrderCode: result.merchizeOrderIdentifiers.merchizeProviderOrderCode,
            lastErrorCode: null,
            lastErrorMessage: null,
          }, enqueueReceived);
          row.merchizeFulfillmentResponsePayload = toLedgerJson(evidence);
          sendOrderReceivedNotice = trySendQueuedUrgentCustomerNotification(queued ?? undefined);
        },
      });
      fulfillmentRequestPayload = fulfillmentSend.requestPayload;
      fulfillmentResponsePayload = row.merchizeFulfillmentResponsePayload;
      merchizeFulfillmentProcessingId = fulfillmentSend.data?.id ?? null;
      merchizeProviderOrderId = fulfillmentSend.merchizeOrderIdentifiers.merchizeProviderOrderId;
      merchizeProviderOrderCode =
        fulfillmentSend.merchizeOrderIdentifiers.merchizeProviderOrderCode;
      merchizeProviderStatus = fulfillmentSend.merchizeOrderIdentifiers.merchizeProviderStatus;
      merchizeExternalOrderNumber =
        fulfillmentSend.merchizeOrderIdentifiers.merchizeExternalOrderNumber;
    }

    if (merchizeExternalOrderNumber) {
      activeStage = 'merchize_order_registration';
      await processingLease.assertOwned();
      await registerAcceptedMerchizeFulfillmentProcess({
        orderToken,
        paypalOrderId: row.paypalOrderId,
        djangoOrderIntentUuid: row.djangoOrderIntentUuid,
        djangoOrderIntentOrderId: row.djangoOrderIntentOrderId,
        djangoPaymentSaveCustomId: row.djangoPaymentSaveCustomId,
        fulfillmentIdentifier: CODEX_CHRISTI_FULFILLMENT_IDENTIFIER,
        merchizeExternalOrderNumber,
        merchizeOrderId: null,
        merchizeOrderCode: merchizeProviderOrderCode ?? merchizeExternalOrderNumber,
        merchizeStatus: merchizeProviderStatus,
        djangoProcessResponsePayload: fulfillmentResponsePayload,
        customerEmail: row.customerEmail,
        shippingSnapshot: fulfillmentAddress,
        cartSnapshot: row.cartSnapshot,
        canonicalOrderSnapshot: row.canonicalOrderSnapshot,
        canonicalOrderSnapshotVersion: row.canonicalOrderSnapshotVersion,
        canonicalOrderSnapshotHash: row.canonicalOrderSnapshotHash,
      });

      activeStage = 'merchize_order_sync';
      await processingLease.assertOwned();
      const sync = await syncMerchizeFulfillmentOrder(orderToken);
      await processingLease.assertOwned();
      if (!sync.ok) {
        if (isMerchizeLookupPendingProviderProcessingError(sync.errorCode)) {
          await markFulfillmentLookupPendingForAutomaticRetry({
            orderToken,
            lockId,
            requestPayload: fulfillmentRequestPayload,
            responsePayload: fulfillmentResponsePayload,
            merchizeFulfillmentProcessingId,
            merchizeProviderOrderId,
            merchizeProviderOrderCode,
          });
          return;
        }

        await markFulfillmentFailedAndNotify({
          orderToken,
          lockId,
          row,
          errorCode: sync.errorCode,
          errorMessage: sync.errorMessage,
          requestPayload: fulfillmentRequestPayload,
          responsePayload: fulfillmentResponsePayload,
          merchizeFulfillmentProcessingId,
          merchizeProviderOrderId,
          merchizeProviderOrderCode,
        });
        return;
      }

      activeStage = 'merchize_readiness';
      if (sync.fulfillmentCanceled) {
        await updateLockedRow(orderToken, lockId, {
          status: PAYPAL_LEDGER_STATUS.FULFILLMENT_ATTENTION_REQUIRED,
          lastErrorCode: MERCHIZE_FULFILLMENT_CANCELED_CODE,
          lastErrorMessage: 'Fulfillment was canceled in Merchize. Payment was not changed.',
        });
        return;
      }
      const releaseContext = {
        orderToken, lockId, row,
        requestPayload: fulfillmentRequestPayload,
        responsePayload: fulfillmentResponsePayload,
        merchizeFulfillmentProcessingId,
        merchizeProviderOrderId,
        merchizeProviderOrderCode,
      };
      async function deferOrEscalateReleaseRead(
        phase: ReleaseReadPhase,
        errorCode: string,
        errorMessage: string,
        retryable: boolean,
      ) {
        const exhausted = retryable && await hasExhaustedReleaseReadRetries(orderToken, phase);
        await processingLease.assertOwned();
        if (retryable && !exhausted) {
          await markFulfillmentProviderPendingForAutomaticRetry({ ...releaseContext, errorCode });
          return true;
        }
        await markFulfillmentAttentionRequiredAndNotify({
          ...releaseContext,
          errorCode,
          errorMessage,
          issueSummary: exhausted
            ? [errorMessage, 'Automatic checks stopped after repeated attempts. Review the existing order before resuming.']
            : [errorMessage],
        });
        return false;
      }
      await processingLease.assertOwned();
      const readinessCheck = await runMerchizeProductionReadinessChecks(orderToken, {
        allowStaleOrderManualRelease: options.allowStaleMerchizeOrderManualRelease,
        expectedBuyerAddress: getMerchizeBuyerAddressExpectationFromLedger(fulfillmentAddress),
      });
      await processingLease.assertOwned();
      if (!readinessCheck.ok) {
        await deferOrEscalateReleaseRead(
          'production_readiness',
          readinessCheck.errorCode,
          readinessCheck.errorMessage,
          readinessCheck.retryable,
        );
        return;
      }

      const { readiness } = readinessCheck;
      const hasRecordedPush = readinessCheck.hasUnconfirmedPush ||
        Boolean(readinessCheck.pushAcknowledgedAt || readinessCheck.pushVerifiedAt);
      // Once a push may have happened, read back that release instead of applying pre-push gates.
      if (!readiness.ready && !hasRecordedPush) {
        const primaryBlocker = readiness.primaryBlocker;
        const errorCode = primaryBlocker?.code ?? 'MERCHIZE_PRODUCTION_READINESS_BLOCKED';
        const errorMessage =
          primaryBlocker?.message ?? 'Merchize production-readiness checks did not pass.';
        const retryableOnly =
          readiness.blockers.length > 0 && readiness.blockers.every((blocker) => blocker.retryable);
        const correctionFlag = classifyBuyerCorrectionFlag({
          actor: row.fulfillmentAddressOverriddenBy,
          primaryCode: errorCode,
          readback: readiness.addressReadbackStatus,
          blockers: readiness.blockers,
          providerAddressUpdatedAt: readinessCheck.providerAddressUpdatedAt,
        });
        const waitingOnCorrectedAddress = correctionFlag === 'waiting';

        if (waitingOnCorrectedAddress) {
          await markFulfillmentProviderPendingForAutomaticRetry({
            ...releaseContext,
            errorCode: 'MERCHIZE_ADDRESS_VALIDATION_PENDING',
          });
          return;
        }
        if (retryableOnly) {
          await deferOrEscalateReleaseRead('production_readiness', errorCode, errorMessage, true);
          return;
        }

        await markFulfillmentAttentionRequiredAndNotify({
          orderToken,
          lockId,
          row,
          errorCode: correctionFlag === 'review' ? CUSTOMER_ADDRESS_CORRECTION_REVIEW : errorCode,
          errorMessage,
          notifyBuyerToCorrectAddress:
            errorCode === 'MERCHIZE_ADDRESS_INVALID' && !row.fulfillmentAddressOverriddenAt &&
            getMerchizeBuyerAddressExpectationFromLedger(fulfillmentAddress)?.country_code === 'US' &&
            readiness.addressReadbackStatus === 'matched' && readiness.providerPushState !== 'pushed',
          issueSummary: readiness.blockers.map((blocker) => blocker.message),
          requestPayload: fulfillmentRequestPayload,
          responsePayload: fulfillmentResponsePayload,
          merchizeFulfillmentProcessingId,
          merchizeProviderOrderId,
          merchizeProviderOrderCode,
        });
        return;
      }

      let pushVerification: Awaited<ReturnType<typeof verifyMerchizeFulfillmentPush>> | null = null;
      let pushRequestOutcome: MerchizePushRequestOutcome = 'not_sent';
      const localFirstPushRequested = options.localFirstPushEstimateUsd !== undefined;
      const canReviewLocalFirstPush = localFirstPushRequested &&
        options.triggerSource === 'manual_admin' &&
        options.executionScope === 'merchize_fulfillment_only' &&
        isLocalFirstPushLedgerCandidate(row) &&
        readiness.providerPushProgress === 'validating' &&
        localFirstPushCostLimit(orderToken) !== null;
      if (readiness.providerPushState === 'pushed') {
        activeStage = 'merchize_push_verification';
        await processingLease.assertOwned();
        pushVerification = await verifyMerchizeFulfillmentPush(orderToken, {
          retryDelaysMs: [0],
        });
      }

      if (
        !pushVerification &&
        !hasRecordedPush &&
        !options.overrideMerchizeFulfillmentPushDisabled &&
        !isMerchizeFulfillmentPushEnabled()
      ) {
        const message =
          'Merchize push-to-fulfillment is disabled by MERCHIZE_FULFILLMENT_PUSH_ENABLED=false.';
        await processingLease.assertOwned();
        await recordMerchizeFulfillmentPushDisabledByConfig({
          orderToken,
          merchizeExternalOrderNumber,
          merchizeOrderCode: merchizeProviderOrderCode,
          identifier: CODEX_CHRISTI_FULFILLMENT_IDENTIFIER,
        });
        await markFulfillmentAttentionRequiredAndNotify({
          orderToken,
          lockId,
          row,
          errorCode: 'MERCHIZE_PUSH_DISABLED_BY_CONFIG',
          errorMessage: message,
          issueSummary: [
            'Payment-side work completed and the provider order was registered.',
            'Merchize push-to-fulfillment was skipped because production push is disabled by configuration.',
            'Use master-admin manual release when this order is safe to push.',
          ],
          requestPayload: fulfillmentRequestPayload,
          responsePayload: fulfillmentResponsePayload,
          merchizeFulfillmentProcessingId,
          merchizeProviderOrderId,
          merchizeProviderOrderCode,
        });
        return;
      }

      if (!pushVerification) {
        const shouldVerifyExistingPush =
          (localFirstPushRequested ? !canReviewLocalFirstPush : readiness.providerPushState === 'pending') ||
          hasRecordedPush;

        if (!shouldVerifyExistingPush) {
          try {
            activeStage = 'merchize_production_push';
            await processingLease.assertOwned();
            pushRequestOutcome = await pushMerchizeFulfillmentOrderToProduction({
              orderToken,
              merchizeExternalOrderNumber,
              merchizeOrderCode: merchizeProviderOrderCode,
              identifier: CODEX_CHRISTI_FULFILLMENT_IDENTIFIER,
              localFirstPushEstimateUsd: options.localFirstPushEstimateUsd,
            });
          } catch (pushError) {
            if (pushError instanceof ProcessingLeaseLostError) throw pushError;
            await processingLease.assertOwned();
            const message =
              pushError instanceof Error
                ? pushError.message
                : 'Merchize push-to-fulfillment failed.';
            await markFulfillmentFailedAndNotify({
              orderToken,
              lockId,
              row,
              errorCode:
                pushError instanceof MerchizeFulfillmentPushError
                  ? pushError.code
                  : 'MERCHIZE_PUSH_FAILED',
              errorMessage: message,
              requestPayload: fulfillmentRequestPayload,
              responsePayload: fulfillmentResponsePayload,
              merchizeFulfillmentProcessingId,
              merchizeProviderOrderId,
              merchizeProviderOrderCode,
            });
            return;
          }
        }

        activeStage = 'merchize_push_verification';
        await processingLease.assertOwned();
        pushVerification = await verifyMerchizeFulfillmentPush(orderToken);
      }
      await processingLease.assertOwned();

      if (pushVerification.status === 'pending') {
        const deferred = await deferOrEscalateReleaseRead(
          'push_verification', 'MERCHIZE_PUSH_VERIFICATION_PENDING',
          'Merchize has not confirmed that this order was released. Do not send another push while the outcome is unknown.',
          true,
        );
        if (deferred) return { status: 'push_verification_pending' as const, pushRequestOutcome };
        return;
      }

      if (pushVerification.status === 'failed') {
        await markFulfillmentFailedAndNotify({
          orderToken,
          lockId,
          row,
          errorCode: pushVerification.errorCode,
          errorMessage: pushVerification.errorMessage,
          issueSummary: [
            pushVerification.errorMessage,
            'Review the provider address, explicit item/artwork evidence, provider attention, and push state before retrying.',
          ],
          requestPayload: fulfillmentRequestPayload,
          responsePayload: fulfillmentResponsePayload,
          merchizeFulfillmentProcessingId,
          merchizeProviderOrderId,
          merchizeProviderOrderCode,
        });
        return;
      }

      activeStage = 'completion';
      await updateLockedRow(orderToken, lockId, {
        status: PAYPAL_LEDGER_STATUS.COMPLETED,
        merchizeFulfillmentRequestPayload: toLedgerJson(fulfillmentRequestPayload),
        merchizeFulfillmentResponsePayload: toLedgerJson(fulfillmentResponsePayload),
        merchizeFulfillmentProcessingId,
        merchizeProviderOrderId,
        merchizeProviderOrderCode,
        processingCompletedAt: new Date(),
        postProcessingLockId: null,
        postProcessingLockedAt: null,
        postProcessingLockExpiresAt: null,
        lastErrorCode: null,
        lastErrorMessage: null,
      }, (db) => enqueueCustomerFulfillmentPushVerifiedNotification({
        db,
        orderToken,
        paypalOrderId: row.paypalOrderId,
        customerName: row.customerName,
        customerEmail: row.customerEmail,
        receiptLink: row.receiptLink,
      }));

      await syncMerchizeFulfillmentOperationalSnapshots(orderToken).catch((snapshotError) => {
        console.error('[merchize.fulfillment_ops.operational_snapshot_failed]', {
          orderToken,
          merchizeExternalOrderNumber,
          error: snapshotError instanceof Error ? snapshotError.message : String(snapshotError),
        });
      });

      await notifyFulfillmentPushVerified({
        orderToken,
        row,
        merchizeExternalOrderNumber,
        merchizeOrderId: sync.merchizeOrderId,
        merchizeOrderCode: merchizeProviderOrderCode,
      });
    } else {
      await markFulfillmentFailedAndNotify({
        orderToken,
        lockId,
        row,
        errorCode: 'MERCHIZE_EXTERNAL_ORDER_NUMBER_MISSING',
        errorMessage: 'Merchize external order number was missing after Django process acceptance.',
        requestPayload: fulfillmentRequestPayload,
        responsePayload: fulfillmentResponsePayload,
        merchizeFulfillmentProcessingId,
        merchizeProviderOrderId,
        merchizeProviderOrderCode,
      });
    }
  } catch (error) {
    if (error instanceof ProcessingLeaseLostError) return;
    try {
      await processingLease.assertOwned();
    } catch {
      return;
    }
    const message = error instanceof Error ? error.message : String(error);

    if (error instanceof FulfillmentPayloadValidationError) {
      await paypalTxLedger.$transaction(async (tx) => {
        const updated = await tx.paypalIntent.updateMany({
          where: {
            orderToken,
            postProcessingLockId: lockId,
            postProcessingLockExpiresAt: { gt: new Date() },
          },
          data: {
            status: PAYPAL_LEDGER_STATUS.FULFILLMENT_BLOCKED,
            lastErrorCode: 'FULFILLMENT_PAYLOAD_INVALID',
            lastErrorMessage: message,
            merchizeFulfillmentRequestPayload: toLedgerJson(error.requestPayload),
            merchizeFulfillmentResponsePayload: toLedgerJson({
              source: 'local_validation',
              success: false,
              issues: error.issues,
            }),
            postProcessingLockId: null,
            postProcessingLockedAt: null,
            postProcessingLockExpiresAt: null,
          } as Parameters<typeof paypalTxLedger.paypalIntent.updateMany>[0]['data'],
        });

        requireProcessingLease(updated);
        await enqueueAdminRecoveryNotification({
          db: tx,
          orderToken,
          paypalOrderId: row.paypalOrderId,
          customerName: row.customerName,
          customerEmail: row.customerEmail,
          ledgerStatus: PAYPAL_LEDGER_STATUS.FULFILLMENT_BLOCKED,
          errorCode: 'FULFILLMENT_PAYLOAD_INVALID',
          errorMessage: message,
          issueSummary: error.issues.map((issue) => issue.message),
          receiptLink: row.receiptLink,
        });
      });
      await refreshPaidOrderRecoveryProjectionSafely(orderToken);

      await sendPendingAdminRecoveryNotificationsForOrder(orderToken).catch((notificationError) => {
        console.error('[AdminNotificationOutbox] failed to send fulfillment blocked alert', {
          orderToken,
          error:
            notificationError instanceof Error
              ? notificationError.message
              : String(notificationError),
        });
      });

      return;
    }

    if (error instanceof DjangoOrderError && error.failure.outcome === 'uncertain') {
      await markFulfillmentAttentionRequiredAndNotify({
        orderToken,
        lockId,
        row,
        errorCode: error.failure.code,
        errorMessage: message,
        issueSummary: [
          message,
          'Do not replay Django POSTs or recapture payment. Reconcile the existing Django record first.',
        ],
      });
      return;
    }

    const processingError = toPaidFulfillmentProcessingError(error, activeStage);
    const prerequisiteFailure = processingError.code.startsWith('MERCHIZE_RETRY_');

    await updateLockedRow(orderToken, lockId, {
      status: prerequisiteFailure ? row.status : PAYPAL_LEDGER_STATUS.ERROR,
      lastErrorCode: processingError.code,
      lastErrorMessage: processingError.message,
      postProcessingLockId: null,
      postProcessingLockedAt: null,
      postProcessingLockExpiresAt: null,
    });

    throw processingError;
  } finally {
    try {
      await processingLease.stop();
      await clearLock(orderToken, lockId);
    } finally {
      await sendOrderReceivedNotice;
    }
  }
}
