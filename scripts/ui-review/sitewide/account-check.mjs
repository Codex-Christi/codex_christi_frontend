import { createServer } from 'node:http';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';
import { localPlaywright } from '../playwright.mjs';
import { accountCases } from './account-cases.mjs';
const require = createRequire(import.meta.url),
  root = process.cwd(),
  out = process.env.ACCOUNT_UI_OUT || '/private/tmp/codex-christi-account-review',
  label = process.env.ACCOUNT_UI_LABEL || 'after',
  reports = path.join(root, 'reports/ui-review/sitewide/account-' + label);
await mkdir(reports, { recursive: true });
const server = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname.startsWith('/next-api/')) {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ data: [], success: true }));
    return;
  }
  let source = url.pathname.startsWith('/media/')
    ? path.join(root, 'public', url.pathname)
    : url.pathname.startsWith('/fixture-flags/')
      ? path.join(
          root,
          'node_modules/country-flag-icons/3x2',
          path.basename(url.pathname).toUpperCase().replace('.SVG', '.svg'),
        )
      : path.join(out, url.pathname.slice(1));
  try {
    const data = await readFile(source);
    res.writeHead(200, {
      'content-type':
        {
          '.js': 'text/javascript',
          '.css': 'text/css',
          '.svg': 'image/svg+xml',
          '.woff2': 'font/woff2',
          '.png': 'image/png',
          '.webp': 'image/webp',
          '.jpg': 'image/jpeg',
          '.avif': 'image/avif',
        }[path.extname(source)] || 'application/octet-stream',
    });
    res.end(data);
  } catch {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(await readFile(path.join(out, 'index.html')));
  }
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const port = server.address().port;
const playwright = await localPlaywright();
const browser = await playwright.chromium.launch({ headless: true });
const chosen = process.env.ACCOUNT_UI_CASES?.split(',');
const cases = chosen ? accountCases.filter((c) => chosen.includes(c.name)) : accountCases;
const widths = process.env.ACCOUNT_UI_WIDTHS?.split(',').map(Number) || [320, 375, 1280];
const results = [];
async function fillAuth(page, c) {
  const form = page
    .locator('form')
    .filter({ has: page.locator('input[name=email]') })
    .last();
  if (c.view === 'signup') {
    await page.locator('input[name=firstname]').fill('Maya');
    await page.locator('input[name=lastname]').fill('Review');
    await page.getByRole('button', { name: 'Continue', exact: true }).first().click();
    await page.waitForTimeout(350);
  }
  if (c.phase === 'details') return;
  await page.locator('input[name=email]').fill('maya@example.test');
  if (c.view === 'signin') await page.locator('input[name=password]').fill('FixturePass123!');
  if (c.view === 'reset' || c.view === 'signup') {
    await page.locator('input[name=password]').fill('FixturePass123!');
    await page.locator('input[name=confirm_password]').fill('FixturePass123!');
  }
  if (c.view === 'reset') await page.locator('input[name=otp]').fill('123456');
  if (c.view === 'verify')
    await page.getByLabel('Verification code', { exact: true }).fill('123456');
  if (c.view === 'signup') await page.getByRole('checkbox').check();
  await form.locator('button[type=submit]').click();
}
async function openDialog(page, opener) {
  await opener.evaluate((el) => {
    window.accountFixtureOpener = el;
  });
  await opener.click();
}
async function prepare(page, c) {
  if (['signin', 'signup', 'forgot', 'reset', 'verify'].includes(c.view)) {
    if (c.phase === 'invalid') {
      if (c.view === 'signup')
        await page.getByRole('button', { name: 'Continue', exact: true }).first().click();
      else
        await page
          .locator('form button[type=submit]')
          .last()
          .evaluate((el) => el.click());
      await page.waitForTimeout(100);
    } else if (['busy', 'server-error', 'details', 'success'].includes(c.phase))
      await fillAuth(page, c);
    else if (c.phase === 'cooldown') {
      await page.locator('input[name=email]').fill('maya@example.test');
      await page.getByRole('button', { name: 'Resend code', exact: true }).click();
    }
    return;
  }
  if (c.view === 'profile' && c.phase === 'menu') {
    const button = page.getByRole('button', { name: 'Open profile navigation' });
    if (await button.isVisible()) {
      await button.evaluate((el) => {
        window.accountFixtureOpener = el;
      });
      await button.focus();
      await page.keyboard.press('Enter');
    }
    return;
  }
  if (c.view === 'profile' && c.phase === 'tabs') {
    await page.getByRole('tab', { name: 'Posts', exact: true }).focus();
    await page.keyboard.press('ArrowRight');
    return;
  }
  if (c.view === 'settings' && c.phase) {
    if (c.phase.startsWith('edit')) {
      await openDialog(page, page.getByRole('button', { name: 'Edit profile', exact: true }));
      if (c.phase === 'edit-country') {
        await page
          .getByRole('dialog')
          .getByRole('combobox', { name: /Nationality/ })
          .click();
        await page.getByLabel('Search country', { exact: true }).fill('Canada');
      } else if (c.phase !== 'edit') {
        await page
          .getByRole('dialog')
          .getByLabel('First name', { exact: true })
          .fill(c.phase === 'edit-invalid' ? '' : 'Maya changed');
        if (c.phase === 'edit-discard') {
          await page
            .getByRole('dialog')
            .getByRole('button', { name: 'Cancel', exact: true })
            .click();
        } else await page.getByRole('button', { name: /^Save changes$/i }).click();
      }
    } else if (c.phase.startsWith('email')) {
      await openDialog(page, page.getByRole('button', { name: 'Change email', exact: true }));
      if (c.phase === 'email-invalid')
        await page.getByRole('dialog').locator('button[type=submit]').click();
      else if (c.phase !== 'email') {
        await page
          .getByRole('dialog')
          .getByLabel('New email address', { exact: true })
          .fill('new@example.test');
        await page.getByRole('dialog').locator('button[type=submit]').click();
        if (['email-confirm', 'email-review'].includes(c.phase)) {
          await page
            .getByRole('dialog')
            .getByLabel('Six-digit code', { exact: true })
            .fill('123456');
          await page.getByRole('dialog').locator('button[type=submit]').click();
        }
        if (c.phase === 'email-review') {
          await page
            .getByRole('dialog')
            .getByLabel('Current account password', { exact: true })
            .fill('FixturePass123!');
          await page.getByRole('dialog').locator('button[type=submit]').click();
        }
      }
    } else if (c.phase.startsWith('password')) {
      await openDialog(page, page.getByRole('button', { name: 'Change password', exact: true }));
      if (c.phase === 'password-invalid')
        await page.getByRole('dialog').locator('button[type=submit]').click();
      else if (c.phase !== 'password') {
        await page
          .getByRole('dialog')
          .getByLabel('Current account password', { exact: true })
          .fill('FixturePass123!');
        await page
          .getByRole('dialog')
          .getByLabel('New password', { exact: true })
          .fill('DifferentPass123!');
        await page
          .getByRole('dialog')
          .getByLabel('Confirm new password', { exact: true })
          .fill('DifferentPass123!');
        await page.getByRole('dialog').locator('button[type=submit]').click();
      }
    } else if (c.phase.startsWith('recovery')) {
      await openDialog(page, page.getByRole('button', { name: /Forgot your password/ }));
      if (c.phase === 'recovery-error')
        await page.getByRole('dialog').locator('button[type=submit]').click();
    }
  }
  if (c.view === 'shipping' && c.phase) {
    await openDialog(page, page.getByRole('button', { name: /^Edit(?: shipping address)?$/ }));
    if (c.phase === 'edit-country') {
      await page.locator('#shipping_country').click();
      await page.getByLabel('Search country', { exact: true }).fill('Canada');
    } else if (c.phase !== 'edit') {
      await page
        .locator('#shipping_city')
        .fill(c.phase === 'edit-invalid' ? '' : 'Changed Test City');
      if (c.phase !== 'edit-invalid')
        await page.getByRole('button', { name: /^Save changes$/i }).click();
    }
  }
  if (c.view === 'wishlist' && c.phase) {
    await openDialog(page, page.getByRole('button', { name: /Choose options/ }).first());
    await page.getByRole('dialog').waitFor();
    await page.waitForTimeout(100);
  }
}
try {
  for (const width of widths) {
    for (const c of cases) {
      const page = await browser.newPage({
        viewport: { width, height: 900 },
        reducedMotion: 'reduce',
      });
      page.setDefaultTimeout(6000);
      const errors = [],
        blocked = [];
      page.on('pageerror', (e) => errors.push(e.message));
      await page.route('**/*', async (route) => {
        const u = new URL(route.request().url());
        if (u.hostname === '127.0.0.1' && u.port === String(port)) {
          if (u.pathname.includes('/variants')) {
            const data =
              c.phase === 'options-empty'
                ? []
                : [
                    {
                      _id: 'fixture-variant',
                      product: 'fixture-product-1',
                      title: 'Medium / blue',
                      is_default: true,
                      sku: 'fixture-sku',
                      retail_price: 25,
                      options: [{ name: 'Medium', value: 'M' }],
                      image_uris: [],
                    },
                  ];
            return route.fulfill({
              status: c.phase === 'options-error' ? 503 : 200,
              contentType: 'application/json',
              body: JSON.stringify(
                c.phase === 'options-error'
                  ? { error: 'Options could not load. Please try again.' }
                  : { data },
              ),
            });
          }
          return route.continue();
        }
        blocked.push(u.origin);
        if (u.hostname === 'purecatamphetamine.github.io') {
          try {
            return route.fulfill({
              status: 200,
              contentType: 'image/svg+xml',
              body: await readFile(
                path.join(root, 'node_modules/country-flag-icons/3x2', path.basename(u.pathname)),
              ),
            });
          } catch {}
        }
        return route.abort();
      });
      const q = new URLSearchParams({
        view: c.view,
        state: c.state || 'populated',
        shop: c.shop ? '1' : '0',
        section: c.section || 'profile',
      });
      const authPaths = {
        signin: c.shop ? 'login' : 'sign-in',
        signup: 'signup',
        forgot: 'forgot-password',
        reset: 'reset-password',
        verify: 'verify-otp',
        unavailable: 'session-unavailable',
      };
      const pathname =
        c.view === 'settings'
          ? '/profile/settings'
          : c.view === 'profile'
            ? '/profile'
            : c.view === 'account'
              ? '/shop/account-overview'
              : c.view === 'shipping'
                ? '/shop/account-overview/shipping-address'
                : c.view === 'wishlist'
                  ? '/shop/my-wishlist'
                  : (c.shop ? '/shop/auth/' : '/auth/') + authPaths[c.view];
      const row = { name: c.name, width, route: pathname, synthetic: true };
      try {
        await page.goto(`http://127.0.0.1:${port}${pathname}?${q}`);
        await page.locator('#root').waitFor();
        await page.waitForTimeout(150);
        await page.evaluate(() => document.fonts.ready);
        if (!errors.length) await prepare(page, c);
        await page.waitForTimeout(400);
        await page.addScriptTag({ path: require.resolve('axe-core/axe.min.js') });
        const axe = await page.evaluate(() =>
          window.axe.run(document, {
            runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21aa'] },
          }),
        );
        row.violations = axe.violations.map((v) => ({
          id: v.id,
          impact: v.impact,
          nodes: v.nodes.map((n) => ({ target: n.target, summary: n.failureSummary })),
        }));
        row.headings = await page.locator('h1,h2,h3').allTextContents();
        row.selectedTab = (await page.locator('[role=tab][aria-selected=true]').count())
          ? await page.locator('[role=tab][aria-selected=true]').textContent()
          : null;
        row.alerts = await page.locator('[role=alert]').allTextContents();
        row.overflow = await page.evaluate(() => ({
          document: document.documentElement.scrollWidth,
          viewport: innerWidth,
          elements: [...document.querySelectorAll('input,button,a,h1,p')]
            .filter((el) => {
              const r = el.getBoundingClientRect();
              return (
                r.width &&
                getComputedStyle(el).visibility !== 'hidden' &&
                (r.left < -1 || r.right > innerWidth + 1)
              );
            })
            .slice(0, 12)
            .map((el) => ({
              tag: el.tagName,
              text: el.textContent?.slice(0, 65),
              name: el.getAttribute('name'),
            })),
        }));
        row.inputs = await page
          .locator('input')
          .evaluateAll((xs) =>
            xs.map((x) => ({
              name: x.name,
              label: x.getAttribute('aria-label'),
              invalid: x.getAttribute('aria-invalid'),
              describedBy: x.getAttribute('aria-describedby'),
            })),
          );
        row.actions = await page
          .locator('button')
          .evaluateAll((xs) =>
            xs
              .filter(
                (x) =>
                  getComputedStyle(x).visibility !== 'hidden' && x.getBoundingClientRect().width,
              )
              .map((x) => ({
                text: x.textContent.trim(),
                name: x.getAttribute('aria-label'),
                disabled: x.disabled,
              })),
          );
        row.calls = await page.evaluate(() => window.accountFixtureCalls || []);
        if (c.phase === 'edit-save') {
          if (c.view === 'settings')
            await page
              .getByRole('status')
              .filter({ hasText: 'Your profile changes have been saved.' })
              .waitFor();
          if (c.view === 'shipping')
            await page.getByText('Changed Test City', { exact: false }).first().waitFor();
        }
        row.destination = await page.evaluate(() => window.accountFixtureDestination || null);
        row.finalUrl = page.url();
        if (
          ['busy', 'server-error', 'success'].includes(c.phase) &&
          !row.calls.length &&
          !(
            c.view === 'reset' &&
            c.phase === 'success' &&
            /\/(?:sign-in|login)$/.test(new URL(page.url()).pathname)
          )
        )
          throw new Error('The synthetic auth action was not reached');
        await page.screenshot({
          path: path.join(reports, `${c.name}-${width}.png`),
          fullPage: !(
            (await page.getByRole('dialog').count()) ||
            (await page.getByRole('alertdialog').count())
          ),
        });
        if (c.view === 'signup' && c.phase === 'details') {
          if (await page.locator('input[name=firstname]').count())
            throw new Error('Inactive signup name fields remain mounted');
          const focused = await page
            .locator('input[name=email]')
            .evaluate((el) => el === document.activeElement);
          await page.getByRole('button', { name: 'Back to your name', exact: true }).click();
          await page.locator('input[name=firstname]').waitFor();
          const preserved =
            (await page.locator('input[name=firstname]').inputValue()) === 'Maya' &&
            (await page.locator('input[name=lastname]').inputValue()) === 'Review';
          if (!preserved) throw new Error('Signup lost the name draft');
          if (!focused) throw new Error('Signup did not focus the email field');
          row.signupNavigation = { emailFocused: focused, nameDraftPreserved: preserved };
        }
        if (c.view === 'verify' && c.phase === 'invalid') {
          const code = page.getByLabel('Verification code', { exact: true });
          const describedBy = await code.getAttribute('aria-describedby');
          if ((await code.getAttribute('aria-invalid')) !== 'true' || !describedBy)
            throw new Error('Code error is not associated with its input');
          row.codeErrorAssociated = (await page.locator(`[id="${describedBy}"]`).count()) === 1;
          if (!row.codeErrorAssociated)
            throw new Error('The code input describes a missing error message');
        }
        if (c.phase === 'edit-country') {
          const option = page.getByRole('option', { name: 'Canada', exact: true });
          await option.click();
          row.countrySelection =
            c.view === 'shipping'
              ? await page.locator('#shipping_country').textContent()
              : await page.getByRole('combobox', { name: /Nationality/ }).textContent();
          if (!row.countrySelection.includes('Canada'))
            throw new Error('Country selection did not update');
        }
        if (
          (c.phase === 'busy' || c.phase?.endsWith('-busy')) &&
          !row.actions.some((x) => x.disabled)
        )
          throw new Error('Busy view has no disabled action');
        if (
          c.phase === 'server-error' &&
          !row.alerts.some((x) => x.includes('temporarily unavailable'))
        )
          throw new Error('Service error is not visible beside the form');
        if (
          c.phase === 'edit' ||
          c.phase === 'options' ||
          c.phase === 'email' ||
          c.phase === 'password' ||
          c.phase === 'recovery' ||
          c.phase === 'menu'
        ) {
          const dialog = page.getByRole('dialog');
          if (await dialog.count()) {
            row.modalInitialFocus = await page.evaluate(() => ({
              name:
                document.activeElement?.getAttribute('aria-label') ||
                (
                  document.activeElement?.getAttribute('aria-label') ||
                  document.activeElement?.textContent
                )
                  ?.trim()
                  .slice(0, 80),
              inside: Boolean(
                document.querySelector('[role=dialog]')?.contains(document.activeElement),
              ),
            }));
            let trapped = true;
            for (let i = 0; i < 15; i++) {
              await page.keyboard.press('Tab');
              if (!(await dialog.evaluate((el) => el.contains(document.activeElement))))
                trapped = false;
            }
            row.modalFocusTrapped = trapped;
            await page.keyboard.press('Escape');
            await dialog.waitFor({ state: 'hidden' });
            row.closedWithEscape = (await dialog.count()) === 0;
            await page.waitForFunction(
              () =>
                Boolean(window.accountFixtureOpener?.isConnected) &&
                document.activeElement === window.accountFixtureOpener,
              undefined,
              { timeout: 2000 },
            );
            const returned = await page.evaluate(() => ({
              tag: document.activeElement?.tagName,
              name:
                document.activeElement?.getAttribute('aria-label') ||
                document.activeElement?.textContent?.trim().slice(0, 140),
              matches: document.activeElement === window.accountFixtureOpener,
              opener:
                window.accountFixtureOpener?.getAttribute('aria-label') ||
                window.accountFixtureOpener?.textContent?.trim().slice(0, 140),
            }));
            row.returnFocus = returned.name;
            row.returnFocusTag = returned.tag;
            row.returnFocusMatchesOpener = returned.matches;
            row.openerName = returned.opener;
          }
        }
      } catch (e) {
        row.checkError = e.message;
        row.checkErrorBody = (await page.locator('body').innerText()).slice(0, 2500);
        await page
          .screenshot({
            path: path.join(reports, `${c.name}-${width}-check-error.png`),
            fullPage: false,
          })
          .catch(() => {});
      }
      row.runtimeErrors = errors;
      row.blockedExternal = [...new Set(blocked)];
      results.push(row);
      await writeFile(path.join(reports, 'checks.json'), JSON.stringify(results, null, 2));
      if (results.length % 15 === 0)
        console.log(`Account ${label}: ${results.length} screens checked`);
      await page.close();
    }
    await writeFile(path.join(reports, 'checks.json'), JSON.stringify(results, null, 2));
    console.log(`Account ${label}: ${results.length} screens checked`);
  }
  console.log(
    JSON.stringify(
      {
        screens: results.length,
        checkErrors: results
          .filter((x) => x.checkError)
          .map((x) => ({ name: x.name, width: x.width, error: x.checkError })),
        violations: results
          .filter((x) => x.violations?.length)
          .map((x) => ({ name: x.name, width: x.width, rules: x.violations.map((v) => v.id) })),
        overflow: results
          .filter(
            (x) => x.overflow && (x.overflow.document > x.width || x.overflow.elements.length),
          )
          .map((x) => ({ name: x.name, width: x.width, details: x.overflow })),
        runtimeErrors: [...new Set(results.flatMap((x) => x.runtimeErrors))],
        reports,
      },
      null,
      2,
    ),
  );
  if (
    results.some(
      (r) =>
        r.checkError ||
        r.runtimeErrors?.length ||
        r.violations?.length ||
        r.overflow?.document > r.width ||
        r.overflow?.elements?.length ||
        r.modalFocusTrapped === false ||
        r.closedWithEscape === false ||
        r.returnFocusMatchesOpener === false,
    )
  )
    process.exitCode = 1;
} finally {
  await browser.close();
  server.close();
}
