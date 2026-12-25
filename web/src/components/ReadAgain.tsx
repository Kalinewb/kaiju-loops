// The button that asks for a failed read once more. The press is answered at once (UX: Doherty Threshold): a line says
// that the page is reading, and the button is off, keeping the keyboard, so a second press sends nothing. Only a press
// shows the line, never a read in the background.
// After a good read the button leaves the page. When it had the keyboard, the keyboard goes to the heading of what was
// read (lawsofux: Flow), so nobody has to find their place again. A keyboard that is elsewhere by then stays there.
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { cx, useOnce } from '../lib/ui.ts';
import { Button } from './Button.tsx';
import type { Variant } from './Button.tsx';
import { offWhile } from './Saving.tsx';

/** The boxes a node stands in, nearest first, up to its panel or the page's frame. Never the app's <main> or beyond. */
function boxesAround(node: Element) {
  const boxes: HTMLElement[] = [];
  for (let box = node.parentNode as HTMLElement | null; box?.nodeType === 1 && box.nodeName !== 'MAIN' && box.nodeName !== 'BODY'; box = box.parentNode as HTMLElement | null) {
    boxes.push(box);
    // A panel, or the frame screens/Page.tsx draws.
    if (box.getAttribute('role') === 'dialog' || box.getAttribute('data-pick')?.endsWith(' page')) break;
  }
  return boxes;
}

/** Gives a keyboard that is on nothing to the heading of the nearest box that is still there. */
function toHeading(boxes: HTMLElement[]) {
  const at = document.activeElement;
  if (at && at !== document.body && at.isConnected) return;
  for (const box of boxes) {
    if (!box.isConnected) continue;
    const target = box.querySelector<HTMLElement>('h1, h2, h3, h4') ?? (box.getAttribute('role') === 'dialog' ? box : null);
    if (!target) continue;
    if (target.getAttribute('tabindex') === null) target.setAttribute('tabindex', '-1');
    target.focus();
    return;
  }
}

/** `onRead`: the line stays until the promise it returns has ended. One that returns no promise shows no line. */
export function ReadAgain({ onRead, variant, className, children }: { onRead: () => unknown; variant?: Variant; className?: string; children: ReactNode }) {
  const [, once] = useOnce();
  const [reading, setReading] = useState(false);
  const id = useId();
  const off = offWhile(reading, id);
  const button = useRef<HTMLButtonElement>(null);
  const left = useRef<HTMLElement[] | null>(null);
  // This runs while the button is still on the page, so it can tell whether it has the keyboard.
  useLayoutEffect(() => {
    const node = button.current;
    return () => { if (node && document.activeElement === node) left.current = boxesAround(node); };
  }, []);
  // Placed a moment later: the new content is drawn by then, and a screen that places the keyboard itself has done so.
  useEffect(() => () => {
    const boxes = left.current;
    if (boxes) setTimeout(() => toHeading(boxes), 0);
  }, []);
  const read = () => once(async () => {
    const answer = onRead();
    if (!(answer instanceof Promise)) return;
    setReading(true);
    try { await answer; } finally { setReading(false); }
  });
  return (
    <>
      <Button ref={button} {...off} variant={variant} className={reading ? cx(className, off.className) : className} onClick={() => void read()}>{children}</Button>
      {/* A whole line of its own, also where the button stands beside words. */}
      {reading && <p id={id} role="status" className="w-full text-sm text-mut">Reading again…</p>}
    </>
  );
}
