import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { adminOrderDetailsPath, getAdminOrderBackLink } from '@/lib/admin/admin-paths';
import { CODEX_CHRISTI_FULFILLMENT_IDENTIFIER as identifier } from '@/lib/merchizeFulfillmentOps/fulfillmentIdentifier';
import { checkUnconfirmedMerchizeImport } from '../checkUnconfirmedMerchizeImport';
import { getAdminPaidOrderRecoveryDetail } from '../adminPaidOrderRecovery';
import { checkConfirmedImportLink } from './confirmedImportLink';
import type { Row } from './inMemoryTable';

export type ImportedOrderFixture = {
  _id: string;
  external_number: string;
  identifier: string;
  items: { merchize_sku: string; quantity: number }[];
};

export async function checkTimedOutImportLookup(
  t: TestContext,
  ledger: Row[],
  registered: Row[],
  imported: ImportedOrderFixture,
) {
  const [paid] = ledger;
  const ref = paid.djangoOrderIntentOrderId;
  assert.equal(typeof ref, 'string');
  assert.ok(typeof ref === 'string' && ref.startsWith('ORD-'));
  assert.notEqual(ref, paid.orderToken);
  assert.notEqual(ref, paid.djangoPaymentSaveCustomId);
  assert.equal(paid.lastErrorCode, 'DJANGO_OUTCOME_UNCERTAIN');
  assert.equal(typeof paid.canonicalOrderSnapshotVersion, 'string');
  assert.equal(typeof paid.canonicalOrderSnapshotHash, 'string');
  const token = String(paid.orderToken);
  const version = (paid.updatedAt as Date).toISOString();
  const checkOrder = () => checkUnconfirmedMerchizeImport(token, version);
  await t.test('order details links keep recovery filters and reject off-site returns', () => {
    const queue = '/admin/shop/paid-order-recovery?search=fixture&status=attention&page=2&pageSize=10';
    const link = new URL(adminOrderDetailsPath(token, queue), 'https://admin.example.test');
    assert.equal(link.pathname, `/admin/shop/orders/${token}`);
    assert.equal(getAdminOrderBackLink(link.searchParams.get('back')).href, queue);
    for (const target of ['https://external.example.test', '//external.example.test', '/admin/logout']) {
      assert.equal(getAdminOrderBackLink(target).href, '/admin/shop/paid-order-recovery');
    }
  });
  await t.test(
    'opening Paid Order Recovery offers a check, not a retry or release',
    async (sub) => {
      const wire = sub.mock.method(globalThis, 'fetch', () => assert.fail('Unexpected request'));
      const result = await getAdminPaidOrderRecoveryDetail(token);
      assert.equal(result?.detail.importReviewVersion, version);
      assert.equal(result.detail.hasSavedHandoffConfirmation, false);
      assert.equal(result.detail.retryMode, 'none');
      assert.equal(result.detail.requiresManualRelease, false);
      assert.equal(result.row.orderToken, token);
      assert.equal(await getAdminPaidOrderRecoveryDetail(token.slice(0, -1)), null);
      assert.equal(wire.mock.callCount(), 0);
    },
  );
  const cases: Array<[string, unknown, boolean]> = [
    ['matched order, including both sizes', imported, true],
    ['matched but on hold (existence only)', { ...imported, order_status: 'on_hold' }, true],
    ['no order returned', null, false],
    ['different external number', { ...imported, external_number: 'ORD-OTHER' }, false],
    ['different identifier', { ...imported, identifier: 'other-shop' }, false],
    ['identifier not returned', { ...imported, identifier: undefined }, false],
    ['no actionable order ID', { ...imported, _id: null }, false],
    ['deleted supplier record', { ...imported, is_deleted: true }, false],
    ['malformed line', { ...imported, items: [null] }, false],
    ['multiple candidates', [imported, { ...imported, _id: 'another-order' }], false],
    ['one size missing', { ...imported, items: imported.items.slice(1) }, false],
    [
      'different SKU',
      { ...imported, items: [{ ...imported.items[0], merchize_sku: 'OTHER' }, imported.items[1]] },
      false,
    ],
    [
      'different quantity',
      { ...imported, items: [{ ...imported.items[0], quantity: 2 }, imported.items[1]] },
      false,
    ],
  ];
  const check = async (name: string, reply: () => Response, match: boolean) => {
    await t.test('read-only lookup: ' + name, async (sub) => {
      const wire = sub.mock.method(globalThis, 'fetch', async () => reply());
      assert.equal(await checkOrder(), match ? 'matched' : 'review');
      assert.equal(wire.mock.callCount(), 1);
      const [input, init] = wire.mock.calls[0].arguments as unknown as Parameters<typeof fetch>;
      const url = new URL(String(input));
      assert.equal(url.origin, 'https://storefront.example.test');
      assert.equal(url.pathname, '/order/external/orders/order-detail');
      assert.deepEqual(
        [...url.searchParams],
        [
          ['external_number', ref],
          ['identifier', identifier],
        ],
      );
      assert.equal(init?.method, 'GET');
      assert.equal(init.body, undefined);
    });
  };
  for (const [name, data, match] of cases)
    await check(name, () => Response.json({ success: true, data }), match);
  await check(
    'failed envelope with matching nested data',
    () => Response.json({ success: false, data: imported }),
    false,
  );
  await check(
    'error alongside matching data',
    () =>
      Response.json({
        success: true,
        error: 'fixture conflict',
        data: imported,
      }),
    false,
  );
  await check(
    'HTTP error with matching data',
    () =>
      Response.json(
        {
          success: true,
          data: imported,
        },
        { status: 503 },
      ),
    false,
  );
  await check('empty reply', () => new Response(null), false);
  for (const [description, table, shadow] of [
    [
      'another payment uses the same external reference',
      ledger,
      { orderToken: 'other', djangoOrderIntentOrderId: ref },
    ],
    [
      'existing registered supplier ID under another token',
      registered,
      { orderToken: 'other', merchizeOrderId: imported._id },
    ],
    [
      'this order already has registered release evidence',
      registered,
      { orderToken: token, pushVerifiedAt: new Date() },
    ],
  ] as const) {
    await t.test(description, async (sub) => {
      table.push(shadow);
      sub.after(() => {
        table.pop();
      });
      sub.mock.method(globalThis, 'fetch', async () =>
        Response.json({ success: true, data: imported }),
      );
      assert.equal(await checkOrder(), 'review');
    });
  }
  await check(
    'provider is still indexing',
    () => Response.json({ success: true, message: 'Order is being processed', data: imported }),
    false,
  );
  for (const [field, value] of Object.entries({
    canonicalOrderSnapshotHash: 'wrong-hash',
    canonicalOrderSnapshot: null,
    djangoOrderIntentOrderId: null,
    djangoPaymentSaveCustomId: '',
    capturePayload: null,
    merchizeFulfillmentResponsePayload: {
      status: 201,
      success: true,
      data: {
        processing_status: 'completed',
        error_message: 'Order created but details not available',
      },
    },
    postProcessingLockExpiresAt: new Date(Date.now() + 60_000),
    status: 'refunded',
    processingCompletedAt: new Date(),
  })) {
    await t.test('no provider call for ineligible ledger evidence: ' + field, async (sub) => {
      const previous = { ...paid };
      sub.after(() => {
        if (field in previous) paid[field] = previous[field];
        else delete paid[field];
      });
      paid[field] = value;
      const wire = sub.mock.method(globalThis, 'fetch', () => assert.fail('Unexpected request'));
      assert.equal(await checkOrder(), 'review');
      assert.equal(wire.mock.callCount(), 0);
    });
  }
  await t.test('a changed ledger version discards an otherwise exact result', async (sub) => {
    const original = paid.updatedAt as Date;
    sub.after(() => {
      paid.updatedAt = original;
    });
    sub.mock.method(globalThis, 'fetch', async () => {
      paid.updatedAt = new Date(original.getTime() + 1);
      return Response.json({ success: true, data: imported });
    });
    assert.equal(await checkOrder(), 'review');
  });
  await check(
    'timeout',
    () => {
      throw new DOMException('Lost read reply', 'TimeoutError');
    },
    false,
  );
  await checkConfirmedImportLink(t, paid, imported);
}
