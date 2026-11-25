import assert from 'node:assert/strict';
import test from 'node:test';
import { createTrackingChallenges } from './challenges';
import { CheckoutRequestError } from '@/lib/shop/checkout/serverRequest';

function fixture({ sendFails = false } = {}) {
  let active = false;
  let savedScope = '';
  let sent = 0;
  let consumes = 0;
  const identity = { browserId: 'browser-a', viewerId: null as string | null };
  const service = createTrackingChallenges({
    reserve: async (_email, scope) => {
      active = true;
      savedScope = scope!;
      return {
        otp: '123456',
        expiresAt: new Date(Date.now() + 60000),
        cooldown: 60,
        hasActiveChallenge: true,
      };
    },
    consume: async (_email, code, scope) => {
      consumes++;
      if (!active || scope !== savedScope || code !== '123456') return 'invalid';
      active = false;
      return 'verified';
    },
    send: async () => {
      sent++;
      if (sendFails) throw new Error('Offline send failure');
    },
  });
  return {
    service,
    identity,
    counts: () => ({ sent, consumes }),
    input: { email: 'Buyer@example.test', reference: 'ORD-1' },
  };
}

test('request uses a purpose-scoped code without any purchase lookup and verifies only once', async () => {
  const f = fixture();
  const result = await f.service.request(f.input, f.identity);
  assert.equal(result.pending.email, 'buyer@example.test');
  assert.equal(result.pending.reference, 'ORD-1');
  assert.equal(result.retryAfter, 60);
  assert.deepEqual(f.counts(), { sent: 1, consumes: 0 });
  await assert.rejects(
    () => f.service.verify(result.pending, { code: '000000' }, async () => f.identity),
    /incorrect or expired/,
  );
  await f.service.verify(result.pending, { code: '123456' }, async () => f.identity);
  await assert.rejects(
    () => f.service.verify(result.pending, { code: '123456' }, async () => f.identity),
    /incorrect or expired/,
  );
});

test('a mail failure consumes its code and never leaves a usable challenge', async () => {
  const f = fixture({ sendFails: true });
  await assert.rejects(() => f.service.request(f.input, f.identity), /Offline send failure/);
  assert.deepEqual(f.counts(), { sent: 1, consumes: 1 });
});

test('expiry, changed browser, changed viewer and code scope all fail closed', async () => {
  const f = fixture();
  const { pending } = await f.service.request(f.input, f.identity);
  await assert.rejects(
    () =>
      f.service.verify({ ...pending, expiresAt: 0 }, { code: '123456' }, async () => f.identity),
    CheckoutRequestError,
  );
  await assert.rejects(
    () =>
      f.service.verify(pending, { code: '123456' }, async () => ({
        ...f.identity,
        browserId: 'browser-b',
      })),
    CheckoutRequestError,
  );
  await assert.rejects(
    () =>
      f.service.verify(pending, { code: '123456' }, async () => ({
        ...f.identity,
        viewerId: 'account-b',
      })),
    CheckoutRequestError,
  );
  assert.equal(f.counts().consumes, 0);
  await assert.rejects(
    () =>
      f.service.verify({ ...pending, reference: null }, { code: '123456' }, async () => f.identity),
    /incorrect or expired/,
  );
  let reads = 0;
  await assert.rejects(
    () =>
      f.service.verify(pending, { code: '123456' }, async () =>
        ++reads === 1 ? f.identity : { ...f.identity, viewerId: 'account-b' },
      ),
    /access changed/,
  );
});
