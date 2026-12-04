import assert from 'node:assert/strict';
import test, { describe } from 'node:test';
import { spawnSync } from 'node:child_process';
import { build } from 'esbuild';
import { readFileSync } from 'node:fs';
import { cn } from '@/lib/utils';

describe('interactive primitives', () => {
  const environment = `
  const assert = require('node:assert/strict');
  const { JSDOM } = require('jsdom');
  globalThis.fetch = async () => assert.fail('UI component checks cannot make live requests');
  const dom = new JSDOM('<!doctype html><html><head><style>* { animation-name: none !important; transition-duration: 0s !important; }</style></head><body><div id="app"></div></body></html>', { url: 'https://ui.example.test', pretendToBeVisual: true });
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  for (const name of ['HTMLElement', 'HTMLInputElement', 'HTMLSelectElement', 'HTMLFormElement', 'HTMLButtonElement', 'Element', 'Node', 'NodeFilter', 'DocumentFragment', 'MutationObserver', 'Event', 'CustomEvent', 'KeyboardEvent', 'MouseEvent']) globalThis[name] = dom.window[name];
  Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, configurable: true });
  globalThis.getComputedStyle = dom.window.getComputedStyle.bind(dom.window);
  globalThis.requestAnimationFrame = dom.window.requestAnimationFrame.bind(dom.window);
  globalThis.cancelAnimationFrame = dom.window.cancelAnimationFrame.bind(dom.window);
  globalThis.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  dom.window.ResizeObserver = globalThis.ResizeObserver;
  dom.window.PointerEvent = class extends dom.window.MouseEvent { pointerId = 1; pointerType = 'mouse'; };
  globalThis.PointerEvent = dom.window.PointerEvent;
  dom.window.HTMLElement.prototype.hasPointerCapture = () => false;
  dom.window.HTMLElement.prototype.setPointerCapture = () => {};
  dom.window.HTMLElement.prototype.releasePointerCapture = () => {};
  dom.window.HTMLElement.prototype.scrollIntoView = () => {};
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const React = require('react');
  const { act } = React;
  const { createRoot } = require('react-dom/client');
  const { renderToStaticMarkup } = require('react-dom/server');
  const container = document.getElementById('app');
  const root = createRoot(container);
  const settle = () => new Promise((resolve) => setTimeout(resolve, 15));
  const render = async (view) => { await act(async () => { root.render(view); await settle(); }); };
  const press = async (element, key) => { await act(async () => { element.dispatchEvent(new window.KeyboardEvent('keydown', { key, bubbles: true })); await settle(); }); };
`;

  async function checkComponents(contents: string) {
    const bundled = await build({
      stdin: {
        resolveDir: process.cwd(),
        loader: 'tsx',
        contents: `${environment}
        async function verify() {
          ${contents}
          await act(async () => { root.unmount(); await settle(); });
          dom.window.close();
          console.log('component check passed');
        }
        verify().catch((error) => { console.error(error); process.exitCode = 1; });
      `,
      },
      write: false,
      bundle: true,
      packages: 'external',
      platform: 'node',
      format: 'cjs',
      logLevel: 'silent',
    });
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
    assert.match(result.stdout, /component check passed/);
  }

  test('buttons keep useful accessible names, native props, events, and child refs', async () => {
    await checkComponents(`
    const { Button } = require('./src/components/UI/primitives/button');
    await render(<><Button name="save-address" aria-label="Save delivery address">Save</Button><Button>Continue</Button><Button name="legacy-name">Legacy</Button></>);
    const [explicit, visible, legacy] = container.querySelectorAll('button');
    assert.equal(explicit.getAttribute('aria-label'), 'Save delivery address');
    assert.equal(explicit.name, 'save-address');
    assert.equal(visible.getAttribute('aria-label'), null);
    assert.equal(visible.textContent, 'Continue');
    assert.equal(legacy.getAttribute('aria-label'), 'legacy-name');
    const childRef = React.createRef();
    let clicks = 0;
    await render(<Button asChild ref={childRef} onClick={(event) => { event.preventDefault(); clicks += 1; }}><a href="/example" aria-label="Read the guide">Guide</a></Button>);
    const link = container.querySelector('a');
    assert.ok(childRef.current === link, 'The Button ref reaches its child link');
    assert.equal(link.getAttribute('aria-label'), 'Read the guide');
    await act(async () => link.click());
    assert.equal(clicks, 1);
  `);
  });

  test('input and label refs reach their native elements and preserve field attributes', async () => {
    await checkComponents(`
    const { Input } = require('./src/components/UI/primitives/input');
    const { Label } = require('./src/components/UI/primitives/label');
    const inputRef = React.createRef();
    const labelRef = React.createRef();
    await render(<><Label ref={labelRef} htmlFor="delivery-state">State</Label><Input ref={inputRef} id="delivery-state" name="state" autoComplete="address-level1" required /></>);
    const input = container.querySelector('input');
    const label = container.querySelector('label');
    assert.ok(inputRef.current === input, 'Input exposes the actual input');
    assert.ok(labelRef.current === label, 'Label exposes the actual label');
    assert.equal(label.htmlFor, input.id);
    assert.equal(input.required, true);
    assert.equal(input.autocomplete, 'address-level1');
    inputRef.current.focus();
    assert.ok(document.activeElement === input, 'A caller can focus the visible input');
  `);
  });

  test('popover content uses a requested portal container and preserves its ref', async () => {
    await checkComponents(`
    const { Popover, PopoverContent, PopoverTrigger } = require('./src/components/UI/primitives/popover');
    const portalContainer = document.createElement('div');
    document.body.append(portalContainer);
    const contentRef = React.createRef();
    await render(<Popover key="custom" defaultOpen><PopoverTrigger>Choose an option</PopoverTrigger><PopoverContent ref={contentRef} container={portalContainer} onOpenAutoFocus={(event) => event.preventDefault()}>Custom menu</PopoverContent></Popover>);
    assert.ok(portalContainer.contains(contentRef.current), 'The popup renders inside the requested drawer container');
    assert.equal(contentRef.current.getAttribute('container'), null);
    await render(<Popover key="default" defaultOpen><PopoverTrigger>Choose an option</PopoverTrigger><PopoverContent ref={contentRef} onOpenAutoFocus={(event) => event.preventDefault()}>Default menu</PopoverContent></Popover>);
    assert.ok(document.body.contains(contentRef.current), 'The default popup remains attached to the document');
    assert.equal(portalContainer.contains(contentRef.current), false);
  `);
  });

  test('styled select keeps its trigger ref and updates a choice through the keyboard', async () => {
    await checkComponents(`
    const { Select, SelectTrigger, SelectValue, SelectContent, SelectItem } = require('./src/components/UI/primitives/select');
    const triggerRef = React.createRef();
    const choices = [];
    await render(<Select defaultValue="CA" onValueChange={(value) => choices.push(value)}><SelectTrigger ref={triggerRef} aria-label="State"><SelectValue /></SelectTrigger><SelectContent><SelectItem value="CA">California</SelectItem><SelectItem value="NY">New York</SelectItem></SelectContent></Select>);
    const trigger = container.querySelector('[role="combobox"]');
    assert.ok(triggerRef.current === trigger, 'Select exposes its visible trigger');
    assert.equal(trigger.textContent, 'California');
    await press(trigger, 'ArrowDown');
    assert.ok(document.querySelector('[role="listbox"]'), 'The styled menu opens');
    await press(document.activeElement, 'End');
    await press(document.activeElement, 'Enter');
    assert.deepEqual(choices, ['NY']);
    assert.equal(trigger.textContent, 'New York');
    assert.equal(trigger.getAttribute('aria-expanded'), 'false');
  `);
  });

  test('command dialogs provide default accessible text and accept specific descriptions', async () => {
    await checkComponents(`
    const { CommandDialog, CommandInput, CommandList, CommandItem } = require('./src/components/UI/primitives/command');
    const commands = <><CommandInput placeholder="Search options" /><CommandList><CommandItem>Example</CommandItem></CommandList></>;
    await render(<CommandDialog key="default" open>{commands}</CommandDialog>);
    const expectDescription = (title, description) => {
      const dialog = document.querySelector('[role="dialog"]');
      assert.ok(dialog);
      assert.equal(document.getElementById(dialog.getAttribute('aria-labelledby')).textContent, title);
      assert.equal(document.getElementById(dialog.getAttribute('aria-describedby')).textContent, description);
    };
    expectDescription('Search options', 'Search and choose an option.');
    await render(<CommandDialog key="custom" open title="Find a product" description="Search the shop catalog.">{commands}</CommandDialog>);
    expectDescription('Find a product', 'Search the shop catalog.');
  `);
  });

  test('form helpers explain missing providers and connect labels, errors, and input focus', async () => {
    await checkComponents(`
    const { useForm } = require('react-hook-form');
    const { Form, FormField, FormItem, FormLabel, FormControl, FormDescription, FormMessage, useFormField } = require('./src/components/UI/primitives/form');
    const { Input } = require('./src/components/UI/primitives/input');
    const Consumer = () => { useFormField(); return null; };
    assert.throws(() => renderToStaticMarkup(<Consumer />), /within <FormField>/);
    const MissingItem = () => {
      const form = useForm({ defaultValues: { state: '' } });
      return <Form {...form}><FormField control={form.control} name="state" render={() => <Consumer />} /></Form>;
    };
    assert.throws(() => renderToStaticMarkup(<MissingItem />), /within <FormItem>/);
    const MissingForm = () => {
      const form = useForm({ defaultValues: { state: '' } });
      return <FormField control={form.control} name="state" render={() => <FormItem><Consumer /></FormItem>} />;
    };
    assert.throws(() => renderToStaticMarkup(<MissingForm />), /within <Form>/);
    let currentForm;
    const StateForm = () => {
      const form = useForm({ defaultValues: { state: '' } });
      currentForm = form;
      return <Form {...form}><FormField control={form.control} name="state" render={({ field }) => <FormItem><FormLabel>State</FormLabel><FormControl><Input {...field} /></FormControl><FormDescription>Choose a state.</FormDescription><FormMessage /></FormItem>} /></Form>;
    };
    await render(<StateForm />);
    await act(async () => { currentForm.setError('state', { type: 'manual', message: 'Choose a valid state.' }); await settle(); });
    const input = container.querySelector('input');
    assert.equal(container.querySelector('label').htmlFor, input.id);
    assert.equal(input.getAttribute('aria-invalid'), 'true');
    const descriptions = input.getAttribute('aria-describedby').split(' ').map((id) => document.getElementById(id));
    assert.ok(descriptions.every(Boolean), 'The input describes real help/error elements');
    assert.ok(descriptions.some((element) => element.textContent === 'Choose a valid state.'));
    await act(async () => { currentForm.setFocus('state'); await settle(); });
    assert.ok(document.activeElement === input, 'Form focus reaches the visible input');
  `);
  });

  test('calendar applies DayPicker 9 day styles and reports the chosen date', async () => {
    await checkComponents(`
    const { Calendar } = require('./src/components/UI/primitives/calendar');
    const choices = [];
    await render(<Calendar mode="single" month={new Date(2026, 10, 1)} selected={new Date(2026, 10, 21)} onSelect={(value) => choices.push(value)} />);
    const selectedDay = container.querySelector('[data-day="2026-11-21"]');
    assert.ok(selectedDay, 'The selected day is rendered');
    assert.ok(selectedDay.className.includes('[&>button]:bg-primary'), 'The selected style reaches DayPicker 9 cells');
    const nextDay = container.querySelector('[data-day="2026-11-22"] button');
    assert.ok(nextDay, 'A selectable date has a real day button');
    assert.ok(nextDay.className.includes('h-9'), 'DayPicker 9 day buttons receive the intended sizing');
    const nextMonth = [...container.querySelectorAll('button')].find((button) => /next month/i.test(button.getAttribute('aria-label') ?? ''));
    assert.ok(nextMonth && nextMonth.className.includes('h-7'), 'The current navigation key receives button styles');
    await act(async () => nextDay.click());
    assert.equal(choices.length, 1);
    assert.equal(choices[0].getDate(), 22);
    assert.equal(choices[0].getMonth(), 10);
    assert.equal(choices[0].getFullYear(), 2026);
  `);
  });
});

describe('shared styles', () => {
  test('conditional classes keep layout choices without empty values', () => {
    assert.equal(
      cn('flex', undefined, false, { 'min-w-0': true, hidden: false }, ['gap-2']),
      'flex min-w-0 gap-2',
    );
  });

  test('Tailwind 3 outline and opacity overrides replace the earlier choice', () => {
    assert.equal(cn('outline-none', 'outline'), 'outline');
    assert.equal(cn('bg-opacity-50', 'bg-opacity-100'), 'bg-opacity-100');
    assert.equal(cn('text-opacity-30', 'text-opacity-100'), 'text-opacity-100');
  });

  test('popup overrides replace default colors and size without losing other styles', () => {
    assert.equal(
      cn(
        'rounded-md bg-popover text-popover-foreground max-h-[300px]',
        'bg-zinc-950 text-white max-h-64',
      ),
      'rounded-md bg-zinc-950 text-white max-h-64',
    );
  });

  test('state variants override the same variant without removing keyboard focus styles', () => {
    assert.equal(
      cn('focus-visible:ring-2 data-[selected=true]:bg-accent', 'data-[selected=true]:bg-white/15'),
      'focus-visible:ring-2 data-[selected=true]:bg-white/15',
    );
  });

  test('installed UI tools match the versions declared for this Tailwind 3 project', () => {
    const read = (path: string) =>
      JSON.parse(readFileSync(new URL(`../../../../${path}`, import.meta.url), 'utf8'));
    const manifest = read('package.json');
    assert.equal(manifest.dependencies.next, manifest.devDependencies['eslint-config-next']);
    for (const name of ['next', 'eslint-config-next', 'tailwind-merge']) {
      const declared = manifest.dependencies[name] ?? manifest.devDependencies[name];
      assert.equal(read(`node_modules/${name}/package.json`).version, declared);
    }
    assert.match(read('node_modules/tailwindcss/package.json').version, /^3\./);
    assert.equal(manifest.dependencies['tailwind-merge'], '2.6.0');
  });
});
