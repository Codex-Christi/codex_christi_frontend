'use client';

import { useEffect, useRef, useState } from 'react';
import { useDeferredClientEnhancement } from '@/lib/hooks/useDeferredClientEnhancement';

type NavCountryDisplay = typeof import('./NavCountryDropdownLoaded');
type CountryPicker = (typeof import('../Index/CountryDropDownClientFloating'))['default'];
let displayImport: Promise<NavCountryDisplay> | undefined;
let pickerImport: Promise<CountryPicker> | undefined;

function loadDisplay() {
  return (displayImport ??= import('./NavCountryDropdownLoaded').catch((error) => {
    displayImport = undefined;
    throw error;
  }));
}

function loadPicker() {
  return (pickerImport ??= import('../Index/CountryDropDownClientFloating')
    .then((module) => module.default)
    .catch((error) => {
      pickerImport = undefined;
      throw error;
    }));
}

const warmPicker = () => {
  void loadDisplay().catch(() => {});
  void loadPicker().catch(() => {});
};

const triggerClassName =
  'relative inline-flex h-9 w-[76px] shrink-0 items-center justify-center gap-2 rounded-full border border-white/20 bg-black/60 text-white hover:bg-white/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/60';

export default function DeferredNavCountryDropdown({ disabled }: { disabled?: boolean }) {
  const { ready } = useDeferredClientEnhancement({
    fallbackDelay: 11000,
  });
  const [openWhenReady, setOpenWhenReady] = useState(false);
  const [display, setDisplay] = useState<NavCountryDisplay | null>(null);
  const [Picker, setPicker] = useState<CountryPicker | null>(null);
  const [loadError, setLoadError] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const errorRef = useRef<HTMLDivElement>(null);
  const isLoading = openWhenReady && !Picker && !loadError;

  useEffect(() => {
    // Idle work loads only the flag display, not the full country list and menu.
    if (disabled || !ready || display) return;
    let cancelled = false;
    void loadDisplay()
      .then((module) => {
        if (!cancelled) setDisplay(module);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [display, disabled, ready]);

  useEffect(() => {
    if (disabled || !openWhenReady || Picker || loadError) return;
    let cancelled = false;
    void Promise.all([loadDisplay(), loadPicker()])
      .then(([module, component]) => {
        if (cancelled) return;
        setDisplay(module);
        setPicker(() => component);
      })
      .catch(() => {
        if (!cancelled) setLoadError(true);
      });
    return () => {
      cancelled = true;
    };
  }, [disabled, openWhenReady, Picker, loadError]);

  useEffect(() => {
    if (disabled || !openWhenReady || Picker) return;
    const cancelOpening = () => {
      setOpenWhenReady(false);
      setLoadError(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      cancelOpening();
      triggerRef.current?.focus();
    };
    const onPointerDown = (event: PointerEvent) => {
      if (
        event.target instanceof Node &&
        !triggerRef.current?.contains(event.target) &&
        !errorRef.current?.contains(event.target)
      )
        cancelOpening();
    };
    document.addEventListener('keydown', onKeyDown);
    document.addEventListener('pointerdown', onPointerDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('pointerdown', onPointerDown);
    };
  }, [disabled, openWhenReady, Picker]);

  if (disabled) return null;

  const globe = (
    <svg aria-hidden='true' viewBox='0 0 24 24' className='size-5' fill='none'>
      <circle cx='12' cy='12' r='9' stroke='currentColor' strokeWidth='1.8' />
      <path
        d='M3 12h18M12 3c2.4 2.5 3.6 5.5 3.6 9S14.4 18.5 12 21c-2.4-2.5-3.6-5.5-3.6-9S9.6 5.5 12 3Z'
        stroke='currentColor'
        strokeWidth='1.8'
      />
    </svg>
  );

  return (
    <span className='relative hidden md:inline-flex'>
      {display && Picker ? (
        <display.default
          Picker={Picker}
          triggerClassName={triggerClassName}
          initiallyOpen={openWhenReady}
          onCountryChange={() => setOpenWhenReady(false)}
        />
      ) : (
        <button
          ref={triggerRef}
          type='button'
          aria-label='Choose storefront country'
          aria-haspopup='listbox'
          aria-expanded={false}
          aria-busy={isLoading}
          className={triggerClassName}
          onPointerEnter={warmPicker}
          onFocus={warmPicker}
          onClick={() => {
            setLoadError(false);
            setOpenWhenReady((open) => loadError || !open);
          }}
        >
          <span
            aria-hidden='true'
            className={`inline-flex size-5 shrink-0 overflow-hidden rounded-full ${isLoading ? 'invisible' : ''}`}
          >
            {display ? <display.NavCountryFlag fallback={globe} /> : globe}
          </span>
          <svg
            aria-hidden='true'
            viewBox='0 0 24 24'
            className={`size-5 shrink-0 ${isLoading ? 'invisible' : ''}`}
            fill='none'
          >
            <path
              d='m7 10 5 5 5-5'
              stroke='currentColor'
              strokeWidth='2'
              strokeLinecap='round'
              strokeLinejoin='round'
            />
          </svg>
          {isLoading && (
            <span aria-hidden='true' className='absolute inset-0 grid place-items-center'>
              <span className='size-4 animate-spin rounded-full border-2 border-white/30 border-t-white' />
            </span>
          )}
        </button>
      )}
      {loadError && (
        <div
          ref={errorRef}
          role='alert'
          className='absolute right-0 top-full z-50 mt-2 w-60 rounded-md border border-white/20 bg-black px-3 py-2 text-sm text-white shadow-lg'
        >
          <p>Country options could not load.</p>
          <button
            type='button'
            className='mt-1 min-h-11 underline underline-offset-4'
            onClick={() => setLoadError(false)}
          >
            Try again
          </button>
        </div>
      )}
    </span>
  );
}
