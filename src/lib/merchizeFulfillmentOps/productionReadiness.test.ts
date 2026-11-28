import assert from 'node:assert/strict';
import test from 'node:test';
import {
  canManuallyConfirmMerchizeAddressStatus,
  classifyMerchizeProductionReadiness,
  getMerchizeAddressValidationEvidence,
} from './productionReadiness';

function readyPayloads(overrides: Record<string, unknown> = {}) {
  return {
    detail: {
      success: true,
      data: {
        validate_shipping_address: 'valid',
        mark_valid_address: false,
        artwork_status: 'ready',
        order_status: 'open',
        paid_at: '2026-07-20T12:00:00.000Z',
        push_to_fulfillment_progress: '',
      },
    },
    addressSuggestion: { success: true, data: [] },
    expectedItems: [{ sku: 'TEST-CATALOG-SKU', quantity: 1 }],
    unfulfilledItems: {
      success: true,
      data: [
        {
          ffm_map_item_status: 'pending',
          quantity: 1,
          product: { is_active: true, is_deleted: false, mapping_status: 'mapped' },
          variant: { is_active: true, is_deleted: false, sku: 'TEST-CATALOG-SKU' },
        },
      ],
    },
    fulfillmentInvoice: {
      success: true,
      data: [
        {
          code: 'RX-TEST',
          external_number: 'ORD-TEST',
          identifier: 'codexchristi-shop',
          fulfillment_cost: {
            amount: 12,
            currency: 'USD',
            status: 'paid',
          },
        },
      ],
    },
    requireAttention: { success: true, data: [] },
    sendToFulfillment: { success: true, data: { pushed: false, is_failed: false } },
    buyerAddressMismatchFields: [],
    now: new Date('2026-07-21T12:00:00.000Z'),
    ...overrides,
  };
}

test('allows a current order only when explicit provider readiness evidence passes', () => {
  const readiness = classifyMerchizeProductionReadiness(readyPayloads());

  assert.equal(readiness.status, 'ready');
  assert.equal(readiness.ready, true);
  assert.equal(readiness.addressValidationStatus, 'valid');
  assert.equal(readiness.addressReadbackStatus, 'matched');
  assert.deepEqual(readiness.blockers, []);
});

test('does not treat an empty suggestion list as proof that an invalid address is valid', () => {
  const readiness = classifyMerchizeProductionReadiness(
    readyPayloads({
      detail: {
        success: true,
        data: {
          validate_shipping_address: 'street_undefined',
          mark_valid_address: false,
          artwork_status: 'ready',
          order_status: 'open',
          paid_at: '2026-07-20T12:00:00.000Z',
        },
      },
    }),
  );

  assert.equal(readiness.ready, false);
  assert.equal(readiness.addressReviewStatus, 'blocked');
  assert.equal(readiness.primaryBlocker?.code, 'MERCHIZE_ADDRESS_INVALID');
});

test('accepts the provider non-US address status without pretending it was US-validated', () => {
  const readiness = classifyMerchizeProductionReadiness(
    readyPayloads({
      detail: {
        success: true,
        data: {
          validate_shipping_address: 'others',
          mark_valid_address: false,
          artwork_status: 'ready',
          order_status: 'open',
          paid_at: '2026-07-20T12:00:00.000Z',
        },
      },
    }),
  );

  assert.equal(readiness.ready, true);
  assert.equal(readiness.addressReviewStatus, 'ready');
  assert.equal(readiness.addressValidationStatus, 'others');
});

test('blocks release when buyer-details read-back differs from the effective ledger address', () => {
  const readiness = classifyMerchizeProductionReadiness(
    readyPayloads({
      buyerAddressMismatchFields: ['line1', 'postalCode', 'unexpected'],
    }),
  );

  assert.equal(readiness.ready, false);
  assert.equal(readiness.addressReviewStatus, 'blocked');
  assert.equal(readiness.addressReadbackStatus, 'mismatch');
  assert.deepEqual(readiness.addressReadbackMismatchFields, ['line1', 'postalCode']);
  assert.equal(
    readiness.blockers.some((blocker) => blocker.code === 'MERCHIZE_PROVIDER_ADDRESS_MISMATCH'),
    true,
  );
});

test('records a successful buyer-details read-back separately from provider validation', () => {
  const readiness = classifyMerchizeProductionReadiness(
    readyPayloads({
      buyerAddressMismatchFields: [],
    }),
  );

  assert.equal(readiness.ready, true);
  assert.equal(readiness.addressReadbackStatus, 'matched');
  assert.deepEqual(readiness.addressReadbackMismatchFields, []);
});

test('honors an explicit provider buyer-confirmed address marker', () => {
  const readiness = classifyMerchizeProductionReadiness(
    readyPayloads({
      detail: {
        success: true,
        data: {
          validate_shipping_address: 'street_undefined',
          mark_valid_address: true,
          artwork_status: 'ready',
          order_status: 'open',
          paid_at: '2026-07-20T12:00:00.000Z',
        },
      },
    }),
  );

  assert.equal(readiness.ready, true);
  assert.equal(readiness.addressReviewStatus, 'buyer_confirmed');
});

test('limits manual address confirmation to provider-confirmable statuses', () => {
  assert.equal(canManuallyConfirmMerchizeAddressStatus('street_undefined'), true);
  assert.equal(canManuallyConfirmMerchizeAddressStatus('pending'), true);
  assert.equal(canManuallyConfirmMerchizeAddressStatus('invalid'), true);
  assert.equal(canManuallyConfirmMerchizeAddressStatus('valid'), false);
  assert.deepEqual(
    getMerchizeAddressValidationEvidence({
      success: true,
      data: {
        validate_shipping_address: 'STREET_UNDEFINED',
        mark_valid_address: false,
      },
    }),
    {
      status: 'street_undefined',
      markedValid: false,
    },
  );
});

test('requires master-admin release for an order older than seven days', () => {
  const payloads = readyPayloads({
    detail: {
      success: true,
      data: {
        validate_shipping_address: 'valid',
        artwork_status: 'ready',
        order_status: 'open',
        paid_at: '2026-07-01T12:00:00.000Z',
      },
    },
  });
  const blocked = classifyMerchizeProductionReadiness(payloads);
  const authorized = classifyMerchizeProductionReadiness({
    ...payloads,
    allowStaleOrderManualRelease: true,
  });

  assert.equal(blocked.status, 'manual_release_required');
  assert.equal(blocked.primaryBlocker?.code, 'MERCHIZE_MANUAL_RELEASE_REQUIRED');
  assert.equal(authorized.ready, true);
  assert.equal(authorized.manualReleaseRequired, true);
});

test('uses explicit item evidence without inferring product failures from invoice text', () => {
  const readiness = classifyMerchizeProductionReadiness(
    readyPayloads({
      detail: {
        success: true,
        data: {
          validate_shipping_address: 'valid',
          artwork_status: 'missing',
          order_status: 'open',
          paid_at: '2026-07-20T12:00:00.000Z',
        },
      },
      unfulfilledItems: {
        success: true,
        data: [{ product: { is_active: false, is_deleted: true, mapping_status: 'unmapped' } }],
      },
    }),
  );
  const codes = readiness.blockers.map((blocker) => blocker.code);

  assert.ok(codes.includes('MERCHIZE_PRODUCT_UNAVAILABLE'));
  assert.ok(codes.includes('MERCHIZE_CATALOG_MAPPING_REQUIRED'));
  assert.ok(codes.includes('MERCHIZE_ARTWORK_MISSING'));
  assert.ok(!codes.includes('MERCHIZE_INVOICE_LOOKUP_FAILED'));
  assert.equal(readiness.costReviewStatus, 'paid');
});

test('maps a documented rejected invoice envelope to one generic retryable error', () => {
  const readiness = classifyMerchizeProductionReadiness(
    readyPayloads({
      fulfillmentInvoice: {
        success: false,
        message: 'Provider-specific invoice error.',
      },
    }),
  );

  assert.equal(readiness.status, 'pending');
  assert.equal(readiness.costReviewStatus, 'provider_error');
  assert.equal(readiness.primaryBlocker?.code, 'MERCHIZE_INVOICE_LOOKUP_FAILED');
  assert.equal(readiness.primaryBlocker?.category, 'cost');
  assert.equal(readiness.primaryBlocker?.retryable, true);
});

test('fails closed on an invoice response outside the documented envelope', () => {
  const readiness = classifyMerchizeProductionReadiness(
    readyPayloads({
      fulfillmentInvoice: {
        message: 'Unexpected response shape.',
        data: {},
      },
    }),
  );

  assert.equal(readiness.status, 'pending');
  assert.equal(readiness.costReviewStatus, 'provider_error');
  assert.equal(readiness.primaryBlocker?.code, 'MERCHIZE_INVOICE_LOOKUP_FAILED');
});

test('does not convert an invoice error message into a product-mapping failure', () => {
  const readiness = classifyMerchizeProductionReadiness(
    readyPayloads({
      unfulfilledItems: {
        success: true,
        data: [
          {
            ffm_map_item_status: 'pending',
            ffm_mapped_catalog_sku: null,
            quantity: 1,
            catalogInfo: { sku: 'TEST-CATALOG-SKU' },
            variant: {
              is_active: true,
              is_deleted: false,
              sku: 'TEST-CATALOG-SKU',
              seller_sku: 'TEST-SELLER-SKU',
            },
          },
        ],
      },
      fulfillmentInvoice: {
        success: false,
        message: 'FIND_VARIANT_ERROR: there are some item not mapped.',
      },
    }),
  );

  assert.equal(readiness.itemReviewStatus, 'ready');
  assert.equal(readiness.costReviewStatus, 'provider_error');
  assert.ok(
    !readiness.blockers.some((blocker) => blocker.code === 'MERCHIZE_CATALOG_MAPPING_REQUIRED'),
  );
  assert.equal(readiness.primaryBlocker?.code, 'MERCHIZE_INVOICE_LOOKUP_FAILED');
});

test('ignores inactive flags buried in unrelated nested provider metadata', () => {
  const readiness = classifyMerchizeProductionReadiness(
    readyPayloads({
      unfulfilledItems: {
        success: true,
        data: [
          {
            ffm_map_item_status: 'pending',
            quantity: 1,
            product: { is_active: true, is_deleted: false, mapping_status: 'mapped' },
            variant: { is_active: true, is_deleted: false, sku: 'TEST-CATALOG-SKU' },
            history: { previous_product: { is_active: false, is_deleted: true } },
          },
        ],
      },
    }),
  );

  assert.equal(readiness.ready, true);
  assert.equal(readiness.itemReviewStatus, 'ready');
});

test('does not treat stale seller-product flags as current variant unavailability', () => {
  const readiness = classifyMerchizeProductionReadiness(
    readyPayloads({
      unfulfilledItems: {
        success: true,
        data: [
          {
            ffm_map_item_status: 'pending',
            catalogInfo: { sku: 'TEST-CATALOG-SKU' },
            quantity: 1,
            product: { is_active: false, is_deleted: true, mapping_status: 'unmapped' },
            variant: { is_active: true, is_deleted: false, sku: 'TEST-CATALOG-SKU' },
          },
        ],
      },
    }),
  );

  assert.equal(readiness.ready, true);
  assert.equal(readiness.itemReviewStatus, 'ready');
  assert.ok(!readiness.blockers.some((blocker) => blocker.category === 'items'));
});

test('does not require artwork when every direct product explicitly opts out', () => {
  const readiness = classifyMerchizeProductionReadiness(
    readyPayloads({
      detail: {
        success: true,
        data: {
          validate_shipping_address: 'valid',
          artwork_status: 'missing',
          order_status: 'open',
          paid_at: '2026-07-20T12:00:00.000Z',
        },
      },
      unfulfilledItems: {
        success: true,
        data: [
          {
            quantity: 1,
            product: {
              is_active: true,
              is_deleted: false,
              mapping_status: 'mapped',
              no_need_artworks: true,
            },
            variant: { is_active: true, is_deleted: false, sku: 'TEST-CATALOG-SKU' },
          },
        ],
      },
    }),
  );

  assert.equal(readiness.ready, true);
  assert.equal(readiness.artworkReviewStatus, 'not_required');
  assert.ok(!readiness.blockers.some((blocker) => blocker.category === 'artwork'));
});

test('does not infer missing production artwork for a resolved catalog-backed item', () => {
  const readiness = classifyMerchizeProductionReadiness(
    readyPayloads({
      detail: {
        success: true,
        data: {
          validate_shipping_address: 'valid',
          artwork_status: 'missing',
          order_status: 'open',
          paid_at: '2026-07-20T12:00:00.000Z',
        },
      },
      unfulfilledItems: {
        success: true,
        data: [
          {
            ffm_map_item_status: 'pending',
            catalogInfo: { sku: 'TEST-CATALOG-SKU' },
            quantity: 1,
            product: {
              is_active: false,
              is_deleted: true,
              mapping_status: 'unmapped',
              no_need_artworks: false,
            },
            variant: { is_active: true, is_deleted: false, sku: 'TEST-CATALOG-SKU' },
          },
        ],
      },
    }),
  );

  assert.equal(readiness.ready, true);
  assert.equal(readiness.artworkReviewStatus, 'catalog_managed');
  assert.ok(!readiness.blockers.some((blocker) => blocker.category === 'artwork'));
});

test('treats the observed numeric zero invoice as a non-blocking pre-push placeholder', () => {
  const readiness = classifyMerchizeProductionReadiness(
    readyPayloads({
      fulfillmentInvoice: {
        success: true,
        data: [
          {
            code: 'RX-TEST',
            external_number: 'ORD-TEST',
            identifier: 'codexchristi-shop',
            fulfillment_cost: 0,
          },
        ],
      },
    }),
  );

  assert.equal(readiness.status, 'ready');
  assert.equal(readiness.ready, true);
  assert.equal(readiness.costReviewStatus, 'awaiting_fulfillment');
  assert.ok(!readiness.blockers.some((blocker) => blocker.category === 'cost'));
});

test('treats successful invoice data without a cost object as awaiting fulfillment', () => {
  const readiness = classifyMerchizeProductionReadiness(
    readyPayloads({
      fulfillmentInvoice: {
        success: true,
        data: [
          {
            code: 'RX-TEST',
            external_number: 'ORD-TEST',
            identifier: 'codexchristi-shop',
            fulfillment_cost: null,
          },
        ],
      },
    }),
  );

  assert.equal(readiness.status, 'ready');
  assert.equal(readiness.costReviewStatus, 'awaiting_fulfillment');
  assert.equal(readiness.primaryBlocker, null);
});

test('recognizes provider push evidence instead of requiring another push command', () => {
  const readiness = classifyMerchizeProductionReadiness(
    readyPayloads({
      detail: {
        success: true,
        data: {
          validate_shipping_address: 'valid',
          artwork_status: 'ready',
          order_status: 'open',
          paid_at: '2026-07-20T12:00:00.000Z',
          push_to_fulfillment_progress: 'pushed',
        },
      },
      sendToFulfillment: { success: true, data: { pushed: true, is_failed: false } },
      unfulfilledItems: { success: true, data: [] },
      buyerAddressMismatchFields: null,
    }),
  );

  assert.equal(readiness.status, 'already_pushed');
  assert.equal(readiness.providerPushState, 'pushed');
  assert.ok(
    !readiness.blockers.some((blocker) => blocker.code === 'MERCHIZE_PROVIDER_ADDRESS_NOT_CHECKED'),
  );
});

test('failed, missing, truncated and unfamiliar responses cannot clear a release check', () => {
  for (const [field, code] of [
    ['unfulfilledItems', 'MERCHIZE_ITEMS_UNAVAILABLE'],
    ['requireAttention', 'MERCHIZE_ATTENTION_CHECK_UNVERIFIED'],
  ] as const) {
    for (const reply of [
      null, { success: false, data: [] }, { success: true, data: {} },
      { success: true, data: [null] }, { success: true, data: [], total: 1 },
    ]) {
      const result = classifyMerchizeProductionReadiness(readyPayloads({ [field]: reply }));
      assert.equal(result.ready, false);
      assert.equal(result.primaryBlocker?.code, code);
    }
  }
  const unavailable = classifyMerchizeProductionReadiness(
    readyPayloads({ unfulfilledItems: { success: true, data: [] } }),
  );
  assert.equal(unavailable.primaryBlocker?.code, 'MERCHIZE_ITEMS_UNAVAILABLE');
});

test('release compares all production SKUs and quantities, not storefront codes', () => {
  const providerLines = [
    { _id: '1', sku: 'SELLER-M', ffm_mapped_catalog_sku: 'TEST-M', quantity: 1 },
    { _id: '2', sku: 'SELLER-XL', ffm_mapped_catalog_sku: 'TEST-XL', quantity: '2' },
  ];
  const expectedItems = [{ sku: 'TEST-XL', quantity: 2 }, { sku: 'TEST-M', quantity: 1 }];
  const verify = (lines: unknown[], expected: typeof expectedItems | null = expectedItems) =>
    classifyMerchizeProductionReadiness(readyPayloads({
      expectedItems: expected, unfulfilledItems: { success: true, data: lines },
    }));
  assert.equal(verify(providerLines).ready, true);
  for (const items of [
    providerLines.slice(0, 1),
    [...providerLines, { ...providerLines[0], _id: '3' }],
    [providerLines[0], { ...providerLines[1], ffm_mapped_catalog_sku: 'OTHER-XL' }],
    [providerLines[0], { ...providerLines[1], quantity: 1 }],
  ]) {
    assert.equal(verify(items).primaryBlocker?.code, 'MERCHIZE_RELEASE_ITEMS_MISMATCH');
  }
  assert.equal(verify([providerLines[0], { ...providerLines[1], quantity: undefined }])
    .primaryBlocker?.code, 'MERCHIZE_RELEASE_ITEMS_UNVERIFIED');
  assert.equal(verify(providerLines, null).primaryBlocker?.code, 'MERCHIZE_RELEASE_ITEMS_UNVERIFIED');
});

test('unknown or future order dates block both automatic and age-override releases', () => {
  const base = readyPayloads();
  for (const paid_at of [undefined, 'invalid', '2026-02-30T12:00:00Z', '2026-07-22T12:00:00Z']) {
    const detail = { success: true, data: { ...base.detail.data, paid_at } };
    const result = classifyMerchizeProductionReadiness({
      ...base, detail, allowStaleOrderManualRelease: true,
    });
    assert.equal(result.ready, false);
    assert.equal(result.primaryBlocker?.code, 'MERCHIZE_ORDER_AGE_UNVERIFIED');
  }
  const old = classifyMerchizeProductionReadiness({
    ...base, detail: { success: true, data: { ...base.detail.data, created: '2026-07-01T12:00:00Z' } },
  });
  assert.equal(old.status, 'manual_release_required');
});

test('failed and contradictory push reads cannot approve or verify a release', () => {
  for (const sendToFulfillment of [
    { success: false, data: { pushed: true } },
    { success: true, data: {} },
    { success: true, data: { pushed: true, is_failed: true } },
    { success: true, data: { pushed: true, is_pushed: false } },
  ]) {
    const result = classifyMerchizeProductionReadiness(readyPayloads({ sendToFulfillment }));
    assert.equal(result.ready, false);
    assert.equal(result.providerPushState, 'unknown');
    assert.equal(result.primaryBlocker?.code, 'MERCHIZE_PUSH_STATE_UNVERIFIED');
  }
});

test('recognizes the delivered-order is_pushed send-state shape', () => {
  const readiness = classifyMerchizeProductionReadiness(
    readyPayloads({
      sendToFulfillment: {
        success: true,
        data: {
          is_failed: false,
          is_pushed: true,
        },
      },
    }),
  );

  assert.equal(readiness.status, 'already_pushed');
  assert.equal(readiness.providerPushState, 'pushed');
});

test('blocks automatic release when the saved effective address cannot be compared', () => {
  const readiness = classifyMerchizeProductionReadiness(
    readyPayloads({
      buyerAddressMismatchFields: null,
    }),
  );

  assert.equal(readiness.ready, false);
  assert.equal(readiness.addressReadbackStatus, 'not_checked');
  assert.ok(
    readiness.blockers.some((blocker) => blocker.code === 'MERCHIZE_PROVIDER_ADDRESS_NOT_CHECKED'),
  );
});
