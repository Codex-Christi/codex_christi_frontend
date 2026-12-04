import assert from 'node:assert/strict';
import { NextRequest } from 'next/server';
import { createRequestStoreForAPI } from 'next/dist/server/async-storage/request-store';
import { workAsyncStorage } from 'next/dist/server/app-render/work-async-storage.external';
import { workUnitAsyncStorage } from 'next/dist/server/app-render/work-unit-async-storage.external';
import { appendMutableCookies } from 'next/dist/server/web/spec-extension/adapters/request-cookies';
import { POST as logout } from '@/app/api/logout/route';
import { GET as status } from '@/app/api/paypal/tx-ledger/payments/[orderToken]/status/route';
import { GET as receipt } from '@/app/api/shop/orders/[orderToken]/receipt/route';
import { POST as requestCode } from '@/app/api/shop/checkout/recovery/start/route';
import { POST as verifyCode } from '@/app/api/shop/checkout/recovery/verify/route';
import {
  detailTracking,
  listTracking,
  receiptTracking,
  requestTracking,
  verifyTracking,
} from '@/lib/shop/orderTracking/server';
import { checkBuyerSwitch, fixtureLogin } from './buyer-switch.mjs';
import { readFile } from 'node:fs/promises';
export async function buyerVisit({ launch, token, inbox, bucket, links, orderMail, rows, t }) {
  const b = await launch(),
    ctx = await b.newContext({ serviceWorkers: 'block', acceptDownloads: true, offline: true });
  try {
    const origin = 'https://shop.example.test',
      page = await ctx.newPage(),
      params = { params: Promise.resolve({ orderToken: token }) };
    const routeErrors = [];
    await ctx.route('**/*', async (route) => {
      try {
        const r = route.request(),
          u = new URL(r.url());
        if (['image', 'font'].includes(r.resourceType())) return route.abort();
        assert.equal(u.origin, origin);
        if (links.includes(u.href))
          return route.fulfill({
            contentType: 'text/html',
            body: '<!doctype html><main id="fixture">Offline buyer route fixture</main>',
          });
        if (u.pathname === '/inbox')
          return route.fulfill({
            contentType: 'text/html',
            body: orderMail
              .map((m, i) => '<article data-mail="' + i + '">' + m.htmlbody + '</article>')
              .join(''),
          });
        const handlers = {
          '/fixture/login': fixtureLogin,
          '/logout': logout,
          '/status': status,
          '/otp/start': requestCode,
          '/otp/verify': verifyCode,
          '/desk/start': requestTracking,
          '/desk/verify': verifyTracking,
          '/desk/detail': detailTracking,
          '/desk/list': listTracking,
          '/desk/receipt': receiptTracking,
          ['/next-api/shop/orders/' + token + '/receipt']: receipt,
        };
        const handle = handlers[u.pathname];
        assert.ok(handle, u.pathname);
        const hs = await r.allHeaders();
        hs.host = u.host;
        if (r.method() === 'POST') hs.origin = origin;
        const req = new NextRequest(u, {
          method: r.method(),
          headers: hs,
          ...(r.postData() !== null ? { body: r.postData() } : {}),
        });
        const store = createRequestStoreForAPI(
          req,
          req.nextUrl,
          { tags: [], expirationsByCacheKind: new Map() },
          undefined,
          undefined,
          undefined,
        );
        const res = await workAsyncStorage.run({ route: u.pathname }, () =>
          workUnitAsyncStorage.run(store, () => handle(req, params)),
        );
        if ((handle === receipt || handle === receiptTracking) && res.status === 307) {
          const target = new URL(res.headers.get('location'));
          assert.equal(target.hostname, 'fixture.r2.cloudflarestorage.com');
          assert.ok(target.searchParams.get('X-Amz-Signature'));
          assert.match(target.pathname, /^\/fixture\/paypal\/receipt-[\w-]+\.pdf$/);
          const bytes = bucket.get(target.pathname.slice('/fixture/'.length));
          assert.ok(bytes);
          return route.fulfill({
            body: bytes,
            headers: {
              'content-type': 'application/pdf',
              'content-disposition': target.searchParams.get('response-content-disposition'),
            },
          });
        }
        if (handle === fixtureLogin) appendMutableCookies(res.headers, store.mutableCookies);
        const headers = Object.fromEntries(res.headers);
        // Let Chromium apply each cookie's actual scope and expiration, including logout.
        if (res.headers.has('set-cookie'))
          headers['set-cookie'] = res.headers.getSetCookie().join('\n');
        return route.fulfill({
          status: res.status,
          headers,
          body: Buffer.from(await res.arrayBuffer()),
        });
      } catch (e) {
        routeErrors.push(String(e));
        await route.abort();
      }
    });
    const read = async (path, body) =>
      page.evaluate(
        async ({ path, body }) => {
          const r = await fetch(
            path,
            body
              ? {
                  method: 'POST',
                  headers: { 'content-type': 'application/json' },
                  body: JSON.stringify(body),
                }
              : {},
          );
          return { status: r.status, data: await r.text() };
        },
        { path, body },
      );
    const openMail = async (i) => {
      await page.goto(origin + '/inbox');
      const match = page
        .locator('article[data-mail="' + i + '"] a[href="' + links[i] + '"]')
        .first();
      await match.evaluate((el) => el.removeAttribute('target'));
      await match.click();
      assert.equal(page.url(), links[i]);
    };
    const challenge = async (track) => {
      const who = {
        email: 'buyer@example.test',
        ...(track ? { reference: token } : { orderToken: token }),
      };
      const before = inbox.length;
      const start = await read(track ? '/desk/start' : '/otp/start', who);
      assert.equal(start.status, 200, start.data);
      assert.equal(inbox.length, before + 1, 'Expected a newly issued code');
      const last = inbox.at(-1);
      assert.deepEqual(
        last.to.map((to) => to.email_address.address),
        [who.email],
      );
      const otp = last.textbody.match(/\b\d{6}\b/)?.[0];
      assert.ok(otp, 'Test mailbox must contain the requested code');
      const verify = (v) =>
        read(track ? '/desk/verify' : '/otp/verify', track ? { code: v } : { ...who, otp: v });
      assert.notEqual((await verify(otp === '000000' ? '111111' : '000000')).status, 200);
      const ok = await verify(otp);
      assert.equal(ok.status, 200, ok.data);
    };
    await openMail(0);
    const path = '/next-api/shop/orders/' + token + '/receipt';
    assert.ok([401, 403, 404].includes((await read('/status')).status));
    assert.equal((await read(path)).status, 403);
    await challenge(false);
    const ss = await read('/status');
    assert.equal(ss.status, 200, ss.data);
    assert.equal(JSON.parse(ss.data).postPurchaseStage, 'delivered');
    assert.equal(JSON.parse(ss.data).receiptLink, path);
    await page.evaluate((p) => {
      const a = document.createElement('a');
      a.id = 'receipt';
      a.href = p;
      a.textContent = 'Download receipt';
      document.body.append(a);
    }, path);
    const downloading = page.waitForEvent('download', { timeout: 8000 });
    await page.locator('#receipt').click();
    const file = await downloading;
    const filename = file.suggestedFilename();
    const bytes = await readFile(await file.path());
    assert.ok(bytes.subarray(0, 5).equals(Buffer.from('%PDF-')));
    assert.deepEqual(bytes, [...bucket.values()][0]);
    await openMail(links.findIndex((l) => new URL(l).pathname === '/track-order'));
    assert.equal((await read('/desk/detail')).status, 403);
    t.mock.timers.tick(61_000);
    await challenge(true);
    for (let i = 0; i < 2; i++) {
      const detail = await read('/desk/detail');
      assert.equal(detail.status, 200, detail.data);
      const order = JSON.parse(detail.data).order;
      assert.equal(order.postPurchaseStage, 'delivered');
      assert.deepEqual(order.packages.map((p) => p.trackingNumber).sort(), [
        'FIX-NUM-1',
        'FIX-NUM-2',
      ]);
      assert.doesNotMatch(detail.data, /fulfillment_cost|origin_url|djangoPaymentSaveCustomId/);
    }
    assert.deepEqual(routeErrors, []);
    console.log(
      'Fresh browser: verified both email destinations via separate OTPs; wrong codes denied. Downloaded matching PDF (' +
        bytes.length +
        ' bytes); two distinct delivered packages on repeated reads.',
    );
    await t.test(
      'shared browser keeps receipts and tracking private when buyers switch',
      async (sub) => {
        await checkBuyerSwitch({
          t: sub,
          tick: (ms) => t.mock.timers.tick(ms),
          rows,
          token,
          read,
          challenge,
          path,
          revisit: (url) => page.goto(url),
          links,
        });
        assert.deepEqual(routeErrors, []);
      },
    );
    return filename;
  } finally {
    await b.close();
  }
}
