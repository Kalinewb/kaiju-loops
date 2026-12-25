// What waits for the owner's OK in one project: three plain choices that save at once and offer Undo. It reads its own
// answer and sends the whole new list on each change. UX: Hick's law (three choices); Visibility of system status (the
// line says what happens when nothing is chosen); every target is 44 px (Fitts's law). Undo takes its turn among the
// saves, so it and a later tick cannot overtake each other (forgiving Undo; Doherty threshold).
import { useId } from 'react';
import { APPROVAL_KINDS } from '../../../../shared/approvals.ts';
import type { ApprovalKind } from '../../../../shared/approvals.ts';
import { LoadState } from '../../components/LoadState.tsx';
import { recorded } from '../../lib/api.ts';
import { useResource } from '../../lib/resource.ts';
import { useSaveQueue } from '../../lib/save-queue.ts';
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
  // A refusal shows the stored list again, even when a later tick is on its way.
  const list = useSaveQueue(`approvals:${project}`, chosen, answer.reload, 'show_stored', answer.onNextGoodRead);
  if (!chosen) return <LoadState what="the approvals" error={answer.error} problem={answer.problem} onRetry={answer.reload} />;

  // While a save runs (or its answer is not yet read again) the boxes show the newest list, so a tick shows at once and a
  // saved one stays.
  const shown = list.value ?? chosen;

  const withBox = (base: ApprovalKind[], kind: ApprovalKind, on: boolean) => APPROVAL_KINDS.filter((k) => (k === kind ? on : base.includes(k)));

  // Undo of one tick is a save too: it shows that box as `was` at once and waits for the saves made before it. The message
  // that offers it tells a refusal, so the queue does not.
  const takeBack = (changeId: string, kind: ApprovalKind, was: boolean) => new Promise<void>((done, failed) => list.save(
    (base) => withBox(base, kind, was),
    async () => { await undoChange(changeId); done(); },
    failed,
  ));

  // Each save sends the whole list.
  const change = (kind: ApprovalKind, on: boolean) => list.save(
    (base) => withBox(base, kind, on),
    async (approvals) => {
      const { changeId } = await recorded('PATCH', path, { approvals }, 'action_no_answer');
      if (changeId) offerUndo('Changed what waits for your OK.', () => takeBack(changeId, kind, !on));
      else toast('Nothing was changed.');
    },
  );

  return (
    <>
      {answer.error && <LoadState what="the approvals" error={answer.error} problem={answer.problem} onRetry={answer.reload} />}
      <section aria-labelledby={heading} className="box space-y-3 p-4">
        <h2 id={heading} className="text-lg font-semibold">What waits for your OK</h2>
        <p className="text-sm text-mut">A change that waits is in Needs you until you say "Merge it".</p>
        <div className="space-y-1">
          {APPROVAL_KINDS.map((kind) => (
            <label key={kind} className="flex min-h-target items-center gap-3">
              <input type="checkbox" className="size-5" checked={shown.includes(kind)} onChange={(e) => change(kind, e.target.checked)} />
              <span>{LABELS[kind]}</span>
            </label>
          ))}
        </div>
        {list.saving && <p role="status" className="text-sm text-mut">Saving…</p>}
        {shown.length === 0 && <p className="text-sm text-mut">Nothing waits for you. Changes merge on their own after their tests and review.</p>}
      </section>
    </>
  );
}
