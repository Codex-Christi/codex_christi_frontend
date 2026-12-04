'use client';

import {
  forwardRef,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useState,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
} from 'react';
import Image from 'next/image';
import { RotateCw } from 'lucide-react';
import useSWR, { preload } from 'swr';
import {
  createProductSearch,
  type ProductSearchIndex,
} from '@/lib/merchizeStorefront/productSearch';
import styles from './StorefrontSearch.module.css';

async function loadSuggestions(url: string, response = fetch(url)) {
  const result = await response;
  if (!result.ok) throw new Error('Suggestions unavailable');
  const index: ProductSearchIndex = await result.json();
  return { search: createProductSearch(index.products), truncated: index.truncated };
}

export function preloadSuggestions(url: string, response: Promise<Response>) {
  void preload(url, () => loadSuggestions(url, response)).catch(() => {});
}

export type SearchSuggestionsControls = {
  reset: () => void;
  onKeyDown: (event: KeyboardEvent<HTMLInputElement>) => void;
};

type Props = {
  inputRef: RefObject<HTMLInputElement | null>;
  indexUrl: string;
  query: string;
  open: boolean;
  id: string;
  onNavigate: (productId?: string) => void;
  allResults: ReactNode;
};

export default forwardRef<SearchSuggestionsControls, Props>(function StorefrontSearchSuggestions(
  { inputRef, indexUrl, query, open, id, onNavigate, allResults },
  ref,
) {
  const [active, setActive] = useState(-1);
  const { data, error, isLoading, mutate } = useSWR(indexUrl, loadSuggestions, {
    dedupingInterval: 60_000,
    focusThrottleInterval: 60_000,
    revalidateOnReconnect: false,
    shouldRetryOnError: false,
  });
  const suggestions = useMemo(() => data?.search(query) ?? [], [data, query]);
  const activeId = open && suggestions[active] ? `${id}-${active}` : null;

  // The input stays mounted in the lightweight form while this enhancement owns its active row.
  useLayoutEffect(() => {
    const input = inputRef.current;
    if (activeId) input?.setAttribute('aria-activedescendant', activeId);
    else input?.removeAttribute('aria-activedescendant');
    return () => input?.removeAttribute('aria-activedescendant');
  }, [activeId, inputRef]);

  useImperativeHandle(ref, () => ({
    reset: () => setActive(-1),
    onKeyDown(event) {
      if (event.key === 'Enter' && open && suggestions[active]) {
        event.preventDefault();
        onNavigate(suggestions[active].id);
      }
      if ((event.key === 'ArrowDown' || event.key === 'ArrowUp') && suggestions.length) {
        setActive((index) =>
          index < 0
            ? event.key === 'ArrowDown'
              ? 0
              : suggestions.length - 1
            : (index + (event.key === 'ArrowDown' ? 1 : suggestions.length - 1)) %
              suggestions.length,
        );
      }
    },
  }));

  if (!open) return null;
  return (
    <div className={styles.suggestions}>
      <ul id={`${id}-suggestions`} role='listbox' aria-label='Product suggestions'>
        {suggestions.map((product, index) => (
          <li
            key={product.id}
            id={`${id}-${index}`}
            role='option'
            aria-selected={index === active}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => onNavigate(product.id)}
          >
            <span className={styles.thumbnail}>
              {product.image && (
                <Image src={product.image} alt='' width={40} height={48} sizes='40px' />
              )}
            </span>
            <span>{product.title}</span>
          </li>
        ))}
      </ul>
      <div className={styles.status} role='status'>
        {isLoading ? (
          'Loading suggestions...'
        ) : error ? (
          <>
            Suggestions unavailable.{' '}
            <button
              type='button'
              onClick={() => void mutate().catch(() => {})}
              title='Retry suggestions'
              aria-label='Retry suggestions'
            >
              <RotateCw size={16} />
            </button>
          </>
        ) : !suggestions.length ? (
          'No suggestions.'
        ) : data?.truncated ? (
          'More products may appear in search results.'
        ) : null}
      </div>
      {allResults}
    </div>
  );
});
