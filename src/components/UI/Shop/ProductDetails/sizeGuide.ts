export type ProductSizeChart = {
  headers: string[];
  rows: string[][];
  description: string;
};

const text = (cell: Element) => cell.textContent?.replace(/\s+/g, ' ').trim() ?? '';
const measurementHeader =
  /\b(chest|bust|waist|hip|inseam|sleeve|shoulder|length|width|height|measurement)\b/i;

/** Read only an identifiable size table already rendered in the sanitized description. */
export function readProductSizeChart(description: ParentNode): ProductSizeChart | null {
  let result: ProductSizeChart | null = null;
  for (const table of description.querySelectorAll<HTMLTableElement>('table')) {
    const tableRows = [...table.rows];
    const headerIndex = tableRows.findIndex(
      (row, index) =>
        index < 3 &&
        [...row.cells].some((cell) => /^sizes?\b/i.test(text(cell))) &&
        [...row.cells].some((cell) => measurementHeader.test(text(cell))),
    );
    if (headerIndex < 0) continue;
    if ([...tableRows[headerIndex].cells].some((cell) => cell.colSpan !== 1 || cell.rowSpan !== 1))
      continue;
    const headers = [...tableRows[headerIndex].cells].map(text);
    const dataRows = tableRows.slice(headerIndex + 1);
    if (
      !dataRows.length ||
      dataRows.some(
        (row) =>
          row.cells.length !== headers.length ||
          [...row.cells].some((cell) => cell.colSpan !== 1 || cell.rowSpan !== 1),
      )
    )
      continue;
    const rows = dataRows.map((row) => [...row.cells].map(text));
    if (!rows.some((row) => row.slice(1).some((value) => /\d/.test(value)))) continue;

    const tableText = [headers, ...rows].flat().join(' ');
    const centimetres = /(?:^|[^a-z])cm\b|\bcentimet(?:er|re)s?\b/i.test(tableText);
    const inches = /\binches?\b|\(in\)|\d\s*(?:in\b|["″])/i.test(tableText);
    // Multiple tables can describe different units or products. Keep their full
    // context in the description rather than choosing one for the dialog.
    if (result) return null;
    result = {
      headers,
      rows,
      description:
        centimetres && !inches
          ? 'Measurements in centimetres.'
          : inches && !centimetres
            ? 'Measurements in inches.'
            : "Measurements from this product's size chart.",
    };
  }
  return result;
}
