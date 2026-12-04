import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { getAdminPaidOrderRecoveryDetail } from '../adminPaidOrderRecovery';
import { linkExistingMerchizeOrder } from '../linkExistingMerchizeOrder';
import { pushMerchizeFulfillmentOrderToProduction } from '@/lib/merchizeFulfillmentOps/pushMerchizeFulfillmentOrderToProduction';
import type { ImportedOrderFixture } from './timedOutImportLookup';
import { fixtureTable, type Row } from './inMemoryTable';

export async function checkConfirmedImportLink(
  t: TestContext,
  paid: Row,
  imported: ImportedOrderFixture,
) {
  await t.test(
    'link only a Django-confirmed exact match and leave release blocked',
    async (sub) => {
      const before = global.__merchizeFulfillmentOpsPrisma__;
      const originalEvidence = paid.merchizeFulfillmentResponsePayload;
      sub.after(() => {
        global.__merchizeFulfillmentOpsPrisma__ = before;
        paid.merchizeFulfillmentResponsePayload = originalEvidence;
      });
      const data = {
        id: '461582f7-5cb1-4b28-958c-4fd85f055bda',
        processing_status: 'completed',
        error_message: 'Order created but details not available',
        order_payment_custom_id: paid.djangoPaymentSaveCustomId,
        order_intent_id: paid.djangoOrderIntentUuid,
        order_intent_order_id: imported.external_number,
        response_data: {
          success: true,
          data: {
            _id: 'import-job-not-the-order-id',
            data: { order_id: imported.external_number, identifier: imported.identifier },
          },
        },
      };
      const marker = {
        version: 1,
        operation: 'fulfillment_handoff',
        id: '462fb930-6324-4c98-bfde-4ed1a68d56ab',
        outcome: 'acknowledged',
        startedAt: '2026-01-01T12:00:00.000Z',
        finishedAt: '2026-01-01T12:00:01.000Z',
      };
      const proof = { status: 201, success: true, data, _nextDjangoAttempt: marker };
      let changeLedgerDuringRead = false;
      let supplier: Row | null = imported;
      const wire = sub.mock.method(
        globalThis,
        'fetch',
        async (input: RequestInfo | URL, init?: RequestInit) => {
          assert.equal(new URL(String(input)).pathname, '/order/external/orders/order-detail');
          assert.equal(init?.method, 'GET');
          if (changeLedgerDuringRead)
            paid.updatedAt = new Date((paid.updatedAt as Date).getTime() + 1);
          return Response.json({ success: true, data: supplier });
        },
      );
      const log: Row[] = [],
        registered: Row[] = [];
      const actions = fixtureTable(log);
      let serial = Promise.resolve<unknown>(null);
      let serializationConflict = false;
      const fake = {
        $transaction: (
          run: (tx: unknown) => Promise<unknown>,
          options: { isolationLevel: string },
        ) => {
          assert.equal(options.isolationLevel, 'Serializable');
          if (serializationConflict) {
            serializationConflict = false;
            return Promise.reject(
              Object.assign(new Error('fake serialization conflict'), { code: 'P2034' }),
            );
          }
          serial = serial.then(() => run(fake));
          return serial;
        },
        merchizeFulfillmentOrder: fixtureTable(registered),
        merchizeFulfillmentAdminAction: {
          ...actions,
          findMany: async () => log,
          create: async ({ data }: { data: Row }) => {
            assert.ok(!log.some((entry) => entry.id === data.id));
            return actions.create({ data });
          },
        },
      };
      global.__merchizeFulfillmentOpsPrisma__ = fake as unknown as NonNullable<typeof before>;
      const orderToken = String(paid.orderToken),
        version = (paid.updatedAt as Date).toISOString();
      const submit = () => linkExistingMerchizeOrder(orderToken, version, 'fixture-admin');
      assert.equal(
        await submit(),
        'django_review',
        'An exact Merchize match after a lost Django reply is not linkable',
      );
      assert.equal(log.length, 0);
      paid.merchizeFulfillmentResponsePayload = proof;
      const detail = (await getAdminPaidOrderRecoveryDetail(orderToken))?.detail;
      assert.equal(detail?.hasSavedHandoffConfirmation, true);
      assert.equal(detail.retryMode, 'none');
      assert.equal(detail.requiresManualRelease, false);
      supplier = { ...imported, identifier: 'unrelated' };
      assert.equal(await submit(), 'review');
      supplier = imported;
      for (const evidence of [
        null,
        paid.djangoPaymentSaveResponsePayload,
        { ...proof, status: 409 },
        { ...proof, _nextDjangoAttempt: { ...marker, outcome: 'uncertain' } },
        { ...proof, _nextDjangoAttempt: { ...marker, id: 'invalid' } },
        ...[
          { processing_status: 'failed' },
          { response_data: { success: false } },
          { order_payment_custom_id: 'other' },
          { order_payment_custom_id: null },
          { order_intent_order_id: 'ORD-OTHER' },
          { order_intent_id: 'other' },
          { order_intent_order_id: null, response_data: {} },
          { response_data: { data: { data: { order_id: 'ORD-OTHER' } } } },
          { request_data: { identifier: 'other' } },
          { provider_order_id: 'other' },
        ].map((fields) => ({ ...proof, data: { ...data, ...fields } })),
      ]) {
        paid.merchizeFulfillmentResponsePayload = evidence;
        assert.notEqual(await submit(), 'linked');
        assert.equal(log.length, 0);
      }
      paid.merchizeFulfillmentResponsePayload = proof;
      const originalVersion = paid.updatedAt;
      changeLedgerDuringRead = true;
      try {
        assert.equal(await submit(), 'review');
        assert.equal(log.length, 0);
      } finally {
        changeLedgerDuringRead = false;
        paid.updatedAt = originalVersion;
      }
      const readsBefore = wire.mock.callCount();
      serializationConflict = true;
      assert.deepEqual(await Promise.all([submit(), submit()]), ['linked', 'linked']);
      assert.equal(wire.mock.callCount(), readsBefore + 2);
      assert.equal(log.length, 1);
      assert.equal(log[0].actor, 'fixture-admin');
      assert.equal(log[0].status, 'linked_release_blocked');
      assert.equal((log[0].metadata as Row).merchizeOrderId, imported._id);
      assert.equal((log[0].metadata as Row).djangoProcessingId, data.id);
      assert.equal((log[0].metadata as Row).confirmationSource, 'payment_ledger_django_handoff');
      assert.equal(registered.length, 0);
      const recovered = await getAdminPaidOrderRecoveryDetail(orderToken);
      assert.ok(recovered?.detail.importLinkedAt);
      assert.equal(recovered.detail.retryMode, 'none');
      assert.equal(
        recovered.detail.activity.filter((e) => e.label === 'Existing Merchize order linked')
          .length,
        1,
      );
      paid.merchizeFulfillmentResponsePayload = {
        status: 201,
        success: true,
        data: { ...data, response_data: null },
      };
      assert.equal(
        await submit(),
        'linked',
        'The same legacy completed receipt needs no attempt marker or optional supplier detail',
      );
      paid.merchizeFulfillmentResponsePayload = {
        ...proof,
        data: { ...data, id: 'c46cafdd-bfd9-4d20-a5e2-2f2f8ff2fa52' },
      };
      assert.equal(await submit(), 'review');
      assert.equal(log.length, 1);
      // Even a later Ops registration cannot turn this reconciliation into a first push.
      registered.push({
        orderToken,
        merchizeOrderId: imported._id,
        merchizeExternalOrderNumber: imported.external_number,
      });
      const beforePush = wire.mock.callCount();
      await assert.rejects(
        pushMerchizeFulfillmentOrderToProduction({
          orderToken,
          merchizeExternalOrderNumber: imported.external_number,
        }),
        { code: 'MERCHIZE_LINKED_RELEASE_BLOCKED' },
      );
      assert.equal(wire.mock.callCount(), beforePush);
    },
  );
}
