// "Needs you" on Now: one card for each open question, with its answers as buttons. UX: what needs the owner comes first
// and is counted (Pareto), one filled button per card (Von Restorff), at most three answers before "Show all" (Hick),
// large targets, full width on a phone (Fitts). No confirmation dialogs: whoever mounts this offers Undo.
import { useId, useState } from 'react';
import type { RefObject } from 'react';
import { elsewhereLine } from '../../../../shared/questions.ts';
import type { OpenQuestion, QuestionKind } from '../../../../shared/questions.ts';
import { Button } from '../../components/Button.tsx';
import { Paged } from '../../components/Paged.tsx';
import { Words } from '../../components/Words.tsx';
import { useMode } from '../../lib/mode.ts';

const KIND: Record<QuestionKind, string> = { question: 'Question', out_of_reach: 'Out of reach', limit: 'Usage limit', decision: 'Decision' };
const SHOWN = 3;

interface Answers {
  /** A choice was pressed; `choice` is its label. */
  onAnswer: (id: string, choice: string) => void;
  onDismiss: (id: string) => void;
}

function QuestionCard({ question: q, onAnswer, onDismiss }: { question: OpenQuestion } & Answers) {
  const simple = useMode() === 'simple';
  const [all, setAll] = useState(false);
  const heading = useId();
  // The suggested answer first; "Dismiss" last, unless one of the answers already does that.
  const buttons = [...q.choices].sort((a, b) => Number(!!b.primary) - Number(!!a.primary))
    .map((c) => ({ label: c.label, press: () => onAnswer(q.id, c.label) }));
  if (q.canDismiss && !q.choices.some((c) => c.action === 'dismiss')) buttons.push({ label: 'Dismiss', press: () => onDismiss(q.id) });
  return (
    <article aria-labelledby={heading} data-state="needs" className="box space-y-2 p-3 [overflow-wrap:anywhere]">
      <h3 id={heading} className="text-sm text-mut">
        {KIND[q.kind]}{q.project && ` · ${q.project}`}{!simple && q.taskId && <span className="mono"> · {q.taskId}</span>}
      </h3>
      {q.taskTitle && <p className="font-medium">{q.taskTitle}</p>}
      <Words t={q.body} />
      {q.blocks && <p className="text-sm text-mut">{q.blocks}</p>}
      <div className="flex flex-wrap gap-2">
        {(all ? buttons : buttons.slice(0, SHOWN)).map((b, i) => (
          <Button key={i} variant={i === 0 ? 'filled' : 'plain'} className="max-[47.5rem]:w-full" onClick={b.press}>{b.label}</Button>
        ))}
        {!all && buttons.length > SHOWN && <Button variant="quiet" onClick={() => setAll(true)}>Show all</Button>}
      </div>
    </article>
  );
}

/**
 * `hidden` is how many questions of other projects are left out of `questions`; `onShowAll` draws the button that shows
 * them, beside the line that says so. `headingRef` is for moving the keyboard to the heading, which is not a tab stop.
 */
export function NeedsYou({ questions, hidden = 0, onShowAll, headingRef, onAnswer, onDismiss }: {
  questions: readonly OpenQuestion[]; hidden?: number; onShowAll?: () => void; headingRef?: RefObject<HTMLHeadingElement | null>;
} & Answers) {
  const heading = useId();
  const elsewhere = elsewhereLine(hidden);
  return (
    <section aria-labelledby={heading} data-pick="the Needs you list" className="min-w-0 space-y-2 [&_nav]:flex-wrap">
      <h2 id={heading} ref={headingRef} tabIndex={-1} className="text-lg">Needs you <span className="figures">({questions.length})</span></h2>
      {questions.length === 0
        ? <p className="text-mut">Nothing needs you.</p>
        : (
          <Paged items={questions} pageSize={SHOWN} label="Needs you">
            {(q) => <QuestionCard key={q.id} question={q} onAnswer={onAnswer} onDismiss={onDismiss} />}
          </Paged>
        )}
      {elsewhere && (
        <div className="flex flex-wrap items-center gap-x-2">
          <p className="text-mut">{elsewhere}</p>
          {onShowAll && <Button variant="quiet" onClick={onShowAll}>Show all projects</Button>}
        </div>
      )}
    </section>
  );
}
