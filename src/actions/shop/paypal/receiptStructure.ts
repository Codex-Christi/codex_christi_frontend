/** Keep the logical reading order separate from the receipt's positioned page layout. */
export function receiptStructure(doc: PDFKit.PDFDocument) {
  const root = doc.struct('Document');
  doc.addStructure(root);

  function group(tag: string, parent = root) {
    const element = doc.struct(tag);
    parent.add(element);
    return element;
  }

  function marked(tag: string, draw: () => void, parent = root) {
    const element = doc.struct(tag);
    if (tag === 'TH') {
      // PDFKit uses this same structure dictionary for its built-in table headers.
      const header = element as typeof element & { dictionary: { data: Record<string, unknown> } };
      header.dictionary.data.A = { O: 'Table', Scope: 'Column' };
    }
    parent.add(element);
    element.add(doc.markStructureContent(tag));
    draw();
    doc.endMarkedContent();
    element.end();
  }

  function artifact(draw: () => void) {
    doc.markContent('Artifact');
    draw();
    doc.endMarkedContent();
  }

  return { group, marked, artifact };
}
