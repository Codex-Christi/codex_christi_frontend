import assert from 'node:assert/strict';
import { Prisma } from '@/lib/prisma/shop/paypal/txLedger/generated/paypalTxLedger/client';

export type Row = Record<string, unknown>;

export function matches(row: Row, where: Row): boolean {
  return Object.entries(where).every(([key, value]) => {
    if (key === 'OR' || key === 'AND') {
      const conditions = value as Row[];
      return key === 'OR'
        ? conditions.some((c) => matches(row, c))
        : conditions.every((c) => matches(row, c));
    }
    const actual = row[key];
    if (value === undefined) return true;
    if (value === null) return actual == null;
    if (value instanceof Date) return actual instanceof Date && +actual === +value;
    if (typeof value !== 'object') return actual === value;
    const op = value as Row;
    return Object.entries(op).every(([kind, target]) => {
      if (kind === 'mode') return target === 'insensitive';
      if (kind === 'equals')
        return op.mode === 'insensitive' && typeof actual === 'string' && typeof target === 'string'
          ? actual.toLowerCase() === target.toLowerCase()
          : actual === target;
      if (kind === 'startsWith')
        return (
          typeof actual === 'string' && typeof target === 'string' && actual.startsWith(target)
        );
      if (kind === 'not' && target === Prisma.AnyNull) return actual != null;
      if (kind === 'not' && target !== null && typeof target === 'object')
        return !matches(row, { [key]: target });
      if (kind === 'none')
        return !((actual ?? []) as Row[]).some((related) => matches(related, target as Row));
      if (kind === 'not') return target === null ? actual != null : actual !== target;
      if (kind === 'notIn') return !(target as unknown[]).includes(actual);
      if (kind === 'in') return (target as unknown[]).includes(actual);
      if (kind === 'lt')
        return (
          (actual instanceof Date || typeof actual === 'number') && Number(actual) < Number(target)
        );
      if (kind === 'lte') return actual instanceof Date && actual <= (target as Date);
      if (kind === 'gt') return actual instanceof Date && actual > (target as Date);
      assert.fail(`Unexpected fixture predicate: ${kind}`);
    });
  });
}

export function fixtureTable(rows: Row[]) {
  const find = (where: Row) => rows.find((row) => matches(row, where));
  const assign = (row: Row, data: Row) => {
    for (const [key, value] of Object.entries(data)) {
      if (value === undefined) continue;
      if (value && typeof value === 'object' && 'increment' in value) {
        row[key] = Number(row[key] ?? 0) + Number(value.increment);
      } else row[key] = value;
    }
    return { ...row };
  };
  const insert = (data: Row) => {
    const row = {
      id: `fixture-${rows.length + 1}`,
      attemptCount: 0,
      createdAt: new Date(),
      updatedAt: new Date(),
      ...data,
    };
    rows.push(row);
    return { ...row };
  };
  return {
    findFirst: async ({ where }: { where: Row }) => find(where) ?? null,
    findUnique: async ({ where }: { where: Row }) => find(where) ?? null,
    findMany: async ({ where = {} }: { where?: Row }) =>
      rows.filter((row) => matches(row, where)).map((row) => ({ ...row })),
    update: async ({ where, data }: { where: Row; data: Row }) => {
      const row = find(where);
      assert.ok(row);
      return assign(row, data);
    },
    updateMany: async ({ where, data }: { where: Row; data: Row }) => ({
      count: rows.filter((row) => matches(row, where)).map((row) => assign(row, data)).length,
    }),
    create: async ({ data }: { data: Row }) => insert(data),
    createMany: async ({ data, skipDuplicates }: { data: Row[]; skipDuplicates?: boolean }) => ({
      count: data
        .filter(
          (entry) =>
            !skipDuplicates || !find(entry.id ? { id: entry.id } : { dedupeKey: entry.dedupeKey }),
        )
        .map(insert).length,
    }),
    count: async ({ where }: { where: Row }) => rows.filter((row) => matches(row, where)).length,
    groupBy: async ({ by, where }: { by: string; where: Row }) => {
      assert.equal(by, 'status');
      const counts = new Map<string, number>();
      for (const row of rows.filter((candidate) => matches(candidate, where))) {
        const status = String(row.status);
        counts.set(status, (counts.get(status) ?? 0) + 1);
      }
      return [...counts].map(([status, n]) => ({ status, _count: { _all: n } }));
    },
    deleteMany: async () => ({ count: 0 }),
    upsert: async () => ({}),
  };
}
