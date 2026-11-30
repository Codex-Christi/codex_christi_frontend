'use client';

import { useEffect, useRef, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import { getAuthGeneration } from '@/lib/auth/session-generation';

type Props = {
  orderToken: string;
  onChecked: () => void;
  className?: string;
  buttonClassName: string;
  messageClassName: string;
};

export default function CheckOrderTracking({
  orderToken, onChecked, className, buttonClassName, messageClassName,
}: Props) {
  const controllerRef = useRef<AbortController | null>(null);
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState('');
  useEffect(() => () => controllerRef.current?.abort(), []);

  async function checkTracking() {
    if (controllerRef.current) return;
    const controller = new AbortController();
    controllerRef.current = controller;
    const generation = getAuthGeneration();
    const active = () => !controller.signal.aborted && getAuthGeneration() === generation;
    setPending(true);
    setMessage('');
    try {
      const response = await fetch(
        `/next-api/shop/account/orders/${encodeURIComponent(orderToken)}/tracking`,
        { method: 'POST', signal: controller.signal },
      );
      const result = await response.json();
      if (!active()) return;
      setMessage(typeof result.message === 'string'
        ? result.message : 'Tracking is temporarily unavailable.');
      if (response.ok) onChecked();
    } catch {
      if (active()) setMessage('Tracking could not be checked. Your saved order is unchanged.');
    } finally {
      if (!controller.signal.aborted) setPending(false);
      controllerRef.current = null;
    }
  }

  return (
    <div className={className}>
      <button type='button' className={buttonClassName} onClick={() => void checkTracking()}
        disabled={pending} aria-busy={pending}>
        <RefreshCw size={16} aria-hidden='true' className={pending ? 'motion-safe:animate-spin' : undefined} />
        {pending ? 'Checking tracking…' : 'Check tracking'}
      </button>
      <p role='status' className={messageClassName}>{message}</p>
    </div>
  );
}
