// The last step of "Add a project": starts the new project's loop, offers Undo, and goes to Now. When the server's answer
// says nothing will work yet (the computer is away, a sample), the message gives that reason instead.
// A refusal (for example no machine chosen) is shown in the server's words, both wordings when they differ, and the button
// can be pressed again. A start that gets no answer within the time limit ends the same way.
import { useEffect, useRef, useState } from 'react';
import { Button } from '../../components/Button.tsx';
import { Words } from '../../components/Words.tsx';
import type { Words as Wording } from '../../../../shared/api.ts';
import type { LoopEntry } from '../../../../shared/loops.ts';
import { bothWords, recorded, rereadIfUnanswered } from '../../lib/api.ts';
import { loopSaid } from '../../lib/loop-said.ts';
import { toast } from '../../lib/toast.ts';
import { offerUndo, undoChange } from '../../lib/undo.ts';
import { useOnce } from '../../lib/ui.ts';

export function StartStep({ projectId, name, note, onStarted }: { projectId: string; name: string; note?: Wording; onStarted: () => void }) {
  const [busy, once] = useOnce();
  const [error, setError] = useState<ReturnType<typeof bothWords> | null>(null);
  // The button that brought the person here is gone, so the step takes the keyboard's place; a counter makes a repeat refusal count.
  const [refusals, setRefusals] = useState(0);
  const heading = useRef<HTMLHeadingElement>(null);
  const alertLine = useRef<HTMLParagraphElement>(null);
  useEffect(() => { heading.current?.focus(); }, []);
  useEffect(() => { if (refusals > 0) alertLine.current?.focus(); }, [refusals]);
  const start = () => once(async () => {
    setError(null);
    try {
      const { reply, changeId } = await recorded<Partial<LoopEntry> | null>('POST', `/loops/${encodeURIComponent(projectId)}/start`, {}, 'action_no_answer');
      // An answer may hold no reason; then the usual sentence stands.
      const said = loopSaid(name, reply?.reason ? { reason: reply.reason } : undefined, `${name} is running.`);
      if (changeId) offerUndo(said, () => undoChange(changeId));
      else toast(said);
      onStarted();
    } catch (x) {
      rereadIfUnanswered(x); // it may have started
      setError(bothWords(x));
      setRefusals((n) => n + 1);
    }
  });
  return (
    <section aria-labelledby="start-step" className="space-y-3">
      <h2 id="start-step" ref={heading} tabIndex={-1} className="text-lg">Start</h2>
      <p>The first task starts within a few minutes. You will see it on Now.</p>
      {error && <p role="alert" ref={alertLine} tabIndex={-1} className="text-bad">{error.tech === error.plain ? error.plain : <Words t={error} />}</p>}
      {note && <p className="text-mut"><Words t={note} /></p>}
      <Button variant="filled" disabled={busy} onClick={start}>Start the loop</Button>
    </section>
  );
}
