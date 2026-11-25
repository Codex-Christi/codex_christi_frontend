import type { Metadata } from 'next';
import ParcelStudio from './ParcelStudio';

export const metadata: Metadata = {
  title: 'Bulk orders | Codex Christi Shop',
  description:
    'Planning something for your team, event or community? Bulk-order enquiries are coming soon. Browse the shop for ideas.',
};

export default function BulkOrderPage() {
  return <ParcelStudio />;
}
