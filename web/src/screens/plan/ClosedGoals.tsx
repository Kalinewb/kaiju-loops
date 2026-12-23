// Plan: the goals marked done or dropped, folded away until wanted (Hick's Law). "Open again" is made at once and offers
// Undo (UX: Flow, no confirmation dialogs), so a goal closed by mistake is never out of reach. When the row leaves, the
// keyboard moves to the next closed goal, or to the goals heading when none is left; a refused change gives it back to the
// pressed button. A keyboard the owner has put somewhere else in the meantime stays there. E-ink has pages.
import { useEffect, useRef, useState } from 'react';
import type { Changed, ClosedGoal } from '../../../../shared/plan.ts';
import { Button } from '../../components/Button.tsx';
import { Paged } from '../../components/Paged.tsx';
import { useMode } from '../../lib/mode.ts';
import { tellRefusal } from '../../lib/tell.ts';
import { toast } from '../../lib/toast.ts';
import { useOnce } from '../../lib/ui.ts';
import { offerUndo } from '../../lib/undo.ts';

export interface ClosedGoalsProps {
  /** The newest first, as the server gives them. With none, nothing is drawn. */
  goals: ClosedGoal[];
  onReopen: (goalId: string) => Promise<Changed>;
  onUndo: (changeId: string) => Promise<unknown>;
  /** Where the keyboard goes when the last closed goal has left. */
  goalsHeading: () => HTMLElement | null;
}

/** A pressed "Open again" whose keyboard still has to be placed. */
interface Pressed {
  id: string; from: number; node: Element;
  /** Whether the server made the change. Not set while it is running. */
  made?: boolean;
}

const STATE = { done: 'Done', dropped: 'Dropped' } as const;

export function ClosedGoals({ goals, onReopen, onUndo, goalsHeading }: ClosedGoalsProps) {
  const simple = useMode() === 'simple';
  const [busy, once] = useOnce();
  const [open, setOpen] = useState(false);
  const pressed = useRef<Pressed | null>(null);
  const [ended, setEnded] = useState(0);
  const buttons = useRef(new Map<string, HTMLButtonElement>());
  const keep = (goalId: string) => (el: HTMLButtonElement | null) => {
    if (!el) return;
    buttons.current.set(goalId, el);
    return () => { buttons.current.delete(goalId); };
  };

  const reopen = (p: Pressed) => once(async () => {
    pressed.current = p;
    try {
      const { changeId, note } = await onReopen(p.id);
      const text = simple ? note.plain : note.tech;
      if (changeId) offerUndo(text, () => onUndo(changeId));
      else toast(text);
      p.made = true;
    } catch (x) {
      tellRefusal(x);
      p.made = false;
    } finally {
      setEnded((n) => n + 1);
    }
  });

  // The list is read again after the request has ended, so this waits for the row to leave.
  useEffect(() => {
    const p = pressed.current;
    if (!p || p.made === undefined || busy) return;
    if (p.made && goals.some((g) => g.id === p.id)) return;
    pressed.current = null;
    const here = document.activeElement;
    if (here && here !== document.body && here !== p.node) return;
    if (!p.made) { buttons.current.get(p.id)?.focus(); return; }
    // The goal now in its place is the next one; after the last row it is the one before.
    const next = goals[Math.min(p.from, goals.length - 1)];
    ((next && buttons.current.get(next.id)) ?? goalsHeading())?.focus();
  }, [goals, busy, ended, goalsHeading]);

  if (goals.length === 0) return null;
  return (
    <section aria-label="Closed goals" data-pick="the closed goals list" className="space-y-3">
      <Button variant="quiet" aria-expanded={open} onClick={() => setOpen(!open)}>
        {open ? 'Hide' : 'Show'} {goals.length} closed {goals.length === 1 ? 'goal' : 'goals'}
      </Button>
      {open && (
        <div className="box p-4">
          <Paged items={goals.map((g, i) => ({ g, i }))} pageSize={5} label="Closed goals">
            {({ g, i }) => (
              <div className="flex flex-wrap items-center gap-3 border-t border-line pt-2">
                <div className="min-w-0 flex-1 basis-60 [overflow-wrap:anywhere]">
                  <p className="font-medium">{g.title}</p>
                  <p className="text-sm text-mut">{g.project ? `${g.project} · ` : ''}{STATE[g.state]}</p>
                </div>
                <Button ref={keep(g.id)} disabled={busy} aria-label={`Open again: ${g.title}`} onClick={(e) => reopen({ id: g.id, from: i, node: e.currentTarget })}>Open again</Button>
              </div>
            )}
          </Paged>
        </div>
      )}
    </section>
  );
}
