import assert from 'node:assert/strict';
import test from 'node:test';
import { sealCheckoutValue, openCheckoutValue } from '@/lib/shop/checkout/checkoutProof';
import {
  createTrackingGrant,
  newTrackingBrowser,
  readTrackingGrant,
  readTrackingPending,
  sealTrackingGrant,
  sealTrackingPending,
  trackingChallengeScope,
  trackingReference,
  TRACKING_ACCESS_SECONDS,
  type TrackingPending,
} from './access';

test('tracking cookies require their own purpose, browser, viewer, shape and expiry', (t) => {
  const old = process.env.SESSION_SECRET;
  process.env.SESSION_SECRET = 'offline-tracking-cookie-secret-of-at-least-32-bytes';
  t.after(() => {
    if (old === undefined) delete process.env.SESSION_SECRET;
    else process.env.SESSION_SECRET = old;
  });
  const browser = newTrackingBrowser();
  const pending: TrackingPending = {
    email: 'buyer@example.test',
    reference: 'ORD-1',
    browserId: browser.id,
    viewerId: null,
    expiresAt: Date.now() + 60000,
  };
  const token = sealTrackingPending(pending);
  assert.deepEqual(readTrackingPending(token, browser.id, null), pending);
  assert.equal(readTrackingPending(token, 'another-browser', null), null);
  assert.equal(readTrackingPending(token, browser.id, 'another-account'), null);
  assert.equal(readTrackingPending(token + 'tampered', browser.id, null), null);
  const grant = createTrackingGrant(pending);
  assert.ok(grant.expiresAt <= Date.now() + TRACKING_ACCESS_SECONDS * 1000);
  const access = sealTrackingGrant(grant);
  assert.deepEqual(readTrackingGrant(access, browser.id, null), grant);
  assert.equal(
    readTrackingGrant(access, null, null),
    null,
    'logout removes the checkout-browser nonce',
  );
  assert.equal(readTrackingGrant(access, browser.id, 'signed-in-user'), null);
  assert.equal(
    openCheckoutValue(access, 'access'),
    null,
    'tracking is not checkout/payment permission',
  );
  assert.equal(readTrackingGrant(token, browser.id, null), null);
  assert.equal(readTrackingPending(access, browser.id, null), null);
  for (const value of [
    null,
    {},
    { ...pending, email: 'invalid' },
    { ...pending, expiresAt: 0 },
    { ...pending, reference: undefined },
  ])
    assert.equal(
      readTrackingPending(sealCheckoutValue(value, 'order-tracking/pending', 60), browser.id, null),
      null,
    );
  assert.equal(
    readTrackingGrant(
      sealCheckoutValue({ ...grant, id: 'bad' }, 'order-tracking/access', 60),
      browser.id,
      null,
    ),
    null,
  );
});

test('a challenge for one reference, browser or viewer cannot authorize broader email history', () => {
  const pending: TrackingPending = {
    email: 'buyer@example.test',
    reference: 'ORD-1',
    browserId: 'browser-a',
    viewerId: null,
    expiresAt: Date.now() + 60000,
  };
  const scope = trackingChallengeScope(pending);
  for (const change of [
    { reference: null },
    { reference: 'ORD-2' },
    { email: 'other@example.test' },
    { browserId: 'browser-b' },
    { viewerId: 'account-b' },
  ])
    assert.notEqual(trackingChallengeScope({ ...pending, ...change }), scope);
  assert.match(scope, /^order-tracking:v1:[a-f0-9]{64}$/u);
  assert.equal(trackingReference(' ORD-1 '), 'ORD-1');
  assert.equal(trackingReference(undefined), null);
  assert.throws(() => trackingReference('ORD/other'));
  assert.throws(() => trackingReference('x'.repeat(129)));
});
