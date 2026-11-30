// Only public local pages, a fresh browser context, synthetic status, and local assets.
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
import { localPlaywright } from './playwright.mjs';
const require = createRequire(import.meta.url);
const { chromium } = await localPlaywright();
const out = path.resolve('reports/ui-review/running-app');
await mkdir(out, { recursive: true });
const browser = await chromium.launch({ headless: true });
const selected = process.env.UI_REVIEW_APP_CASES?.split(',');
const previous = selected
  ? JSON.parse(await readFile(path.join(out, 'checks.json'), 'utf8').catch(() => '[]'))
  : [];
const results = previous.filter((result) => !selected.includes(result.name));
const cases = [
  ['home', '/'],
  ['about', '/about-us'],
  ['sign-in', '/auth/sign-in'],
  ['shop-login', '/shop/auth/login'],
  ['cart-empty', '/shop/cart'],
  ['checkout-empty', '/shop/checkout'],
  ['terms', '/shop/terms-of-use'],
  ['privacy', '/shop/privacy-policy'],
  ['confirmation', '/shop/checkout/confirmation/synthetic-order-0001?view=details'],
  ['shipping-policy', '/shop/shipping-pod-policy'],
  ['not-found', '/review-missing-page'],
];
try {
  for (const width of [320, 375, 1280]) {
    const context = await browser.newContext({
      viewport: { width, height: 900 },
      reducedMotion: 'reduce',
      serviceWorkers: 'block',
    });
    await context.addCookies([
      {
        name: 'cc_currency_v1',
        value: JSON.stringify({
          v: 1,
          iso3: 'USA',
          fx: { multiplier: 1, currency: 'USD', currency_symbol: '$', ts: Date.now() },
          updatedAt: Date.now(),
        }),
        url: 'http://localhost:3001',
      },
    ]);
    const page = await context.newPage();
    let blocked = [];
    let errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.route('**/*', (route) => {
      const req = route.request(),
        u = new URL(req.url());
      if (u.hostname !== 'localhost' || u.port !== '3001') {
        blocked.push({ kind: 'external', path: u.origin });
        return route.abort();
      }
      if (u.pathname === '/next-api/paypal/tx-ledger/payments/synthetic-order-0001/status')
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            orderToken: 'synthetic-order-0001',
            status: 'completed',
            paidAmountLabel: '$42.00',
            postPurchaseStage: 'order_received',
            updatedAt: '2026-11-20T11:30:00.000Z',
          }),
        });
      if (req.method() === 'POST' && req.headers()['next-action'] && req.postData() === '[]')
        return route.fulfill({
          status: 200,
          contentType: 'text/x-component',
          body: '0:{"a":{"isAuthenticated":false,"user_id":null,"expiresAt":null,"status":"anonymous"},"f":[],"b":""}\n',
        });
      if (
        req.method() !== 'GET' ||
        u.pathname.startsWith('/next-api/') ||
        u.pathname.startsWith('/api/') ||
        u.searchParams.has('_rsc') ||
        req.headers()['next-router-prefetch']
      ) {
        blocked.push({ kind: 'service-or-prefetch', path: u.pathname });
        return route.fulfill({
          status: 503,
          contentType: 'application/json',
          body: '{"message":"Disabled in local review"}',
        });
      }
      if (u.pathname === '/_next/image' && /^https?:/.test(u.searchParams.get('url') || '')) {
        blocked.push({ kind: 'remote-image', path: u.pathname });
        return route.abort();
      }
      return route.continue();
    });
    for (const [name, url] of cases.filter(([name]) => !selected || selected.includes(name))) {
      blocked = [];
      errors = [];
      const response = await page.goto('http://localhost:3001' + url, { timeout: 60000 });
      await page.waitForLoadState('domcontentloaded');
      await page.waitForTimeout(1200);
      await page.evaluate(() => document.fonts.ready);
      await page.addScriptTag({ path: require.resolve('axe-core/axe.min.js') });
      const axe = await page.evaluate(() =>
        window.axe.run(document, {
          runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21aa'] },
        }),
      );
      const overflow = await page.evaluate(() =>
        [...document.querySelectorAll('body *')]
          .filter((el) => {
            const r = el.getBoundingClientRect(),
              s = getComputedStyle(el);
            return (
              r.width > 0 &&
              s.position !== 'fixed' &&
              (r.right > innerWidth + 1 || r.left < -1) &&
              el.closest('[aria-hidden="true"]') === null
            );
          })
          .map((el) => ({
            tag: el.tagName,
            text: el.textContent.slice(0, 80),
            width: Math.round(el.getBoundingClientRect().width),
          }))
          .slice(0, 30),
      );
      await page.screenshot({ path: path.join(out, `${name}-${width}.png`), fullPage: true });
      const focus = [];
      for (let i = 0; i < 5; i++) {
        await page.keyboard.press('Tab');
        focus.push(
          await page.evaluate(() => ({
            tag: document.activeElement.tagName,
            name: (
              document.activeElement.getAttribute('aria-label') ||
              document.activeElement.textContent
            )
              .trim()
              .slice(0, 65),
            outline: getComputedStyle(document.activeElement).outlineStyle,
            boxShadow: getComputedStyle(document.activeElement).boxShadow,
          })),
        );
      }
      const headings = await page.locator('h1').allTextContents();
      if (name === 'home')
        assert.equal(headings.join(' ').trim().replace(/\s+/g, ' '), 'CREATE CONNECT TRANSFORM');
      let menu;
      if ((name === 'home' || name === 'cart-empty') && width < 1024) {
        const menuId = name === 'home' ? 'site-navigation-drawer' : 'drawer-root';
        const menuName = name === 'home' ? 'site' : 'shop';
        const openLabel = `Open ${menuName} navigation`;
        const opener = page.locator(`button[aria-label="${openLabel}"]`);
        await opener.focus();
        await page.keyboard.press('Enter');
        await page.locator(`#${menuId}`).waitFor();
        assert.equal(await opener.getAttribute('aria-expanded'), 'true');
        const opened = await page.locator(`#${menuId}`).isVisible();
        await page
          .waitForFunction(
            (id) => document.getElementById(id)?.contains(document.activeElement),
            menuId,
            { timeout: 3000 },
          )
          .catch(() => {});
        const focusMoved = await page
          .locator(`#${menuId}`)
          .evaluate((el) => el.contains(document.activeElement));
        assert.equal(focusMoved, true, `${menuName} menu must receive focus on open`);
        const focused = await page.evaluate(() => ({
          tag: document.activeElement.tagName,
          name:
            document.activeElement.getAttribute('aria-label') ||
            document.activeElement.textContent.trim().slice(0, 70),
        }));
        await page.waitForFunction(
          (id) => {
            const rect = document.getElementById(id)?.getBoundingClientRect();
            return rect && rect.left >= -1 && rect.right <= innerWidth + 1;
          },
          menuId,
          { timeout: 3000 },
        );
        await page.screenshot({
          path: path.join(out, `${menuName}-menu-${width}.png`),
          fullPage: true,
        });
        const dialogAxe = await page.evaluate(() =>
          window.axe.run(document, {
            runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21aa'] },
          }),
        );
        for (let tab = 0; tab < 15; tab++) {
          await page.keyboard.press('Tab');
          assert.equal(
            await page.locator(`#${menuId}`).evaluate((el) => el.contains(document.activeElement)),
            true,
            `${menuName} menu must contain Tab focus`,
          );
        }
        await page.keyboard.press('Escape');
        await page.locator(`#${menuId}`).waitFor({ state: 'hidden' });
        await page
          .waitForFunction(
            (label) => document.activeElement?.getAttribute('aria-label') === label,
            openLabel,
            { timeout: 3000 },
          )
          .catch(() => {});
        const restored = await opener.evaluate((el) => el === document.activeElement);
        assert.equal(restored, true);
        menu = {
          openedWithKeyboard: opened,
          focusMoved,
          tabContained: true,
          focused,
          focusRestored: restored,
          violations: dialogAxe.violations.map((v) => v.id),
        };
      }
      results.push({
        menu,
        name,
        width,
        status: response.status(),
        url: page.url(),
        headings,
        documentWidth: await page.evaluate(() => ({
          viewport: innerWidth,
          scroll: document.documentElement.scrollWidth,
        })),
        violations: axe.violations.map((v) => ({
          id: v.id,
          impact: v.impact,
          nodes: v.nodes.map((n) => ({ target: n.target, summary: n.failureSummary })),
        })),
        overflow,
        focus,
        blocked,
        errors,
      });
      console.log(
        `${name} ${width}: status ${response.status()}, axe ${axe.violations.map((v) => v.id).join(',') || 'none'}`,
      );
    }
    await context.close();
  }
  await writeFile(path.join(out, 'checks.json'), JSON.stringify(results, null, 2));
  console.log(`Running-app results: ${out}`);
} finally {
  await browser.close();
}
