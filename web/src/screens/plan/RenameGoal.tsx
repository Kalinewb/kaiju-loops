// Plan: "Rename" on a goal. One labelled input that starts with the current title, then Save and Cancel (neither is filled:
// the screen keeps its one filled button). A blank or unchanged title sends nothing and closes the form. The change is made
// at once and offers Undo (no confirmation); a refusal keeps the form open with what was typed and shows the server's words.
// While the title is on its way, "Save" is off without losing the keyboard. A form that closes hands the keyboard back to
// the goal's "Rename" button, unless the owner has put it somewhere else. PlanLists puts it in the input on opening.
// A form that has left the page (cancelled, or on another E-ink page) leaves the keyboard alone when its answer comes late;
// the Undo note or the refusal is still told.
import { useId, useRef, useState } from 'react';
import type { FormEvent, Ref } from 'react';
import type { Changed } from '../../../../shared/plan.ts';
import { Button } from '../../components/Button.tsx';
import { Field } from '../../components/Field.tsx';
import { offWhile, Saving } from '../../components/Saving.tsx';
import { useMode } from '../../lib/mode.ts';
import { tellRefusal } from '../../lib/tell.ts';
import { toast } from '../../lib/toast.ts';
import { useOnce } from '../../lib/ui.ts';
import { offerUndo } from '../../lib/undo.ts';

export interface RenameGoalProps {
  goalId: string;
  /** The goal's title now. */
  title: string;
  onRename: (goalId: string, title: string) => Promise<Changed>;
  onUndo: (changeId: string) => Promise<unknown>;
  onClose: () => void;
  inputRef: Ref<HTMLInputElement>;
  /** The "Rename" button that opened the form, when it is on the page. */
  opener: () => HTMLElement | undefined;
}

export function RenameGoal({ goalId, title, onRename, onUndo, onClose, inputRef, opener }: RenameGoalProps) {
  const simple = useMode() === 'simple';
  const [busy, once] = useOnce();
  const [typed, setTyped] = useState(title);
  const savingId = useId();
  const form = useRef<HTMLFormElement>(null);
  const close = () => {
    const here = document.activeElement;
    // No form on the page: its late answer has no keyboard to hand back.
    const ours = !!form.current && (!here || here === document.body || form.current.contains(here));
    onClose();
    if (ours) opener()?.focus();
  };
  const save = (e: FormEvent) => {
    e.preventDefault();
    const next = typed.trim();
    if (!next || next === title) { close(); return; }
    void once(async () => {
      try {
        const { changeId, note } = await onRename(goalId, next);
        close();
        const text = simple ? note.plain : note.tech;
        if (changeId) offerUndo(text, () => onUndo(changeId));
        else toast(text);
      } catch (x) {
        tellRefusal(x);
      }
    });
  };
  return (
    <form ref={form} className="flex basis-full flex-wrap items-end gap-3" onSubmit={save}>
      <div className="min-w-0 flex-1 basis-60">
        <Field label="New name">
          {(c) => <input {...c} ref={inputRef} type="text" value={typed} onChange={(e) => setTyped(e.target.value)} />}
        </Field>
      </div>
      <Button type="submit" {...offWhile(busy, savingId)}>Save</Button>
      <Button type="button" onClick={close}>Cancel</Button>
      {busy && <Saving id={savingId} />}
    </form>
  );
}
