import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext, describe } from 'node:test';
import { checkPayPalScanLog } from '../../../scripts/deployment/check-paypal-scan-log.mjs';
import { finalizeCanonicalOrderSnapshot } from '@/lib/paypal/orderSnapshot/canonicalize';
import type { CanonicalOrderSnapshotDraft } from '@/lib/paypal/orderSnapshot/types';
import { buildRegistrationSummaries } from './merchizeMapper';
import {
  canManuallyConfirmMerchizeAddressStatus,
  classifyMerchizeProductionReadiness,
  getMerchizeAddressValidationEvidence,
} from './productionReadiness';
import { projectAdminProviderTimeline } from './adminProviderTimeline';
import {
  adminDeliveryQueueHref,
  adminDeliveryQueueWhere,
  countAdminDeliveryQueue,
  normalizeAdminDeliveryFilters,
  projectAdminDeliveryRow,
  readAdminDeliveryQueue,
} from './adminDeliveryQueue';
import { adminOrderDetailsPath, getAdminOrderBackLink } from '@/lib/admin/admin-paths';
import {
  countOpenAdminPaidOrderRecoveryRows,
  listAdminPaidOrderRecoveryRows,
  normalizePaidOrderRecoveryFilters,
} from '@/lib/paypal/txLedger/adminPaidOrderRecovery';
import { projectAdminShipmentHistory, resolveAdminShipmentPackage } from './adminPackageProgress';
import { getMerchizePackageShipmentHistory } from './merchizeClient';
import {
  getMerchizeBuyerAddressExpectationFromLedger,
  getMerchizeBuyerAddressMismatchFields,
} from './addressCorrectionVerification';
import { applyMerchizeFulfillmentAddressCorrection } from './applyMerchizeFulfillmentAddressCorrection';
import { runPaidFulfillmentProcessing } from '@/lib/paypal/txLedger/runPaidFulfillmentProcessing';
import {
  CUSTOMER_ADDRESS_CORRECTION_ACTOR,
  CUSTOMER_ADDRESS_CORRECTION_REQUESTED,
  CUSTOMER_ADDRESS_CORRECTION_REVIEW,
} from '@/lib/shop/checkout/customerAddressCorrection';
import {
  readCustomerFulfillmentHold,
  savedFulfillmentHoldCheck,
} from '@/lib/shop/checkout/readCustomerFulfillmentHold';
import { projectCustomerFulfillmentMilestone } from '@/lib/shop/checkout/readCustomerFulfillmentMilestone';
import { MERCHIZE_FULFILLMENT_CANCELED_CODE, MERCHIZE_ORDER_ON_HOLD } from './status';
import {
  reconcileMerchizeOrderHolds,
  type HoldLookupOrder,
  type HoldReader,
} from './merchizeOrderHold';
import { runMerchizeFulfillmentLifecycleScanner } from './fulfillmentLifecycleScanner';
import { pushMerchizeFulfillmentOrderToProduction } from './pushMerchizeFulfillmentOrderToProduction';
import {
  classifyMerchizePushVerificationEvidence,
  verifyMerchizeFulfillmentPush,
} from './verifyMerchizeFulfillmentPush';
import { fixtureTable, matches, type Row } from '@/lib/paypal/txLedger/testFixtures/inMemoryTable';
import { NextRequest } from 'next/server';
import { SendMailClient } from 'zeptomail';
import { POST } from '@/app/api/jobs/paypal-tx-ledger-recovery-scan/route';
import {
  enqueueCustomerFulfillmentMilestoneNotification,
  resendCustomerNotification,
  sendPendingCustomerNotifications,
  trySendQueuedUrgentCustomerNotification,
} from '@/lib/paypal/txLedger/customerNotificationOutbox';
import { runPayPalRecoveryScanner } from '@/lib/paypal/txLedger/recoveryScanner';
import { reconcileVerifiedFulfillmentRelease } from '@/lib/paypal/txLedger/reconcileVerifiedFulfillmentRelease';
import { VERIFIED_MERCHIZE_DELIVERY_STATUS } from './customerTracking';
import { readExternalOrderProgress } from './externalOrderProgress';
import { readSupplierInvoice } from './supplierInvoice';
import { notifyMerchizeLifecycle, pickCustomerLifecycleNotice } from './notifyMerchizeLifecycle';
import { readLocalFirstPushReview } from './localFirstPushReview';
import { commitCaptureWithNotice } from '@/lib/paypal/txLedger/commitCaptureWithNotice';
import { readScheduledRecoveryHealth } from '@/lib/paypal/txLedger/scheduledRecoveryHealth';
import { setupMixedSizeCheckout } from '@/lib/paypal/txLedger/testFixtures/mixedSizeCheckout';
import {
  ADMIN_NOTIFICATION_TYPE,
  sendPendingAdminRecoveryNotifications,
  sendPendingAdminRecoveryNotificationsForOrder,
} from '@/lib/paypal/txLedger/adminNotificationOutbox';
import { isMerchizeFulfillmentPushEnabled } from './pushPolicy';
import { spawnSync } from 'node:child_process';
import { build } from 'esbuild';
import { getAddressCorrectionFeedback } from './addressCorrectionFeedback';

test('Leaseweb cron log check distinguishes success, partial runs, failures, and missed runs', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'paypal-cron-fixture-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const log = join(dir, 'cron.log');
  const now = new Date('2026-12-03T09:00:00Z');
  const header = 'PayPal reconciliation then recovery (curl exit / HTTP)\n';
  const success = header + '0 200\n0 200\n';
  const check = () => checkPayPalScanLog(log, () => +now);
  function write(text: string, ageMinutes = 0) {
    const time = new Date(+now - ageMinutes * 60_000);
    writeFileSync(log, text);
    utimesSync(log, time, time);
  }

  assert.equal(check().status, 'missing');
  write(success);
  assert.deepEqual(check(), {
    status: 'ok', updatedUtc: now.toISOString(), reconciliation: 'ok', recovery: 'ok',
  });
  write(success + header + '0 200\n0 207\n');
  assert.equal(check().status, 'partial');
  assert.equal(check().recovery, 'partial');
  write(success + header + '28 000\n0 200\n');
  assert.equal(check().status, 'failed');
  assert.equal(check().reconciliation, 'failed');
  write(success + 'PayPal scanner or credential unavailable\n');
  assert.equal(check().status, 'failed');
  write(success + header + '0 200\n');
  assert.equal(check().status, 'incomplete');
  write(success, 35);
  assert.equal(check().status, 'overdue');
  write(success, -1);
  assert.equal(check().status, 'invalid-clock');

  const timedHeader = '2026-12-03T01:00:00-08:00 PayPal reconciliation then recovery\n';
  write(timedHeader + '0 200\n0 200\n');
  assert.deepEqual(check(), {
    status: 'ok', updatedUtc: now.toISOString(), reconciliation: 'ok', recovery: 'ok',
  });
  write(timedHeader.replace('01:00', '00:00') + '0 200\n0 200\n');
  assert.equal(check().status, 'overdue', 'A newer file timestamp cannot make an old run fresh');
  write(timedHeader + '0 207\n0 200\n');
  assert.equal(check().reconciliation, 'partial');
  write(success + 'PayPal container settings check failed\n');
  assert.equal(check().status, 'failed');

  const cli = 'scripts/deployment/check-paypal-scan-log.mjs';
  write(success, 0);
  utimesSync(log, new Date(), new Date());
  assert.equal(JSON.parse(execFileSync(process.execPath, [cli, log], { encoding: 'utf8' })).status, 'ok');
  assert.throws(
    () => execFileSync(process.execPath, [cli, join(dir, 'missing.log')], { encoding: 'utf8' }),
    { status: 1, stdout: '{"status":"missing"}\n' },
  );
});

describe('Merchize push policy', () => {
  test('production release requires an explicit enabled setting', (t) => {
    const previous = process.env.MERCHIZE_FULFILLMENT_PUSH_ENABLED;
    t.after(() => {
      if (previous === undefined) delete process.env.MERCHIZE_FULFILLMENT_PUSH_ENABLED;
      else process.env.MERCHIZE_FULFILLMENT_PUSH_ENABLED = previous;
    });
    delete process.env.MERCHIZE_FULFILLMENT_PUSH_ENABLED;
    assert.equal(isMerchizeFulfillmentPushEnabled(), false);
    for (const value of ['', ' ', 'false']) {
      process.env.MERCHIZE_FULFILLMENT_PUSH_ENABLED = value;
      assert.equal(isMerchizeFulfillmentPushEnabled(), false);
    }
    process.env.MERCHIZE_FULFILLMENT_PUSH_ENABLED = 'true';
    assert.equal(isMerchizeFulfillmentPushEnabled(), true);
    process.env.MERCHIZE_FULFILLMENT_PUSH_ENABLED = 'maybe';
    assert.throws(isMerchizeFulfillmentPushEnabled);
  });
});

describe('Address correction feedback', () => {
  function assertNotReleaseApproval(message: string) {
    assert.doesNotMatch(message, /\bpassed\b|\breleased\b|\bin production\b/iu);
  }

  test('a correction saved for initial import does not claim a provider update or passed check', () => {
    for (const readiness of [undefined, null, { ok: false } as const]) {
      assert.deepEqual(getAddressCorrectionFeedback({ providerUpdated: false, readiness }), {
        tone: 'success',
        message: 'Address correction and receipt were saved for the initial provider import.',
      });
    }
  });

  test('only a successful ready check reports readiness passed without claiming production release', () => {
    const result = getAddressCorrectionFeedback({
      providerUpdated: true,
      readiness: { ok: true, readiness: { ready: true } },
    });
    assert.equal(result.tone, 'success');
    assert.match(result.message, /Production readiness passed/u);
    assert.doesNotMatch(result.message, /\breleased\b|\bin production\b/iu);
  });

  test('a blocked order keeps its useful reason and warning', () => {
    const result = getAddressCorrectionFeedback({
      providerUpdated: true,
      readiness: {
        ok: true,
        readiness: {
          ready: false,
          primaryBlocker: { message: '  Address validation is pending.  ' },
        },
      },
    });
    assert.equal(result.tone, 'warning');
    assert.match(result.message, /The order remains blocked: Address validation is pending\.$/u);
    assertNotReleaseApproval(result.message);
  });

  test('a blocked order without a useful reason still warns that checks are incomplete', () => {
    for (const primaryBlocker of [undefined, null, {}, { message: null }, { message: '   ' }]) {
      const result = getAddressCorrectionFeedback({
        providerUpdated: true,
        readiness: { ok: true, readiness: { ready: false, primaryBlocker } },
      });
      assert.equal(result.tone, 'warning');
      assert.match(result.message, /The order remains blocked: readiness checks are incomplete\.$/u);
      assertNotReleaseApproval(result.message);
    }
  });

  test('a failed check preserves the saved correction without exposing raw failure details', () => {
    const failed = {
      ok: false as const,
      errorCode: 'FIXTURE_PRIVATE_ERROR',
      errorMessage: 'fixture-private-provider-body',
      readiness: { ready: true },
    };
    const result = getAddressCorrectionFeedback({ providerUpdated: true, readiness: failed });
    assert.equal(result.tone, 'warning');
    assert.match(result.message, /corrected receipt were updated/u);
    assert.match(result.message, /We couldn’t confirm that the order is ready for production/u);
    assert.match(result.message, /Refresh Merchize state before releasing/u);
    assert.doesNotMatch(result.message, /FIXTURE_PRIVATE_ERROR|fixture-private-provider-body/u);
    assertNotReleaseApproval(result.message);
  });

  test('a missing check cannot turn a completed correction into readiness approval', () => {
    for (const readiness of [undefined, null]) {
      const result = getAddressCorrectionFeedback({ providerUpdated: true, readiness });
      assert.equal(result.tone, 'warning');
      assert.match(result.message, /We couldn’t confirm that the order is ready for production/u);
      assert.match(result.message, /Refresh Merchize state/u);
      assertNotReleaseApproval(result.message);
    }
  });

  test('the real address form displays warning feedback and refreshes without calling its server action', async () => {
    const bundled = await build({
      stdin: {
        resolveDir: process.cwd(),
        loader: 'tsx',
        contents: `
        const assert = require('node:assert/strict');
        const forbid = () => assert.fail('Address feedback checks cannot use the network');
        globalThis.fetch = forbid;
        for (const name of ['node:http', 'node:https']) {
          const module = require(name); module.request = forbid; module.get = forbid;
        }
        const net = require('node:net');
        net.connect = net.createConnection = net.Socket.prototype.connect = forbid;
        require('node:tls').connect = forbid;
        const dns = require('node:dns');
        dns.lookup = dns.resolve = dns.promises.lookup = dns.promises.resolve = forbid;
        const { JSDOM } = require('jsdom');
        const dom = new JSDOM('<!doctype html><html><body><div id="app"></div></body></html>', {
          url: 'https://admin.example.test', pretendToBeVisual: true,
        });
        globalThis.window = dom.window; globalThis.document = dom.window.document;
        for (const name of ['HTMLElement', 'HTMLInputElement', 'HTMLTextAreaElement', 'HTMLFormElement', 'Event', 'Node'])
          globalThis[name] = dom.window[name];
        Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, configurable: true });
        globalThis.IS_REACT_ACT_ENVIRONMENT = true;
        const React = require('react');
        const { act } = React;
        const { createRoot } = require('react-dom/client');
        const fixture = globalThis.__addressFeedbackFixture = {
          result: null, actions: [], warnings: [], successes: [], errors: [], dismissals: [], refreshes: 0,
        };
        const { getAddressCorrectionFeedback } = require('./src/lib/merchizeFulfillmentOps/addressCorrectionFeedback');
        const { default: Form } = require('./src/components/UI/Admin/dashboard/PaidOrderRecoveryAddressOverrideForm');
        const root = createRoot(document.getElementById('app'));
        const settle = () => new Promise(resolve => setTimeout(resolve, 5));
        async function verify() {
          await act(async () => {
            root.render(<Form orderToken="fixture-feedback-order" initialAddress={{
              line1: '1 Example Street', line2: '', city: 'Example City', state: 'CA', postalCode: '90001', country: 'US',
            }} hasExistingOverride={false} shopOpsDataTarget={{ aligned: true, isLocalProductionTarget: false }} />);
            await settle();
          });
          const scenarios = [
            { ok: false, errorMessage: 'fixture-private-provider-body' },
            null,
            { ok: true, readiness: { ready: false, primaryBlocker: { message: 'Address validation is pending.' } } },
          ];
          for (const [index, readiness] of scenarios.entries()) {
            const expected = getAddressCorrectionFeedback({ providerUpdated: true, readiness });
            fixture.result = { ok: true, ...expected };
            await act(async () => { document.querySelector('button').click(); await settle(); });
            const form = document.querySelector('form'); assert.ok(form, 'The existing editor opens');
            await act(async () => {
              const reason = document.querySelector('textarea');
              Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set.call(reason, 'Fixture correction review');
              reason.dispatchEvent(new window.Event('input', { bubbles: true })); await settle();
            });
            await act(async () => {
              form.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true })); await settle();
            });
            assert.deepEqual(fixture.warnings[index], ['Address updated; review still required', { description: expected.message }]);
            assert.equal(fixture.refreshes, index + 1);
            assert.equal(fixture.actions.length, index + 1);
            assert.equal(fixture.actions[index].orderToken, 'fixture-feedback-order');
            assert.equal(fixture.actions[index].reason, 'Fixture correction review');
            assert.equal(document.querySelector('form'), null, 'A saved correction closes the editor');
          }
          assert.deepEqual(fixture.successes, []);
          assert.deepEqual(fixture.errors, []);
          assert.equal(fixture.dismissals.length, scenarios.length);
          await act(async () => { root.unmount(); await settle(); });
          dom.window.close();
          console.log('offline address feedback consumer passed');
        }
        verify().catch(error => { console.error(error); process.exitCode = 1; });
      `,
      },
      bundle: true,
      write: false,
      metafile: true,
      packages: 'external',
      platform: 'node',
      format: 'cjs',
      logLevel: 'silent',
      plugins: [
        {
          name: 'offline-address-feedback',
          setup(builder) {
            builder.onResolve({ filter: /^react(?:-dom)?(?:\/.*)?$/ }, ({ path }) => ({
              path,
              external: true,
            }));
            const stubs: Record<string, string> = {
              'next/navigation':
                'export const useRouter = () => ({ refresh() { globalThis.__addressFeedbackFixture.refreshes++; } });',
              sonner:
                'export const toast = { dismiss(id) { globalThis.__addressFeedbackFixture.dismissals.push(id); }, warning(...args) { globalThis.__addressFeedbackFixture.warnings.push(args); } };',
              '@/lib/loading-toast': "export default () => 'fixture-loading-toast';",
              '@/lib/error-toast':
                'export default value => globalThis.__addressFeedbackFixture.errors.push(value);',
              '@/lib/success-toast':
                'export default value => globalThis.__addressFeedbackFixture.successes.push(value);',
              '@/lib/utils': "export const cn = (...values) => values.filter(Boolean).join(' ');",
              'lucide-react':
                'export const MapPin = () => null; export const Save = () => null; export const X = () => null;',
              '@/app/admin/(dashboard)/shop/paid-order-recovery/actions':
                'export async function savePaidOrderFulfillmentAddressOverrideAction(input) { const fixture = globalThis.__addressFeedbackFixture; fixture.actions.push(input); return fixture.result; }',
              '@/components/UI/primitives/popover': `
            import React from 'react';
            const Context = React.createContext(null);
            export function Popover({ open, onOpenChange, children }) {
              return <Context.Provider value={{ open, onOpenChange }}>{children}</Context.Provider>;
            }
            export function PopoverTrigger({ children }) {
              const state = React.useContext(Context);
              return React.cloneElement(children, { onClick: () => state.onOpenChange(!state.open) });
            }
            export function PopoverContent({ children }) {
              return React.useContext(Context).open ? <div role="dialog">{children}</div> : null;
            }
          `,
            };
            builder.onResolve({ filter: /.*/ }, ({ path }) =>
              path in stubs ? { path, namespace: 'address-feedback-stub' } : undefined,
            );
            builder.onLoad({ filter: /.*/, namespace: 'address-feedback-stub' }, ({ path }) => ({
              loader: 'jsx',
              contents: stubs[path],
            }));
          },
        },
      ],
    });
    assert.ok(
      !Object.keys(bundled.metafile!.inputs).some(
        (path) => path.endsWith('/paid-order-recovery/actions.ts') || path.includes('/lib/prisma/'),
      ),
      'The real server action and database modules must never enter the UI fixture',
    );
    const result = spawnSync(process.execPath, [], {
      cwd: process.cwd(),
      input: bundled.outputFiles[0].text,
      encoding: 'utf8',
      timeout: 15_000,
      maxBuffer: 100_000,
    });
    assert.equal(
      result.status,
      0,
      `${result.error?.message ?? ''}\n${result.stdout}\n${result.stderr}`,
    );
    assert.match(result.stdout, /offline address feedback consumer passed/u);
  });
});

describe('Fulfillment operations', () => {
  describe('Order mapping', () => {
    function canonicalDraft(): CanonicalOrderSnapshotDraft {
      return {
        version: 'shop-alpha-order-v1',
        hashAlgorithm: 'sha256',
        createdAt: '2026-08-06T12:00:00.000Z',
        destination: { countryIso3: 'DEU', region: 'BE' },
        currency: 'EUR',
        lines: [
          {
            lineId: 'product:variant',
            productId: 'product',
            variantId: 'variant',
            supplierProductId: 'supplier-product',
            supplierVariantId: 'supplier-variant',
            sku: 'MERCHIZE-SKU',
            sellerSku: 'SELLER-SKU',
            title: 'Trusted title',
            selectedOptions: [{ name: 'Size', value: 'M' }],
            imageUrl: 'https://example.test/item.jpg',
            quantity: 2,
            unitAmount: { currency: 'EUR', value: '10.00' },
            lineAmount: { currency: 'EUR', value: '20.00' },
            shippingAllocation: { currency: 'EUR', value: '5.00' },
          },
        ],
        subtotal: { currency: 'EUR', value: '20.00' },
        shipping: { currency: 'EUR', value: '5.00' },
        total: { currency: 'EUR', value: '25.00' },
      };
    }

    const rawSnapshots = {
      customerEmail: 'customer@example.test',
      shippingSnapshot: {
        shipping_city: 'Berlin',
        shipping_state: 'UNTRUSTED-STATE',
        shipping_country: 'UNTRUSTED-COUNTRY',
      },
      cartSnapshot: [
        {
          quantity: 999,
          itemDetail: { currency: 'USD' },
        },
      ],
    };

    test('registration summaries prefer a valid canonical snapshot over raw cart metadata', () => {
      const snapshot = finalizeCanonicalOrderSnapshot(canonicalDraft());
      const summary = buildRegistrationSummaries({
        ...rawSnapshots,
        canonicalOrderSnapshot: snapshot,
        canonicalOrderSnapshotVersion: snapshot.version,
        canonicalOrderSnapshotHash: snapshot.hash,
      });

      assert.equal(summary.shippingCity, 'Berlin');
      assert.equal(summary.shippingState, 'BE');
      assert.equal(summary.shippingCountry, 'DEU');
      assert.equal(summary.itemCount, 1);
      assert.equal(summary.totalQuantity, 2);
      assert.equal(summary.orderCurrency, 'EUR');
    });

    test('registration summaries do not restore a raw state when canonical region is null', () => {
      const draft = canonicalDraft();
      draft.destination.region = null;
      const snapshot = finalizeCanonicalOrderSnapshot(draft);
      const summary = buildRegistrationSummaries({
        ...rawSnapshots,
        canonicalOrderSnapshot: snapshot,
        canonicalOrderSnapshotVersion: snapshot.version,
        canonicalOrderSnapshotHash: snapshot.hash,
      });

      assert.equal(summary.shippingState, null);
      assert.equal(summary.shippingCountry, 'DEU');
    });

    test('registration summaries preserve raw-cart behavior only for an all-null legacy envelope', () => {
      const summary = buildRegistrationSummaries({
        ...rawSnapshots,
        canonicalOrderSnapshot: null,
        canonicalOrderSnapshotVersion: null,
        canonicalOrderSnapshotHash: null,
      });

      assert.equal(summary.shippingState, 'UNTRUSTED-STATE');
      assert.equal(summary.shippingCountry, 'UNTRUSTED-COUNTRY');
      assert.equal(summary.itemCount, 1);
      assert.equal(summary.totalQuantity, 999);
      assert.equal(summary.orderCurrency, 'USD');
    });

    test('registration summaries fail closed instead of using cart when canonical metadata is partial', () => {
      assert.throws(() =>
        buildRegistrationSummaries({
          ...rawSnapshots,
          canonicalOrderSnapshot: null,
          canonicalOrderSnapshotVersion: 'shop-alpha-order-v1',
          canonicalOrderSnapshotHash: null,
        }),
      );
    });
  });

  describe('Production readiness', () => {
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
        buyerAddressCountryCode: 'US',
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

    test('rejects non-US validation evidence for a US fulfillment address', () => {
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

      assert.equal(readiness.ready, false);
      assert.equal(readiness.primaryBlocker?.code, 'MERCHIZE_ADDRESS_VALIDATION_COUNTRY_CONFLICT');
    });

    test('rejects a US-valid status for a non-US fulfillment address', () => {
      const readiness = classifyMerchizeProductionReadiness(
        readyPayloads({ buyerAddressCountryCode: 'CA' }),
      );

      assert.equal(readiness.ready, false);
      assert.equal(readiness.primaryBlocker?.code, 'MERCHIZE_ADDRESS_VALIDATION_COUNTRY_CONFLICT');
    });

    test('does not release an undocumented ignored status without an explicit admin marker', () => {
      const readiness = classifyMerchizeProductionReadiness(
        readyPayloads({
          detail: {
            success: true,
            data: {
              validate_shipping_address: 'ignored',
              mark_valid_address: false,
              artwork_status: 'ready',
              order_status: 'open',
              paid_at: '2026-07-20T12:00:00.000Z',
            },
          },
        }),
      );

      assert.equal(readiness.ready, false);
      assert.equal(readiness.primaryBlocker?.code, 'MERCHIZE_ADDRESS_VALIDATION_UNSUPPORTED');
    });

    test('preserves an explicit authorised address confirmation', () => {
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

    test('uses the explicit admin marker rather than an ignored status string', () => {
      const readiness = classifyMerchizeProductionReadiness(
        readyPayloads({
          detail: {
            success: true,
            data: {
              validate_shipping_address: 'ignored',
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

    test('blocks automatic release when the saved effective address cannot be compared', () => {
      const readiness = classifyMerchizeProductionReadiness(
        readyPayloads({
          buyerAddressMismatchFields: null,
          buyerAddressCountryCode: null,
        }),
      );

      assert.equal(readiness.ready, false);
      assert.equal(readiness.addressReadbackStatus, 'not_checked');
      assert.ok(
        readiness.blockers.some((blocker) => blocker.code === 'MERCHIZE_PROVIDER_ADDRESS_NOT_CHECKED'),
      );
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
          buyerAddressCountryCode: 'CA',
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

    test('explicit missing artwork blocks a mapped catalog item, but empty upload slots alone do not', () => {
      const payload = readyPayloads({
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
                artworks: [],
              },
            ],
          },
        });
      const readiness = classifyMerchizeProductionReadiness(payload);

      assert.equal(readiness.ready, false);
      assert.equal(readiness.itemReviewStatus, 'ready');
      assert.equal(readiness.artworkReviewStatus, 'blocked');
      assert.ok(readiness.blockers.some((blocker) => blocker.code === 'MERCHIZE_ARTWORK_MISSING'));

      const completed = classifyMerchizeProductionReadiness({
        ...payload,
        detail: { success: true, data: { ...payload.detail.data, artwork_status: 'completed' } },
      });
      assert.equal(completed.ready, true);
      assert.equal(completed.artworkReviewStatus, 'ready');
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
          buyerAddressCountryCode: null,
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
  });

  describe('Admin delivery queue', () => {
    const now = new Date('2026-12-02T12:00:00Z');
    const released = new Date('2026-11-28T12:00:00Z');
    const shipmentAt = '2026-11-30T12:00:00Z';
    const deliveredAt = '2026-12-01T10:00:00Z';
    const ref = { code: 'TEST-DELIVERY', external_number: 'ORD-DELIVERY' };
    const tracking = (...statuses: string[]) => ({
      success: true,
      data: statuses.map((shipment_status, index) => ({
        ...ref,
        _id: `fixture-package-${index}`,
        name: `TEST-DELIVERY-F${index + 1}`,
        tracking_number: `FIX-12345-${index}`,
        shipment_status,
      })),
    });
    const saved = {
      id: 'saved-row', orderToken: 'fixture-order', merchizeOrderCode: ref.code,
      merchizeExternalOrderNumber: ref.external_number, merchizeIdentifier: null,
      pushVerifiedAt: released, duplicateDetectedAt: null, merchizeIsDeleted: false,
      lastProgressSyncAt: now, lastTrackingSyncAt: now, heldAt: null,
      deliveryStatus: 'tracking_available',
      merchizeProgressPayload: { success: true, data: [{
        ...ref,
        order_progress: [
          { event: 'in_production', status: 'done', actual: '2026-11-29T12:00:00Z' },
          { event: 'shipment_started', status: 'done', actual: shipmentAt },
          { event: 'delivered', status: 'pending', expected: deliveredAt },
        ],
      }] },
      merchizeTrackingPayload: tracking('pre_transit'),
    };

    test('uses confirmed saved milestones and distinguishes labels, split delivery and delivered', () => {
      const project = (changes: Partial<Parameters<typeof projectAdminDeliveryRow>[0]> = {}) =>
        projectAdminDeliveryRow({ ...saved, ...changes }, now);
      const label = project();
      assert.equal(label.status, 'Label created');
      assert.deepEqual(label.milestone, { label: 'Shipment started', at: new Date(shipmentAt).toISOString() });
      assert.notEqual(label.milestone.at, label.progressCheckedAt);
      assert.equal(project({ merchizeTrackingPayload: tracking('in_transit') }).status, 'In transit');
      const split = project({ merchizeTrackingPayload: tracking('delivered', 'in_transit') });
      assert.equal(split.status, 'Partially delivered');
      assert.equal(split.deliveredPackages, 1);
      assert.equal(split.packageCount, 2);
      assert.equal(project({ merchizeTrackingPayload: tracking('delivered') }).status, 'Package delivery reported');
      assert.equal(project({
        deliveryStatus: VERIFIED_MERCHIZE_DELIVERY_STATUS,
        merchizeTrackingPayload: tracking('delivered'),
        merchizeProgressPayload: {
          success: true, data: [{ ...ref, order_progress: [
            { event: 'delivered', status: 'done', actual: deliveredAt },
          ] }],
        },
      }).status, 'Delivered');
      const mismatch = project({ merchizeTrackingPayload: { success: true, data: [
        { _id: 'foreign', code: 'ANOTHER-ORDER', shipment_status: 'delivered' },
      ] } });
      assert.equal(mismatch.status, 'Shipment started');
      assert.equal(mismatch.packageCount, 0);
      assert.doesNotMatch(JSON.stringify(label), /FIX-12345|fixture-package|merchizeTrackingPayload/);
    });

    test('retains released exceptions and separates stale checks, missing tracking and cancellation', () => {
      const stale = projectAdminDeliveryRow({
        ...saved, lastProgressSyncAt: released, merchizeTrackingPayload: null, deliveryStatus: null,
      }, now);
      assert.deepEqual(stale.issues, ['Progress check over 48 hours old', 'Tracking not saved after shipment started']);
      assert.equal(projectAdminDeliveryRow({ ...saved, heldAt: released }, now).status, 'On hold');
      assert.equal(projectAdminDeliveryRow({
        ...saved, merchizeTrackingPayload: tracking('failed_attempt'),
      }, now).status, 'Delivery exception');
      const cancelled = projectAdminDeliveryRow({ ...saved, deliveryStatus: 'cancelled' }, now);
      assert.equal(cancelled.status, 'Fulfillment cancelled');
      assert.deepEqual(cancelled.issues, []);
      const duplicate = projectAdminDeliveryRow({ ...saved, duplicateDetectedAt: now }, now);
      assert.equal(duplicate.status, 'Review order link');
      assert.equal(duplicate.packageCount, 0);
    });

    test('requires verified releases, bounds reads and keeps delivery filters on the shared detail link', async (t) => {
      const filters = normalizeAdminDeliveryFilters({ view: 'all', search: ' TEST ', page: '2' });
      const view = adminDeliveryQueueHref(filters);
      const order = new URL(adminOrderDetailsPath(saved.orderToken, view), 'https://admin.example.test');
      assert.equal(order.pathname, '/admin/shop/orders/fixture-order');
      assert.equal(getAdminOrderBackLink(order.searchParams.get('back')).href, view);
      const attention = adminDeliveryQueueWhere(normalizeAdminDeliveryFilters({}), now);
      assert.deepEqual(attention.pushVerifiedAt, { not: null });
      assert.match(JSON.stringify(attention), /failed_attempt/);
      assert.match(JSON.stringify(attention), /shipment_started/);
      assert.match(JSON.stringify(attention), /delivered_verified/);
      const delivered = adminDeliveryQueueWhere(normalizeAdminDeliveryFilters({ view: 'delivered' }), now);
      assert.match(JSON.stringify(delivered), /"deliveryStatus":"delivered_verified"/);

      const env = {
        SHOP_OPS_DATA_TARGET: 'dev',
        PAYPAL_TX_LEDGER_NEON_BRANCH: 'dev',
        PAYPAL_TX_LEDGER_NEON_POOLED_DB_DEV_STRING: 'postgresql://fake:fake@localhost:1/unused',
        MERCHIZE_FULFILLMENT_OPS_NEON_POOLED_DB_DEV_STRING: 'postgresql://fake:fake@localhost:1/unused',
      };
      const previous = { ...process.env };
      const previousOps = global.__merchizeFulfillmentOpsPrisma__;
      for (const [key, value] of Object.entries(env)) process.env[key] = value;
      t.after(() => {
        for (const key of Object.keys(env)) {
          if (previous[key] === undefined) delete process.env[key];
          else process.env[key] = previous[key];
        }
        global.__merchizeFulfillmentOpsPrisma__ = previousOps;
      });
      const fetch = t.mock.method(globalThis, 'fetch', () => assert.fail('Unexpected provider request'));
      let reads = 0;
      global.__merchizeFulfillmentOpsPrisma__ = {
        merchizeFulfillmentOrder: {
          async findMany(args: { where: unknown; skip: number; take: number }) {
            reads++;
            assert.deepEqual(args.where, adminDeliveryQueueWhere(filters, now));
            assert.equal(args.skip, 25);
            assert.equal(args.take, 26);
            return Array.from({ length: 26 }, (_, index) => ({ ...saved, id: String(index) }));
          },
        },
      } as unknown as NonNullable<typeof previousOps>;
      const result = await readAdminDeliveryQueue(filters);
      assert.equal(result?.rows.length, 25);
      assert.equal(result.hasNext, true);
      assert.equal(reads, 1);
      assert.equal(fetch.mock.callCount(), 0);
    });
  });

  describe('Admin shop overview', () => {
    test('counts all open recovery cases with the same filter as the paged queue', async (t) => {
      const previous = global.__paypalTxLedger__;
      t.after(() => { global.__paypalTxLedger__ = previous; });
      const updatedAt = new Date('2026-12-02T12:00:00Z');
      const statuses = ['failed', 'attention', 'recovery', 'pending', 'sync'];
      const orders = ['completed', ...Array.from({ length: 41 }, (_, index) =>
        statuses[index % statuses.length]), 'attention'].map((adminRecoveryStatus, index) => ({
        orderToken: `fake-order-${index}`, adminRecoveryStatus, customerEmail: 'buyer@example.test',
        isQueueVisible: index !== 42, updatedAt,
      }));
      const table = fixtureTable(orders);
      let pageReads = 0;
      global.__paypalTxLedger__ = {
        paidOrderRecoveryProjection: {
          count: table.count,
          async findMany({ where, skip, take }: { where: Row; skip: number; take: number }) {
            pageReads++;
            return (await table.findMany({ where })).slice(skip, skip + take);
          },
        },
      } as unknown as NonNullable<typeof previous>;

      assert.equal(await countOpenAdminPaidOrderRecoveryRows(), 41);
      assert.equal(pageReads, 0);
      const filters = normalizePaidOrderRecoveryFilters({ status: 'open' });
      assert.equal(filters.status, 'open');
      const first = await listAdminPaidOrderRecoveryRows({ filters });
      const second = await listAdminPaidOrderRecoveryRows({ filters, page: 2 });
      assert.equal(first.pagination.totalRows, 41);
      assert.equal(first.rows.length, 25);
      assert.equal(second.rows.length, 16);
      assert.deepEqual(new Set([...first.rows, ...second.rows].map(({ status }) => status)), new Set(statuses));
      assert.equal((await listAdminPaidOrderRecoveryRows()).pagination.totalRows, 42);
    });

    test('counts all and attention delivery views without loading package rows', async (t) => {
      const now = new Date('2026-12-02T12:00:00Z');
      t.mock.timers.enable({ apis: ['Date'], now });
      const env = {
        SHOP_OPS_DATA_TARGET: 'dev',
        PAYPAL_TX_LEDGER_NEON_POOLED_DB_DEV_STRING: 'postgresql://fake:fake@localhost:1/unused',
        MERCHIZE_FULFILLMENT_OPS_NEON_POOLED_DB_DEV_STRING: 'postgresql://fake:fake@localhost:1/unused',
      };
      const previous = { ...process.env };
      const previousOps = global.__merchizeFulfillmentOpsPrisma__;
      Object.assign(process.env, env);
      t.after(() => {
        for (const key of Object.keys(env)) {
          if (previous[key] === undefined) delete process.env[key];
          else process.env[key] = previous[key];
        }
        global.__merchizeFulfillmentOpsPrisma__ = previousOps;
      });
      const held = { pushVerifiedAt: now, heldAt: now };
      const delivered = { pushVerifiedAt: now, deliveryStatus: VERIFIED_MERCHIZE_DELIVERY_STATUS };
      const count = t.mock.fn(fixtureTable([
        ...Array.from({ length: 29 }, () => held),
        ...Array.from({ length: 12 }, () => delivered),
        { pushVerifiedAt: null, heldAt: now },
      ]).count);
      global.__merchizeFulfillmentOpsPrisma__ = {
        merchizeFulfillmentOrder: {
          count,
          findMany() { assert.fail('Overview should not read order rows'); },
        },
      } as unknown as NonNullable<typeof previousOps>;

      assert.equal(await countAdminDeliveryQueue('attention'), 29);
      assert.equal(await countAdminDeliveryQueue('all'), 41);
      assert.deepEqual(count.mock.calls.map(({ arguments: [args] }) => args.where), [
        adminDeliveryQueueWhere(normalizeAdminDeliveryFilters({ view: 'attention' }), now),
        adminDeliveryQueueWhere(normalizeAdminDeliveryFilters({ view: 'all' }), now),
      ]);
      delete process.env.MERCHIZE_FULFILLMENT_OPS_NEON_POOLED_DB_DEV_STRING;
      assert.equal(await countAdminDeliveryQueue('all'), null);
      assert.equal(count.mock.callCount(), 2);
    });
  });

  describe('Admin provider timeline', () => {
    const at = '2026-11-14T10:03:00.000Z';
    const now = new Date('2026-11-15T10:03:00.000Z');
    const reference = { merchizeExternalOrderNumber: 'ORD-FIXTURE', merchizeOrderCode: 'RB-FIXTURE' };
    const ids = { external_number: 'ORD-FIXTURE', code: 'RB-FIXTURE' };
    const row = {
      ...reference,
      merchizeSendToFulfillmentPayload: { success: true, data: { is_pushed: true, push_at: at } },
      merchizeFulfillmentCostPayload: {
        success: true, data: [{ ...ids, fulfillment_cost: { status: 'paid', paid_at: at, amount: 24 } }],
      },
      merchizeProgressPayload: {
        success: true, data: [{ ...ids, order_progress: [{ event: 'in_production', status: 'done', actual: at }] }],
      },
      merchizeTrackingPayload: null,
      merchizeHistoryPayload: {
        success: true, data: [
          { event: 'push_merchize_fulfill', created: at, value: { type: 'automate', actor: 'PRIVATE' } },
          { event: 'fulfillment_tracking_updated', created: '2026-11-14T10:04:00.000Z', value: { tracking_number: 'PRIVATE' } },
          { event: 'unrecognized_PRIVATE', created: at, value: { email: 'PRIVATE' } },
        ],
      },
    };

    test('admin timeline uses provider timestamps and projects only allowed history labels', () => {
      assert.deepEqual(projectAdminProviderTimeline(row, now), {
        importedAt: null, pushedAt: at, supplierPaidAt: at, productionStartedAt: at, packages: [],
        entries: [
          { label: 'Package tracking updated', at: '2026-11-14T10:04:00.000Z' },
          { label: 'Automatically sent to fulfillment', at },
        ],
      });
    });

    const ships = '2026-11-19T10:30:00.000Z';
    const arrives = '2026-12-07T10:30:00.000Z';
    const firstName = 'RB-FIXTURE-F1';
    const secondName = 'RB-FIXTURE-F2';
    const firstSteps = [
      { event: 'order_imported', status: 'done', actual: at },
      { event: 'fulfillment_cost_paid', status: 'done', actual: at },
      { event: 'in_production', status: 'done', actual: at, expected_days: 10 },
      { event: 'shipment_started', status: 'pending', actual: at, expected: ships, expected_days: 4 },
      { event: 'in_transit', status: 'pending', actual: at },
      { event: 'delivered', status: 'pending', expected: arrives, expected_days: 13 },
      { event: 'private_event', status: 'done', actual: at, value: 'PRIVATE' },
    ];
    const firstPackage = { name: firstName, progress: firstSteps, buyer_note: 'PRIVATE' };
    const secondPackage = {
      name: secondName,
      progress: [{ event: 'in_transit', status: 'done', actual: at }],
    };
    const firstTracking = {
      ...ids,
      _id: 'fixture-package-1',
      name: firstName,
      status: 'fulfilled',
      shipment_status: 'pre_transit',
      tracking_number: 'FIXTURE-TRACKING-1',
      tracking_company: 'USPS',
      tracking_url: 'https://tools.usps.com/go/TrackConfirmAction?tLabels=FIXTURE-TRACKING-1',
      buyer_note: 'PRIVATE',
    };
    const secondTracking = {
      ...ids,
      _id: 'fixture-package-2',
      name: secondName,
      shipment_status: 'in_transit',
      tracking_number: 'FIXTURE-TRACKING-2',
      tracking_company: 'UPS',
    };

    function packageRow(
      packages: unknown[] = [firstPackage, secondPackage],
      tracking: unknown[] = [secondTracking, firstTracking],
    ) {
      return {
        ...row,
        merchizeProgressPayload: {
          success: true,
          data: [{
            ...ids,
            order_progress: [{ event: 'order_imported', status: 'done', actual: at }],
            package_progresses: packages,
          }],
        },
        merchizeTrackingPayload: { success: true, data: tracking },
      };
    }

    test('admin carrier history is package-scoped and keeps confirmed scans separate from progress', async (t) => {
      const orderId = '12345678901234567890abcd';
      const packageId = 'abcdef123456789012345678';
      const tracking = { ...firstTracking, _id: packageId };
      const fulfilled = {
        ...packageRow([firstPackage], [tracking]),
        merchizeOrderId: orderId,
        merchizeIdentifier: null,
        pushVerifiedAt: now,
        duplicateDetectedAt: null,
        merchizeIsDeleted: false,
      };
      assert.deepEqual(resolveAdminShipmentPackage(fulfilled, firstName), { orderId, packageId });
      for (const candidate of [
        { ...fulfilled, pushVerifiedAt: null },
        { ...fulfilled, duplicateDetectedAt: now },
        { ...fulfilled, merchizeIsDeleted: true },
        { ...fulfilled, merchizeTrackingPayload: packageRow([], [{ ...tracking, code: 'WRONG' }]).merchizeTrackingPayload },
        { ...fulfilled, merchizeTrackingPayload: packageRow([], [tracking, { ...tracking, _id: orderId }]).merchizeTrackingPayload },
      ]) {
        assert.equal(resolveAdminShipmentPackage(candidate, firstName), null);
      }
      assert.equal(resolveAdminShipmentPackage(fulfilled, secondName), null);

      const later = '2026-11-14T12:00:00.000Z';
      const first = { time: at, location: 'Example City', message: 'Accepted by carrier', phone: 'PRIVATE' };
      const second = { time: later, message: 'Out for delivery https://example.test/private' };
      const response = { success: true, data: { histories: [first, second, first, { time: 'invalid', message: 'Delivered' }] } };
      assert.deepEqual(projectAdminShipmentHistory(response, now), {
        entries: [
          { at: later, message: 'Out for delivery [redacted link]', location: '' },
          { at, message: 'Accepted by carrier', location: 'Example City' },
        ],
        omitted: 1,
      });
      assert.equal(projectAdminShipmentHistory({ ...response, success: false }, now), null);
      assert.deepEqual(projectAdminShipmentHistory({ success: true, data: { histories: [] } }, now), { entries: [], omitted: 0 });

      const withScans = {
        ...firstPackage,
        progress: [
          { event: 'in_transit', status: 'done', actual: later, location: 'PRIVATE' },
          { event: 'in_transit', status: 'done', actual: at, location: 'PRIVATE' },
        ],
      };
      const progress = projectAdminProviderTimeline(packageRow([withScans], [tracking]), now);
      assert.equal(progress.packages[0].steps[0].actualAt, at);
      assert.doesNotMatch(JSON.stringify(progress), /PRIVATE/);

      const oldBase = process.env.MERCHIZE_BO_API_BASE_URL;
      const oldKey = process.env.MERCHIZE_API_KEY;
      process.env.MERCHIZE_BO_API_BASE_URL = 'https://supplier.example.test';
      process.env.MERCHIZE_API_KEY = 'fake-api-key';
      t.after(() => {
        if (oldBase === undefined) delete process.env.MERCHIZE_BO_API_BASE_URL;
        else process.env.MERCHIZE_BO_API_BASE_URL = oldBase;
        if (oldKey === undefined) delete process.env.MERCHIZE_API_KEY;
        else process.env.MERCHIZE_API_KEY = oldKey;
      });
      const fetch = t.mock.method(globalThis, 'fetch', async (url: RequestInfo | URL, options?: RequestInit) => {
        assert.equal(url, `https://supplier.example.test/order/orders/${orderId}/fulfillments/${packageId}/shipment-status`);
        assert.equal(options?.method, 'GET');
        assert.equal(options?.redirect, 'error');
        assert.equal(new Headers(options?.headers).get('X-API-KEY'), 'fake-api-key');
        assert.equal(new Headers(options?.headers).get('authorization'), null);
        return Response.json(response);
      });
      assert.deepEqual(await getMerchizePackageShipmentHistory(orderId, packageId), response);
      delete process.env.MERCHIZE_API_KEY;
      await assert.rejects(getMerchizePackageShipmentHistory(orderId, packageId), /requires the server API key/);
      assert.equal(fetch.mock.callCount(), 1);
    });

    test('shows saved package steps and distinguishes actual times, estimates, and tracking', () => {
      const timeline = projectAdminProviderTimeline(packageRow(), now);
      assert.equal(timeline.importedAt, at);
      const [first, second] = timeline.packages;
      assert.equal(first.name, firstName);
      assert.equal(first.tracking?.trackingNumber, 'FIXTURE-TRACKING-1');
      assert.equal(first.tracking?.status, 'Shipping label created');
      assert.equal(second.tracking?.trackingNumber, 'FIXTURE-TRACKING-2');
      assert.equal(second.tracking?.status, 'On the way');
      assert.equal(first.steps.length, 6);
      assert.equal(first.steps[1].actualAt, at);
      assert.equal(first.steps[2].expectedBusinessDays, null);
      assert.deepEqual(first.steps[3], {
        event: 'shipment_started',
        label: 'Shipment started',
        done: false,
        actualAt: null,
        expectedAt: ships,
        pastEstimate: false,
        expectedBusinessDays: 4,
      });
      assert.equal(first.steps[4].actualAt, null);
      assert.equal(first.steps[5].expectedBusinessDays, 13);
      assert.doesNotMatch(JSON.stringify(timeline), /PRIVATE/);
    });

    test('hides conflicting order evidence and never joins tracking by array position', () => {
      const target = packageRow();
      const mismatched = projectAdminProviderTimeline({
        ...target,
        merchizeProgressPayload: {
          success: true,
          data: [{ ...target.merchizeProgressPayload.data[0], code: 'OTHER' }],
        },
      }, now);
      assert.equal(mismatched.importedAt, null);
      assert.deepEqual(mismatched.packages, []);
      assert.deepEqual(projectAdminProviderTimeline({ ...target, suppressPackages: true }, now).packages, []);

      const [unmatched] = projectAdminProviderTimeline(packageRow([firstPackage], [secondTracking]), now).packages;
      assert.equal(unmatched.tracking, null);
      const [foreign] = projectAdminProviderTimeline(
        packageRow([firstPackage], [{ ...firstTracking, external_number: 'OTHER' }]), now,
      ).packages;
      assert.equal(foreign.tracking, null);
      const [duplicateTracking] = projectAdminProviderTimeline(
        packageRow([firstPackage], [firstTracking, { ...firstTracking, _id: 'duplicate-name' }]), now,
      ).packages;
      assert.equal(duplicateTracking.tracking, null);
      assert.deepEqual(projectAdminProviderTimeline(packageRow([firstPackage, firstPackage]), now).packages, []);
    });

    test('labels past estimates, clears estimates on hold or cancellation, and ignores unsafe fields', () => {
      const target = packageRow([firstPackage]);
      const past = projectAdminProviderTimeline(target, new Date('2026-11-21T10:30:00.000Z')).packages[0];
      assert.equal(past.steps[3].pastEstimate, true);
      assert.equal(past.steps[3].done, false);
      for (const state of [{ heldAt: now }, { deliveryStatus: 'cancelled' }]) {
        const [pack] = projectAdminProviderTimeline({ ...target, ...state }, now).packages;
        assert.equal(pack.steps[2].actualAt, at);
        assert.ok(pack.steps.every((step) => step.expectedAt === null && step.expectedBusinessDays === null));
      }
      const unsafe = {
        ...firstTracking, tracking_number: 'private@example.test',
        tracking_company: 'private@example.test', tracking_url: 'https://untrusted.example.test/',
      };
      const invalid = {
        ...firstPackage,
        progress: [{ event: 'delivered', status: 'pending', expected: 'tomorrow', expected_days: -2 }],
      };
      const [masked] = projectAdminProviderTimeline(packageRow([invalid], [unsafe]), now).packages;
      assert.equal(masked.tracking?.trackingNumber, null);
      assert.equal(masked.tracking?.carrier, null);
      assert.equal(masked.tracking?.url, null);
      assert.equal(masked.steps[0].expectedAt, null);
      assert.equal(masked.steps[0].expectedBusinessDays, null);
    });

    test('a pending push, unmatched invoice and estimated production do not establish actual times', () => {
      const result = projectAdminProviderTimeline({
        ...row,
        merchizeSendToFulfillmentPayload: { success: true, data: { is_pushed: false, push_at: at } },
        merchizeFulfillmentCostPayload: {
          success: true, data: [{ ...ids, code: 'OTHER', fulfillment_cost: { status: 'paid', paid_at: at } }],
        },
        merchizeProgressPayload: {
          success: true, data: [{ ...ids, order_progress: [{ event: 'in_production', status: 'pending', actual: at }] }],
        },
      }, now);
      assert.equal(result.pushedAt, null);
      assert.equal(result.supplierPaidAt, null);
      assert.equal(result.productionStartedAt, null);
    });
  });

  describe('Address verification', () => {
    const expected = {
      address: '100 Test Avenue',
      address2: 'Suite 20',
      city: 'Example City',
      state: 'CA',
      postal_code: '90210-1234',
      country_code: 'US',
    };

    test('verifies a nested Merchize shipping address without exposing address values', () => {
      const mismatches = getMerchizeBuyerAddressMismatchFields(
        {
          success: true,
          data: {
            shipping_address: {
              address: ' 100 TEST Avenue ',
              address2: 'Suite 20',
              city: 'Example City',
              state: 'ca',
              postal_code: '90210 1234',
              country_code: 'us',
            },
          },
        },
        expected,
      );

      assert.deepEqual(mismatches, []);
    });

    test('reports only semantic field names when provider persistence differs', () => {
      const mismatches = getMerchizeBuyerAddressMismatchFields(
        {
          success: true,
          data: {
            shipping_address: {
              address: 'Different value',
              address2: 'Suite 20',
              city: 'Different city',
              state: 'CA',
              postal_code: '00000',
              country_code: 'US',
            },
          },
        },
        expected,
      );

      assert.deepEqual(mismatches, ['line1', 'city', 'postalCode']);
      assert.equal(JSON.stringify(mismatches).includes('Different'), false);
    });

    test('treats an omitted provider line two as equivalent to an empty correction line two', () => {
      const mismatches = getMerchizeBuyerAddressMismatchFields(
        {
          data: {
            shipping_address_model: {
              address: expected.address,
              city: expected.city,
              state: expected.state,
              postal_code: expected.postal_code,
              country_code: expected.country_code,
            },
          },
        },
        { ...expected, address2: '' },
      );

      assert.deepEqual(mismatches, []);
    });

    test('fails closed when the buyer-address shape is absent', () => {
      assert.deepEqual(getMerchizeBuyerAddressMismatchFields({ success: true }, expected), [
        'line1',
        'line2',
        'city',
        'state',
        'postalCode',
        'countryCode',
      ]);
    });

    test('maps a saved ledger correction to a provider address expectation', () => {
      assert.deepEqual(
        getMerchizeBuyerAddressExpectationFromLedger({
          shipping_address_line_1: '100 Test Avenue',
          shipping_address_line_2: 'Suite 20',
          shipping_city: 'Example City',
          shipping_state: 'CA',
          zip_code: '90210-1234',
          shipping_country: 'USA',
        }),
        expected,
      );
    });

    test('refuses an incomplete saved address expectation', () => {
      assert.equal(
        getMerchizeBuyerAddressExpectationFromLedger({
          shipping_address_line_1: '100 Test Avenue',
          shipping_city: 'Example City',
          shipping_state: 'CA',
          shipping_country: 'USA',
        }),
        null,
      );
    });
  });

  describe('Fulfillment address correction', () => {
    const original = {
      address: '1 Example Street', address2: '', city: 'Example City', state: 'CA',
      postal_code: '90001', country_code: 'US',
    };
    const corrected = { ...original, address: '2 Example Street', address2: 'Unit 3' };
    const identity = {
      id: 'ops-fixture', merchizeOrderId: 'merchize-fixture', merchizeExternalOrderNumber: 'ORD-fixture',
      merchizeIdentifier: 'fixture', djangoPaymentSaveCustomId: 'django-fixture',
    };

    function setup(t: TestContext, {
      readbackMatches = true, buyerAddress = original, status = 'unfulfilled', priorPush = false,
      validationStatus = 'street_undefined', send = { pushed: false } as { pushed?: boolean },
    } = {}) {
      const beforeOps = global.__merchizeFulfillmentOpsPrisma__;
      t.after(() => { global.__merchizeFulfillmentOpsPrisma__ = beforeOps; });
      for (const [key, value] of Object.entries({
        SHOP_OPS_DATA_TARGET: 'dev',
        PAYPAL_PAYMENT_MODE: 'sandbox',
        PAYPAL_TX_LEDGER_NEON_BRANCH: 'dev',
        MERCHIZE_FULFILLMENT_OPS_NEON_BRANCH: 'dev',
        PAYPAL_TX_LEDGER_NEON_POOLED_DB_DEV_STRING: 'postgresql://fixture:fixture@localhost:1/unused',
        MERCHIZE_FULFILLMENT_OPS_NEON_POOLED_DB_DEV_STRING: 'postgresql://fixture:fixture@localhost:1/unused',
        MERCHIZE_BO_API_BASE_URL: 'https://merchize.example/bo-api', MERCHIZE_API_KEY: 'fixture-key',
      })) {
        const before = process.env[key];
        process.env[key] = value;
        t.after(() => { if (before === undefined) delete process.env[key]; else process.env[key] = before; });
      }
      const opsUpdates: Array<Record<string, unknown>> = [];
      const db = {
        $transaction: (transaction: (tx: unknown) => Promise<unknown>) => transaction(db),
        merchizeFulfillmentOrder: {
          findMany: async () => [identity],
          update: async ({ data }: { data: Record<string, unknown> }) => opsUpdates.push(data),
        },
        merchizeFulfillmentSyncAttempt: {
          findFirst: async () => priorPush ? { id: 'earlier-push' } : null,
          create: async () => ({ id: 'attempt-fixture' }), update: async () => ({}),
        },
      };
      global.__merchizeFulfillmentOpsPrisma__ = db as unknown as NonNullable<typeof beforeOps>;
      const writes: Array<Record<string, unknown>> = [];
      const fetchMock = t.mock.method(globalThis, 'fetch', async (input: string | URL, init?: RequestInit) => {
        const url = new URL(String(input));
        assert.equal(url.hostname, 'merchize.example');
        assert.doesNotMatch(url.pathname, /push|mark-valid-address/u);
        const endpoint = url.pathname.split('/').at(-1);
        if (endpoint === 'order-detail') return Response.json({ success: true, data: {
          _id: identity.merchizeOrderId, external_number: identity.merchizeExternalOrderNumber,
          identifier: identity.merchizeIdentifier, order_status: status,
        } });
        if (endpoint === 'merchize-fixture') return Response.json({ success: true, data: {
          validate_shipping_address: validationStatus, push_to_fulfillment_progress: 'validating',
        } });
        if (endpoint === 'send-to-fulfillment-date') return Response.json({ success: true, data: send });
        if (endpoint === 'require-attention') return Response.json({ success: true, data: [] });
        if (endpoint === 'buyerdetails') {
          if (init?.method === 'POST') {
            writes.push(JSON.parse(String(init.body)));
            return Response.json({ success: true });
          }
          return Response.json({ success: true, data: { shipping_address: {
            ...(writes.length && readbackMatches ? corrected : buyerAddress),
            email: 'fixture@example.test', full_name: 'Fixture Buyer',
          } } });
        }
        throw new Error(`Unexpected fixture endpoint: ${endpoint}`);
      });
      const apply = () => applyMerchizeFulfillmentAddressCorrection({
        orderToken: 'fixture-address-correction', customerName: 'Fixture Buyer',
        address: { line1: corrected.address, line2: corrected.address2, city: corrected.city,
          state: corrected.state, postalCode: corrected.postal_code, country: corrected.country_code },
        buyerRequest: { externalNumber: identity.merchizeExternalOrderNumber,
          djangoPaymentSaveCustomId: identity.djangoPaymentSaveCustomId, originalAddress: original,
          assertProcessingLease: async () => {}, },
      });
      return { apply, fetchMock, writes, opsUpdates };
    }

    test('saves only the buyer address and records pending postal validation after exact read-back', async (t) => {
      const fixture = setup(t);
      assert.equal((await fixture.apply()).ok, true);
      assert.equal(fixture.writes.length, 1);
      assert.equal(fixture.writes[0]?.address, corrected.address);
      assert.equal(fixture.writes[0]?.address2, corrected.address2);
      assert.equal(fixture.writes[0]?.email, 'fixture@example.test');
      assert.equal(fixture.opsUpdates[0]?.addressReviewStatus, 'provider_update_pending_validation');
    });

    test('a retry that reads back the saved correction does not post it again', async (t) => {
      const fixture = setup(t, { buyerAddress: corrected, validationStatus: 'valid' });
      assert.equal((await fixture.apply()).ok, true);
      assert.equal(fixture.writes.length, 0);
    });

    test('a successful POST without exact read-back never verifies the correction', async (t) => {
      const fixture = setup(t, { readbackMatches: false });
      assert.equal((await fixture.apply()).ok, false);
      assert.equal(fixture.writes.length, 1);
      assert.equal(fixture.opsUpdates[0]?.addressReviewStatus, 'provider_update_failed');
    });

    for (const [name, options] of [
      ['the order is on hold', { status: 'on_hold' }],
      ['a push was already attempted', { priorPush: true }],
      ['release cannot be ruled out', { send: {} }],
      ['the original provider address changed', { buyerAddress: { ...original, address2: 'Unexpected unit' } }],
      ['the initial address flag is gone', { validationStatus: 'valid' }],
    ] as const) {
      test(`does not change the buyer address when ${name}`, async (t) => {
        const fixture = setup(t, options);
        assert.equal((await fixture.apply()).ok, false);
        assert.equal(fixture.writes.length, 0);
      });
    }

    test('the recovery worker applies a queued correction without replaying payment, import, receipt, or push', async (t) => {
      const fixture = setup(t);
      const ledger = global.__paypalTxLedger__;
      t.after(() => { global.__paypalTxLedger__ = ledger; });
      const snapshot = (address: typeof original) => ({
        shipping_address_line_1: address.address, shipping_address_line_2: address.address2,
        shipping_city: address.city, shipping_state: address.state, zip_code: address.postal_code,
        shipping_country: address.country_code,
      });
      const amount = { value: '40.00', currencyCode: 'USD' };
      const row = {
        orderToken: 'fixture-address-correction', status: 'payment_saved', lastErrorCode: CUSTOMER_ADDRESS_CORRECTION_REQUESTED,
        capturePayload: { id: 'fixture-capture', status: 'COMPLETED', amount },
        authorizePayload: { purchaseUnits: [{ amount }] },
        canonicalOrderSnapshot: null, canonicalOrderSnapshotVersion: null, canonicalOrderSnapshotHash: null,
        receiptLink: 'receipt', receiptFile: 'receipt.pdf', djangoPaymentSaveCustomId: identity.djangoPaymentSaveCustomId,
        processingCompletedAt: null, postProcessingLockId: null,
        shippingSnapshot: snapshot(original), fulfillmentAddressOverride: snapshot(corrected),
        fulfillmentAddressOverriddenBy: CUSTOMER_ADDRESS_CORRECTION_ACTOR,
        merchizeFulfillmentResponsePayload: { status: 201, success: true, data: {
          processing_status: 'completed', response_data: { data: { order_id: identity.merchizeExternalOrderNumber } },
        } },
      };
      global.__paypalTxLedger__ = {
        paypalIntent: {
          findUnique: async ({ select }: { select?: unknown }) => select ? null : structuredClone(row),
          updateMany: async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
            if (where.postProcessingLockId && where.postProcessingLockId !== row.postProcessingLockId) return { count: 0 };
            Object.assign(row, data);
            return { count: 1 };
          },
        },
        paidOrderRecoveryProjection: { delete: async () => ({}) },
      } as unknown as NonNullable<typeof ledger>;
      await runPaidFulfillmentProcessing(row.orderToken);
      assert.equal(fixture.writes.length, 1);
      assert.equal(row.lastErrorCode, 'MERCHIZE_ADDRESS_VALIDATION_PENDING');
      assert.equal(row.status, 'payment_saved');
      assert.equal(row.processingCompletedAt, null);
      assert.equal(row.receiptLink, 'receipt');
      assert.equal(row.djangoPaymentSaveCustomId, identity.djangoPaymentSaveCustomId);
      assert.deepEqual(row.shippingSnapshot, snapshot(original));

      row.status = 'fulfillment_attention_required';
      row.lastErrorCode = CUSTOMER_ADDRESS_CORRECTION_REVIEW;
      const reads = fixture.fetchMock.mock.callCount();
      await runPaidFulfillmentProcessing(row.orderToken);
      assert.equal(fixture.fetchMock.mock.callCount(), reads, 'review cannot be bypassed by running recovery again');
    });
  });

  describe('Order holds', () => {
    const readyAt = new Date('2026-01-01T00:00:00Z');
    const heldAt = new Date('2026-01-01T00:15:00Z');
    const resumedAt = new Date('2026-01-01T00:30:00Z');

    function order() {
      return {
        id: 'fixture-row',
        merchizeOrderId: 'fixture-provider',
        merchizeExternalOrderNumber: 'ORD-TEST',
        merchizeIdentifier: 'fixture-store',
        heldAt: null as Date | null,
        lastLookupAt: readyAt,
        merchizeOrderCode: 'RX-TEST',
        lastProgressSyncAt: null as Date | null,
        pushVerifiedAt: null as Date | null,
        deliveryStatus: null as string | null,
        duplicateDetectedAt: null,
        productionGateStatus: 'ready',
        addressReviewStatus: 'ready',
        lastReadinessCheckAt: readyAt,
        merchizeProductionReadinessPayload: { status: 'ready', addressReadbackStatus: 'matched' },
        merchizeProgressPayload: null,
      };
    }

    const detail = {
      _id: 'fixture-provider',
      code: 'RX-TEST',
      external_number: 'ORD-TEST',
      identifier: 'fixture-store',
      order_status: 'on_hold',
    };

    function reader(current: HoldLookupOrder, rows: unknown[]): HoldReader {
      return {
        read: async (refs) => {
          assert.deepEqual(refs, [{ externalNumber: 'ORD-TEST', identifier: 'fixture-store' }]);
          return { success: true, data: rows };
        },
        save: async (expected, observation) => {
          if (expected.lastLookupAt !== current.lastLookupAt) return false;
          Object.assign(current, observation);
          return true;
        },
      };
    }

    test('reconciliation saves a provider hold and verifies a resume without changing past milestones', async () => {
      const current = order();
      const [hold] = await reconcileMerchizeOrderHolds(
        [{ ...current }],
        reader(current, [detail]),
        heldAt,
      );
      assert.deepEqual(hold, { id: current.id, state: 'on_hold', saved: true });
      assert.equal(current.heldAt, heldAt);
      assert.equal(savedFulfillmentHoldCheck(current), heldAt);
      assert.equal(savedFulfillmentHoldCheck({ ...current, duplicateDetectedAt: heldAt }), null);
      const [resumed] = await reconcileMerchizeOrderHolds(
        [{ ...current }],
        reader(current, [{ ...detail, order_status: 'unfulfilled' }]),
        resumedAt,
      );
      assert.deepEqual(resumed, { id: current.id, state: 'unfulfilled', saved: true });
      assert.equal(current.heldAt, null);
      assert.equal(current.lastLookupAt, resumedAt);
      assert.equal(current.pushVerifiedAt, null);
      assert.equal(savedFulfillmentHoldCheck(current), null);
    });

    test('missing, duplicate, wrong-identity, or stale results cannot clear a hold', async () => {
      const current = { ...order(), heldAt, lastLookupAt: heldAt };
      const clear = { ...detail, order_status: 'unfulfilled' };
      for (const rows of [
        [],
        [clear, clear],
        [{ ...clear, _id: 'other' }],
        [{ ...clear, identifier: 'other-store' }],
        [{ ...clear, external_number: 'other' }],
        [{ ...clear, order_status: 'open' }],
        [{ ...clear, order_status: undefined }],
      ]) {
        const [rejected] = await reconcileMerchizeOrderHolds(
          [{ ...current }],
          reader(current, rows),
          resumedAt,
        );
        assert.equal(rejected.saved, false);
        assert.equal(current.heldAt, heldAt);
      }
      const [old] = await reconcileMerchizeOrderHolds(
        [{ ...current }],
        reader(current, [clear]),
        readyAt,
      );
      assert.equal(old.saved, false);
      const [late] = await reconcileMerchizeOrderHolds(
        [{ ...current, lastLookupAt: readyAt }],
        reader(current, [clear]),
        resumedAt,
      );
      assert.equal(late.saved, false);
      assert.equal(current.heldAt, heldAt);
    });

    test('a verified fulfillment cancellation replaces stale preparation and hold evidence', async () => {
      const current = {
        ...order(),
        heldAt,
        deliveryStatus: null as string | null,
        merchizeTrackingPayload: null,
      };
      const [canceled] = await reconcileMerchizeOrderHolds(
        [{ ...current }],
        reader(current, [{ ...detail, status: 'paid', order_status: 'cancelled_fulfillment' }]),
        resumedAt,
      );

      assert.deepEqual(canceled, { id: current.id, state: 'cancelled', saved: true });
      assert.equal(current.deliveryStatus, 'cancelled');
      assert.equal(current.heldAt, null);
      assert.deepEqual(projectCustomerFulfillmentMilestone(current, null), {
        stage: 'fulfillment_canceled',
        onHold: false,
        checkedAt: resumedAt,
      });
    });

    test('scheduled hold and resume only read provider detail; a newly held order cannot be pushed', async (t) => {
      const current = {
        ...order(),
        orderToken: 'fixture-checkout',
        djangoPaymentSaveCustomId: 'fixture-payment',
        duplicateDetectedAt: null,
        pushAcknowledgedAt: null as Date | null,
      };
      const previous = global.__merchizeFulfillmentOpsPrisma__;
      const env = { ...process.env };
      Object.assign(process.env, {
        SHOP_OPS_DATA_TARGET: 'dev',
        PAYPAL_TX_LEDGER_NEON_BRANCH: 'dev',
        PAYPAL_TX_LEDGER_NEON_POOLED_DB_DEV_STRING: 'postgresql://fake:fake@localhost:1/unused',
        MERCHIZE_FULFILLMENT_OPS_NEON_BRANCH: 'dev',
        MERCHIZE_FULFILLMENT_OPS_NEON_POOLED_DB_DEV_STRING: 'postgresql://fake:fake@localhost:1/unused',
        MERCHIZE_BO_API_BASE_URL: 'https://merchize.example/bo-api',
        MERCHIZE_API_KEY: 'fixture-key',
      });
      t.after(() => {
        global.__merchizeFulfillmentOpsPrisma__ = previous;
        for (const key of Object.keys(process.env)) if (!(key in env)) delete process.env[key];
        Object.assign(process.env, env);
      });

      const writes = t.mock.fn(
        async ({
          where,
          data,
        }: {
          where: { id: string; lastLookupAt: Date | null };
          data: Partial<HoldLookupOrder> & { deliveryStatus?: string };
        }) => {
          assert.equal(where.id, current.id);
          assert.equal(where.lastLookupAt, current.lastLookupAt);
          assert.deepEqual(
            Object.keys(data).sort(),
            state === 'cancelled_fulfillment'
              ? ['deliveryStatus', 'heldAt', 'lastLookupAt']
              : ['heldAt', 'lastLookupAt'],
          );
          Object.assign(current, data);
          return { count: 1 };
        },
      );
      const findCandidates = t.mock.fn(async (query: { select?: { heldAt?: boolean }; where?: unknown }) =>
        query.select && !query.select.heldAt ? [] : [{ ...current }],
      );
      global.__merchizeFulfillmentOpsPrisma__ = {
        merchizeFulfillmentAdminAction: { findFirst: async () => null },
        merchizeFulfillmentOrder: {
          findMany: findCandidates,
          updateMany: writes,
        },
        merchizeFulfillmentSyncAttempt: {
          create: async () => assert.fail('No push attempt should be written'),
        },
      } as unknown as NonNullable<typeof previous>;

      let state = 'on_hold';
      const network = t.mock.method(
        globalThis,
        'fetch',
        async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = new URL(String(input));
          assert.equal(url.hostname, 'merchize.example');
          const item = { ...detail, order_status: state };
          if (url.pathname.endsWith('/list-orders-detail')) {
            assert.equal(init?.method, 'POST');
            return Response.json({ success: true, data: [item] });
          }
          assert.match(
            url.pathname,
            /\/order-detail$/u,
            'No push, import or PayPal request is allowed',
          );
          assert.equal(init?.method, 'GET');
          return Response.json({ success: true, data: item });
        },
      );

      await runMerchizeFulfillmentLifecycleScanner({ dryRun: true });
      assert.equal(network.mock.callCount(), 0);
      const scheduledFilter = JSON.stringify(findCandidates.mock.calls[1]?.arguments[0].where);
      assert.match(scheduledFilter, /"notIn":\["delivered_verified",/u);
      assert.doesNotMatch(scheduledFilter, /"delivered"/u);
      const held = await runMerchizeFulfillmentLifecycleScanner();
      assert.deepEqual(held.holdSync, { candidates: 1, saved: 1, unavailable: 0 });
      assert.ok(current.heldAt);
      assert.equal(await readCustomerFulfillmentHold(current.orderToken, current.djangoPaymentSaveCustomId), current.lastLookupAt);
      const release = () =>
        pushMerchizeFulfillmentOrderToProduction({
          orderToken: current.orderToken,
          merchizeExternalOrderNumber: current.merchizeExternalOrderNumber,
        });
      await assert.rejects(release, { code: MERCHIZE_ORDER_ON_HOLD });
      assert.equal(network.mock.callCount(), 1);

      state = 'unfulfilled';
      current.lastLookupAt = heldAt;
      await runMerchizeFulfillmentLifecycleScanner();
      assert.equal(current.heldAt, null);
      assert.equal(await readCustomerFulfillmentHold(current.orderToken, current.djangoPaymentSaveCustomId), null);
      assert.equal(current.pushVerifiedAt, null);
      assert.equal(network.mock.callCount(), 2);

      state = 'on_hold';
      current.lastLookupAt = heldAt;
      await assert.rejects(release, { code: MERCHIZE_ORDER_ON_HOLD });
      assert.ok(current.heldAt, 'A hold that arrived after readiness was still recorded');
      assert.equal(network.mock.callCount(), 3);
      assert.equal(writes.mock.callCount(), 3);

      state = 'cancelled_fulfillment';
      current.heldAt = null;
      current.lastLookupAt = heldAt;
      await assert.rejects(release, { code: MERCHIZE_FULFILLMENT_CANCELED_CODE });
      assert.equal(current.deliveryStatus, 'cancelled');
      await assert.rejects(release, { code: MERCHIZE_FULFILLMENT_CANCELED_CODE });
      assert.equal(network.mock.callCount(), 4, 'A saved cancellation requires no further provider read');
    });
  });

  describe('Production push verification', () => {
    test('requires independent provider evidence after push acknowledgement', () => {
      assert.deepEqual(
        classifyMerchizePushVerificationEvidence(
          { success: true, data: { push_to_fulfillment_progress: 'validating' } },
          { success: true, data: { pushed: false, is_failed: false } },
          { success: true, data: [] },
        ),
        { state: 'pending', progress: 'validating' },
      );
    });

    test('does not verify a push from the body of an unsuccessful provider read', () => {
      assert.equal(classifyMerchizePushVerificationEvidence(
        { success: false, data: { push_to_fulfillment_progress: 'pushed' } },
        { success: false, data: { is_pushed: true } },
        { success: true, data: [] },
      ).state, 'pending');
    });

    test('accepts either documented provider pushed flag during retry verification', () => {
      assert.deepEqual(
        classifyMerchizePushVerificationEvidence(
          { success: true, data: { push_to_fulfillment_progress: 'validating' } },
          { success: true, data: { is_pushed: true, is_failed: false } },
          { success: true, data: [] },
        ),
        { state: 'verified', progress: 'validating' },
      );
    });

    test('recognizes provider failure history instead of retrying another push', () => {
      assert.deepEqual(
        classifyMerchizePushVerificationEvidence(
          { success: true, data: { push_to_fulfillment_progress: 'validating' } },
          { success: true, data: { pushed: false, is_failed: false } },
          {
            success: true,
            data: [{ event: 'manual_push_fulfillment_failed' }],
          },
        ),
        { state: 'failed', progress: 'validating' },
      );
    });

    test('push verification saves only internal progress and does not refresh customer evidence', async (t) => {
      const previousOps = global.__merchizeFulfillmentOpsPrisma__;
      const previousLedger = global.__paypalTxLedger__;
      const env = {
        SHOP_OPS_DATA_TARGET: 'dev',
        PAYPAL_TX_LEDGER_NEON_BRANCH: 'dev',
        MERCHIZE_FULFILLMENT_OPS_NEON_BRANCH: 'dev',
        PAYPAL_TX_LEDGER_NEON_POOLED_DB_DEV_STRING: 'postgresql://fixture:fixture@localhost:1/unused',
        MERCHIZE_FULFILLMENT_OPS_NEON_POOLED_DB_DEV_STRING: 'postgresql://fixture:fixture@localhost:1/unused',
        MERCHIZE_BO_API_BASE_URL: 'https://merchize.example/bo-api',
        MERCHIZE_API_KEY: 'fixture-key',
      };
      for (const [key, value] of Object.entries(env)) {
        const previous = process.env[key];
        process.env[key] = value;
        t.after(() => {
          if (previous === undefined) delete process.env[key];
          else process.env[key] = previous;
        });
      }
      t.after(() => {
        global.__merchizeFulfillmentOpsPrisma__ = previousOps;
        global.__paypalTxLedger__ = previousLedger;
      });

      const savedAt = new Date('2026-01-01T00:00:00Z');
      const externalProgress = { success: true, data: [{ external_number: 'ORD-fixture' }] };
      const internalProgress = { success: true, data: [{ event: 'production', status: 'done' }] };
      const order = {
        id: 'ops-fixture',
        merchizeOrderId: 'provider-fixture',
        merchizeProgressPayload: externalProgress,
        merchizeInternalProgressPayload: null,
        lastProgressSyncAt: savedAt,
      };
      const db = {
        $transaction: (run: (value: unknown) => Promise<unknown>) => run(db),
        merchizeFulfillmentOrder: {
          findMany: async () => [order],
          update: async ({ data }: { data: Record<string, unknown> }) => Object.assign(order, data),
        },
        merchizeFulfillmentSyncAttempt: {
          create: async () => ({ id: 'attempt-fixture' }),
          update: async () => ({}),
        },
      };
      global.__merchizeFulfillmentOpsPrisma__ = db as unknown as NonNullable<typeof previousOps>;
      global.__paypalTxLedger__ = {
        paypalIntent: { findUnique: async () => null },
        paidOrderRecoveryProjection: { delete: async () => ({}) },
      } as unknown as NonNullable<typeof previousLedger>;

      let rejected = false;
      let newerFailure = false;
      const reads = t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input));
        assert.equal(url.hostname, 'merchize.example');
        assert.equal(init?.method, 'GET');
        switch (url.pathname) {
          case '/bo-api/order/orders/provider-fixture':
            return Response.json({ success: true, data: rejected ? { push_to_fulfillment_progress: 'failed' } : {} });
          case '/bo-api/order/orders/provider-fixture/send-to-fulfillment-date':
            return Response.json({ success: true, data: { pushed: !rejected, is_failed: false } });
          case '/bo-api/order/orders/provider-fixture/histories':
            return Response.json({ success: true, data: rejected ? [
              {
                event: 'manual_push_fulfillment_failed',
                created: '2026-11-24T17:48:05.000Z',
                description: 'Order is not eligible because order item does not have artwork',
                value: { email: 'private@example.test', user: 'private-actor' },
              },
              ...(newerFailure ? [{
                event: 'manual_push_fulfillment_failed',
                created: '2026-11-24T17:49:05.000Z',
                description: 'A different reason',
              }] : []),
            ] : [] });
          case '/bo-api/order/get-order-progress/provider-fixture':
            return Response.json(internalProgress);
          default:
            assert.fail('Only four mocked provider reads are allowed');
        }
      });
      const result = await verifyMerchizeFulfillmentPush('token-fixture', { retryDelaysMs: [0] });
      assert.equal(result.status, 'verified');
      assert.equal(reads.mock.callCount(), 4);
      assert.strictEqual(order.merchizeProgressPayload, externalProgress);
      assert.strictEqual(order.lastProgressSyncAt, savedAt);
      assert.deepEqual(order.merchizeInternalProgressPayload, internalProgress);

      rejected = true;
      const failure = await verifyMerchizeFulfillmentPush('token-fixture', { retryDelaysMs: [0] });
      assert.equal(failure.status, 'failed');
      if (failure.status !== 'failed') assert.fail('Expected an artwork failure.');
      assert.equal(failure.errorCode, 'MERCHIZE_ARTWORK_MISSING');
      assert.match(failure.errorMessage, /no production artwork/u);
      assert.doesNotMatch(JSON.stringify(failure), /private@example\.test|private-actor/u);

      newerFailure = true;
      const next = await verifyMerchizeFulfillmentPush('token-fixture', { retryDelaysMs: [0] });
      assert.equal(next.status, 'failed');
      if (next.status !== 'failed') assert.fail('Expected generic push failure.');
      assert.equal(next.errorCode, 'MERCHIZE_PUSH_PROVIDER_STATE_FAILED');
    });
  });

  describe('Fulfillment funding and lifecycle', () => {
    const orderToken = 'fixture-funding-order';
    const reference = {
      merchizeExternalOrderNumber: 'ORD-FIXTURE-FUNDING',
      merchizeOrderCode: 'RX-FIXTURE',
      merchizeIdentifier: 'codexchristi-shop',
    };
    const invoiceRow = {
      code: reference.merchizeOrderCode,
      external_number: reference.merchizeExternalOrderNumber,
      identifier: reference.merchizeIdentifier,
    };

    test('only a matched explicit unpaid invoice can be classified as unpaid', () => {
      for (const value of [0, null, {}]) {
        assert.equal(readSupplierInvoice({ success: true, data: [{ ...invoiceRow, fulfillment_cost: value }] }, reference).state, 'placeholder');
      }
      const unpaid = { ...invoiceRow, fulfillment_cost: { amount: 20, status: 'pending' } };
      assert.equal(readSupplierInvoice({ success: true, data: [unpaid] }, reference).state, 'unpaid');
      assert.equal(readSupplierInvoice({ success: true, data: [unpaid, unpaid] }, reference).state, 'provider_error');
      assert.equal(readSupplierInvoice({ success: true, data: [{ ...unpaid, external_number: 'OTHER' }] }, reference).state, 'provider_error');
      assert.equal(readSupplierInvoice({ success: true, data: [unpaid] }, {
        ...reference, merchizeOrderCode: reference.merchizeExternalOrderNumber,
      }).state, 'unpaid');
    });

    test('email requires a fresh matched observation and a completed milestone since verified release', () => {
      const now = new Date('2026-11-23T15:00:00Z');
      const pushVerifiedAt = new Date('2026-11-23T12:00:00Z');
      const actual = '2026-11-23T13:00:00Z';
      const progress = (status: string, time: string, identity = invoiceRow) => ({
        success: true, data: [{ ...identity, order_progress: [{ event: 'in_production', status, actual: time }] }],
      });
      const row = {
        ...reference, pushVerifiedAt, lastProgressSyncAt: now,
        merchizeProgressPayload: progress('done', actual), merchizeTrackingPayload: null,
        deliveryStatus: null,
      };
      assert.equal(pickCustomerLifecycleNotice(row, now, now), 'production');
      assert.equal(pickCustomerLifecycleNotice({ ...row, pushVerifiedAt: now }, now, now), null);
      assert.equal(pickCustomerLifecycleNotice({
        ...row, pushVerifiedAt: now, releasedToProductionAt: pushVerifiedAt,
      }, now, now), 'production', 'late verification must not hide real production');
      assert.equal(pickCustomerLifecycleNotice(row, new Date(+now + 1), now), null);
      for (const payload of [progress('pending', actual), progress('done', '2026-11-23T11:00:00Z'),
        progress('done', '2026-11-23T16:00:00Z'), progress('done', actual, { ...invoiceRow, code: 'OTHER' })]) {
        assert.equal(pickCustomerLifecycleNotice({ ...row, merchizeProgressPayload: payload }, now, now), null);
      }
    });


    function isolatedEnvironment(t: TestContext) {
      const previousLedger = global.__paypalTxLedger__;
      const previousOps = global.__merchizeFulfillmentOpsPrisma__;
      for (const [key, value] of Object.entries({
        SHOP_OPS_DATA_TARGET: 'dev',
        PAYPAL_PAYMENT_MODE: 'sandbox',
        PAYPAL_TX_LEDGER_NEON_BRANCH: 'dev',
        MERCHIZE_FULFILLMENT_OPS_NEON_BRANCH: 'dev',
        PAYPAL_TX_LEDGER_NEON_POOLED_DB_DEV_STRING: 'postgresql://fixture:fixture@localhost:1/unused',
        MERCHIZE_FULFILLMENT_OPS_NEON_POOLED_DB_DEV_STRING: 'postgresql://fixture:fixture@localhost:1/unused',
        PAYPAL_TX_LEDGER_RECOVERY_SCANNER_ENABLED: 'true',
        PAYPAL_TX_LEDGER_RECOVERY_SCANNER_MIN_AGE_MINUTES: '15',
        PAYPAL_TX_LEDGER_RECOVERY_SCANNER_BATCH_SIZE: '1',
        PAYPAL_TX_LEDGER_RECOVERY_SCANNER_SECRET: 'fixture-job',
        MERCHIZE_FULFILLMENT_PUSH_ENABLED: 'false',
        MERCHIZE_BO_API_BASE_URL: 'https://merchize.example.test/bo-api',
        MERCHIZE_API_KEY: 'fixture-key',
        CODEX_PRIMARY_MAIL_AGENT_TOKEN: 'fixture-only',
        SHOP_DEV_ORDER_EMAIL_INBOX: 'buyer@example.test',
        SHOP_DEV_ORDER_CONFIRMATION_ORIGIN: 'http://localhost:3001',
        ORDER_RECOVERY_ADMIN_EMAILS: 'ops@example.test',
      })) {
        const saved = process.env[key];
        process.env[key] = value;
        t.after(() => { if (saved === undefined) delete process.env[key]; else process.env[key] = saved; });
      }
      t.after(() => {
        global.__paypalTxLedger__ = previousLedger;
        global.__merchizeFulfillmentOpsPrisma__ = previousOps;
      });
    }

    async function captureFakeOrder(t: TestContext) {
      const fixture = await setupMixedSizeCheckout(t);
      const order = await fixture.start();
      assert.equal(order.status, 200);
      const { data } = await order.json();
      const pay = fixture.payWithGrant(data.orderToken, order);
      assert.equal((await pay('authorize')).status, 200);
      assert.equal((await pay('capture')).status, 200);
      assert.equal(fixture.rows[0].status, 'captured');
      return fixture;
    }

    test('scheduled recovery looks beyond older rejected evidence without relaxing payment checks', async (t) => {
      const now = new Date();
      t.mock.timers.enable({ apis: ['Date'], now });
      const fixture = await captureFakeOrder(t);
      const valid = {
        ...fixture.rows[0], id: 'verified', orderToken: String(fixture.rows[0].orderToken),
        updatedAt: new Date(+now - 20 * 60_000), customerRecoveryRequestedAt: now,
      };
      const older = (index: number, patch: Row) => ({
        ...valid, ...patch, id: `old-${index}`, orderToken: `old-${index}`,
        updatedAt: new Date(+now - (100 - index) * 60_000),
      });
      const rows = [
        ...Array.from({ length: 7 }, (_, index) => older(index, { authorizePayload: null })),
        ...Array.from({ length: 7 }, (_, index) => older(index + 7, { capturePayload: { status: 'PENDING' } })),
        valid,
      ];
      const delegate = global.__paypalTxLedger__!.paypalIntent;
      const query = t.mock.method(delegate, 'findMany', async ({ where, take, cursor, skip }: {
        where: Row; take: number; cursor?: { id: string }; skip?: number;
      }) => {
        const ordered = rows.filter((row) => matches(row, where));
        const start = cursor ? ordered.findIndex(({ id }) => id === cursor.id) + (skip ?? 0) : 0;
        return ordered.slice(start, start + take);
      });
      const scan = await runPayPalRecoveryScanner({ dryRun: true, batchSize: 2 });
      assert.deepEqual(scan.candidates.map(({ orderToken }) => orderToken), [valid.orderToken]);
      assert.equal(scan.candidates[0].customerRecoveryRequested, true);
      assert.equal(scan.candidateSearchLimited, false);
      assert.equal(query.mock.callCount(), 2);
      assert.deepEqual(query.mock.calls[1]?.arguments[0]?.cursor, { id: 'old-12' });
      assert.equal(fixture.receipts.mock.callCount(), 0);
      rows.splice(0, rows.length, ...Array.from({ length: 30 }, (_, index) =>
        older(index, { capturePayload: { status: 'PENDING' } })), valid);
      query.mock.resetCalls();
      const limited = await runPayPalRecoveryScanner({ dryRun: true, batchSize: 2 });
      assert.deepEqual(limited.candidates, []);
      assert.equal(limited.candidateSearchLimited, true);
      assert.equal(query.mock.callCount(), 4);
    });

    test('scheduled recovery saves the paid order even when the scanner alert cannot be queued', async (t) => {
      t.mock.timers.enable({ apis: ['Date'], now: new Date() });
      const fixture = await captureFakeOrder(t);
      process.env.ORDER_RECOVERY_ADMIN_EMAILS = 'ops@example.test';
      t.mock.method(global.__adminOpsLedgerPrisma__!.adminNotificationRecipientGroup, 'findUnique', async () => null);
      const outbox = global.__paypalTxLedger__!.adminNotificationOutbox;
      const create = outbox.createMany.bind(outbox);
      let failed = 0;
      t.mock.method(outbox, 'createMany', async (args: Parameters<typeof create>[0]) => {
        const rows = Array.isArray(args?.data) ? args.data : [args?.data];
        if (rows.some((row) => row?.type === ADMIN_NOTIFICATION_TYPE.PAID_ORDER_RECOVERY_SCANNER_CANDIDATE)) {
          failed++;
          throw new Error('Synthetic scanner alert insert failure');
        }
        return create(args);
      });
      t.mock.timers.tick(20 * 60_000);
      const job = () => POST(new NextRequest('http://localhost/api/jobs/paypal-tx-ledger-recovery-scan', {
        method: 'POST', headers: { 'x-cron-secret': 'job' },
      }));
      const response = await job();
      const result = await response.json();
      assert.equal(response.status, 207);
      assert.equal(result.healthRecorded, true);
      assert.equal(result.adminNotifications.candidateAlertFailures, 1);
      assert.equal((await readScheduledRecoveryHealth()).candidateAlertFailures, 1);
      assert.equal(failed, 1);
      assert.equal(fixture.receipts.mock.callCount(), 1);
      assert.deepEqual(fixture.djangoWrites, ['/orders/order-payment', '/orders/process/paid-1']);
      assert.equal(fixture.supplierImports.length, 1);
      t.mock.timers.tick(20 * 60_000);
      await job();
      assert.equal(fixture.supplierImports.length, 1, 'An uncertain handoff must still stay in review');
      assert.equal(fixture.capturePayment.mock.callCount(), 1);
    });

    test('scheduled recovery hold reads give other orders a turn after unmatched replies', async (t) => {
      isolatedEnvironment(t);
      const now = new Date('2026-12-03T08:00:00Z');
      t.mock.timers.enable({ apis: ['Date'], now });
      const lastLookupAt = new Date(+now - 2 * 60 * 60_000);
      const orders = ['old-a', 'old-b', 'later'].map((id) => ({
        id, orderToken: id, merchizeOrderId: `MERCHIZE-${id}`, merchizeExternalOrderNumber: `ORD-${id}`,
        merchizeIdentifier: 'fixture', heldAt: id === 'old-a' ? lastLookupAt : null,
        lastLookupAt, duplicateDetectedAt: null, pushVerifiedAt: null,
      }));
      const attempts: Row[] = [];
      const table = fixtureTable(orders);
      global.__merchizeFulfillmentOpsPrisma__ = {
        merchizeFulfillmentOrder: {
          ...table,
          async findMany({ where, take }: { where: Row; take: number }) {
            return orders.filter((row) => matches({
              ...row, syncAttempts: attempts.filter((attempt) => attempt.merchizeFulfillmentOrderId === row.id),
            }, where)).slice(0, take);
          },
        },
        merchizeFulfillmentSyncAttempt: fixtureTable(attempts),
      } as unknown as NonNullable<typeof global.__merchizeFulfillmentOpsPrisma__>;
      const reads: string[][] = [];
      t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
        assert.equal(String(input), 'https://merchize.example.test/bo-api/order/external/orders/list-orders-detail');
        assert.equal(init?.method, 'POST');
        const { orders: refs } = JSON.parse(String(init?.body)) as { orders: Array<{ external_number: string }> };
        reads.push(refs.map(({ external_number }) => external_number));
        return Response.json({ success: true, data: refs
          .filter(({ external_number }) => external_number === 'ORD-later')
          .map((ref) => ({ ...ref, _id: 'MERCHIZE-later', identifier: 'fixture', order_status: 'on_hold' })) });
      });
      const scan = () => runMerchizeFulfillmentLifecycleScanner({ batchSize: 2 });
      assert.deepEqual((await scan()).holdSync, { candidates: 2, saved: 0, unavailable: 2 });
      assert.equal(attempts.length, 2);
      assert.ok(attempts.every(({ status, action }) => status === 'failed' && action === 'scheduled_hold_read'));
      assert.equal(orders[0].heldAt, lastLookupAt);
      assert.equal(orders[0].lastLookupAt, lastLookupAt);
      t.mock.timers.tick(30 * 60_000);
      assert.deepEqual((await scan()).holdSync, { candidates: 1, saved: 1, unavailable: 0 });
      assert.deepEqual(orders[2].heldAt, new Date());
      t.mock.timers.tick(61 * 60_000);
      assert.deepEqual((await scan()).holdSync, { candidates: 2, saved: 0, unavailable: 2 });
      assert.deepEqual(reads, [['ORD-old-a', 'ORD-old-b'], ['ORD-later'], ['ORD-old-a', 'ORD-old-b']]);
    });

    test('scheduled recovery health distinguishes partial runs and retains the last success', async (t) => {
      isolatedEnvironment(t);
      const start = new Date('2026-12-02T17:00:00Z');
      t.mock.timers.enable({ apis: ['Date'], now: start });
      const previousAdmin = global.__adminOpsLedgerPrisma__;
      const previousUrl = process.env.NEON_ADMIN_OPS_LEDGER_POOLED_URL;
      process.env.NEON_ADMIN_OPS_LEDGER_POOLED_URL = 'postgresql://fixture@localhost:1/unused';
      t.after(() => {
        global.__adminOpsLedgerPrisma__ = previousAdmin;
        if (previousUrl === undefined) delete process.env.NEON_ADMIN_OPS_LEDGER_POOLED_URL;
        else process.env.NEON_ADMIN_OPS_LEDGER_POOLED_URL = previousUrl;
      });

      const fetch = t.mock.method(globalThis, 'fetch', () => assert.fail('Unexpected provider request'));
      const mail = t.mock.method(SendMailClient.prototype, 'sendMail', () => assert.fail('Unexpected email'));
      const audits: Array<Row & { createdAt: Date }> = [];
      let failPaymentRead = false;
      let failAuditWrite = false;
      global.__adminOpsLedgerPrisma__ = {
        adminAuditLog: {
          async create({ data }: { data: Row }) {
            if (failAuditWrite) throw new Error('Synthetic audit write failed');
            audits.push({ ...data, createdAt: new Date() });
          },
          async findFirst({ where, orderBy }: { where: Row; orderBy: Row }) {
            assert.deepEqual(orderBy, { createdAt: 'desc' });
            return audits.filter((row) => matches(row, where))
              .sort((a, b) => +b.createdAt - +a.createdAt)[0] ?? null;
          },
        },
      } as unknown as NonNullable<typeof previousAdmin>;
      global.__paypalTxLedger__ = {
        paypalIntent: {
          async findMany() {
            if (failPaymentRead) throw new Error('Synthetic payment read failed');
            return [];
          },
        },
        customerNotificationOutbox: fixtureTable([
          { status: 'sending', lastAttemptAt: new Date(+start - 61 * 60_000) },
          { status: 'sending', lastAttemptAt: start },
          { status: 'delivery_unknown', lastAttemptAt: start },
        ]),
        adminNotificationOutbox: fixtureTable([{ status: 'failed', lastAttemptAt: start }]),
      } as unknown as NonNullable<typeof global.__paypalTxLedger__>;
      global.__merchizeFulfillmentOpsPrisma__ = {
        merchizeFulfillmentOrder: fixtureTable([]),
        merchizeFulfillmentSyncAttempt: fixtureTable([]),
      } as unknown as NonNullable<typeof global.__merchizeFulfillmentOpsPrisma__>;

      const run = async () => {
        const response = await POST(new NextRequest('http://localhost/api/jobs/paypal-tx-ledger-recovery-scan', {
          method: 'POST', headers: { 'x-cron-secret': 'fixture-job' },
        }));
        return { response, result: await response.json() };
      };
      assert.equal((await readScheduledRecoveryHealth()).lastRun, null);
      const first = await run();
      assert.equal(first.response.status, 200);
      assert.equal(first.result.ok, true);
      const firstHealth = await readScheduledRecoveryHealth();
      assert.equal(firstHealth.lastSuccess, start.toISOString());
      assert.deepEqual(firstHealth.buyerEmails, { pending: 0, failed: 0, unconfirmed: 1, staleSending: 1 });
      assert.deepEqual(firstHealth.adminEmails, { pending: 0, failed: 1, unconfirmed: 0, staleSending: 0 });

      // Simulate a missed trigger by advancing the clock without calling the endpoint.
      t.mock.timers.tick(60 * 60_000);
      assert.equal((await readScheduledRecoveryHealth()).lastRun, start.toISOString());
      assert.equal(audits.length, 1);

      failPaymentRead = true;
      const partial = await run();
      assert.equal(partial.response.status, 207);
      assert.equal(partial.response.ok, true, 'An HTTP 2xx alone does not prove job success');
      assert.equal(partial.result.ok, false);
      assert.equal(partial.result.healthRecorded, true);
      assert.equal(partial.result.paymentRecovery.ok, false);
      assert.equal(partial.result.fulfillmentLifecycle.ok, true);
      const health = await readScheduledRecoveryHealth();
      assert.equal(health.outcome, 'partial');
      assert.equal(health.lastRun, new Date().toISOString());
      assert.equal(health.lastSuccess, start.toISOString());

      t.mock.timers.tick(15 * 60_000);
      failPaymentRead = false;
      assert.equal((await run()).response.status, 200);
      const recovered = await readScheduledRecoveryHealth();
      assert.equal(recovered.outcome, 'success');
      assert.equal(recovered.lastSuccess, new Date().toISOString());

      t.mock.timers.tick(15 * 60_000);
      failAuditWrite = true;
      const unrecorded = await run();
      assert.equal(unrecorded.response.status, 207);
      assert.equal(unrecorded.result.ok, false);
      assert.equal(unrecorded.result.healthRecorded, false);
      assert.deepEqual(await readScheduledRecoveryHealth(), recovered);
      assert.equal(fetch.mock.callCount(), 0);
      assert.equal(mail.mock.callCount(), 0);
    });

    test('scheduled sync adopts a supplier release, sends mail, and tracks packages without provider writes', async (t) => {
      isolatedEnvironment(t);
      const start = new Date('2026-11-23T10:00:00Z');
      t.mock.timers.enable({ apis: ['Date'], now: start });
      const amount = { value: '40.00', currencyCode: 'USD' };
      const row: Row = {
        orderToken, status: 'fulfillment_attention_required', customerName: 'Test Buyer', customerEmail: 'buyer@example.test',
        createdAt: start, updatedAt: start,
        canonicalOrderSnapshot: null, canonicalOrderSnapshotVersion: null, canonicalOrderSnapshotHash: null,
        paypalOrderId: 'fixture-paypal', processingCompletedAt: null, djangoPaymentSaveCustomId: 'fixture-payment',
        lastErrorCode: 'MERCHIZE_ADDRESS_VALIDATION_PENDING',
        receiptLink: 'https://payment-receipts.codexchristi.shop/paypal/fixture.pdf',
        authorizePayload: { purchaseUnits: [{ amount }] },
        capturePayload: { id: 'fixture-capture', status: 'COMPLETED', amount },
        merchizeFulfillmentResponsePayload: { status: 201, success: true, data: {
          processing_status: 'completed', response_data: { data: { order_id: reference.merchizeExternalOrderNumber } },
        } },
      };
      const order: Row = {
        ...reference, id: 'fixture-ops', orderToken, djangoPaymentSaveCustomId: row.djangoPaymentSaveCustomId,
        merchizeOrderId: 'fixture-provider-order', releasedToProductionAt: start,
        pushVerifiedAt: new Date(+start + 4 * 60_000), lastLookupAt: start,
        productionGateStatus: 'push_verified', updatedAt: start, deliveryStatus: null,
      };
      const adminNotices: Row[] = [], customerNotices: Row[] = [], attempts: Row[] = [];
      const paidRows = [row];
      const fulfillmentRows = [order];
      const ledger = {
        paypalIntent: fixtureTable(paidRows),
        paypalWebhookEvent: fixtureTable([]), paidOrderRecoveryProjection: fixtureTable([]),
        adminNotificationOutbox: fixtureTable(adminNotices), customerNotificationOutbox: fixtureTable(customerNotices),
        $transaction: (run: (tx: unknown) => Promise<unknown>) => run(ledger),
      };
      const ops = {
        merchizeFulfillmentAdminAction: fixtureTable([]),
        merchizeFulfillmentOrder: fixtureTable(fulfillmentRows), merchizeFulfillmentSyncAttempt: fixtureTable(attempts),
        merchizeFulfillmentItem: fixtureTable([]),
        $transaction: (run: (tx: unknown) => Promise<unknown>) => run(ops),
      };
      global.__paypalTxLedger__ = ledger as unknown as NonNullable<typeof global.__paypalTxLedger__>;
      global.__merchizeFulfillmentOpsPrisma__ = ops as unknown as NonNullable<typeof global.__merchizeFulfillmentOpsPrisma__>;
      const previousAdmin = global.__adminOpsLedgerPrisma__;
      const previousUrl = process.env.NEON_ADMIN_OPS_LEDGER_POOLED_URL;
      process.env.NEON_ADMIN_OPS_LEDGER_POOLED_URL = 'postgresql://fixture@localhost:1/unused';
      global.__adminOpsLedgerPrisma__ = {
        adminAuditLog: fixtureTable([]), adminNotificationRecipientGroup: fixtureTable([]), adminUser: fixtureTable([]),
      } as unknown as NonNullable<typeof previousAdmin>;
      t.after(() => {
        global.__adminOpsLedgerPrisma__ = previousAdmin;
        if (previousUrl === undefined) delete process.env.NEON_ADMIN_OPS_LEDGER_POOLED_URL;
        else process.env.NEON_ADMIN_OPS_LEDGER_POOLED_URL = previousUrl;
      });

      const emails: Array<{ subject: string; htmlbody?: string; recipient: string }> = [];
      let interruptDelivery = false;
      let failShipment = false;
      let receivedError: Error | undefined;
      let uncertainDelivery = false;
      const insertNotice = ledger.customerNotificationOutbox.createMany;
      t.mock.method(ledger.customerNotificationOutbox, 'createMany', async (
        args: Parameters<typeof insertNotice>[0],
      ) => {
        if (interruptDelivery && args.data.some((item) => item.type === 'paid_order_delivered'))
          throw new Error('Test interruption after saving verified delivery');
        return insertNotice(args);
      });
      t.mock.method(SendMailClient.prototype, 'sendMail', async (mail: {
        subject: string; htmlbody?: string; to: Array<{ email_address: { address: string } }>;
      }) => {
        const recipient = mail.to[0].email_address.address;
        assert.match(recipient, /^(buyer|ops)@example\.test$/u);
        if (failShipment && mail.subject.startsWith('Shipment has started'))
          throw new Error('Test inbox not reached', { cause: { code: 'EAI_AGAIN' } });
        if (receivedError?.cause && mail.subject.startsWith('Order received')) throw receivedError;
        if (uncertainDelivery && mail.subject.startsWith('Your order was delivered')) {
          emails.push({ subject: mail.subject, htmlbody: mail.htmlbody, recipient });
          throw new Error('Test inbox accepted the email but the response was lost');
        }
        emails.push({ subject: mail.subject, htmlbody: mail.htmlbody, recipient });
        if (receivedError && mail.subject.startsWith('Order received')) throw receivedError;
        return {};
      });

      let invoice: unknown = 0;
      let invoiceMatches = true;
      let production: string | null = null;
      let shipment: string | null = null;
      let delivery: string | null = null;
      let packageStatuses: string[] = [];
      let carrierPublished = false;
      const requests: string[] = [];
      const blockedRequests: string[] = [];
      t.mock.method(globalThis, 'fetch', async (input: string | URL, init?: RequestInit) => {
        const url = new URL(String(input));
        const route = url.pathname.split('/').at(-1)!;
        const method = init?.method ?? 'GET';
        requests.push(`${method} ${route}`);
        const deny = () => { blockedRequests.push(`${method} ${route}`); throw new Error('Unexpected provider request'); };
        if (url.hostname !== 'merchize.example.test' || (method !== 'GET' && route !== 'list-orders-ticket')) return deny();
        const ok = (data: unknown) => Response.json({ success: true, data });
        const item = { _id: 'fixture-item', ffm_map_item_status: 'mapped', variant: { is_active: true } };
        if (route === 'order-detail') return ok({ ...invoiceRow, _id: order.merchizeOrderId, order_status: 'unfulfilled', items: [item] });
        if (route === order.merchizeOrderId) return ok({
          ...invoiceRow, _id: order.merchizeOrderId, order_status: 'open', artwork_status: 'ready',
          validate_shipping_address: 'valid', push_to_fulfillment_progress: 'pushed', paid_at: start.toISOString(), items: [item],
        });
        if (route === 'order-invoice') return ok([{ ...invoiceRow, external_number: invoiceMatches ? invoiceRow.external_number : 'OTHER', fulfillment_cost: invoice }]);
        if (route === 'order-progress') return ok([{ ...invoiceRow, order_progress: [
          { event: 'pushed_order', status: 'done', actual: start.toISOString() },
          { event: 'in_production', status: production ? 'done' : 'pending', actual: production },
          { event: 'shipment_started', status: shipment ? 'done' : 'pending', actual: shipment, expected: new Date().toISOString() },
          { event: 'delivered', status: delivery ? 'done' : 'pending', actual: delivery },
        ] }]);
        if (route === 'tracking') return ok(packageStatuses.map((shipment_status, index) => ({
          ...invoiceRow, _id: `fixture-package-${index}`, package_count: packageStatuses.length,
          status: 'fulfilled', shipment_status, has_tracking: true,
          ...(carrierPublished ? {
            tracking_company: 'USPS', tracking_number: 'FIXTURE-NUMBER',
            tracking_url: 'https://tools.usps.com/tracking?test=fixture',
          } : {}),
        })));
        if (route === 'send-to-fulfillment-date') return ok({ is_pushed: true, is_failed: false, push_at: start.toISOString() });
        if (route === 'unfulfilled') return ok([item]);
        if (['histories', 'address-suggestion', 'require-attention', 'list-orders-ticket', 'transaction-fee', 'fixture-provider-order'].includes(route)) return ok([]);
        return deny();
      });

      const scan = async (expectedCandidates = 1, elapsedMinutes = 16) => {
        t.mock.timers.tick(elapsedMinutes * 60_000);
        const response = await POST(new NextRequest('http://localhost/api/jobs/paypal-tx-ledger-recovery-scan', {
          method: 'POST', headers: { 'x-cron-secret': 'fixture-job' },
        }));
        const result = await response.json();
        assert.equal(result.paymentRecovery?.results?.length, 0, 'a completed paid order must not restart payment recovery');
        assert.equal(result.fulfillmentLifecycle?.results?.length, expectedCandidates, JSON.stringify(result));
        if (expectedCandidates) {
          assert.deepEqual(result.fulfillmentLifecycle.results[0].failedActions, [], JSON.stringify(
            attempts.filter((attempt) => attempt.status === 'failed').map(({ action, errorCode, errorMessage }) => ({ action, errorCode, errorMessage })),
          ));
        }
        return result;
      };
      const buyerSubjects = () => emails.filter((mail) => mail.recipient === 'buyer@example.test').map((mail) => mail.subject);
      assert.equal((await readScheduledRecoveryHealth()).lastSuccess, null);
      const savedProgress = () => readExternalOrderProgress(order.merchizeProgressPayload, reference);
      order.merchizeExternalOrderNumber = 'other-order';
      assert.equal(await reconcileVerifiedFulfillmentRelease(orderToken), false);
      order.merchizeExternalOrderNumber = reference.merchizeExternalOrderNumber;
      order.deliveryStatus = 'cancelled';
      assert.equal(await reconcileVerifiedFulfillmentRelease(orderToken), false);
      order.deliveryStatus = null;
      row.postProcessingLockId = 'fixture-active-worker';
      row.postProcessingLockExpiresAt = new Date(+start + 60_000);
      assert.equal(await reconcileVerifiedFulfillmentRelease(orderToken), false);
      row.postProcessingLockId = null;
      row.postProcessingLockExpiresAt = null;
      assert.equal(customerNotices.length, 0);
      assert.equal(requests.length, 0);

      const contact = {
        orderToken, customerName: String(row.customerName), customerEmail: String(row.customerEmail),
      };
      await enqueueCustomerFulfillmentMilestoneNotification('received', contact);
      await enqueueCustomerFulfillmentMilestoneNotification('received', contact);
      assert.equal(customerNotices.length, 1);
      await scan();
      assert.equal(order.costReviewStatus, 'pending');
      assert.equal(row.status, 'completed');
      assert.equal(row.lastErrorCode, null);
      assert.deepEqual(order.releasedToProductionAt, start);
      assert.equal(buyerSubjects().length, 2);
      assert.match(buyerSubjects()[0] ?? '', /^Order received/u);
      assert.match(buyerSubjects()[1] ?? '', /^Your order was sent for preparation/u);
      assert.equal(customerNotices.find((note) => note.type === 'paid_order_received')?.status, 'sent');
      assert.equal(customerNotices.find((note) => note.type === 'paid_order_fulfillment_push_verified')?.status, 'sent');
      const health = await readScheduledRecoveryHealth();
      assert.equal(health.outcome, 'success');
      assert.ok(health.lastSuccess);
      assert.equal(health.buyers, 0);
      assert.equal(await reconcileVerifiedFulfillmentRelease(orderToken), false);
      emails.length = 0;
      invoice = { status: 'pending', currency: 'USD', amount: 20 };
      await scan();
      await scan();
      assert.equal(order.costReviewStatus, 'unpaid');
      assert.equal(adminNotices.filter((note) => note.errorCode === 'MERCHIZE_SUPPLIER_INVOICE_UNPAID').length, 1);
      assert.equal(emails.filter((mail) => mail.recipient === 'ops@example.test').length, 1);
      const pendingAdmin = { ...adminNotices[0], id: 'fixture-global-fallback', status: 'pending', attemptCount: 0 };
      adminNotices.push(pendingAdmin);
      assert.equal((await readScheduledRecoveryHealth()).admins, 1);
      await Promise.all([
        sendPendingAdminRecoveryNotifications(25, true), sendPendingAdminRecoveryNotificationsForOrder(orderToken),
      ]);
      assert.equal(pendingAdmin.status, 'sent');
      assert.equal(emails.filter(mail => mail.recipient === 'ops@example.test').length, 2);
      assert.deepEqual(buyerSubjects(), []);
      invoice = { status: 'paid', currency: 'USD', amount: 20, paid_at: new Date().toISOString() };
      await scan();
      assert.equal(order.costReviewStatus, 'paid');
      assert.deepEqual(buyerSubjects(), []);
      const paidCheck = order.lastCostCheckAt;
      invoiceMatches = false;
      await scan();
      assert.equal(order.costReviewStatus, 'provider_error');
      assert.deepEqual(order.lastCostCheckAt, paidCheck);
      invoiceMatches = true;
      production = new Date().toISOString();
      await scan();
      assert.match(buyerSubjects()[0] ?? '', /^Your order is in production/u);
      packageStatuses = ['pre_transit'];
      await scan();
      assert.equal(buyerSubjects().length, 1, 'A flag without a carrier number or link is not enough');
      carrierPublished = true;
      await scan();
      assert.equal(order.deliveryStatus, 'tracking_available');
      assert.equal(buyerSubjects().length, 2);
      assert.match(buyerSubjects()[1] ?? '', /^Tracking is ready/u);
      assert.match(emails.find((mail) => mail.subject.startsWith('Tracking is ready'))?.htmlbody ?? '',
        /may not have received the package yet/u);
      assert.match(emails.find((mail) => mail.subject.startsWith('Tracking is ready'))?.htmlbody ?? '',
        /http:\/\/localhost:3001\/shop\/track-order\?reference=fixture-funding-order/u);
      assert.deepEqual(savedProgress()?.completed, ['in_production']);
      shipment = new Date().toISOString();
      packageStatuses = ['in_transit'];
      failShipment = true;
      await scan();
      const notice = customerNotices.find((entry) => entry.type === 'paid_order_shipment_started');
      assert.equal(notice?.status, 'failed');
      failShipment = false;
      await scan(0, 5);
      assert.equal(notice?.status, 'failed', 'the backoff still applies');
      await scan(1, 11);
      assert.equal(notice?.status, 'sent');
      assert.match(buyerSubjects()[2] ?? '', /^Shipment has started/u);
      delivery = new Date().toISOString();
      packageStatuses = ['delivered', 'in_transit'];
      await scan();
      assert.equal(buyerSubjects().length, 3);
      assert.equal(order.deliveryStatus, 'tracking_available');
      assert.ok(savedProgress()?.completed.includes('shipment_started'));
      packageStatuses = ['delivered', 'delivered'];
      interruptDelivery = true;
      assert.equal((await scan()).customerNotifications.deliveryNoticesDeferred, 1);
      assert.equal(order.deliveryStatus, VERIFIED_MERCHIZE_DELIVERY_STATUS);
      assert.equal(buyerSubjects().length, 3);
      assert.equal(attempts.find((item) => item.action === 'customer_delivery_notification')?.status, 'pending');
      interruptDelivery = false;
      uncertainDelivery = true;
      await scan(0, 25 * 60);
      assert.match(buyerSubjects()[3] ?? '', /^Your order was delivered/u);
      const deliveryNotice = customerNotices.find((item) => item.type === 'paid_order_delivered');
      assert.equal(deliveryNotice?.status, 'delivery_unknown');
      assert.equal(attempts.find((item) => item.action === 'customer_delivery_notification')?.status, 'succeeded');
      assert.equal((await resendCustomerNotification(String(deliveryNotice?.id))).ok, false);
      await scan(0);
      assert.equal(buyerSubjects().length, 4);
      assert.equal(order.deliveryStatus, VERIFIED_MERCHIZE_DELIVERY_STATUS);
      assert.ok(savedProgress()?.completed.includes('delivered'));
      assert.equal(order.productionGateStatus, 'push_verified');
      assert.ok(emails.every((mail) => !mail.htmlbody?.includes('FIXTURE-NUMBER')));
      assert.deepEqual(blockedRequests, []);
      assert.ok(requests.filter((entry) => entry.startsWith('POST')).every((entry) => entry === 'POST list-orders-ticket'));

      await enqueueCustomerFulfillmentMilestoneNotification('received', contact);
      assert.equal(customerNotices.filter((note) => note.type === 'paid_order_received').length, 1);
      const received = customerNotices.find((note) => note.type === 'paid_order_received');
      assert.equal((await resendCustomerNotification(String(received?.id))).ok, false);
      assert.equal(buyerSubjects().length, 4, 'An already sent email cannot be sent a second time');

      for (const scenario of ['together', 'late_tracking', 'tracking_pending'] as const) {
        const now = new Date();
        const fixtureToken = `fixture-shipment-${scenario}`;
        paidRows.push({ ...row, orderToken: fixtureToken });
        const fixtureOrder = {
          ...order,
          orderToken: fixtureToken,
          deliveryStatus: 'tracking_available',
          lastProgressSyncAt: now,
          lastTrackingSyncAt: now,
          merchizeTrackingPayload: { success: true, data: [{
            ...invoiceRow, _id: 'fixture-package', tracking_number: 'FIXTURE-NUMBER', has_tracking: true,
          }] },
          merchizeProgressPayload: { success: true, data: [{
            ...invoiceRow, order_progress: [{ event: 'shipment_started', status: 'done', actual: now.toISOString() }],
          }] },
        };
        fulfillmentRows.push(fixtureOrder);
        const fixtureContact = { ...contact, orderToken: fixtureToken };
        if (scenario === 'late_tracking') {
          await enqueueCustomerFulfillmentMilestoneNotification('shipment', fixtureContact);
          await sendPendingCustomerNotifications({ orderToken: fixtureToken });
        }
        if (scenario === 'tracking_pending') {
          await enqueueCustomerFulfillmentMilestoneNotification('tracking', fixtureContact);
        }

        const before = buyerSubjects().length;
        assert.equal(await notifyMerchizeLifecycle(fixtureToken, now), 'succeeded');
        assert.equal(await notifyMerchizeLifecycle(fixtureToken, now), 'succeeded');
        const sent = await sendPendingCustomerNotifications({ orderToken: fixtureToken });
        assert.equal(sent.filter((result) => result.ok).length, 1);
        assert.equal(buyerSubjects().length, before + 1);
        assert.match(buyerSubjects().at(-1) ?? '',
          scenario === 'late_tracking' ? /^Tracking is ready/u : /^Shipment has started/u);
        const notes = customerNotices.filter((entry) => entry.orderToken === fixtureToken);
        assert.equal(notes.find((entry) => entry.type === 'paid_order_tracking_ready')?.status,
          scenario === 'late_tracking' ? 'sent' : 'suppressed');
        assert.deepEqual(await sendPendingCustomerNotifications({ orderToken: fixtureToken }), []);
      }

      for (const state of ['held', 'canceled', 'shipped', 'wrong_order'] as const) {
        const fixtureToken = `fixture-delayed-${state}`;
        const saved: Row = { ...order, orderToken: fixtureToken, deliveryStatus: null, heldAt: null };
        const actual = new Date().toISOString();
        saved.merchizeProgressPayload = { success: true, data: [{ ...invoiceRow, order_progress: [
          { event: 'in_production', status: 'done', actual },
        ] }] };
        paidRows.push({ ...row, orderToken: fixtureToken });
        fulfillmentRows.push(saved);
        const notice = await enqueueCustomerFulfillmentMilestoneNotification('production', { ...contact, orderToken: fixtureToken });
        if (state === 'held') saved.heldAt = new Date();
        if (state === 'canceled') saved.deliveryStatus = 'cancelled';
        if (state === 'wrong_order') saved.djangoPaymentSaveCustomId = 'different-order';
        if (state === 'shipped') saved.merchizeProgressPayload = { success: true, data: [{ ...invoiceRow,
          order_progress: [{ event: 'shipment_started', status: 'done', actual }],
        }] };
        const before = buyerSubjects().length;
        await sendPendingCustomerNotifications({ orderToken: fixtureToken });
        assert.equal(buyerSubjects().length, before);
        assert.equal(customerNotices.find((n) => n.dedupeKey === notice.queuedKey)?.status,
          state === 'held' || state === 'wrong_order' ? 'pending' : 'suppressed');
        if (state === 'held') {
          saved.heldAt = null;
          t.mock.timers.tick(16 * 60_000);
          await sendPendingCustomerNotifications({ orderToken: fixtureToken });
          assert.equal(buyerSubjects().length, before + 1);
        }
      }
      // No browser, receipt, Django save, or supplier handoff exists at this checkpoint.
      const purchase = {
        ...contact, orderToken: 'fixture-closed-browser', paypalOrderId: 'fake-paypal',
        status: 'authorized', updatedAt: new Date(), capturePayload: null,
        authorizePayload: row.authorizePayload, djangoPaymentSaveCustomId: null,
        canonicalOrderSnapshot: null, canonicalOrderSnapshotVersion: null, canonicalOrderSnapshotHash: null,
      };
      paidRows.push(purchase);
      const beforeCapture = buyerSubjects().length;
      const captureData = { status: 'captured', capturePayload: { id: 'fake-capture', status: 'COMPLETED', amount } };
      const original = { ...purchase };
      const afterResponse: Array<() => Promise<void>> = [];
      assert.equal(await commitCaptureWithNotice(original, captureData, send => afterResponse.push(send)), true);
      assert.equal(buyerSubjects().length, beforeCapture, 'Email delivery does not delay the payment response');
      assert.equal(await commitCaptureWithNotice(original, captureData), false, 'losing webhook cannot queue a second notice');
      await enqueueCustomerFulfillmentMilestoneNotification('received', purchase);
      await sendPendingCustomerNotifications({ orderToken: purchase.orderToken });
      await afterResponse[0]();
      assert.equal(buyerSubjects().length, beforeCapture + 1);
      assert.match(buyerSubjects().at(-1) ?? '', /^Order received/u);
      assert.equal(customerNotices.filter((n) => n.orderToken === purchase.orderToken).length, 1);

      for (const scenario of ['race', 'retry', 'unknown'] as const) {
        const fixtureToken = `fixture-urgent-${scenario}`;
        paidRows.push({ ...row, orderToken: fixtureToken });
        const fixtureContact = { ...contact, orderToken: fixtureToken };
        const queued = await enqueueCustomerFulfillmentMilestoneNotification('received', fixtureContact);
        const notice = customerNotices.find((entry) => entry.dedupeKey === queued.queuedKey);
        const before = buyerSubjects().length;
        if (scenario === 'race') {
          await Promise.all([
            trySendQueuedUrgentCustomerNotification(queued),
            trySendQueuedUrgentCustomerNotification(queued),
            sendPendingCustomerNotifications({ orderToken: fixtureToken }),
          ]);
        } else {
          receivedError = scenario === 'retry'
            ? new Error('Test inbox not reached', { cause: { code: 'EAI_AGAIN' } })
            : new Error('Test inbox accepted the email but the response was lost');
          await trySendQueuedUrgentCustomerNotification(queued);
          receivedError = undefined;
          assert.equal(notice?.status, scenario === 'retry' ? 'failed' : 'delivery_unknown');
          assert.deepEqual(await sendPendingCustomerNotifications({ orderToken: fixtureToken }), []);
          t.mock.timers.tick(15 * 60_000);
          await sendPendingCustomerNotifications({ orderToken: fixtureToken });
        }
        assert.equal(notice?.status, scenario === 'unknown' ? 'delivery_unknown' : 'sent');
        assert.equal(buyerSubjects().length, before + 1);
        assert.match(buyerSubjects().at(-1) ?? '', /^Order received/u);
        assert.deepEqual(await sendPendingCustomerNotifications({ orderToken: fixtureToken }), []);
        assert.equal((await resendCustomerNotification(String(notice?.id))).ok, false);
      }
    });

    for (const reply of [
      'invalid_address', 'validating', 'empty', 'unexpected', 'timeout', 'lost_checkpoint', 'acknowledged',
      'local_first_push_timeout', 'local_first_push_estimate_changed', 'local_first_push_prior_attempt',
    ] as const) {
      const invalidAddress = reply === 'invalid_address';
      test(reply === 'timeout'
        ? 'after a lost push reply, overlapping admin and scheduled retries verify one release and send one email'
        : invalidAddress
        ? 'a matched invalid US address sends one correction notice without releasing the order'
        : `push reply: ${reply} does not cause a second push or premature buyer email`, async (t) => {
        isolatedEnvironment(t);
        const localReview = reply.startsWith('local_first_push_');
        process.env.MERCHIZE_FULFILLMENT_PUSH_ENABLED = localReview ? 'false' : 'true';
        if (localReview) {
          for (const [name, value] of Object.entries({
            NODE_ENV: 'development',
            MERCHIZE_LOCAL_FIRST_PUSH_ORDER_TOKEN: orderToken,
            MERCHIZE_LOCAL_FIRST_PUSH_MAX_COST_USD: '21.30',
          })) {
            const original = process.env[name];
            process.env[name] = value;
            t.after(() => { if (original === undefined) delete process.env[name]; else process.env[name] = original; });
          }
        }
        const timer = globalThis.setTimeout;
        t.mock.method(globalThis, 'setTimeout', (callback: () => void, delay?: number) =>
          timer(callback, delay === 1_500 || delay === 3_000 ? 0 : delay));
        const now = new Date();
        const address = {
          address: '1 Example Street', address2: '', city: 'Example City',
          state: 'CA', postal_code: '90001', country_code: 'US',
        };
        const amount = { value: '40.00', currencyCode: 'USD' };
        const purchase: Row = {
          orderToken, status: 'payment_saved', paypalOrderId: 'fixture-paypal',
          customerName: 'Fixture Buyer', customerEmail: 'buyer@example.test',
          createdAt: now, updatedAt: new Date(+now - 16 * 60_000),
          canonicalOrderSnapshot: null, canonicalOrderSnapshotVersion: null, canonicalOrderSnapshotHash: null,
          receiptLink: 'https://payment-receipts.codexchristi.shop/paypal/fixture.pdf', receiptFile: 'fixture',
          djangoOrderIntentOrderId: reference.merchizeExternalOrderNumber,
          djangoPaymentSaveCustomId: 'fixture-payment', countryIso2: 'US', countryIso3: 'USA',
          authorizePayload: { purchaseUnits: [{ amount }] },
          capturePayload: { id: 'fixture-capture', status: 'COMPLETED', amount },
          shippingSnapshot: {
            shipping_address_line_1: address.address, shipping_address_line_2: address.address2,
            shipping_city: address.city, shipping_state: address.state, zip_code: address.postal_code,
            shipping_country: 'USA',
          },
          cartSnapshot: [{ itemDetail: { sku: 'FIXTURE-M' }, quantity: 1 }],
          ...(localReview ? { lastErrorCode: 'MERCHIZE_PUSH_VERIFICATION_PENDING' } : {}),
          merchizeFulfillmentResponsePayload: {
            status: 201, success: true, data: {
              processing_status: 'completed',
              response_data: { data: { order_id: reference.merchizeExternalOrderNumber } },
            },
          },
        };
        const providerOrder: Row = {
          ...reference, id: 'fixture-ops', orderToken, djangoPaymentSaveCustomId: purchase.djangoPaymentSaveCustomId,
          merchizeOrderId: 'fixture-provider-order', heldAt: null, lastLookupAt: null, duplicateDetectedAt: null,
          pushAcknowledgedAt: null, pushVerifiedAt: null, updatedAt: now,
        };
        const attempts: Row[] = [], customerNotices: Row[] = [];
        if (localReview) attempts.push({
          id: 'skipped-fixture', orderToken, action: 'push_to_fulfillment',
          status: 'skipped', errorCode: 'MERCHIZE_PUSH_DISABLED_BY_CONFIG',
        });
        if (reply === 'local_first_push_prior_attempt') attempts.push({
          id: 'prior-rejection-fixture', orderToken, action: 'push_to_fulfillment',
          status: 'failed', errorCode: 'MERCHIZE_PUSH_REJECTED',
        });
        const ledger = {
          paypalIntent: fixtureTable([purchase]), paypalWebhookEvent: fixtureTable([]),
          paidOrderRecoveryProjection: fixtureTable([]), adminNotificationOutbox: fixtureTable([]),
          customerNotificationOutbox: fixtureTable(customerNotices),
          $transaction: (run: (tx: unknown) => Promise<unknown>) => run(ledger),
        };
        const orders = fixtureTable([providerOrder]);
        const attemptTable = fixtureTable(attempts);
        const ops = {
          merchizeFulfillmentAdminAction: fixtureTable([]),
          merchizeFulfillmentOrder: {
            ...orders,
            upsert: async () => ({ ...providerOrder }),
            findMany: async (query: { where: Row; include?: { syncAttempts?: { where: Row } } }) =>
              (await orders.findMany(query)).map(row => ({
                ...row, syncAttempts: attempts.filter(attempt => query.include?.syncAttempts &&
                  matches(attempt, query.include.syncAttempts.where)),
              })),
            findFirst: async (query: { where: Row; include?: { syncAttempts?: { where: Row } } }) => {
              const row = await orders.findFirst(query);
              const filter = query.include?.syncAttempts?.where;
              return row && {
                ...row,
                ...(filter ? { syncAttempts: attempts.filter((attempt) => matches(attempt, filter)) } : {}),
              };
            },
          },
          merchizeFulfillmentSyncAttempt: attemptTable,
          merchizeFulfillmentItem: fixtureTable([]),
          $transaction: (run: (tx: unknown) => Promise<unknown>) => run(ops),
        };
        global.__paypalTxLedger__ = ledger as unknown as NonNullable<typeof global.__paypalTxLedger__>;
        global.__merchizeFulfillmentOpsPrisma__ = ops as unknown as NonNullable<typeof global.__merchizeFulfillmentOpsPrisma__>;
        if (reply === 'lost_checkpoint') {
          const update = ops.merchizeFulfillmentOrder.updateMany;
          t.mock.method(ops.merchizeFulfillmentOrder, 'updateMany', async (args: Parameters<typeof update>[0]) => {
            if (args.data.pushAcknowledgedAt) throw new Error('Fixture outcome write failed');
            return update(args);
          });
        }
        const buyerMessages: string[] = [];
        t.mock.method(SendMailClient.prototype, 'sendMail', async (mail: {
          subject: string; to: Array<{ email_address: { address: string } }>;
        }) => {
          if (mail.to[0]?.email_address.address === purchase.customerEmail) buyerMessages.push(mail.subject);
          return {};
        });
        let pushCount = 0;
        let providerConfirmsRelease = false;
        let onVerificationRead: (() => Promise<void>) | undefined;
        let pushProgress = reply === 'validating' || localReview ? 'validating' : '';
        const unexpected: string[] = [];
        t.mock.method(globalThis, 'fetch', async (input: string | URL, init?: RequestInit) => {
          const url = new URL(String(input));
          const endpoint = url.pathname.split('/').at(-1);
          const deny = () => { unexpected.push(`${url.hostname} ${endpoint}`); throw Error('Unexpected fixture request'); };
          const ok = (data: unknown) => Response.json({ success: true, data });
          if (url.hostname !== 'merchize.example.test') return deny();
          if (endpoint === 'push') {
            if (invalidAddress) return deny();
            assert.equal(init?.method, 'POST');
            pushCount++;
            assert.ok(attempts.some((entry) => entry.action === 'push_to_fulfillment' && entry.status === 'running'));
            assert.deepEqual(JSON.parse(String(init?.body)), {
              order: { code: '', external_number: reference.merchizeExternalOrderNumber, identifier: reference.merchizeIdentifier },
            });
            if (reply === 'timeout' || reply === 'local_first_push_timeout')
              throw new DOMException('Fixture timeout after dispatch', 'AbortError');
            if (reply === 'empty') return new Response(null, { status: 200 });
            if (reply === 'unexpected') return Response.json({ message: 'Unexpected fixture envelope' });
            return ok(true);
          }
          if (init?.method !== 'GET' && endpoint !== 'list-orders-ticket') return deny();
          const item = { _id: 'fixture-item', quantity: 1, ffm_mapped_catalog_sku: 'FIXTURE-M', ffm_map_item_status: 'mapped', variant: { is_active: true } };
          if (endpoint === 'order-detail') return ok({
            ...invoiceRow, _id: providerOrder.merchizeOrderId,
            order_status: providerConfirmsRelease ? 'fulfilled' : 'unfulfilled', items: [item],
          });
          if (endpoint === providerOrder.merchizeOrderId) return ok({
            ...invoiceRow, _id: providerOrder.merchizeOrderId, order_status: 'open',
            validate_shipping_address: invalidAddress ? 'street_undefined' : 'valid',
            artwork_status: 'ready', paid_at: now.toISOString(),
            fulfillment_status: providerConfirmsRelease ? 'fulfilled' : 'unfulfilled',
            has_push_fulfill: providerConfirmsRelease,
            estimated_ffm_cost: { total: reply === 'local_first_push_estimate_changed' ? 22 : 21.3 },
            push_to_fulfillment_progress: providerConfirmsRelease ? 'pushed' : pushProgress, items: [item],
          });
          if (endpoint === 'buyerdetails') {
            await new Promise<void>((resolve) => timer(resolve, 2));
            return ok({ shipping_address: address });
          }
          if (endpoint === 'order-invoice') return ok([{ ...invoiceRow, fulfillment_cost: 0 }]);
          if (endpoint === 'send-to-fulfillment-date') {
            if (onVerificationRead) await onVerificationRead();
            return ok({ is_pushed: providerConfirmsRelease, is_failed: false });
          }
          if (endpoint === 'order-progress') return ok([{ ...invoiceRow, order_progress: [{
            event: 'pushed_order', status: providerConfirmsRelease ? 'done' : 'pending', actual: new Date().toISOString(),
          }] }]);
          if (endpoint === 'unfulfilled') return ok([item]);
          if (endpoint === 'histories') return ok([{ event: 'map_item' }, { event: 'order_imported' }]);
          if (['address-suggestion', 'require-attention', 'tracking', 'transaction-fee',
            'list-orders-ticket'].includes(endpoint ?? '')) return ok([]);
          return deny();
        });

        if (localReview) {
          assert.equal(await readLocalFirstPushReview('other-order', 'fixture-payment'), null);
          assert.equal(await readLocalFirstPushReview(orderToken, 'fixture-payment'),
            reply === 'local_first_push_timeout' ? 21.3 : null);
          await runPayPalRecoveryScanner();
          assert.equal(pushCount, 0, 'The scoped local setting does not enable automatic push.');
        }
        const run = () => runPaidFulfillmentProcessing(orderToken, {
          executionScope: 'merchize_fulfillment_only',
          ...(localReview ? {
            triggerSource: 'manual_admin' as const, overrideMerchizeFulfillmentPushDisabled: true,
            localFirstPushEstimateUsd: 21.3,
          } : {}),
        });
        const result = await run();
        if (invalidAddress) {
          assert.equal(purchase.lastErrorCode, 'MERCHIZE_ADDRESS_INVALID');
          assert.equal(purchase.status, 'fulfillment_attention_required');
          assert.deepEqual(customerNotices.map(({ type, status }) => ({ type, status })), [
            { type: 'paid_order_address_correction_required', status: 'sent' },
          ]);
          assert.deepEqual(await sendPendingCustomerNotifications(), []);
          assert.equal(buyerMessages.length, 1);
          assert.match(buyerMessages[0], /^Check your delivery address/u);
          assert.equal(pushCount, 0);
          assert.deepEqual(unexpected, []);
          return;
        }
        if (reply === 'validating' || reply === 'local_first_push_estimate_changed' ||
          reply === 'local_first_push_prior_attempt') {
          assert.equal(result?.pushRequestOutcome,
            reply === 'local_first_push_prior_attempt' ? 'unconfirmed' : 'not_sent');
          assert.equal(purchase.lastErrorCode, 'MERCHIZE_PUSH_VERIFICATION_PENDING');
          assert.equal(pushCount, 0);
          assert.deepEqual(unexpected, []);
          assert.deepEqual(await sendPendingCustomerNotifications(), []);
          assert.deepEqual(buyerMessages, []);
          return;
        }
        assert.equal(result?.pushRequestOutcome, reply === 'acknowledged' ? 'acknowledged' : 'unconfirmed');
        assert.equal(pushCount, 1);
        const pushAttempt = attempts.find((entry) => entry.action === 'push_to_fulfillment' && entry.status !== 'skipped');
        assert.equal(pushAttempt?.status, reply === 'acknowledged' ? 'succeeded'
          : reply === 'lost_checkpoint' ? 'running' : 'unconfirmed');
        assert.equal(Boolean(providerOrder.pushAcknowledgedAt), reply === 'acknowledged');
        assert.equal(purchase.status, 'payment_saved');
        assert.deepEqual(customerNotices, []);
        assert.deepEqual(await sendPendingCustomerNotifications(), []);
        assert.deepEqual(buyerMessages, []);
        if (localReview) {
          assert.equal(await readLocalFirstPushReview(orderToken, 'fixture-payment'), null);
          assert.equal((await run())?.pushRequestOutcome, 'not_sent');
          assert.equal(pushCount, 1, 'A second manual confirmation cannot resend a timed-out push.');
          process.env.MERCHIZE_FULFILLMENT_PUSH_ENABLED = 'true';
        }

        const retryFromAdmin = () => runPaidFulfillmentProcessing(orderToken, {
          triggerSource: 'manual_admin', executionScope: 'merchize_fulfillment_only',
        });
        const savedCapture = structuredClone(purchase.capturePayload);
        async function overlapRetries(owner: 'recovery_scanner' | 'manual_admin') {
          const reading = Promise.withResolvers<void>();
          const replyAllowed = Promise.withResolvers<void>();
          onVerificationRead = () => {
            onVerificationRead = undefined;
            reading.resolve();
            return replyAllowed.promise;
          };
          const first = owner === 'recovery_scanner' ? runPayPalRecoveryScanner() : retryFromAdmin();
          try {
            await Promise.race([reading.promise, first.then(() => assert.fail('Expected a provider read before the retry ended'))]);
            const lock = purchase.postProcessingLockId;
            assert.ok(lock);
            assert.equal(purchase.processingTriggerSource, owner);
            if (owner === 'recovery_scanner') {
              assert.equal(await retryFromAdmin(), undefined);
            } else {
              assert.deepEqual((await runPayPalRecoveryScanner()).candidates, []);
            }
            assert.equal(purchase.postProcessingLockId, lock);
            assert.equal(pushCount, 1);
            assert.deepEqual(await sendPendingCustomerNotifications(), []);
            assert.deepEqual(buyerMessages, []);
          } finally {
            replyAllowed.resolve();
            await first;
          }
        }
        if (reply === 'timeout') await overlapRetries('recovery_scanner');
        else await runPayPalRecoveryScanner();
        assert.equal(pushCount, 1, 'a blank, not-pushed read must not allow another POST');
        assert.equal(purchase.lastErrorCode, 'MERCHIZE_PUSH_VERIFICATION_PENDING');
        assert.deepEqual(await sendPendingCustomerNotifications(), []);

        pushProgress = 'validating';
        process.env.MERCHIZE_FULFILLMENT_PUSH_ENABLED = 'false';
        if (reply === 'timeout') await overlapRetries('manual_admin');
        else await runPayPalRecoveryScanner();
        assert.equal(purchase.lastErrorCode, 'MERCHIZE_PUSH_VERIFICATION_PENDING', 'the push switch must not prevent verification');
        assert.equal(pushCount, 1);
        assert.deepEqual(customerNotices, []);

        providerConfirmsRelease = true;
        await runPayPalRecoveryScanner();
        if (localReview) {
          assert.equal(purchase.status, 'fulfillment_attention_required', 'Four unsuccessful checks stop the automatic retry');
          await run();
        }
        assert.equal(purchase.status, 'completed');
        assert.equal(pushCount, 1);
        assert.ok(providerOrder.pushVerifiedAt instanceof Date);
        assert.deepEqual(buyerMessages, [], 'the preparation email waits for the scheduled sender');
        await sendPendingCustomerNotifications();
        await sendPendingCustomerNotifications();
        assert.equal(buyerMessages.length, 1);
        assert.match(buyerMessages[0], /^Your order was sent for preparation/u);
        assert.deepEqual(purchase.capturePayload, savedCapture);
        assert.deepEqual(unexpected, [], 'no PayPal, Django, import, or unexpected provider requests');
      });
    }
  });
});
