import type { HistoryFulfillment } from '@/lib/shop/orderHistory/model';
import BuyerShipmentProgress from '@/components/UI/Shop/GlobalShopComponents/BuyerShipmentProgress';
import FulfillmentHoldNotice from './fulfillment-hold-notice';
import { RefreshTracking } from './history-actions';
import styles from '../orderHistory.module.css';

export default function DeliveryUpdates({
  orderToken,
  updates,
  unavailable,
  showHold,
}: {
  orderToken: string;
  updates: HistoryFulfillment[];
  unavailable: boolean;
  showHold?: boolean;
}) {
  const holdCheckedAt = showHold && updates.length === 1 ? updates[0].holdCheckedAt : null;
  return (
    <section className={styles.updates} aria-labelledby='delivery-updates'>
      <div className={styles.sectionHeading}>
        <h2 id='delivery-updates'>Delivery updates</h2>
        <RefreshTracking orderToken={orderToken} />
      </div>
      {holdCheckedAt && <FulfillmentHoldNotice checkedAt={holdCheckedAt} />}
      {unavailable ? (
        <p className={styles.muted}>Tracking is temporarily unavailable.</p>
      ) : !updates.length ? (
        <p className={styles.muted}>No tracking information yet.</p>
      ) : (
        updates.map((update) => (
          <BuyerShipmentProgress
            key={update.reference}
            milestones={update.milestones ?? []}
            packages={update.packages ?? []}
            trackingCheckedAt={update.trackingCheckedAt}
          />
        ))
      )}
    </section>
  );
}
