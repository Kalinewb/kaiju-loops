// The button that asks for a failed read once more. The press is answered at once (UX: Doherty Threshold): a line says
// that the page is reading, and the button is off, keeping the keyboard, so a second press sends nothing. Only a press
// shows the line, never a read in the background.
import { useId, useState } from 'react';
import type { ReactNode } from 'react';
import { cx, useOnce } from '../lib/ui.ts';
import { Button } from './Button.tsx';
import type { Variant } from './Button.tsx';
import { offWhile } from './Saving.tsx';

/** `onRead`: the line stays until the promise it returns has ended. One that returns no promise shows no line. */
export function ReadAgain({ onRead, variant, className, children }: { onRead: () => unknown; variant?: Variant; className?: string; children: ReactNode }) {
  const [, once] = useOnce();
  const [reading, setReading] = useState(false);
  const id = useId();
  const off = offWhile(reading, id);
  const read = () => once(async () => {
    const answer = onRead();
    if (!(answer instanceof Promise)) return;
    setReading(true);
    try { await answer; } finally { setReading(false); }
  });
  return (
    <>
      <Button {...off} variant={variant} className={reading ? cx(className, off.className) : className} onClick={() => void read()}>{children}</Button>
      {/* A whole line of its own, also where the button stands beside words. */}
      {reading && <p id={id} role="status" className="w-full text-sm text-mut">Reading again…</p>}
    </>
  );
}
