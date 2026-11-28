'use client';

import { useState, useTransition } from 'react';
import { Search } from 'lucide-react';
import { Button } from '@/components/UI/primitives/button';
import { checkMerchizeImportAction } from '@/app/admin/(dashboard)/shop/paid-order-recovery/checkMerchizeImportAction';

export default function MerchizeImportCheck({
  orderToken,
  version,
}: {
  orderToken: string;
  version: string;
}) {
  const [result, setResult] = useState<'matched' | 'review' | null>(null);
  const [checking, startCheck] = useTransition();
  function check() {
    startCheck(async () => {
      try {
        setResult(await checkMerchizeImportAction(orderToken, version));
      } catch {
        setResult('review');
      }
    });
  }
  return (
    <div className='space-y-2'>
      <Button
        type='button'
        variant='outline'
        className='h-auto min-h-10 max-w-full gap-2 whitespace-normal'
        disabled={checking}
        onClick={check}
      >
        <Search size={16} aria-hidden='true' />
        Check Merchize for this order
      </Button>
      <p role='status' className='text-sm leading-5 text-slate-200'>
        {checking
          ? 'Checking Merchize…'
          : result === 'matched'
            ? 'Found in Merchize; release not verified'
            : result === 'review'
              ? 'No exact match confirmed. Keep this order in review.'
              : 'Django did not confirm the handoff. This check does not resend or release the order.'}
      </p>
    </div>
  );
}
