import assert from 'node:assert/strict';
import test from 'node:test';
import DOMPurify from 'isomorphic-dompurify';
import { readProductSizeChart } from './sizeGuide';

const description = (html: string) => DOMPurify.sanitize(html, { RETURN_DOM: true }) as HTMLElement;
const chart = (headers: string[], rows: string[][]) =>
  `<table><thead><tr>${headers.map((value) => `<th>${value}</th>`).join('')}</tr></thead><tbody>${rows.map((row) => `<tr>${row.map((cell) => `<td>${cell}</td>`).join('')}</tr>`).join('')}</tbody></table>`;

test('the guide preserves actual chart headers and measurements without supplying sizes', () => {
  const result = readProductSizeChart(
    description(
      chart(
        ['Size', 'Chest width', 'Body length'],
        [
          ['XS', '47 cm', '65 cm'],
          ['XL', '69 cm', '82 cm'],
        ],
      ),
    ),
  );
  assert.deepEqual(result, {
    headers: ['Size', 'Chest width', 'Body length'],
    rows: [
      ['XS', '47 cm', '65 cm'],
      ['XL', '69 cm', '82 cm'],
    ],
    description: 'Measurements in centimetres.',
  });
});

test('no chart, empty charts and unrelated product tables do not create a size guide', () => {
  for (const html of [
    '<p>No table</p>',
    chart(['Size', 'Chest width'], []),
    chart(['Color', 'Material'], [['Blue', 'Cotton']]),
    chart(['Size', 'Price'], [['M', '$25']]),
  ]) {
    assert.equal(readProductSizeChart(description(html)), null);
  }
});

test('ambiguous merged or mismatched rows stay in the description rather than a misleading guide', () => {
  assert.equal(
    readProductSizeChart(
      description(
        '<table><tr><th>Size</th><th>Chest width</th></tr><tr><td colspan="2">Check the manufacturer</td></tr></table>',
      ),
    ),
    null,
  );
  assert.equal(readProductSizeChart(description(chart(['Size', 'Body length'], [['M']]))), null);
});

test('units come from actual chart text, with no assumed centimetres', () => {
  assert.equal(
    readProductSizeChart(description(chart(['Size', 'Chest (in)'], [['M', '24']])))?.description,
    'Measurements in inches.',
  );
  assert.equal(
    readProductSizeChart(description(chart(['Size', 'Chest width'], [['M', '60']])))?.description,
    "Measurements from this product's size chart.",
  );
  assert.equal(
    readProductSizeChart(description(chart(['Size', 'Chest cm/inches'], [['M', '60 / 24']])))
      ?.description,
    "Measurements from this product's size chart.",
  );
});

test('sanitized description content becomes plain text, not copied interactive HTML', () => {
  const result = readProductSizeChart(
    description(
      chart(
        ['Size', 'Chest width'],
        [['<strong>M</strong>', '56 cm<img src=x onerror="alert(1)">']],
      ),
    ),
  );
  assert.deepEqual(result?.rows, [['M', '56 cm']]);
  assert.ok(!JSON.stringify(result).includes('<'));
});

test('an unrelated first table cannot replace the actual following size chart', () => {
  const result = readProductSizeChart(
    description(
      chart(['Name', 'Value'], [['Material', 'Cotton']]) +
        chart(['Size', 'Waist'], [['S', '73 cm']]),
    ),
  );
  assert.deepEqual(result?.rows, [['S', '73 cm']]);
});

test('multiple valid charts remain in the description instead of choosing arbitrary units', () => {
  const cm = chart(['Size', 'Chest width'], [['M', '60 cm']]);
  const inches = chart(['Size', 'Chest (in)'], [['M', '24']]);
  assert.equal(readProductSizeChart(description(cm + inches)), null);
  assert.equal(readProductSizeChart(description(cm + cm)), null);
});

test('merged header cells do not create an incorrectly aligned chart', () => {
  assert.equal(
    readProductSizeChart(
      description(
        '<table><tr><th>Size</th><th colspan="2">Chest width</th></tr><tr><td>M</td><td>56 cm</td></tr></table>',
      ),
    ),
    null,
  );
});
