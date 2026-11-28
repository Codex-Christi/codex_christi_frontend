import type { readScheduledRecoveryHealth } from '@/lib/paypal/txLedger/scheduledRecoveryHealth';

function timestamp(iso: string | null) {
  return iso ? new Intl.DateTimeFormat('en-US', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'UTC' })
    .format(new Date(iso)) + ' UTC' : 'Not recorded';
}

export default function ScheduledRecoveryStatus({ health }: {
  health: Awaited<ReturnType<typeof readScheduledRecoveryHealth>> | null;
}) {
  const status = !health?.lastRun ? 'No scheduled run recorded'
    : health.outcome === 'success' ? 'Completed'
      : health.outcome === 'disabled' ? 'Some checks are off' : 'Needs attention';
  return (
    <section aria-label="Scheduled recovery" className="space-y-2 border-y border-white/10 py-3 text-sm text-slate-300">
      <h2 className="font-semibold text-white">Scheduled recovery</h2>
      {!health ? <p>Scheduled recovery status is unavailable.</p> : <>
        <p>{status}{health.lastRun && ` · ${timestamp(health.lastRun)}`}</p>
        <dl className="flex flex-wrap gap-x-8 gap-y-2">
          <div><dt>Last successful run</dt><dd>{timestamp(health.lastSuccess)}</dd></div>
          {health.lastRun && <div><dt>Last run</dt><dd>
            Payment checks: {health.paymentCandidates ?? 'Unknown'} · Fulfillment checks: {health.fulfillmentCandidates ?? 'Unknown'} · Emails sent by fallback: {health.emailsSent ?? 'Unknown'}
          </dd></div>}
          <div><dt>Emails waiting</dt><dd>Buyers: {health.buyers} · Admins: {health.admins}</dd></div>
        </dl>
      </>}
    </section>
  );
}
