// The questions already answered in "What do you want to build?" (StartTalk.tsx), each with its answer and "Change". The
// answers depend on each other, so an early one is often only seen to be wrong in the summary (UX: Jakob's Law, a list to
// check with a way back at each line). What a person or a model wrote is drawn as text only.
import { useEffect, useId, useRef, useState } from 'react';
import type { RefObject } from 'react';
import { DECIDE_FOR_ME } from '../../../../shared/start-talk.ts';
import type { Answered, SentAnswer } from '../../../../shared/start-talk.ts';
import { Button } from '../../components/Button.tsx';
import { Field } from '../../components/Field.tsx';
import { Said } from '../../components/Words.tsx';
import type { Words as Wording } from '../../../../shared/api.ts';

export const BOX = 'w-full min-h-target rounded-ui border border-field bg-panel px-3 py-2';

/** What a question's field holds. What was typed stays while the choice is left to the app, for when that is switched off. */
export interface Reply { text: string; decide: boolean }

/** A field's content as it is sent. */
export const toSend = ({ text, decide }: Reply): SentAnswer => (decide ? { decide: true } : text);

/** Why a button cannot be pressed, beside it and read out with it. */
export function Reasoned({ why, onPress, children }: { why: string | null; onPress: () => void; children: string }) {
  const id = useId();
  return (
    <div className="flex flex-wrap items-center gap-3">
      <Button disabled={why !== null} aria-describedby={why ? id : undefined} onClick={onPress}>{children}</Button>
      {why && <span id={id} className="text-sm text-mut">{why}</span>}
    </div>
  );
}

/** Why a change was refused. `fresh` until its line has been given the keyboard. */
export interface Refused { why: Wording; fresh: boolean; unanswered?: boolean }

/**
 * The reason beside what it is about (UX: Law of Proximity). A new one takes the keyboard. One drawn again in another place,
 * because its question has gone, takes it only when nothing else has it.
 */
export function Refusal({ refused }: { refused: Refused }) {
  const line = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    const at = document.activeElement;
    if (refused.fresh || !at || at === document.body || !at.isConnected) line.current?.focus();
    refused.fresh = false;
  }, [refused]);
  return <p ref={line} role="alert" tabIndex={-1} className="w-full text-bad [overflow-wrap:anywhere]"><Said {...refused.why} /></p>;
}

/** A question with a box for its answer and the choice to leave it to the app. */
export function ReplyField({ question, value: { text, decide }, onChange, box }: {
  question: string; value: Reply; onChange: (to: Reply) => void; box?: RefObject<HTMLTextAreaElement | null>;
}) {
  return (
    <div className="space-y-1">
      <Field label={question} hint={decide ? 'The app will choose, and the summary will say what it chose.' : undefined}>
        {/* Typing is an answer, so it switches the choice off. */}
        {(c) => <textarea {...c} ref={box} rows={2} className={BOX} value={decide ? '' : text} onChange={(e) => onChange({ text: e.target.value, decide: false })} />}
      </Field>
      <Button aria-label={`${DECIDE_FOR_ME}: ${question}`} aria-pressed={decide} className={decide ? 'underline decoration-2 underline-offset-8' : undefined}
        onClick={() => onChange({ text, decide: !decide })}>{DECIDE_FOR_ME}</Button>
    </div>
  );
}

/** Sends a new answer to one question. `taken` is called once the server has it, not when it was refused. */
type Send = (question: string, answer: SentAnswer, taken: () => void) => void;

function AnswerLine({ was, busy, thinking, waitId, buttonRef, onSend, refused, onKeep }: {
  was: Answered; busy: boolean; thinking: boolean; waitId: string; buttonRef?: RefObject<HTMLButtonElement | null>; onSend: Send;
  refused?: Refused; onKeep: (question: string) => void;
}) {
  const { question, answer, decide = false } = was;
  // What is being typed instead of the old answer; null while the line only shows it.
  const [edit, setEdit] = useState<Reply | null>(null);
  const box = useRef<HTMLTextAreaElement>(null);
  const own = useRef<HTMLButtonElement>(null);
  const button = buttonRef ?? own;
  // The keyboard goes into the box when it opens, and back to "Change" when the person closes it.
  const [moved, setMoved] = useState<{ to: 'box' | 'button' } | null>(null);
  useEffect(() => { if (moved) (moved.to === 'box' ? box : button).current?.focus(); }, [moved]);

  if (!edit) {
    return (
      <li className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1 [overflow-wrap:anywhere]">
          <p className="font-medium">{question}</p>
          <p className="whitespace-pre-wrap">{decide ? 'You left this to the app.' : answer}</p>
        </div>
        <Button ref={button} aria-label={`Change: ${question}`} disabled={thinking} aria-describedby={thinking ? waitId : undefined}
          onClick={() => { setEdit({ text: decide ? '' : answer, decide }); setMoved({ to: 'box' }); }}>Change</Button>
        {refused && <Refusal refused={refused} />}
      </li>
    );
  }
  const same = edit.decide ? decide : !decide && edit.text.trim() === answer;
  const why = busy ? 'Sending…'
    : thinking ? 'Wait for the reply first.'
      : !edit.decide && !edit.text.trim() ? 'Type an answer first.'
        : same ? 'Change the answer first.'
          : null;
  return (
    <li className="space-y-3">
      <ReplyField question={question} value={edit} onChange={setEdit} box={box} />
      <p className="text-sm text-mut">Your other answers are kept, and the app asks or sums up again. What you already used in the project stays until you use a new summary.</p>
      <div className="flex flex-wrap items-center gap-3">
        <Reasoned why={why} onPress={() => onSend(question, toSend(edit), () => setEdit(null))}>Send the change</Reasoned>
        <Button variant="quiet" onClick={() => { onKeep(question); setEdit(null); setMoved({ to: 'button' }); }}>Keep the old answer</Button>
      </div>
      {refused && <Refusal refused={refused} />}
    </li>
  );
}

/** `buttonRef` is given the "Change" button of the question `focusOn`. `refused` holds refused changes by their question. */
export function StartAnswers({ answered, busy, thinking, focusOn, buttonRef, onSend, refused, onKeep }: {
  answered: Answered[]; busy: boolean; thinking: boolean; focusOn: string | null; buttonRef: RefObject<HTMLButtonElement | null>; onSend: Send;
  refused: Record<string, Refused>; onKeep: (question: string) => void;
}) {
  const id = useId();
  const waitId = `${id}-wait`;
  return (
    <div className="space-y-3">
      <h3 id={id} className="font-medium">Your answers so far</h3>
      {thinking && <p id={waitId} className="text-sm text-mut">Wait for the reply before you change an answer.</p>}
      <ul aria-labelledby={id} className="space-y-3">
        {answered.map((was) => (
          <AnswerLine key={was.question} was={was} busy={busy} thinking={thinking} waitId={waitId} onSend={onSend}
            refused={refused[was.question]} onKeep={onKeep}
            buttonRef={was.question === focusOn ? buttonRef : undefined} />
        ))}
      </ul>
    </div>
  );
}
