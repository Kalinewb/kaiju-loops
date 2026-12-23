// Plan: "Rename" on a goal. One labelled input that starts with the current title, then Save and Cancel (neither is filled:
// the screen keeps its one filled button). A blank or unchanged title sends nothing and closes the form. The change is made
// at once and offers Undo (no confirmation); a refusal keeps the form open with what was typed and shows the server's words.
import { useState } from 'react';
import type { FormEvent } from 'react';
import type { Changed } from '../../../../shared/plan.ts';
import { Button } from '../../components/Button.tsx';
import { Field } from '../../components/Field.tsx';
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
}

export function RenameGoal({ goalId, title, onRename, onUndo, onClose }: RenameGoalProps) {
  const simple = useMode() === 'simple';
  const [busy, once] = useOnce();
  const [typed, setTyped] = useState(title);
  const save = (e: FormEvent) => {
    e.preventDefault();
    const next = typed.trim();
    if (!next || next === title) { onClose(); return; }
    void once(async () => {
      try {
        const { changeId, note } = await onRename(goalId, next);
        onClose();
        const text = simple ? note.plain : note.tech;
        if (changeId) offerUndo(text, () => onUndo(changeId));
        else toast(text);
      } catch (x) {
        tellRefusal(x);
      }
    });
  };
  return (
    <form className="flex basis-full flex-wrap items-end gap-3" onSubmit={save}>
      <div className="min-w-0 flex-1 basis-60">
        <Field label="New name">
          {(c) => <input {...c} type="text" value={typed} onChange={(e) => setTyped(e.target.value)} />}
        </Field>
      </div>
      <Button type="submit" disabled={busy}>Save</Button>
      <Button type="button" onClick={onClose}>Cancel</Button>
    </form>
  );
}
