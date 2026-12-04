import type { readScheduledRecoveryHealth } from '@/lib/paypal/txLedger/scheduledRecoveryHealth';

function timestamp(iso: string | null) {
  return iso
    ? new Intl.DateTimeFormat('en-US', {
        dateStyle: 'medium',
        timeStyle: 'short',
        timeZone: 'UTC',
      }).format(new Date(iso)) + ' UTC'
    : 'Not recorded';
}

export default function ScheduledRecoveryStatus({
  health,
}: {
  health: Awaited<ReturnType<typeof readScheduledRecoveryHealth>> | null;
}) {
  const status = !health?.lastRun
    ? 'No scheduled run recorded'
    : health.outcome === 'success'
      ? 'Completed'
      : health.outcome === 'disabled'
        ? 'Some checks are off'
        : 'Needs attention';
  return (
    <section
      aria-label='Scheduled recovery'
      className='space-y-2 border-y border-white/10 py-3 text-sm text-slate-300'
    >
      <h2 className='font-semibold text-white'>Scheduled recovery</h2>
      {!health ? (
        <p>Scheduled recovery status is unavailable.</p>
      ) : (
        <>
          <p>
            {status}
            {health.lastRun && ` · ${timestamp(health.lastRun)}`}
          </p>
          <dl className='flex flex-wrap gap-x-8 gap-y-2'>
            <div>
              <dt>Last successful run</dt>
              <dd>{timestamp(health.lastSuccess)}</dd>
            </div>
            {health.lastRun && (
              <div>
                <dt>Last run</dt>
                <dd>
                  Payment checks: {health.paymentCandidates ?? 'Unknown'} · Fulfillment checks:{' '}
                  {health.fulfillmentCandidates ?? 'Unknown'} · Emails sent by fallback:{' '}
                  {health.emailsSent ?? 'Unknown'}
                </dd>
              </div>
            )}
          </dl>
          {health.candidateSearchLimited && (
            <p className='text-amber-100'>
              The payment scan reached its search limit before filling the batch.
            </p>
          )}
          {!!health.candidateAlertFailures && (
            <p className='text-amber-100'>
              Admin alerts not queued: {health.candidateAlertFailures}. The payment checks still
              ran.
            </p>
          )}
          {!!health.holdReadsUnavailable && (
            <p className='text-amber-100'>
              Merchize hold checks unavailable: {health.holdReadsUnavailable}.
            </p>
          )}
          <h3 className='font-semibold text-white'>Emails</h3>
          <dl className='grid gap-x-6 gap-y-2 sm:grid-cols-2 xl:grid-cols-4'>
            {(
              [
                ['Waiting', 'pending'],
                ['Failed', 'failed'],
                ['Sending over 1 hour', 'staleSending'],
                ['Send unconfirmed', 'unconfirmed'],
              ] as const
            ).map(([label, key]) => (
              <div key={key}>
                <dt>{label}</dt>
                <dd>
                  Buyers: {health.buyerEmails[key]} · Admins: {health.adminEmails[key]}
                </dd>
              </div>
            ))}
          </dl>
        </>
      )}
    </section>
  );
}
