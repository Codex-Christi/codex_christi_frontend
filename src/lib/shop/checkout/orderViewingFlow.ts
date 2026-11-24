import 'server-only';
import { createHash } from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';
import { isCompletedPayPalCapture } from '@/lib/paypal/txLedger/captureCompletion';
import { type createOrderViewingAccess, type OrderViewingOrder } from './orderViewingAccess';
import { CheckoutRequestError, checkoutString, readCheckoutBody } from './serverRequest';

type Access = Pick<
  ReturnType<typeof createOrderViewingAccess>,
  'exchangeLink' | 'replaceAfterVerification' | 'validateBrowserAccess'
>;
export type OrderViewingVerification = {
  orderToken: string;
  ownerId: string | null;
  viewerId: string | null;
  generationId: string;
};
type Options = {
  origin: string;
  access: Access;
  readOrder(orderToken: string): Promise<OrderViewingOrder | null>;
  readViewer(request: Request): Promise<string | null>;
  /** Consume a fresh single-use verification for this order/email or owner; never trust browser flags. */
  consumeRenewalVerification(input: {
    order: OrderViewingOrder;
    viewerId: string | null;
    code: string;
  }): Promise<OrderViewingVerification | null>;
  now?: () => number;
};

const privateHeaders = {
  'Cache-Control': 'private, no-store',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
};
const MAX_VIEW_COOKIES = 3;
const orderIdPattern = /^[A-Za-z0-9_-]{1,128}$/u;
const validViewer = (value: unknown): value is string | null =>
  value === null ||
  (typeof value === 'string' &&
    value.length > 0 &&
    value.length <= 128 &&
    value.trim() === value &&
    !/[\u0000-\u001f\u007f]/u.test(value));

/** Prepared handlers only: no app route, client page, session, sender, or database is installed. */
export function createOrderViewingFlow({
  origin,
  access,
  readOrder,
  readViewer,
  consumeRenewalVerification,
  now = Date.now,
}: Options) {
  const site = new URL(origin);
  if (
    site.username ||
    site.password ||
    site.pathname !== '/' ||
    site.search ||
    site.hash ||
    !(
      site.protocol === 'https:' ||
      (site.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(site.hostname))
    )
  )
    throw new Error('A trusted shop origin is required.');
  const trustedOrigin = site.origin;
  const secure = site.protocol === 'https:';
  const prefix = `${secure ? '__Host-' : ''}order-view-`;
  const cookieName = (orderToken: string) =>
    `${prefix}${createHash('sha256').update(orderToken).digest('hex').slice(0, 20)}`;

  function json(status: number, code: string, extraHeaders?: Record<string, string>) {
    return NextResponse.json(
      { ok: false, code },
      { status, headers: { ...privateHeaders, ...extraHeaders } },
    );
  }

  function requestFailure(request: Request, method: 'GET' | 'POST') {
    if (request.method !== method) return json(405, 'METHOD_NOT_ALLOWED', { Allow: method });
    const url = new URL(request.url);
    const requestOrigin = request.headers.get('origin');
    const fetchSite = request.headers.get('sec-fetch-site');
    if (
      url.origin !== trustedOrigin ||
      (method === 'POST' && requestOrigin !== trustedOrigin) ||
      (requestOrigin !== null && requestOrigin !== trustedOrigin) ||
      fetchSite === 'cross-site' ||
      fetchSite === 'same-site'
    )
      return json(403, 'ORDER_VIEW_ORIGIN_REJECTED');
    if (url.search || url.hash || url.username || url.password)
      return json(400, 'INVALID_ORDER_VIEW_REQUEST');
    if ((request.headers.get('cookie')?.length ?? 0) > 16_384)
      return json(431, 'INVALID_ORDER_VIEW_REQUEST');
    return null;
  }

  function cookies(request: Request) {
    return new NextRequest(request.url, { headers: request.headers }).cookies;
  }

  async function context(request: Request, orderToken: string) {
    const viewerId = await readViewer(request);
    if (!validViewer(viewerId)) return null;
    const order = await readOrder(orderToken);
    return order &&
      order.orderToken === orderToken &&
      validViewer(order.userId) &&
      isCompletedPayPalCapture(order.capturePayload)
      ? { order, viewerId }
      : null;
  }

  function grantCookie(
    request: Request,
    orderToken: string,
    grant: { credential: string; expiresAt: number },
  ) {
    const at = now();
    if (
      !Number.isSafeInteger(at) ||
      at < 0 ||
      !Number.isSafeInteger(grant.expiresAt) ||
      grant.expiresAt <= at
    )
      return json(403, 'ORDER_VIEW_ACCESS_REQUIRED');
    const response = NextResponse.json(
      {
        ok: true,
        redirectTo: `/shop/checkout/confirmation/${encodeURIComponent(orderToken)}?view=details`,
      },
      { headers: privateHeaders },
    );
    const name = cookieName(orderToken);
    const previous = cookies(request)
      .getAll()
      .filter((cookie) => cookie.name.startsWith(prefix) && cookie.name !== name);
    for (const cookie of previous.slice(0, Math.max(0, previous.length - MAX_VIEW_COOKIES + 1)))
      response.cookies.set(cookie.name, '', {
        httpOnly: true,
        secure,
        sameSite: 'lax',
        path: '/',
        expires: new Date(0),
        maxAge: 0,
      });
    response.cookies.set(name, grant.credential, {
      httpOnly: true,
      secure,
      sameSite: 'lax',
      path: '/',
      // Use absolute expiry: delivery latency must not extend access through Max-Age.
      expires: new Date(grant.expiresAt),
    });
    return response;
  }

  async function open(request: Request, renewal: boolean) {
    const failure = requestFailure(request, 'POST');
    if (failure) return failure;
    try {
      if (
        request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !==
        'application/json'
      )
        return json(415, 'INVALID_ORDER_VIEW_REQUEST');
      const body = await readCheckoutBody(request, 6144, trustedOrigin);
      const allowed = renewal ? ['orderToken', 'verificationCode'] : ['orderToken', 'credential'];
      if (Object.keys(body).some((key) => !allowed.includes(key)))
        return json(400, 'INVALID_ORDER_VIEW_REQUEST');
      const orderToken = checkoutString(body.orderToken, 128);
      if (!orderIdPattern.test(orderToken)) return json(400, 'INVALID_ORDER_VIEW_REQUEST');
      const input = checkoutString(
        renewal ? body.verificationCode : body.credential,
        renewal ? 6 : 3800,
      );
      if (renewal && !/^\d{6}$/u.test(input)) return json(400, 'INVALID_ORDER_VIEW_REQUEST');
      const current = await context(request, orderToken);
      if (!current) return json(403, 'ORDER_VIEW_ACCESS_REQUIRED');
      const { order, viewerId } = current;
      let credential = input;
      if (renewal) {
        const proof = await consumeRenewalVerification({ order, viewerId, code: input });
        if (
          !proof ||
          proof.orderToken !== orderToken ||
          proof.ownerId !== order.userId ||
          proof.viewerId !== viewerId
        )
          return json(403, 'ORDER_VIEW_ACCESS_REQUIRED');
        const replacement = await access.replaceAfterVerification(order, proof.generationId);
        if (!replacement) return json(403, 'ORDER_VIEW_ACCESS_REQUIRED');
        credential = replacement;
      }
      const grant = await access.exchangeLink(order, credential, viewerId);
      return grant
        ? grantCookie(request, orderToken, grant)
        : json(403, 'ORDER_VIEW_ACCESS_REQUIRED');
    } catch (error) {
      return error instanceof CheckoutRequestError
        ? json(error.status, 'INVALID_ORDER_VIEW_REQUEST')
        : json(503, 'ORDER_VIEW_UNAVAILABLE');
    }
  }

  return {
    cookieName,
    exchange: (request: Request) => open(request, false),
    renew: (request: Request) => open(request, true),
    /** Shared status/receipt boundary. The supplied reader must stay read-only and customer-safe. */
    async read(
      request: Request,
      orderToken: string,
      respond: (order: OrderViewingOrder) => Promise<Response>,
    ): Promise<Response> {
      const failure = requestFailure(request, 'GET');
      if (failure) return failure;
      if (!orderIdPattern.test(orderToken)) return json(403, 'ORDER_VIEW_ACCESS_REQUIRED');
      try {
        const name = cookieName(orderToken);
        const entries = (request.headers.get('cookie') ?? '').split(';');
        if (
          entries.filter((entry) => entry.slice(0, entry.indexOf('=')).trim() === name).length !== 1
        )
          return json(403, 'ORDER_VIEW_ACCESS_REQUIRED');
        const credential = cookies(request).get(name)?.value;
        if (!credential) return json(403, 'ORDER_VIEW_ACCESS_REQUIRED');
        const current = await context(request, orderToken);
        if (
          !current ||
          !(await access.validateBrowserAccess(current.order, credential, current.viewerId))
        )
          return json(403, 'ORDER_VIEW_ACCESS_REQUIRED');
        const response = await respond(current.order);
        if (response.headers.has('set-cookie')) return json(503, 'ORDER_VIEW_UNAVAILABLE');
        const headers = new Headers(response.headers);
        for (const [name, value] of Object.entries(privateHeaders)) headers.set(name, value);
        return new Response(response.body, { status: response.status, headers });
      } catch {
        return json(503, 'ORDER_VIEW_UNAVAILABLE');
      }
    },
  };
}
