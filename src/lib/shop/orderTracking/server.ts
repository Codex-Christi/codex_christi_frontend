import 'server-only';
import { cookies } from 'next/headers';
import { NextResponse } from 'next/server';
import { getServerAuthSnapshot } from '@/lib/session/server-session';
import { isFreshServerSession } from '@/lib/auth/session-snapshot';
import { isSameOriginMutation } from '@/lib/auth/request-origin';
import { allowAuthAttempt } from '@/lib/auth/rate-limit';
import { shouldUseSecureCookie } from '@/lib/session/session-cookies';
import { paypalTxLedger } from '@/lib/prisma/shop/paypal/paypalTxLedger';
import { assertShopOpsMutationAllowed } from '@/lib/prisma/shop/shopOpsDataTarget';
import { readCheckoutBody, CheckoutRequestError } from '@/lib/shop/checkout/serverRequest';
import {
  reserveRecoveryChallenge,
  consumeRecoveryChallenge,
  RECOVERY_OTP_EXPIRY_MINUTES,
} from '@/lib/shop/checkout/checkoutRecovery/recoveryChallenges';
import { readTrackingMilestones } from './savedMilestones';
import type { signReceiptDownload } from '@/lib/shop/orderHistory/receiptStorage';
import {
  CHECKOUT_BROWSER_COOKIE,
  TRACKING_PENDING_COOKIE,
  TRACKING_ACCESS_COOKIE,
  TRACKING_ACCESS_SECONDS,
  trackingBrowser,
  newTrackingBrowser,
  readTrackingGrant,
  readTrackingPending,
  sealTrackingPending,
  createTrackingGrant,
  sealTrackingGrant,
  type TrackingGrant,
} from './access';
import { createTrackingChallenges } from './challenges';
import { createTrackingReader } from './reader';
import type { TrackingList, TrackingScope } from './types';

export const trackingHeaders = {
  'Cache-Control': 'private, no-store, max-age=0',
  'Referrer-Policy': 'no-referrer',
  Vary: 'Cookie',
};
const defaultReader = createTrackingReader({
  rows: (query) => paypalTxLedger.paypalIntent.findMany(query),
  milestones: readTrackingMilestones,
});
const defaultChallenges = createTrackingChallenges({
  reserve: (...args) => {
    assertShopOpsMutationAllowed();
    return reserveRecoveryChallenge(...args);
  },
  consume: (...args) => {
    assertShopOpsMutationAllowed();
    return consumeRecoveryChallenge(...args);
  },
  send: async (email, otp) => {
    const [{ sendMailFromPrimaryAgent }, { buildShopVerificationEmail }] = await Promise.all([
      import('@/lib/zeptomail/sendMailFromPrimaryAgent'),
      import('@/lib/shop/email/templates'),
    ]);
    await sendMailFromPrimaryAgent({
      emailReceipents: [{ email_address: { address: email, name: 'Customer' } }],
      ...buildShopVerificationEmail({
        purpose: 'checkout-recovery',
        otp,
        expiresInMinutes: RECOVERY_OTP_EXPIRY_MINUTES,
      }),
    });
  },
});

function failure(error: unknown) {
  const known = error instanceof CheckoutRequestError;
  return NextResponse.json(
    {
      ok: false,
      message: known
        ? error.message
        : 'Order tracking is temporarily unavailable. Please try again.',
      code: known ? error.code : 'TRACKING_UNAVAILABLE',
    },
    { status: known ? error.status : 503, headers: trackingHeaders },
  );
}
const json = (value: unknown) => NextResponse.json(value, { headers: trackingHeaders });
function cookieOptions(request: Request, maxAge: number) {
  return {
    httpOnly: true,
    secure: shouldUseSecureCookie(request.headers),
    sameSite: 'lax' as const,
    path: '/',
    maxAge,
  };
}
type Dependencies = {
  session: typeof getServerAuthSnapshot;
  store: () => Promise<{ get: (name: string) => { value: string } | undefined }>;
  reader: ReturnType<typeof createTrackingReader>;
  challenges: ReturnType<typeof createTrackingChallenges>;
  allow: typeof allowAuthAttempt;
  signReceipt: typeof signReceiptDownload;
};

/** Production handlers and offline route checks use the same access/cookie wiring. */
export function createTrackingHandlers(overrides: Partial<Dependencies> = {}) {
  const deps: Dependencies = {
    session: getServerAuthSnapshot,
    store: cookies,
    reader: defaultReader,
    challenges: defaultChallenges,
    allow: allowAuthAttempt,
    signReceipt: async (row) => {
      const { signReceiptDownload } = await import('@/lib/shop/orderHistory/receiptStorage');
      return signReceiptDownload(row);
    },
    ...overrides,
  };
  async function current() {
    const [session, store] = await Promise.all([deps.session(), deps.store()]);
    const viewerId = isFreshServerSession(session) ? session.user_id! : null;
    return {
      viewerId,
      session,
      store,
      browserId: trackingBrowser(store.get(CHECKOUT_BROWSER_COOKIE)?.value),
    };
  }
  type Access = {
    scope: TrackingScope;
    viewerKey: string;
    expiresAt: number;
    email: string | null;
    viewerId: string | null;
    browserId: string | null;
  };
  async function authorized(
    request: Request,
    providedGrant?: TrackingGrant,
  ): Promise<Access | null> {
    const now = await current();
    const accountOnly =
      !providedGrant && new URL(request.url).searchParams.get('access') === 'account';
    const grant =
      !accountOnly &&
      (providedGrant ??
        readTrackingGrant(
          now.store.get(TRACKING_ACCESS_COOKIE)?.value,
          now.browserId,
          now.viewerId,
        ));
    if (
      grant &&
      grant.expiresAt > Date.now() &&
      grant.browserId === now.browserId &&
      grant.viewerId === now.viewerId
    )
      return {
        scope: { kind: 'email', email: grant.email, reference: grant.reference },
        viewerKey: `email:${grant.id}`,
        expiresAt: now.viewerId
          ? Math.min(grant.expiresAt, now.session.expiresAt!)
          : grant.expiresAt,
        email: grant.email,
        viewerId: now.viewerId,
        browserId: now.browserId,
      };
    if (!now.viewerId) return null;
    return {
      scope: { kind: 'account', userId: now.viewerId },
      viewerKey: `account:${now.viewerId}`,
      expiresAt: now.session.expiresAt!,
      email: null,
      viewerId: now.viewerId,
      browserId: now.browserId,
    };
  }
  async function recheck(access: Access) {
    const now = await current();
    if (
      access.expiresAt <= Date.now() ||
      now.viewerId !== access.viewerId ||
      (access.scope.kind === 'email' && now.browserId !== access.browserId)
    )
      throw new CheckoutRequestError(
        'Your access changed. Verify your email or sign in again.',
        403,
        'TRACKING_ACCESS_REQUIRED',
      );
  }
  const denied = () =>
    new CheckoutRequestError(
      'Verify your checkout email or sign in to view this order.',
      403,
      'TRACKING_ACCESS_REQUIRED',
    );
  async function list(request: Request, grant?: TrackingGrant): Promise<TrackingList> {
    const access = await authorized(request, grant);
    if (!access)
      return {
        ok: true,
        access: 'none',
        viewerKey: 'anonymous',
        expiresAt: null,
        email: null,
        orders: [],
        nextCursor: null,
      };
    const result = await deps.reader.list(
      access.scope,
      new URL(request.url).searchParams.get('cursor'),
    );
    await recheck(access);
    return {
      ok: true,
      access: access.scope.kind,
      viewerKey: access.viewerKey,
      expiresAt: access.expiresAt,
      email: access.email,
      ...result,
    };
  }
  function token(value: string) {
    if (!/^[A-Za-z0-9_-]{1,128}$/u.test(value))
      throw new CheckoutRequestError('Order not found.', 404);
    return value;
  }
  async function listTracking(request: Request) {
    try {
      return json(await list(request));
    } catch (error) {
      return failure(error);
    }
  }
  async function requestTracking(request: Request) {
    try {
      const input = await readCheckoutBody(request, 2048);
      const now = await current();
      if (
        !deps.allow(
          'tracking-request-ip',
          request.headers.get('x-real-ip') ?? 'unknown',
          20,
          10 * 60_000,
        )
      )
        throw new CheckoutRequestError(
          'Too many requests. Please wait before requesting another code.',
          429,
        );
      const browser = now.browserId ? null : newTrackingBrowser();
      const result = await deps.challenges.request(input, {
        browserId: now.browserId ?? browser!.id,
        viewerId: now.viewerId,
      });
      const latest = await current();
      if (latest.viewerId !== now.viewerId) throw denied();
      const response = json({
        ok: true,
        retryAfter: result.retryAfter,
        expiresInSeconds: result.expiresInSeconds,
      });
      if (browser)
        response.cookies.set(
          CHECKOUT_BROWSER_COOKIE,
          browser.token,
          cookieOptions(request, 30 * 24 * 60 * 60),
        );
      response.cookies.set(
        TRACKING_PENDING_COOKIE,
        sealTrackingPending(result.pending),
        cookieOptions(request, result.expiresInSeconds),
      );
      response.cookies.set(TRACKING_ACCESS_COOKIE, '', cookieOptions(request, 0));
      return response;
    } catch (error) {
      return failure(error);
    }
  }
  async function verifyTracking(request: Request) {
    try {
      const input = await readCheckoutBody(request, 2048);
      const now = await current();
      const pending = readTrackingPending(
        now.store.get(TRACKING_PENDING_COOKIE)?.value,
        now.browserId,
        now.viewerId,
      );
      if (!pending || !now.browserId) throw denied();
      if (!deps.allow('tracking-verify-browser', now.browserId, 30, 10 * 60_000))
        throw new CheckoutRequestError('Too many attempts. Please wait before trying again.', 429);
      await deps.challenges.verify(pending, input, async () => {
        const identity = await current();
        return { browserId: identity.browserId ?? '', viewerId: identity.viewerId };
      });
      const grant = createTrackingGrant(pending);
      const response = json(await list(request, grant));
      response.cookies.set(
        TRACKING_ACCESS_COOKIE,
        sealTrackingGrant(grant),
        cookieOptions(request, TRACKING_ACCESS_SECONDS),
      );
      response.cookies.set(TRACKING_PENDING_COOKIE, '', cookieOptions(request, 0));
      return response;
    } catch (error) {
      return failure(error);
    }
  }
  async function clearTracking(request: Request) {
    try {
      if (!isSameOriginMutation(request))
        throw new CheckoutRequestError('Reload this page before trying again.', 403);
      const response = json({ ok: true });
      for (const name of [TRACKING_ACCESS_COOKIE, TRACKING_PENDING_COOKIE])
        response.cookies.set(name, '', cookieOptions(request, 0));
      return response;
    } catch (error) {
      return failure(error);
    }
  }
  async function detailTracking(
    request: Request,
    context: { params: Promise<{ orderToken: string }> },
  ) {
    try {
      const access = await authorized(request);
      if (!access) throw denied();
      const order = await deps.reader.detail(
        access.scope,
        token((await context.params).orderToken),
      );
      await recheck(access);
      if (!order) throw new CheckoutRequestError('Order not found.', 404);
      return json({
        ok: true,
        expiresAt: access.expiresAt,
        order,
      });
    } catch (error) {
      return failure(error);
    }
  }
  async function receiptTracking(
    request: Request,
    context: { params: Promise<{ orderToken: string }> },
  ) {
    try {
      const access = await authorized(request);
      if (!access) throw denied();
      const row = await deps.reader.receipt(access.scope, token((await context.params).orderToken));
      if (!row) throw new CheckoutRequestError('Receipt unavailable.', 404);
      const url = await deps.signReceipt(row);
      await recheck(access);
      return NextResponse.redirect(url, { status: 307, headers: trackingHeaders });
    } catch (error) {
      return failure(error);
    }
  }
  return {
    listTracking,
    requestTracking,
    verifyTracking,
    clearTracking,
    detailTracking,
    receiptTracking,
  };
}

export const {
  listTracking,
  requestTracking,
  verifyTracking,
  clearTracking,
  detailTracking,
  receiptTracking,
} = createTrackingHandlers();
