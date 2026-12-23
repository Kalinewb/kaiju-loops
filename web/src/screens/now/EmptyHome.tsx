// The home screen before there is a project: what happens next, and the two ways to start. UX: the first moment is
// designed (Peak-End Rule), two choices only (Hick's law), both large and side by side (Fitts's law), one of them filled.
import { useState } from 'react';
import { Button, LinkButton } from '../../components/Button.tsx';
import { EmptyState } from '../../components/EmptyState.tsx';
import { bothWords, req } from '../../lib/api.ts';
import { useMode } from '../../lib/mode.ts';
import { useOnce } from '../../lib/ui.ts';
import { Refusal } from '../../components/Refusal.tsx';

export function EmptyHome({ onAccepted }: {
  /** The server has accepted the fill: this screen is about to leave the page. */
  onAccepted: () => void;
}) {
  const simple = useMode() === 'simple';
  const [sending, once] = useOnce();
  // After a fill the buttons stay off until the Now answer, read again, takes this screen away.
  const [filled, setFilled] = useState(false);
  const busy = sending || filled;
  const [refusal, setRefusal] = useState<ReturnType<typeof bothWords> | null>(null);

  // A change that succeeds makes every list on screen read again (lib/api.ts), the Now answer among them.
  const fill = () => once(async () => {
    setRefusal(null);
    try {
      await req('POST', '/sample', {});
      setFilled(true);
      onAccepted();
    } catch (x) { setRefusal(bothWords(x)); }
  });

  return (
    <EmptyState title="No project yet." action={(
      <>
        <ol className="max-w-prose list-decimal space-y-1 pl-5 text-mut">
          <li>Add a project.</li>
          <li>A team starts on it.</li>
          <li>What is stuck and what needs you shows here.</li>
        </ol>
        <div className="flex flex-wrap gap-3">
          {/* A link cannot be disabled, so while the sample data is filled it says so and does not follow a press. */}
          <LinkButton variant="filled" to="/setup" aria-disabled={busy || undefined} className={busy ? 'cursor-not-allowed opacity-50' : undefined}
            onClick={(e) => { if (busy) e.preventDefault(); }}>Add a project</LinkButton>
          <Button disabled={busy} onClick={() => void fill()}>{busy ? 'Filling with sample data…' : 'Fill with sample data'}</Button>
        </div>
        <Refusal words={refusal} />
        <p className="max-w-prose text-sm text-mut">
          Sample data is made up, marked as sample, and removed in one step.
          {!simple && <> From a terminal: <code className="mono">node server/cli.ts sample</code></>}
        </p>
      </>
    )} />
  );
}
