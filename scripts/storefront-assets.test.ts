import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test, { before, describe } from 'node:test';
import { gzipSync } from 'node:zlib';
import glob from 'fast-glob';
import postcss, { type Root } from 'postcss';
import tailwindcss, { type Config } from 'tailwindcss';
import ts from 'typescript';
import sharedConfig from '../tailwind.config';
import storefrontConfig from '../tailwind.storefront.config';
import routeConfig from '../tailwind.route-utilities.config';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import portraits from '../reports/storefront/image-compression.json';
import hero from '../reports/storefront/about-hero-compression.json';

describe('Storefront stylesheets', () => {
  const projectRoot = process.cwd();
  const readSource = (file: string) => readFileSync(file, 'utf8');
  const source = postcss.parse(readSource('src/app/globals.css'));
  source.walkAtRules('config', (rule) => {
    rule.remove();
  });

  // Build each bundle once for both rule coverage and size checks.
  const compile = (config: Config, css = source.toString()) =>
    postcss([tailwindcss(config)]).process(css, { from: undefined });
  const buildStyles = () =>
    Promise.all([
      compile(sharedConfig),
      compile(storefrontConfig),
      compile(routeConfig),
      compile(routeConfig, '@tailwind utilities;'),
      compile(sharedConfig, '@tailwind utilities;'),
    ]);

  let generatedStyles: Awaited<ReturnType<typeof buildStyles>>;
  before(async () => {
    generatedStyles = await buildStyles();
  });

  function ruleSignatures(root: Root) {
    const signatures = new Set<string>();
    root.walkRules((rule) => {
      const ancestors: string[] = [];
      let parent = rule.parent;
      while (parent && parent.type !== 'root') {
        if (parent.type === 'atrule') ancestors.unshift(`@${parent.name} ${parent.params}`);
        parent = parent.parent;
      }
      const declarations: unknown[] = [];
      rule.walkDecls((decl) => {
        declarations.push([decl.prop, decl.value, Boolean(decl.important)]);
      });
      signatures.add(JSON.stringify([ancestors, rule.selector, declarations]));
    });
    return signatures;
  }

  test('shared, page and admin styles retain the original generated rules', async () => {
    assert.equal(storefrontConfig.theme, sharedConfig.theme);
    assert.equal(storefrontConfig.plugins, sharedConfig.plugins);
    const [original, storefront, routeBaseline, route, admin] = generatedStyles;
    for (const [extra, expected] of [
      [route, routeBaseline],
      [admin, original],
    ]) {
      const available = new Set([
        ...ruleSignatures(storefront.root),
        ...ruleSignatures(extra.root),
      ]);
      const missing = [...ruleSignatures(expected.root)].filter((rule) => !available.has(rule));
      assert.deepEqual(missing, [], 'The CSS split must not drop existing page or admin rules');
    }
    assert.ok(storefront.css.length < original.css.length, 'Storefront CSS must actually shrink');
  });

  test('shared storefront CSS covers statically and dynamically imported browsing components', () => {
    const included = new Set(glob.sync(storefrontConfig.content).map((file) => path.resolve(file)));
    const config = ts.readConfigFile('tsconfig.json', ts.sys.readFile);
    const { options } = ts.parseJsonConfigFileContent(config.config, ts.sys, projectRoot);
    const seen = new Set<string>();
    const queue = [
      'src/app/layout.tsx',
      'src/app/shop/layout.tsx',
      'src/app/shop/page.tsx',
      'src/app/shop/categories/page.tsx',
      'src/app/shop/category/[id]/page.tsx',
      'src/app/shop/product/[id]/page.tsx',
    ].map((file) => path.resolve(file));
    while (queue.length) {
      const file = queue.pop()!;
      if (seen.has(file)) continue;
      seen.add(file);
      const text = readSource(file);
      if (file.endsWith('.tsx') && /className|\bcn\(/.test(text)) {
        assert.ok(
          included.has(file),
          `Missing shared CSS source: ${path.relative(projectRoot, file)}`,
        );
      }
      for (const imported of ts.preProcessFile(text, true, true).importedFiles) {
        const resolved = ts.resolveModuleName(imported.fileName, file, options, ts.sys)
          .resolvedModule?.resolvedFileName;
        if (resolved?.startsWith(`${path.join(projectRoot, 'src')}${path.sep}`))
          queue.push(resolved);
      }
    }
  });

  test('non-browsing route boundaries load their additional utilities', () => {
    for (const file of [
      'src/app/page.tsx',
      'src/app/about-us/page.tsx',
      'src/app/auth/layout.tsx',
      'src/app/profile/layout.tsx',
      'src/app/shop/cart/layout.tsx',
      'src/app/shop/checkout/layout.tsx',
      'src/app/shop/account-overview/layout.tsx',
      'src/app/shop/auth/layout.tsx',
      'src/app/shop/my-wishlist/page.tsx',
    ]) {
      const imports = ts.preProcessFile(readSource(file), true, true).importedFiles;
      assert.ok(
        imports.some((item) => item.fileName.endsWith('/route-utilities.css')),
        file,
      );
    }
  });

  test('shared CSS is at least 20% smaller than the previous all-route bundle', async () => {
    const [, storefront, routeBaseline] = generatedStyles;
    const originalBytes = gzipSync(routeBaseline.css).length;
    const sharedBytes = gzipSync(storefront.css).length;
    assert.ok(
      sharedBytes < originalBytes * 0.8,
      `Shared ${sharedBytes} bytes; all-route ${originalBytes} bytes`,
    );
  });
});

describe('Storefront images', () => {
  const MIN_SSIM = 0.995;
  const desktop = hero.desktopBackdrop;
  const assets = [
    ...portraits.images.map((image) => ({
      source: { path: image.sourcePath, bytes: image.sourceBytes, sha256: image.sourceSha256 },
      output: { path: image.outputPath, bytes: image.selected.bytes, sha256: image.outputSha256 },
    })),
    ...[hero, desktop].map((image) => ({
      source: { path: hero.sourcePath, bytes: hero.sourceBytes, sha256: hero.sourceSha256 },
      output: { path: image.outputPath, bytes: image.outputBytes, sha256: image.outputSha256 },
    })),
  ];

  test('originals and compressed assets match the files that were quality-checked', async () => {
    const fingerprints = new Map<string, { bytes: number; sha256: string }>();
    for (const { source, output } of assets) {
      assert.ok(output.bytes < source.bytes, output.path);
      for (const file of [source, output]) {
        let fingerprint = fingerprints.get(file.path);
        if (!fingerprint) {
          const bytes = await readFile(file.path);
          fingerprint = {
            bytes: bytes.length,
            sha256: createHash('sha256').update(bytes).digest('hex'),
          };
          fingerprints.set(file.path, fingerprint);
        }
        assert.deepEqual(fingerprint, { bytes: file.bytes, sha256: file.sha256 }, file.path);
      }
    }
  });

  test('recorded fidelity covers portrait densities and meets the quality policy', () => {
    for (const name of new Set(portraits.images.map((image) => image.name))) {
      const versions = portraits.images.filter((image) => image.name === name);
      assert.deepEqual(
        versions.map((image) => image.deviceScaleFactor),
        [1, 2, 3],
      );
    }
    for (const image of portraits.images) {
      assert.equal(image.rasterSize.width, 72 * image.deviceScaleFactor);
      assert.equal(image.rasterSize.height, image.rasterSize.width);
      assert.ok(image.selected.minSSIM >= MIN_SSIM, image.outputPath);
      assert.equal(image.selected.maxAlphaDifference, 0, image.outputPath);
      assert.deepEqual(
        image.browserComparisons.map((row) => row.background),
        ['#000000', '#ffffff'],
      );
      assert.ok(
        image.browserComparisons.every((row) => row.ssim >= MIN_SSIM),
        image.outputPath,
      );
    }
    assert.ok(hero.rendering.every((row) => row.ssim >= MIN_SSIM));
    assert.ok(desktop.nativeSSIM >= MIN_SSIM);
    assert.ok(desktop.rendering.every((row) => row.ssim >= MIN_SSIM));
  });

  test('mobile keeps the original drawing and desktop reveals the full photo', async () => {
    const [original, mobile, full] = await Promise.all(
      [hero.sourcePath, hero.outputPath, desktop.outputPath].map((path) => readFile(path, 'utf8')),
    );
    const bitmap = /xlink:href="data:image\/(?:jpeg|avif);base64,[A-Za-z0-9+/=]+"/;
    assert.ok(bitmap.test(original));
    assert.ok(bitmap.test(mobile));
    assert.equal(original.replace(bitmap, 'BITMAP'), mobile.replace(bitmap, 'BITMAP'));
    assert.ok(full.includes('viewBox="' + desktop.expandedViewBox + '"'));
  });
});
