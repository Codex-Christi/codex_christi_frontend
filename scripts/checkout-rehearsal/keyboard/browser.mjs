import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { order, token, detailPath } from './fixtures.mjs';

const host = 'https://buyer.example.test';
export const cases = {
  contact: '/shop/checkout?state=contact-blank',
  payment: '/shop/checkout?state=payment',
  otp: '/shop/checkout?state=verification',
  confirmation: '/shop/checkout/confirmation/' + token,
  'desk-denied': '/shop/track-order',
  desk: '/shop/track-order',
  account: detailPath,
};
export async function startBrowser(dir) {
  const { chromium } = await import(process.env.UI_REVIEW_PLAYWRIGHT);
  const extension = fileURLToPath(new URL('./zoom', import.meta.url));
  const context = await chromium.launchPersistentContext('', {
    channel: 'chromium',
    headless: true,
    viewport: null,
    offline: true,
    reducedMotion: 'reduce',
    args: [
      '--window-size=1280,920',
      '--disable-background-networking',
      '--host-resolver-rules=MAP * ~NOTFOUND',
      '--disable-extensions-except=' + extension,
      '--load-extension=' + extension,
    ],
  });
  try {
    const page = context.pages()[0] ?? (await context.newPage());
    page.setDefaultTimeout(5000);
    const worker =
      context.serviceWorkers()[0] ??
      (await context.waitForEvent('serviceworker', { timeout: 10000 }));
    let scenario;
    await context.route('**/*', async (r) => {
      const req = r.request(),
        u = new URL(req.url()),
        p = u.pathname;
      if (u.origin !== host) return r.abort();
      if (req.method() !== 'GET')
        return r.fulfill({ status: 503, json: { message: 'Disabled offline' } });
      if (p === '/next-api/shop/order-tracking' || p === '/next-api/shop/order-tracking/' + token) {
        const expiresAt = Date.now() + 600000;
        return r.fulfill({
          json: p.endsWith(token)
            ? { ok: true, expiresAt, order }
            : {
                ok: true,
                access: scenario === 'desk-denied' ? 'none' : 'email',
                viewerKey: 'email:fixture',
                expiresAt,
                email: 'buyer@example.test',
                orders: scenario === 'desk-denied' ? [] : [order],
                nextCursor: null,
              },
        });
      }
      if (p.startsWith('/next-api/') || p.startsWith('/api/'))
        return r.fulfill({ status: 503, json: {} });
      if (req.isNavigationRequest())
        return r.fulfill({ path: path.join(dir, 'index.html'), contentType: 'text/html' });
      const file = p.startsWith('/media/')
        ? path.join('public', p)
        : path.join(dir, path.basename(p));
      const types = {
        '.js': 'text/javascript',
        '.css': 'text/css',
        '.woff2': 'font/woff2',
        '.webp': 'image/webp',
        '.svg': 'image/svg+xml',
        '.png': 'image/png',
        '.jpg': 'image/jpeg',
        '.avif': 'image/avif',
      };
      if (!Object.hasOwn(types, path.extname(file))) return r.abort();
      try {
        return await r.fulfill({
          body: await readFile(file),
          contentType: types[path.extname(file)],
        });
      } catch {
        return r.fulfill({ status: 404, body: '' });
      }
    });
    async function open(name, z) {
      scenario = name;
      await page.goto(host + cases[name]);
      const actual = await worker.evaluate(
        async ({ host, z }) => {
          const [tab] = (await chrome.tabs.query({})).filter((t) => t.url?.startsWith(host));
          await chrome.tabs.setZoom(tab.id, z);
          return chrome.tabs.getZoom(tab.id);
        },
        { host, z },
      );
      assert.ok(Math.abs(actual - z) < 0.01, 'Chromium did not apply requested zoom');
      await page.locator('#root > *').first().waitFor({ state: 'attached' });
      await page.evaluate(() => document.fonts.ready);
      await page.waitForFunction((w) => innerWidth === w, 1280 / z);
      return page.evaluate(() => ({
        w: innerWidth,
        h: innerHeight,
        ratio: devicePixelRatio,
        scroll: document.documentElement.scrollWidth,
      }));
    }
    return { context, page, open };
  } catch (e) {
    await context.close();
    throw e;
  }
}
