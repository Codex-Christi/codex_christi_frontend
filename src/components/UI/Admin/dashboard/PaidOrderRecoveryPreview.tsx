'use client';

import { useEffect, useState, useTransition } from 'react';
import { ChevronDown, FlaskConical, SearchCheck } from 'lucide-react';
import { Button } from '@/components/UI/primitives/button';
import {
  inspectRecoveryTestAction,
  runRecoveryTestAction,
} from '@/app/admin/(dashboard)/shop/paid-order-recovery/recoveryTestActions';
import type { RecoverySandboxTestReport } from '@/lib/paypal/txLedger/recoverySandboxTest';
import type { PaidOrderRecoveryDetail } from './adminShopDashboardTypes';

export default function PaidOrderRecoveryPreview({
  preview,
  scannerState,
  canRunFixture,
}: {
  preview: PaidOrderRecoveryDetail['recoveryPreview'];
  scannerState: PaidOrderRecoveryDetail['scannerState'];
  canRunFixture: boolean;
}) {
  return (
    <details className='group mb-4 border-b border-white/10 pb-3'>
      <summary className='flex min-h-11 cursor-pointer list-none items-center gap-2 text-sm font-medium text-cyan-100'>
        <SearchCheck size={16} aria-hidden='true' />
        Preview recovery
        <ChevronDown size={16} aria-hidden='true' className='ml-auto group-open:rotate-180' />
      </summary>
      <dl className='grid gap-x-3 gap-y-2 pb-2 text-sm sm:grid-cols-[auto_1fr]'>
        <dt className='text-slate-400'>Saved checkpoint</dt>
        <dd className='text-slate-100'>{preview.checkpoint.replaceAll('_', ' ')}</dd>
        <dt className='text-slate-400'>Next step</dt>
        <dd className='text-slate-100'>{preview.nextStep}</dd>
        <dt className='text-slate-400'>Scheduled scanner</dt>
        <dd className='text-slate-100'>
          {preview.scannerEnabled === null
            ? 'Not configured'
            : preview.scannerEnabled
              ? 'On'
              : 'Off'}
          {' · '}
          {scannerState.reason}
        </dd>
      </dl>
      {canRunFixture && <LocalRecoveryTest />}
    </details>
  );
}

const stepLabels: Record<RecoverySandboxTestReport['steps'][number], string> = {
  preview: 'Found the captured test order with the scanner off.',
  interrupted: 'Saved the test receipt and stopped the first worker.',
  resumed: 'Resumed from the receipt and saved payment to mocked Django.',
  replay_blocked: 'Held the uncertain handoff without repeating any payment or receipt work.',
};

function LocalRecoveryTest() {
  const [report, setReport] = useState<RecoverySandboxTestReport | null>(null);
  const [error, setError] = useState(false);
  const [pending, startTransition] = useTransition();

  useEffect(() => {
    if (error || (report && report.state !== 'running')) return;
    let active = true;
    const timer = window.setTimeout(
      () => {
        void inspectRecoveryTestAction().then(
          (result) => {
            if (active) setReport(result);
          },
          () => {
            if (active) setError(true);
          },
        );
      },
      report ? 1_500 : 0,
    );
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [error, report]);

  function run() {
    startTransition(async () => {
      setError(false);
      try {
        setReport(await runRecoveryTestAction());
      } catch {
        setError(true);
      }
    });
  }

  return (
    <div className='mt-3 space-y-2 border-t border-white/10 pt-3 text-sm'>
      <Button
        type='button'
        onClick={run}
        disabled={pending || report?.state === 'running'}
        className='gap-2'
      >
        <FlaskConical size={15} aria-hidden='true' />
        {report?.state === 'running' ? 'Test running' : 'Run isolated recovery test'}
      </Button>
      <p className='text-xs text-slate-400'>Test data only. This order will not change.</p>
      {error && (
        <p role='alert' className='text-amber-200'>
          The local test could not be read or started.
        </p>
      )}
      {report && report.state !== 'idle' && (
        <div role='status' className='text-slate-100'>
          <p className='font-medium'>
            {report.state === 'passed'
              ? 'Test passed'
              : report.state === 'failed'
                ? 'Test failed'
                : 'Testing recovery'}
          </p>
          {report.steps.length > 0 && (
            <ol className='mt-1 list-decimal space-y-1 pl-5 text-slate-300'>
              {report.steps.map((step) => (
                <li key={step}>{stepLabels[step]}</li>
              ))}
            </ol>
          )}
        </div>
      )}
    </div>
  );
}
