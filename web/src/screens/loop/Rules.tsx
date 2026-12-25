// "Who gets what" on the Loop page: the rules the lead follows when it assigns work, first match wins. It is given its
// rows and reports what was pressed; it fetches nothing. UX: order matters, so each row can move up and down by button
// (keyboard order, no dragging); Remove acts at once and the caller offers Undo, never a dialog.
import { useId } from 'react';
import type { Words as Wording } from '../../../../shared/api.ts';
import { Button } from '../../components/Button.tsx';
import { Said } from '../../components/Words.tsx';
import { useMode } from '../../lib/mode.ts';

export interface RuleRow { id: string; labelPlain: string; labelTech: string; note?: Wording }

export const RULES_FALLBACK = 'Everything else → the next free engineer';

export function Rules({ rows, onEdit, onRemove, onAdd, onMove }: {
  rows: RuleRow[];
  /** Edit and Add need a form; a button is drawn only when its handler is given, so none does nothing. */
  onEdit?: (id: string) => void;
  onRemove: (id: string) => void;
  onAdd?: () => void;
  onMove: (id: string, to: number) => void;
}) {
  const heading = useId();
  const advanced = useMode() === 'advanced';
  // Simple mode names no model.
  const fallback = advanced ? `${RULES_FALLBACK} on Sonnet` : RULES_FALLBACK;
  return (
    <section aria-labelledby={heading} className="space-y-3">
      <h2 id={heading} className="text-lg">Who gets what</h2>
      <p className="text-mut">Rules the lead follows when it assigns work. First match wins.</p>
      {rows.length === 0
        ? <p>{fallback}</p>
        : (
          <ol className="space-y-2">
            {rows.map((row, i) => (
              <li key={row.id} className="box flex flex-wrap items-center gap-2 p-3">
                <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
                  <span id={`${heading}-${row.id}`}>{row.labelPlain}</span>
                  {advanced && <span className="mono ml-2 text-sm text-mut">{row.labelTech}</span>}
                  {row.note && <span className="block text-sm text-mut"><Said tech={row.note.tech} plain={row.note.plain} about={`${heading}-${row.id}`} /></span>}
                </span>
                <Button onClick={() => onMove(row.id, i - 1)} disabled={i === 0} aria-label={`Move up: ${row.labelPlain}`}>Move up</Button>
                <Button onClick={() => onMove(row.id, i + 1)} disabled={i === rows.length - 1} aria-label={`Move down: ${row.labelPlain}`}>Move down</Button>
                {onEdit && <Button onClick={() => onEdit(row.id)} aria-label={`Edit: ${row.labelPlain}`}>Edit</Button>}
                <Button variant="danger" onClick={() => onRemove(row.id)} aria-label={`Remove: ${row.labelPlain}`}>Remove</Button>
              </li>
            ))}
          </ol>
        )}
      {rows.length > 0 && <p className="text-mut">{fallback}</p>}
      {onAdd && <Button onClick={() => onAdd()}>Add a rule</Button>}
    </section>
  );
}
