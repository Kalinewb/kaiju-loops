// A helper for web screen tests, not a test. The lifted fake page (fake-page.ts) grown just enough to run the real app:
// events on window and document, focus, localStorage, a window width, an EventSource and a fetch that answers from a table.
import './web-loader.ts';
import './node-assert.ts';
import { act, createElement } from 'react';
import type { ReactElement } from 'react';
import type { TestContext } from 'node:test';
import { FakeNode } from './fake-page.ts';
import { screenSettler } from './settle.ts';
import type { Me } from '../../shared/api.ts';
import type { NowAnswer } from '../../shared/now.ts';

type Fn = (e: any) => void;

/** A page node that also knows what the app asks of it: focus, containment, selectors, class names. */
export class Node_ extends FakeNode {
  classes = new Set<string>();
  get isConnected(): boolean { let n: Node_ | null = this; while (n) { if (n.nodeType === 9) return true; n = n.parentNode as Node_ | null; } return false; }
  get classList() { const c = this.classes; return { add: (x: string) => { c.add(x); }, remove: (...x: string[]) => { x.forEach((y) => c.delete(y)); }, contains: (x: string) => c.has(x) }; }
  get dataset() { return {}; }
  get tabIndex() { return Number(this.attributes.tabindex ?? -1); }
  contains(n: unknown) { return n === this || this.all().includes(n as Node_); }
  focus() { (this.ownerDocument as any).activeElement = this; }
  getClientRects() { return [1]; }
  getAttribute(k: string) { return this.attributes[k] ?? null; }
  closest(sel: string): Node_ | null { for (let n: Node_ | null = this; n && n.nodeType === 1; n = n.parentNode as Node_ | null) if (n.matches(sel)) return n; return null; }
  matches(sel: string): boolean {
    return sel.split(',').some((part) => {
      const m = /^\s*([a-z0-9]*)((?:\[[^\]]+\])*)(:disabled)?/i.exec(part);
      if (!m || (!m[1] && !m[2] && !m[3])) return false;
      if (m[1] && m[1].toUpperCase() !== this.nodeName) return false;
      if (m[3] && !(this as any).disabled && !('disabled' in this.attributes)) return false;
      return [...m[2].matchAll(/\[([\w-]+)(?:=["']?([^\]"']*)["']?)?\]/g)].every(([, k, v]) => (v === undefined ? k in this.attributes : this.attributes[k] === v));
    });
  }
  querySelectorAll(sel: string): Node_[] { return (this.all() as Node_[]).filter((n) => n.nodeType === 1 && n.matches(sel)); }
  querySelector(sel: string) { return this.querySelectorAll(sel)[0] ?? null; }
  getElementById() { return null; }
  scrollIntoView() {}
  /** element.click(): a press the page makes itself. As in a browser, a button that is off does nothing. */
  click() {
    const p = (this as any)[Object.keys(this).find((k) => k.startsWith('__reactProps'))!];
    if (!p?.disabled) p?.onClick?.({ button: 0, preventDefault() {}, stopPropagation() {}, currentTarget: this, target: this });
  }
}

function events() {
  const on = new Map<string, Set<Fn>>();
  return {
    addEventListener(type: string, f: Fn) { if (!on.has(type)) on.set(type, new Set()); on.get(type)!.add(f); },
    removeEventListener(type: string, f: Fn) { on.get(type)?.delete(f); },
    /** Calls the listeners the way the browser would; false when one of them stopped the event. */
    fire(type: string, e: Record<string, unknown>) {
      let stopped = false;
      const ev = { ...e, type, preventDefault() {}, stopPropagation() { stopped = true; }, stopImmediatePropagation() { stopped = true; } };
      for (const f of [...(on.get(type) ?? [])]) { if (stopped) break; f(ev); }
      return !stopped;
    },
  };
}

class FakeEventSource {
  static all: FakeEventSource[] = [];
  onopen: Fn | null = null; onmessage: Fn | null = null; onerror: Fn | null = null; closed = false;
  url: string;
  constructor(url: string) { this.url = url; FakeEventSource.all.push(this); }
  close() { this.closed = true; }
}

export const store = new Map<string, string>();
let width = 1200;
const media = events();

const page: any = new Node_(9, '#document', null);
page.createElement = page.createElementNS = (a: string, b?: string) => new Node_(1, (typeof b === 'string' ? b : a).toUpperCase(), page);
page.createTextNode = (text: string) => { const n = new Node_(3, '#text', page); n.nodeValue = text; return n; };
page.documentElement = page.createElement('html'); page.body = page.createElement('body'); page.activeElement = null; page.title = '';
page.appendChild(page.documentElement); page.documentElement.appendChild(page.body);
Object.assign(page, events());
const win = Object.assign({ document: page, HTMLIFrameElement: class {}, scrollTo() {}, location: { pathname: '/', search: '', hash: '', origin: 'http://vibmngr' } }, events());
Object.assign(globalThis, {
  document: page, window: win, IS_REACT_ACT_ENVIRONMENT: true, EventSource: FakeEventSource,
  localStorage: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => { store.set(k, v); }, removeItem: (k: string) => { store.delete(k); } },
  matchMedia: (q: string) => {
    const narrow = q.includes('max-width: 759px');
    return { get matches() { return narrow ? width < 760 : false; }, media: q, addEventListener: (t: string, f: Fn) => media.addEventListener(t, f), removeEventListener: (t: string, f: Fn) => media.removeEventListener(t, f) };
  },
});

export const eventSources = FakeEventSource.all;
export const fireWindow = (type: string, e: Record<string, unknown> = {}) => win.fire(type, e);
/** Changes the window width the way resizing does: every watcher is told. */
export async function resize(w: number) { width = w; await act(async () => { media.fire('change', {}); }); }

/** What the page's fake server holds: the answers it gives and the requests it was sent. */
export interface Net { sent: { method: string; path: string; body: any }[]; me: Me; routes: Map<string, (body: any) => Response | object | Promise<Response | object>>; on(key: string, answer: (body: any) => Response | object): void }

const none = { tech: 'none', plain: 'None.' };
/** What GET /api/now answers before there is a project. */
const NOTHING_YET: NowAnswer = { projects: 0, since: 0, cards: [], red: [], moves: [], figures: { atWork: 0, engineers: 0, idle: none, tests: { count: 0, cause: none }, slot: { count: 0, cause: none }, mergedToday: 0 } };

export const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });

// A failed assertion on a page node stays short: node-assert.ts, loaded above, sees to it.
export const props = (n: any) => n[Object.keys(n).find((k) => k.startsWith('__reactProps'))!];
export const text = (n: Node_) => n.textContent;
export const find = (box: Node_, what: (n: Node_) => boolean) => (box.all() as Node_[]).find(what);
export const byText = (box: Node_, tag: string, label: string) => find(box, (n) => n.nodeName === tag.toUpperCase() && n.textContent.trim() === label);
export const filled = (box: Node_) => (box.all() as Node_[]).filter((n) => n.attributes['data-variant'] === 'filled');
export const dialogs = (box: Node_) => (box.all() as Node_[]).filter((n) => n.attributes.role === 'dialog');
/** Presses a button or link: its React handler is called as the browser would. */
export const press = (n: Node_ | undefined) => { if (!n) throw new Error('nothing to press'); return act(async () => { (n as any).focus(); props(n).onClick?.({ button: 0, preventDefault() {}, stopPropagation() {}, currentTarget: n, target: n }); }); };
/** Chooses a radio button. */
export const choose = (n: Node_ | undefined) => { if (!n) throw new Error('nothing to choose'); return act(async () => { props(n).onChange({ target: n, currentTarget: n }); }); };

export interface Mounted { box: Node_; net: Net; settle: () => Promise<void>; view: () => string }

/** Draws an element on a fresh page, against a fake server. `net.me` is what GET /api/me says (null: 401). A `me` that
 *  is passed is also signed in before the first draw, since a screen drawn without App never asks who it is. */
export async function mount(t: TestContext, element: () => ReactElement, opts: { me?: Me | null; width?: number; saved?: Record<string, string> } = {}): Promise<Mounted> {
  const { resetAppearance } = await import('../../web/src/lib/appearance.ts');
  const { setMe } = await import('../../web/src/lib/me.ts');
  const { clearToasts } = await import('../../web/src/lib/toast.ts');
  const { clearResources } = await import('../../web/src/lib/resource.ts');
  const { clearSaveQueues } = await import('../../web/src/lib/save-queue.ts');
  const { closeStream } = await import('../../web/src/lib/stream.ts');
  const { createRoot } = await import('react-dom/client');
  store.clear(); Object.entries(opts.saved ?? {}).forEach(([k, v]) => store.set(k, v));
  width = opts.width ?? 1200;
  page.documentElement.classes.clear(); page.activeElement = null;
  FakeEventSource.all.length = 0; resetAppearance(); setMe(null); clearToasts(); clearResources(); closeStream();
  clearSaveQueues();

  const me: Me | null = opts.me === undefined ? { user: { id: 'u1', name: 'Owner' }, mode: 'simple', setup: 'guided' } : opts.me;
  if (opts.me) setMe(opts.me);
  const net = { sent: [], me, routes: new Map(), on(key: string, answer: (b: any) => Response | object) { net.routes.set(key, answer); } } as unknown as Net & { me: Me | null };
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET'; const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    net.sent.push({ method, path: url, body });
    // A route whose `since` is another day still answers: the screen reads today's midnight anew, and the day can change mid-test.
    const anyDay = (k: string) => k.replace(/since=\d+/, 'since=');
    const custom = net.routes.get(`${method} ${url}`) ?? [...net.routes].find(([k]) => anyDay(k) === anyDay(`${method} ${url}`))?.[1];
    if (custom) { const r = await custom(body); return r instanceof Response ? r : json(200, r); }
    if (method === 'GET' && url === '/api/me') return net.me ? json(200, net.me) : json(401, { error: 'Log in to continue.' });
    if (method === 'PATCH' && url === '/api/me/prefs') { net.me = { ...net.me!, ...body }; return json(200, net.me); }
    if (method === 'GET' && url.startsWith('/api/now?')) return json(200, NOTHING_YET);
    if (method === 'GET' && url === '/api/sample') return json(200, { present: false, projects: 0 });
    if (method === 'GET' && url === '/api/loops') return json(200, { loops: [] });
    if (method === 'GET' && /^\/api\/projects\/[^/]+\/loops$/.test(url)) return json(200, { loops: [] });
    if (method === 'GET' && url === '/api/questions') return json(200, { questions: [] });
    if (method === 'GET' && url === '/api/plan') return json(200, { goals: [], ideas: [], projects: [] });
    if (method === 'GET' && url === '/api/queue') return json(200, { tasks: [] });
    return json(404, { error: 'Not found' });
  }) as typeof fetch;

  const box: Node_ = page.createElement('div');
  page.body.appendChild(box);
  const root = createRoot(box as unknown as Element);
  t.after(async () => { await act(async () => root.unmount()); page.body.removeChild(box); globalThis.fetch = realFetch; closeStream(); clearToasts(); });
  await act(async () => root.render(element()));
  const settle = screenSettler(box, { quietMs: 40 });
  await settle();
  return { box, net: net as Net, settle, view: () => box.textContent };
}

export { createElement };
