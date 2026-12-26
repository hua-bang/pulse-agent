/**
 * Parses static trusted markup into DOM nodes via DOMParser and replaces the
 * target element's children without invoking `.innerHTML`.
 */
export function replaceChildrenFromHtml(target: Element, html: string): void {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  target.replaceChildren(
    ...Array.from(doc.body.childNodes, (node) => document.importNode(node, true)),
  );
}
