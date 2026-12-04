'use client';

import { useEffect, useId, useRef, useState } from 'react';
import { Search } from 'lucide-react';
import { useShopRouter } from '@/lib/hooks/useShopRouter';
import type { SearchSuggestionsControls } from './StorefrontSearchSuggestions';
import styles from './StorefrontSearch.module.css';

const SEARCH_INDEX_URL = '/next-api/shop/search-index';
type SuggestionsComponent = (typeof import('./StorefrontSearchSuggestions'))['default'];
let suggestionsImport: Promise<SuggestionsComponent> | undefined;

function loadSuggestions() {
  if (!suggestionsImport) {
    // Start data and code together; SWR consumes this request rather than repeating it.
    const response = fetch(SEARCH_INDEX_URL);
    void response.catch(() => {});
    suggestionsImport = import('./StorefrontSearchSuggestions')
      .then((module) => {
        module.preloadSuggestions(SEARCH_INDEX_URL, response);
        return module.default;
      })
      .catch((error) => {
        suggestionsImport = undefined;
        throw error;
      });
  }
  return suggestionsImport;
}

export default function StorefrontSearchForm({ initialQuery = '' }: { initialQuery?: string }) {
  const [query, setQuery] = useState(initialQuery);
  const [open, setOpen] = useState(false);
  const [engaged, setEngaged] = useState(false);
  const [Suggestions, setSuggestions] = useState<SuggestionsComponent | null>(null);
  const [loadError, setLoadError] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const controlsRef = useRef<SearchSuggestionsControls>(null);
  const id = useId();
  const router = useShopRouter();
  const expanded = open && query.trim().length > 0;

  useEffect(() => {
    if (!engaged || Suggestions || loadError) return;
    let cancelled = false;
    void loadSuggestions().then(
      (component) => {
        if (!cancelled) setSuggestions(() => component);
      },
      () => {
        if (!cancelled) setLoadError(true);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [engaged, Suggestions, loadError]);

  function engage() {
    if (!engaged) {
      void loadSuggestions().catch(() => {});
      setEngaged(true);
    }
    setOpen(true);
  }

  function navigate(productId?: string) {
    setOpen(false);
    controlsRef.current?.reset();
    router.push(
      productId
        ? `/shop/product/${encodeURIComponent(productId)}`
        : `/shop/search?${new URLSearchParams({ q: query.trim() })}`,
    );
  }

  const allResults = (
    <button
      type='button'
      className={styles.allResults}
      onMouseDown={(event) => event.preventDefault()}
      onClick={() => navigate()}
    >
      <Search size={16} /> Search for &ldquo;{query.trim()}&rdquo;
    </button>
  );

  return (
    <form
      role='search'
      action='/shop/search'
      className={styles.form}
      onSubmit={(event) => {
        event.preventDefault();
        if (query.trim()) navigate();
      }}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false);
      }}
    >
      <input
        ref={inputRef}
        name='q'
        type='search'
        value={query}
        maxLength={100}
        required
        role='combobox'
        aria-label='Search products'
        aria-autocomplete='list'
        aria-expanded={expanded}
        aria-controls={`${id}-suggestions`}
        autoComplete='off'
        placeholder='Search products...'
        onFocus={engage}
        onChange={(event) => {
          setQuery(event.target.value);
          controlsRef.current?.reset();
          engage();
        }}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing) return;
          if (event.key === 'Escape') {
            setOpen(false);
            controlsRef.current?.reset();
          }
          if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault();
            setOpen(true);
          }
          controlsRef.current?.onKeyDown(event);
        }}
      />
      <button
        type='submit'
        title='Search products'
        aria-label='Search products'
        className={styles.submit}
      >
        <Search size={20} />
      </button>
      {Suggestions ? (
        <Suggestions
          ref={controlsRef}
          inputRef={inputRef}
          indexUrl={SEARCH_INDEX_URL}
          query={query}
          open={expanded}
          id={id}
          onNavigate={navigate}
          allResults={allResults}
        />
      ) : (
        expanded && (
          <div className={styles.suggestions}>
            <ul id={`${id}-suggestions`} role='listbox' aria-label='Product suggestions' />
            <div className={styles.status} role='status'>
              {loadError ? (
                <>
                  Suggestions unavailable.{' '}
                  <button
                    type='button'
                    onClick={() => setLoadError(false)}
                    title='Retry suggestions'
                    aria-label='Retry suggestions'
                  >
                    Try again
                  </button>
                </>
              ) : (
                'Loading suggestions...'
              )}
            </div>
            {allResults}
          </div>
        )
      )}
    </form>
  );
}
