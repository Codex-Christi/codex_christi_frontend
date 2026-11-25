import assert from 'node:assert/strict';
import test from 'node:test';
import { NextResponse } from 'next/server';
import { getAuthRoutes, safeAuthReturnPath } from './domain-routing';
import { checkoutCookiesForLogout, clearLogoutCookies } from './logout-cookies';

test('sign-in can return to tracking on the shop and local host without allowing foreign paths', () => {
  assert.equal(
    safeAuthReturnPath('/track-order', getAuthRoutes('codexchristi.shop')),
    '/track-order',
  );
  assert.equal(
    safeAuthReturnPath('/shop/track-order', getAuthRoutes('localhost', true)),
    '/shop/track-order',
  );
  for (const value of [
    '//outside.test/track-order',
    '/track-order-elsewhere',
    '/shop/track-order%2foutside',
  ])
    assert.equal(safeAuthReturnPath(value, getAuthRoutes('localhost', true)), null);
});

test('logout removes tracking access and pending codes without clearing unrelated cookies', () => {
  const cookie =
    'theme=dark; order-tracking-pending=pending; order-tracking-access=grant; order-tracking-other=keep; checkout-browser=browser';
  assert.deepEqual(checkoutCookiesForLogout(cookie), [
    'order-tracking-pending',
    'order-tracking-access',
    'checkout-browser',
  ]);
  const expired = clearLogoutCookies(
    new NextResponse(),
    new Headers({ cookie, host: 'localhost:3001' }),
  ).headers.getSetCookie();
  for (const name of ['order-tracking-pending', 'order-tracking-access']) {
    const header = expired.find((value) => value.startsWith(`${name}=`));
    assert.ok(header?.includes('Max-Age=0'));
    assert.ok(header?.includes('Path=/'));
    assert.ok(!header?.includes('Domain='));
  }
  assert.ok(
    !expired.some(
      (value) => value.startsWith('theme=') || value.startsWith('order-tracking-other='),
    ),
  );
});
