// "Guided": one step at a time, with Back, Next and "Step n of m". It edits the same settings as the page, with the
// same controls and the same checks (fields.tsx), and each step is saved as it is filled in, so it can be left and
// resumed. Next and Finish wait for the saves on their way, and stay when one failed, saying why: the reason onChange
// answered, in both wordings, or else to check the connection. Text that was not saved stays in its box, and the next
// press of Next or Finish sends it again. The last button goes back to an earlier step that still holds such text, or
// typed text that fails its check, and finishes nothing. With a `store`, the step is kept there, so the next wizard given
// it opens where this one was. A caller that keeps no store can hand it a `place`, which holds the step alone, to the
// same end. UX: one question first; progress towards an end is shown; one filled button; a wait says what it is (Doherty
// Threshold); the place reached is kept (Zeigarnik effect); the end is true (Peak-End Rule).
// A screen may name the form, word the last button and the wait, leave fields out and draw something above the first
// step's fields.
import { useEffect, useLayoutEffect, useReducer, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { SETUP } from '../../../shared/setup-schema.ts';
import { words } from '../../../shared/words.ts';
import { Button } from '../components/Button.tsx';
import { Refusal } from '../components/Refusal.tsx';
import { useMode } from '../lib/mode.ts';
import { cx } from '../lib/ui.ts';
import { FieldList, useSettings } from './fields.tsx';
import type { SaveRefusal, Settings, SettingsProps, SettingsStore } from './fields.tsx';

/** Where a press of Next or Finish has got to: nothing pressed, waiting for an answer, all saved, or a save failed. */
type Press = 'none' | 'waiting' | 'saved' | 'refused';

export type { SaveRefusal };

/** Where the guided view is, for a caller that keeps that and nothing else of the form. */
export type StepPlace = Pick<SettingsStore, 'step'>;

interface WizardProps extends SettingsProps {
  /** Called when the wizard says why a save failed, so the screen need not say it a second time. */
  onTold?: () => void;
  onDone: () => unknown;
  /** Where the step is kept when there is no `store`: the next wizard given it opens on that step. */
  place?: StepPlace;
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

export function Wizard({ onDone, label, finishLabel = 'Finish', omit = [], top, waitWords = 'Saving…', sending = false, onTold, place: held, ...props }: WizardProps) {
  const settings = useSettings(props);
  const simple = useMode() === 'simple';
  // Without a store or a place the step lasts as long as this wizard. With a store, the failures it already holds were
  // reported by the form that was left, so they do not hold Next back. Text that was not saved keeps its mark.
  const [ownPlace] = useState(() => { props.store?.failed.clear(); return { step: null as string | null }; });
  const place: StepPlace = props.store ?? held ?? ownPlace;
  const [, redraw] = useReducer((n: number) => n + 1, 0);
  const [reason, setReason] = useState<SaveRefusal | null>(null);
  const { steps } = SETUP[props.kind];
  const fields = SETUP[props.kind].fields.filter((f) => !omit.includes(f.key));
  // A step whose every field is out of the picture is not counted.
  const shownSteps = steps.filter((s) => fields.some((f) => f.step === s.id && settings.shown(f)));
  let at = shownSteps.findIndex((s) => s.id === place.step);
  if (at < 0) {
    // The step is no longer shown: the nearest one before it. With no step yet, the first.
    const was = steps.findIndex((s) => s.id === place.step);
    at = Math.max(0, shownSteps.filter((s) => steps.indexOf(s) < was).length - 1);
  }
  const step = shownSteps[at];
  place.step = step.id; // so a step that comes back does not pull the person along
  const own = fields.filter((f) => f.step === step.id);
  const last = at === shownSteps.length - 1;

  // The keyboard and screen readers start at the new step's heading, not where the old button was.
  const heading = useRef<HTMLHeadingElement>(null);
  const moved = useRef(false);
  useEffect(() => { if (moved.current) heading.current?.focus(); }, [step.id]);
  const go = (to: number) => { moved.current = true; place.step = shownSteps[to].id; redraw(); };

  const [press, setPress] = useState<Press>('none');
  // Refs, not state: a second press, or a change, can arrive before the next draw.
  const busy = useRef(false);
  const overtaken = useRef(false);
  // A wizard that is gone leaves what failed in the store, for the form that shows it next.
  const gone = useRef(false);
  useEffect(() => { gone.current = false; return () => { gone.current = true; }; }, []);
  const waitFor = (answer: Promise<unknown>, then: () => Press) => {
    busy.current = true;
    setPress('waiting');
    void answer.finally(() => {
      if (gone.current) return;
      const end = then();
      busy.current = end === 'saved'; // still to be acted on, below
      setPress(end);
    });
  };

  /** Asks whether every save went through, and keeps the reason of one that did not. */
  const allSaved = () => {
    const why = settings.why();
    const saved = settings.allSaved();
    setReason(saved ? null : why);
    return saved;
  };
  useEffect(() => { if (press === 'refused') onTold?.(); }, [press, reason]);

  /**
   * On the last step: applies what is still typed in the earlier steps, and goes to the first of them that holds text
   * which failed its check (its field says why) or is marked as not saved (the line says why). False when none does.
   */
  const backToUnsaved = () => {
    if (!last) return false;
    const of = (id: string) => fields.filter((f) => f.step === id && settings.shown(f));
    settings.flush(shownSteps.slice(0, at).flatMap((s) => of(s.id)));
    const left = (f: (typeof fields)[number]) => settings.typing(f) || settings.unsaved(f);
    const to = shownSteps.findIndex((s, i) => i < at && of(s.id).some(left));
    if (to < 0) return false;
    settings.flush(own); // what is typed here is sent, as with Back
    settings.allSaved(); // what failed is marked at its field, and told now
    const unsaved = of(shownSteps[to].id).filter(settings.unsaved);
    setReason(settings.whyUnsaved(unsaved));
    setPress(unsaved.length ? 'refused' : 'none');
    go(to);
    return true;
  };

  const advance = () => {
    if (!last) { go(at + 1); return; }
    if (backToUnsaved()) return;
    // Finishing may take a while too, and must not be asked for twice.
    const finishing = onDone();
    if (finishing instanceof Promise) waitFor(finishing, () => 'none');
  };

  const next = () => {
    if (busy.current || (last && sending)) return;
    overtaken.current = false;
    if (backToUnsaved()) return;
    const complete = settings.complete(own);
    const pending = settings.pending();
    if (complete && pending) {
      waitFor(pending, () => {
        if (allSaved()) return 'saved';
        if (!overtaken.current) backToUnsaved(); // an earlier step's text may have failed during the wait
        return 'refused';
      });
      return;
    }
    const saved = allSaved();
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
    // Enter also presses Next here, and Next sends again what was not saved: sent from here too, it would go twice.
    enter: (field) => byHand.commit(field),
  };
  const waiting = press === 'waiting' || press === 'saved';
  // Text that was not saved is still in its box, so only a choice, which went back, has to be made again.
  const notSaved = words('setup_not_saved', { again: !own.some((f) => settings.shown(f) && settings.unsaved(f)), button: last ? finishLabel : 'Next' });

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
      {press === 'refused' && !reason && (
        <p role="alert" className="text-sm text-bad">{simple ? notSaved.plain : notSaved.tech}</p>
      )}
      <Refusal words={press === 'refused' ? reason : null} />
      <div className="flex justify-between gap-3">
        <Button disabled={at === 0 || waiting} onClick={() => { overtake(); settings.flush(own); go(at - 1); }}>Back</Button>
        <p role="status" className="self-center text-sm text-mut">{(waiting || sending) && waitWords}</p>
        {/* The box is not left by pressing here: a save refused before the press ends would be sent a second time by it. */}
        <Button type="submit" variant="filled" disabled={waiting || (last && sending)} onMouseDown={(e) => e.preventDefault()}>{last ? finishLabel : 'Next'}</Button>
      </div>
    </form>
  );
}
