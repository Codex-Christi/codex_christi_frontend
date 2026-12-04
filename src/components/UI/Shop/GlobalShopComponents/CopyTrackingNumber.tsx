'use client';

import { useId, useState } from 'react';
import { Copy } from 'lucide-react';
import styles from './BuyerShipmentProgress.module.css';

export default function CopyTrackingNumber({
  value,
  packageNumber,
}: {
  value: string;
  packageNumber: number;
}) {
  const [message, setMessage] = useState('');
  const statusId = useId();

  return (
    <div>
      <button
        type='button'
        className={styles.link}
        aria-label={`Copy tracking number for package ${packageNumber}`}
        aria-describedby={message ? statusId : undefined}
        onClick={async () => {
          setMessage('');
          try {
            await navigator.clipboard.writeText(value);
            setMessage('Tracking number copied.');
          } catch {
            setMessage('Select the tracking number to copy it.');
          }
        }}
      >
        <Copy size={15} aria-hidden='true' />
        Copy tracking number
      </button>
      <p
        id={statusId}
        className={message ? `${styles.muted} ${styles.checked}` : styles.muted}
        role='status'
      >
        {message}
      </p>
    </div>
  );
}
