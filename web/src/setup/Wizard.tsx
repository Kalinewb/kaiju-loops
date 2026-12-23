// "Guided": one step at a time, with Back, Next and "Step n of m". It edits the same settings as the page, with the
// same controls and the same checks (fields.tsx), and each step is saved as it is filled in, so it can be left and
// resumed. Next and Finish wait for the saves on their way, and stay when one failed. UX: one question first; progress
// towards an end is shown; one filled button; a wait says what it is (Doherty Threshold); the end is true (Peak-End Rule).
// A screen may name the form, word the last button and the wait, leave fields out and draw something above the first
// step's fields.
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { SETUP } from '../../../shared/setup-schema.ts';
import { Button } from '../components/Button.tsx';
import { cx } from '../lib/ui.ts';
import { FieldList, useSettings } from './fields.tsx';
import type { Settings, SettingsProps } from './fields.tsx';

/** Where a press of Next or Finish has got to: nothing pressed, waiting for an answer, all saved, or a save failed. */
type Press = 'none' | 'waiting' | 'saved' | 'refused';

interface WizardProps extends SettingsProps {
  onDone: () => unknown;
  /** The form's accessible name. */
  label?: string;
  /** The words of the last button. */
  finishLabel?: string;
  /** Keys of fields the screen offers some other way, so no step asks for them. */
  omit?: readonly string[];
  /** Drawn above the fields of the first step. It is given the settings, to apply what is still being typed. */
  top?: (settings: Settings) => ReactNode;
  /** The words of a wait, when it is not a save that is waited for. */
  waitWords?: string;
  /** True while what the last button asks for is on its way, also when an earlier form asked: that button is off. */
  sending?: boolean;
}

export function Wizard({ onDone, label, finishLabel = 'Finish', omit = [], top, waitWords = 'Saving…', sending = false, ...props }: WizardProps) {
  const settings = useSettings(props);
  const { steps } = SETUP[props.kind];
  const fields = SETUP[props.kind].fields.filter((f) => !omit.includes(f.key));
  // A step whose every field is out of the picture is not counted.
  const shownSteps = steps.filter((s) => fields.some((f) => f.step === s.id && settings.shown(f)));
  const [index, setIndex] = useState(0);
  const at = Math.min(index, shownSteps.length - 1);
  const step = shownSteps[at];
  const own = fields.filter((f) => f.step === step.id);
  const last = at === shownSteps.length - 1;

  // The keyboard and screen readers start at the new step's heading, not where the old button was.
  const heading = useRef<HTMLHeadingElement>(null);
  const moved = useRef(false);
  useEffect(() => { if (moved.current) heading.current?.focus(); }, [at]);
  const go = (to: number) => { moved.current = true; setIndex(to); };

  const [press, setPress] = useState<Press>('none');
  // Refs, not state: a second press, or a change, can arrive before the next draw.
  const busy = useRef(false);
  const overtaken = useRef(false);
  const waitFor = (answer: Promise<unknown>, then: () => Press) => {
    busy.current = true;
    setPress('waiting');
    void answer.finally(() => {
      const end = then();
      busy.current = end === 'saved'; // still to be acted on, below
      setPress(end);
    });
  };

  const advance = () => {
    if (!last) { go(at + 1); return; }
    // Finishing may take a while too, and must not be asked for twice.
    const finishing = onDone();
    if (finishing instanceof Promise) waitFor(finishing, () => 'none');
  };

  const next = () => {
    if (busy.current || (last && sending)) return;
    overtaken.current = false;
    const complete = settings.complete(own);
    const pending = settings.pending();
    if (complete && pending) { waitFor(pending, () => (settings.allSaved() ? 'saved' : 'refused')); return; }
    const saved = settings.allSaved();
    setPress(saved ? 'none' : 'refused');
    if (complete && saved) advance();
  };

  // The answer is acted on after the draw that brings it, so the step, the values and onDone are the newest ones, and a
  // wizard that is gone by then does nothing.
  useLayoutEffect(() => {
    if (press !== 'saved') return;
    busy.current = false;
    setPress('none');
    if (!overtaken.current) advance();
  }, [press]);

  /** The person did something else: an earlier press no longer moves them on, and what it said is out of date. */
  const overtake = () => {
    overtaken.current = true;
    if (press === 'refused') setPress('none');
  };
  // Only what the person does in a field counts. The same calls made inside Next must not wipe what Next is about to say.
  const byHand: Settings = {
    ...settings,
    type: (field, raw) => { overtake(); settings.type(field, raw); },
    choose: (field, raw) => { overtake(); return settings.choose(field, raw); },
    commit: (field) => { if (settings.typing(field)) overtake(); return settings.commit(field); },
  };
  const waiting = press === 'waiting' || press === 'saved';

  return (
    <form noValidate className="box space-y-4 p-4" aria-label={label} onSubmit={(e) => { e.preventDefault(); next(); }}>
      <div className="space-y-2">
        <p className="figures text-sm text-mut">Step {at + 1} of {shownSteps.length}</p>
        <div aria-hidden="true" className="flex gap-1">
          {shownSteps.map((s, i) => <span key={s.id} className={cx('h-1 flex-1', i <= at ? 'bg-acc' : 'border border-line')} />)}
        </div>
        <h2 ref={heading} tabIndex={-1} className="text-lg">{step.title}</h2>
      </div>
      {/* Keyed by step, so "More settings" opened on one step is not open on the next. */}
      <div key={step.id} className="space-y-4">
        {at === 0 && top?.(byHand)}
        <FieldList fields={own} settings={byHand} />
      </div>
      {press === 'refused' && (
        <p role="alert" className="text-sm text-bad">That could not be saved. Check the connection, make the change again and press {last ? finishLabel : 'Next'}.</p>
      )}
      <div className="flex justify-between gap-3">
        <Button disabled={at === 0 || waiting} onClick={() => { overtake(); settings.flush(own); go(at - 1); }}>Back</Button>
        <p role="status" className="self-center text-sm text-mut">{(waiting || sending) && waitWords}</p>
        <Button type="submit" variant="filled" disabled={waiting || (last && sending)}>{last ? finishLabel : 'Next'}</Button>
      </div>
    </form>
  );
}
