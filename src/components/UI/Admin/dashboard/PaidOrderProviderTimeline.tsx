import { Check, Circle, ExternalLink } from 'lucide-react';
import type { AdminProviderTimeline } from '@/lib/merchizeFulfillmentOps/adminProviderTimeline';

const dates = new Intl.DateTimeFormat('en-US', {
  month: 'short',
  day: 'numeric',
  year: 'numeric',
  hour: 'numeric',
  minute: '2-digit',
  timeZone: 'UTC',
  timeZoneName: 'short',
});

export default function PaidOrderProviderTimeline({ timeline }: { timeline: AdminProviderTimeline }) {
  const fields = [
    ['Order imported', timeline.importedAt],
    ['Actual push time', timeline.pushedAt],
    ['Supplier invoice paid', timeline.supplierPaidAt],
    ['Production started', timeline.productionStartedAt],
  ] as const;

  return (
    <section className='border-t border-white/10 px-4 py-4 sm:px-5' aria-label='Merchize timeline'>
      <h4 className='text-sm font-semibold text-white'>Merchize timeline</h4>
      <dl className='mt-2 grid grid-cols-1 gap-3 text-sm sm:grid-cols-2 xl:grid-cols-4'>
        {fields.map(([label, at]) => (
          <div key={label} className='min-w-0'>
            <dt className='text-xs text-slate-300'>{label}</dt>
            <dd className='mt-0.5 text-slate-100'>
              {at ? <time dateTime={at}>{dates.format(new Date(at))}</time> : 'Not confirmed'}
            </dd>
          </div>
        ))}
      </dl>
      <PackageProgress packages={timeline.packages} />
      {timeline.entries.length ? (
        <details className='mt-3 border-t border-white/10 pt-2 text-sm'>
          <summary className='w-fit cursor-pointer py-1 font-medium text-slate-200 focus-visible:outline-2'>
            Recent provider events ({timeline.entries.length})
          </summary>
          <ol className='mt-1 divide-y divide-white/10'>
            {timeline.entries.map(({ label, at }, index) => (
              <li key={`${at}-${index}`} className='flex flex-wrap justify-between gap-x-4 gap-y-1 py-2'>
                <span className='text-slate-200'>{label}</span>
                <time className='text-slate-400' dateTime={at}>{dates.format(new Date(at))}</time>
              </li>
            ))}
          </ol>
        </details>
      ) : (
        <p className='mt-3 text-xs text-slate-400'>No provider events saved yet.</p>
      )}
    </section>
  );
}

function PackageProgress({ packages }: { packages: AdminProviderTimeline['packages'] }) {
  return (
    <section className='mt-3 border-t border-white/10 pt-3' aria-label='Package progress'>
      <h5 className='text-sm font-medium text-white'>Package progress</h5>
      {!packages.length ? (
        <p className='mt-1 text-xs text-slate-400'>No verified package progress saved.</p>
      ) : (
        <ul className='mt-1 divide-y divide-white/10' role='list'>
          {packages.map(({ name, steps, tracking }) => (
            <li key={name} className='min-w-0 py-3'>
              <div className='flex flex-wrap items-start justify-between gap-x-4 gap-y-2'>
                <div className='min-w-0 break-all text-sm font-medium text-white'>{name}</div>
                {tracking && (
                  <div className='flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs text-slate-300'>
                    {tracking.carrier && <span>{tracking.carrier}</span>}
                    {tracking.trackingNumber && (
                      <span className='break-all font-mono'>{tracking.trackingNumber}</span>
                    )}
                    <span>{tracking.status}</span>
                    {tracking.url && (
                      <a
                        href={tracking.url}
                        target='_blank'
                        rel='noopener noreferrer'
                        className='inline-flex items-center gap-1 text-cyan-200 underline underline-offset-2 focus-visible:outline-2'
                      >
                        Track package <ExternalLink size={12} aria-hidden='true' />
                      </a>
                    )}
                  </div>
                )}
              </div>
              <ol
                aria-label={`Milestones for ${name}`}
                role='list'
                className='mt-2 grid gap-x-4 gap-y-2 sm:grid-cols-2 lg:grid-cols-3'
              >
                {steps.map((step) => {
                  const Icon = step.done ? Check : Circle;
                  return (
                    <li key={step.event} className='flex min-w-0 gap-2 text-xs'>
                      <Icon
                        size={14}
                        className={step.done ? 'mt-0.5 shrink-0 text-emerald-300' : 'mt-0.5 shrink-0 text-slate-400'}
                        aria-hidden='true'
                      />
                      <div className='min-w-0 space-y-0.5'>
                        <div className='font-medium text-slate-100'>{step.label}</div>
                        <div className='text-slate-400'>
                          {step.actualAt ? (
                            <time dateTime={step.actualAt}>{dates.format(new Date(step.actualAt))}</time>
                          ) : step.expectedAt ? (
                            <>
                              {step.pastEstimate ? 'Past estimate: ' : 'Estimated: '}
                              <time dateTime={step.expectedAt}>{dates.format(new Date(step.expectedAt))}</time>
                            </>
                          ) : step.done ? 'Complete' : 'Pending'}
                        </div>
                        {step.expectedBusinessDays !== null && (
                          <div className='text-slate-400'>
                            Estimate: {step.expectedBusinessDays} business {step.expectedBusinessDays === 1 ? 'day' : 'days'}
                          </div>
                        )}
                      </div>
                    </li>
                  );
                })}
              </ol>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
