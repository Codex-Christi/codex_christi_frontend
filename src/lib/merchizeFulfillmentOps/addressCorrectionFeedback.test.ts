import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { build } from 'esbuild';
import { getAddressCorrectionFeedback } from './addressCorrectionFeedback';

function assertNotReleaseApproval(message: string) {
  assert.doesNotMatch(message, /\bpassed\b|\breleased\b|\bin production\b/iu);
}

test('a correction saved for initial import does not claim a provider update or passed check', () => {
  for (const readiness of [undefined, null, { ok: false } as const]) {
    assert.deepEqual(getAddressCorrectionFeedback({ providerUpdated: false, readiness }), {
      tone: 'success',
      message: 'Address correction and receipt were saved for the initial provider import.',
    });
  }
});

test('only a successful ready check reports readiness passed without claiming production release', () => {
  const result = getAddressCorrectionFeedback({
    providerUpdated: true,
    readiness: { ok: true, readiness: { ready: true } },
  });
  assert.equal(result.tone, 'success');
  assert.match(result.message, /Production readiness passed/u);
  assert.doesNotMatch(result.message, /\breleased\b|\bin production\b/iu);
});

test('a blocked order keeps its useful reason and warning', () => {
  const result = getAddressCorrectionFeedback({
    providerUpdated: true,
    readiness: {
      ok: true,
      readiness: {
        ready: false,
        primaryBlocker: { message: '  Address validation is pending.  ' },
      },
    },
  });
  assert.equal(result.tone, 'warning');
  assert.match(result.message, /The order remains blocked: Address validation is pending\.$/u);
  assertNotReleaseApproval(result.message);
});

test('a blocked order without a useful reason still warns that checks are incomplete', () => {
  for (const primaryBlocker of [undefined, null, {}, { message: null }, { message: '   ' }]) {
    const result = getAddressCorrectionFeedback({
      providerUpdated: true,
      readiness: { ok: true, readiness: { ready: false, primaryBlocker } },
    });
    assert.equal(result.tone, 'warning');
    assert.match(result.message, /The order remains blocked: readiness checks are incomplete\.$/u);
    assertNotReleaseApproval(result.message);
  }
});

test('a failed check preserves the saved correction without exposing raw failure details', () => {
  const failed = {
    ok: false as const,
    errorCode: 'FIXTURE_PRIVATE_ERROR',
    errorMessage: 'fixture-private-provider-body',
    readiness: { ready: true },
  };
  const result = getAddressCorrectionFeedback({ providerUpdated: true, readiness: failed });
  assert.equal(result.tone, 'warning');
  assert.match(result.message, /corrected receipt were updated/u);
  assert.match(result.message, /We couldn’t confirm that the order is ready for production/u);
  assert.match(result.message, /Refresh Merchize state before releasing/u);
  assert.doesNotMatch(result.message, /FIXTURE_PRIVATE_ERROR|fixture-private-provider-body/u);
  assertNotReleaseApproval(result.message);
});

test('a missing check cannot turn a completed correction into readiness approval', () => {
  for (const readiness of [undefined, null]) {
    const result = getAddressCorrectionFeedback({ providerUpdated: true, readiness });
    assert.equal(result.tone, 'warning');
    assert.match(result.message, /We couldn’t confirm that the order is ready for production/u);
    assert.match(result.message, /Refresh Merchize state/u);
    assertNotReleaseApproval(result.message);
  }
});

test('the real address form displays warning feedback and refreshes without calling its server action', async () => {
  const bundled = await build({
    stdin: {
      resolveDir: process.cwd(),
      loader: 'tsx',
      contents: `
        const assert = require('node:assert/strict');
        const forbid = () => assert.fail('Address feedback checks cannot use the network');
        globalThis.fetch = forbid;
        for (const name of ['node:http', 'node:https']) {
          const module = require(name); module.request = forbid; module.get = forbid;
        }
        const net = require('node:net');
        net.connect = net.createConnection = net.Socket.prototype.connect = forbid;
        require('node:tls').connect = forbid;
        const dns = require('node:dns');
        dns.lookup = dns.resolve = dns.promises.lookup = dns.promises.resolve = forbid;
        const { JSDOM } = require('jsdom');
        const dom = new JSDOM('<!doctype html><html><body><div id="app"></div></body></html>', {
          url: 'https://admin.example.test', pretendToBeVisual: true,
        });
        globalThis.window = dom.window; globalThis.document = dom.window.document;
        for (const name of ['HTMLElement', 'HTMLInputElement', 'HTMLTextAreaElement', 'HTMLFormElement', 'Event', 'Node'])
          globalThis[name] = dom.window[name];
        Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, configurable: true });
        globalThis.IS_REACT_ACT_ENVIRONMENT = true;
        const React = require('react');
        const { act } = React;
        const { createRoot } = require('react-dom/client');
        const fixture = globalThis.__addressFeedbackFixture = {
          result: null, actions: [], warnings: [], successes: [], errors: [], dismissals: [], refreshes: 0,
        };
        const { getAddressCorrectionFeedback } = require('./src/lib/merchizeFulfillmentOps/addressCorrectionFeedback');
        const { default: Form } = require('./src/components/UI/Admin/dashboard/PaidOrderRecoveryAddressOverrideForm');
        const root = createRoot(document.getElementById('app'));
        const settle = () => new Promise(resolve => setTimeout(resolve, 5));
        async function verify() {
          await act(async () => {
            root.render(<Form orderToken="fixture-feedback-order" initialAddress={{
              line1: '1 Example Street', line2: '', city: 'Example City', state: 'CA', postalCode: '90001', country: 'US',
            }} hasExistingOverride={false} shopOpsDataTarget={{ aligned: true, isLocalProductionTarget: false }} />);
            await settle();
          });
          const scenarios = [
            { ok: false, errorMessage: 'fixture-private-provider-body' },
            null,
            { ok: true, readiness: { ready: false, primaryBlocker: { message: 'Address validation is pending.' } } },
          ];
          for (const [index, readiness] of scenarios.entries()) {
            const expected = getAddressCorrectionFeedback({ providerUpdated: true, readiness });
            fixture.result = { ok: true, ...expected };
            await act(async () => { document.querySelector('button').click(); await settle(); });
            const form = document.querySelector('form'); assert.ok(form, 'The existing editor opens');
            await act(async () => {
              const reason = document.querySelector('textarea');
              Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set.call(reason, 'Fixture correction review');
              reason.dispatchEvent(new window.Event('input', { bubbles: true })); await settle();
            });
            await act(async () => {
              form.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true })); await settle();
            });
            assert.deepEqual(fixture.warnings[index], ['Address updated; review still required', { description: expected.message }]);
            assert.equal(fixture.refreshes, index + 1);
            assert.equal(fixture.actions.length, index + 1);
            assert.equal(fixture.actions[index].orderToken, 'fixture-feedback-order');
            assert.equal(fixture.actions[index].reason, 'Fixture correction review');
            assert.equal(document.querySelector('form'), null, 'A saved correction closes the editor');
          }
          assert.deepEqual(fixture.successes, []);
          assert.deepEqual(fixture.errors, []);
          assert.equal(fixture.dismissals.length, scenarios.length);
          await act(async () => { root.unmount(); await settle(); });
          dom.window.close();
          console.log('offline address feedback consumer passed');
        }
        verify().catch(error => { console.error(error); process.exitCode = 1; });
      `,
    },
    bundle: true,
    write: false,
    metafile: true,
    packages: 'external',
    platform: 'node',
    format: 'cjs',
    logLevel: 'silent',
    plugins: [
      {
        name: 'offline-address-feedback',
        setup(builder) {
          builder.onResolve({ filter: /^react(?:-dom)?(?:\/.*)?$/ }, ({ path }) => ({
            path,
            external: true,
          }));
          const stubs: Record<string, string> = {
            'next/navigation':
              'export const useRouter = () => ({ refresh() { globalThis.__addressFeedbackFixture.refreshes++; } });',
            sonner:
              'export const toast = { dismiss(id) { globalThis.__addressFeedbackFixture.dismissals.push(id); }, warning(...args) { globalThis.__addressFeedbackFixture.warnings.push(args); } };',
            '@/lib/loading-toast': "export default () => 'fixture-loading-toast';",
            '@/lib/error-toast':
              'export default value => globalThis.__addressFeedbackFixture.errors.push(value);',
            '@/lib/success-toast':
              'export default value => globalThis.__addressFeedbackFixture.successes.push(value);',
            '@/lib/utils': "export const cn = (...values) => values.filter(Boolean).join(' ');",
            'lucide-react':
              'export const MapPin = () => null; export const Save = () => null; export const X = () => null;',
            '@/app/admin/(dashboard)/shop/paid-order-recovery/actions':
              'export async function savePaidOrderFulfillmentAddressOverrideAction(input) { const fixture = globalThis.__addressFeedbackFixture; fixture.actions.push(input); return fixture.result; }',
            '@/components/UI/primitives/popover': `
            import React from 'react';
            const Context = React.createContext(null);
            export function Popover({ open, onOpenChange, children }) {
              return <Context.Provider value={{ open, onOpenChange }}>{children}</Context.Provider>;
            }
            export function PopoverTrigger({ children }) {
              const state = React.useContext(Context);
              return React.cloneElement(children, { onClick: () => state.onOpenChange(!state.open) });
            }
            export function PopoverContent({ children }) {
              return React.useContext(Context).open ? <div role="dialog">{children}</div> : null;
            }
          `,
          };
          builder.onResolve({ filter: /.*/ }, ({ path }) =>
            path in stubs ? { path, namespace: 'address-feedback-stub' } : undefined,
          );
          builder.onLoad({ filter: /.*/, namespace: 'address-feedback-stub' }, ({ path }) => ({
            loader: 'jsx',
            contents: stubs[path],
          }));
        },
      },
    ],
  });
  assert.ok(
    !Object.keys(bundled.metafile!.inputs).some(
      (path) => path.endsWith('/paid-order-recovery/actions.ts') || path.includes('/lib/prisma/'),
    ),
    'The real server action and database modules must never enter the UI fixture',
  );
  const result = spawnSync(process.execPath, [], {
    cwd: process.cwd(),
    input: bundled.outputFiles[0].text,
    encoding: 'utf8',
    timeout: 15_000,
    maxBuffer: 100_000,
  });
  assert.equal(
    result.status,
    0,
    `${result.error?.message ?? ''}\n${result.stdout}\n${result.stderr}`,
  );
  assert.match(result.stdout, /offline address feedback consumer passed/u);
});
