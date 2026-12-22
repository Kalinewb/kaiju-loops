// One line saying a state in words, with "Why?" beside it. UX: every wait has a cause, and never state by colour alone
// (Mental Model, Von Restorff). In E-ink the line style also tells the state: solid (moving), dashed (waiting), double (failed) or dotted (needs you) (data-state).
import { useId, useState } from 'react';
import type { ReactNode } from 'react';
import { Button } from './Button.tsx';
import { cx } from '../lib/ui.ts';

export type LineState = 'moving' | 'waiting' | 'failed' | 'needs';
const WORD: Record<LineState, string> = { moving: 'Moving', waiting: 'Waiting', failed: 'Failed', needs: 'Needs you' };
const LOOK: Record<LineState, string> = { moving: 'border-ok bg-oks text-ok', waiting: 'border-warn bg-warns text-warn', failed: 'border-bad bg-bads text-bad', needs: 'border-acc bg-accs text-fg' };

export function StatusLine({ state, children, why }: { state: LineState; children: ReactNode; why: ReactNode }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  return (
    <div data-state={state} className={cx('rounded-ui border-[length:var(--bw)] border-solid px-4 py-2', LOOK[state])}>
      <div className="flex flex-wrap items-center gap-x-3">
        <strong>{WORD[state]}</strong>
        <span className="min-w-0 flex-1">{children}</span>
        <Button variant="quiet" aria-expanded={open} aria-controls={id} onClick={() => setOpen(!open)}>Why?</Button>
      </div>
      {open && <div id={id} className="border-t border-current py-2 text-fg">{why}</div>}
    </div>
  );
}
