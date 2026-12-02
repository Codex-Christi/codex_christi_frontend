import { createServer } from 'node:http';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { localPlaywright, reviewReportDirectory } from '../playwright.mjs';
const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const label = process.env.STOREFRONT_REVIEW_LABEL || 'before';
const out = process.env.STOREFRONT_REVIEW_OUT || `/private/tmp/codex-christi-storefront-${label}`;
const report = await reviewReportDirectory('sitewide', `storefront-${label}`);
const fixtureImages = {
  'front.png': 'launch_merch_grid_rb_hoodie.png',
  'back.png': 'launch_merch_grid_ph4C_hoodie.png',
  'detail.png': 'launch_merch_grid_brand-shirt-pink.png',
};
const server = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const pathname = decodeURIComponent(url.pathname);
  if (req.method !== 'GET' || pathname.startsWith('/next-api/')) {
    res.writeHead(500);
    res.end('Unmocked request');
    return;
  }
  let source = pathname.startsWith('/media/')
    ? path.join(root, 'public', pathname)
    : pathname.startsWith('/fixture/')
      ? path.join(root, 'public', fixtureImages[path.basename(pathname)] || '')
      : path.join(out, pathname.slice(1));
  if (pathname === '/local-us-flag.svg')
    source = path.join(root, 'node_modules/country-flag-icons/1x1/US.svg');
  try {
    const data = await readFile(source);
    res.writeHead(200, {
      'Content-Type':
        {
          '.js': 'text/javascript',
          '.css': 'text/css',
          '.png': 'image/png',
          '.jpg': 'image/jpeg',
          '.webp': 'image/webp',
          '.svg': 'image/svg+xml',
          '.woff2': 'font/woff2',
          '.ttf': 'font/ttf',
        }[path.extname(source)] || 'application/octet-stream',
    });
    res.end(data);
  } catch {
    if (path.extname(pathname) && !pathname.includes('/shop/')) {
      res.writeHead(404);
      res.end('Missing review asset');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end(await readFile(path.join(out, 'index.html')));
  }
});
await new Promise((resolve, reject) => {
  server.once('error', reject);
  server.listen(0, '127.0.0.1', resolve);
});
const port = server.address().port;
const { chromium } = await localPlaywright();
const browser = await chromium.launch({ headless: true });
const cases = [
  ['shop', '/shop'],
  ['categories', '/shop/categories/all'],
  ['category', '/shop/category/hoodies'],
  ['category-empty', '/shop/category/hoodies?state=empty'],
  ['category-page2', '/shop/category/hoodies/page/2'],
  ['search-blank', '/shop/search'],
  ['search', '/shop/search?q=hope'],
  ['search-page-beyond-end', '/shop/search?q=hope&page=20'],
  ['search-saved', '/shop/search?q=hope&state=saved'],
  ['search-empty', '/shop/search?q=hope&state=empty'],
  ['search-unavailable', '/shop/search?q=hope&state=unavailable'],
  ['product', '/shop/product/synthetic-hoodie'],
  ['product-loading', '/shop/product/synthetic-hoodie?state=loading'],
  ['product-error', '/shop/product/synthetic-hoodie?state=error'],
  ['product-unavailable', '/shop/product/synthetic-hoodie?state=unavailable'],
  ['cart', '/shop/cart'],
  ['cart-empty', '/shop/cart?state=empty'],
  ['cart-hydrating', '/shop/cart?state=hydrating'],
  ['cart-loading', '/shop/cart?state=loading'],
  ['cart-conflict', '/shop/cart?state=conflict'],
  ['cart-offline', '/shop/cart?state=offline'],
  ['cart-unavailable', '/shop/cart?state=unavailable'],
  ['cart-error', '/shop/cart?state=error'],
  ['cart-write-error', '/shop/cart?state=write-error'],
  ['cart-storage-error', '/shop/cart?state=storage-error'],
  ['wishlist', '/shop/my-wishlist'],
  ['wishlist-denied', '/shop/my-wishlist?state=denied'],
  ['wishlist-empty', '/shop/my-wishlist?state=empty'],
  ['wishlist-loading', '/shop/my-wishlist?state=loading'],
  ['wishlist-error', '/shop/my-wishlist?state=error'],
];
const selected = process.env.STOREFRONT_REVIEW_CASES?.split(',');
const dialogOnly = process.env.STOREFRONT_REVIEW_DIALOG_ONLY === '1';
const notificationOnly = process.env.STOREFRONT_REVIEW_NOTIFICATION_ONLY === '1';
const errorOnly = process.env.STOREFRONT_REVIEW_IMAGE_ERROR_ONLY === '1';
const results = [];
const interactions = [];
try {
  for (const width of process.env.STOREFRONT_REVIEW_WIDTHS?.split(',').map(Number) ?? [
    320, 375, 1280,
  ]) {
    const page = await browser.newPage({
      viewport: { width, height: 900 },
      reducedMotion: 'reduce',
    });
    page.setDefaultTimeout(10000);
    let failGalleryImage = false;
    const errors = [];
    const blocked = [];
    page.on('pageerror', (error) => {
      errors.push(error.message);
      console.error(error.message);
    });
    await page.route('**/*', async (route) => {
      const u = new URL(route.request().url());
      if (u.hostname === '127.0.0.1' && u.port === String(port)) {
        if (failGalleryImage && u.pathname === '/fixture/back.png')
          return route.fulfill({ status: 404, body: 'Synthetic image failure' });
        return route.continue();
      }
      if (u.hostname === 'react-circle-flags.pages.dev')
        return route.fulfill({
          status: 200,
          contentType: 'image/svg+xml',
          body: await readFile(
            path.join(root, 'node_modules/country-flag-icons/1x1/US.svg'),
            'utf8',
          ),
        });
      blocked.push(u.origin);
      return route.abort();
    });
    const visit = async (url) => {
      await page.goto(`http://127.0.0.1:${port}${url}`);
      await page.waitForFunction(() => Boolean(window.__storefrontReview));
      await page.locator('nav').first().waitFor();
      await page.evaluate(() => document.fonts.ready);
      await page.waitForTimeout(350);
    };
    const capture = async (name) => {
      await page.addScriptTag({ path: require.resolve('axe-core/axe.min.js') });
      const axe = await page.evaluate(() =>
        window.axe.run(document, {
          runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21aa'] },
        }),
      );
      const dimensions = await page.evaluate(() => ({
        viewport: innerWidth,
        page: document.documentElement.scrollWidth,
        body: document.body.scrollWidth,
      }));
      const clippedControls = await page.locator('button,a,input,select').evaluateAll((elements) =>
        elements
          .filter((element) => {
            const r = element.getBoundingClientRect();
            return (
              r.width > 1 &&
              r.height > 1 &&
              (r.left < -1 || r.right > innerWidth + 1) &&
              !element.closest('#launch-merch-products')
            );
          })
          .map((element) => ({
            tag: element.tagName,
            name: (element.getAttribute('aria-label') || element.textContent).trim().slice(0, 70),
          })),
      );
      const images = await page.locator('img').evaluateAll((images) =>
        images
          .filter((image) => image.getBoundingClientRect().height > 0)
          .map((image) => ({
            src: image.getAttribute('src'),
            loaded: image.complete && image.naturalWidth > 0,
          })),
      );
      await page.screenshot({ path: path.join(report, `${name}-${width}.png`), fullPage: true });
      return {
        name,
        width,
        headings: await page.locator('h1').allTextContents(),
        dimensions,
        clippedControls,
        images,
        expectedImageFailure: name === 'product-image-error',
        violations: axe.violations.map((v) => ({
          id: v.id,
          impact: v.impact,
          nodes: v.nodes.map((n) => ({ target: n.target, summary: n.failureSummary })),
        })),
        errors: [...errors],
        blocked: [...new Set(blocked)],
      };
    };
    for (const [name, url] of cases.filter(
      ([name]) =>
        !dialogOnly && !notificationOnly && !errorOnly && (!selected || selected.includes(name)),
    )) {
      errors.length = 0;
      blocked.length = 0;
      await visit(url);
      if (name === 'cart-loading') {
        await page.waitForFunction(() => window.__storefrontCartQuoteReview?.pending());
        assert.equal(
          await page.getByRole('button', { name: 'Proceed to Checkout', exact: true }).isDisabled(),
          true,
        );
      }
      results.push(await capture(name));
      console.log(
        `${label} ${name} ${width}: axe ${
          results
            .at(-1)
            .violations.map((v) => v.id)
            .join(',') || 'none'
        }`,
      );
      if (name === 'cart-loading') {
        const productRows = page.locator('article').filter({
          has: page.getByRole('button', { name: 'Remove item from cart', exact: true }),
        });
        const measure = async (action) => ({
          products: await productRows.evaluateAll((rows) =>
            rows.map((row) => {
              const { x, y, width, height } = row.getBoundingClientRect();
              return { x, y, width, height };
            }),
          ),
          action: await action.boundingBox(),
          summary: await page
            .getByRole('heading', { name: 'Order Summary', exact: true })
            .locator('..')
            .boundingBox(),
          rows: await Promise.all(
            [/^Subtotal$/, /^(Shipping estimate|Est\. Shipping Fee)/, /^Estimated Total$/].map(
              (label) => page.getByText(label).locator('..').boundingBox(),
            ),
          ),
        });
        const before = await measure(
          page.getByRole('button', { name: 'Proceed to Checkout', exact: true }),
        );
        assert(before.products.length > 0, 'The pending cart must contain product rows.');
        await page.evaluate(() => window.__storefrontCartQuoteReview.release());
        const checkoutLink = page.getByRole('link', {
          name: 'Proceed to Checkout',
          exact: true,
        });
        await checkoutLink.waitFor();
        await page.evaluate(
          () =>
            new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
        );
        assert.equal(await checkoutLink.getAttribute('href'), '/shop/checkout');
        assert.equal(
          await page.getByRole('button', { name: 'Proceed to Checkout', exact: true }).count(),
          0,
        );
        const after = await measure(checkoutLink);
        assert.equal(after.products.length, before.products.length);
        const assertBounds = (previous, current, name) => {
          assert(previous && current, `${name} must be rendered before and after the quote.`);
          for (const dimension of ['x', 'y', 'width', 'height'])
            assert(
              Math.abs(previous[dimension] - current[dimension]) <= 1,
              `${name} ${dimension} changed at ${width}px: ${previous[dimension]} → ${current[dimension]}`,
            );
        };
        before.products.forEach((bounds, index) =>
          assertBounds(bounds, after.products[index], `Cart row ${index + 1}`),
        );
        assertBounds(before.action, after.action, 'Checkout action');
        assertBounds(before.summary, after.summary, 'Order summary');
        before.rows.forEach((bounds, index) =>
          assertBounds(bounds, after.rows[index], `Summary row ${index + 1}`),
        );
        interactions.push({
          name: 'cart-loading-settles-without-layout-shift',
          width,
          passed: true,
          before,
          after,
        });
        results.push(await capture('cart-loading-settled'));
      }
    }
    if (
      !dialogOnly &&
      !notificationOnly &&
      !errorOnly &&
      process.env.STOREFRONT_REVIEW_SKIP_INTERACTIONS !== '1' &&
      (!selected || process.env.STOREFRONT_REVIEW_INTERACTIONS === '1')
    ) {
      await visit('/shop/product/synthetic-hoodie');
      await page.getByRole('radiogroup', { name: /^Size/ }).waitFor();
      await page.getByRole('radio', { name: 'M', exact: true }).focus();
      await page.keyboard.press('Space');
      await page.getByRole('radio', { name: 'Black', exact: true }).focus();
      await page.keyboard.press('Space');
      results.push(await capture('product-selected'));
      await page.getByRole('button', { name: /^Add to cart$/i }).click();
      await page.waitForFunction(() => window.__storefrontReview.cart().length === 1);
      interactions.push({ name: 'product-add-to-cart', width, passed: true });
      results.push(await capture('product-add-success'));
      await page.locator('[data-sonner-toast]').waitFor({ state: 'hidden' });
      results.push(await capture('product-after-add'));
      await page.getByRole('button', { name: 'Open fullscreen' }).click();
      await page.locator('.yarl__root').waitFor();
      results.push(await capture('product-lightbox'));
      await page.keyboard.press('Escape');
      await page.locator('.yarl__root').waitFor({ state: 'hidden' });
      interactions.push({ name: 'gallery-keyboard-close', width, passed: true });
      await page.evaluate(() => {
        Object.defineProperty(navigator, 'share', { configurable: true, value: undefined });
        Object.defineProperty(navigator, 'clipboard', {
          configurable: true,
          value: {
            writeText: async () => {
              window.__shareCopied = true;
            },
          },
        });
      });
      await page.getByRole('button', { name: 'Share this product' }).click();
      await page
        .getByText('Product URL copied to clipboard.', { exact: true })
        .or(page.getByText('Product link copied.', { exact: true }))
        .waitFor();
      assert.equal(await page.evaluate(() => window.__shareCopied), true);
      await page.evaluate(() =>
        Object.defineProperty(navigator, 'clipboard', {
          configurable: true,
          value: {
            writeText: async () => {
              throw Error('Synthetic rejection');
            },
          },
        }),
      );
      await page.getByRole('button', { name: 'Share this product' }).click();
      await page
        .getByText('We could not share this product. Please try again.', { exact: true })
        .waitFor();
      results.push(await capture('product-share-error'));
      interactions.push({ name: 'product-share-copy-and-error', width, passed: true });
      failGalleryImage = true;
      await visit('/shop/product/synthetic-hoodie?state=image-error');
      await page.getByRole('radio', { name: 'M', exact: true }).focus();
      await page.keyboard.press('Space');
      await page.getByRole('radio', { name: 'Black', exact: true }).focus();
      await page.keyboard.press('Space');
      await page.getByRole('button', { name: 'Retry image 2', exact: true }).waitFor();
      await page.getByRole('button', { name: 'Retry image 2', exact: true }).click();
      await page.getByRole('button', { name: 'Retry image', exact: true }).waitFor();
      await page.waitForFunction(
        () => {
          const button = [...document.querySelectorAll('button')].find(
            (button) => button.textContent.trim() === 'Retry image',
          );
          const region = button?.closest('[aria-roledescription="carousel"]');
          if (!button || !region) return false;
          const b = button.getBoundingClientRect(),
            r = region.getBoundingClientRect();
          return Math.abs(b.left + b.width / 2 - (r.left + r.width / 2)) < 2;
        },
        null,
        { timeout: 3000 },
      );
      results.push(await capture('product-image-error'));
      failGalleryImage = false;
      await page.getByRole('button', { name: 'Retry image', exact: true }).focus();
      await page.keyboard.press('Space');
      await page.getByRole('button', { name: 'Go to image 2', exact: true }).waitFor();
      await page.waitForFunction(() =>
        [...document.querySelectorAll('img[src*="back.png"]')]
          .filter((image) => image.getBoundingClientRect().height > 0)
          .every((image) => image.complete && image.naturalWidth > 0),
      );
      interactions.push({ name: 'gallery-image-retry', width, passed: true });
      await visit('/shop/product/synthetic-hoodie?state=many-images');
      await page.getByRole('radio', { name: 'M', exact: true }).focus();
      await page.keyboard.press('Space');
      await page.getByRole('radio', { name: 'Black', exact: true }).focus();
      await page.keyboard.press('Space');
      await page.getByRole('button', { name: 'Go to image 6', exact: true }).waitFor();
      const thumbnailBounds = await page
        .getByRole('button', { name: /Go to image [0-9]/ })
        .evaluateAll((buttons) =>
          buttons.map((button) => {
            const r = button.getBoundingClientRect();
            return { left: r.left, right: r.right, width: r.width, height: r.height };
          }),
        );
      assert(
        thumbnailBounds.every(
          (r) => r.left >= 0 && r.right <= width && r.width >= 44 && r.height >= 44,
        ),
      );
      results.push(await capture('product-many-images'));
      interactions.push({ name: 'gallery-six-thumbnails-fit', width, passed: true });

      await visit('/shop/product/synthetic-hoodie?state=write-error');
      await page.getByRole('radio', { name: 'M', exact: true }).focus();
      await page.keyboard.press('Space');
      await page.getByRole('radio', { name: 'Black', exact: true }).focus();
      await page.keyboard.press('Space');
      await page.getByRole('button', { name: /^Add to cart$/i }).click();
      await page.getByRole('alert').filter({ hasText: 'We could not save this item.' }).waitFor();
      assert.equal(await page.evaluate(() => window.__storefrontReview.cart().length), 0);
      results.push(await capture('product-save-error'));
      interactions.push({ name: 'product-failed-save-keeps-selection', width, passed: true });

      await visit('/shop/cart');
      await page
        .getByRole('button', { name: /Increase quantity of/ })
        .first()
        .click();
      await page.waitForFunction(() => window.__storefrontReview.cart()[0].quantity === 3);
      await page
        .getByRole('button', { name: /Decrease quantity of/ })
        .first()
        .click();
      await page.waitForFunction(() => window.__storefrontReview.cart()[0].quantity === 2);
      const remove = page
        .getByRole('button', { name: 'Remove item from cart', exact: true })
        .first();
      await remove.click();
      await page.getByRole('alertdialog').waitFor();
      results.push(await capture('cart-remove-dialog'));
      await page.getByRole('button', { name: 'Cancel', exact: true }).click();
      assert.equal(await remove.evaluate((el) => el === document.activeElement), true);
      await remove.click();
      await page
        .getByRole('alertdialog')
        .getByRole('button', { name: 'Remove', exact: true })
        .click();
      await page.waitForFunction(() => window.__storefrontReview.cart().length === 1);
      interactions.push({
        name: 'cart-quantity-remove-cancel',
        width,
        passed: true,
        focusAfterRemove: await page.evaluate(() => ({
          tag: document.activeElement.tagName,
          text: document.activeElement.textContent.trim().slice(0, 50),
        })),
      });
      await visit('/shop/cart?state=conflict');
      await page.getByRole('button', { name: 'Compare saved quantities' }).click();
      results.push(await capture('cart-conflict-expanded'));
      await page.getByRole('button', { name: 'Use 3 saved online' }).click();
      await page.waitForFunction(() => window.__storefrontReview.cart()[0].quantity === 3);
      interactions.push({ name: 'cart-conflict-choice', width, passed: true });
      await visit('/shop/cart?state=write-error');
      await page
        .getByRole('button', { name: /Increase quantity of/ })
        .first()
        .click();
      await page
        .getByRole('alert')
        .filter({ hasText: 'This change could not be saved.' })
        .waitFor();
      results.push(await capture('cart-quantity-error'));
      assert.equal(await page.evaluate(() => window.__storefrontReview.cart()[0].quantity), 2);
      interactions.push({ name: 'cart-failed-save-retains-quantity', width, passed: true });
      await visit('/shop/my-wishlist');
      await page
        .getByRole('button', { name: /Choose options for/ })
        .first()
        .click();
      await page.getByRole('dialog').waitFor();
      await page.getByLabel('Choose an option').selectOption({ index: 1 });
      results.push(await capture('wishlist-options'));
      await page.getByRole('button', { name: /^Add to cart(?: \+)?$/i }).click();
      await page.getByRole('dialog').waitFor({ state: 'hidden' });
      await page.waitForFunction(() => window.__storefrontReview.cart().length === 1);
      interactions.push({ name: 'wishlist-options-to-cart', width, passed: true });
      await page
        .getByRole('button', { name: /Remove .* from wishlist/ })
        .first()
        .click();
      await page.waitForFunction(
        () => document.querySelectorAll('ul[aria-label="Saved products"] >li').length === 3,
      );
      interactions.push({ name: 'wishlist-remove', width, passed: true });
      await visit('/shop/my-wishlist?state=write-error');
      await page
        .getByRole('button', { name: /Remove .* from wishlist/ })
        .first()
        .click();
      await page
        .getByRole('alert')
        .filter({ hasText: 'We could not update your wishlist.' })
        .waitFor();
      assert.equal(await page.locator('ul[aria-label="Saved products"] >li').count(), 4);
      results.push(await capture('wishlist-remove-error'));
      interactions.push({ name: 'wishlist-failed-remove-retains-product', width, passed: true });

      await visit('/shop/category/hoodies');
      await page
        .getByRole('button', { name: /Add .* to cart/ })
        .first()
        .click();
      await page.getByRole('radio', { name: 'M', exact: true }).waitFor();
      results.push(await capture('category-options'));
      await page.keyboard.press('Escape');
      interactions.push({ name: 'category-options-keyboard-close', width, passed: true });
      await page.getByRole('link', { name: 'Next page', exact: true }).click();
      assert(new URL(page.url()).pathname.endsWith('/page/2'));
      await page.getByRole('link', { name: 'Previous page', exact: true }).click();
      assert.equal(new URL(page.url()).pathname, '/shop/category/hoodies');
      interactions.push({ name: 'category-next-previous', width, passed: true });
      await visit('/shop/search?q=hope&page=20');
      await page.getByRole('link', { name: 'Back to the first results page', exact: true }).click();
      assert.equal(new URL(page.url()).search, '?q=hope&page=1');
      interactions.push({ name: 'search-out-of-range-recovery', width, passed: true });
      await visit('/shop/search?q=hope');
      const search = page.getByRole('combobox', { name: 'Search products' }).last();
      await search.fill('Hope');
      await page.getByRole('option').first().waitFor();
      await search.press('ArrowDown');
      assert(await search.getAttribute('aria-activedescendant'));
      results.push(await capture('search-suggestions'));
      await search.press('Enter');
      assert(new URL(page.url()).pathname.startsWith('/shop/product/'));
      interactions.push({ name: 'search-keyboard-suggestion', width, passed: true });
    }
    if (dialogOnly) {
      await visit('/shop/my-wishlist');
      const opener = page.getByRole('button', { name: /Choose options for/ }).first();
      await opener.focus();
      await page.keyboard.press('Enter');
      const dialog = page.getByRole('dialog');
      await dialog.waitFor();
      await page.getByLabel('Choose an option').waitFor();
      const close = dialog.getByRole('button', { name: 'Close', exact: true });
      await close.focus();
      const bounds = await close.boundingBox();
      assert(bounds.width >= 44 && bounds.height >= 44);
      const focusStyle = await close.evaluate((element) => ({
        outline: getComputedStyle(element).outlineColor,
        boxShadow: getComputedStyle(element).boxShadow,
        color: getComputedStyle(element).color,
      }));
      results.push(await capture('wishlist-dialog-focus'));
      for (let tab = 0; tab < 12; tab++) {
        await page.keyboard.press('Tab');
        assert.equal(
          await dialog.evaluate((element) => element.contains(document.activeElement)),
          true,
        );
      }
      await close.focus();
      await page.keyboard.press('Space');
      await dialog.waitFor({ state: 'hidden' });
      await page.waitForFunction(() =>
        document.activeElement?.getAttribute('aria-label')?.startsWith('Choose options for'),
      );
      assert.equal(await opener.evaluate((element) => element === document.activeElement), true);
      interactions.push({
        name: 'wishlist-dialog-target-keyboard-close-and-trap',
        width,
        passed: true,
        bounds,
        focusStyle,
      });
      await page.keyboard.press('Enter');
      await dialog.waitFor();
      await page.keyboard.press('Escape');
      await dialog.waitFor({ state: 'hidden' });
      await page.waitForFunction(() =>
        document.activeElement?.getAttribute('aria-label')?.startsWith('Choose options for'),
      );
      interactions.push({ name: 'wishlist-dialog-escape-focus-return', width, passed: true });
      await visit('/shop/product/synthetic-hoodie');
      const chart = page.getByRole('region', { name: 'Product size chart', exact: true });
      await chart.focus();
      const overflow = await chart.evaluate((element) => element.scrollWidth > element.clientWidth);
      if (overflow) {
        await page.keyboard.press('ArrowRight');
        await page.waitForFunction(
          () => document.querySelector('.product-size-table-scroll').scrollLeft > 0,
        );
      }
      results.push(await capture('product-size-chart-keyboard'));
      interactions.push({
        name: 'product-size-chart-keyboard-scroll',
        width,
        passed: true,
        overflow,
      });
    }
    if (notificationOnly) {
      await visit('/shop/my-wishlist');
      await page
        .getByRole('button', { name: /Remove .* from wishlist/ })
        .first()
        .click();
      await page.waitForFunction(
        () => document.querySelectorAll('ul[aria-label="Saved products"] >li').length === 3,
      );
      await page.locator('[data-sonner-toast]').filter({ hasText: 'Wishlist updated' }).waitFor();
      assert.equal(await page.getByText('Action Successful!', { exact: true }).count(), 0);
      results.push(await capture('wishlist-remove-success'));
      interactions.push({ name: 'wishlist-specific-success-notification', width, passed: true });
      await visit('/shop/my-wishlist?state=write-error');
      await page
        .getByRole('button', { name: /Remove .* from wishlist/ })
        .first()
        .click();
      await page
        .locator('[data-sonner-toast]')
        .filter({ hasText: 'We could not update your wishlist.' })
        .waitFor();
      assert.equal(await page.getByText('An error occurred!', { exact: true }).count(), 0);
      assert.equal(await page.locator('ul[aria-label="Saved products"] >li').count(), 4);
      results.push(await capture('wishlist-remove-notification-error'));
      interactions.push({
        name: 'wishlist-specific-error-notification-retains-product',
        width,
        passed: true,
      });
    }
    if (errorOnly) {
      failGalleryImage = true;
      await visit('/shop/product/synthetic-hoodie?state=image-error');
      await page.getByRole('radio', { name: 'M', exact: true }).focus();
      await page.keyboard.press('Space');
      await page.getByRole('radio', { name: 'Black', exact: true }).focus();
      await page.keyboard.press('Space');
      await page.getByRole('button', { name: 'Retry image 2', exact: true }).click();
      await page.getByRole('button', { name: 'Retry image', exact: true }).waitFor();
      await page.waitForFunction(
        () => {
          const button = [...document.querySelectorAll('button')].find(
            (button) => button.textContent.trim() === 'Retry image',
          );
          const region = button?.closest('[aria-roledescription="carousel"]');
          if (!button || !region) return false;
          const b = button.getBoundingClientRect(),
            r = region.getBoundingClientRect();
          return Math.abs(b.left + b.width / 2 - (r.left + r.width / 2)) < 2;
        },
        null,
        { timeout: 3000 },
      );
      results.push(await capture('product-image-error'));
      failGalleryImage = false;
      await page.getByRole('button', { name: 'Retry image', exact: true }).focus();
      await page.keyboard.press('Space');
      await page.getByRole('button', { name: 'Go to image 2', exact: true }).waitFor();
      await page.waitForFunction(() =>
        [...document.querySelectorAll('img[src*="back.png"]')].some(
          (image) => image.complete && image.naturalWidth > 0,
        ),
      );
      interactions.push({ name: 'settled-gallery-error-keyboard-retry', width, passed: true });
    }
    await page.close();
  }
} finally {
  await writeFile(
    path.join(report, 'checks.json'),
    JSON.stringify({ results, interactions }, null, 2),
  );
  await browser.close();
  server.close();
}
console.log(
  JSON.stringify(
    {
      screens: results.length,
      interactions: interactions.length,
      violations: results
        .filter((x) => x.violations.length)
        .map((x) => ({ name: x.name, width: x.width, rules: x.violations.map((v) => v.id) })),
      brokenImages: results
        .filter((x) => !x.expectedImageFailure && x.images.some((image) => !image.loaded))
        .map((x) => ({ name: x.name, width: x.width })),
      runtimeErrors: [...new Set(results.flatMap((x) => x.errors))],
      report,
    },
    null,
    2,
  ),
);
