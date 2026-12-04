'use client';

import { checkoutPanelClassName } from './checkoutStyles';

import type { ReactNode } from 'react';
import {
  ArrowLeft,
  ArrowRight,
  Check,
  Copy,
  Download,
  Link2Off,
  Loader2,
  RefreshCw,
  TriangleAlert,
} from 'lucide-react';
import CustomShopLink from '../HelperComponents/CustomShopLink';
import type { MappedProcessingState } from '@/lib/paypal/txLedger/mapLedgerToProcessingState';
import type { CustomerOrderDetails } from '@/lib/shop/checkout/customerOrderStatus';
import CheckoutOrderDetails from './CheckoutOrderDetails';
import type { CustomerAddressCorrectionState } from '@/lib/shop/checkout/customerAddressCorrection';
import { customerFulfillmentHold } from '@/lib/shop/checkout/customerFulfillmentHold';
import {
  customerPostPurchaseDescriptions,
  customerPostPurchaseTitles,
  type CustomerPostPurchaseStage,
} from '@/lib/shop/checkout/customerPostPurchaseStage';

type CheckoutConfirmationViewProps = {
  orderToken: string;
  state: MappedProcessingState | null;
  paid: boolean;
  hasData: boolean;
  accessRequired?: boolean;
  orderNotFound?: boolean;
  refunded?: boolean;
  lookupError?: string | null;
  cartError?: string | null;
  refreshing?: boolean;
  downloading?: boolean;
  downloadError?: string | null;
  copied?: boolean;
  actionsDisabled?: boolean;
  fulfillmentCheckedAt?: string | null;
  backLink?: { href: string; label: string } | null;
  orderHistoryLink?: string | null;
  orderDetails?: CustomerOrderDetails;
  trackingAction?: ReactNode;
  storageNotice?: ReactNode;
  recovery?: ReactNode;
  resumeCheckout?: ReactNode;
  recoveryRequest?: ReactNode;
  addressCorrection?: ReactNode;
  addressCorrectionState?: CustomerAddressCorrectionState;
  onRefresh: () => void;
  onDownload: () => void;
  onCopy: () => void;
};

const UTC_MONTHS = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
];

function readLastUpdated(value: string | undefined) {
  if (!value || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/u.test(value)) return null;
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return null;
  const [base, fraction = ''] = value.slice(0, -1).split('.');
  const dateTime = date.toISOString();
  if (dateTime !== `${base}.${fraction.padEnd(3, '0')}Z`) return null;
  const hour = String(date.getUTCHours()).padStart(2, '0');
  const minute = String(date.getUTCMinutes()).padStart(2, '0');
  return {
    dateTime,
    label: `${date.getUTCDate()} ${UTC_MONTHS[date.getUTCMonth()]} ${date.getUTCFullYear()}, ${hour}:${minute} UTC`,
  };
}

function FulfillmentTimeline({ stage }: { stage: CustomerPostPurchaseStage }) {
  const shipping = stage === 'shipped' || stage === 'delivered';
  const preparation =
    stage === 'delivered'
      ? 'Complete'
      : shipping
        ? 'Started'
        : stage === 'production_started'
          ? 'In production'
          : stage === 'sent_for_preparation'
            ? 'Sent for preparation'
            : stage === 'preparation_under_review'
              ? 'Under review'
              : stage === 'checking_delivery_details'
                ? 'Address check pending'
                : 'Waiting to start';

  return (
    <ol
      aria-label='Order progress'
      className='mt-4 divide-y divide-white/15 border-y border-white/15'
    >
      {[
        ['Payment', 'Received'],
        ['Preparation', preparation],
        ['Shipment', shipping ? 'Started' : 'Not confirmed'],
        ['Delivery', stage === 'delivered' ? 'Confirmed' : 'Not confirmed'],
      ].map(([label, status]) => (
        <li
          key={label}
          className='grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)] items-center gap-3 py-2.5 text-sm'
        >
          <span className='font-medium'>{label}</span>
          <span className='break-words text-right text-white/70'>{status}</span>
        </li>
      ))}
    </ol>
  );
}

export default function CheckoutConfirmationView({
  orderToken,
  state: currentState,
  paid: currentPaid,
  hasData: currentHasData,
  accessRequired: requiresAccess,
  orderNotFound,
  refunded,
  lookupError,
  cartError,
  refreshing,
  downloading,
  downloadError,
  copied,
  actionsDisabled,
  fulfillmentCheckedAt,
  backLink,
  orderHistoryLink,
  orderDetails,
  trackingAction,
  storageNotice,
  recovery,
  resumeCheckout,
  recoveryRequest,
  addressCorrection,
  addressCorrectionState,
  onRefresh,
  onDownload,
  onCopy,
}: CheckoutConfirmationViewProps) {
  const accessRequired = Boolean(requiresAccess) && !orderNotFound;
  const hasData = currentHasData && !accessRequired && !orderNotFound;
  const state = hasData ? currentState : null;
  const paid = hasData && currentPaid;
  const completed = state?.flowStatus === 'completed' && paid && !refunded && !accessRequired;
  const manualReview = state?.needsManualReview;
  const delayed = paid && state?.flowStatus === 'error';
  const postPurchaseStage =
    paid && hasData && !accessRequired && !refunded ? state?.postPurchaseStage : null;
  const fulfillmentCanceled = postPurchaseStage === 'fulfillment_canceled';
  const onHold = paid && hasData && !accessRequired && !refunded && state?.fulfillmentOnHold;
  const postPurchaseDescription = postPurchaseStage
    ? customerPostPurchaseDescriptions[postPurchaseStage]
    : null;
  const shortReference = state?.shortSupportReference || orderToken.slice(0, 8);
  const lastChecked =
    onHold || postPurchaseStage
      ? readLastUpdated(fulfillmentCheckedAt ?? state?.fulfillmentCheckedAt)
      : null;
  const lastUpdated =
    !accessRequired && hasData && !lastChecked ? readLastUpdated(state?.updatedAt) : null;
  const lookupUnavailable = !hasData && !accessRequired && Boolean(lookupError || orderNotFound);
  const title = orderNotFound
    ? 'Order link unavailable'
    : accessRequired
      ? 'Verify access to this order'
      : refunded
        ? 'Payment refunded'
        : fulfillmentCanceled
          ? customerPostPurchaseTitles.fulfillment_canceled
          : onHold
            ? customerFulfillmentHold.title
            : addressCorrectionState === 'required'
              ? 'Check your delivery address'
              : addressCorrectionState === 'checking'
                ? 'Checking your delivery address'
                : postPurchaseStage
                  ? customerPostPurchaseTitles[postPurchaseStage]
                  : completed
                    ? 'Thank you for your purchase'
                    : manualReview && paid
                      ? 'Payment received — order under review'
                      : delayed
                        ? 'Payment received — order delayed'
                        : paid
                          ? 'Payment received'
                          : hasData
                            ? 'Payment not confirmed yet'
                            : lookupUnavailable
                              ? 'Order status unavailable'
                              : 'Loading your order';
  const description = orderNotFound
    ? 'This order link isn’t available on this site. Check the link or look in Order History.'
    : accessRequired
      ? 'Use the email address from checkout to get a code and view this order.'
      : refunded
        ? 'This payment has been refunded. Keep your reference for any follow-up.'
        : fulfillmentCanceled
          ? customerPostPurchaseDescriptions.fulfillment_canceled
          : onHold
            ? customerFulfillmentHold.description
            : addressCorrectionState === 'required'
              ? 'Your payment was received. Please correct your address so we can prepare your order.'
              : addressCorrectionState === 'checking'
                ? 'We received your correction. No action is needed right now.'
                : postPurchaseDescription
                  ? postPurchaseDescription
                  : manualReview
                    ? (state?.recoveryReason ??
                      'Our team needs to check the order before it can move forward. Keep the reference below.')
                    : delayed
                      ? 'Your payment is recorded, but the next order step has not finished. Check this page before trying another payment.'
                      : completed
                        ? `Your payment and order details are recorded. Keep reference ${shortReference} for updates.`
                        : paid
                          ? (state?.recoveryReason ??
                            'Your payment is recorded. The remaining order steps are not complete. You can return here for updates.')
                          : hasData
                            ? 'We haven’t confirmed a completed payment. If you approved it, check its status before paying again.'
                            : lookupUnavailable
                              ? null
                              : 'Please wait while we load the saved order details.';

  return (
    <main className='mx-auto flex w-full min-w-0 max-w-2xl flex-col px-3 py-4 text-white sm:px-5 sm:py-8'>
      {hasData && !accessRequired && backLink && (
        <nav aria-label='Order navigation' className='mb-2'>
          <CustomShopLink
            href={backLink.href}
            prefetch={false}
            className='inline-flex min-h-11 w-fit items-center gap-2 text-sm font-medium text-white/85 underline underline-offset-4 hover:text-white focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-white'
          >
            <ArrowLeft size={17} aria-hidden='true' /> {backLink.label}
          </CustomShopLink>
        </nav>
      )}
      <section
        aria-labelledby='checkout-confirmation-title'
        className={`${checkoutPanelClassName} min-w-0 p-4 text-left sm:p-6`}
      >
        {storageNotice}
        <div className='flex min-w-0 items-start gap-3 sm:gap-4'>
          <div className='grid size-10 shrink-0 place-items-center rounded-lg border border-white/15 bg-white/5 text-sky-200'>
            {orderNotFound ? (
              <Link2Off size={20} aria-hidden='true' />
            ) : lookupUnavailable ||
              (manualReview && !postPurchaseStage) ||
              refunded ||
              accessRequired ||
              onHold ||
              fulfillmentCanceled ||
              postPurchaseStage === 'preparation_under_review' ? (
              <TriangleAlert size={20} className='text-amber-200' aria-hidden='true' />
            ) : completed || postPurchaseDescription ? (
              <Check size={20} aria-hidden='true' />
            ) : (
              <Loader2
                size={20}
                className={refreshing ? 'motion-safe:animate-spin' : ''}
                aria-hidden='true'
              />
            )}
          </div>
          <div className='min-w-0' aria-live='polite' aria-atomic='true'>
            <h1
              id='checkout-confirmation-title'
              className='break-words text-xl font-semibold sm:text-2xl'
            >
              {title}
            </h1>
            {description && (
              <p className='mt-2 max-w-lg text-sm leading-6 text-white/75'>{description}</p>
            )}
          </div>
        </div>
        {(lastChecked || lastUpdated || (!accessRequired && state?.paidAmountLabel)) && (
          <div className='mt-4 flex flex-wrap items-center justify-between gap-x-4 gap-y-2'>
            {!accessRequired && state?.paidAmountLabel && (
              <p className='text-sm font-semibold'>
                {refunded ? 'Payment amount' : 'Paid'} {state.paidAmountLabel}
              </p>
            )}
            {lastChecked ? (
              <p className='text-xs leading-5 text-white/65'>
                Fulfillment last checked:{' '}
                <time dateTime={lastChecked.dateTime}>{lastChecked.label}</time>
              </p>
            ) : (
              lastUpdated && (
                <p className='text-xs leading-5 text-white/65'>
                  Last updated: <time dateTime={lastUpdated.dateTime}>{lastUpdated.label}</time>
                </p>
              )
            )}
          </div>
        )}
        {postPurchaseStage && !fulfillmentCanceled && (
          <FulfillmentTimeline stage={postPurchaseStage} />
        )}
        {paid && hasData && !accessRequired && orderDetails && (
          <CheckoutOrderDetails details={orderDetails} trackingAction={trackingAction} />
        )}
        {!orderNotFound && (lookupError || cartError) && (
          <div
            role='alert'
            className='mt-5 rounded-xl border border-amber-200/30 p-3 text-left text-sm leading-6 text-amber-100'
          >
            <p>{cartError ?? lookupError}</p>
            <button
              type='button'
              onClick={onRefresh}
              disabled={refreshing || actionsDisabled}
              className='mt-2 inline-flex min-h-11 items-center gap-2 font-semibold underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-white'
            >
              <RefreshCw size={16} aria-hidden='true' /> Try again
            </button>
          </div>
        )}
        {orderNotFound && (
          <CustomShopLink
            href='/shop/account-overview/order-history'
            prefetch={false}
            className='mt-4 inline-flex min-h-11 w-fit items-center gap-2 text-sm font-semibold underline underline-offset-4 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-white'
          >
            View order history <ArrowRight size={16} className='shrink-0' aria-hidden='true' />
          </CustomShopLink>
        )}
        {accessRequired && recovery}
        {hasData && (
          <div className='mt-4 grid gap-2'>
            {!paid && !refunded && resumeCheckout}
            <div className='grid gap-2 sm:grid-cols-2'>
              <button
                type='button'
                onClick={onRefresh}
                disabled={refreshing || actionsDisabled}
                aria-busy={refreshing}
                className='inline-flex min-h-11 min-w-0 items-center justify-center gap-2 rounded-lg bg-[#0069cc] px-3 py-2 text-sm font-semibold hover:bg-[#005bb5] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-white disabled:opacity-60'
              >
                {refreshing ? (
                  <Loader2
                    size={17}
                    className='shrink-0 motion-safe:animate-spin'
                    aria-hidden='true'
                  />
                ) : (
                  <RefreshCw size={17} className='shrink-0' aria-hidden='true' />
                )}
                {refreshing ? 'Checking status…' : 'Check order status'}
              </button>
              <button
                type='button'
                onClick={onDownload}
                disabled={
                  actionsDisabled || downloading || !state?.receiptLink || !state.receiptFileName
                }
                aria-busy={downloading}
                className='inline-flex min-h-11 min-w-0 items-center justify-center gap-2 rounded-lg border border-white/50 px-3 py-2 text-sm font-semibold hover:bg-white/5 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-white disabled:opacity-45'
              >
                <Download size={17} className='shrink-0' aria-hidden='true' />
                {downloading
                  ? 'Preparing receipt…'
                  : state?.receiptLink
                    ? 'Download receipt'
                    : 'Receipt not ready yet'}
              </button>
            </div>
            {hasData && orderHistoryLink && (
              <CustomShopLink
                href={orderHistoryLink}
                prefetch={false}
                className='inline-flex min-h-11 w-fit items-center gap-2 text-sm font-semibold underline underline-offset-4 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-white'
              >
                {orderDetails ? 'View in order history' : 'Details and tracking'}{' '}
                <ArrowRight size={16} aria-hidden='true' />
              </CustomShopLink>
            )}
            {paid &&
              !refunded &&
              !onHold &&
              !fulfillmentCanceled &&
              (addressCorrection || (!addressCorrectionState && recoveryRequest))}
            {downloadError && (
              <p role='alert' className='text-sm text-amber-100'>
                {downloadError}{' '}
                <a
                  href={state?.receiptLink}
                  target='_blank'
                  rel='noopener noreferrer'
                  className='underline'
                >
                  Open receipt
                </a>
              </p>
            )}
          </div>
        )}
        {state && !accessRequired && !postPurchaseStage && (
          <details className='mt-5 border-t border-white/15 pt-4 text-left'>
            <summary className='min-h-11 cursor-pointer py-3 text-sm font-medium text-white/75 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-white'>
              Order progress
            </summary>
            <ul className='mt-3 space-y-3'>
              {state.steps.map((step) => (
                <li
                  key={step.key}
                  className='flex min-w-0 items-center justify-between gap-3 text-sm'
                >
                  <span>{step.label}</span>
                  <span
                    className={
                      step.status === 'success'
                        ? 'text-emerald-200'
                        : step.status === 'error'
                          ? 'text-amber-100'
                          : 'text-white/55'
                    }
                  >
                    {step.status === 'success'
                      ? 'Done'
                      : step.status === 'error'
                        ? 'Needs attention'
                        : step.status === 'pending'
                          ? 'Not complete'
                          : 'Pending'}
                  </span>
                </li>
              ))}
            </ul>
          </details>
        )}
        <div className='mt-4 flex min-w-0 items-center justify-between gap-3 border-t border-white/15 pt-3'>
          <div className='min-w-0'>
            <p className='text-xs text-white/55'>Order reference</p>
            <p className='mt-1 break-all font-mono text-xs leading-5'>
              {state?.supportReference ?? orderToken}
            </p>
          </div>
          <button
            type='button'
            aria-label='Copy order reference'
            disabled={actionsDisabled}
            onClick={onCopy}
            className='flex h-11 w-11 shrink-0 items-center justify-center rounded-lg border border-white/25 hover:bg-white/5 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-white'
          >
            {copied ? (
              <Check size={17} aria-hidden='true' />
            ) : (
              <Copy size={17} aria-hidden='true' />
            )}
          </button>
        </div>
        <span role='status' className='sr-only'>
          {copied ? 'Order reference copied' : ''}
        </span>
        <CustomShopLink
          href='/shop'
          className='mt-1 inline-flex min-h-11 items-center text-sm text-white/75 underline underline-offset-4 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-white'
        >
          Continue shopping
        </CustomShopLink>
      </section>
    </main>
  );
}
