// "Guided": one step at a time, with Back, Next and "Step n of m". It edits the same settings as the page, with the
// same controls and the same checks (fields.tsx), and each step is saved as it is filled in, so it can be left and
// resumed. UX: one question first; progress towards an end is shown; one filled button.
import { useEffect, useRef, useState } from 'react';
import { SETUP } from '../../../shared/setup-schema.ts';
import { Button } from '../components/Button.tsx';
import { cx } from '../lib/ui.ts';
import { FieldList, useSettings } from './fields.tsx';
import type { SettingsProps } from './fields.tsx';

export function Wizard({ onDone, ...props }: SettingsProps & { onDone: () => void }) {
  const settings = useSettings(props);
  const { steps, fields } = SETUP[props.kind];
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

  const next = () => {
    if (!settings.complete(own)) return;
    if (last) onDone();
    else go(at + 1);
  };

  return (
    <form noValidate className="box space-y-4 p-4" onSubmit={(e) => { e.preventDefault(); next(); }}>
      <div className="space-y-2">
        <p className="figures text-sm text-mut">Step {at + 1} of {shownSteps.length}</p>
        <div aria-hidden="true" className="flex gap-1">
          {shownSteps.map((s, i) => <span key={s.id} className={cx('h-1 flex-1', i <= at ? 'bg-acc' : 'border border-line')} />)}
        </div>
        <h2 ref={heading} tabIndex={-1} className="text-lg">{step.title}</h2>
      </div>
      {/* Keyed by step, so "More settings" opened on one step is not open on the next. */}
      <div key={step.id} className="space-y-4">
        <FieldList fields={own} all={fields} settings={settings} />
      </div>
      <div className="flex justify-between gap-3">
        <Button disabled={at === 0} onClick={() => { settings.flush(own); go(at - 1); }}>Back</Button>
        <Button type="submit" variant="filled">{last ? 'Finish' : 'Next'}</Button>
      </div>
    </form>
  );
}
