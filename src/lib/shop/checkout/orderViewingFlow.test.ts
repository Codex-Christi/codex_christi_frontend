import assert from 'node:assert/strict';
import test from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import {
  createOrderViewingAccess,
  type OrderViewingOrder,
  type OrderViewingRecord,
  type OrderViewingStore,
} from './orderViewingAccess';
import { createOrderViewingFlow, type OrderViewingVerification } from './orderViewingFlow';

const origin = 'https://shop.example.test';
const start = Date.UTC(2026, 10, 23, 12);
const day = 86_400_000;
const paidOrder: OrderViewingOrder = {
  orderToken: 'local-order-reference',
  userId: null,
  capturePayload: {
    id: 'private-capture-reference',
    status: 'COMPLETED',
    amount: { value: '25.00', currency_code: 'USD' },
    final_capture: true,
  },
};

/** In-memory access records only; these tests never open a database or create orders. */
class MemoryStore implements OrderViewingStore {
  rows = new Map<string, OrderViewingRecord>();
  reads = 0;
  writes = 0;
  failRead = false;

  async read(orderToken: string) {
    this.reads++;
    if (this.failRead) throw new Error('private storage failure for customer@example.test');
    return structuredClone(this.rows.get(orderToken) ?? null);
  }

  async compareAndSwap(expected: OrderViewingRecord | null, next: OrderViewingRecord) {
    if (!isDeepStrictEqual(this.rows.get(next.orderToken) ?? null, expected)) return false;
    this.rows.set(next.orderToken, structuredClone(next));
    this.writes++;
    return true;
  }

  generation() {
    const row = this.rows.get(paidOrder.orderToken);
    assert.ok(row);
    return row.generationId;
  }
}

function fixture(site = origin) {
  const store = new MemoryStore();
  let time = start;
  let viewerId: string | null = null;
  let row: OrderViewingOrder | null = structuredClone(paidOrder);
  let failure: 'viewer' | 'order' | 'verification' | null = null;
  let proofOverride: Partial<OrderViewingVerification> | null | undefined;
  const usedCodes = new Set<string>();
  const calls = { viewer: 0, order: 0, verification: 0, reader: 0 };
  const access = createOrderViewingAccess({
    store,
    activeKeyId: 'offline',
    keys: { offline: 'offline-viewing-flow-key-with-at-least-32-bytes' },
    now: () => time,
  });
  const dependencies = {
    origin: site,
    access,
    now: () => time,
    readViewer: async () => {
      calls.viewer++;
      if (failure === 'viewer') throw new Error('private viewer failure: customer@example.test');
      return viewerId;
    },
    readOrder: async (orderToken: string) => {
      calls.order++;
      if (failure === 'order') throw new Error('private order failure: customer@example.test');
      return row?.orderToken === orderToken ? structuredClone(row) : null;
    },
    consumeRenewalVerification: async ({
      order,
      viewerId,
      code,
    }: {
      order: OrderViewingOrder;
      viewerId: string | null;
      code: string;
    }) => {
      calls.verification++;
      if (failure === 'verification')
        throw new Error('private code failure: customer@example.test');
      if (code !== '654321' || usedCodes.has(code) || proofOverride === null) return null;
      usedCodes.add(code);
      return {
        orderToken: order.orderToken,
        ownerId: order.userId,
        viewerId,
        generationId: store.generation(),
        ...proofOverride,
      };
    },
  };
  const flow = createOrderViewingFlow(dependencies);
  return {
    store,
    access,
    flow,
    calls,
    dependencies,
    at: (next: number) => (time = next),
    viewer: (next: string | null) => (viewerId = next),
    order: (next: OrderViewingOrder | null) => (row = next),
    fail: (next: typeof failure) => (failure = next),
    proof: (next: typeof proofOverride) => (proofOverride = next),
    async link() {
      const token = await access.issue(paidOrder);
      assert.ok(token);
      return token;
    },
    reader: async () => {
      calls.reader++;
      return Response.json({ status: 'Payment received' });
    },
  };
}

function post(
  body: unknown,
  options: {
    site?: string;
    url?: string;
    method?: string;
    headers?: Record<string, string | null>;
    raw?: string;
  } = {},
) {
  const site = options.site ?? origin;
  const headers = new Headers({ origin: site, 'content-type': 'application/json' });
  for (const [name, value] of Object.entries(options.headers ?? {}))
    if (value === null) headers.delete(name);
    else headers.set(name, value);
  const method = options.method ?? 'POST';
  return new Request(options.url ?? `${site}/api/shop/checkout/view/open`, {
    method,
    headers,
    ...(method === 'GET' || method === 'HEAD' ? {} : { body: options.raw ?? JSON.stringify(body) }),
  });
}

function readRequest(cookie?: string, url = `${origin}/api/shop/orders/status`) {
  return new Request(url, { headers: cookie ? { cookie } : {} });
}

function privateResponse(response: Response) {
  assert.equal(response.headers.get('cache-control'), 'private, no-store');
  assert.equal(response.headers.get('referrer-policy'), 'no-referrer');
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
}

async function open(f: ReturnType<typeof fixture>, link: string) {
  const response = await f.flow.exchange(
    post({ orderToken: paidOrder.orderToken, credential: link }),
  );
  assert.equal(response.status, 200);
  const name = f.flow.cookieName(paidOrder.orderToken);
  const cookie = response.cookies.get(name);
  assert.ok(cookie?.value);
  return { response, cookie, header: `${name}=${cookie.value}` };
}

test('exchange grants a separate host-only viewing cookie and only a fixed local details URL', async () => {
  const f = fixture();
  const link = await f.link();
  const { response, cookie } = await open(f, link);
  privateResponse(response);
  assert.deepEqual(await response.json(), {
    ok: true,
    redirectTo: `/shop/checkout/confirmation/${paidOrder.orderToken}?view=details`,
  });
  assert.ok(cookie.name.startsWith('__Host-order-view-'));
  assert.equal(cookie.httpOnly, true);
  assert.equal(cookie.secure, true);
  assert.equal(cookie.sameSite, 'lax');
  assert.equal(cookie.path, '/');
  assert.equal(cookie.domain, undefined);
  assert.equal(cookie.maxAge, undefined);
  assert.ok(cookie.expires instanceof Date);
  assert.equal(cookie.expires.getTime(), start + 30 * day);
  assert.equal(f.store.writes, 1);
  assert.equal(f.calls.verification, 0);
});

test('late exchange keeps the cookie within the original 90-day link expiry', async () => {
  const f = fixture();
  const link = await f.link();
  f.at(start + 89 * day);
  const { cookie } = await open(f, link);
  assert.ok(cookie.expires instanceof Date);
  assert.equal(cookie.expires.getTime(), start + 90 * day);
});

test('explicitly configured loopback development uses a distinct non-Secure cookie', async () => {
  const site = 'http://localhost:3001';
  const f = fixture(site);
  const link = await f.link();
  const response = await f.flow.exchange(
    post({ orderToken: paidOrder.orderToken, credential: link }, { site }),
  );
  assert.equal(response.status, 200);
  const cookie = response.cookies.get(f.flow.cookieName(paidOrder.orderToken));
  assert.ok(cookie);
  assert.ok(cookie.name.startsWith('order-view-'));
  assert.equal(cookie.secure, false);
  assert.equal(cookie.httpOnly, true);
});

test('the configured origin must be HTTPS or a loopback development origin', () => {
  const f = fixture();
  for (const site of [
    'http://shop.example.test',
    'ftp://shop.example.test',
    'https://person:secret@shop.example.test',
    `${origin}/another-path`,
    `${origin}?redirect=elsewhere`,
    `${origin}#credential`,
  ])
    assert.throws(() => createOrderViewingFlow({ ...f.dependencies, origin: site }));
});

test('GET and unsupported exchange or renewal methods cause no dependency reads or writes', async () => {
  const f = fixture();
  for (const method of ['GET', 'HEAD', 'OPTIONS', 'PUT', 'DELETE']) {
    for (const handler of [f.flow.exchange, f.flow.renew]) {
      const response = await handler(post({}, { method }));
      assert.equal(response.status, 405);
      assert.equal(response.headers.get('allow'), 'POST');
      assert.equal(response.headers.get('set-cookie'), null);
      privateResponse(response);
    }
  }
  assert.deepEqual(f.calls, { viewer: 0, order: 0, verification: 0, reader: 0 });
  assert.equal(f.store.reads, 0);
  assert.equal(f.store.writes, 0);
});

test('foreign, absent, same-site and forged origins are rejected before reading private data', async () => {
  const f = fixture();
  const rejected: Array<NonNullable<Parameters<typeof post>[1]>> = [
    { headers: { origin: null } },
    { headers: { origin: 'https://foreign.example.test' } },
    { headers: { 'sec-fetch-site': 'cross-site' } },
    { headers: { 'sec-fetch-site': 'same-site' } },
    {
      headers: {
        origin: 'https://foreign.example.test',
        host: 'foreign.example.test',
        'x-forwarded-host': 'foreign.example.test',
      },
    },
    { url: 'https://foreign.example.test/api/shop/checkout/view/open' },
  ];
  for (const options of rejected) {
    const response = await f.flow.exchange(post({}, options));
    assert.equal(response.status, 403);
    assert.deepEqual(await response.json(), { ok: false, code: 'ORDER_VIEW_ORIGIN_REJECTED' });
  }
  assert.deepEqual(f.calls, { viewer: 0, order: 0, verification: 0, reader: 0 });
});

test('forwarding and Host headers cannot override a valid trusted request origin', async () => {
  const f = fixture();
  const link = await f.link();
  const response = await f.flow.exchange(
    post(
      { orderToken: paidOrder.orderToken, credential: link },
      {
        headers: {
          host: 'foreign.example.test',
          'x-forwarded-host': 'foreign.example.test',
          'x-forwarded-proto': 'http',
        },
      },
    ),
  );
  assert.equal(response.status, 200);
  assert.equal(response.cookies.get(f.flow.cookieName(paidOrder.orderToken))?.secure, true);
});

test('credentials in URL queries or fragments and caller redirect targets are rejected', async () => {
  const f = fixture();
  for (const suffix of ['?credential=secret', '#credential=secret']) {
    const response = await f.flow.exchange(post({}, { url: `${origin}/open${suffix}` }));
    assert.equal(response.status, 400);
    assert.equal(response.headers.get('set-cookie'), null);
    assert.ok(!(await response.text()).includes('secret'));
  }
  const response = await f.flow.exchange(
    post({ orderToken: paidOrder.orderToken, credential: 'secret', redirectTo: '//foreign.test' }),
  );
  assert.equal(response.status, 400);
  assert.equal(f.calls.order, 0);
});

test('strict JSON fields and malformed bodies fail before private dependencies', async () => {
  const f = fixture();
  for (const raw of [
    '{',
    'null',
    '[]',
    '"text"',
    '{}',
    '{"orderToken":"../order","credential":"x"}',
  ]) {
    const response = await f.flow.exchange(post({}, { raw }));
    assert.equal(response.status, 400);
    privateResponse(response);
  }
  for (const contentType of ['text/plain', 'multipart/form-data', 'application/json-invalid']) {
    const response = await f.flow.exchange(post({}, { headers: { 'content-type': contentType } }));
    assert.equal(response.status, 415);
  }
  assert.deepEqual(f.calls, { viewer: 0, order: 0, verification: 0, reader: 0 });
});

test('chunked JSON is bounded and cancelled before session or order lookup', async () => {
  const f = fixture();
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('{"padding":"' + 'x'.repeat(4000)));
      controller.enqueue(new TextEncoder().encode('x'.repeat(4000) + '"}'));
    },
    cancel() {
      cancelled = true;
    },
  });
  const response = await f.flow.exchange(
    new Request(`${origin}/open`, {
      method: 'POST',
      headers: { origin, 'content-type': 'application/json' },
      body,
      duplex: 'half',
    } as RequestInit & { duplex: 'half' }),
  );
  assert.equal(response.status, 413);
  assert.equal(cancelled, true);
  assert.equal(f.calls.viewer, 0);
  assert.equal(f.calls.order, 0);
});

test('missing, expired, tampered and wrong-order links share a private denial without cookies', async () => {
  const f = fixture();
  const link = await f.link();
  const denied = async (orderToken: string, credential: string) => {
    const response = await f.flow.exchange(post({ orderToken, credential }));
    assert.equal(response.status, 403);
    assert.equal(response.headers.get('set-cookie'), null);
    privateResponse(response);
    assert.deepEqual(await response.json(), { ok: false, code: 'ORDER_VIEW_ACCESS_REQUIRED' });
  };
  await denied('unknown-order', link);
  await denied(paidOrder.orderToken, `${link}x`);
  f.store.rows.clear();
  await denied(paidOrder.orderToken, link);
  const renewed = await f.link();
  f.at(start + 90 * day);
  await denied(paidOrder.orderToken, renewed);
});

test('authorized status and receipt readers run only after a fresh browser-access check', async () => {
  const f = fixture();
  const { header } = await open(f, await f.link());
  let receiptSigns = 0;
  const request = () => readRequest(header);
  const beforeReads = f.store.reads;
  const status = await f.flow.read(request(), paidOrder.orderToken, f.reader);
  assert.equal(status.status, 200);
  assert.deepEqual(await status.json(), { status: 'Payment received' });
  const receipt = await f.flow.read(request(), paidOrder.orderToken, async () => {
    receiptSigns++;
    return new Response(null, {
      status: 307,
      headers: { location: 'https://download.example.test/short-lived' },
    });
  });
  assert.equal(receipt.status, 307);
  assert.equal(receiptSigns, 1);
  assert.equal(f.calls.reader, 1);
  assert.ok(f.store.reads >= beforeReads + 2);
  assert.equal(f.store.writes, 1);
  assert.equal(status.headers.get('set-cookie'), null);
  assert.equal(receipt.headers.get('set-cookie'), null);
  privateResponse(status);
  privateResponse(receipt);
});

test('missing, duplicated and legacy cookies cannot invoke a protected reader', async () => {
  const f = fixture();
  const { header } = await open(f, await f.link());
  for (const cookie of [
    undefined,
    'checkout-access-legacy=payment-grant',
    `${header}; ${header}`,
    'session=account',
  ]) {
    const response = await f.flow.read(readRequest(cookie), paidOrder.orderToken, f.reader);
    assert.equal(response.status, 403);
    assert.equal(response.headers.get('set-cookie'), null);
  }
  const response = await f.flow.read(readRequest(header), 'another-order', f.reader);
  assert.equal(response.status, 403);
  assert.equal(f.calls.reader, 0);
});

test('read boundaries reject mutation methods and foreign origins without invoking the reader', async () => {
  const f = fixture();
  const { header } = await open(f, await f.link());
  for (const request of [
    post({}, { headers: { cookie: header } }),
    new Request(`${origin}/status`, {
      headers: { cookie: header, origin: 'https://foreign.test' },
    }),
    new Request(`${origin}/status?verifyPayPal=1`, { headers: { cookie: header } }),
  ]) {
    const response = await f.flow.read(request, paidOrder.orderToken, f.reader);
    assert.ok([400, 403, 405].includes(response.status));
  }
  assert.equal(f.calls.reader, 0);
});

test('replacement, disabling and account switching reject old browser access before reads', async () => {
  for (const change of ['replace', 'disable', 'account'] as const) {
    const f = fixture();
    const { header } = await open(f, await f.link());
    if (change === 'replace')
      assert.ok(await f.access.replaceAfterVerification(paidOrder, f.store.generation()));
    else if (change === 'disable')
      assert.equal(await f.access.disableAfterVerification(paidOrder, f.store.generation()), true);
    else f.viewer('another-account');
    const response = await f.flow.read(readRequest(header), paidOrder.orderToken, f.reader);
    assert.equal(response.status, 403);
    assert.equal(f.calls.reader, 0);
  }
});

test('browser expiry denies the receipt reader without changing or refreshing the cookie', async () => {
  const f = fixture();
  const { header } = await open(f, await f.link());
  f.at(start + 30 * day);
  const response = await f.flow.read(readRequest(header), paidOrder.orderToken, f.reader);
  assert.equal(response.status, 403);
  assert.equal(response.headers.get('set-cookie'), null);
  assert.equal(f.calls.reader, 0);
  assert.equal(f.store.writes, 1);
});

test('verified renewal grants a new browser cookie while invalidating the previous one', async () => {
  const f = fixture();
  const { header } = await open(f, await f.link());
  const oldGeneration = f.store.generation();
  f.at(start + 31 * day);
  const response = await f.flow.renew(
    post({ orderToken: paidOrder.orderToken, verificationCode: '654321' }),
  );
  assert.equal(response.status, 200);
  privateResponse(response);
  assert.notEqual(f.store.generation(), oldGeneration);
  assert.equal(f.calls.verification, 1);
  assert.equal(f.store.writes, 2);
  const body = await response.json();
  assert.deepEqual(body, {
    ok: true,
    redirectTo: `/shop/checkout/confirmation/${paidOrder.orderToken}?view=details`,
  });
  assert.equal(
    (await f.flow.read(readRequest(header), paidOrder.orderToken, f.reader)).status,
    403,
  );
  const cookie = response.cookies.get(f.flow.cookieName(paidOrder.orderToken));
  assert.ok(cookie?.value);
  assert.equal(
    (
      await f.flow.read(
        readRequest(`${cookie.name}=${cookie.value}`),
        paidOrder.orderToken,
        f.reader,
      )
    ).status,
    200,
  );
});

test('renewal requires exact proof bindings and single-use verification', async () => {
  for (const proof of [
    null,
    { orderToken: 'another-order' },
    { ownerId: 'another-owner' },
    { viewerId: 'another-viewer' },
    { generationId: 'A'.repeat(43) },
  ]) {
    const f = fixture();
    await f.link();
    f.proof(proof);
    const response = await f.flow.renew(
      post({ orderToken: paidOrder.orderToken, verificationCode: '654321' }),
    );
    assert.equal(response.status, 403);
    assert.equal(response.headers.get('set-cookie'), null);
    assert.equal(f.store.writes, 1);
  }
  const f = fixture();
  await f.link();
  const body = { orderToken: paidOrder.orderToken, verificationCode: '654321' };
  assert.equal((await f.flow.renew(post(body))).status, 200);
  assert.equal((await f.flow.renew(post(body))).status, 403);
  assert.equal(f.store.writes, 2);
});

test('browser verification flags and unpaid orders cannot authorize or consume renewal', async () => {
  const f = fixture();
  await f.link();
  const response = await f.flow.renew(
    post({ orderToken: paidOrder.orderToken, verificationCode: '654321', verified: true }),
  );
  assert.equal(response.status, 400);
  assert.equal(f.calls.verification, 0);
  f.order({ ...paidOrder, capturePayload: null });
  assert.equal(
    (await f.flow.renew(post({ orderToken: paidOrder.orderToken, verificationCode: '654321' })))
      .status,
    403,
  );
  assert.equal(f.calls.verification, 0);
  assert.equal(f.store.writes, 1);
});

test('simultaneous renewal requests cannot consume one verification twice or create two generations', async () => {
  const f = fixture();
  await f.link();
  const responses = await Promise.all(
    Array.from({ length: 3 }, () =>
      f.flow.renew(post({ orderToken: paidOrder.orderToken, verificationCode: '654321' })),
    ),
  );
  assert.equal(responses.filter((response) => response.status === 200).length, 1);
  assert.equal(responses.filter((response) => response.status === 403).length, 2);
  assert.equal(f.store.writes, 2);
});

test('cookie limits expire only older cookies in the viewing family', async () => {
  const f = fixture();
  const link = await f.link();
  const oldNames = ['one', 'two', 'three', 'four'].map(f.flow.cookieName);
  const response = await f.flow.exchange(
    post(
      { orderToken: paidOrder.orderToken, credential: link },
      {
        headers: {
          cookie: [
            ...oldNames.map((name) => `${name}=old`),
            'checkout-access-keep=legacy',
            'session=keep',
          ].join('; '),
        },
      },
    ),
  );
  assert.equal(response.status, 200);
  const expired = response.cookies.getAll().filter((cookie) => cookie.maxAge === 0);
  assert.deepEqual(
    expired.map((cookie) => cookie.name),
    oldNames.slice(0, 2),
  );
  assert.ok(expired.every((cookie) => cookie.httpOnly && cookie.secure && cookie.path === '/'));
  assert.equal(response.cookies.get('checkout-access-keep'), undefined);
  assert.equal(response.cookies.get('session'), undefined);
});

test('private dependency failures return fixed errors without tokens, addresses, or raw messages', async () => {
  for (const failure of ['viewer', 'order', 'verification'] as const) {
    const f = fixture();
    const link = await f.link();
    f.fail(failure);
    const response =
      failure === 'verification'
        ? await f.flow.renew(post({ orderToken: paidOrder.orderToken, verificationCode: '654321' }))
        : await f.flow.exchange(post({ orderToken: paidOrder.orderToken, credential: link }));
    assert.equal(response.status, 503);
    assert.equal(response.headers.get('set-cookie'), null);
    privateResponse(response);
    assert.deepEqual(await response.json(), { ok: false, code: 'ORDER_VIEW_UNAVAILABLE' });
  }
  const f = fixture();
  const { header } = await open(f, await f.link());
  f.store.failRead = true;
  const response = await f.flow.read(readRequest(header), paidOrder.orderToken, f.reader);
  assert.equal(response.status, 403);
  assert.equal(f.calls.reader, 0);
  assert.equal(response.headers.get('set-cookie'), null);
});

test('protected readers cannot leak errors or set browser cookies through a read response', async () => {
  const f = fixture();
  const { header } = await open(f, await f.link());
  for (const respond of [
    async () => {
      throw new Error('private reader failure: customer@example.test');
    },
    async () =>
      new Response('private mutation response', {
        headers: { 'set-cookie': 'checkout-access-unsafe=value' },
      }),
  ]) {
    const response = await f.flow.read(readRequest(header), paidOrder.orderToken, respond);
    assert.equal(response.status, 503);
    assert.equal(response.headers.get('set-cookie'), null);
    privateResponse(response);
    assert.deepEqual(await response.json(), { ok: false, code: 'ORDER_VIEW_UNAVAILABLE' });
  }
});
