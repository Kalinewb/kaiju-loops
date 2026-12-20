// A helper for screen tests, not a test: just enough of a page for React to draw a screen into.
import { act } from 'react';
import type { ReactElement } from 'react';
import type { TestContext } from 'node:test';

export class FakeNode {
  childNodes: FakeNode[] = []; parentNode: FakeNode | null = null; style = { setProperty() {} }; attributes: Record<string, string> = {};
  namespaceURI = 'http://www.w3.org/1999/xhtml'; value = ''; nodeValue = ''; nodeType: number; nodeName: string; ownerDocument: any;
  constructor(nodeType: number, nodeName: string, ownerDocument: any) { this.nodeType = nodeType; this.nodeName = nodeName; this.ownerDocument = ownerDocument; }
  get tagName() { return this.nodeName; }
  get firstChild() { return this.childNodes[0] ?? null; }
  get options(): FakeNode[] { return this.all().filter((n) => n.nodeName === 'OPTION'); }
  set textContent(text: string) { this.childNodes = []; this.nodeValue = text; }
  get textContent(): string { return this.childNodes.length ? this.childNodes.map((n) => n.textContent).join('') : this.nodeValue; }
  all(): FakeNode[] { return this.childNodes.flatMap((n) => [n, ...n.all()]); }
  appendChild(n: FakeNode) { return this.insertBefore(n, null); }
  insertBefore(n: FakeNode, before: FakeNode | null) { n.parentNode?.removeChild(n); this.childNodes.splice(before ? this.childNodes.indexOf(before) : this.childNodes.length, 0, n); n.parentNode = this; return n; }
  removeChild(n: FakeNode) { this.childNodes.splice(this.childNodes.indexOf(n), 1); n.parentNode = null; return n; }
  setAttribute(k: string, v: string) { this.attributes[k] = String(v); }
  removeAttribute(k: string) { delete this.attributes[k]; }
  addEventListener() {} removeEventListener() {} focus() {}
}

/** Draws a screen, answers what it asks the planner for with `answer`, and returns what is on it once loaded. */
export async function draw(t: TestContext, screen: ReactElement, answer: (url: string) => unknown) {
  const page: any = new FakeNode(9, '#document', null);
  page.createElement = page.createElementNS = (a: string, b?: string) => new FakeNode(1, (typeof b === 'string' ? b : a).toUpperCase(), page);
  page.createTextNode = (text: string) => { const n = new FakeNode(3, '#text', page); n.nodeValue = text; return n; };
  const realFetch = globalThis.fetch;
  Object.assign(globalThis, { document: page, window: { document: page, HTMLIFrameElement: class {}, addEventListener() {}, removeEventListener() {} }, IS_REACT_ACT_ENVIRONMENT: true });
  // Loaded only now, because React looks for the page as it loads.
  const { createRoot } = await import('react-dom/client');
  globalThis.fetch = (async (url: string) => new Response(JSON.stringify(answer(url)))) as typeof fetch;
  const box: FakeNode = page.createElement('div');
  const root = createRoot(box as unknown as Element);
  t.after(async () => { await act(async () => root.unmount()); globalThis.fetch = realFetch; });
  await act(async () => root.render(screen));
  await act(async () => new Promise<void>((done) => setTimeout(done, 0)));
  return box;
}
