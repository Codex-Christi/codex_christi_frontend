import { MERCHIZE_ORDER_ON_HOLD } from './status';
import { readSupplierInvoice } from './supplierInvoice';
import { providerTimestamp, type ExternalOrderProgressReference } from './externalOrderProgress';
import { readMerchizePushEvidence, successfulProviderRecord } from './pushEvidence';
import { compareReleaseItems, type expectedReleaseItems } from './releaseItemEvidence';

export type MerchizeReadinessCategory =
  'address' | 'items' | 'artwork' | 'cost' | 'attention' | 'order' | 'provider' | 'age';

export type MerchizeReadinessBlocker = {
  code: string;
  message: string;
  category: MerchizeReadinessCategory;
  retryable: boolean;
};

export type MerchizeProviderPushState = ReturnType<typeof readMerchizePushEvidence>['state'];

export type MerchizeAddressValidationEvidence = {
  status: string;
  markedValid: boolean;
};

export type MerchizeProductionReadiness = {
  ready: boolean;
  status: 'ready' | 'pending' | 'blocked' | 'manual_release_required' | 'already_pushed';
  blockers: MerchizeReadinessBlocker[];
  primaryBlocker: MerchizeReadinessBlocker | null;
  addressValidationStatus: string;
  addressMarkedValid: boolean;
  addressReadbackStatus: 'matched' | 'mismatch' | 'not_checked';
  addressReadbackMismatchFields: string[];
  addressReviewStatus: string;
  itemReviewStatus: string;
  artworkReviewStatus: string;
  costReviewStatus: string;
  attentionReviewStatus: string;
  providerPushProgress: string | null;
  providerPushState: MerchizeProviderPushState;
  providerPaidAt: Date | null;
  manualReleaseRequired: boolean;
};

type ReadinessPayloads = {
  detail: unknown;
  addressSuggestion: unknown;
  unfulfilledItems: unknown;
  expectedItems: ReturnType<typeof expectedReleaseItems>;
  fulfillmentInvoice: unknown;
  invoiceReference?: ExternalOrderProgressReference;
  requireAttention: unknown;
  sendToFulfillment: unknown;
  buyerAddressMismatchFields?: string[] | null;
  buyerAddressCountryCode?: string | null;
  providerOrderOnHold?: boolean;
  now?: Date;
  allowStaleOrderManualRelease?: boolean;
};

const INVALID_ADDRESS_STATUSES = new Set([
  'invalid',
  'street_undefined',
  'zipcode_undefined',
  'inactive',
  'missing_secondary',
  'vacant',
  'spelling',
  'fullname_undefined',
]);
const BUYER_CONFIRMABLE_ADDRESS_STATUSES = new Set([
  'invalid',
  'street_undefined',
  'zipcode_undefined',
  'inactive',
  'missing_secondary',
  'vacant',
  'spelling',
  'fullname_undefined',
  'pending',
]);
const NON_US_ADDRESS_STATUSES = new Set(['other', 'others']);
const BUYER_ADDRESS_FIELD_NAMES = new Set([
  'line1',
  'line2',
  'city',
  'state',
  'postalCode',
  'countryCode',
]);
const FAILED_ITEM_STATUSES = new Set([
  'failed',
  'unmapped',
  'not_mapped',
  'error',
  'invalid',
  'rejected',
]);
const STALE_ORDER_DAYS = 7;
function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asString(value: unknown) {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function asBoolean(value: unknown) {
  return typeof value === 'boolean' ? value : null;
}

function getDataRecord(payload: unknown) {
  return asRecord(asRecord(payload)?.data) ?? asRecord(payload);
}

export function getMerchizeAddressValidationEvidence(
  detail: unknown,
): MerchizeAddressValidationEvidence {
  const detailData = getDataRecord(detail);

  return {
    status: asString(detailData?.validate_shipping_address)?.toLowerCase() ?? 'unknown',
    markedValid: asBoolean(detailData?.mark_valid_address) === true,
  };
}

export function canManuallyConfirmMerchizeAddressStatus(status: string) {
  return BUYER_CONFIRMABLE_ADDRESS_STATUSES.has(status.toLowerCase());
}

export function hasConfirmedInvalidMerchizeAddress(detail: unknown) {
  const evidence = getMerchizeAddressValidationEvidence(detail);
  return !evidence.markedValid && INVALID_ADDRESS_STATUSES.has(evidence.status);
}

function getDataArray(payload: unknown) {
  if (Array.isArray(payload)) return payload;
  const data = asRecord(payload)?.data;
  if (Array.isArray(data)) return data;
  const record = asRecord(data);
  for (const key of ['items', 'orders', 'results', 'requires', 'attentions']) {
    if (Array.isArray(record?.[key])) return record[key] as unknown[];
  }
  return [];
}

function readProviderList(payload: unknown, keys: readonly string[]) {
  const envelope = asRecord(payload);
  if (envelope?.success !== true) return null;
  const data = asRecord(envelope.data);
  const candidates = Array.isArray(envelope.data)
    ? [envelope.data]
    : keys.flatMap((key) => Array.isArray(data?.[key]) ? [data[key] as unknown[]] : []);
  if (candidates.length !== 1) return null;
  const [values] = candidates;
  if ([envelope.total, data?.total].some((count) => count != null && count !== values.length)) {
    return null;
  }
  const records = values.map(asRecord);
  return records.every((row) => row !== null) ? records : null;
}

function readOrderDate(value: unknown, now: Date) {
  const stamp = providerTimestamp(value);
  if (!stamp || typeof value !== 'string') return null;
  const datePart = value.slice(0, 10);
  const calendarDate = new Date(`${datePart}T00:00:00Z`);
  if (Number.isNaN(calendarDate.getTime()) || calendarDate.toISOString().slice(0, 10) !== datePart) {
    return null;
  }
  const date = new Date(stamp);
  return date <= now ? date : null;
}

function addBlocker(blockers: MerchizeReadinessBlocker[], blocker: MerchizeReadinessBlocker) {
  if (!blockers.some((candidate) => candidate.code === blocker.code)) {
    blockers.push(blocker);
  }
}

function hasFailedMappingStatus(record: Record<string, unknown>) {
  return [record.mapping_status, record.ffm_map_item_status].some((value) => {
    const status = asString(value)?.toLowerCase().replace(/\s+/g, '_');
    return Boolean(status && FAILED_ITEM_STATUSES.has(status));
  });
}

function hasResolvedCatalogVariant(item: Record<string, unknown>) {
  const variant = asRecord(item.variant);
  if (!variant || variant.is_deleted === true || variant.is_active === false) return false;

  return Boolean(
    item.catalogInfo ??
    item.catalog_info ??
    asString(item.ffm_mapped_catalog_sku) ??
    asString(variant.sku),
  );
}

function isDirectItemUnavailable(item: Record<string, unknown>) {
  if (item.is_deleted === true || item.is_active === false) return true;

  const variant = asRecord(item.variant);
  if (variant) {
    return variant.is_deleted === true || variant.is_active === false;
  }

  const product = asRecord(item.product);
  return product?.is_deleted === true || product?.is_active === false;
}

function isDirectItemUnmapped(item: Record<string, unknown>) {
  if (hasFailedMappingStatus(item)) return true;

  const variant = asRecord(item.variant);
  if (variant && hasFailedMappingStatus(variant)) return true;

  const product = asRecord(item.product);
  return Boolean(product && !hasResolvedCatalogVariant(item) && hasFailedMappingStatus(product));
}

export function classifyMerchizeProductionReadiness({
  detail,
  addressSuggestion,
  unfulfilledItems,
  expectedItems,
  fulfillmentInvoice,
  invoiceReference,
  requireAttention,
  sendToFulfillment,
  buyerAddressMismatchFields,
  buyerAddressCountryCode,
  providerOrderOnHold,
  now = new Date(),
  allowStaleOrderManualRelease = false,
}: ReadinessPayloads): MerchizeProductionReadiness {
  const blockers: MerchizeReadinessBlocker[] = [];
  if (providerOrderOnHold) {
    addBlocker(blockers, {
      code: MERCHIZE_ORDER_ON_HOLD,
      message: 'Merchize reports the order is on hold. Verify its resume before release.',
      category: 'order',
      retryable: false,
    });
  }
  const detailData = successfulProviderRecord(detail);
  const addressEvidence = getMerchizeAddressValidationEvidence(detailData);
  const validationStatus = addressEvidence.status;
  const markValidAddress = addressEvidence.markedValid;
  const push = readMerchizePushEvidence(detail, sendToFulfillment);
  const normalizedBuyerCountryCode = asString(buyerAddressCountryCode)?.toUpperCase() ?? null;
  const isUsAddress = normalizedBuyerCountryCode === 'US';
  const isNonUsAddress = Boolean(normalizedBuyerCountryCode && !isUsAddress);

  let addressReviewStatus = 'unknown';
  if (markValidAddress) {
    addressReviewStatus = 'buyer_confirmed';
  } else if (validationStatus === 'valid' && isUsAddress) {
    addressReviewStatus = 'ready';
  } else if (NON_US_ADDRESS_STATUSES.has(validationStatus) && isNonUsAddress) {
    addressReviewStatus = 'ready';
  } else if (
    (validationStatus === 'valid' && isNonUsAddress) ||
    (NON_US_ADDRESS_STATUSES.has(validationStatus) && isUsAddress)
  ) {
    addressReviewStatus = 'blocked';
    addBlocker(blockers, {
      code: 'MERCHIZE_ADDRESS_VALIDATION_COUNTRY_CONFLICT',
      message:
        'Merchize address-validation status does not match the effective fulfillment country.',
      category: 'address',
      retryable: false,
    });
  } else if (validationStatus === 'ignore' || validationStatus === 'ignored') {
    addressReviewStatus = 'blocked';
    addBlocker(blockers, {
      code: 'MERCHIZE_ADDRESS_VALIDATION_UNSUPPORTED',
      message:
        'Merchize returned an undocumented ignored address-validation state without an explicit seller confirmation.',
      category: 'address',
      retryable: false,
    });
  } else if (validationStatus === 'pending') {
    addressReviewStatus = 'pending';
    addBlocker(blockers, {
      code: 'MERCHIZE_ADDRESS_VALIDATION_PENDING',
      message: 'Merchize is still validating the shipping address.',
      category: 'address',
      retryable: true,
    });
  } else if (INVALID_ADDRESS_STATUSES.has(validationStatus)) {
    addressReviewStatus = 'blocked';
    addBlocker(blockers, {
      code: 'MERCHIZE_ADDRESS_INVALID',
      message: `Merchize reports an invalid shipping address (${validationStatus}).`,
      category: 'address',
      retryable: false,
    });
  } else {
    const suggestionCount = getDataArray(addressSuggestion).length;
    addBlocker(blockers, {
      code: 'MERCHIZE_ADDRESS_VALIDATION_UNKNOWN',
      message:
        suggestionCount > 0
          ? 'Merchize returned an address suggestion but no explicit valid address state.'
          : 'Merchize did not return an explicit valid shipping-address state.',
      category: 'address',
      retryable: true,
    });
  }

  const addressReadbackMismatchFields =
    buyerAddressMismatchFields === undefined || buyerAddressMismatchFields === null
      ? []
      : [
          ...new Set(
            buyerAddressMismatchFields.filter((field) => BUYER_ADDRESS_FIELD_NAMES.has(field)),
          ),
        ];
  const addressReadbackStatus =
    buyerAddressMismatchFields === undefined || buyerAddressMismatchFields === null
      ? 'not_checked'
      : addressReadbackMismatchFields.length > 0
        ? 'mismatch'
        : 'matched';

  if (addressReadbackStatus === 'not_checked' && push.state !== 'pushed') {
    addressReviewStatus = 'blocked';
    addBlocker(blockers, {
      code: 'MERCHIZE_PROVIDER_ADDRESS_NOT_CHECKED',
      message:
        'The effective fulfillment address is incomplete or was not compared with Merchize buyer details.',
      category: 'address',
      retryable: false,
    });
  } else if (addressReadbackStatus === 'mismatch') {
    addressReviewStatus = 'blocked';
    addBlocker(blockers, {
      code: 'MERCHIZE_PROVIDER_ADDRESS_MISMATCH',
      message: `Merchize buyer details do not match the effective fulfillment address (${addressReadbackMismatchFields.join(', ')}).`,
      category: 'address',
      retryable: false,
    });
  }

  let itemReviewStatus = 'ready';
  const unfulfilled = readProviderList(unfulfilledItems, ['items', 'results']);
  const itemRecords = unfulfilled ?? [];
  if (push.state !== 'pushed' && !unfulfilled?.length) {
    itemReviewStatus = 'blocked';
    addBlocker(blockers, {
      code: 'MERCHIZE_ITEMS_UNAVAILABLE',
      message: 'Merchize did not return a usable list of the unfulfilled order items.',
      category: 'items',
      retryable: true,
    });
  }

  const hasUnavailableProduct = itemRecords.some(isDirectItemUnavailable);
  const hasUnmappedProduct = itemRecords.some(isDirectItemUnmapped);

  if (hasUnavailableProduct) {
    itemReviewStatus = 'blocked';
    addBlocker(blockers, {
      code: 'MERCHIZE_PRODUCT_UNAVAILABLE',
      message: 'At least one mapped Merchize product or variant is inactive or deleted.',
      category: 'items',
      retryable: false,
    });
  }
  if (hasUnmappedProduct) {
    itemReviewStatus = 'blocked';
    addBlocker(blockers, {
      code: 'MERCHIZE_CATALOG_MAPPING_REQUIRED',
      message: 'At least one order item is not mapped to an active Merchize catalog variant.',
      category: 'items',
      retryable: false,
    });
  }

  if (push.state !== 'pushed' && unfulfilled?.length && itemReviewStatus === 'ready') {
    const comparison = expectedItems?.length ? compareReleaseItems(expectedItems, unfulfilled) : 'unverified';
    if (comparison !== 'matched') {
      itemReviewStatus = 'blocked';
      addBlocker(blockers, {
        code: comparison === 'mismatch' ? 'MERCHIZE_RELEASE_ITEMS_MISMATCH' : 'MERCHIZE_RELEASE_ITEMS_UNVERIFIED',
        message: comparison === 'mismatch'
          ? 'Merchize variants or quantities do not match the saved checkout.'
          : 'The production variants and quantities could not be verified against the saved checkout.',
        category: 'items',
        retryable: comparison === 'unverified' && Boolean(expectedItems?.length),
      });
    }
  }

  const allProductsExplicitlySkipArtwork =
    itemRecords.length > 0 &&
    itemRecords.every((item) => {
      const product = asRecord(item.product);
      return product?.no_need_artworks === true || item.no_need_artworks === true;
    });
  const artworkStatus = asString(detailData?.artwork_status)?.toLowerCase();
  let artworkReviewStatus = 'ready';
  if (
    (artworkStatus === 'missing' || artworkStatus === 'incomplete') &&
    allProductsExplicitlySkipArtwork
  ) {
    artworkReviewStatus = 'not_required';
  } else if (artworkStatus === 'missing' || artworkStatus === 'incomplete') {
    artworkReviewStatus = 'blocked';
    addBlocker(blockers, {
      code: 'MERCHIZE_ARTWORK_MISSING',
      message: 'Merchize reports missing or incomplete production artwork. Verify the artwork in Merchize before release.',
      category: 'artwork',
      retryable: false,
    });
  } else if (artworkStatus === 'pending') {
    artworkReviewStatus = 'pending';
    addBlocker(blockers, {
      code: 'MERCHIZE_ARTWORK_PENDING',
      message: 'Merchize is still processing the production artwork.',
      category: 'artwork',
      retryable: true,
    });
  } else if (!artworkStatus) {
    artworkReviewStatus = 'unknown';
  }

  const invoiceState = readSupplierInvoice(fulfillmentInvoice, invoiceReference).state;
  const costReviewStatus =
    invoiceState === 'placeholder'
      ? push.state === 'pushed'
        ? 'pending'
        : 'awaiting_fulfillment'
      : invoiceState;
  if (invoiceState === 'provider_error') {
    addBlocker(blockers, {
      code: 'MERCHIZE_INVOICE_LOOKUP_FAILED',
      message:
        'Merchize rejected the documented invoice-statistics request. Retry provider synchronization.',
      category: 'cost',
      retryable: true,
    });
  }

  const attentions = readProviderList(requireAttention, ['requires', 'attentions', 'results']);
  const attentionReviewStatus = !attentions ? 'unknown' : attentions.length > 0 ? 'blocked' : 'ready';
  if (!attentions) {
    addBlocker(blockers, {
      code: 'MERCHIZE_ATTENTION_CHECK_UNVERIFIED',
      message: 'Merchize did not confirm whether any attention requests are open.',
      category: 'attention',
      retryable: true,
    });
  } else if (attentions.length > 0) {
    addBlocker(blockers, {
      code: 'MERCHIZE_PROVIDER_ATTENTION_REQUIRED',
      message: 'Merchize has one or more unresolved attention requests for this order.',
      category: 'attention',
      retryable: false,
    });
  }

  const orderStatus = asString(detailData?.order_status)?.toLowerCase();
  if (
    detailData?.is_deleted === true ||
    orderStatus === 'cancelled' ||
    orderStatus === 'canceled' ||
    orderStatus === 'closed'
  ) {
    addBlocker(blockers, {
      code: 'MERCHIZE_ORDER_NOT_RELEASEABLE',
      message: 'The Merchize order is deleted, cancelled, or closed.',
      category: 'order',
      retryable: false,
    });
  }

  const paidAt = readOrderDate(detailData?.paid_at, now);
  const createdAt = readOrderDate(detailData?.created, now);
  const providerPaidAt = paidAt ?? createdAt;
  const orderDate = paidAt && createdAt && createdAt < paidAt ? createdAt : providerPaidAt;
  if (push.state !== 'pushed' && !orderDate) {
    addBlocker(blockers, {
      code: 'MERCHIZE_ORDER_AGE_UNVERIFIED',
      message: 'Merchize did not supply a usable date for the order-age check.',
      category: 'age',
      retryable: true,
    });
  }
  const manualReleaseRequired =
    push.state !== 'pushed' && Boolean(orderDate &&
      now.getTime() - orderDate.getTime() > STALE_ORDER_DAYS * 24 * 60 * 60_000);
  if (manualReleaseRequired && !allowStaleOrderManualRelease) {
    addBlocker(blockers, {
      code: 'MERCHIZE_MANUAL_RELEASE_REQUIRED',
      message: 'This order is older than seven days and requires a master-admin manual release.',
      category: 'age',
      retryable: false,
    });
  }

  if (push.state === 'unknown') {
    addBlocker(blockers, {
      code: 'MERCHIZE_PUSH_STATE_UNVERIFIED',
      message: 'Merchize did not confirm a consistent release state. Check the existing order before pushing.',
      category: 'provider',
      retryable: true,
    });
  } else if (push.state === 'failed') {
    addBlocker(blockers, {
      code: 'MERCHIZE_PUSH_PROVIDER_STATE_FAILED',
      message: 'Merchize reports a failed release. Review the existing order before retrying.',
      category: 'provider',
      retryable: false,
    });
  }

  const primaryBlocker = blockers[0] ?? null;
  const onlyManualReleaseBlocker =
    blockers.length === 1 && primaryBlocker?.code === 'MERCHIZE_MANUAL_RELEASE_REQUIRED';
  const hasRetryableOnly = blockers.length > 0 && blockers.every((blocker) => blocker.retryable);
  const status =
    push.state === 'pushed'
      ? 'already_pushed'
      : blockers.length === 0
        ? 'ready'
        : onlyManualReleaseBlocker
          ? 'manual_release_required'
          : hasRetryableOnly
            ? 'pending'
            : 'blocked';

  return {
    ready: status === 'ready' || status === 'already_pushed',
    status,
    blockers,
    primaryBlocker,
    addressValidationStatus: validationStatus,
    addressMarkedValid: markValidAddress,
    addressReadbackStatus,
    addressReadbackMismatchFields,
    addressReviewStatus,
    itemReviewStatus,
    artworkReviewStatus,
    costReviewStatus,
    attentionReviewStatus,
    providerPushProgress: push.progress,
    providerPushState: push.state,
    providerPaidAt,
    manualReleaseRequired,
  };
}
