import assert from 'node:assert/strict';
import test from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import { ORDER_VIEW_LINK_SECONDS, type OrderViewingRecord } from './orderViewingAccess';
import {
  createOrderViewingStore,
  type OrderViewingPersistence,
  type OrderViewingStoredRow,
} from './orderViewingStore';

const at = Date.UTC(2026, 10, 23, 12, 30, 10, 123);
const fields = [
  'disabledAt',
  'expiresAt',
  'formatVersion',
  'generationId',
  'issuedAt',
  'keyId',
  'orderToken',
  'ownerIdAtIssue',
];

function record(patch: Partial<OrderViewingRecord> = {}): OrderViewingRecord {
  return {
    orderToken: 'local-order',
    ownerIdAtIssue: null,
    generationId: Buffer.alloc(32, 1).toString('base64url'),
    formatVersion: 1,
    keyId: 'offline-key',
    issuedAt: at,
    expiresAt: at + ORDER_VIEW_LINK_SECONDS * 1000,
    disabledAt: null,
    ...patch,
  };
}

function dbRow(value = record()): OrderViewingStoredRow {
  return {
    ...value,
    issuedAt: new Date(value.issuedAt),
    expiresAt: new Date(value.expiresAt),
    disabledAt: value.disabledAt === null ? null : new Date(value.disabledAt),
  };
}

/** Simulates the reviewed delegate contract, not Prisma or PostgreSQL compatibility. */
class MemoryDelegate implements OrderViewingPersistence {
  rows = new Map<string, OrderViewingStoredRow>();
  reads: Parameters<OrderViewingPersistence['findUnique']>[0][] = [];
  inserts: Parameters<OrderViewingPersistence['createMany']>[0][] = [];
  updates: Parameters<OrderViewingPersistence['updateMany']>[0][] = [];

  async findUnique(input: Parameters<OrderViewingPersistence['findUnique']>[0]) {
    this.reads.push(structuredClone(input));
    return structuredClone(this.rows.get(input.where.orderToken) ?? null);
  }

  async createMany(input: Parameters<OrderViewingPersistence['createMany']>[0]) {
    this.inserts.push(structuredClone(input));
    const next = input.data[0];
    if (this.rows.has(next.orderToken)) return { count: 0 };
    this.rows.set(next.orderToken, structuredClone(next));
    return { count: 1 };
  }

  async updateMany(input: Parameters<OrderViewingPersistence['updateMany']>[0]) {
    this.updates.push(structuredClone(input));
    if (!isDeepStrictEqual(this.rows.get(input.where.orderToken), input.where)) return { count: 0 };
    this.rows.set(input.data.orderToken, structuredClone(input.data));
    return { count: 1 };
  }
}

function fixture() {
  const delegate = new MemoryDelegate();
  return { delegate, store: createOrderViewingStore(delegate) };
}

test('date mapping preserves every millisecond and null through insert and read', async () => {
  const { delegate, store } = fixture();
  const next = record();
  assert.equal(await store.compareAndSwap(null, next), true);
  assert.deepEqual(delegate.inserts, [{ data: [dbRow(next)], skipDuplicates: true }]);
  assert.deepEqual(await store.read(next.orderToken), next);
  const stopped = { ...next, disabledAt: at + 456 };
  assert.equal(await store.compareAndSwap(next, stopped), true);
  assert.deepEqual(await store.read(next.orderToken), stopped);
  assert.equal(delegate.rows.get(next.orderToken)?.disabledAt?.getTime(), at + 456);
});

test('epoch zero disabling is preserved rather than confused with null', async () => {
  const { store } = fixture();
  const zero = record({ issuedAt: 0, expiresAt: ORDER_VIEW_LINK_SECONDS * 1000, disabledAt: 0 });
  assert.equal(await store.compareAndSwap(null, zero), true);
  assert.deepEqual(await store.read(zero.orderToken), zero);
});

test('reads select only access fields and rebuild their output without private extras', async () => {
  const { delegate, store } = fixture();
  const row = { ...dbRow(), customerEmail: 'private@example.test', rawProviderResponse: {} };
  delegate.rows.set(row.orderToken, row);
  const result = await store.read(row.orderToken);
  assert.deepEqual(Object.keys(delegate.reads[0].select).sort(), fields);
  assert.ok(Object.values(delegate.reads[0].select).every((value) => value === true));
  assert.deepEqual(delegate.reads[0].where, { orderToken: row.orderToken });
  assert.deepEqual(result, record());
  assert.equal(await store.read('missing-order'), null);
});

test('initial insertion is conditional and competing inserts leave one current row', async () => {
  const { delegate, store } = fixture();
  const first = record();
  const second = record({ generationId: Buffer.alloc(32, 2).toString('base64url') });
  const results = await Promise.all([
    store.compareAndSwap(null, first),
    store.compareAndSwap(null, second),
  ]);
  assert.deepEqual(results, [true, false]);
  assert.deepEqual(await store.read(first.orderToken), first);
  assert.equal(delegate.updates.length, 0);
});

test('replacement compares all prior access fields without a separate preflight read', async () => {
  const { delegate, store } = fixture();
  const before = record({ ownerIdAtIssue: 'account-a' });
  delegate.rows.set(before.orderToken, dbRow(before));
  const next = record({ generationId: Buffer.alloc(32, 2).toString('base64url') });
  assert.equal(await store.compareAndSwap(before, next), true);
  assert.deepEqual(delegate.updates, [{ where: dbRow(before), data: dbRow(next) }]);
  assert.deepEqual(Object.keys(delegate.updates[0].where).sort(), fields);
  assert.equal(delegate.reads.length, 0);
  assert.equal(await store.compareAndSwap(before, next), false);
});

test('a stale replacement cannot overwrite disabling or another winning replacement', async () => {
  const { delegate, store } = fixture();
  const before = record();
  delegate.rows.set(before.orderToken, dbRow(before));
  const stopped = { ...before, disabledAt: at + 100 };
  const next = record({ generationId: Buffer.alloc(32, 2).toString('base64url') });
  assert.deepEqual(
    await Promise.all([store.compareAndSwap(before, stopped), store.compareAndSwap(before, next)]),
    [true, false],
  );
  assert.deepEqual(await store.read(before.orderToken), stopped);
  const other = record({ generationId: Buffer.alloc(32, 3).toString('base64url') });
  assert.deepEqual(
    await Promise.all([store.compareAndSwap(stopped, next), store.compareAndSwap(stopped, other)]),
    [true, false],
  );
  assert.deepEqual(await store.read(before.orderToken), next);
});

test('a conditional change cannot move access to a different order', async () => {
  const { delegate, store } = fixture();
  await assert.rejects(
    store.compareAndSwap(record(), record({ orderToken: 'another-order' })),
    /Order viewing storage is unavailable\./u,
  );
  assert.equal(delegate.inserts.length + delegate.updates.length + delegate.reads.length, 0);
});

test('malformed domain input never reaches a persistence operation', async () => {
  const { delegate, store } = fixture();
  for (const patch of [
    { orderToken: '' },
    { orderToken: 'order\n' },
    { ownerIdAtIssue: undefined },
    { generationId: 'A'.repeat(42) + 'B' },
    { formatVersion: 2 },
    { keyId: 'key.with.dot' },
    { issuedAt: -1 },
    { issuedAt: at + 0.5 },
    { issuedAt: Number.MAX_SAFE_INTEGER },
    { expiresAt: at + ORDER_VIEW_LINK_SECONDS * 1000 + 1 },
    { disabledAt: at - 1 },
    { disabledAt: Infinity },
  ]) {
    const invalid = { ...record(), ...patch } as OrderViewingRecord;
    await assert.rejects(store.compareAndSwap(null, invalid), /storage is unavailable/u);
    await assert.rejects(store.compareAndSwap(invalid, record()), /storage is unavailable/u);
  }
  await assert.rejects(store.read(''), /storage is unavailable/u);
  assert.equal(delegate.inserts.length + delegate.updates.length + delegate.reads.length, 0);
});

test('invalid or mismatched stored rows are failures, never absence', async () => {
  const { delegate, store } = fixture();
  for (const patch of [
    { issuedAt: new Date(NaN) },
    { issuedAt: '2026-11-23T12:30:10.123Z' },
    { disabledAt: new Date(-1) },
    { disabledAt: undefined },
    { expiresAt: new Date(at + ORDER_VIEW_LINK_SECONDS * 1000 + 1) },
    { orderToken: 'wrong-order' },
    { ownerIdAtIssue: 42 },
    { formatVersion: 2 },
  ]) {
    delegate.rows.set('local-order', { ...dbRow(), ...patch } as OrderViewingStoredRow);
    await assert.rejects(store.read('local-order'), /storage is unavailable/u);
  }
});

test('only zero or one affected row is accepted', async () => {
  for (const count of [-1, 0.5, 2, NaN, undefined, '1']) {
    const delegate = new MemoryDelegate();
    delegate.createMany = async () => ({ count }) as { count: number };
    delegate.updateMany = async () => ({ count }) as { count: number };
    const store = createOrderViewingStore(delegate);
    await assert.rejects(store.compareAndSwap(null, record()), /storage is unavailable/u);
    await assert.rejects(store.compareAndSwap(record(), record()), /storage is unavailable/u);
  }
});

test('delegate failures expose no raw storage or customer details', async () => {
  const delegate = new MemoryDelegate();
  const broken = async (): Promise<never> => {
    throw new Error('private database endpoint: customer@example.test');
  };
  delegate.findUnique = broken;
  delegate.createMany = broken;
  delegate.updateMany = broken;
  const store = createOrderViewingStore(delegate);
  for (const operation of [
    () => store.read('local-order'),
    () => store.compareAndSwap(null, record()),
    () => store.compareAndSwap(record(), record()),
  ])
    await assert.rejects(operation(), {
      name: 'Error',
      message: 'Order viewing storage is unavailable.',
    });
});
