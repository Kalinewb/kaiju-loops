// Which dialog is on top. Side panels, questions, search and the picture viewer each record themselves here when they
// open, in the order they opened. The one opened last is on top: it alone owns Tab and Escape, and it is drawn above the
// rest. Where a dialog sits in the page does not matter (a question inside a side panel is later in the page than search,
// but search opened after it, so search is what the person sees). No React here, so it is tested without a browser.

interface Focusable { focus(): void; isConnected?: boolean }
/** What a layer needs from its page element. */
export interface LayerElement { contains(el: unknown): boolean; style?: { zIndex: string } }

/** One dialog on screen. `before` is where the keyboard was when it opened; `from` is the dialog that held that control. */
export interface Layer { el: LayerElement; before: Focusable | null; from: Layer | null; z: number }

const open: Layer[] = [];
// Dialogs that just closed. A question answered by another question is gone from the page before the next one looks for
// the control the keyboard started on, and that control may sit inside the first one.
const closed: Layer[] = [];
const KEEP_CLOSED = 16;
// Dialogs are drawn from 50 up, each one above the last, and stay below the messages that appear at the bottom (60).
const FIRST_Z = 50, LAST_Z = 59;

/** The dialog that holds this control, the most recently opened first: open ones, then ones that just closed. */
export function layerHolding(el: unknown): Layer | null {
  if (!el) return null;
  const holds = (l: Layer) => typeof l.el.contains === 'function' && l.el.contains(el);
  return [...open].reverse().find(holds) ?? [...closed].reverse().find(holds) ?? null;
}

/**
 * Records a dialog as the new top. Returns the function that records it closing. Its element is raised above every
 * dialog opened before it, even when it sits deeper in the page. `raise` is the element to raise when the dialog sits
 * inside a wrapper that makes its own stacking level.
 */
export function openLayer(el: LayerElement, before: Focusable | null = null, raise: LayerElement = el): () => void {
  const layer: Layer = { el, before, from: layerHolding(before), z: Math.min(LAST_Z, (open.at(-1)?.z ?? FIRST_Z - 1) + 1) };
  if (raise.style) raise.style.zIndex = String(layer.z);
  open.push(layer);
  return () => {
    const at = open.indexOf(layer);
    if (at === -1) return;
    open.splice(at, 1);
    closed.push(layer);
    if (closed.length > KEEP_CLOSED) closed.shift();
  };
}

/** The dialog on top, or null when none is open. */
export function topLayer(): LayerElement | null {
  return open.at(-1)?.el ?? null;
}

// What the browser's Back button does for the dialogs it closes, and the one it was last pressed for.
const backs = new WeakMap<LayerElement, () => void>();
let held: (() => void) | null = null;

/** Has Back close this dialog while it is on top. Returns how to stop. */
export function backCloses(el: LayerElement, close: () => void): () => void {
  backs.set(el, close);
  return () => { backs.delete(el); };
}

/** For the router, on every move: whether it is a Back press that closes the dialog on top instead of changing the page. */
export function holdBack(pressed: boolean): boolean {
  const el = topLayer();
  held = (pressed && el && backs.get(el)) || null;
  return held !== null;
}

/** What closes that dialog, once: null when the move held back is not for a dialog. */
export function takeBack(): (() => void) | null {
  const close = held;
  held = null;
  return close;
}

/** Whether this dialog is the one on top, and so owns Tab and Escape. */
export function isOnTop(el: unknown): boolean {
  return !!el && open.at(-1)?.el === el;
}

/**
 * Where the keyboard goes when a dialog closes: the control it started on, or, when that is gone, the control the dialog
 * that held it started on, and so on. This is what keeps the keyboard on the original control when one question leads
 * straight to another.
 */
export function returnTarget<T extends Focusable>(before: T | null, from: Layer | null): Focusable | null {
  if (before?.isConnected) return before;
  for (let layer = from; layer; layer = layer.from) if (layer.before?.isConnected) return layer.before;
  return null;
}
