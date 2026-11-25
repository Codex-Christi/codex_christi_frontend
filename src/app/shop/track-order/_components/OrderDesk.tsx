'use client';

import Image from 'next/image';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import {
  ArrowLeft,
  ArrowRight,
  ArrowUpRight,
  Check,
  Copy,
  FileText,
  LockKeyhole,
  Package,
  RefreshCw,
} from 'lucide-react';
import CustomShopLink from '@/components/UI/Shop/HelperComponents/CustomShopLink';
import { customerPostPurchaseDescriptions } from '@/lib/shop/checkout/customerPostPurchaseStage';
import type { TrackingDetail } from '@/lib/shop/orderTracking/types';
import { useAuthStore } from '@/stores/authStore';
import { filterOrders, formatOrderDate, orderGroup, type OrderFilter } from './orderDeskModel';
import { useOrderDesk } from './useOrderDesk';
import styles from '../orderDesk.module.css';

export default function OrderDesk(props: { signInHref?: string }) {
  const identity = useAuthStore((state) => `${state.accountOwnerId ?? ''}:${state.status}`);
  return <OrderDeskContent key={identity} {...props} />;
}

function OrderDeskContent({
  signInHref = '/shop/auth/login?next=%2Fshop%2Ftrack-order',
}: {
  signInHref?: string;
}) {
  const desk = useOrderDesk();
  const [email, setEmail] = useState('');
  const [reference, setReference] = useState('');
  const [withoutReference, setWithoutReference] = useState(false);
  const [code, setCode] = useState('');
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<OrderFilter>('all');
  const codeInput = useRef<HTMLInputElement>(null);
  const emailInput = useRef<HTMLInputElement>(null);
  const focusAfterClear = useRef(false);
  const resultsHeading = useRef<HTMLHeadingElement>(null);
  const accessPanel = useRef<HTMLElement>(null);
  const orderList = useRef<HTMLDivElement>(null);
  const access = desk.snapshot?.access ?? 'none';
  const orders = desk.snapshot?.orders ?? [];
  const verified = access !== 'none';
  const shown = filterOrders(orders, query, filter);

  useEffect(() => {
    if (desk.busy) return;
    if (desk.phase === 'code') codeInput.current?.focus();
    else if (focusAfterClear.current && !verified) {
      emailInput.current?.focus();
      focusAfterClear.current = false;
    }
  }, [desk.phase, desk.busy, verified]);
  useEffect(() => {
    if (verified && !desk.detail && !desk.busy) resultsHeading.current?.focus();
  }, [verified, desk.detail, desk.busy]);
  useEffect(() => {
    const panel = accessPanel.current;
    if (!panel) return;
    const measure = () => {
      panel.dataset.stickyFit = String(
        panel.getBoundingClientRect().height <= window.innerHeight - 48,
      );
    };
    measure();
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure);
    observer?.observe(panel);
    window.addEventListener('resize', measure);
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', measure);
    };
  }, []);
  useEffect(() => {
    if (orderList.current) orderList.current.scrollTop = 0;
  }, [desk.pageNumber, query, filter]);

  function changePage(direction: 'next' | 'previous') {
    setQuery('');
    setFilter('all');
    void (direction === 'next' ? desk.nextPage() : desk.previousPage());
  }

  function readList(cursor: string | null = null, account = false) {
    setQuery('');
    setFilter('all');
    void desk.readList(cursor, account);
  }

  function clearAccess() {
    focusAfterClear.current = true;
    setEmail('');
    setReference('');
    setCode('');
    setWithoutReference(false);
    setQuery('');
    setFilter('all');
    void desk.clearAccess();
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (desk.phase === 'code') void desk.verifyCode(code);
    else {
      setCode('');
      void desk.requestCode(email, withoutReference ? '' : reference);
    }
  }

  return (
    <main className={styles.page}>
      <header className={styles.heading}>
        <h1>Track your orders.</h1>
      </header>
      <div className={styles.grid}>
        <aside
          ref={accessPanel}
          className={`${styles.panel} ${styles.accessPanel}`}
          aria-label='Order access'
        >
          <div className={styles.accessChoices} aria-label='Choose how to find an order'>
            <button type='button' aria-pressed={access !== 'account'} onClick={clearAccess}>
              Guest order
            </button>
            {desk.signedIn || access === 'account' ? (
              <button
                type='button'
                aria-pressed={access === 'account'}
                disabled={desk.busy}
                onClick={() => readList(null, true)}
              >
                Your account
              </button>
            ) : (
              <CustomShopLink href={signInHref} prefetch={false}>
                Sign in
              </CustomShopLink>
            )}
          </div>

          {verified ? (
            <div className={styles.accessContent}>
              <p className={styles.verified}>
                <Check size={16} aria-hidden='true' />
                {access === 'account' ? 'Signed-in account' : 'Email verified'}
              </p>
              <h2>{access === 'account' ? 'Your account orders' : 'Your orders stay private.'}</h2>
              <p className={styles.muted}>
                {access === 'account'
                  ? 'These orders belong to the account you’re signed in to.'
                  : 'You can now view the purchases found with the email you verified.'}
              </p>
              {desk.snapshot?.email && <p className={styles.email}>{desk.snapshot.email}</p>}
              <button type='button' className={styles.textButton} onClick={clearAccess}>
                {access === 'account' ? 'Find a guest order' : 'Verify another email'}
              </button>
              <details className={styles.disclosure}>
                <summary>What can I search?</summary>
                <p>
                  Search by name, order number, item, date or paid total. Filters apply to the
                  orders on the current page. Only orders you have access to are shown.
                </p>
              </details>
              {access === 'account' && (
                <CustomShopLink
                  className={styles.textLink}
                  href='/shop/account-overview/order-history'
                  prefetch={false}
                >
                  Open order history <ArrowUpRight size={15} aria-hidden='true' />
                </CustomShopLink>
              )}
            </div>
          ) : (
            <div className={styles.accessContent}>
              <h2>{desk.phase === 'code' ? 'Check your email' : 'Find your order'}</h2>
              <p className={styles.muted}>
                {desk.phase === 'code'
                  ? 'Enter the six-digit code to view your order details.'
                  : 'Use the email you entered at checkout. We’ll verify it before showing your orders.'}
              </p>
              <form onSubmit={submit} className={styles.form}>
                <fieldset disabled={desk.busy}>
                  {desk.phase === 'code' ? (
                    <label htmlFor='tracking-code'>
                      Six-digit code
                      <input
                        ref={codeInput}
                        id='tracking-code'
                        name='code'
                        inputMode='numeric'
                        autoComplete='one-time-code'
                        pattern='[0-9]{6}'
                        minLength={6}
                        maxLength={6}
                        required
                        value={code}
                        onChange={(event) =>
                          setCode(event.target.value.replace(/\D/gu, '').slice(0, 6))
                        }
                        aria-describedby='tracking-feedback'
                      />
                    </label>
                  ) : (
                    <>
                      <label htmlFor='tracking-email'>
                        Email used at checkout
                        <input
                          id='tracking-email'
                          ref={emailInput}
                          name='email'
                          type='email'
                          autoComplete='email'
                          maxLength={254}
                          required
                          value={email}
                          onChange={(event) => setEmail(event.target.value)}
                        />
                      </label>
                      {!withoutReference && (
                        <label htmlFor='tracking-reference'>
                          Order number
                          <input
                            id='tracking-reference'
                            name='reference'
                            autoComplete='off'
                            maxLength={128}
                            required
                            value={reference}
                            onChange={(event) => setReference(event.target.value)}
                          />
                        </label>
                      )}
                      <button
                        type='button'
                        className={styles.textButton}
                        onClick={() => {
                          setWithoutReference(!withoutReference);
                          setReference('');
                        }}
                      >
                        {withoutReference
                          ? 'I have my order number'
                          : 'I don’t have the order number'}
                      </button>
                      {withoutReference && (
                        <p className={styles.helper}>
                          After verifying your email, you can find purchases made with that address,
                          including completed orders.
                        </p>
                      )}
                    </>
                  )}
                  <button type='submit' className={styles.primary} aria-busy={desk.busy}>
                    {desk.busy
                      ? 'Please wait…'
                      : desk.phase === 'code'
                        ? 'Verify and view orders'
                        : 'Send verification code'}
                    {!desk.busy && <ArrowRight size={16} aria-hidden='true' />}
                  </button>
                </fieldset>
              </form>
              {desk.phase === 'code' ? (
                <div className={styles.codeActions}>
                  <button
                    type='button'
                    className={styles.textButton}
                    disabled={desk.busy || desk.resendSeconds > 0}
                    onClick={() => {
                      setCode('');
                      void desk.requestCode(email, withoutReference ? '' : reference);
                    }}
                  >
                    {desk.resendSeconds > 0
                      ? `Send another code in ${desk.resendSeconds}s`
                      : 'Send another code'}
                  </button>
                  <button type='button' className={styles.textButton} onClick={clearAccess}>
                    Change order details
                  </button>
                </div>
              ) : (
                <details className={styles.disclosure}>
                  <summary>Where is my order number?</summary>
                  <p>
                    Look in your order confirmation email or receipt. A carrier’s tracking number is
                    a different reference.
                  </p>
                </details>
              )}
            </div>
          )}
          <div id='tracking-feedback' className={styles.feedback}>
            {desk.error && (
              <p className={styles.error} role='alert'>
                {desk.error}
              </p>
            )}
            <p className={styles.muted} role='status'>
              {desk.message}
            </p>
          </div>
        </aside>

        <section
          className={`${styles.panel} ${styles.workspace} ${verified && !desk.detail ? styles.listWorkspace : ''}`}
          aria-label='Order status'
          aria-busy={desk.busy}
        >
          {desk.busy ? (
            <div className={styles.empty} role='status'>
              <RefreshCw size={25} aria-hidden='true' />
              <h2>Reading saved order details…</h2>
              <p>We’ll show the latest saved information.</p>
            </div>
          ) : !verified ? (
            <div className={styles.empty}>
              <div className={styles.lockArt} aria-hidden='true'>
                <LockKeyhole size={34} />
              </div>
              <h2>Your orders stay private.</h2>
              <p>
                Verify the email used at checkout, or sign in to see your saved updates and the next
                step.
              </p>
              {desk.error && (
                <button type='button' className={styles.secondary} onClick={() => readList()}>
                  Try reading saved orders again
                </button>
              )}
            </div>
          ) : desk.detail ? (
            <OrderDetails
              key={desk.detail.order.orderToken}
              detail={desk.detail}
              account={access === 'account'}
              onBack={desk.backToOrders}
            />
          ) : (
            <>
              <div className={styles.sectionHeading}>
                <h2 ref={resultsHeading} tabIndex={-1}>
                  Your orders
                </h2>
                <button
                  type='button'
                  className={styles.iconButton}
                  aria-label='Refresh saved orders'
                  onClick={() => {
                    setQuery('');
                    setFilter('all');
                    void desk.refresh();
                  }}
                >
                  <RefreshCw size={18} aria-hidden='true' />
                </button>
              </div>
              <p className={styles.helper}>On this page</p>
              <dl className={styles.counts}>
                {(['active', 'attention', 'delivered'] as const).map((group, index) => (
                  <div key={group}>
                    <dt>{['Active orders', 'Need attention', 'Delivered'][index]}</dt>
                    <dd>{orders.filter((order) => orderGroup(order) === group).length}</dd>
                  </div>
                ))}
              </dl>
              <div className={styles.filters}>
                <label htmlFor='tracking-search'>
                  Search this page
                  <input
                    id='tracking-search'
                    type='search'
                    maxLength={200}
                    placeholder='Search…'
                    value={query}
                    onChange={(event) => setQuery(event.target.value)}
                  />
                </label>
                <label htmlFor='tracking-filter'>
                  Order status
                  <select
                    id='tracking-filter'
                    value={filter}
                    onChange={(event) => setFilter(event.target.value as OrderFilter)}
                  >
                    <option value='all'>All statuses</option>
                    <option value='active'>Active orders</option>
                    <option value='attention'>Need attention</option>
                    <option value='delivered'>Delivered</option>
                    <option value='refunded'>Refund recorded</option>
                  </select>
                </label>
              </div>
              <p className={styles.resultsCount} role='status'>
                {shown.length} {shown.length === 1 ? 'order' : 'orders'} shown on this page.
              </p>
              <div
                key={desk.pageNumber}
                ref={orderList}
                className={styles.resultsScroll}
                role='region'
                aria-label='Orders on this page'
                tabIndex={0}
              >
                {shown.length ? (
                  <ul className={styles.orderList}>
                    {shown.map((order) => (
                      <li key={order.orderToken}>
                        <button
                          type='button'
                          className={styles.orderRow}
                          onClick={() => void desk.openOrder(order.orderToken)}
                        >
                          <span className={styles.rowText}>
                            <span className={styles.reference}>{order.reference}</span>
                            <strong>{order.lines[0]?.title ?? 'Saved purchase'}</strong>
                            <span className={styles.helper}>
                              {order.customerName && `${order.customerName} · `}
                              {formatOrderDate(order.displayDate)}
                            </span>
                          </span>
                          <span className={styles.rowRight}>
                            <span className={styles.status} data-status={orderGroup(order)}>
                              {order.status}
                            </span>
                            <strong className={styles.money}>
                              {order.paidAmount ?? 'Payment needs review'}
                              <ArrowUpRight size={15} aria-hidden='true' />
                            </strong>
                          </span>
                        </button>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <div className={styles.noResults}>
                    <Package size={27} aria-hidden='true' />
                    <h3>
                      {orders.length
                        ? 'No orders match those details.'
                        : desk.pageNumber > 1 || desk.snapshot?.nextCursor
                          ? 'No orders on this page.'
                          : 'No orders found with this access.'}
                    </h3>
                    <p className={styles.muted}>
                      {orders.length
                        ? 'Check the order number, or clear your search and filters.'
                        : desk.pageNumber > 1 || desk.snapshot?.nextCursor
                          ? 'Try another page to see more saved orders.'
                          : 'Check the email and order number, or try another email used at checkout.'}
                    </p>
                    {orders.length > 0 && (
                      <button
                        type='button'
                        className={styles.textButton}
                        onClick={() => {
                          setQuery('');
                          setFilter('all');
                        }}
                      >
                        Clear filters
                      </button>
                    )}
                  </div>
                )}
              </div>
              <nav className={styles.pagination} aria-label='Order result pages'>
                <button
                  type='button'
                  className={styles.secondary}
                  disabled={!desk.hasPreviousPage}
                  onClick={() => changePage('previous')}
                >
                  <ArrowLeft size={16} aria-hidden='true' /> Previous page
                </button>
                <span className={styles.pageNumber} aria-live='polite'>
                  Page {desk.pageNumber}
                </span>
                <button
                  type='button'
                  className={styles.secondary}
                  disabled={!desk.snapshot?.nextCursor}
                  onClick={() => changePage('next')}
                >
                  Next page <ArrowRight size={16} aria-hidden='true' />
                </button>
              </nav>
            </>
          )}
        </section>
      </div>
    </main>
  );
}

function OrderDetails({
  detail,
  account,
  onBack,
}: {
  detail: TrackingDetail;
  account: boolean;
  onBack: () => void;
}) {
  const { order } = detail;
  const [copyMessage, setCopyMessage] = useState('');
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    heading.current?.focus();
  }, []);
  const progress = [
    ...(order.paymentReceived
      ? [{ label: 'Payment received', at: order.dateLabel === 'Paid' ? order.displayDate : null }]
      : []),
    ...(order.orderReceived ? [{ label: 'Order received', at: null }] : []),
  ];
  const receipt = `/next-api/shop/order-tracking/${encodeURIComponent(order.orderToken)}/receipt${account ? '?access=account' : ''}`;
  return (
    <article className={styles.detail}>
      <button type='button' className={styles.textButton} onClick={onBack}>
        <ArrowLeft size={16} aria-hidden='true' />
        Back to orders
      </button>
      <div className={styles.detailHeading}>
        <div>
          <p className={styles.reference}>{order.reference}</p>
          <h2 ref={heading} tabIndex={-1}>
            {order.status}
          </h2>
        </div>
        <span className={styles.status} data-status={orderGroup(order)}>
          {orderGroup(order) === 'attention'
            ? 'Needs attention'
            : order.refunded
              ? 'Refund recorded'
              : 'Saved update'}
        </span>
      </div>
      <div className={styles.referenceAction}>
        <button
          type='button'
          className={styles.textButton}
          onClick={async () => {
            try {
              await navigator.clipboard.writeText(order.reference);
              setCopyMessage('Order number copied.');
            } catch {
              setCopyMessage('Select the order number to copy it.');
            }
          }}
        >
          <Copy size={15} aria-hidden='true' />
          Copy order number
        </button>
        <span role='status' className={styles.helper}>
          {copyMessage}
        </span>
      </div>
      {order.needsReview || order.fulfillmentOnHold ? (
        <div className={styles.warning} role='status'>
          <strong>This order needs review.</strong>
          <p>
            Your payment and preparation updates are shown separately. Open confirmation for the
            next step.
          </p>
          <CustomShopLink
            href={`/shop/checkout/confirmation/${encodeURIComponent(order.orderToken)}?view=details`}
            prefetch={false}
            className={styles.textLink}
          >
            Open order confirmation <ArrowUpRight size={15} aria-hidden='true' />
          </CustomShopLink>
          {!account && <p className={styles.helper}>You may be asked to verify access again.</p>}
        </div>
      ) : (
        order.postPurchaseStage && (
          <p className={styles.muted}>
            {customerPostPurchaseDescriptions[order.postPurchaseStage]}
          </p>
        )
      )}
      {progress.length > 0 && (
        <ol className={styles.timeline} aria-label='Saved order progress'>
          {progress.map((step) => (
            <li key={step.label}>
              <Check size={15} aria-hidden='true' />
              <div>
                <strong>{step.label}</strong>
                {step.at && <time dateTime={step.at}>{formatOrderDate(step.at, true)}</time>}
              </div>
            </li>
          ))}
        </ol>
      )}
      <section className={styles.detailSection} aria-labelledby='tracking-items'>
        <h3 id='tracking-items'>Items</h3>
        {order.lines.length ? (
          <ul className={styles.items}>
            {order.lines.map((line) => (
              <li key={line.id}>
                <div className={styles.itemImage}>
                  {line.image ? (
                    <Image src={line.image} alt='' width={60} height={60} />
                  ) : (
                    <Package size={24} aria-hidden='true' />
                  )}
                </div>
                <div className={styles.itemText}>
                  <strong>{line.title}</strong>
                  {line.options && <p>{line.options}</p>}
                  <p>Quantity: {line.quantity}</p>
                </div>
                {line.lineAmount && <span className={styles.money}>{line.lineAmount}</span>}
              </li>
            ))}
          </ul>
        ) : (
          <p className={styles.muted}>Saved item details are unavailable.</p>
        )}
      </section>
      <dl className={styles.amounts}>
        <div>
          <dt>Payment received</dt>
          <dd>{order.paidAmount ?? 'Needs review'}</dd>
        </div>
        {order.shippingAmount && (
          <div>
            <dt>Shipping included</dt>
            <dd>{order.shippingAmount}</dd>
          </div>
        )}
        {order.refunded && (
          <div>
            <dt>Refund status</dt>
            <dd>Refund recorded</dd>
          </div>
        )}
      </dl>
      {order.receiptAvailable && (
        <a href={receipt} target='_blank' rel='noopener noreferrer' className={styles.secondary}>
          <FileText size={17} aria-hidden='true' />
          View receipt <ArrowUpRight size={15} aria-hidden='true' />
        </a>
      )}
      <details className={styles.delivery}>
        <summary>Delivery updates</summary>
        {order.packages.length ? (
          <ul className={styles.packages}>
            {order.packages.map((pack, index) => (
              <li key={`${pack.trackingNumber}-${index}`}>
                <strong>
                  Package {index + 1}: {pack.status}
                </strong>
                {pack.carrier && <p>{pack.carrier}</p>}
                {pack.trackingNumber && <p className={styles.reference}>{pack.trackingNumber}</p>}
                {pack.trackingUrl && (
                  <a
                    href={pack.trackingUrl}
                    target='_blank'
                    rel='noopener noreferrer'
                    className={styles.textLink}
                  >
                    Track package <ArrowUpRight size={15} aria-hidden='true' />
                  </a>
                )}
              </li>
            ))}
          </ul>
        ) : (
          <p className={styles.muted}>No tracking information yet.</p>
        )}
      </details>
      <p className={styles.lastUpdated}>
        Order record updated{' '}
        <time dateTime={order.updatedAt}>{formatOrderDate(order.updatedAt, true)}</time>
      </p>
      {order.fulfillmentCheckedAt && (
        <p className={styles.helper}>
          Order progress last checked{' '}
          <time dateTime={order.fulfillmentCheckedAt}>
            {formatOrderDate(order.fulfillmentCheckedAt, true)}
          </time>
        </p>
      )}
    </article>
  );
}
