'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useAuthStore } from '@/stores/authStore';
import { getAuthGeneration } from '@/lib/auth/session-generation';
import type { TrackingDetail, TrackingList } from '@/lib/shop/orderTracking/types';

const endpoint = '/next-api/shop/order-tracking';
type Loaded = TrackingList & { generation: number };

export function useOrderDesk() {
  const owner = useAuthStore((state) => state.accountOwnerId);
  const authStatus = useAuthStore((state) => state.status);
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [detail, setDetail] = useState<TrackingDetail | null>(null);
  const [phase, setPhase] = useState<'lookup' | 'code'>('lookup');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [retryAt, setRetryAt] = useState(0);
  const [clock, setClock] = useState(() => Date.now());
  const [pageCursor, setPageCursor] = useState<string | null>(null);
  const controller = useRef<AbortController | null>(null);

  const perform = useCallback(
    async <T extends { ok: boolean }>(
      path: string,
      method: string,
      body: unknown,
      apply: (data: T) => void,
    ) => {
      controller.current?.abort();
      const active = new AbortController();
      controller.current = active;
      const generation = getAuthGeneration();
      const current = () => !active.signal.aborted && generation === getAuthGeneration();
      setBusy(true);
      setError('');
      const timeout = setTimeout(() => active.abort('timeout'), 30_000);
      try {
        const response = await fetch(path, {
          method,
          credentials: 'same-origin',
          cache: 'no-store',
          signal: active.signal,
          ...(body === undefined
            ? {}
            : {
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(body),
              }),
        });
        const result = await response.json();
        if (!current()) return;
        if (!response.ok || result?.ok !== true) {
          if (response.status === 401 || response.status === 403) {
            setLoaded(null);
            setDetail(null);
            setPhase('lookup');
          }
          setError(
            typeof result?.message === 'string'
              ? result.message
              : 'We couldn’t read your saved order details. Please try again.',
          );
          return;
        }
        apply(result as T);
        setClock(Date.now());
      } catch {
        if (
          current() ||
          (controller.current === active &&
            active.signal.reason === 'timeout' &&
            generation === getAuthGeneration())
        )
          setError('We couldn’t connect. Please try again. Your order is unchanged.');
      } finally {
        clearTimeout(timeout);
        if (controller.current === active) {
          controller.current = null;
          setBusy(false);
        }
      }
    },
    [],
  );

  const readList = useCallback(
    (cursor: string | null = null, account = false) => {
      const query = new URLSearchParams();
      if (cursor) query.set('cursor', cursor);
      if (account) query.set('access', 'account');
      return perform<TrackingList>(
        `${endpoint}${query.size ? `?${query}` : ''}`,
        'GET',
        undefined,
        (result) => {
          setLoaded({ ...result, generation: getAuthGeneration() });
          setDetail(null);
          setPhase('lookup');
          setPageCursor(cursor);
          setMessage('');
        },
      );
    },
    [perform],
  );

  useEffect(() => {
    let mounted = true;
    queueMicrotask(() => {
      if (mounted) void readList();
    });
    return () => {
      mounted = false;
      controller.current?.abort();
    };
  }, [readList]);

  useEffect(() => {
    if (!loaded || loaded.access === 'none' || loaded.expiresAt === null) return;
    const expire = () => {
      if (Date.now() < loaded.expiresAt!) return;
      controller.current?.abort();
      setBusy(false);
      setLoaded(null);
      setDetail(null);
      setPhase('lookup');
      setMessage('Your access has ended. Verify your email or sign in to view your orders again.');
    };
    const timer = setTimeout(expire, Math.max(0, loaded.expiresAt - Date.now()));
    window.addEventListener('focus', expire);
    return () => {
      clearTimeout(timer);
      window.removeEventListener('focus', expire);
    };
  }, [loaded]);

  useEffect(() => {
    if (phase !== 'code') return;
    const timer = setInterval(() => setClock(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [phase]);

  const snapshot =
    loaded &&
    loaded.generation === getAuthGeneration() &&
    authStatus !== 'unavailable' &&
    (loaded.expiresAt === null || loaded.expiresAt > clock)
      ? loaded
      : null;

  return {
    snapshot,
    detail: snapshot ? detail : null,
    phase,
    busy,
    error,
    message,
    signedIn: authStatus === 'authenticated' && Boolean(owner),
    resendSeconds: Math.max(0, Math.ceil((retryAt - clock) / 1000)),
    readList,
    refresh: () => readList(pageCursor, snapshot?.access === 'account'),
    backToOrders: () => {
      setDetail(null);
      setError('');
    },
    requestCode: (email: string, reference: string) =>
      perform<{ ok: true; retryAfter: number }>(
        `${endpoint}/request`,
        'POST',
        { email: email.trim(), ...(reference.trim() ? { reference: reference.trim() } : {}) },
        (result) => {
          setLoaded(null);
          setDetail(null);
          setPhase('code');
          setRetryAt(Date.now() + Math.max(0, Math.min(600, result.retryAfter || 60)) * 1000);
          setClock(Date.now());
          setMessage(
            'Check the email you entered for a code. We’ll show matching orders after you verify it.',
          );
        },
      ),
    verifyCode: (code: string) =>
      perform<TrackingList>(`${endpoint}/verify`, 'POST', { code }, (result) => {
        setLoaded({ ...result, generation: getAuthGeneration() });
        setDetail(null);
        setPhase('lookup');
        setPageCursor(null);
        setMessage('Email verified. You can now view the orders found with those details.');
      }),
    openOrder: (token: string) =>
      perform<TrackingDetail>(
        `${endpoint}/${encodeURIComponent(token)}${snapshot?.access === 'account' ? '?access=account' : ''}`,
        'GET',
        undefined,
        (result) => {
          if (!Number.isFinite(result.expiresAt) || result.expiresAt <= Date.now()) {
            setLoaded(null);
            setDetail(null);
            setPhase('lookup');
            setMessage('Your access has ended. Verify your email or sign in again.');
            return;
          }
          setLoaded((previous) =>
            previous
              ? {
                  ...previous,
                  expiresAt: Math.min(previous.expiresAt ?? result.expiresAt, result.expiresAt),
                }
              : null,
          );
          setDetail(result);
          setMessage('');
        },
      ),
    clearAccess: () => {
      controller.current?.abort();
      setLoaded(null);
      setDetail(null);
      setPhase('lookup');
      setMessage('');
      setRetryAt(0);
      return perform<{ ok: true }>(endpoint, 'DELETE', {}, () => {
        setMessage('Order access has been cleared from this browser.');
      });
    },
  };
}
