import { createRoot } from 'react-dom/client';
import ShopAdminPage from '@/app/admin/(dashboard)/shop/page';
import DeliveryReconciliationPage from '@/app/admin/(dashboard)/shop/delivery-reconciliation/page';
import PaidOrderRecoveryQueuePanel from '@/components/UI/Admin/dashboard/PaidOrderRecoveryQueuePanel';
import type { ShopOpsDataTargetView } from '@/lib/prisma/shop/shopOpsDataTarget';

const params = new URLSearchParams(location.search);
const scenario = params.get('scenario') ?? 'populated';
const overviewPath = '/admin/shop';
const recoveryPath = '/admin/shop/paid-order-recovery';
const deliveryPath = '/admin/shop/delivery-reconciliation';
const counts = { recovery: 41, attention: 29, released: 67, paypal: 2 };
const reads: Array<keyof typeof counts> = [];
let authorized = false;

export async function requireAdminPage({ scope }: { scope: string }) {
  if (scope !== (location.pathname === overviewPath ? 'shop' : 'shop.view')) {
    throw new Error('Unexpected admin scope in the fixture');
  }
  authorized = true;
}

function readCount(key: keyof typeof counts) {
  reads.push(key);
  if (!authorized) throw new Error('The page must authorize before it reads a queue');
  if (scenario === 'empty') return 0;
  if (scenario === 'unavailable' && key === 'attention') {
    throw new Error('Synthetic attention query failed');
  }
  return counts[key];
}

export async function countOpenAdminPaidOrderRecoveryRows() {
  return readCount('recovery');
}

export async function getPayPalPaymentReconciliationDashboardSummary() {
  return { total: readCount('paypal') };
}

export function getShopOpsDataTargetView(): ShopOpsDataTargetView {
  const aligned = scenario !== 'misaligned';
  return {
    aligned,
    target: aligned ? 'dev' : null,
    configured: aligned,
    configurationError: aligned ? null : 'Synthetic target mismatch',
    isLocalProductionTarget: false,
    localProductionMutationsEnabled: false,
    nodeEnv: 'test',
    source: 'canonical',
  };
}

export function isMerchizeFulfillmentOpsDatabaseConfigured() {
  return true;
}

export function getMerchizeFulfillmentOpsPrisma() {
  const at = new Date('2026-11-24T12:00:00Z');
  const ref = { code: 'TEST-DELIVERED', external_number: 'ORD-TEST-DELIVERED' };
  return {
    merchizeFulfillmentOrder: {
      async count({ where }: { where: { AND: unknown[] } }) {
        return readCount(where.AND.length ? 'attention' : 'released');
      },
      async findMany() {
        if (location.pathname !== deliveryPath || !authorized) {
          throw new Error('Unexpected delivery queue row query');
        }
        const held = {
          id: 'test-held',
          orderToken: 'synthetic-order-held',
          merchizeOrderCode: 'TEST-HELD',
          merchizeExternalOrderNumber: 'ORD-TEST-HELD',
          pushVerifiedAt: at,
          heldAt: at,
          deliveryStatus: null,
        };
        const delivered = {
          id: 'test-delivered',
          orderToken: 'synthetic-order-delivered',
          merchizeOrderCode: ref.code,
          merchizeExternalOrderNumber: ref.external_number,
          pushVerifiedAt: at,
          lastProgressSyncAt: at,
          lastTrackingSyncAt: at,
          deliveryStatus: 'delivered_verified',
          merchizeProgressPayload: {
            success: true,
            data: [
              {
                ...ref,
                order_progress: [{ event: 'delivered', status: 'done', actual: at.toISOString() }],
              },
            ],
          },
          merchizeTrackingPayload: {
            success: true,
            data: [
              {
                ...ref,
                _id: 'test-package',
                shipment_status: 'delivered',
                tracking_number: 'TEST-1234',
              },
            ],
          },
        };
        return params.get('view') === 'all' ? [held, delivered] : [held];
      },
    },
  };
}

async function screen() {
  if (location.pathname === recoveryPath) {
    return (
      <PaidOrderRecoveryQueuePanel
        filters={{ search: '', status: params.get('status') === 'open' ? 'open' : 'all' }}
      />
    );
  }
  if (location.pathname === deliveryPath) {
    return DeliveryReconciliationPage({
      searchParams: Promise.resolve(Object.fromEntries(params)),
    });
  }
  if (location.pathname !== overviewPath) throw new Error('Unexpected overview fixture route');
  const overview = await ShopAdminPage();
  const expected = scenario === 'misaligned' ? '' : Object.keys(counts).sort().join(',');
  if (!authorized || reads.sort().join(',') !== expected) {
    throw new Error('The overview read the wrong queues or did not authorize');
  }
  return overview;
}

const content = await screen();
createRoot(document.getElementById('root')!).render(
  <main className='min-h-screen bg-[#171a20] text-slate-100'>
    <h1 className='px-3 pt-4 text-lg font-semibold sm:px-5'>Shop Operations</h1>
    {content}
  </main>,
);
