// The keyboard behaviour of a side panel and a question (Drawer and Confirm in ui.tsx), kept apart so it can be tested without a browser.
import { layerHolding, returnTarget, topLayer } from './layers.ts';

/** Escape closes the panel, unless a question or search box is open over it: that one takes the key. */
export function closesPanel(e: { key: string; repeat?: boolean; isComposing?: boolean }, panel: unknown, modals: Iterable<unknown>): boolean {
  // A held key must not close the question and then the panel; Escape while composing text belongs to the keyboard.
  if (e.key !== 'Escape' || e.repeat || e.isComposing) return false;
  return [...modals].every((m) => m === panel);
}

interface Focusable { focus(): void; isConnected?: boolean }

/** Where Tab must go so that the keyboard stays in a dialog, or null when the browser's own next stop is inside it. */
export function keepTabInside(e: { key: string; shiftKey: boolean }, focusables: Focusable[], active: unknown): Focusable | null {
  if (e.key !== 'Tab' || !focusables.length) return null;
  const first = focusables[0], last = focusables[focusables.length - 1];
  const at = focusables.indexOf(active as Focusable);
  if (at === -1) return first;
  if (e.shiftKey) return at === 0 ? last : null;
  return at === focusables.length - 1 ? first : null;
}

/**
 * Move the keyboard into a panel that just opened. The returned function gives it back to where it was. When that control
 * is gone because the dialog it was in answered by opening this one, it goes to where that dialog took it from (layers.ts).
 * When no such control can take it, it goes to the dialog still open, or else to the page's content.
 */
export function holdFocus<T extends Focusable>(panel: Focusable & { contains(el: T | null): boolean }, before: T | null): () => void {
  const from = layerHolding(before);
  if (!panel.contains(before)) panel.focus();
  return () => {
    returnTarget(before, from)?.focus();
    if (typeof document !== 'undefined') keepSomewhere(document);
  };
}

/** A control that was removed or switched off cannot take the keyboard, which would leave it nowhere. */
function keepSomewhere(page: Document) {
  if (page.activeElement && page.activeElement !== page.body) return; // something has it
  const open = topLayer() as HTMLElement | null;
  const place = open ? open.querySelector?.<HTMLElement>('[data-panel]') ?? open : page.getElementById?.('main');
  place?.focus?.({ preventScroll: true }); // a question itself has nothing to focus
}
