import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { cases, startBrowser } from './browser.mjs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { buildScreens } from './build.mjs';
const dir = await mkdtemp(path.join(tmpdir(), 'checkout-keyboard-'));
console.log('Local results:', dir);
await buildScreens(dir);
const { context, page, open } = await startBrowser(dir);
const report = [],
  key = (k) => page.keyboard.press(k);
const by = (role, name) => page.getByRole(role, { name, exact: typeof name === 'string' });
let item;
const err = (e) => String(e.message ?? e).slice(0, 650);
const check = async (label, fn) => {
  try {
    await fn();
    item.pass.push(label);
  } catch (e) {
    item.fail.push(label + ': ' + err(e));
  }
};
async function reach(el, label, reverse = false) {
  await el.first().waitFor({ state: 'attached' });
  for (let i = 0; i < 90; i++) {
    if (await el.first().evaluate((e) => e === document.activeElement)) {
      await page.evaluate(
        () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))),
      );
      const readFocus = () =>
        el.first().evaluate((e) => {
          const s = getComputedStyle(e),
            r = e.getBoundingClientRect(),
            name = (n) =>
              n &&
              [n.tagName, n.getAttribute('aria-label'), (n.innerText || '').slice(0, 35)]
                .filter(Boolean)
                .join(' ');
          const target = r.width < 3 || r.height < 3 ? e.closest('label') || e : e;
          const b = target.getBoundingClientRect();
          const x = (Math.max(0, b.left) + Math.min(innerWidth, b.right)) / 2,
            y = (Math.max(0, b.top) + Math.min(innerHeight, b.bottom)) / 2;
          const top = document.elementFromPoint(x, y);
          return {
            focusVisible: document.activeElement === e && e.matches(':focus-visible'),
            outline: s.outlineStyle,
            shadow: s.boxShadow,
            hit: target.contains(top) || top?.contains(target) || false,
            box: [b.x, b.y, b.width, b.height].map(Math.round),
            cover: name(top),
          };
        });
      // A drawer can focus its input before its opening transition ends.
      // Wait for that transition without moving focus or scrolling the element into view.
      let f = await readFocus();
      for (let poll = 0; poll < 20 && (!f.hit || !f.focusVisible); poll++) {
        await page.waitForTimeout(25);
        f = await readFocus();
      }
      if (!f.hit || !f.focusVisible) item.focusWarnings.push({ label, ...f });
      return;
    }
    await key(reverse ? 'Shift+Tab' : 'Tab');
  }
  throw Error('not reachable by Tab: ' + label);
}
async function measure(when) {
  const facts = await page.evaluate(() => {
    const bad = [];
    const root =
      document.querySelector('[role=dialog]') ||
      document.querySelector('main') ||
      document.getElementById('root');
    for (const el of root.querySelectorAll(
      'h1,h2,h3,p,input,button,select,summary,a[href],strong,code,time',
    )) {
      if (!el.getClientRects().length || el.closest('[aria-hidden=true],[hidden],[inert]'))
        continue;
      const r = el.getBoundingClientRect();
      if (r.width < 3 || r.height < 2) continue;
      if (r.left < -2 || r.right > innerWidth + 2)
        bad.push({
          el: el.tagName,
          text: (el.innerText || el.getAttribute('aria-label') || '').slice(0, 70),
          x: Math.round(r.x),
          w: Math.round(r.width),
        });
    }
    return {
      width: innerWidth,
      height: innerHeight,
      pageWidth: document.documentElement.scrollWidth,
      bad: bad.slice(0, 10),
    };
  });
  item.layout.push({ when, ...facts });
  if (facts.pageWidth > facts.width + 1 || facts.bad.length)
    item.fail.push('reflow ' + when + ' ' + JSON.stringify(facts));
}
const until = async (fn) => {
  for (let i = 0; i < 40; i++) {
    if (await fn()) return;
    await page.waitForTimeout(25);
  }
  assert.fail('expected state not reached');
};
const tabs = async (name) => {
  if (name === 'contact') {
    await check('forward and reverse between name fields', async () => {
      const a = by('textbox', 'First name'),
        b = by('textbox', 'Last name');
      await reach(a, 'first name');
      await key('Tab');
      assert.equal(await b.evaluate((e) => e === document.activeElement), true);
      await key('Shift+Tab');
      assert.equal(await a.evaluate((e) => e === document.activeElement), true);
    });
    await check('state picker opens and Escape returns focus', async () => {
      const s = page.locator('button[role=combobox]').filter({ hasText: 'Choose a state' });
      await reach(s, 'state picker');
      await key('Enter');
      await until(() => s.getAttribute('aria-expanded').then((v) => v === 'true'));
      await key('Escape');
      await until(() =>
        s.evaluate(
          (e) => e === document.activeElement && e.getAttribute('aria-expanded') !== 'true',
        ),
      );
    });
    await check('Enter on Continue exposes linked field errors', async () => {
      await reach(by('button', 'Continue to review & payment'), 'Continue');
      await key('Enter');
      await until(() =>
        page
          .locator('[aria-invalid=true]')
          .count()
          .then((n) => n >= 6),
      );
      assert.ok(
        await page
          .locator('[aria-invalid=true]')
          .evaluateAll((es) =>
            es.every((e) =>
              (e.getAttribute('aria-describedby') || '')
                .split(' ')
                .some((id) => document.getElementById(id)?.innerText?.trim()),
            ),
          ),
      );
      await until(() => by('textbox', 'First name').evaluate((e) => e === document.activeElement));
    });
    await measure('errors');
  }
  if (name === 'payment') {
    await check('Space acknowledges review and selects the mock payment method', async () => {
      const box = page.getByRole('checkbox'),
        radio = by('radio', 'Credit / debit card');
      await reach(box, 'acknowledgement');
      await key('Space');
      assert.equal(await box.isChecked(), true);
      await reach(radio, 'card method');
      await key('Space');
      await page.locator('[data-mocked-payment]').waitFor();
    });
    await measure('acknowledged');
  }
  if (name === 'otp') {
    await check('code entry, submit and error', async () => {
      const input = by('textbox', 'Verification code');
      await reach(input, 'verification code');
      await page.keyboard.type('123456');
      await reach(by('button', 'Verify email'), 'Verify email');
      await key('Enter');
      await page.getByRole('alert').filter({ hasText: 'verify' }).waitFor();
    });
    await check('dialog keeps focus going forward and backward', async () => {
      for (const k of [...Array(7).fill('Tab'), ...Array(7).fill('Shift+Tab')]) {
        await key(k);
        assert.ok(
          await page.evaluate(() => document.activeElement.closest('[role=dialog]') !== null),
        );
      }
    });
    await measure('error in dialog');
  }
  if (name === 'confirmation') {
    await check('status, receipt, details and copy reachable in both directions', async () => {
      const s = by('button', 'Check order status'),
        r = by('button', 'Download receipt'),
        l = by('link', 'Details and tracking');
      await reach(s, 'status');
      await key('Enter');
      assert.equal(await page.locator('body').getAttribute('data-last-action'), 'refresh');
      await reach(r, 'receipt');
      await key('Enter');
      assert.equal(await page.locator('body').getAttribute('data-last-action'), 'receipt');
      await reach(l, 'details');
      await key('Shift+Tab');
      assert.equal(await r.evaluate((e) => e === document.activeElement), true);
      await reach(by('button', 'Copy order reference'), 'copy reference');
      await key('Enter');
      assert.equal(await page.locator('body').getAttribute('data-last-action'), 'copy');
    });
    await check('keyboard follows details link', async () => {
      await reach(by('link', 'Details and tracking'), 'details link', true);
      await key('Enter');
      await page.waitForURL((u) => u.pathname.includes('/order-history/'));
    });
  }
  if (name === 'desk-denied') {
    await check('email, reference toggle and help disclosure', async () => {
      await reach(by('textbox', 'Email used at checkout'), 'guest email');
      await page.keyboard.type('buyer@example.test');
      await reach(by('button', /have the order number/), 'no reference');
      await key('Enter');
      await until(() =>
        page
          .locator('#tracking-reference')
          .count()
          .then((n) => n === 0),
      );
      await reach(by('button', 'Send verification code'), 'send code');
      const help = page.locator('summary').filter({ hasText: 'Where is my order number' });
      await reach(help, 'order number help');
      await key('Enter');
      assert.ok(await help.evaluate((e) => e.parentElement.open));
    });
    await measure('reference help');
  }
  if (name === 'desk') {
    await check('open order and reach carrier link', async () => {
      await reach(by('button', /TEST-ORDER-0001/), 'order row');
      await key('Enter');
      await page
        .getByText('TEST-TRACKING-WITH-A-LONG-UNBROKEN-REFERENCE-000000002', { exact: true })
        .waitFor();
      await reach(by('link', /Track package/), 'carrier link');
    });
    await measure('package details');
    await check('return to orders by keyboard', async () => {
      await reach(by('button', 'Back to orders'), 'Back to orders', true);
      await key('Enter');
      await by('button', /TEST-ORDER-0001/).waitFor();
    });
  }
  if (name === 'account') {
    await check('reach receipt, checking and package controls', async () => {
      await reach(by('link', 'Receipt'), 'account receipt');
      await reach(by('button', 'Check tracking'), 'Check tracking');
      await reach(by('button', /Copy tracking number/), 'copy tracking');
      await reach(by('link', /Track package/), 'carrier link');
    });
    await check('expand and close full reference', async () => {
      const s = page.locator('summary').filter({ hasText: 'Full order reference' });
      await reach(s, 'full reference');
      await key('Enter');
      assert.ok(await s.evaluate((e) => e.parentElement.open));
      await key('Space');
      await until(() => s.evaluate((e) => !e.parentElement.open));
    });
  }
};
try {
  for (const zoom of [1, 2, 4])
    for (const name of Object.keys(cases)) {
      item = { name, zoom, pass: [], fail: [], focusWarnings: [], layout: [] };
      report.push(item);
      try {
        item.viewport = await open(name, zoom);
        assert.equal(item.viewport.w, Math.round(1280 / zoom));
        await measure('initial');
        await tabs(name);
      } catch (e) {
        item.fail.push(err(e));
      }
      if (item.fail.length || item.focusWarnings.length)
        await page.screenshot({ path: dir + '/' + name + '-' + zoom + '.png' });
      console.log(
        `${name} ${zoom * 100}%: ${item.pass.length} groups passed`,
        ...item.fail,
        ...item.focusWarnings,
      );
    }
} finally {
  await writeFile(dir + '/results.json', JSON.stringify(report, null, 2));
  await context.close();
}

assert.ok(
  report.every((r) => !r.fail.length && !r.focusWarnings.length),
  'Keyboard or zoom failure. See the local results above.',
);
console.log(report.length + ' screen/zoom combinations passed.');
