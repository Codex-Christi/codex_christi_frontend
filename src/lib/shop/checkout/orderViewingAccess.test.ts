import assert from 'node:assert/strict';
import test from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import { decryptServerText, encryptServerText } from '@/lib/crypto/serverAesGcm';
import {
  createOrderViewingAccess,
  ORDER_VIEW_BROWSER_SECONDS,
  ORDER_VIEW_LINK_SECONDS,
  type OrderViewingRecord,
  type OrderViewingStore,
} from './orderViewingAccess';

const start = Date.UTC(2026, 10, 22, 12);
const day = 24 * 60 * 60 * 1000;
const keys = {
  first: 'first-offline-viewing-key-with-at-least-32-bytes',
  next: 'next-offline-viewing-key-with-at-least-32-bytes',
};
const order = {
  orderToken: 'local-order-reference',
  userId: null as string | null,
  capturePayload: {
    id: 'private-paypal-capture-reference',
    status: 'COMPLETED',
    amount: { value: '25.00', currency_code: 'USD' },
    final_capture: true,
  } as unknown,
};

/** Only this test store implements persistence; it never opens a connection. */
class MemoryViewingStore implements OrderViewingStore {
  rows = new Map<string, OrderViewingRecord>();
  reads = 0;
  writes = 0;
  failRead = false;
  failWrite = false;

  async read(orderToken: string) {
    this.reads++;
    if (this.failRead) throw new Error('private storage failure: customer@example.test');
    return structuredClone(this.rows.get(orderToken) ?? null);
  }

  async compareAndSwap(expected: OrderViewingRecord | null, next: OrderViewingRecord) {
    if (this.failWrite) throw new Error('private storage failure: customer@example.test');
    const current = this.rows.get(next.orderToken) ?? null;
    // Compare the entire snapshot so a concurrent disabling cannot be overwritten.
    if (!isDeepStrictEqual(current, expected)) return false;
    this.rows.set(next.orderToken, structuredClone(next));
    this.writes++;
    return true;
  }

  current() {
    const row = this.rows.get(order.orderToken);
    assert.ok(row);
    return structuredClone(row);
  }
}

function fixture() {
  const store = new MemoryViewingStore();
  let time = start;
  const access = createOrderViewingAccess({
    store,
    activeKeyId: 'first',
    keys,
    now: () => time,
  });
  return { store, access, now: () => time, at: (next: number) => (time = next) };
}

function decode(token: string, purpose = 'order-view') {
  const [format, keyId, ...encrypted] = token.split('.');
  assert.equal(format, 'ov1');
  assert.ok(keyId === 'first' || keyId === 'next');
  return JSON.parse(
    decryptServerText(encrypted.join('.'), {
      secret: keys[keyId],
      purpose: `checkout/${purpose}`,
    }),
  ) as Record<string, unknown>;
}

function encode(payload: unknown, purpose = 'order-view', keyId: keyof typeof keys = 'first') {
  return `ov1.${keyId}.${encryptServerText(JSON.stringify(payload), {
    secret: keys[keyId],
    purpose: `checkout/${purpose}`,
  })}`;
}

async function issue(f: ReturnType<typeof fixture>, input = order) {
  const token = await f.access.issue(input);
  assert.ok(token);
  return token;
}

test('viewing links keep only protected order-access fields and expire after exactly 90 days', async () => {
  const f = fixture();
  const token = await issue(f);
  const payload = decode(token);
  assert.deepEqual(Object.keys(payload).sort(), [
    'expiresAt',
    'formatVersion',
    'generationId',
    'issuedAt',
    'keyId',
    'orderToken',
    'purpose',
  ]);
  assert.equal(payload.purpose, 'order-view');
  assert.equal(payload.orderToken, order.orderToken);
  assert.equal(payload.formatVersion, 1);
  assert.equal(payload.keyId, 'first');
  assert.equal(payload.issuedAt, start);
  assert.equal(payload.expiresAt, start + 90 * day);
  assert.equal(ORDER_VIEW_LINK_SECONDS, 90 * 24 * 60 * 60);
  const generation = payload.generationId as string;
  assert.equal(Buffer.from(generation, 'base64url').byteLength, 32);
  assert.equal(Buffer.from(generation, 'base64url').toString('base64url'), generation);
  assert.ok(!token.includes(order.orderToken));
  assert.ok(!JSON.stringify(payload).includes('private-paypal-capture-reference'));
  assert.equal(await f.access.validateLink(order, token), true);
});

test('issuance requires complete saved capture evidence and never writes for unpaid input', async () => {
  for (const capturePayload of [
    null,
    {},
    { status: 'COMPLETED' },
    {
      id: 'authorization-only',
      status: 'AUTHORIZED',
      amount: { value: '25', currency_code: 'USD' },
    },
    { id: 'pending', status: 'PENDING', amount: { value: '25', currency_code: 'USD' } },
    { ...(order.capturePayload as object), final_capture: false },
  ]) {
    const f = fixture();
    assert.equal(await f.access.issue({ ...order, capturePayload }), null);
    assert.equal(f.store.writes, 0);
  }
});

test('delivery retries reuse the current generation and fixed dates without another write', async () => {
  const f = fixture();
  const first = await issue(f);
  const saved = f.store.current();
  f.at(start + 5 * day);
  const retry = await issue(f);
  assert.deepEqual(decode(retry), decode(first));
  assert.deepEqual(f.store.current(), saved);
  assert.equal(f.store.writes, 1);
});

test('link and browser reads always check storage and never change saved state', async () => {
  const f = fixture();
  const token = await issue(f);
  const browser = await f.access.redeemLink(order, token, null);
  assert.ok(browser);
  const saved = f.store.current();
  const reads = f.store.reads;
  for (let i = 0; i < 3; i++) {
    assert.equal(await f.access.validateLink(order, token), true);
    assert.equal(await f.access.validateBrowserAccess(order, browser, null), true);
  }
  assert.ok(f.store.reads >= reads + 6);
  assert.equal(f.store.writes, 1);
  assert.deepEqual(f.store.current(), saved);
});

test('link access starts at issuance and ends exactly at its fixed expiry', async () => {
  const f = fixture();
  const token = await issue(f);
  f.at(start - 1);
  assert.equal(await f.access.validateLink(order, token), false);
  f.at(start + 90 * day - 1);
  assert.equal(await f.access.validateLink(order, token), true);
  f.at(start + 90 * day);
  assert.equal(await f.access.validateLink(order, token), false);
  assert.equal(await f.access.redeemLink(order, token, null), null);
  assert.equal(await f.access.issue(order), null);
});

test('expired access needs explicit verified replacement rather than a delivery retry', async () => {
  const f = fixture();
  const old = await issue(f);
  const generation = f.store.current().generationId;
  f.at(start + 91 * day);
  assert.equal(await f.access.issue(order), null);
  const renewed = await f.access.replaceAfterVerification(order, generation);
  assert.ok(renewed);
  assert.equal(decode(renewed).issuedAt, start + 91 * day);
  assert.equal(decode(renewed).expiresAt, start + 181 * day);
  assert.equal(await f.access.validateLink(order, old), false);
  assert.equal(await f.access.validateLink(order, renewed), true);
});

test('browser access lasts at most 30 days and checks do not extend it', async () => {
  const f = fixture();
  const link = await issue(f);
  const browser = await f.access.redeemLink(order, link, null);
  assert.ok(browser);
  const payload = decode(browser, 'order-view-browser');
  assert.equal(ORDER_VIEW_BROWSER_SECONDS, 30 * 24 * 60 * 60);
  assert.equal(payload.purpose, 'order-view-browser');
  assert.equal(payload.browserIssuedAt, start);
  assert.equal(payload.browserExpiresAt, start + 30 * day);
  f.at(start + 30 * day - 1);
  assert.equal(await f.access.validateBrowserAccess(order, browser, null), true);
  f.at(start + 30 * day);
  assert.equal(await f.access.validateBrowserAccess(order, browser, null), false);
  assert.equal(await f.access.validateLink(order, link), true);
  assert.equal(f.store.writes, 1);
});

test('late redemption cannot extend browser access beyond the emailed link expiry', async () => {
  const f = fixture();
  const link = await issue(f);
  f.at(start + 89 * day);
  const browser = await f.access.redeemLink(order, link, null);
  assert.ok(browser);
  assert.equal(decode(browser, 'order-view-browser').browserExpiresAt, start + 90 * day);
  f.at(start + 90 * day - 1);
  assert.equal(await f.access.validateBrowserAccess(order, browser, null), true);
  f.at(start + 90 * day);
  assert.equal(await f.access.validateBrowserAccess(order, browser, null), false);
});

test('a storage read crossing expiry cannot approve an expired link or browser', async () => {
  for (const browserCheck of [false, true]) {
    const f = fixture();
    const link = await issue(f);
    const browser = await f.access.redeemLink(order, link, null);
    assert.ok(browser);
    const expiry = start + (browserCheck ? 30 : 90) * day;
    const read = f.store.read.bind(f.store);
    f.store.read = async (orderToken) => {
      const row = await read(orderToken);
      f.at(expiry);
      return row;
    };
    f.at(expiry - 1);
    assert.equal(
      browserCheck
        ? await f.access.validateBrowserAccess(order, browser, null)
        : await f.access.validateLink(order, link),
      false,
    );
  }
});

test('browser access stays with its exact viewer, including a guest becoming signed in', async () => {
  const f = fixture();
  const link = await issue(f);
  const guest = await f.access.redeemLink(order, link, null);
  const alice = await f.access.redeemLink(order, link, 'alice');
  assert.ok(guest && alice);
  assert.equal(await f.access.validateBrowserAccess(order, guest, null), true);
  assert.equal(await f.access.validateBrowserAccess(order, guest, 'alice'), false);
  assert.equal(await f.access.validateBrowserAccess(order, alice, 'alice'), true);
  assert.equal(await f.access.validateBrowserAccess(order, alice, 'bob'), false);
  assert.equal(await f.access.validateBrowserAccess(order, alice, null), false);
});

test('an owner change invalidates earlier links and browsers until verified replacement', async () => {
  const f = fixture();
  const original = { ...order, userId: 'original-owner' };
  const link = await issue(f, original);
  const browser = await f.access.redeemLink(original, link, 'viewer');
  assert.ok(browser);
  const claimed = { ...order, userId: 'new-owner' };
  assert.equal(await f.access.validateLink(claimed, link), false);
  assert.equal(await f.access.validateBrowserAccess(claimed, browser, 'viewer'), false);
  assert.equal(await f.access.issue(claimed), null);
  const replacement = await f.access.replaceAfterVerification(
    claimed,
    f.store.current().generationId,
  );
  assert.ok(replacement);
  assert.equal(await f.access.validateLink(claimed, replacement), true);
});

test('replacement invalidates the old link and every browser derived from it', async () => {
  const f = fixture();
  const old = await issue(f);
  const guest = await f.access.redeemLink(order, old, null);
  const account = await f.access.redeemLink(order, old, 'account');
  assert.ok(guest && account);
  const generation = f.store.current().generationId;
  f.at(start + day);
  const replacement = await f.access.replaceAfterVerification(order, generation);
  assert.ok(replacement);
  assert.notEqual(f.store.current().generationId, generation);
  assert.equal(await f.access.validateLink(order, old), false);
  assert.equal(await f.access.redeemLink(order, old, null), null);
  assert.equal(await f.access.validateBrowserAccess(order, guest, null), false);
  assert.equal(await f.access.validateBrowserAccess(order, account, 'account'), false);
  assert.equal(await f.access.validateLink(order, replacement), true);
});

test('disabling stops both forms of access and retries cannot silently enable them again', async () => {
  const f = fixture();
  const link = await issue(f);
  const browser = await f.access.redeemLink(order, link, null);
  assert.ok(browser);
  const generation = f.store.current().generationId;
  f.at(start + day);
  assert.equal(await f.access.disableAfterVerification(order, generation), true);
  const writes = f.store.writes;
  assert.equal(await f.access.disableAfterVerification(order, generation), true);
  assert.equal(f.store.writes, writes);
  assert.equal(await f.access.validateLink(order, link), false);
  assert.equal(await f.access.validateBrowserAccess(order, browser, null), false);
  assert.equal(await f.access.issue(order), null);
  const renewed = await f.access.replaceAfterVerification(order, generation);
  assert.ok(renewed);
  assert.equal(await f.access.validateLink(order, renewed), true);
});

test('parallel first issuance shares one stored generation', async () => {
  const f = fixture();
  const issued = await Promise.all(Array.from({ length: 4 }, () => f.access.issue(order)));
  assert.ok(issued.every((value) => typeof value === 'string'));
  assert.equal(new Set(issued.map((value) => decode(value!).generationId)).size, 1);
  assert.equal(f.store.writes, 1);
});

test('parallel verified replacements have only one winner for the expected generation', async () => {
  const f = fixture();
  const old = await issue(f);
  const generation = f.store.current().generationId;
  const replaced = await Promise.all(
    Array.from({ length: 4 }, () => f.access.replaceAfterVerification(order, generation)),
  );
  const winner = replaced.filter((value): value is string => value !== null);
  assert.equal(winner.length, 1);
  assert.equal(await f.access.validateLink(order, winner[0]), true);
  assert.equal(await f.access.validateLink(order, old), false);
  assert.equal(f.store.writes, 2);
});

test('a stale replacement cannot overwrite a concurrent disabling of the same generation', async () => {
  const f = fixture();
  const old = await issue(f);
  const generation = f.store.current().generationId;
  const [disabled, replacement] = await Promise.all([
    f.access.disableAfterVerification(order, generation),
    f.access.replaceAfterVerification(order, generation),
  ]);
  assert.equal(disabled, true);
  assert.equal(replacement, null);
  assert.equal(await f.access.validateLink(order, old), false);
});

test('missing, malformed, altered and wrong-order links never grant access', async () => {
  const f = fixture();
  const link = await issue(f);
  for (const value of [undefined, null, 12, {}, '', 'ov1', 'x'.repeat(5000), `${link}x`]) {
    assert.equal(await f.access.validateLink(order, value), false);
    assert.equal(await f.access.redeemLink(order, value, null), null);
  }
  assert.equal(await f.access.validateLink({ ...order, orderToken: 'another-order' }, link), false);
  assert.equal(
    await f.access.redeemLink({ ...order, orderToken: 'another-order' }, link, null),
    null,
  );
});

test('link, browser and legacy grant purposes are not interchangeable', async () => {
  const f = fixture();
  const link = await issue(f);
  const browser = await f.access.redeemLink(order, link, null);
  assert.ok(browser);
  assert.equal(await f.access.validateLink(order, browser), false);
  assert.equal(await f.access.validateBrowserAccess(order, link, null), false);
  assert.equal(await f.access.validateLink(order, encode(decode(link), 'access')), false);
  assert.equal(
    await f.access.validateLink(order, encode({ ...decode(link), purpose: 'payment' })),
    false,
  );
});

test('protected payloads still need valid dates, generation, format, purpose and key identity', async () => {
  const f = fixture();
  const link = await issue(f);
  const payload = decode(link);
  for (const patch of [
    { purpose: 'payment' },
    { formatVersion: 2 },
    { keyId: 'next' },
    { orderToken: 'another-order' },
    { generationId: 'short' },
    { generationId: 'A'.repeat(42) + 'B' },
    { issuedAt: start + 1 },
    { issuedAt: '2026-11-22T12:00:00Z' },
    { issuedAt: -1 },
    { issuedAt: start + 0.5 },
    { expiresAt: start + 91 * day },
    { expiresAt: start + 90 * day - 1 },
    { expiresAt: null },
  ]) {
    assert.equal(await f.access.validateLink(order, encode({ ...payload, ...patch })), false);
  }
  for (const payload of [null, [], 'order', { purpose: 'order-view' }])
    assert.equal(await f.access.validateLink(order, encode(payload)), false);
});

test('malformed stored records deny links, browsers and implicit issuance', async () => {
  const f = fixture();
  const link = await issue(f);
  const browser = await f.access.redeemLink(order, link, null);
  assert.ok(browser);
  const saved = f.store.current();
  for (const patch of [
    { orderToken: 'another-order' },
    { ownerIdAtIssue: 12 },
    { generationId: 'short' },
    { formatVersion: 2 },
    { keyId: 'missing' },
    { issuedAt: start + 1 },
    { issuedAt: start + 0.5 },
    { expiresAt: start + 91 * day },
    { expiresAt: 'never' },
    { disabledAt: 0 },
    { disabledAt: undefined },
  ]) {
    f.store.rows.set(order.orderToken, { ...saved, ...patch } as OrderViewingRecord);
    assert.equal(await f.access.validateLink(order, link), false);
    assert.equal(await f.access.validateBrowserAccess(order, browser, null), false);
    assert.equal(await f.access.issue(order), null);
  }
});

test('browser payloads cannot change viewer, owner, duration or issuance dates', async () => {
  const f = fixture();
  const link = await issue(f);
  const browser = await f.access.redeemLink(order, link, 'viewer');
  assert.ok(browser);
  const payload = decode(browser, 'order-view-browser');
  for (const patch of [
    { viewerId: 'another-viewer' },
    { ownerId: 'another-owner' },
    { browserIssuedAt: start + 1 },
    { browserIssuedAt: start - 1 },
    { browserExpiresAt: start + 31 * day },
    { browserExpiresAt: start + 91 * day },
    { browserExpiresAt: 'never' },
    { browserExpiresAt: null },
  ])
    assert.equal(
      await f.access.validateBrowserAccess(
        order,
        encode({ ...payload, ...patch }, 'order-view-browser'),
        'viewer',
      ),
      false,
    );
});

test('key rotation accepts an allowed old key without extending access and retires it explicitly', async () => {
  const f = fixture();
  const old = await issue(f);
  const generation = f.store.current().generationId;
  const rotated = createOrderViewingAccess({
    store: f.store,
    activeKeyId: 'next',
    keys,
    now: f.now,
  });
  assert.equal(await rotated.validateLink(order, old), true);
  const retry = await rotated.issue(order);
  assert.ok(retry);
  assert.deepEqual(decode(retry), decode(old));
  const replacement = await rotated.replaceAfterVerification(order, generation);
  assert.ok(replacement);
  assert.equal(decode(replacement).keyId, 'next');
  const retired = createOrderViewingAccess({
    store: f.store,
    activeKeyId: 'next',
    keys: { next: keys.next },
    now: f.now,
  });
  assert.equal(await retired.validateLink(order, old), false);
  assert.equal(await retired.validateLink(order, replacement), true);
  assert.equal(
    await retired.validateLink(order, replacement.replace('ov1.next.', 'ov1.unknown.')),
    false,
  );
});

test('a removed signing key requires verified replacement rather than silently reissuing the old link', async () => {
  const f = fixture();
  const old = await issue(f);
  const generation = f.store.current().generationId;
  const retired = createOrderViewingAccess({
    store: f.store,
    activeKeyId: 'next',
    keys: { next: keys.next },
    now: f.now,
  });
  assert.equal(await retired.validateLink(order, old), false);
  assert.equal(await retired.issue(order), null);
  const replacement = await retired.replaceAfterVerification(order, generation);
  assert.ok(replacement);
  assert.equal(await retired.validateLink(order, replacement), true);
});

test('a signature alone cannot restore access when the current storage record is missing', async () => {
  const f = fixture();
  const link = await issue(f);
  const browser = await f.access.redeemLink(order, link, null);
  assert.ok(browser);
  f.store.rows.clear();
  assert.equal(await f.access.validateLink(order, link), false);
  assert.equal(await f.access.validateBrowserAccess(order, browser, null), false);
});

test('storage read and write failures deny access without returning private errors', async () => {
  const f = fixture();
  const link = await issue(f);
  const browser = await f.access.redeemLink(order, link, null);
  assert.ok(browser);
  const generation = f.store.current().generationId;
  f.store.failRead = true;
  assert.equal(await f.access.validateLink(order, link), false);
  assert.equal(await f.access.validateBrowserAccess(order, browser, null), false);
  assert.equal(await f.access.redeemLink(order, link, null), null);
  assert.equal(await f.access.issue(order), null);
  assert.equal(await f.access.replaceAfterVerification(order, generation), null);
  assert.equal(await f.access.disableAfterVerification(order, generation), false);
  f.store.failRead = false;
  f.store.failWrite = true;
  assert.equal(await f.access.replaceAfterVerification(order, generation), null);
  assert.equal(await f.access.disableAfterVerification(order, generation), false);
  f.store.rows.clear();
  assert.equal(await f.access.issue(order), null);
});
