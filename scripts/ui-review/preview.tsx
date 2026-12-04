import React from 'react';
import Link from 'next/link';
import { orderStatusBackLink } from '../../src/lib/shop/checkout/customerOrderPaths';
import ShopNotFound from '../../src/app/shop/not-found';
import ProductNotFound from '../../src/app/shop/product/not-found';
import Footer from '../../src/components/UI/Shop/Footer';
import { CartEmptyComponent } from '../../src/components/UI/Shop/Cart/CartEmptyComponent';
import AdminCopyValueButton from '../../src/components/UI/Admin/dashboard/AdminCopyValueButton';
import PaidOrderProviderTimeline from '../../src/components/UI/Admin/dashboard/PaidOrderProviderTimeline';
import AdminDashboardNavigationList from '../../src/components/UI/Admin/shell/AdminDashboardNavigationList';
import { Package } from 'lucide-react';
import { createRoot } from 'react-dom/client';
import CheckoutConfirmationView from '../../src/components/UI/Shop/Checkout/CheckoutConfirmationView';
import OrderDesk from '../../src/app/shop/track-order/_components/OrderDesk';
import Orders, {
  HistoryHeader,
  HistoryEmpty,
  HistoryUnavailable,
  OrderIdentity,
  OrderLines,
  OrderStatusLink,
  ReceiptLink,
} from '../../src/app/shop/account-overview/order-history/_components/orders';
import DeliveryUpdates from '../../src/app/shop/account-overview/order-history/_components/delivery-updates';
import {
  CopyReference,
  LinkGuestOrder,
} from '../../src/app/shop/account-overview/order-history/_components/history-actions';
import CometsContainer from '../../src/components/UI/general/CometsContainer';
import styles from '../../src/app/shop/account-overview/order-history/orderHistory.module.css';
import type { HistoryOrder } from '../../src/lib/shop/orderHistory/model';
import type { MappedProcessingState } from '../../src/lib/paypal/txLedger/mapLedgerToProcessingState';

const order: HistoryOrder = {
  orderToken: 'synthetic-order-0001',
  reference: 'SYNTHETIC-0001',
  createdAt: '2026-11-20T10:00:00.000Z',
  displayDate: '2026-11-20T10:00:00.000Z',
  dateLabel: 'Paid',
  status: 'Order confirmed',
  needsReview: false,
  refunded: false,
  paidAmount: '$42.00',
  expectedAmount: '$42.00',
  shippingAmount: '$7.00',
  receiptAvailable: true,
  detailsAvailable: true,
  detailsSource: 'purchase_snapshot',
  lines: [
    {
      id: 'synthetic-line-1',
      title: 'Faith and hope embroidered cotton sweatshirt with a long product title',
      quantity: 2,
      options: 'Size: Medium, Color: Heather gray',
      image: null,
      unitAmount: '$17.50',
      lineAmount: '$35.00',
    },
  ],
};
const params = new URLSearchParams(location.search);
const scenario = params.get('state') || 'received';
const path = location.pathname;
const detailHref = '/shop/account-overview/order-history/synthetic-order-0001';
const state: MappedProcessingState = {
  flowStatus: 'completed',
  steps: [
    { key: 'receiptUpload', label: 'Payment', status: 'success' },
    { key: 'paymentSave', label: 'Receipt', status: 'success' },
    { key: 'orderPush', label: 'Order confirmation', status: 'success' },
  ],
  receiptLink: '/synthetic-receipt',
  receiptFileName: 'synthetic-receipt.pdf',
  updatedAt: '2026-11-20T11:30:00.000Z',
  paidAmountLabel: '$42.00',
  supportReference: 'synthetic-order-0001',
  shortSupportReference: 'synthetic',
  needsManualReview: false,
  postPurchaseStage: 'order_received',
};
if (scenario === 'address') state.postPurchaseStage = 'checking_delivery_details';
if (scenario === 'production') state.postPurchaseStage = 'production_started';
if (scenario === 'shipped') state.postPurchaseStage = 'shipped';
if (scenario === 'delivered') state.postPurchaseStage = 'delivered';
if (scenario === 'delayed') {
  delete state.postPurchaseStage;
  state.flowStatus = 'error';
  state.needsManualReview = true;
  state.receiptLink = undefined;
}
if (scenario === 'unpaid') {
  delete state.postPurchaseStage;
  state.flowStatus = 'processing';
  state.paidAmountLabel = undefined;
  state.receiptLink = undefined;
}
if (scenario === 'loading') {
  delete state.postPurchaseStage;
  state.receiptLink = undefined;
}
function Details() {
  return (
    <>
      <HistoryHeader detail />
      <article className={styles.details}>
        <OrderIdentity order={order} />
        <div className={styles.orderLinks}>
          <OrderStatusLink orderToken={order.orderToken} location={{ from: 'details' }} />
          <ReceiptLink order={order} />
        </div>
        <DeliveryUpdates
          orderToken={order.orderToken}
          unavailable={scenario === 'unavailable'}
          updates={
            ['shipped', 'label-created'].includes(scenario)
              ? [
                  {
                    orderToken: order.orderToken,
                    reference: 'synthetic-fulfillment',
                    progress: null,
                    tracking: scenario === 'shipped' ? 'On the way' : 'Tracking available',
                    progressCheckedAt: null,
                    trackingCheckedAt: '2026-11-20T11:30:00.000Z',
                    milestones: [
                      { label: 'In production', at: '2026-11-20T11:30:00.000Z' },
                    ],
                    packages: [
                      {
                        id: 'synthetic-package',
                        status: scenario === 'shipped' ? 'On the way' : 'Shipping label created',
                        delivered: false,
                        carrier: 'Example carrier',
                        trackingNumber: 'SYNTHETIC-TRACKING-0001',
                        trackingUrl: 'https://tracking.example.invalid/synthetic',
                        estimatedShipmentAt: scenario === 'label-created' ? '2026-11-27T10:00:00.000Z' : null,
                        estimatedDeliveryAt: '2026-12-14T10:00:00.000Z',
                      },
                    ],
                  },
                ]
              : []
          }
        />
        <section className={styles.detailSection}>
          <h2>Items</h2>
          <OrderLines order={order} />
        </section>
        <dl className={styles.amounts}>
          <div>
            <dt>Payment received</dt>
            <dd>{order.paidAmount}</dd>
          </div>
          <div>
            <dt>Order total</dt>
            <dd>{order.expectedAmount}</dd>
          </div>
          <div>
            <dt>Shipping included</dt>
            <dd>{order.shippingAmount}</dd>
          </div>
        </dl>
        <details className={styles.fullReference}>
          <summary>Full order reference</summary>
          <div className={styles.reference}>
            <span className={styles.referenceText}>{order.reference}</span>
            <CopyReference value={order.reference} />
          </div>
        </details>
      </article>
    </>
  );
}
function App() {
  if (path === '/shop/track-order') return <OrderDesk />;
  if (path === '/preview/fulfillment-timeline') {
    return (
      <main className='mx-auto max-w-3xl p-5'>
        <h1 className='mb-4 text-xl'>Fulfillment evidence</h1>
        <PaidOrderProviderTimeline timeline={{
          importedAt: '2026-11-14T09:50:00.000Z',
          pushedAt: '2026-11-14T10:00:00.000Z',
          supplierPaidAt: '2026-11-20T10:50:00.000Z',
          productionStartedAt: '2026-11-20T11:30:00.000Z',
          packages: [{
            name: 'RP-EXAMPLE-F1',
            tracking: {
              carrier: 'USPS', trackingNumber: 'DEMO-TRACKING-001', status: 'Shipping label created',
              url: 'https://tools.usps.com/go/TrackConfirmAction?tLabels=DEMO-TRACKING-001',
            },
            steps: [
              { event: 'order_imported', label: 'Imported', done: true, actualAt: '2026-11-14T09:50:00.000Z', expectedAt: null, expectedBusinessDays: null, pastEstimate: false },
              { event: 'fulfillment_cost_paid', label: 'Supplier cost paid', done: true, actualAt: '2026-11-20T10:50:00.000Z', expectedAt: null, expectedBusinessDays: null, pastEstimate: false },
              { event: 'in_production', label: 'In production', done: true, actualAt: '2026-11-20T11:30:00.000Z', expectedAt: null, expectedBusinessDays: null, pastEstimate: false },
              { event: 'shipment_started', label: 'Shipment started', done: false, actualAt: null, expectedAt: '2026-11-26T11:30:00.000Z', expectedBusinessDays: 4, pastEstimate: false },
              { event: 'in_transit', label: 'In transit', done: false, actualAt: null, expectedAt: null, expectedBusinessDays: null, pastEstimate: false },
              { event: 'delivered', label: 'Delivered', done: false, actualAt: null, expectedAt: '2026-12-15T11:30:00.000Z', expectedBusinessDays: 13, pastEstimate: false },
            ],
          }],
          entries: [
            { label: 'Package tracking updated', at: '2026-11-20T12:30:00.000Z' },
            { label: 'Automatically sent to fulfillment', at: '2026-11-14T10:00:00.000Z' },
          ],
        }} />
      </main>
    );
  }
  if (path === '/preview/shop-not-found') return <ShopNotFound />;
  if (path === '/preview/product-not-found') return <ProductNotFound />;
  if (path === '/preview/footer')
    return (
      <>
        <main className='p-5'>
          <h1>Shop footer preview</h1>
        </main>
        <Footer />
      </>
    );
  if (path === '/preview/cart-empty')
    return (
      <main className='mx-auto max-w-xl p-5'>
        <h1 className='mb-5 text-xl'>Your cart</h1>
        <CartEmptyComponent />
      </main>
    );
  if (path === '/preview/admin')
    return (
      <main className='mx-auto max-w-xl p-5'>
        <h1 className='mb-5 text-xl'>Admin controls</h1>
        <div className='mb-5 flex items-center justify-between gap-3 rounded-md border border-white/10 p-4'>
          <span>SYNTHETIC-REFERENCE</span>
          <AdminCopyValueButton label='order reference' value='SYNTHETIC-REFERENCE' />
        </div>
        <AdminDashboardNavigationList
          activeSection='shop'
          mode={innerWidth < 768 ? 'mobile' : 'desktop'}
          groups={[
            {
              id: 'shop',
              label: 'Shop',
              items: [
                { title: 'Shop overview', href: '/preview/admin', section: 'shop', icon: Package },
                {
                  title: 'Paid order recovery',
                  href: '/preview/admin?view=recovery',
                  section: 'shop-paid-order-recovery',
                  icon: Package,
                  description: 'Review saved order issues',
                  count: '3',
                },
              ],
            },
          ]}
        />
      </main>
    );
  if (path.includes('/confirmation/'))
    return (
      <CheckoutConfirmationView
        orderToken={order.orderToken}
        state={['loading', 'lookup-error'].includes(scenario) ? null : state}
        paid={!['unpaid', 'loading', 'lookup-error'].includes(scenario)}
        hasData={!['loading', 'lookup-error'].includes(scenario)}
        lookupError={
          scenario === 'lookup-error'
            ? 'We couldn’t refresh the order status. Please try again before starting another payment.'
            : null
        }
        accessRequired={scenario === 'denied'}
        refunded={scenario === 'refunded'}
        refreshing={scenario === 'busy'}
        copied={scenario === 'copied'}
        backLink={orderStatusBackLink(order.orderToken, Object.fromEntries(params))}
        orderHistoryLink={`${detailHref}#delivery-updates`}
        fulfillmentCheckedAt={scenario === 'production' ? '2026-11-20T11:30:00.000Z' : null}
        recovery={
          <form className='mt-4 grid gap-3'>
            <label>
              Email used at checkout
              <input type='email' className='block w-full rounded border p-2 bg-black' />
            </label>
            <button className='min-h-11 rounded border'>Send email code</button>
          </form>
        }
        onRefresh={() => {}}
        onDownload={() => {}}
        onCopy={() => navigator.clipboard.writeText(order.reference)}
      />
    );
  return (
    <main className='mx-auto w-full max-w-4xl px-4 py-5'>
      <div className={styles.surface}>
        {path === detailHref ? (
          <Details />
        ) : scenario === 'unavailable' ? (
          <HistoryUnavailable />
        ) : (
          <>
            <HistoryHeader />
            <LinkGuestOrder />
            <nav aria-label='Purchase filters' className={styles.filters}>
              <Link href='/shop/account-overview/order-history' aria-current='page'>
                All orders
              </Link>
              <Link href='/shop/account-overview/order-history?state=empty'>Refunded</Link>
            </nav>
            {scenario === 'empty' ? (
              <HistoryEmpty />
            ) : (
              <Orders
                orders={[
                  order,
                  {
                    ...order,
                    orderToken: 'synthetic-order-0002',
                    reference: 'SYNTHETIC-LONG-REFERENCE-0002-ABCDEFGH',
                    status: 'Needs review',
                    needsReview: true,
                    receiptAvailable: false,
                  },
                ]}
                location={{}}
              />
            )}
          </>
        )}
      </div>
    </main>
  );
}
createRoot(document.getElementById('root')!).render(
  <CometsContainer cometMotion='static'>
    <App />
  </CometsContainer>,
);
