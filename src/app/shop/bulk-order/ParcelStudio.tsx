'use client';

import { useId, useState } from 'react';
import { ArrowUpRight } from 'lucide-react';
import CustomShopLink from '@/components/UI/Shop/HelperComponents/CustomShopLink';
import styles from './bulkOrder.module.css';

const steps = [
  {
    title: 'Share your idea',
    note: 'What you’re putting together',
    detail: 'Start with your team, event or community, and what you have in mind.',
  },
  {
    title: 'Bring the details',
    note: 'Items, quantities and destination',
    detail:
      'Keep a note of the items, quantities, sizes and delivery country you’d like to discuss.',
  },
  {
    title: 'Talk it through',
    note: 'Prices and dates',
    detail:
      'Enquiries aren’t open yet. Prices, availability and delivery dates would need to be discussed.',
  },
];

const preparation = [
  'Your name and contact email',
  'Team or organisation, if relevant',
  'Items and approximate quantities',
  'Sizes, where relevant',
  'Delivery country and destination',
  'A date you have in mind, if relevant',
];

export default function ParcelStudio() {
  const [paused, setPaused] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [selectedStep, setSelectedStep] = useState(0);
  const preparationId = useId();
  const processId = useId();

  return (
    <main className={styles.page}>
      <section className={styles.hero} aria-labelledby='bulk-order-heading'>
        <div className={`${styles.panel} ${styles.copy}`}>
          <p className={styles.eyebrow}>Bulk orders</p>
          <h1 id='bulk-order-heading'>Something for your whole group.</h1>
          <p className={styles.intro}>
            Planning something for your team, event or community? Bulk orders are coming soon.
          </p>
          <p className={styles.support}>
            For now, browse the shop and note the items, quantities and sizes you have in mind.
          </p>
          <div className={styles.actions}>
            <CustomShopLink href='/shop' className={styles.primary}>
              Browse the shop <ArrowUpRight size={17} aria-hidden='true' />
            </CustomShopLink>
            <button
              className={styles.textButton}
              type='button'
              aria-expanded={expanded}
              aria-controls={preparationId}
              onClick={() => setExpanded(!expanded)}
            >
              Details to keep handy <span aria-hidden='true'>{expanded ? '−' : '+'}</span>
            </button>
          </div>
        </div>

        <div className={styles.scene} data-paused={paused}>
          <div className={styles.sceneArt} aria-hidden='true'>
            <div className={styles.sceneGrid} />
            <div className={`${styles.sheet} ${styles.sheetBack}`} />
            <div className={`${styles.sheet} ${styles.sheetFront}`} />
            <div className={styles.parcelShadow} />
            <div className={styles.cubeWrap}>
              <div className={styles.cube}>
                <span className={`${styles.face} ${styles.front}`}>
                  <span className={styles.seam} />
                  <span className={styles.parcelLabel}>
                    CC<span>For a shared idea</span>
                  </span>
                </span>
                <span className={`${styles.face} ${styles.back}`} />
                <span className={`${styles.face} ${styles.left}`} />
                <span className={`${styles.face} ${styles.right}`} />
                <span className={`${styles.face} ${styles.top}`}>
                  <span className={styles.topSeam} />
                </span>
                <span className={`${styles.face} ${styles.bottom}`} />
              </div>
            </div>
          </div>
          <p className={styles.sceneCaption}>For your team, event or community.</p>
          <button
            className={styles.motionButton}
            type='button'
            aria-pressed={paused}
            onClick={() => setPaused(!paused)}
          >
            {paused ? 'Resume motion' : 'Pause motion'}
          </button>
          <span className={styles.reducedMotion}>Motion reduced</span>
        </div>
      </section>

      <section
        className={`${styles.panel} ${styles.preparation}`}
        id={preparationId}
        hidden={!expanded}
        aria-labelledby={`${preparationId}-heading`}
      >
        <h2 id={`${preparationId}-heading`}>Start with what you have in mind.</h2>
        <ul>
          {preparation.map((item) => (
            <li key={item}>{item}</li>
          ))}
        </ul>
        <p className={styles.support}>This checklist is for you. Nothing is sent to us.</p>
      </section>

      <section className={`${styles.panel} ${styles.planned}`} aria-labelledby='bulk-order-process'>
        <div className={styles.sectionHeading}>
          <h2 id='bulk-order-process'>For when enquiries open.</h2>
          <p>A few details will help us understand what you have in mind.</p>
        </div>
        <div className={styles.process} role='group' aria-label='Planned contact steps'>
          {steps.map((step, index) => (
            <button
              key={step.title}
              className={styles.processStep}
              type='button'
              aria-pressed={selectedStep === index}
              aria-controls={processId}
              onClick={() => setSelectedStep(index)}
            >
              <span className={styles.processDot} aria-hidden='true' />
              <span>{step.title}</span>
              <span className={styles.processNote}>{step.note}</span>
            </button>
          ))}
        </div>
        <p id={processId} className={styles.processDetail} aria-live='polite'>
          {steps[selectedStep].detail}
        </p>
      </section>

      <section className={`${styles.panel} ${styles.coming}`} aria-labelledby='bulk-order-contact'>
        <div>
          <p className={styles.eyebrow}>Bulk enquiries</p>
          <h2 id='bulk-order-contact'>A way to get in touch.</h2>
          <p className={styles.support}>
            A contact form for larger orders is planned. Requests aren’t open yet.
          </p>
        </div>
        <span className={styles.availability}>Not open yet</span>
      </section>
    </main>
  );
}
