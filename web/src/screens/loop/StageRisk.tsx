// How careful the loop is, on the Loop page: the project's stage as three choices and what each one means. Choosing one
// saves at once and offers Undo. Every cell is worked out from shared/risk.ts, so the table cannot say something the
// engine does not do. The design also has a "Deploy" row; it is left out because nothing deploys yet, so it would not
// be true. UX: Hick's Law (three choices); Law of Common Region (the choices and their meaning share one box).
import { useId, useRef, useState } from 'react';
import { STAGES, rulesFor } from '../../../../shared/risk.ts';
import type { Rules, Stage } from '../../../../shared/risk.ts';
import { SETUP } from '../../../../shared/setup-schema.ts';
import { LoadState } from '../../components/LoadState.tsx';
import { SelectCard } from '../../components/SelectCard.tsx';
import { recorded } from '../../lib/api.ts';
import { useNarrow } from '../../lib/narrow.ts';
import { useResource } from '../../lib/resource.ts';
import { toast } from '../../lib/toast.ts';
import { cx } from '../../lib/ui.ts';
import { offerUndo, undoChange } from '../../lib/undo.ts';

// The same question, names and help lines as the setup page.
const FIELD = SETUP.project.fields.find((f) => f.key === 'stage')!;
const OPTIONS = FIELD.options!;

const TESTS: Record<Rules['tests'], string> = { own: "the change's own", own_and_affected: 'its own and what it touches', full: 'the whole suite' };
const REVIEW: Record<Rules['review'] | 'ai_stronger', string> = { none: 'none', ai: 'AI reviewer', ai_stronger: 'AI reviewer, a stronger one for high risk' };
// The owner's OK is a choice of its own on this page, so it reads the same for every stage.
const MERGE: Record<Rules['merge'], string> = { automatic: 'automatic, unless it waits for your OK' };
const FAILS: Record<Rules['mainLineFails'], string> = { keep_going: 'keep going', stop_and_repair: 'stop the line, repair first', stop_and_undo: 'stop, undo the change' };
const SIZE: Record<Rules['maxSize'], string> = { any: 'any', M: 'medium', S: 'small' };

function review(stage: Stage): string {
  const low = rulesFor(stage, 'low');
  const stronger = low.review === 'ai' && low.reviewTier === 'standard' && rulesFor(stage, 'high').reviewTier === 'strong';
  return REVIEW[stronger ? 'ai_stronger' : low.review];
}

const ROWS: readonly [string, (stage: Stage) => string][] = [
  ['Tests for each change', (s) => TESTS[rulesFor(s, 'low').tests]],
  ['Review', review],
  ['Merge', (s) => MERGE[rulesFor(s, 'low').merge]],
  ['When the main line fails', (s) => FAILS[rulesFor(s, 'low').mainLineFails]],
  ['Size of a change', (s) => SIZE[rulesFor(s, 'low').maxSize]],
];

interface Projects { projects: { id: string; values: { stage: string } }[] }

export function StageRisk({ project }: { project: string }) {
  const heading = useId();
  const name = useId();
  const narrow = useNarrow();
  const answer = useResource<Projects>('/api/projects', ['loops']);
  const stored = answer.data?.projects.find((p) => p.id === project)?.values.stage as Stage | undefined;
  // The newest choice sent and not yet read back, so it shows at once. Saves go one after another, so the last one wins.
  const newest = useRef<Stage | null>(null);
  const pending = useRef(0);
  // Refs do not draw again: this count is what makes the cards follow a save.
  const [, setSaves] = useState(0);
  const queue = useRef<Promise<void>>(Promise.resolve());
  if (pending.current === 0 && !answer.refreshing) newest.current = null;

  if (!answer.data) return <LoadState what="the stage" error={answer.error} problem={answer.problem} onRetry={answer.reload} />;
  if (!stored) return null;
  const chosen = newest.current ?? stored;

  const choose = (stage: Stage) => {
    newest.current = stage;
    pending.current++;
    setSaves(pending.current);
    queue.current = queue.current.then(async () => {
      try {
        const { changeId } = await recorded('PATCH', `/projects/${encodeURIComponent(project)}`, { stage });
        if (changeId) offerUndo('Changed how careful the loop is.', () => undoChange(changeId));
        else toast('Nothing was changed.');
      } catch (x) {
        // A later choice that is still on its way stays shown.
        if (pending.current === 1) newest.current = null;
        toast((x as Error).message, { tone: 'bad' });
      }
      pending.current--;
      setSaves(pending.current);
      if (pending.current === 0) answer.reload();
    });
  };

  const columns = narrow ? [chosen] : STAGES;
  const title = (stage: Stage) => OPTIONS.find((o) => o.value === stage)!.label;
  const cell = (stage: Stage) => cx('border-t border-line p-2 align-top', stage === chosen && 'border-x-2 border-x-acc');

  return (
    <>
      {answer.error && <LoadState what="the stage" error={answer.error} problem={answer.problem} onRetry={answer.reload} />}
      <section aria-labelledby={heading} className="box space-y-3 p-4">
        <h2 id={heading} className="text-lg font-semibold">Stage and risk</h2>
        <fieldset className="m-0 min-w-0 space-y-2 border-0 p-0">
          <legend className="p-0 font-medium">{FIELD.label}</legend>
          <div className="grid gap-3 wide:grid-cols-3">
            {OPTIONS.map((o) => (
              <SelectCard key={o.value} name={name} value={String(o.value)} checked={chosen === o.value} title={o.label} onSelect={() => choose(o.value as Stage)}>
                {o.help}
              </SelectCard>
            ))}
          </div>
        </fieldset>
        <table className="w-full border-collapse text-left text-sm">
          <caption className="sr-only">What each stage means for a change</caption>
          <thead>
            <tr>
              <td className="p-2" />
              {columns.map((s) => (
                <th key={s} scope="col" className={cx(cell(s), 'font-semibold')}>
                  {title(s)}
                  {s === chosen && <span className="block font-medium text-acc">Selected</span>}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {ROWS.map(([label, words]) => (
              <tr key={label}>
                <th scope="row" className="border-t border-line p-2 align-top font-medium">{label}</th>
                {columns.map((s) => <td key={s} className={cell(s)}>{words(s)}</td>)}
              </tr>
            ))}
          </tbody>
        </table>
      </section>
    </>
  );
}
