import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { cn } from './utils';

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
    JSON.parse(readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8'));
  const manifest = read('package.json');
  assert.equal(manifest.dependencies.next, manifest.devDependencies['eslint-config-next']);
  for (const name of ['next', 'eslint-config-next', 'tailwind-merge']) {
    const declared = manifest.dependencies[name] ?? manifest.devDependencies[name];
    assert.equal(read(`node_modules/${name}/package.json`).version, declared);
  }
  assert.match(read('node_modules/tailwindcss/package.json').version, /^3\./);
  assert.equal(manifest.dependencies['tailwind-merge'], '2.6.0');
});
