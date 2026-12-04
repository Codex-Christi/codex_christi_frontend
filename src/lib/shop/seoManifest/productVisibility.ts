import type { Metadata } from 'next';
import { getProductSnapshotPublication } from '@/lib/merchizeStorefront/snapshot';

export async function getUnpublishedProductMetadata(
  lookup: string,
  options?: Parameters<typeof getProductSnapshotPublication>[1],
): Promise<Metadata | null> {
  if ((await getProductSnapshotPublication(lookup, options)) !== 'unpublished') return null;
  return {
    title: 'Product not available | Codex Christi Shop',
    description: 'This product is not available.',
    robots: { index: false, follow: false },
    openGraph: {
      title: 'Product not available',
      description: 'This product is not available.',
      images: [],
    },
    twitter: {
      title: 'Product not available',
      description: 'This product is not available.',
      images: [],
    },
  };
}
