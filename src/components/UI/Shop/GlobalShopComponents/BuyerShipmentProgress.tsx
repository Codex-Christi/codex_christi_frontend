import { ArrowUpRight, Check } from 'lucide-react';
import type { DeliveryMilestone, DeliveryPackage } from '@/lib/shop/orderHistory/deliveryTimeline';
import type { TrackingPackage } from '@/lib/shop/orderTracking/types';
import CopyTrackingNumber from './CopyTrackingNumber';
import styles from './BuyerShipmentProgress.module.css';

type VisiblePackage = TrackingPackage &
  Partial<Pick<DeliveryPackage, 'estimatedShipmentAt' | 'estimatedDeliveryAt'>>;

const dates = new Intl.DateTimeFormat('en', { dateStyle: 'medium', timeZone: 'UTC' });
const times = new Intl.DateTimeFormat('en', {
  dateStyle: 'medium',
  timeStyle: 'short',
  timeZone: 'UTC',
});

function DateLabel({ value, withTime = false }: { value: string; withTime?: boolean }) {
  return (
    <time dateTime={value}>
      {(withTime ? times : dates).format(new Date(value))}{withTime ? ' UTC' : ''}
    </time>
  );
}

export default function BuyerShipmentProgress({
  milestones,
  packages,
  trackingCheckedAt,
}: {
  milestones: DeliveryMilestone[];
  packages: VisiblePackage[];
  trackingCheckedAt?: string | null;
}) {
  return (
    <div className={styles.frame}>
      <div className={styles.grid} data-has-milestones={milestones.length > 0}>
        <section className={styles.tracking} aria-label='Tracking'>
          <h3>Tracking</h3>
          {packages.length ? (
            <ul className={styles.packages} role='list'>
              {packages.map((pack, index) => (
                <li key={`${pack.trackingNumber ?? 'package'}-${index}`}>
                  {packages.length > 1 && <h4>Package {index + 1}</h4>}
                  {pack.trackingNumber && (
                    <>
                      <dl className={styles.number}>
                        <dt>Tracking number</dt>
                        <dd>{pack.trackingNumber}</dd>
                      </dl>
                      <CopyTrackingNumber value={pack.trackingNumber} packageNumber={index + 1} />
                    </>
                  )}
                  <p className={styles.muted}>
                    {pack.carrier && `${pack.carrier} · `}{pack.status}
                  </p>
                  {pack.estimatedShipmentAt && (
                    <p className={styles.muted}>
                      Estimated ship date: <DateLabel value={pack.estimatedShipmentAt} />
                    </p>
                  )}
                  {pack.estimatedDeliveryAt && (
                    <p className={styles.muted}>
                      Estimated delivery date: <DateLabel value={pack.estimatedDeliveryAt} />
                    </p>
                  )}
                  {pack.trackingUrl && (
                    <a
                      className={styles.link}
                      href={pack.trackingUrl}
                      target='_blank'
                      rel='noopener noreferrer'
                      aria-label={`Track package ${index + 1}${pack.carrier ? ` with ${pack.carrier}` : ''}`}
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
          {trackingCheckedAt && (
            <p className={`${styles.muted} ${styles.checked}`}>
              Tracking checked <DateLabel value={trackingCheckedAt} withTime />
            </p>
          )}
        </section>
        {milestones.length > 0 && (
          <section className={styles.progress} aria-label='Fulfillment progress'>
            <h3>Fulfillment progress</h3>
            <ol className={styles.milestones} role='list'>
              {milestones.map(({ label, at }) => (
                <li key={label}>
                  <Check size={15} aria-hidden='true' />
                  <div>
                    <strong>{label}</strong>
                    <p className={styles.muted}><DateLabel value={at} withTime /></p>
                  </div>
                </li>
              ))}
            </ol>
          </section>
        )}
      </div>
    </div>
  );
}
