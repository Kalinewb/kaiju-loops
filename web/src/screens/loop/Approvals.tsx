// What waits for the owner's OK in one project: three plain choices that save at once and offer Undo. It reads its own
// answer and sends the whole new list on each change. UX: Hick's law (three choices); Visibility of system status (the
// line says what happens when nothing is chosen); every target is 44 px (Fitts's law).
import { useId, useRef, useState } from 'react';
import { APPROVAL_KINDS } from '../../../../shared/approvals.ts';
import type { ApprovalKind } from '../../../../shared/approvals.ts';
import { LoadState } from '../../components/LoadState.tsx';
import { recorded } from '../../lib/api.ts';
import { useResource } from '../../lib/resource.ts';
import { toast } from '../../lib/toast.ts';
import { offerUndo, undoChange } from '../../lib/undo.ts';

const LABELS: Record<ApprovalKind, string> = {
  every_change: 'Every change',
  high_risk: 'High-risk changes',
  sensitive_area: 'Changes in a sensitive area',
};

export function Approvals({ project }: { project: string }) {
  const heading = useId();
  const path = `/projects/${encodeURIComponent(project)}/approvals`;
  const answer = useResource<{ approvals: ApprovalKind[] }>(`/api${path}`, ['loops']);
  const chosen = answer.data?.approvals;
  // The newest list: the stored answer plus every tick already sent and not yet refused. A ref, so a second tick before
  // the first save comes back is built on the first. Saves go one after another, so the last one the server gets holds all.
  const newest = useRef<ApprovalKind[] | null>(null);
  const pending = useRef(0);
  // Refs do not draw again: this count is what makes the boxes and the Saving line follow a save.
  const [, setSaves] = useState(0);
  const queue = useRef<Promise<void>>(Promise.resolve());
  // Nothing is being saved and the stored answer has been read again: the stored answer is the truth once more.
  if (pending.current === 0 && !answer.refreshing) newest.current = null;
  if (!chosen) return <LoadState what="the approvals" error={answer.error} problem={answer.problem} onRetry={answer.reload} />;

  // While a save runs (or its answer is not yet read again) the boxes show the newest list, so a tick shows at once.
  const shown = newest.current ?? chosen;
  const saving = newest.current !== null || pending.current > 0;

  // The server's answer is the stored list; a refusal says why and the boxes show the stored value again.
  const change = (kind: ApprovalKind, on: boolean) => {
    const base = newest.current ?? chosen;
    const approvals = APPROVAL_KINDS.filter((k) => (k === kind ? on : base.includes(k)));
    newest.current = approvals;
    pending.current++;
    setSaves(pending.current);
    queue.current = queue.current.then(async () => {
      try {
        const { changeId } = await recorded('PATCH', path, { approvals });
        if (changeId) offerUndo('Changed what waits for your OK.', () => undoChange(changeId));
        else toast('Nothing was changed.');
      } catch (x) {
        newest.current = null;
        toast((x as Error).message, { tone: 'bad' });
      }
      pending.current--;
      setSaves(pending.current);
      if (pending.current === 0) answer.reload();
    });
    return queue.current;
  };

  return (
    <>
      {answer.error && <LoadState what="the approvals" error={answer.error} problem={answer.problem} onRetry={answer.reload} />}
      <section aria-labelledby={heading} className="box space-y-3 p-4">
        <h2 id={heading} className="text-lg font-semibold">What waits for your OK</h2>
        <p className="text-sm text-mut">A change that waits is in Needs you until you say "Merge it".</p>
        <div className="space-y-1">
          {APPROVAL_KINDS.map((kind) => (
            <label key={kind} className="flex min-h-target items-center gap-3">
              <input type="checkbox" className="size-5" checked={shown.includes(kind)} onChange={(e) => void change(kind, e.target.checked)} />
              <span>{LABELS[kind]}</span>
            </label>
          ))}
        </div>
        {saving && <p role="status" className="text-sm text-mut">Saving…</p>}
        {shown.length === 0 && <p className="text-sm text-mut">Nothing waits for you. Changes merge on their own after their tests and review.</p>}
      </section>
    </>
  );
}
