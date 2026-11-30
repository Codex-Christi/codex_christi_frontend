'use client';

import { useTransition } from 'react';
import { useRouter } from 'next/navigation';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/UI/primitives/select';
import { publicShopPath } from '@/lib/auth/domain-routing';
import { orderHistoryListPath } from '@/lib/shop/checkout/customerOrderPaths';
import styles from '../orderHistory.module.css';

export default function HistorySort({ sort }: { sort: 'newest' | 'oldest' }) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  return (
    <Select
      value={sort}
      disabled={pending}
      onValueChange={(value) => {
        const href = publicShopPath(
          orderHistoryListPath({ sort: value }),
          window.location.hostname,
        );
        startTransition(() => router.push(href, { scroll: false }));
      }}
    >
      <SelectTrigger className={styles.sortTrigger} aria-label='Sort orders' aria-busy={pending}>
        <SelectValue />
      </SelectTrigger>
      <SelectContent className={styles.sortMenu} align='end'>
        <SelectItem value='newest'>Newest first</SelectItem>
        <SelectItem value='oldest'>Oldest first</SelectItem>
      </SelectContent>
    </Select>
  );
}
