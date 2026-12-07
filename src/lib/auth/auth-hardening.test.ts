import assert from 'node:assert/strict';
import test, { describe, type TestContext } from 'node:test';
import { authFlowUrl, getAuthRoutes, publicShopPath, safeAuthReturnPath } from './domain-routing';
import { profileUpdateForm, shippingAddressPayload } from './account-validation';
import { MAX_PROFILE_PIC_SIZE } from './profile-limits';
import { readProfileData, readShopProfileData } from './account-data';
import { allowAuthAttempt } from './rate-limit';
import { isSameOriginMutation } from './request-origin';
import { signInSchema } from '../formSchemas/signInSchema';
import { SignUpFormSchemaWithRefine } from '../formSchemas/signUpFormSchema';
import { resetPasswordSchema } from '../formSchemas/resetPasswordSchema';
import { verifyOTPSchema } from '../formSchemas/verifyOTPSchema';
import { PatchUserProfileSchema } from '../formSchemas/editUserProfileSchema';
import { NextResponse, NextRequest } from 'next/server';
import { checkoutCookiesForLogout, clearLogoutCookies } from './logout-cookies';
import { createHmac } from 'node:crypto';
import { createRequestStoreForAPI } from 'next/dist/server/async-storage/request-store';
import {
  workAsyncStorage,
  type WorkStore,
} from 'next/dist/server/app-render/work-async-storage.external';
import {
  workUnitAsyncStorage,
  type RequestStore,
} from 'next/dist/server/app-render/work-unit-async-storage.external';
import { authenticatedDjangoFetch } from './authenticated-django-fetch';
import { buildAuthSessionCookies } from '../session/session-cookies';
import {
  redirectExpSessionToLoginPage,
  protectAdminRouteMiddleware,
} from '../middlewares/auth-middleware';
import { GET, POST } from '@/app/api/logout/route';
import { getAdminOpsLedgerPrisma } from '../prisma/adminOpsLedger/adminOpsLedgerPrisma';
import useAuthStore, { createAuthStore } from '@/stores/authStore';
import { useUserMainProfileStore } from '@/stores/userMainProfileStore';
import { useUserShopProfile } from '@/stores/shop_stores/use-user-shop-profile';
import { getUser } from '@/lib/funcs/userProfileFetchers/getUser';
import { getServerAuthSnapshot, getServerRefreshToken } from '../session/server-session';
import { useEditUserMainProfileStore } from '@/stores/editUserProfileStore';
import { POST as resetPassword } from '@/app/api/auth/password-reset/route';
import { assertSessionRefreshActive } from '../session/session-refresh';
import { updateMyProfile } from '@/actions/account/profile';
import { POST as changePassword } from '@/app/api/account/security/password/route';
import { beginPasswordChange } from '@/actions/account/security';
import { ACCOUNT_SECURITY_COOKIE } from '../account-security/constants';
import {
  accountSecurityStore,
  type AccountSecurityChallenge,
  type AccountSecurityStore,
  type AccountSecurityTransaction,
} from '../account-security/store';
import { getEncodedSessionSecret } from '../session/session-config';
import {
  clearPrivateClientState,
  getAuthClientId,
  isGuestSession,
  publishSessionChange,
} from './client-session';
import { useShopCheckoutStore } from '@/stores/shop_stores/checkoutStore';
import { useDjangoOrderIntentStore } from '@/stores/shop_stores/checkoutStore/djangoOrderIntentStore';
import { resetPasswordAndSignOut } from './password-reset-client';
import { getAuthGeneration } from './session-generation';
import { startSessionMonitor } from './session-monitor';
import { accountViewState } from './account-view-state';
import { isBootstrappedAccountPath, type AuthSessionState } from './session-snapshot';
import { readFileSync } from 'node:fs';

function setEnv(t: TestContext, key: string, value: string) {
  const previous = process.env[key];
  process.env[key] = value;
  t.after(() => {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  });
}

describe('Routes, forms and profile data', () => {
  test('shop links work on both hosts without stripping unrelated path segments', () => {
    assert.equal(publicShopPath('/shop', 'codexchristi.shop'), '/');
    assert.equal(publicShopPath('/shop?sort=price', 'www.codexchristi.shop'), '/?sort=price');
    assert.equal(
      publicShopPath('/shop/account-overview', 'codexchristi.shop'),
      '/account-overview',
    );
    assert.equal(publicShopPath('/shopping', 'codexchristi.shop'), '/shopping');
    assert.equal(publicShopPath('/shop/cart', 'codexchristi.org'), '/shop/cart');
    assert.equal(getAuthRoutes('codexchristi.shop').login, '/auth/login');
    assert.equal(getAuthRoutes('localhost:3000', true).login, '/shop/auth/login');
    assert.equal(getAuthRoutes('localhost:3000').login, '/auth/sign-in');
  });

  test('Register links use main signup, including the production origin', (t) => {
    setEnv(t, 'NODE_ENV', 'production');
    setEnv(t, 'NEXT_PUBLIC_SITE_URL', 'https://codexchristi.org');
    assert.equal(getAuthRoutes('codexchristi.shop').signup, 'https://codexchristi.org/auth/signup');
    setEnv(t, 'NODE_ENV', 'development');
    assert.equal(getAuthRoutes('localhost:3000', true).signup, '/auth/signup');
  });

  test('login destinations reject external, encoded, auth-loop and unapproved paths', () => {
    const routes = getAuthRoutes('codexchristi.shop');
    for (const path of [
      '//evil.test',
      'https://evil.test',
      '/\\evil.test',
      '/%2f%2fevil.test',
      '/%252fevil.test',
      '/auth/login',
      '/api/logout',
      '/admin',
      '/account-overview\n',
    ]) {
      assert.equal(safeAuthReturnPath(path, routes), null, path);
    }
    assert.equal(safeAuthReturnPath('/checkout?step=payment', routes), '/checkout?step=payment');
    assert.equal(
      safeAuthReturnPath('/shop/checkout', getAuthRoutes('localhost', true)),
      '/shop/checkout',
    );
    assert.equal(safeAuthReturnPath('/profile/edit', getAuthRoutes('localhost')), '/profile/edit');
  });

  test('email plus signs and next queries survive the entire URL encoding round trip', () => {
    const url = new URL(
      authFlowUrl('/auth/verify-otp', {
        email: 'person+shop@example.com',
        next: '/shop/checkout?step=1&gift=yes',
      }),
      'https://local.test',
    );
    assert.equal(url.searchParams.get('email'), 'person+shop@example.com');
    assert.equal(url.searchParams.get('next'), '/shop/checkout?step=1&gift=yes');
  });

  test('login validates email and required password without changing the password', () => {
    assert.equal(signInSchema.safeParse({ email: 'bad', password: '' }).success, false);
    const password = '  legacy password  ';
    assert.deepEqual(signInSchema.parse({ email: ' person+shop@example.com ', password }), {
      email: 'person+shop@example.com',
      password,
    });
  });

  test('signup validates names, terms and confirmation and accepts short real names', () => {
    const valid = {
      firstname: 'Li',
      lastname: "O'Neil",
      email: 'person+shop@example.com',
      password: 'NewPassword1!',
      confirm_password: 'NewPassword1!',
      terms_and_policy: true,
    };
    assert.equal(SignUpFormSchemaWithRefine.safeParse(valid).success, true);
    for (const patch of [
      { firstname: '   ' },
      { email: 'bad' },
      { password: 'short' },
      { confirm_password: 'Different1!' },
      { terms_and_policy: false },
    ]) {
      assert.equal(SignUpFormSchemaWithRefine.safeParse({ ...valid, ...patch }).success, false);
    }
  });

  test('verify/reset forms validate email, six numeric digits and matching new passwords', () => {
    assert.equal(
      verifyOTPSchema.safeParse({ email: 'person@example.com', otp: '123456' }).success,
      true,
    );
    assert.equal(verifyOTPSchema.safeParse({ email: 'bad', otp: 'abc123' }).success, false);
    const reset = {
      email: 'person@example.com',
      otp: '123456',
      password: 'NewPassword1!',
      confirm_password: 'NewPassword1!',
    };
    assert.equal(resetPasswordSchema.safeParse(reset).success, true);
    for (const patch of [{ email: '' }, { otp: '12345x' }, { confirm_password: 'OtherPassword1!' }])
      assert.equal(resetPasswordSchema.safeParse({ ...reset, ...patch }).success, false);
  });

  test('existing Nigeria addresses are saved as Nigeria; unknown countries never default to USA', () => {
    const address = {
      shipping_address: '42 Test Street',
      shipping_city: 'Lagos',
      shipping_state: 'Lagos',
      shipping_country: 'Nigeria',
    };
    for (const country of ['Nigeria', 'NG', 'NGA'])
      assert.equal(
        shippingAddressPayload({ ...address, shipping_country: country }).shipping_country,
        'Nigeria',
      );
    assert.throws(() =>
      shippingAddressPayload({ ...address, shipping_country: 'Invalid country' }),
    );
    assert.throws(() => shippingAddressPayload({ ...address, user_id: 'someone-else' }));
  });

  function photo(size: number, type = 'image/png', name = 'avatar.png') {
    const bytes = new Uint8Array(size);
    bytes.set([137, 80, 78, 71, 13, 10, 26, 10]);
    return new File([bytes], name, { type });
  }

  test('the maximum allowed profile photo leaves space under the 1 MiB proxy body limit', async () => {
    const input = new FormData();
    input.set('profile_pic', photo(MAX_PROFILE_PIC_SIZE));
    input.set('bio', 'a'.repeat(1000));
    const output = await profileUpdateForm(input);
    const body = await new Response(output).arrayBuffer();
    assert.ok(body.byteLength < 1024 * 1024);
  });

  test('profile mutations reject oversized, disguised, duplicate and read-only fields', async () => {
    for (const value of [
      photo(MAX_PROFILE_PIC_SIZE + 1),
      photo(32, 'image/png', 'avatar.html'),
      new File(['not an image'], 'avatar.png', { type: 'image/png' }),
    ]) {
      const form = new FormData();
      form.set('profile_pic', value);
      await assert.rejects(profileUpdateForm(form));
    }
    for (const name of ['id', 'age', 'date_created', 'mainAccessToken']) {
      const form = new FormData();
      form.set(name, '1');
      await assert.rejects(profileUpdateForm(form));
    }
    const duplicate = new FormData();
    duplicate.append('first_name', 'A');
    duplicate.append('first_name', 'B');
    await assert.rejects(profileUpdateForm(duplicate));
  });

  test('client and server share the profile field contract', async () => {
    const valid = {
      first_name: 'Li',
      currency: 'NGN',
      date_of_birth: '2000-01-02',
      gender: 'female',
    };
    assert.equal(PatchUserProfileSchema.safeParse(valid).success, true);
    const form = new FormData();
    for (const [key, value] of Object.entries(valid)) form.set(key, value);
    assert.deepEqual(Object.fromEntries(await profileUpdateForm(form)), valid);
    for (const invalid of [
      { age: 20 },
      { date_created: '2000-01-01' },
      { gender: 'unsupported' },
      { currency: 'ngn' },
      { date_of_birth: 'not-a-date' },
    ]) {
      assert.equal(PatchUserProfileSchema.safeParse(invalid).success, false);
    }
  });

  test('account DTOs strip upstream tokens and refuse a different profile identity', () => {
    const payload = {
      success: true,
      data: {
        id: 'user-a',
        email: 'a@example.com',
        first_name: null,
        access: 'secret',
        refresh: 'secret',
        is_staff: true,
      },
    };
    assert.deepEqual(readProfileData(payload, 'user-a'), { id: 'user-a', email: 'a@example.com' });
    assert.throws(() => readProfileData(payload, 'user-b'));
    const shop = readShopProfileData({
      success: true,
      status: 200,
      message: 'ok',
      refresh: 'secret',
      data: {
        first_name: 'A',
        last_name: 'B',
        bio: null,
        profile_pic: null,
        username: 'a',
        favorite_products: [],
        payment_methods: '',
        shipping_address: null,
        shipping_city: null,
        shipping_state: null,
        shipping_country: null,
        access: 'secret',
      },
    });
    assert.equal(JSON.stringify(shop).includes('secret'), false);
  });

  test('unused payment/favorites fields cannot break account loading or leak into its DTO', () => {
    const data = {
      first_name: 'A',
      last_name: 'B',
      bio: null,
      profile_pic: null,
      username: 'a',
      shipping_address: null,
      shipping_city: null,
      shipping_state: null,
      shipping_country: null,
    };
    for (const payment_methods of [
      null,
      [],
      [{ id: 'method', privateValue: 'do-not-serialize' }],
      '',
      undefined,
    ]) {
      const result = readShopProfileData({
        success: true,
        status: 200,
        message: 'ok',
        data: { ...data, payment_methods, favorite_products: null },
      });
      assert.equal('payment_methods' in result.data, false);
      assert.equal('favorite_products' in result.data, false);
      assert.equal(JSON.stringify(result).includes('do-not-serialize'), false);
    }
  });

  test('mutation handlers reject GET-style, cross-origin and missing-Origin requests', (t) => {
    setEnv(t, 'NODE_ENV', 'production');
    const make = (origin?: string, extra = {}) =>
      new Request('https://codexchristi.shop/next-api/logout', {
        method: 'POST',
        headers: {
          host: 'codexchristi.shop',
          'x-forwarded-proto': 'https',
          ...(origin ? { origin } : {}),
          ...extra,
        },
      });
    assert.equal(isSameOriginMutation(make('https://codexchristi.shop')), true);
    assert.equal(isSameOriginMutation(make('https://evil.test')), false);
    assert.equal(isSameOriginMutation(make()), false);
    assert.equal(
      isSameOriginMutation(make('https://codexchristi.shop', { 'sec-fetch-site': 'cross-site' })),
      false,
    );
  });

  test('bounded login/code limiter rejects repeated attempts and permits a later window', () => {
    assert.equal(allowAuthAttempt('test', 'identity', 1, 30_000, 100), true);
    assert.equal(allowAuthAttempt('test', 'identity', 1, 30_000, 101), false);
    assert.equal(allowAuthAttempt('test', 'identity', 1, 30_000, 30_101), true);
  });
});

describe('Logout cookies', () => {
  test('logout expires checkout proofs and grants without clearing unrelated cookies', () => {
    const access = `checkout-access-${'a'.repeat(20)}`;
    const proof = `checkout-proof-${'b'.repeat(20)}`;
    const cookie = `${access}=secret; country=USA; ${proof}=secret; checkout-browser=scope; ${access}=duplicate`;
    assert.deepEqual(checkoutCookiesForLogout(cookie), [access, proof, 'checkout-browser']);
    const response = clearLogoutCookies(
      new NextResponse(),
      new Headers({ cookie, host: 'localhost:3000' }),
    );
    const expired = response.headers.getSetCookie();
    for (const name of [access, proof, 'checkout-browser']) {
      const header = expired.find((value) => value.startsWith(`${name}=`));
      assert.ok(header?.includes('Max-Age=0'));
      assert.ok(header?.includes('Path=/'));
      assert.ok(!header?.includes('Domain='));
    }
    assert.equal(
      expired.some((value) => value.startsWith('country=')),
      false,
    );
  });
});

describe('Shop tracking access', () => {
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
});

describe('Server actions and routes', () => {
  function setup(t: TestContext) {
    setEnv(t, 'NODE_ENV', 'production');
    setEnv(t, 'SESSION_SECRET', 'test-only-server-boundary-secret-at-least-32-bytes');
    setEnv(t, 'DJANGO_INTERNAL_BASE_URL', 'https://mock.invalid/api/v1');
  }
  const jwt = (type: string, id = 'user-a', seconds = 300) => {
    const now = Math.floor(Date.now() / 1000);
    return `eyJhbGciOiJIUzI1NiJ9.${Buffer.from(JSON.stringify({ token_type: type, user_id: id, iat: now - 1, exp: now + seconds })).toString('base64url')}.test`;
  };
  async function cookieHeader(id = 'user-a') {
    const built = await buildAuthSessionCookies({
      accessToken: jwt('access', id),
      refreshToken: jwt('refresh', id, 3600),
    });
    return built.cookies.map((cookie) => `${cookie.name}=${cookie.value}`).join('; ');
  }
  function request(path: string, cookie = '', method = 'GET') {
    return new NextRequest(`https://codexchristi.org${path}`, {
      method,
      headers: {
        host: 'codexchristi.org',
        'x-forwarded-proto': 'https',
        origin: 'https://codexchristi.org',
        cookie,
      },
    });
  }
  function inRequest<T>(req: NextRequest, run: (store: RequestStore) => Promise<T>) {
    // Installed Next's real request stores enforce the cookie-write boundary in these tests.
    const store = createRequestStoreForAPI(
      req,
      req.nextUrl,
      { tags: [], expirationsByCacheKind: new Map() },
      undefined,
      undefined,
      undefined,
    );
    return workAsyncStorage.run({ route: '/test' } as WorkStore, () =>
      workUnitAsyncStorage.run(store, () => run(store)),
    );
  }

  test('GET logout never mutates; cross-origin POST is refused', async (t) => {
    setup(t);
    assert.equal((await GET()).status, 405);
    const bad = new Request('https://codexchristi.org/next-api/logout', {
      method: 'POST',
      headers: { host: 'codexchristi.org', origin: 'https://evil.test' },
    });
    const response = await POST(bad);
    assert.equal(response.status, 403);
    assert.equal(response.headers.has('Set-Cookie'), false);
  });

  test('logout expires access, refresh and BOTH admin cookie paths during a Django outage', async (t) => {
    setup(t);
    t.mock.method(globalThis, 'fetch', async () => {
      throw new Error('offline');
    });
    const req = request('/next-api/logout', await cookieHeader('logout-test'), 'POST');
    const response = await inRequest(req, () => POST(req));
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { success: true });
    const cookies = response.headers.getSetCookie();
    assert.equal(cookies.length, 4);
    assert.ok(cookies.some((value) => value.startsWith('session=') && value.includes('Max-Age=0')));
    assert.ok(
      cookies.some((value) => value.startsWith('refreshToken=') && value.includes('Max-Age=0')),
    );
    const admin = cookies.filter(
      (value) => !value.startsWith('session=') && !value.startsWith('refreshToken='),
    );
    assert.ok(admin.some((value) => /Path=\/admin;/.test(value)));
    assert.ok(admin.some((value) => /Path=\/;/.test(value)));
  });

  test('protected profile children retain destination; POST is never redirected/replayed', async (t) => {
    setup(t);
    const response = await redirectExpSessionToLoginPage(request('/profile/edit?tab=photo'));
    const url = new URL(response.headers.get('Location')!);
    assert.equal(url.pathname, '/auth/sign-in');
    assert.equal(url.searchParams.get('next'), '/profile/edit?tab=photo');
    const post = await redirectExpSessionToLoginPage(request('/profile/edit', '', 'POST'));
    assert.equal(post.headers.has('Location'), false);
  });

  test('cold-page refresh outages redirect to retry/logout UI, preserving safe destinations and cookies', async (t) => {
    setup(t);
    t.mock.method(globalThis, 'fetch', async () => Response.json({}, { status: 503 }));
    const refreshOnly = (await cookieHeader('outage-rewrite'))
      .split('; ')
      .filter((value) => value.startsWith('refreshToken='))
      .join('; ');
    for (const [host, path, destination, next] of [
      [
        'codexchristi.org',
        '/profile/edit?tab=photo',
        '/auth/session-unavailable',
        '/profile/edit?tab=photo',
      ],
      [
        'codexchristi.org',
        '/shop/account-overview?tab=address',
        '/shop/auth/session-unavailable',
        '/shop/account-overview?tab=address',
      ],
      [
        'codexchristi.shop',
        '/shop/account-overview?tab=address',
        '/auth/session-unavailable',
        '/account-overview?tab=address',
      ],
      ['codexchristi.org', '/admin/shop', '/auth/session-unavailable', '/admin/shop'],
    ]) {
      const req = new NextRequest(`https://${host}${path}`, {
        headers: { host, cookie: refreshOnly },
      });
      const response = path.startsWith('/admin')
        ? await protectAdminRouteMiddleware(req)
        : await redirectExpSessionToLoginPage(req);
      assert.equal(response.status, 307);
      assert.equal(response.headers.get('Cache-Control'), 'private, no-store');
      assert.equal(response.headers.get('Retry-After'), '5');
      assert.equal(response.headers.has('Set-Cookie'), false);
      assert.equal(response.headers.has('x-middleware-rewrite'), false);
      const location = new URL(response.headers.get('Location')!);
      assert.equal(location.pathname, destination);
      assert.equal(location.searchParams.get('next'), next);
      assert.equal(location.host, host);
    }
  });

  function passwordRequest(input: unknown, cookie = '', origin = 'https://codexchristi.org') {
    return new NextRequest('https://codexchristi.org/next-api/auth/password-reset', {
      method: 'POST',
      headers: { host: 'codexchristi.org', origin, cookie, 'Content-Type': 'application/json' },
      body: typeof input === 'string' ? input : JSON.stringify(input),
    });
  }
  const resetInput = (name: string) => ({
    email: `${name}@example.test`,
    otp: '123456',
    password: 'Synthetic-only-Password9!',
  });

  test('successful password reset clears access, refresh and BOTH admin paths and cancels old refresh', async (t) => {
    setup(t);
    const mock = t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
      assert.ok(url.endsWith('/account/forgotten-password-reset'));
      assert.equal(init?.method, 'POST');
      assert.equal(init?.cache, 'no-store');
      return Response.json({ success: true, data: { unused: 'must not be returned' } });
    });
    const req = passwordRequest(resetInput('reset-success'), await cookieHeader('reset-browser'));
    const response = await inRequest(req, async () => {
      const refresh = await getServerRefreshToken();
      assert.ok(refresh);
      const result = await resetPassword(req);
      assert.throws(() => assertSessionRefreshActive(refresh), /session expired/);
      return result;
    });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('Cache-Control'), 'private, no-store');
    assert.deepEqual(await response.json(), { success: true });
    const expired = response.headers.getSetCookie();
    assert.equal(expired.length, 4);
    for (const name of ['session', 'refreshToken'])
      assert.ok(
        expired.some((value) => value.startsWith(`${name}=`) && value.includes('Max-Age=0')),
      );
    const admin = expired.filter((value) => value.startsWith('admin_session='));
    assert.ok(admin.some((value) => /Path=\/admin;/.test(value)));
    assert.ok(admin.some((value) => /Path=\/;/.test(value)));
    assert.equal(mock.mock.callCount(), 1);
  });

  test('invalid, cross-origin and oversized password resets never reach Django or clear cookies', async (t) => {
    setup(t);
    const mock = t.mock.method(globalThis, 'fetch', async () => {
      throw new Error('Unexpected fetch');
    });
    for (const [req, status] of [
      [passwordRequest(resetInput('cross-origin'), '', 'https://evil.test'), 403],
      [passwordRequest({ ...resetInput('invalid-code'), otp: 'bad' }), 400],
      [passwordRequest('not json'), 400],
      [passwordRequest('x'.repeat(8193)), 413],
    ] as const) {
      const response = await resetPassword(req);
      assert.equal(response.status, status);
      assert.equal(response.headers.get('Cache-Control'), 'private, no-store');
      assert.equal(response.headers.has('Set-Cookie'), false);
    }
    assert.equal(mock.mock.callCount(), 0);
  });

  test('rejected or unavailable password reset preserves the current browser login', async (t) => {
    setup(t);
    for (const status of [400, 503]) {
      const mock = t.mock.method(globalThis, 'fetch', async () =>
        Response.json({ success: false }, { status }),
      );
      const req = passwordRequest(
        resetInput(`reset-failure-${status}`),
        await cookieHeader(`reset-${status}`),
      );
      const response = await inRequest(req, () => resetPassword(req));
      assert.equal(response.status, status);
      assert.equal(response.headers.has('Set-Cookie'), false);
      mock.mock.restore();
    }
  });

  function accountPasswordRequest(
    input: unknown,
    cookie = '',
    origin = 'https://codexchristi.org',
  ) {
    return new NextRequest('https://codexchristi.org/next-api/account/security/password', {
      method: 'POST',
      headers: { host: 'codexchristi.org', origin, cookie, 'Content-Type': 'application/json' },
      body: typeof input === 'string' ? input : JSON.stringify(input),
    });
  }

  async function accountPasswordFixture(t: TestContext, userId: string, resetStatus = 200) {
    const browser = 'b'.repeat(43);
    const profile = { id: userId, email: `${userId}@example.test` };
    const input = {
      currentPassword: 'Current-only-Password7!',
      newPassword: 'Replacement-only-Password8!',
      confirmPassword: 'Replacement-only-Password8!',
    };
    const challenges = new Map<string, AccountSecurityChallenge>();
    const attempts: Array<{ scope: string; createdAt: Date }> = [];
    const calls: string[] = [];
    const acceptedPasswords = new Set([input.currentPassword]);
    const bindingHash = createHmac('sha256', getEncodedSessionSecret())
      .update(`account-security-binding:v1:${userId}:${browser}`)
      .digest('hex');
    const transaction: AccountSecurityTransaction = {
      async getChallenge(id) {
        return challenges.get(id) ?? null;
      },
      async listChallenges() {
        return [...challenges.values()];
      },
      async createChallenge(value) {
        const now = new Date();
        const row: AccountSecurityChallenge = {
          ...value,
          id: value.id ?? 'test-challenge',
          userId,
          codeHash: value.codeHash ?? null,
          attemptCount: value.attemptCount ?? 0,
          proofExpiresAt: value.proofExpiresAt ?? null,
          createdAt: value.createdAt ?? now,
          updatedAt: value.updatedAt ?? now,
        };
        assert.equal(row.bindingHash, bindingHash);
        challenges.set(row.id, row);
        return row;
      },
      async updateChallenge(id, patch) {
        const current = challenges.get(id);
        assert.ok(current);
        const row = { ...current, ...patch, updatedAt: new Date() };
        challenges.set(id, row);
        return row;
      },
      async recordAttempt(scope) {
        attempts.push({ scope, createdAt: new Date() });
      },
      async countAttempts(scope, since) {
        return attempts.filter((value) => value.scope === scope && value.createdAt >= since).length;
      },
      async lastAttempt(scope) {
        return attempts.findLast((value) => value.scope === scope)?.createdAt ?? null;
      },
    };
    const run: AccountSecurityStore['transaction'] = async (owner, callback) => {
      assert.equal(owner, userId);
      return callback(transaction);
    };
    t.mock.method(accountSecurityStore, 'transaction', run);
    t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
      const path = new URL(url).pathname;
      calls.push(path);
      if (path.endsWith('/account/my-profile'))
        return Response.json({ success: true, data: profile });
      const body = JSON.parse(String(init?.body)) as Record<string, string>;
      assert.equal(init?.method, 'POST');
      assert.equal(init?.cache, 'no-store');
      if (path.endsWith('/auth/user-login')) {
        assert.equal(body.email, profile.email);
        if (!acceptedPasswords.has(body.password))
          return Response.json({ success: false }, { status: 401 });
        return Response.json({
          success: true,
          data: { access: jwt('access', userId), refresh: jwt('refresh', userId, 3600) },
        });
      }
      if (path.endsWith('/account/password-reset-otp')) {
        assert.deepEqual(body, { email: profile.email });
        return Response.json({ success: true });
      }
      assert.ok(path.endsWith('/account/forgotten-password-reset'));
      assert.deepEqual(body, {
        email: profile.email,
        otp: '123456',
        password: input.newPassword,
      });
      return Response.json({ success: resetStatus === 200 }, { status: resetStatus });
    });
    const cookie = `${await cookieHeader(userId)}; ${ACCOUNT_SECURITY_COOKIE}=${browser}`;
    const started = await inRequest(request('/profile/settings', cookie, 'POST'), () =>
      beginPasswordChange(input),
    );
    if (!started.success) assert.fail(started.error);
    const challengeId = started.data.challengeId;
    assert.equal(challenges.get(challengeId)?.state, 'code_sent');
    return {
      cookie,
      input: { ...input, challengeId, code: '123456' },
      challenges,
      calls,
      allowReplacementLogin: () => acceptedPasswords.add(input.newPassword),
    };
  }

  test('account password route rejects cross-origin, malformed and oversized bodies before account work', async (t) => {
    setup(t);
    const mock = t.mock.method(globalThis, 'fetch', async () => {
      throw new Error('Invalid requests must not reach Django.');
    });
    for (const [req, status] of [
      [accountPasswordRequest({}, '', 'https://evil.test'), 403],
      [accountPasswordRequest('not json'), 400],
      [accountPasswordRequest('x'.repeat(8193)), 413],
    ] as const) {
      const response = await changePassword(req);
      assert.equal(response.status, status);
      assert.equal(response.headers.get('Cache-Control'), 'private, no-store');
      assert.equal(response.headers.has('Set-Cookie'), false);
    }
    assert.equal(mock.mock.callCount(), 0);
  });

  test('confirmed account password change expires both admin paths and browser binding, cancelling refresh', async (t) => {
    setup(t);
    const fixture = await accountPasswordFixture(t, 'account-password-success');
    const req = accountPasswordRequest(fixture.input, fixture.cookie);
    const response = await inRequest(req, async (store) => {
      const before = store.mutableCookies.getAll();
      const refresh = await getServerRefreshToken();
      assert.ok(refresh);
      const result = await changePassword(req);
      assert.deepEqual(
        store.mutableCookies.getAll(),
        before,
        'Do not trigger name-keyed mutable-cookie merging.',
      );
      assert.throws(() => assertSessionRefreshActive(refresh), /session expired/);
      return result;
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { success: true, data: { signInRequired: true } });
    const expired = response.headers.getSetCookie();
    assert.equal(expired.length, 5);
    for (const name of ['session', 'refreshToken', ACCOUNT_SECURITY_COOKIE])
      assert.ok(
        expired.some((value) => value.startsWith(`${name}=`) && value.includes('Max-Age=0')),
      );
    const admin = expired.filter((value) => value.startsWith('admin_session='));
    assert.equal(admin.length, 2);
    assert.ok(admin.some((value) => /Path=\/admin;/.test(value)));
    assert.ok(admin.some((value) => /Path=\/;/.test(value)));
    assert.equal(fixture.challenges.get(fixture.input.challengeId)?.state, 'completed');
    assert.equal(
      fixture.calls.filter((path) => path.endsWith('/account/forgotten-password-reset')).length,
      1,
    );
  });

  test('password completion never refreshes cookies when access is missing', async (t) => {
    setup(t);
    const fixture = await accountPasswordFixture(t, 'account-password-no-access');
    const cookie = fixture.cookie
      .split('; ')
      .filter((value) => !value.startsWith('session='))
      .join('; ');
    const before = fixture.calls.length;
    const req = accountPasswordRequest(fixture.input, cookie);
    const response = await inRequest(req, () => changePassword(req));
    assert.equal(response.status, 401);
    assert.equal(response.headers.has('Set-Cookie'), false);
    assert.equal(fixture.calls.length, before);
    assert.equal(fixture.challenges.get(fixture.input.challengeId)?.state, 'code_sent');
  });

  test('password result reconciliation after binding expiry signs out without mutable-cookie merging or another reset', async (t) => {
    setup(t);
    const fixture = await accountPasswordFixture(t, 'account-password-resume', 503);
    const initial = accountPasswordRequest(fixture.input, fixture.cookie);
    assert.equal((await inRequest(initial, () => changePassword(initial))).status, 409);
    fixture.allowReplacementLogin();
    const cookie = fixture.cookie
      .split('; ')
      .filter((value) => !value.startsWith(`${ACCOUNT_SECURITY_COOKIE}=`))
      .join('; ');
    const req = accountPasswordRequest(
      {
        operation: 'reconcile',
        challengeId: fixture.input.challengeId,
        newPassword: fixture.input.newPassword,
      },
      cookie,
    );
    const response = await inRequest(req, async (store) => {
      const before = store.mutableCookies.getAll();
      const result = await changePassword(req);
      assert.deepEqual(store.mutableCookies.getAll(), before);
      return result;
    });
    assert.equal(response.status, 200);
    assert.equal(
      response.headers.getSetCookie().filter((value) => value.startsWith('admin_session=')).length,
      2,
    );
    assert.equal(fixture.challenges.get(fixture.input.challengeId)?.state, 'completed');
    assert.equal(
      fixture.calls.filter((path) => path.endsWith('/account/forgotten-password-reset')).length,
      1,
    );
  });

  test('wrong current account password leaves cookies and the pending challenge intact', async (t) => {
    setup(t);
    const fixture = await accountPasswordFixture(t, 'account-password-wrong-proof');
    const req = accountPasswordRequest(
      { ...fixture.input, currentPassword: 'Wrong-only-Password9!' },
      fixture.cookie,
    );
    const response = await inRequest(req, () => changePassword(req));
    assert.equal(response.status, 400);
    assert.equal(response.headers.has('Set-Cookie'), false);
    assert.equal(fixture.challenges.get(fixture.input.challengeId)?.state, 'code_sent');
    assert.equal(
      fixture.calls.some((path) => path.endsWith('/account/forgotten-password-reset')),
      false,
    );
  });

  test('rejected or uncertain account password mutations never expire cookies or report success', async (t) => {
    setup(t);
    for (const [upstream, expectedStatus, expectedState] of [
      [400, 400, 'code_sent'],
      [503, 409, 'uncertain'],
    ] as const) {
      await t.test(`upstream ${upstream}`, async (subtest) => {
        const fixture = await accountPasswordFixture(
          subtest,
          `account-password-${upstream}`,
          upstream,
        );
        const req = accountPasswordRequest(fixture.input, fixture.cookie);
        const response = await inRequest(req, () => changePassword(req));
        assert.equal(response.status, expectedStatus);
        assert.equal((await response.json()).success, false);
        assert.equal(response.headers.has('Set-Cookie'), false);
        assert.equal(fixture.challenges.get(fixture.input.challengeId)?.state, expectedState);
      });
    }
  });

  test('normal logout also expires an existing account-security browser binding', async (t) => {
    setup(t);
    t.mock.method(globalThis, 'fetch', async () => {
      throw new Error('offline');
    });
    const cookie = `${await cookieHeader('binding-logout')}; ${ACCOUNT_SECURITY_COOKIE}=${'b'.repeat(43)}`;
    const req = request('/next-api/logout', cookie, 'POST');
    const response = await inRequest(req, () => POST(req));
    assert.equal(response.status, 200);
    assert.ok(
      response.headers
        .getSetCookie()
        .some(
          (value) => value.startsWith(`${ACCOUNT_SECURITY_COOKIE}=`) && value.includes('Max-Age=0'),
        ),
    );
  });

  test('shop protected destinations use public paths on .shop and prefixes on .org', async (t) => {
    setup(t);
    const shop = new NextRequest('https://codexchristi.shop/shop/account-overview', {
      headers: { host: 'codexchristi.shop', 'x-forwarded-proto': 'https' },
    });
    const shopUrl = new URL((await redirectExpSessionToLoginPage(shop)).headers.get('Location')!);
    assert.equal(shopUrl.pathname, '/auth/login');
    assert.equal(shopUrl.searchParams.get('next'), '/account-overview');
    const orgUrl = new URL(
      (await redirectExpSessionToLoginPage(request('/shop/account-overview'))).headers.get(
        'Location',
      )!,
    );
    assert.equal(orgUrl.pathname, '/shop/auth/login');
    assert.equal(orgUrl.searchParams.get('next'), '/shop/account-overview');
  });

  test('a normal login does not bypass admin unlock', async (t) => {
    setup(t);
    const response = await protectAdminRouteMiddleware(
      request('/admin/shop', await cookieHeader()),
    );
    assert.equal(new URL(response.headers.get('Location')!).pathname, '/admin/unlock');
  });

  test('read-only fetch never tries to refresh or write cookies', async (t) => {
    setup(t);
    const mock = t.mock.method(globalThis, 'fetch', async () => Response.json({}));
    await inRequest(request('/profile'), () =>
      assert.rejects(authenticatedDjangoFetch('/account/my-profile'), /Sign in again/),
    );
    assert.equal(mock.mock.callCount(), 0);
  });

  test('the admin render profile reader does not call a writable action on upstream 401', async (t) => {
    setup(t);
    const mock = t.mock.method(globalThis, 'fetch', async () => Response.json({}, { status: 401 }));
    await inRequest(request('/admin', await cookieHeader('render-only')), async (store) => {
      store.phase = 'render';
      assert.equal(await getUser(), undefined);
      assert.equal(store.mutableCookies.get('session')?.value === '', false);
    });
    assert.equal(mock.mock.callCount(), 1);
  });

  test('account layout snapshot is read-only, contains no tokens and makes no upstream request', async (t) => {
    setup(t);
    const mock = t.mock.method(globalThis, 'fetch', async () => {
      throw new Error('No upstream request expected');
    });
    await inRequest(request('/profile', await cookieHeader('bootstrap-user')), async (store) => {
      store.phase = 'render';
      const snapshot = await getServerAuthSnapshot();
      assert.equal(snapshot.user_id, 'bootstrap-user');
      assert.equal(snapshot.status, 'authenticated');
      assert.deepEqual(Object.keys(snapshot).sort(), [
        'expiresAt',
        'isAuthenticated',
        'status',
        'user_id',
      ]);
      assert.equal(store.mutableCookies.get('session')?.value === '', false);
    });
    assert.equal(mock.mock.callCount(), 0);
  });

  test('authenticated reads refresh once after 401 and forward only the server token', async (t) => {
    setup(t);
    const calls: string[] = [];
    t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
      calls.push(url);
      if (url.endsWith('/auth/token/refresh'))
        return Response.json({ access: jwt('access'), refresh: jwt('refresh', 'user-a', 3600) });
      assert.ok(new Headers(init?.headers).get('Authorization')?.startsWith('Bearer '));
      return Response.json({}, { status: calls.length === 1 ? 401 : 200 });
    });
    await inRequest(request('/profile', await cookieHeader()), async () => {
      assert.equal(
        (await authenticatedDjangoFetch('/account/my-profile', {}, { writable: true })).status,
        200,
      );
    });
    assert.deepEqual(
      calls.map((value) => new URL(value).pathname),
      ['/api/v1/account/my-profile', '/api/v1/auth/token/refresh', '/api/v1/account/my-profile'],
    );
  });

  test('403/404 are not treated as logout and a non-allowlisted mutation is not retried', async (t) => {
    setup(t);
    for (const status of [403, 404, 401]) {
      const fetchMock = t.mock.method(globalThis, 'fetch', async () =>
        Response.json({}, { status }),
      );
      await inRequest(
        request('/profile', await cookieHeader(`status-${status}`)),
        async (store) => {
          const result = authenticatedDjangoFetch(
            '/account/my-profile-update',
            { method: 'PATCH' },
            { writable: true },
          );
          if (status === 404) assert.equal((await result).status, 404);
          else
            await assert.rejects(
              result,
              (error) => (error as { status: number }).status === status,
            );
          assert.equal(store.mutableCookies.get('session')?.value === '', status === 401);
        },
      );
      assert.equal(fetchMock.mock.callCount(), 1);
      fetchMock.mock.restore();
    }
  });

  test('production reuses one admin Prisma client without querying a database', async (t) => {
    setup(t);
    setEnv(t, 'NEON_ADMIN_OPS_LEDGER_POOLED_URL', 'postgresql://test:test@127.0.0.1:1/test');
    assert.equal(getAdminOpsLedgerPrisma(), getAdminOpsLedgerPrisma());
  });

  test('the general profile action refuses email edits before making any upstream request', async (t) => {
    setup(t);
    const mock = t.mock.method(globalThis, 'fetch', async () => {
      throw new Error('An unverified email must not reach Django.');
    });
    for (const includeName of [false, true]) {
      const form = new FormData();
      form.set('email', 'new+account@example.test');
      if (includeName) form.set('first_name', 'Updated');
      const result = await inRequest(
        request('/profile/settings', await cookieHeader('email-edit-user'), 'POST'),
        () => updateMyProfile(form),
      );
      assert.equal(result.success, false);
      if (!result.success) {
        assert.equal(result.code, 'invalid_input');
        assert.match(result.error, /Security/);
      }
    }
    assert.equal(mock.mock.callCount(), 0);
  });

  test('ordinary profile edits check current availability and send only the changed fields', async (t) => {
    setup(t);
    const profile = { id: 'profile-edit-user', email: 'old@example.test', first_name: 'Original' };
    const updatedProfile = { ...profile, first_name: 'Updated' };
    const calls: string[] = [];
    const mock = t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
      calls.push(new URL(url).pathname);
      if (url.endsWith('/account/my-profile')) {
        assert.equal(init?.method, undefined);
        return Response.json({ success: true, data: profile });
      }
      assert.ok(url.endsWith('/account/my-profile-update'));
      assert.equal(init?.method, 'PATCH');
      assert.equal(init?.cache, 'no-store');
      assert.ok(new Headers(init?.headers).get('Authorization')?.startsWith('Bearer '));
      assert.ok(init?.body instanceof FormData);
      assert.deepEqual(Object.fromEntries(init.body), { first_name: 'Updated' });
      return Response.json({ success: true, data: updatedProfile });
    });
    const form = new FormData();
    form.set('first_name', 'Updated');
    const result = await inRequest(
      request('/profile', await cookieHeader(profile.id), 'POST'),
      () => updateMyProfile(form),
    );
    assert.deepEqual(result, { success: true, data: updatedProfile });
    assert.deepEqual(calls, ['/api/v1/account/my-profile', '/api/v1/account/my-profile-update']);
    assert.equal(mock.mock.callCount(), 2);
  });

  test('unchanged or reverted email has no pending edit and an invalid address fails validation', () => {
    const profile = { id: 'email-edit-user', email: 'old@example.test' };
    useUserMainProfileStore.getState().setUserMainProfile(profile);
    useEditUserMainProfileStore.getState().clearEditData();
    try {
      useEditUserMainProfileStore.getState().updateUserEditField('email', profile.email);
      assert.equal(useEditUserMainProfileStore.getState().userEditData, null);

      useEditUserMainProfileStore.getState().updateUserEditField('email', 'new@example.test');
      assert.deepEqual(useEditUserMainProfileStore.getState().userEditData, {
        email: 'new@example.test',
      });
      useEditUserMainProfileStore.getState().updateUserEditField('email', profile.email);
      assert.equal(useEditUserMainProfileStore.getState().userEditData, null);

      for (const email of ['invalid-email', '']) {
        useEditUserMainProfileStore.getState().updateUserEditField('email', email);
        assert.deepEqual(useEditUserMainProfileStore.getState().userEditData, { email });
        const result = PatchUserProfileSchema.safeParse(
          useEditUserMainProfileStore.getState().userEditData,
        );
        assert.equal(result.success, false);
        if (!result.success) assert.equal(result.error.issues[0]?.path[0], 'email');
      }
    } finally {
      useEditUserMainProfileStore.getState().clearEditData();
      useUserMainProfileStore.getState().clearProfile();
    }
  });

  test('a late profile response cannot repopulate the previous account after switching users', async (t) => {
    setup(t);
    useAuthStore.getState().setSessionState({ isAuthenticated: true, user_id: 'user-a' });
    useUserMainProfileStore.getState().clearProfile();
    let resolve!: (response: Response) => void;
    const fetchMock = t.mock.method(
      globalThis,
      'fetch',
      () =>
        new Promise<Response>((done) => {
          resolve = done;
        }),
    );
    await inRequest(request('/profile', await cookieHeader()), async () => {
      const pending = useUserMainProfileStore.getState().setProfileFromServer();
      const sameRequest = useUserMainProfileStore.getState().setProfileFromServer();
      while (!resolve) await new Promise(setImmediate);
      assert.equal(fetchMock.mock.callCount(), 1);
      useAuthStore.getState().setSessionState({ isAuthenticated: true, user_id: 'user-b' });
      useUserMainProfileStore.getState().clearProfile();
      resolve(Response.json({ success: true, data: { id: 'user-a', email: 'a@example.com' } }));
      await Promise.all([pending, sameRequest]);
      assert.equal(useUserMainProfileStore.getState().userMainProfile, null);
    });
    useAuthStore.getState().setSessionState({ isAuthenticated: false, user_id: null });
  });

  test('a missing shop profile or backend outage leaves the login intact', async (t) => {
    setup(t);
    for (const status of [404, 503]) {
      useAuthStore.getState().setSessionState({ isAuthenticated: true, user_id: 'user-a' });
      const mock = t.mock.method(globalThis, 'fetch', async () =>
        Response.json({ success: false, message: 'Profile unavailable.' }, { status }),
      );
      await inRequest(request('/shop/account-overview', await cookieHeader()), () =>
        useUserShopProfile.getState().setProfileFromServer(),
      );
      assert.equal(useAuthStore.getState().isAuthenticated, true);
      assert.equal(useUserShopProfile.getState().isLoading, false);
      assert.equal(useUserShopProfile.getState().userShopProfile, null);
      assert.ok(useUserShopProfile.getState().error);
      mock.mock.restore();
    }
    useAuthStore.getState().setSessionState({ isAuthenticated: false, user_id: null });
  });

  test('temporary profile failures preserve the same owner cache and unsaved edits', async (t) => {
    setup(t);
    useAuthStore.getState().setSessionState({ isAuthenticated: true, user_id: 'user-a' });
    const profile = { id: 'user-a', email: 'a@example.com', first_name: 'Original' };
    const edits = { first_name: 'Unsaved' };
    useUserMainProfileStore.getState().setUserMainProfile(profile);
    useEditUserMainProfileStore.getState().setUserEditData(edits);
    t.mock.method(globalThis, 'fetch', async () =>
      Response.json({ success: false }, { status: 503 }),
    );
    await inRequest(request('/profile', await cookieHeader()), () =>
      useUserMainProfileStore.getState().setProfileFromServer(),
    );
    useAuthStore
      .getState()
      .setSessionState({ isAuthenticated: false, user_id: null, status: 'unavailable' });
    await useUserMainProfileStore.getState().setProfileFromServer();
    assert.deepEqual(useUserMainProfileStore.getState().userMainProfile, profile);
    assert.deepEqual(useEditUserMainProfileStore.getState().userEditData, edits);
    assert.equal(useAuthStore.getState().accountOwnerId, 'user-a');
    useEditUserMainProfileStore.getState().clearEditData();
    useUserMainProfileStore.getState().clearProfile();
    useAuthStore.getState().setSessionState({ isAuthenticated: false, user_id: null });
  });
});

describe('Browser sign-in and sign-out', () => {
  test('HTTP LAN tabs without secure-context UUID support still publish stable auth notifications', (t) => {
    const cryptoDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
    const channelDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'BroadcastChannel');
    const windowDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'window');
    t.after(() => {
      for (const [key, descriptor] of [
        ['crypto', cryptoDescriptor],
        ['BroadcastChannel', channelDescriptor],
        ['window', windowDescriptor],
      ] as const) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else Reflect.deleteProperty(globalThis, key);
      }
    });

    // Insecure LAN origins expose crypto without randomUUID, unlike localhost/HTTPS.
    Object.defineProperty(globalThis, 'crypto', { configurable: true, value: {} });
    const messages: Array<{ type: string; source: string }> = [];
    Object.defineProperty(globalThis, 'BroadcastChannel', {
      configurable: true,
      value: class {
        postMessage(message: { type: string; source: string }) {
          messages.push(message);
        }
        close() {}
      },
    });
    const clientId = getAuthClientId();
    assert.ok(clientId.length > 8);
    assert.equal(getAuthClientId(), clientId);
    publishSessionChange('login');
    assert.equal(messages.length, 1);
    assert.equal(messages[0].source, clientId);
    assert.equal(messages[0].type, 'login');

    Object.defineProperty(globalThis, 'BroadcastChannel', { configurable: true, value: undefined });
    const stored = new Map<string, string>();
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: { localStorage: { setItem: (key: string, value: string) => stored.set(key, value) } },
    });
    publishSessionChange('logout');
    const fallback = JSON.parse(stored.get('codex-auth-event')!);
    assert.equal(fallback.source, clientId);
    assert.equal(fallback.type, 'logout');
  });

  test('only an established guest session can continue checkout through sign-in', () => {
    assert.equal(isGuestSession({ accountOwnerId: null, status: 'anonymous' }), true);
    for (const status of ['unknown', 'unavailable', 'authenticated'])
      assert.equal(isGuestSession({ accountOwnerId: null, status }), false);
    assert.equal(isGuestSession({ accountOwnerId: 'account-a', status: 'anonymous' }), false);
  });

  test('guest sign-in keeps delivery and verification, while normal account cleanup clears them', async () => {
    useShopCheckoutStore.getState().setEmail('guest@example.test');
    useDjangoOrderIntentStore
      .getState()
      .setDjangoOrderIntent({ djangoOrderIntentOrderId: 'guest-order' });
    await clearPrivateClientState({ preserveGuestCheckout: true });
    assert.equal(useShopCheckoutStore.getState().email, 'guest@example.test');
    assert.equal(useDjangoOrderIntentStore.getState().djangoOrderIntentOrderId, 'guest-order');
    await clearPrivateClientState();
    assert.equal(useShopCheckoutStore.getState().email, '');
    assert.equal(useDjangoOrderIntentStore.getState().djangoOrderIntentOrderId, '');
  });
});

describe('Password reset', () => {
  const input = {
    email: 'reset@example.test',
    otp: '123456',
    password: 'Synthetic-only-Password9!',
  };
  function setSignedInState(t: TestContext) {
    useAuthStore.getState().setSessionState({ isAuthenticated: true, user_id: 'reset-user' });
    useUserMainProfileStore.getState().setUserMainProfile({ id: 'reset-user', email: input.email });
    useEditUserMainProfileStore.getState().setUserEditData({ first_name: 'Unsaved' });
    t.after(async () => {
      await clearPrivateClientState();
      useAuthStore.getState().setSessionState({ isAuthenticated: false, user_id: null });
    });
  }

  test('confirmed password reset clears private state and notifies same-origin tabs', async (t) => {
    setSignedInState(t);
    const generation = getAuthGeneration();
    const messages: Array<{ type: string }> = [];
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'BroadcastChannel');
    t.after(() => {
      if (descriptor) Object.defineProperty(globalThis, 'BroadcastChannel', descriptor);
      else Reflect.deleteProperty(globalThis, 'BroadcastChannel');
    });
    Object.defineProperty(globalThis, 'BroadcastChannel', {
      configurable: true,
      value: class {
        postMessage(message: { type: string }) {
          messages.push(message);
        }
        close() {}
      },
    });
    const mock = t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
      assert.equal(url, '/next-api/auth/password-reset');
      assert.equal(init?.method, 'POST');
      assert.equal(init?.credentials, 'same-origin');
      assert.deepEqual(JSON.parse(init?.body as string), input);
      return Response.json({ success: true });
    });
    assert.deepEqual(await resetPasswordAndSignOut(input), { success: true });
    assert.equal(useAuthStore.getState().status, 'anonymous');
    assert.equal(useAuthStore.getState().accountOwnerId, null);
    assert.equal(useUserMainProfileStore.getState().userMainProfile, null);
    assert.ok(!Object.keys(useEditUserMainProfileStore.getState().userEditData ?? {}).length);
    assert.ok(getAuthGeneration() > generation);
    assert.equal(messages.length, 1);
    assert.equal(messages[0].type, 'logout');
    assert.equal(mock.mock.callCount(), 1);
  });

  test('failed or unconfirmed reset leaves the current browser identity and draft intact', async (t) => {
    setSignedInState(t);
    const generation = getAuthGeneration();
    for (const failure of ['rejected', 'network', 'malformed']) {
      const mock = t.mock.method(globalThis, 'fetch', async () => {
        if (failure === 'network') throw new Error('offline');
        if (failure === 'malformed')
          return new Response('<html>Bad gateway</html>', { status: 502 });
        return Response.json({ success: false, error: 'Code not accepted.' }, { status: 400 });
      });
      const result = await resetPasswordAndSignOut(input);
      assert.equal(result.success, false);
      assert.equal(useAuthStore.getState().isAuthenticated, true);
      assert.equal(useAuthStore.getState().accountOwnerId, 'reset-user');
      assert.deepEqual(useEditUserMainProfileStore.getState().userEditData, {
        first_name: 'Unsaved',
      });
      assert.equal(getAuthGeneration(), generation);
      mock.mock.restore();
    }
  });
});

describe('Client session recovery', () => {
  const signedIn = (id = 'a', ttl = 60_000): AuthSessionState => ({
    isAuthenticated: true,
    user_id: id,
    expiresAt: Date.now() + ttl,
    status: 'authenticated',
  });
  const unavailable: AuthSessionState = {
    isAuthenticated: false,
    user_id: null,
    status: 'unavailable',
  };
  const anonymous: AuthSessionState = {
    isAuthenticated: false,
    user_id: null,
    status: 'anonymous',
  };
  const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
  async function advance(t: TestContext, ms: number) {
    t.mock.timers.tick(ms);
    await flush();
  }
  function clock(t: TestContext) {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100_000 });
  }

  test('unchanged expiry after proactive failure retries three times, then stops and hides expired access', async (t) => {
    clock(t);
    const initial = signedIn('a', 20_000);
    let calls = 0;
    const store = createAuthStore(async () => {
      calls++;
      return initial.expiresAt! > Date.now() ? { ...initial, retryable: true } : unavailable;
    });
    store.getState().seedServerSession(initial);
    const generation = getAuthGeneration();
    const monitor = startSessionMonitor(store, { isVisible: () => true, checkOnStart: false });
    t.after(monitor.stop);
    await advance(t, 5_000);
    assert.equal(calls, 1);
    await advance(t, 2_000);
    assert.equal(calls, 2);
    await advance(t, 5_000);
    assert.equal(calls, 3);
    await advance(t, 8_000);
    assert.equal(store.getState().status, 'unavailable');
    assert.equal(store.getState().isAuthenticated, false);
    assert.equal(store.getState().accountOwnerId, 'a');
    assert.equal(getAuthGeneration(), generation);
    await advance(t, 7_000);
    assert.equal(calls, 4);
    await advance(t, 120_000);
    assert.equal(calls, 4);
    assert.equal(store.getState().nextRetryAt, null);
  });

  test('successful retry resets backoff and schedules the new expiry', async (t) => {
    clock(t);
    let calls = 0;
    const initial = signedIn('a', 20_000);
    const store = createAuthStore(async () =>
      ++calls === 1 ? { ...initial, retryable: true } : signedIn(),
    );
    store.getState().seedServerSession(initial);
    const monitor = startSessionMonitor(store, { isVisible: () => true, checkOnStart: false });
    t.after(monitor.stop);
    await advance(t, 5_000);
    await advance(t, 2_000);
    assert.equal(calls, 2);
    assert.equal(store.getState().retryCount, 0);
    assert.equal(store.getState().nextRetryAt, null);
    await advance(t, 44_000);
    assert.equal(calls, 2);
    await advance(t, 1_000);
    assert.equal(calls, 3);
  });

  test('hidden tabs do not retry; resume checks actual expiry and recovers', async (t) => {
    clock(t);
    let visible = true;
    let calls = 0;
    const store = createAuthStore(async () => {
      calls++;
      return signedIn();
    });
    store.getState().seedServerSession(signedIn('a', 20_000));
    const monitor = startSessionMonitor(store, { isVisible: () => visible, checkOnStart: false });
    t.after(monitor.stop);
    visible = false;
    monitor.resume();
    await advance(t, 30_000);
    assert.equal(calls, 0);
    visible = true;
    monitor.resume();
    assert.equal(store.getState().isAuthenticated, false);
    await flush();
    assert.equal(calls, 1);
    assert.equal(store.getState().status, 'authenticated');
  });

  test('a server-bootstrap page skips its initial action regardless of provider mount order', async (t) => {
    clock(t);
    let calls = 0;
    const store = createAuthStore(async () => {
      calls++;
      return signedIn();
    });
    const monitor = startSessionMonitor(store, { isVisible: () => true, checkOnStart: false });
    t.after(monitor.stop);
    await flush();
    assert.equal(calls, 0);
    store.getState().seedServerSession(signedIn());
    monitor.resume();
    await flush();
    assert.equal(calls, 0);
    await advance(t, 44_000);
    assert.equal(calls, 0);
    await advance(t, 1_000);
    assert.equal(calls, 1);
  });

  test('public-page checks and focus events share one pending request', async (t) => {
    clock(t);
    let resolve!: (value: AuthSessionState) => void;
    let calls = 0;
    const store = createAuthStore(() => {
      calls++;
      return new Promise((done) => {
        resolve = done;
      });
    });
    const monitor = startSessionMonitor(store, { isVisible: () => true });
    t.after(monitor.stop);
    monitor.resume();
    monitor.resume();
    assert.equal(calls, 1);
    resolve(signedIn());
    await flush();
    monitor.resume();
    await flush();
    assert.equal(calls, 1);
  });

  test('expiry hides content even while a session request is pending', async (t) => {
    clock(t);
    let resolve!: (value: AuthSessionState) => void;
    const store = createAuthStore(
      () =>
        new Promise((done) => {
          resolve = done;
        }),
    );
    store.getState().seedServerSession(signedIn('a', 20_000));
    const monitor = startSessionMonitor(store, { isVisible: () => true, checkOnStart: false });
    t.after(monitor.stop);
    await advance(t, 5_000);
    assert.equal(store.getState().isRefreshing, true);
    await advance(t, 15_000);
    assert.equal(accountViewState(store.getState()).visible, false);
    assert.equal(accountViewState(store.getState()).retainContent, true);
    resolve(signedIn());
    await flush();
    assert.equal(accountViewState(store.getState()).visible, true);
  });

  test('outage and same-owner recovery retain the account generation; actual logout/account switch invalidate it', (t) => {
    clock(t);
    const store = createAuthStore(async () => unavailable);
    store.getState().seedServerSession(signedIn());
    const generation = getAuthGeneration();
    store.getState().setSessionState(unavailable);
    assert.equal(store.getState().accountOwnerId, 'a');
    assert.equal(store.getState().userSessionInfo, null);
    assert.equal(getAuthGeneration(), generation);
    store.getState().setSessionState(signedIn());
    assert.equal(getAuthGeneration(), generation);
    store.getState().setSessionState(signedIn('b'));
    assert.ok(getAuthGeneration() > generation);
    store.getState().setSessionState(anonymous);
    assert.equal(store.getState().accountOwnerId, null);
    assert.equal(accountViewState(store.getState()).retainContent, false);
  });

  test('expired or cached bootstraps never resurrect a confirmed logout or overwrite another account', (t) => {
    clock(t);
    const store = createAuthStore();
    const cached = signedIn();
    store.getState().setSessionState(anonymous);
    store.getState().seedServerSession(cached);
    assert.equal(store.getState().status, 'anonymous');
    assert.equal(accountViewState(store.getState(), cached).visible, false);
    store.getState().setSessionState(signedIn('b'));
    store.getState().seedServerSession(cached);
    assert.equal(store.getState().accountOwnerId, 'b');
    const cold = createAuthStore();
    cold.getState().seedServerSession(signedIn('a', -1));
    assert.equal(cold.getState().isAuthenticated, false);
  });

  test('an older pending check cannot overwrite a fresh bootstrap or later logout', async (t) => {
    clock(t);
    let resolve!: (value: AuthSessionState) => void;
    const store = createAuthStore(
      () =>
        new Promise((done) => {
          resolve = done;
        }),
    );
    const pending = store.getState().refreshAuthState();
    store.getState().seedServerSession(signedIn());
    resolve(anonymous);
    await pending;
    assert.equal(store.getState().isAuthenticated, true);
    const pendingAgain = store.getState().refreshAuthState();
    store.getState().setSessionState(anonymous);
    resolve(signedIn());
    await pendingAgain;
    assert.equal(store.getState().status, 'anonymous');
  });

  test('manual retry resets an exhausted budget without clearing the owner', async (t) => {
    clock(t);
    const store = createAuthStore(async () => unavailable);
    store.getState().seedServerSession(signedIn());
    for (let i = 0; i < 4; i++) await store.getState().refreshAuthState();
    assert.equal(store.getState().nextRetryAt, null);
    await store.getState().refreshAuthState({ resetRetries: true });
    assert.equal(store.getState().retryCount, 1);
    assert.equal(store.getState().nextRetryAt, Date.now() + 2_000);
    assert.equal(store.getState().accountOwnerId, 'a');
  });

  test('cold account rendering uses safe bootstrap immediately; unavailable state keeps a hidden owner-keyed subtree', (t) => {
    clock(t);
    const store = createAuthStore();
    const bootstrap = signedIn();
    assert.equal(accountViewState(store.getState(), bootstrap).visible, true);
    assert.equal(store.getState().status, 'unknown');
    store.getState().seedServerSession(bootstrap);
    const before = accountViewState(store.getState());
    store.getState().setSessionState(unavailable);
    const outage = accountViewState(store.getState());
    assert.equal(outage.ownerId, before.ownerId);
    assert.equal(outage.retainContent, true);
    assert.equal(outage.visible, false);
    store.getState().setSessionState(signedIn('b'));
    assert.notEqual(accountViewState(store.getState()).ownerId, before.ownerId);
  });

  test('only the two protected account surfaces skip startup checks; public catalog paths stay independent', () => {
    for (const path of [
      '/profile',
      '/profile/edit',
      '/shop/account-overview',
      '/account-overview/shipping-address',
    ])
      assert.equal(isBootstrappedAccountPath(path), true);
    for (const path of ['/shop', '/shop/product/x', '/shop/checkout', '/profiles', '/auth/sign-in'])
      assert.equal(isBootstrappedAccountPath(path), false);
  });
});

describe('Release verification', () => {
  const root = new URL('../../../', import.meta.url);

  function workflowJob(workflow: string, name: string) {
    const jobs = [...workflow.matchAll(/^  ([\w-]+):[ \t]*$/gm)];
    const index = jobs.findIndex((job) => job[1] === name);
    assert.ok(index >= 0, `The workflow must define the ${name} job.`);
    return workflow.slice(jobs[index].index, jobs[index + 1]?.index);
  }

  function assertDependency(job: string, name: string, dependency: string) {
    const needs = job.match(/^    needs:[ \t]*(.+)$/m)?.[1] ?? '';
    const dependencies = needs
      .replace(/[ \t]+#.*$/, '')
      .replace(/^\[|\]$/g, '')
      .split(',')
      .map((value) => value.trim().replace(/^['"]|['"]$/g, ''));
    assert.ok(dependencies.includes(dependency), `${name} must depend on ${dependency}.`);
  }

  function workflowStep(job: string, name: string) {
    const prefix = `      - name: ${name}\n`;
    const start = job.indexOf(prefix);
    assert.ok(start >= 0, `The workflow must run ${name}.`);
    assert.equal(job.indexOf(prefix, start + prefix.length), -1, `The workflow must run ${name} exactly once.`);
    const next = job.indexOf('\n      - ', start + prefix.length);
    const end = next < 0 ? job.length : next;
    return { start, end, body: job.slice(start, end) };
  }

  // Move complete steps, including their ids, conditions and commands. A label
  // substitution that assumes the next YAML field is `if:` can accidentally
  // remove the verification step instead of testing its position.
  function swapWorkflowSteps(workflow: string, jobName: string, firstName: string, secondName: string) {
    const job = workflowJob(workflow, jobName);
    const first = workflowStep(job, firstName);
    const second = workflowStep(job, secondName);
    assert.ok(first.end <= second.start, 'Expected distinct steps in their original order.');
    return workflow.replace(job, () => job.slice(0, first.start) + second.body +
      job.slice(first.end, second.start) + first.body + job.slice(second.end));
  }

  function assertRequiredStep(step: string) {
    assert.doesNotMatch(step, /^        (?:if|continue-on-error):/m,
      'Mandatory checks must not be skipped or allowed to fail.');
  }

  const protectedPush = [
    "github.event_name == 'push'",
    "github.repository == 'Codex-Christi/codex_christi_frontend'",
    "github.ref == 'refs/heads/main'",
    'github.ref_protected',
    "github.run_attempt == '1'",
    "vars.LEASEWEB_FRONTEND_STAGE_ENABLED == 'true'",
  ];
  const stagingCondition = "        if: env.STAGE_REQUESTED == 'true'";

  function assertWorkflowSafeguards(workflow: string) {
    const verify = workflowJob(workflow, 'verify');
    const build = workflowJob(workflow, 'container-build');
    const auth = workflowStep(verify, 'Authentication safeguards').body;
    assert.match(auth, /^[ \t]+run: yarn test:auth[ \t]*$/m, 'verify must run the auth suite.');
    assertRequiredStep(auth);
    assert.doesNotMatch(verify, /^    (?:if|continue-on-error):/m, 'The verification job is mandatory.');
    assertDependency(build, 'container-build', 'verify');
    assert.doesNotMatch(build, /^    (?:if|continue-on-error):/m, 'The image build job is mandatory.');
    const imageBuild = workflowStep(build, 'Build both revision-tagged images without application configuration');
    const loadedImages = workflowStep(build, 'Verify and identify the locally loaded image pair');
    const imageChecks = workflowStep(build, 'Verify the exact built images offline');
    const packageImages = workflowStep(build, 'Package exactly the tested image pair for staging');
    const authentication = workflowStep(build, 'Prepare pinned SSH host authentication');
    const stage = workflowStep(build, 'Submit the checked image pair to the private inbox');
    const steps = [imageBuild, loadedImages, imageChecks, packageImages, authentication, stage];
    assert.deepEqual(steps.map((step) => step.start), steps.map((step) => step.start).sort((a, b) => a - b),
      'Image creation and verification must precede packaging and staging.');
    assertRequiredStep(imageBuild.body);
    assertRequiredStep(loadedImages.body);
    assertRequiredStep(imageChecks.body);
    assert.ok(build.split('\n').includes(`      STAGE_REQUESTED: \${{ ${protectedPush.join(' && ')} }}`),
      'The staging flag must require an enabled push to protected main.');
    for (const step of [packageImages, authentication, stage]) {
      assert.ok(step.body.split('\n').includes(stagingCondition), 'Staging must require an enabled main run and successful checks.');
      assert.doesNotMatch(step.body, /^        continue-on-error:/m, 'Staging must not continue on error.');
    }

    const deploy = workflowJob(workflow, 'deploy');
    assertDependency(deploy, 'deploy', 'verify');
    assertDependency(deploy, 'deploy', 'container-build');
    const deployGate = [
      ...protectedPush,
      "needs.verify.result == 'success'",
      "needs.container-build.result == 'success'",
      "needs.container-build.outputs.staged == 'true'",
    ];
    assert.ok(deploy.includes(`    if: >-\n      ${deployGate.join(' &&\n      ')}\n`),
      'Deployment must require protected main, successful checks and the staged build.');
    assertRequiredStep(workflowStep(deploy, 'Activate the staged frontend on Leaseweb').body);
  }

  test('deployment verification runs the auth suite before container build and release', () => {
    const { scripts } = JSON.parse(readFileSync(new URL('package.json', root), 'utf8'));
    assert.match(scripts['test:auth'], /--conditions=react-server/);
    assert.match(scripts['test:auth'], /src\/lib\/auth\/\*\.test\.ts/);
    assert.match(scripts['test:auth'], /src\/lib\/session\/\*\.test\.ts/);
    const workflow = readFileSync(new URL('.github/workflows/push-to-main.yml', root), 'utf8');
    assertWorkflowSafeguards(workflow);
  });

  test('deployment safeguards reject misplaced auth checks and missing dependencies', () => {
    const workflow = readFileSync(new URL('.github/workflows/push-to-main.yml', root), 'utf8');
    const misplacedAuth =
      workflow.replace('run: yarn test:auth', 'run: echo skipped') +
      '\n  unrelated:\n    steps:\n      - run: yarn test:auth\n';
    assert.throws(() => assertWorkflowSafeguards(misplacedAuth), /verify must run the auth suite/);
    for (const [changed, message] of [
      [workflow.replace('    needs: verify\n', ''), /container-build must depend on verify/],
      [
        workflow.replace('      - name: Verify the exact built images offline', '      - name: Missing image tests'),
        /The workflow must run Verify the exact built images offline/,
      ],
      [
        workflow.replace('      - name: Verify the exact built images offline', '      - name: Verify the exact built images offline\n        continue-on-error: true'),
        /Mandatory checks must not be skipped or allowed to fail/,
      ],
      [
        workflow.replace('      - name: Verify and identify the locally loaded image pair', '      - name: Missing loaded image identification'),
        /The workflow must run Verify and identify the locally loaded image pair/,
      ],
      [
        workflow.replace('      - name: Verify and identify the locally loaded image pair', '      - name: Verify and identify the locally loaded image pair\n        if: false'),
        /Mandatory checks must not be skipped or allowed to fail/,
      ],
      [
        swapWorkflowSteps(workflow, 'container-build', 'Verify and identify the locally loaded image pair', 'Verify the exact built images offline'),
        /Image creation and verification must precede packaging and staging/,
      ],
      [
        swapWorkflowSteps(workflow, 'container-build', 'Verify the exact built images offline', 'Package exactly the tested image pair for staging'),
        /Image creation and verification must precede packaging and staging/,
      ],
      [
        workflow.replace(stagingCondition, '        if: always()'),
        /Staging must require an enabled main run and successful checks/,
      ],
      [
        workflow.replace(/^      STAGE_REQUESTED: .*$/m, '      STAGE_REQUESTED: true'),
        /The staging flag must require an enabled push to protected main/,
      ],
      [
        workflow.replace('    needs: [verify, container-build]', '    needs: container-build'),
        /deploy must depend on verify/,
      ],
      [
        workflow.replace("      needs.verify.result == 'success' &&\n", ''),
        /Deployment must require protected main, successful checks and the staged build/,
      ],
    ] as const) {
      assert.throws(() => assertWorkflowSafeguards(changed), message);
    }
  });

});
