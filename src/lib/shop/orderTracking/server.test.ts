import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import type { NextResponse } from 'next/server';
import { createTrackingHandlers } from './server';
import { createTrackingChallenges } from './challenges';
import { CHECKOUT_BROWSER_COOKIE, TRACKING_ACCESS_COOKIE, TRACKING_PENDING_COOKIE } from './access';
import type { TrackingOrder, TrackingScope } from './types';

function fixture(t: TestContext) {
  const previous = process.env.SESSION_SECRET;
  process.env.SESSION_SECRET = 'offline-order-tracking-route-secret-at-least-32-bytes';
  t.after(() => {
    if (previous === undefined) delete process.env.SESSION_SECRET;
    else process.env.SESSION_SECRET = previous;
  });
  t.mock.method(globalThis, 'fetch', async () =>
    assert.fail('No live network is allowed in tracking route checks'),
  );
  const jar = new Map<string, string>();
  let viewer: string | null = null;
  let active = false;
  let challengeScope = '';
  let afterRead: (() => void) | undefined;
  const calls = { reads: 0, sends: 0, consumes: 0, signs: 0, scopes: [] as TrackingScope[] };
  const first: TrackingOrder = {
    orderToken: 'token-1',
    reference: 'ORD-1',
    createdAt: '2026-10-01T00:00:00.000Z',
    displayDate: '2026-10-01T00:00:00.000Z',
    dateLabel: 'Paid',
    status: 'Payment received',
    needsReview: false,
    refunded: false,
    paidAmount: 'US$35.00',
    expectedAmount: null,
    shippingAmount: null,
    receiptAvailable: true,
    detailsAvailable: false,
    detailsSource: 'unavailable',
    lines: [],
    customerName: 'Saved buyer',
    updatedAt: '2026-10-02T00:00:00.000Z',
    paymentReceived: true,
    orderReceived: false,
    postPurchaseStage: null,
    fulfillmentCheckedAt: null,
    fulfillmentOnHold: false,
    milestones: [],
    packages: [],
  };
  const second = { ...first, orderToken: 'token-2', reference: 'ORD-2' };
  function orders(scope: TrackingScope) {
    if (scope.kind === 'account')
      return scope.userId === 'account-a' ? [first] : scope.userId === 'account-b' ? [second] : [];
    return scope.email === 'buyer@example.test' && (!scope.reference || scope.reference === 'ORD-1')
      ? [first]
      : [];
  }
  function read(scope: TrackingScope) {
    calls.reads++;
    calls.scopes.push(scope);
    afterRead?.();
    return orders(scope);
  }
  const challenges = createTrackingChallenges({
    reserve: async (_email, scope) => {
      active = true;
      challengeScope = scope!;
      return {
        otp: '123456',
        expiresAt: new Date(Date.now() + 60000),
        cooldown: 60,
        hasActiveChallenge: true,
      };
    },
    consume: async (_email, code, scope) => {
      calls.consumes++;
      if (!active || code !== '123456' || scope !== challengeScope) return 'invalid';
      active = false;
      return 'verified';
    },
    send: async () => {
      calls.sends++;
    },
  });
  const api = createTrackingHandlers({
    session: async () => ({
      isAuthenticated: Boolean(viewer),
      user_id: viewer,
      expiresAt: Date.now() + 60000,
    }),
    store: async () => ({ get: (name) => (jar.has(name) ? { value: jar.get(name)! } : undefined) }),
    challenges,
    allow: () => true,
    reader: {
      list: async (scope) => ({ orders: read(scope), nextCursor: null }),
      detail: async (scope, token) =>
        read(scope).find((order) => order.orderToken === token) ?? null,
      receipt: async (scope, token) =>
        read(scope).some((order) => order.orderToken === token)
          ? {
              orderToken: token,
              receiptLink: 'https://payment-receipts.codexchristi.shop/paypal/private.pdf',
              receiptFile: 'private',
            }
          : null,
    },
    signReceipt: async () => {
      calls.signs++;
      return 'https://receipt-storage.example.test/private.pdf?signed=fixture';
    },
  });
  const req = (path = '', method = 'GET', body?: unknown, origin = 'http://localhost:3001') =>
    new Request(`http://localhost:3001/next-api/shop/order-tracking${path}`, {
      method,
      headers: { origin, 'content-type': 'application/json', 'x-forwarded-proto': 'http' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  function apply(response: NextResponse) {
    for (const cookie of response.cookies.getAll()) {
      if (cookie.maxAge === 0) jar.delete(cookie.name);
      else jar.set(cookie.name, cookie.value);
    }
  }
  async function verify(reference: string | null = 'ORD-1') {
    const response = await api.requestTracking(
      req('/request', 'POST', { email: 'buyer@example.test', reference }),
    );
    assert.equal(response.status, 200);
    apply(response);
    const verified = await api.verifyTracking(req('/verify', 'POST', { code: '123456' }));
    assert.equal(verified.status, 200);
    apply(verified);
    return verified;
  }
  return {
    api,
    req,
    apply,
    verify,
    jar,
    calls,
    setViewer: (value: string | null) => {
      viewer = value;
    },
    afterRead: (value: () => void) => {
      afterRead = value;
    },
  };
}

test('tracking route discloses no purchases before verification and rejects foreign mutations', async (t) => {
  const f = fixture(t);
  const response = await f.api.listTracking(f.req());
  assert.deepEqual(await response.json(), {
    ok: true,
    access: 'none',
    viewerKey: 'anonymous',
    expiresAt: null,
    email: null,
    orders: [],
    nextCursor: null,
  });
  assert.equal(f.calls.reads, 0);
  for (const mutation of [f.api.requestTracking, f.api.verifyTracking]) {
    const denied = await mutation(
      f.req(
        '/request',
        'POST',
        { email: 'buyer@example.test', code: '123456' },
        'https://foreign.example.test',
      ),
    );
    assert.equal(denied.status, 403);
  }
  assert.equal(
    (await f.api.clearTracking(f.req('', 'DELETE', undefined, 'https://foreign.example.test')))
      .status,
    403,
  );
  assert.equal(f.calls.reads + f.calls.sends + f.calls.consumes, 0);
});

test('request/verify/list/detail/receipt wiring uses a bounded read-only grant with private cookies', async (t) => {
  const f = fixture(t);
  const started = await f.api.requestTracking(
    f.req('/request', 'POST', { email: 'buyer@example.test', reference: 'ORD-1' }),
  );
  assert.equal(started.status, 200);
  assert.equal(f.calls.reads, 0);
  assert.equal(f.calls.sends, 1);
  assert.doesNotMatch(
    JSON.stringify(await started.json()),
    /orders|receipt|customerName|capture|orderToken/,
  );
  const cookie = started.cookies.get(TRACKING_PENDING_COOKIE)!;
  assert.equal(cookie.httpOnly, true);
  assert.equal(cookie.sameSite, 'lax');
  assert.equal(cookie.path, '/');
  f.apply(started);
  assert.equal(
    (await f.api.verifyTracking(f.req('/verify', 'POST', { code: '000000' }))).status,
    400,
  );
  assert.equal(f.calls.reads, 0);
  const verified = await f.api.verifyTracking(
    f.req('/verify', 'POST', { code: '123456', reference: null, email: 'other@example.test' }),
  );
  assert.equal(verified.status, 200);
  f.apply(verified);
  assert.equal(verified.cookies.get(TRACKING_ACCESS_COOKIE)?.maxAge, 1800);
  const payload = await verified.json();
  assert.equal(payload.access, 'email');
  assert.equal(payload.orders.length, 1);
  assert.ok(payload.expiresAt > Date.now());
  assert.equal(f.calls.scopes.at(-1)?.kind, 'email');
  assert.deepEqual(f.calls.scopes.at(-1), {
    kind: 'email',
    email: 'buyer@example.test',
    reference: 'ORD-1',
  });
  for (const response of [verified, await f.api.listTracking(f.req())]) {
    assert.match(response.headers.get('cache-control')!, /private, no-store/);
    assert.equal(response.headers.get('vary'), 'Cookie');
  }
  const context = { params: Promise.resolve({ orderToken: 'token-1' }) };
  const detail = await f.api.detailTracking(f.req('/token-1'), context);
  assert.equal(detail.status, 200);
  assert.equal((await detail.json()).order.orderToken, 'token-1');
  const receipt = await f.api.receiptTracking(f.req('/token-1/receipt'), context);
  assert.equal(receipt.status, 307);
  assert.equal(f.calls.signs, 1);
  assert.match(receipt.headers.get('location')!, /^https:\/\/receipt-storage\.example\.test/);
  assert.equal(f.calls.sends, 1, 'GETs never send codes');
  assert.equal(f.calls.consumes, 2, 'GETs never consume verification codes');
});

test('missing-reference verification grants full paid email history rather than one-order access', async (t) => {
  const f = fixture(t);
  await f.verify(null);
  assert.deepEqual(f.calls.scopes.at(-1), {
    kind: 'email',
    email: 'buyer@example.test',
    reference: null,
  });
  f.jar.delete(CHECKOUT_BROWSER_COOKIE);
  const reads = f.calls.reads;
  assert.equal((await (await f.api.listTracking(f.req())).json()).access, 'none');
  assert.equal(f.calls.reads, reads, 'missing logout nonce rejects access before reading');
});

test('account override applies equally to list, details and receipts and stale guest access does not follow a switch', async (t) => {
  const f = fixture(t);
  f.setViewer('account-a');
  await f.verify();
  const access = await f.api.listTracking(f.req('?access=account'));
  assert.equal((await access.json()).access, 'account');
  const context = { params: Promise.resolve({ orderToken: 'token-1' }) };
  assert.equal((await f.api.detailTracking(f.req('/token-1?access=account'), context)).status, 200);
  assert.equal(
    (await f.api.receiptTracking(f.req('/token-1/receipt?access=account'), context)).status,
    307,
  );
  assert.deepEqual(f.calls.scopes.at(-1), { kind: 'account', userId: 'account-a' });
  f.setViewer('account-b');
  const switched = await (await f.api.listTracking(f.req())).json();
  assert.equal(switched.access, 'account');
  assert.equal(switched.orders[0].orderToken, 'token-2');
  assert.equal((await f.api.detailTracking(f.req('/token-1'), context)).status, 404);
});

test('an account change during a read fences the response; clear removes tracking access only', async (t) => {
  const f = fixture(t);
  f.setViewer('account-a');
  f.afterRead(() => f.setViewer('account-b'));
  assert.equal((await f.api.listTracking(f.req('?access=account'))).status, 403);
  const clear = await f.api.clearTracking(f.req('', 'DELETE'));
  assert.equal(clear.status, 200);
  assert.deepEqual(
    clear.cookies
      .getAll()
      .map((cookie) => cookie.name)
      .sort(),
    [TRACKING_ACCESS_COOKIE, TRACKING_PENDING_COOKIE].sort(),
  );
  assert.ok(clear.cookies.getAll().every((cookie) => cookie.maxAge === 0));
});
