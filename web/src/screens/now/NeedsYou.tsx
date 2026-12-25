// "Needs you" on Now: one card for each open question, with its answers as buttons. UX: what needs the owner comes first
// and is counted (Pareto), one filled button per card (Von Restorff), at most three answers before "Show all" (Hick),
// large targets, full width on a phone (Fitts). No confirmation dialogs: whoever mounts this offers Undo.
// A question that takes a typed answer (`takesAnswer`) has its field on the card (Law of Proximity: the answer stands
// beside its question). The `retry` button and Enter send the trimmed text with their choice, no other button does. Over
// the limit nothing is cut off and neither sends. An engineer's own question and a finished change sent back need words:
// with an empty field, or one with only spaces, the button and Enter send nothing, the keyboard goes to the field and a
// line there says what to write, until something is typed. The button stays pressable, so a press explains itself. Any
// other card sends the choice alone when empty (Postel's Law): trying again without a hint is a real answer. What was
// typed is held here by question id, so it outlives a re-read, another E-ink page, a refusal and an Undo, and is also
// kept on this device (`kept-texts.ts`), so it is still there after another screen, project or page load.
// A finished change that waits for an OK (an `approve` choice beside `retry`) asks what should be different. "Merge it"
// leaves the words out, so while the field holds text the `retry` button is the filled one and stands first (Von
// Restorff). Buttons are keyed by label, so the keyboard stays on its button when the order changes.
import { useId, useRef, useState } from 'react';
import type { RefObject } from 'react';
import { elsewhereLine } from '../../../../shared/questions.ts';
import type { OpenQuestion, QuestionKind } from '../../../../shared/questions.ts';
import { HINT_MAX } from '../../../../shared/task-detail.ts';
import { words } from '../../../../shared/words.ts';
import { Button } from '../../components/Button.tsx';
import { Field } from '../../components/Field.tsx';
import { Paged } from '../../components/Paged.tsx';
import { Words } from '../../components/Words.tsx';
import { useMode } from '../../lib/mode.ts';
import { keptTexts, withText } from './kept-texts.ts';

const KIND: Record<QuestionKind, string> = { question: 'Question', out_of_reach: 'Out of reach', limit: 'Usage limit', decision: 'Decision' };
const SHOWN = 3;
const answers = keptTexts('vibmngr-draft-answers');

interface Answers {
  /** A choice was pressed; `choice` is its label, `text` what was typed to go with it (left out when nothing was). */
  onAnswer: (id: string, choice: string, text?: string) => void;
  onDismiss: (id: string) => void;
}

function QuestionCard({ question: q, text, onText, onAnswer, onDismiss }: { question: OpenQuestion; text: string; onText: (text: string) => void } & Answers) {
  const simple = useMode() === 'simple';
  const [all, setAll] = useState(false);
  const heading = useId();
  const input = useRef<HTMLInputElement>(null);
  // Set by a press that had no words to send, on a card that needs them.
  const [missing, setMissing] = useState(false);
  const said = text.trim();
  const left = HINT_MAX - said.length;
  const over = !!q.takesAnswer && left < 0;
  const room = left < 0 ? words('hint_over', { n: -left }) : left < 100 ? words('hint_room', { n: left }) : undefined;
  const retry = q.choices.find((c) => c.action === 'retry');
  // Set on the card of a finished change that takes words: the choice that sends them there.
  const sendBack = q.takesAnswer && q.choices.some((c) => c.action === 'approve') ? retry : undefined;
  const ownQuestion = q.choices[0]?.label === 'I answered it';
  const needsWords = !!q.takesAnswer && (!!sendBack || ownQuestion);
  const gap = missing ? words('answer_no_words', { cause: sendBack ? 'send_back' : 'answer' }) : undefined;
  // The `retry` button and Enter in the field both come here.
  const sendAnswer = (choice: string) => {
    if (over) return;
    if (needsWords && !said) {
      setMissing(true);
      input.current?.focus();
      return;
    }
    if (q.takesAnswer && said) onAnswer(q.id, choice, said);
    else onAnswer(q.id, choice);
  };
  // The suggested answer first, but the send-back answer once something is typed for it; "Dismiss" last, unless one of
  // the answers already does that.
  const rank = (c: OpenQuestion['choices'][number]) => (said && c === sendBack ? 2 : c.primary ? 1 : 0);
  const buttons: { label: string; press: () => void; off?: boolean }[] = [...q.choices].sort((a, b) => rank(b) - rank(a))
    .map((c) => (c.action === 'retry'
      ? { label: c.label, press: () => sendAnswer(c.label), off: over }
      : { label: c.label, press: () => onAnswer(q.id, c.label) }));
  if (q.canDismiss && !q.choices.some((c) => c.action === 'dismiss')) buttons.push({ label: 'Dismiss', press: () => onDismiss(q.id) });
  return (
    <article aria-labelledby={heading} data-state="needs" className="box space-y-2 p-3 [overflow-wrap:anywhere]">
      <h3 id={heading} className="text-sm text-mut">
        {KIND[q.kind]}{q.project && ` · ${q.project}`}{!simple && q.taskId && <span className="mono"> · {q.taskId}</span>}
      </h3>
      {q.taskTitle && <p className="font-medium">{q.taskTitle}</p>}
      <Words t={q.body} />
      {q.blocks && <p className="text-sm text-mut">{q.blocks}</p>}
      {q.takesAnswer && (
        // One text box in a form of its own, so Enter submits it. No maxLength: nothing is cut off.
        <form onSubmit={(e) => { e.preventDefault(); if (retry) sendAnswer(retry.label); }}>
          <Field label={sendBack ? 'What should be different' : ownQuestion ? 'Your answer' : 'What to try next'}
            hint={room ? (simple ? room.plain : room.tech)
              : sendBack ? `Sent with "${sendBack.label}". The next engineer reads this.` : 'The next engineer reads this.'}
            error={gap && (simple ? gap.plain : gap.tech)}>
            {(c) => <input {...c} ref={input} type="text" value={text} onChange={(e) => { if (e.target.value.trim()) setMissing(false); onText(e.target.value); }} />}
          </Field>
        </form>
      )}
      <div className="flex flex-wrap gap-2">
        {(all ? buttons : buttons.slice(0, SHOWN)).map((b, i) => (
          <Button key={b.label} variant={i === 0 ? 'filled' : 'plain'} className="max-[47.5rem]:w-full" disabled={b.off} onClick={b.press}>{b.label}</Button>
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
  // By question id. Kept after sending: a refused answer, or one taken back with Undo, is still there.
  const [typed, setTyped] = useState(answers.read);
  const keep = (id: string, text: string) => {
    const next = withText(typed, id, text);
    setTyped(next);
    answers.write(next);
  };
  return (
    <section aria-labelledby={heading} data-pick="the Needs you list" className="min-w-0 space-y-2 [&_nav]:flex-wrap">
      <h2 id={heading} ref={headingRef} tabIndex={-1} className="text-lg">Needs you <span className="figures">({questions.length})</span></h2>
      {questions.length === 0
        ? <p className="text-mut">Nothing needs you.</p>
        : (
          <Paged items={questions} pageSize={SHOWN} label="Needs you" keyOf={(q) => q.id}>
            {(q) => (
              <QuestionCard question={q} onAnswer={onAnswer} onDismiss={onDismiss}
                text={typed.get(q.id) ?? ''} onText={(text) => keep(q.id, text)} />
            )}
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
