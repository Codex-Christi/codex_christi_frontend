import { createServer } from 'node:http';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
import { localPlaywright, reviewReportDirectory } from './playwright.mjs';
const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const shopOverview = process.env.UI_REVIEW_CASES === 'shop-overview';
const out =
  process.env.UI_REVIEW_OUT ||
  (shopOverview
    ? '/private/tmp/codex-christi-shop-overview-review'
    : '/private/tmp/codex-christi-ui-review');
const reports = await reviewReportDirectory(
  process.env.UI_REVIEW_LABEL || (shopOverview ? 'shop-overview' : 'baseline'),
);
const playwright = await localPlaywright();
const server = createServer(async (req, res) => {
  const pathname = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
  if (pathname.startsWith('/next-api/')) {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ message: 'No new tracking information. Showing saved updates.' }));
    return;
  }
  const source = pathname.startsWith('/media/')
    ? path.join(root, 'public', pathname)
    : path.join(out, pathname.slice(1));
  try {
    const data = await readFile(source);
    res.writeHead(200, {
      'Content-Type':
        {
          '.js': 'text/javascript',
          '.css': 'text/css',
          '.woff2': 'font/woff2',
          '.svg': 'image/svg+xml',
          '.png': 'image/png',
          '.jpg': 'image/jpeg',
          '.webp': 'image/webp',
        }[path.extname(source)] || 'application/octet-stream',
    });
    res.end(data);
  } catch {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end(await readFile(path.join(out, 'index.html')));
  }
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;
const browser = await playwright.chromium.launch({ headless: true });
const overviewPath = '/admin/shop';
const recoveryPath = '/admin/shop/paid-order-recovery';
const deliveryPath = '/admin/shop/delivery-reconciliation';
const overviewRequests = new Set([
  overviewPath,
  recoveryPath,
  deliveryPath,
  '/preview.js',
  '/preview.css',
  '/tailwind.css',
  '/inter.woff2',
  '/ocr.woff2',
]);
const overviewCases = ['populated', 'empty', 'unavailable', 'misaligned'].map((name) => [
  `shop-overview-${name}`,
  `${overviewPath}?scenario=${name}`,
]);
const cases =
  process.env.UI_REVIEW_CASES === 'buyer-tracking'
    ? [
        ['details-label-created', '/shop/account-overview/order-history/synthetic-order-0001?state=label-created'],
        ['standalone-tracking', '/shop/track-order'],
      ]
    : process.env.UI_REVIEW_CASES === 'fulfillment'
    ? [
        ['provider-timeline', '/preview/fulfillment-timeline'],
        ['details-label-created', '/shop/account-overview/order-history/synthetic-order-0001?state=label-created'],
      ]
    : process.env.UI_REVIEW_CASES === 'missing'
    ? [
        ['shop-not-found', '/preview/shop-not-found'],
        ['product-not-found', '/preview/product-not-found'],
      ]
    : [
        ['footer', '/preview/footer'],
        ['cart-empty', '/preview/cart-empty'],
        ['admin', '/preview/admin'],
        ['shop-not-found', '/preview/shop-not-found'],
        ['product-not-found', '/preview/product-not-found'],
        ['confirmation-received', '/shop/checkout/confirmation/synthetic-order-0001'],
        ['confirmation-address', '/shop/checkout/confirmation/synthetic-order-0001?state=address'],
        ['confirmation-busy', '/shop/checkout/confirmation/synthetic-order-0001?state=busy'],
        ['confirmation-copied', '/shop/checkout/confirmation/synthetic-order-0001?state=copied'],
        [
          'confirmation-production',
          '/shop/checkout/confirmation/synthetic-order-0001?state=production',
        ],
        ['confirmation-shipped', '/shop/checkout/confirmation/synthetic-order-0001?state=shipped'],
        [
          'confirmation-delivered',
          '/shop/checkout/confirmation/synthetic-order-0001?state=delivered',
        ],
        ['confirmation-delayed', '/shop/checkout/confirmation/synthetic-order-0001?state=delayed'],
        ['confirmation-unpaid', '/shop/checkout/confirmation/synthetic-order-0001?state=unpaid'],
        [
          'confirmation-lookup-error',
          '/shop/checkout/confirmation/synthetic-order-0001?state=lookup-error',
        ],
        ['confirmation-loading', '/shop/checkout/confirmation/synthetic-order-0001?state=loading'],
        ['confirmation-denied', '/shop/checkout/confirmation/synthetic-order-0001?state=denied'],
        ['history', '/shop/account-overview/order-history'],
        ['history-empty', '/shop/account-overview/order-history?state=empty'],
        ['history-unavailable', '/shop/account-overview/order-history?state=unavailable'],
        ['details', '/shop/account-overview/order-history/synthetic-order-0001'],
        [
          'details-tracking',
          '/shop/account-overview/order-history/synthetic-order-0001?state=shipped',
        ],
        [
          'details-unavailable',
          '/shop/account-overview/order-history/synthetic-order-0001?state=unavailable',
        ],
      ];
const results = [];
const trackingFixture = {
  orderToken: 'synthetic-tracking',
  reference: 'SYNTHETIC-TRACKING-ORDER',
  dateLabel: 'Paid',
  displayDate: '2026-11-20T10:00:00.000Z',
  updatedAt: '2026-11-20T11:30:00.000Z',
  status: 'Production started',
  postPurchaseStage: 'production_started',
  paidAmount: '$42.00',
  lines: [],
  milestones: [{ label: 'In production', at: '2026-11-20T11:30:00.000Z' }],
  packages: [
    {
      carrier: 'Example carrier',
      status: 'Shipping label created',
      trackingNumber: 'SYNTHETIC-TRACKING-0001',
      trackingUrl: 'https://tools.usps.com/tracking/synthetic',
    },
    {
      carrier: 'Example carrier',
      status: 'Shipping label created',
      trackingNumber: 'SYNTHETIC-TRACKING-WITH-A-LONG-UNBROKEN-REFERENCE-000000002',
      trackingUrl: null,
    },
  ],
};

async function checkShopOverview(page, name) {
  const misaligned = name.endsWith('-misaligned');
  const empty = name.endsWith('-empty');
  const unavailable = name.endsWith('-unavailable');
  const queues = page.getByRole('region', { name: 'Order queues', exact: true });
  await queues
    .getByText(misaligned ? 'Shop data target unavailable' : 'Development data', { exact: true })
    .waitFor();
  await queues
    .getByText('Current batch only, not a total for all payments.', { exact: true })
    .waitFor();
  const expected = [
    ['Open orders', 41, `${recoveryPath}?status=open`],
    ['Needs attention', unavailable ? 'Unavailable' : 29, deliveryPath],
    ['All released', 67, `${deliveryPath}?view=all`],
    ['In current review', 2, '/admin/shop/paypal-reconciliation'],
  ];
  for (const [label, count, href] of expected) {
    const link = queues.getByRole('link', {
      name: `${label} ${misaligned ? 'Unavailable' : empty ? 0 : count}`,
      exact: true,
    });
    assert.equal(await link.getAttribute('href'), href, `${label} goes to the counted queue`);
  }

  const keyboardDestinations = [];
  if (name === 'shop-overview-populated') {
    const cases = [
      ['Open orders 41', recoveryPath, '?status=open'],
      ['Needs attention 29', deliveryPath, ''],
      ['All released 67', deliveryPath, '?view=all'],
    ];
    for (const [label, pathname, search] of cases) {
      await queues.getByRole('link', { name: label, exact: true }).press('Enter');
      await page.waitForURL((url) => url.pathname === pathname && url.search === search);
      if (pathname === recoveryPath) {
        assert.equal(await page.locator('select[name="status"]').inputValue(), 'open');
      } else if (search) {
        await page.getByRole('link', { name: 'View order TEST-DELIVERED', exact: true }).waitFor();
      } else {
        await page.getByRole('link', { name: 'View order TEST-HELD', exact: true }).waitFor();
        assert.equal(
          await page.getByRole('link', { name: 'View order TEST-DELIVERED', exact: true }).count(),
          0,
        );
      }
      keyboardDestinations.push(pathname + search);
      await page.goBack();
      await queues.waitFor();
    }
  }
  return { links: expected.length, keyboardDestinations };
}

try {
  for (const width of process.env.UI_REVIEW_LABEL === 'baseline' ||
  process.env.UI_REVIEW_LABEL === 'missing-before'
    ? [375, 1280]
    : [320, 375, 1280]) {
    const page = await browser.newPage({
      viewport: { width, height: 900 },
      reducedMotion: 'reduce',
      ...(shopOverview ? { serviceWorkers: 'block' } : {}),
    });
    if (shopOverview) page.setDefaultTimeout(6000);
    const external = [];
    const errors = [];
    page.on('pageerror', (error) => {
      errors.push(error.message);
      console.error('Preview page error:', error.message);
    });
    await page.route('**/*', (route) => {
      const u = new URL(route.request().url());
      if (
        u.hostname === '127.0.0.1' &&
        u.port === String(port) &&
        (!shopOverview || (route.request().method() === 'GET' && overviewRequests.has(u.pathname)))
      )
        return route.continue();
      external.push(shopOverview ? u.href : u.origin);
      return route.abort();
    });
    await page.route('**/next-api/shop/order-tracking**', (route) => {
      if (shopOverview) return route.fallback();
      const expiresAt = Date.now() + 600_000;
      const endpoint = new URL(route.request().url()).pathname;
      assert.equal(route.request().method(), 'GET');
      return route.fulfill({
        json: endpoint.endsWith('/synthetic-tracking')
          ? { ok: true, expiresAt, order: trackingFixture }
          : {
              ok: true,
              access: 'email',
              viewerKey: 'email:synthetic',
              email: 'buyer@example.test',
              orders: [trackingFixture],
              nextCursor: null,
              expiresAt,
            },
      });
    });
    for (const [name, url] of shopOverview ? overviewCases : cases) {
      await page.goto(`http://127.0.0.1:${port}${url}`);
      await page.locator('h1').first().waitFor({ timeout: 10000 });
      let interaction;
      if (shopOverview) interaction = await checkShopOverview(page, name);
      if (name === 'provider-timeline') {
        await page.getByText('Actual push time', { exact: true }).waitFor();
        const packageProgress = page.getByRole('region', { name: 'Package progress' });
        await packageProgress.getByText('DEMO-TRACKING-001', { exact: true }).waitFor();
        await packageProgress.getByRole('link', { name: 'Track package' }).waitFor();
        await packageProgress.getByText('Estimate: 4 business days', { exact: true }).waitFor();
        await packageProgress.getByText('Estimate: 13 business days', { exact: true }).waitFor();
        await packageProgress.getByText('Shipping label created', { exact: true }).waitFor();
        const disclosure = page.getByText('Recent provider events (2)', { exact: true });
        await disclosure.focus();
        await page.keyboard.press('Enter');
        await page.getByText('Package tracking updated', { exact: true }).waitFor();
      }
      if (name === 'details-label-created') {
        await page.getByText('In production', { exact: true }).waitFor();
        await page.getByText(/Shipping label created/).waitFor();
        await page.getByText('Estimated delivery date:', { exact: false }).waitFor();
        await page.getByRole('link', { name: 'Track package 1 with Example carrier' }).waitFor();
        assert.equal(await page.getByText('Shipment started', { exact: true }).count(), 0);
      }
      if (name === 'standalone-tracking') {
        await page.getByRole('button', { name: /SYNTHETIC-TRACKING-ORDER/ }).click();
        await page.getByRole('heading', { name: 'Package 2' }).waitFor();
      }
      if (['details-label-created', 'standalone-tracking'].includes(name)) {
        const tracking = page.getByRole('region', { name: 'Tracking', exact: true });
        const timeline = page.getByRole('region', { name: 'Fulfillment progress' });
        await tracking.getByText('SYNTHETIC-TRACKING-0001', { exact: true }).waitFor();
        assert.equal(await timeline.locator('li').first().locator('strong').textContent(), 'In production');
        assert.equal(await tracking.locator('xpath=ancestor::details').count(), 0);
        const label = await tracking.boundingBox();
        const progress = await timeline.boundingBox();
        assert.ok(width < 500 ? label.y < progress.y : label.x > progress.x);
      }
      await page.evaluate(() => document.fonts.ready);
      const images = await page
        .locator('img')
        .evaluateAll((images) =>
        images.map((image) => ({
          src: image.getAttribute('src'),
          loaded: image.complete && image.naturalWidth > 0,
        })),
      );
      assert.equal(
        images.every((image) => image.loaded),
        true,
        `${name} ${width}: image did not load`,
      );
      await page.addScriptTag({ path: require.resolve('axe-core/axe.min.js') });
      const axe = await page.evaluate(() =>
        window.axe.run(document, {
          runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21aa'] },
        }),
      );
      const overflow = await page.evaluate(() =>
        [...document.querySelectorAll('main *')]
          .filter((el) => {
            const r = el.getBoundingClientRect();
            return r.width > 0 && (r.right > innerWidth + 1 || r.left < -1);
          })
          .map((el) => ({
            tag: el.tagName,
            text: el.textContent.slice(0, 80),
            width: Math.round(el.getBoundingClientRect().width),
          })),
      );
      if (shopOverview) {
        assert.equal(
          await page.evaluate(() => document.documentElement.scrollWidth),
          width,
          `${name} must fit the viewport`,
        );
      }
      if (name === 'admin') {
        await page.evaluate(() => {
          window.reviewClipboardFail = true;
          Object.defineProperty(navigator, 'clipboard', {
            configurable: true,
            value: {
              writeText: async () => {
                if (window.reviewClipboardFail) throw new Error('Synthetic rejection');
              },
            },
          });
        });
        const copy = page.getByRole('button', { name: 'Copy order reference' });
        await copy.focus();
        await copy.click();
        await page.getByRole('status').filter({ hasText: 'Copy failed.' }).waitFor();
        const failure = {
          text: await page.getByRole('status').textContent(),
          describedBy: await copy.getAttribute('aria-describedby'),
          focus: await copy.evaluate((el) => el === document.activeElement),
        };
        await page.screenshot({
          path: path.join(reports, `admin-copy-failed-${width}.png`),
          fullPage: true,
        });
        const failureAxe = await page.evaluate(() =>
          window.axe.run(document, {
            runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21aa'] },
          }),
        );
        failure.violations = failureAxe.violations.map((v) => v.id);
        await page.evaluate(() => (window.reviewClipboardFail = false));
        await copy.click();
        await page.getByRole('status').filter({ hasText: 'order reference copied.' }).waitFor();
        interaction = {
          failure,
          success: await page.getByRole('status').textContent(),
          activeLinks: await page.locator('[aria-current=page]').count(),
        };
      }
      if (name === 'confirmation-busy')
        interaction = {
          disabled: await page.getByRole('button', { name: 'Checking status…' }).isDisabled(),
        };
      if (name === 'confirmation-copied')
        interaction = { announced: await page.getByRole('status').allTextContents() };
      await page.screenshot({ path: path.join(reports, `${name}-${width}.png`), fullPage: true });
      const focus = [];
      await page.locator('body').click({ position: { x: 1, y: 1 } });
      for (let i = 0; i < 5; i++) {
        await page.keyboard.press('Tab');
        focus.push(
          await page.evaluate(() => ({
            tag: document.activeElement.tagName,
            text: (
              document.activeElement.getAttribute('aria-label') ||
              document.activeElement.textContent
            )
              .trim()
              .slice(0, 75),
            outline: getComputedStyle(document.activeElement).outlineStyle,
            outlineWidth: getComputedStyle(document.activeElement).outlineWidth,
          })),
        );
      }
      results.push({
        name,
        width,
        interaction,
        images,
        violations: axe.violations.map((v) => ({
          id: v.id,
          impact: v.impact,
          description: v.description,
          nodes: v.nodes.map((n) => ({ target: n.target, summary: n.failureSummary })),
        })),
        overflow,
        focus,
        errors: [...errors],
        externalRequests: [...new Set(external)],
      });
    }

    if (shopOverview) {
      await page.close();
      continue;
    }
    await page.goto(`http://127.0.0.1:${port}/shop/account-overview/order-history`);
    await page.getByRole('link', { name: 'Order details', exact: true }).first().click();
    assert.equal(
      new URL(page.url()).pathname,
      '/shop/account-overview/order-history/synthetic-order-0001',
    );
    await page.getByRole('link', { name: 'View status', exact: true }).click();
    assert.equal(new URL(page.url()).pathname, '/shop/checkout/confirmation/synthetic-order-0001');
    await page.getByRole('link', { name: 'Back to order details', exact: true }).click();
    assert.equal(
      new URL(page.url()).pathname,
      '/shop/account-overview/order-history/synthetic-order-0001',
    );
    await page.getByRole('link', { name: 'View status', exact: true }).click();
    await page.getByRole('link', { name: 'Details and tracking', exact: true }).click();
    assert.equal(new URL(page.url()).hash, '#delivery-updates');
    await page.locator('#delivery-updates').waitFor();
    await page.getByRole('button', { name: 'Check tracking', exact: true }).click();
    await page.getByRole('status').filter({ hasText: 'No new tracking information.' }).waitFor();
    await page.getByRole('link', { name: 'Back to orders', exact: true }).click();
    await page.getByRole('link', { name: 'View status', exact: true }).first().click();
    await page.getByRole('link', { name: 'Back to orders', exact: true }).click();
    assert.equal(new URL(page.url()).pathname, '/shop/account-overview/order-history');
    results.push({
      name: 'order-navigation',
      width,
      passed: true,
      checks: [
        'History to details',
        'Details to status and back',
        'Status to delivery anchor',
        'Mocked tracking refresh feedback',
        'History to status and back',
      ],
    });
    await page.close();
  }
  await writeFile(path.join(reports, 'checks.json'), JSON.stringify(results, null, 2));
  if (shopOverview) {
    const failed = results.filter(
      (result) =>
        result.violations.length ||
        result.overflow.length ||
        result.errors.length ||
        result.externalRequests.length,
    );
    assert.deepEqual(
      failed,
      [],
      'Shop Overview fixture had accessibility, layout, or request failures',
    );
  }
  console.log(
    JSON.stringify(
      {
        screens: results.filter((result) => result.violations).length,
        navigationChecks: shopOverview
          ? results.reduce(
              (total, result) => total + result.interaction.keyboardDestinations.length,
              0,
            )
          : results.filter((result) => result.name === 'order-navigation').length,
        violationScreens: results
          .filter((x) => x.violations?.length)
          .map((x) => ({ name: x.name, width: x.width, rules: x.violations.map((v) => v.id) })),
        overflowScreens: results
          .filter((x) => x.overflow?.length)
          .map((x) => ({ name: x.name, width: x.width })),
        externalRequests: [...new Set(results.flatMap((x) => x.externalRequests || []))],
        errors: [...new Set(results.flatMap((x) => x.errors || []))],
        reports,
      },
      null,
      2,
    ),
  );
} finally {
  await browser.close();
  server.close();
}
