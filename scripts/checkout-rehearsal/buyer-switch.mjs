import assert from 'node:assert/strict';
import { SignJWT } from 'jose';
import { loginUser } from '@/actions/login';

const first = { id: 'fixture-account-a', email: 'buyer@example.test' };
const second = { id: 'fixture-account-b', email: 'second@example.test' };
const password = 'Fixture-sign-in-only-42!';

// Browser bridge to the actual sign-in action. Only the identity provider is replaced.
export async function fixtureLogin(req) {
  return Response.json(await loginUser(await req.json()));
}

function mockIdentities(t) {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    const url = new URL(String(input));
    assert.equal(url.origin, 'https://django.example.test');
    assert.equal(init.method, 'POST');
    calls.push(url.pathname);
    if (url.pathname.endsWith('/auth/user-logout')) return Response.json({ success: true });
    assert.ok(url.pathname.endsWith('/auth/user-login'));
    const body = JSON.parse(init.body);
    const account = [first, second].find((buyer) => body.email === buyer.email);
    if (!account || body.password !== password)
      return Response.json({ success: false }, { status: 401 });
    const now = Math.floor(Date.now() / 1000);
    const token = (kind) =>
      new SignJWT({ token_type: kind, user_id: account.id })
        .setProtectedHeader({ alg: 'HS256' })
        .setIssuedAt(now)
        .setExpirationTime(now + 3600)
        .sign(new TextEncoder().encode('local-only-fake-identity-provider-key'));
    return Response.json({
      success: true,
      data: { access: await token('access'), refresh: await token('refresh') },
    });
  });
  return calls;
}

export async function checkBuyerSwitch({
  t,
  tick,
  rows,
  token,
  read,
  challenge,
  path,
  revisit,
  links,
}) {
  const calls = mockIdentities(t);
  const a = rows.find((row) => row.orderToken === token);
  assert.equal(a.customerEmail, first.email);
  // Seed account ownership only in the in-memory ledger, after the unrelated guest rehearsal.
  a.userId = first.id;
  const bToken = 'fixture-buyer-b-order';
  rows.push({
    id: 'fixture-ledger-b',
    orderToken: bToken,
    userId: second.id,
    customerEmail: second.email,
    customerName: 'Second fixture buyer',
    status: 'completed',
    createdAt: new Date(),
    updatedAt: new Date(),
    cartSnapshot: [],
    capturePayload: {
      id: 'fixture-capture-b',
      status: 'COMPLETED',
      amount: { value: '12.00', currency_code: 'USD' },
    },
  });

  const parse = async (path, body) => {
    const r = await read(path, body);
    assert.equal(r.status, 200, path);
    return JSON.parse(r.data);
  };
  const signIn = async (account) => {
    const result = await parse('/fixture/login', { email: account.email, password });
    assert.equal(result.success, true, 'Expected fixture sign-in to succeed');
    assert.equal(result.sessionState.user_id, account.id);
  };
  const signOut = async () => assert.equal((await parse('/logout', {})).success, true);
  const accountOrders = async () =>
    (await parse('/desk/list?access=account')).orders.map((order) => order.orderToken);
  const pdf = async (path) => {
    const r = await read(path);
    assert.equal(r.status, 200);
    assert.ok(r.data.startsWith('%PDF-'));
  };
  const packages = async () => {
    const { order } = await parse('/desk/detail');
    assert.equal(order.orderToken, token);
    assert.deepEqual(order.packages.map((p) => p.trackingNumber).sort(), [
      'FIX-NUM-1',
      'FIX-NUM-2',
    ]);
  };
  const denied = async (...paths) => {
    for (const path of paths) {
      const r = await read(path);
      assert.ok([401, 403, 404].includes(r.status), path + ' should deny access, got ' + r.status);
      assert.doesNotMatch(
        r.data,
        /%PDF-|FIX-NUM-|buyer@example\.test|X-Amz-Signature|receiptLink/i,
      );
    }
  };
  const trackingLink = links.find((link) => new URL(link).pathname === '/track-order');

  await signIn(first);
  assert.deepEqual(await accountOrders(), [token]);
  await pdf(path);
  await packages();
  // Leave real, still-current, signed-in email permissions in the browser before logout.
  tick(61_000);
  await challenge(false);
  tick(61_000);
  await challenge(true);
  await signOut();
  await signIn(second);
  assert.deepEqual(await accountOrders(), [bToken]);
  await revisit(links[0]);
  await denied('/status', path);
  await revisit(trackingLink);
  await denied('/desk/detail', '/desk/receipt');
  assert.deepEqual(
    (await parse('/desk/list')).orders.map((order) => order.orderToken),
    [bToken],
  );
  await signOut();

  // No signed-in owner shortcut: the returning buyer must actually reverify.
  assert.deepEqual(await accountOrders(), []);
  await revisit(links[0]);
  await denied('/status', path, '/desk/detail', '/desk/receipt');
  tick(61_000);
  await challenge(false);
  assert.equal((await parse('/status')).postPurchaseStage, 'delivered');
  await pdf(path);
  await revisit(trackingLink);
  await denied('/desk/detail', '/desk/receipt');
  tick(61_000);
  await challenge(true);
  await packages();
  await pdf('/desk/receipt');
  assert.deepEqual(
    (await parse('/desk/list')).orders.map((order) => order.orderToken),
    [token],
  );
  assert.deepEqual(
    calls.map((p) => p.split('/').at(-1)),
    ['user-login', 'user-logout', 'user-login', 'user-logout'],
  );
}
