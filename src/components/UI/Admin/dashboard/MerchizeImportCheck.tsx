'use client';

import { useState, useTransition } from 'react';
import { Link2, Search } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { Button } from '@/components/UI/primitives/button';
import {
  checkMerchizeImportAction,
  linkMerchizeImportAction,
} from '@/app/admin/(dashboard)/shop/paid-order-recovery/checkMerchizeImportAction';

export default function MerchizeImportCheck({
  orderToken,
  version,
  canLink,
  hasSavedConfirmation,
}: {
  orderToken: string;
  version: string;
  canLink: boolean;
  hasSavedConfirmation: boolean;
}) {
  const router = useRouter();
  const [linkResult, setLinkResult] = useState<Awaited<
    ReturnType<typeof linkMerchizeImportAction>
  > | null>(null);
  const [linking, startLink] = useTransition();
  const [result, setResult] = useState<'matched' | 'review' | null>(null);
  const [checking, startCheck] = useTransition();
  function check() {
    setLinkResult(null);
    startCheck(async () => {
      try {
        setResult(await checkMerchizeImportAction(orderToken, version));
      } catch {
        setResult('review');
      }
    });
  }
  function link() {
    startLink(async () => {
      try {
        const outcome = await linkMerchizeImportAction(orderToken, version);
        setLinkResult(outcome);
        if (outcome === 'linked') router.refresh();
        else setResult(null);
      } catch {
        setResult(null);
        setLinkResult('review');
      }
    });
  }
  return (
    <div className='space-y-2'>
      <div className='flex flex-wrap gap-2'>
        <Button
          type='button'
          variant='outline'
          className='h-auto min-h-10 max-w-full gap-2 whitespace-normal'
          disabled={checking || linking || linkResult === 'linked'}
          onClick={check}
        >
          <Search size={16} aria-hidden='true' />
          Check Merchize for this order
        </Button>
        {canLink &&
          hasSavedConfirmation &&
          !checking &&
          result === 'matched' &&
          linkResult !== 'linked' && (
            <Button
              type='button'
              variant='outline'
              disabled={linking}
              onClick={link}
              className='h-auto min-h-10 max-w-full gap-2 whitespace-normal'
            >
              <Link2 size={16} aria-hidden='true' />
              Link existing Merchize order
            </Button>
          )}
      </div>
      <p role='status' className='text-sm leading-5 text-slate-200'>
        {linking
          ? 'Confirming the handoff and checking Merchize again…'
          : linkResult === 'linked'
            ? 'Existing order linked. Release remains blocked.'
            : linkResult === 'django_review'
              ? 'The saved records do not confirm this handoff. Keep the order in review.'
              : linkResult === 'review'
                ? 'Link not confirmed. Keep the order in review.'
                : checking
                  ? 'Checking Merchize…'
                  : result === 'matched'
                    ? 'Found in Merchize; release not verified'
                    : result === 'review'
                      ? 'No exact match confirmed. Keep this order in review.'
                      : hasSavedConfirmation
                        ? 'Django confirmed the handoff. Check that Merchize has the same order and items.'
                        : 'The ledger does not confirm the handoff. Checking Merchize will not resend or release the order.'}
      </p>
      {result === 'matched' && !hasSavedConfirmation && (
        <p className='text-sm text-amber-100'>
          The ledger has no matching Django fulfillment confirmation. Keep the order in review.
        </p>
      )}
    </div>
  );
}
