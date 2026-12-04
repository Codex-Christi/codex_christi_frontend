import { object } from './customerTracking';
import { parseCanonicalOrderSnapshotFromLedger } from '@/lib/paypal/orderSnapshot/canonicalize';

type ExpectedLine = { sku: string; quantity: number };
type OrderSnapshot = Parameters<typeof parseCanonicalOrderSnapshotFromLedger>[0] & {
  cartSnapshot: unknown;
};

function sku(value: unknown) {
  return typeof value === 'string' ? value.trim().toUpperCase() || null : null;
}

function quantity(value: unknown) {
  const count = typeof value === 'string' && /^[1-9]\d*$/u.test(value) ? Number(value) : value;
  return typeof count === 'number' && Number.isSafeInteger(count) && count > 0 ? count : null;
}

export function expectedReleaseItems(ledger: OrderSnapshot): ExpectedLine[] | null {
  try {
    const purchase = parseCanonicalOrderSnapshotFromLedger(ledger);
    if (purchase.mode === 'canonical') {
      const variantsBySku = new Map<string, string>();
      const lines: ExpectedLine[] = [];
      for (const line of purchase.snapshot.lines) {
        const code = sku(line.sku);
        if (!code) return null;
        const previous = variantsBySku.get(code);
        if (previous && previous !== line.supplierVariantId) return null;
        variantsBySku.set(code, line.supplierVariantId);
        lines.push({ sku: code, quantity: line.quantity });
      }
      return lines;
    }
    if (!Array.isArray(ledger.cartSnapshot)) return null;
    const lines: ExpectedLine[] = [];
    for (const value of ledger.cartSnapshot) {
      const entry = object(value);
      const code = sku(object(entry?.itemDetail)?.sku);
      const count = quantity(entry?.quantity);
      if (!code || count === null) return null;
      lines.push({ sku: code, quantity: count });
    }
    return lines;
  } catch {
    return null;
  }
}

export function compareReleaseItems(
  expected: ExpectedLine[],
  provider: Record<string, unknown>[],
): 'matched' | 'mismatch' | 'unverified' {
  const remaining = new Map<string, number>();
  for (const line of expected) {
    const total = (remaining.get(line.sku) ?? 0) + line.quantity;
    if (!Number.isSafeInteger(total)) return 'unverified';
    remaining.set(line.sku, total);
  }
  const seen = new Set<unknown>();
  let mismatch = false;
  for (const line of provider) {
    const id = line._id ?? line.id;
    if (id != null) {
      if (seen.has(id)) return 'unverified';
      seen.add(id);
    }
    // The plain SKU can belong to the seller's product rather than the print catalog.
    const mapped = sku(line.ffm_mapped_catalog_sku);
    const requested = sku(line.merchize_sku);
    if (mapped && requested && mapped !== requested) return 'mismatch';
    const code = mapped ?? requested ?? sku(object(line.variant)?.sku);
    const count = quantity(line.quantity);
    if (!code || count === null) return 'unverified';
    const left = remaining.get(code);
    if (left === undefined || count > left) mismatch = true;
    else remaining.set(code, left - count);
  }
  return mismatch || [...remaining.values()].some((count) => count !== 0) ? 'mismatch' : 'matched';
}
