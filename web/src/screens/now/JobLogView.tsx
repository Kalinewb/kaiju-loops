// The end of what the machine sent of an attempt's log, under a card's actions. UX: visibility of system status (it says
// whether the attempt is still running and whether only the end is shown) and an error that says what to do (Try again).
// Pressing "Open the log" again mounts a fresh view, which reads again: no polling. In Simple mode the raw text comes one
// press deeper (UX: no logs until "Show technical detail"; Cognitive Load), and is not drawn at all until then.
import { useCallback, useEffect, useState } from 'react';
import type { JobLog } from '../../../../shared/job-log.ts';
import { Button } from '../../components/Button.tsx';
import { req } from '../../lib/api.ts';
import { useMode } from '../../lib/mode.ts';

type Read = { state: 'loading' } | { state: 'error'; message: string } | { state: 'ok'; log: JobLog };

export function JobLogView({ jobId, onClose }: { jobId: string; onClose: () => void }) {
  const [read, setRead] = useState<Read>({ state: 'loading' });
  const [tries, setTries] = useState(0);
  const simple = useMode() === 'simple';
  const [shown, setShown] = useState(false);
  const again = useCallback(() => { setRead({ state: 'loading' }); setTries((n) => n + 1); }, []);
  useEffect(() => {
    let current = true;
    req<JobLog>('GET', `/jobs/${encodeURIComponent(jobId)}/log`).then(
      (log) => { if (current) setRead({ state: 'ok', log }); },
      (x: Error) => { if (current) setRead({ state: 'error', message: x.message }); },
    );
    return () => { current = false; };
  }, [jobId, tries]);

  return (
    <section aria-label="The log" className="space-y-2">
      {read.state === 'loading' && <p className="text-mut" role="status">Reading the log…</p>}
      {read.state === 'error' && (
        <div className="space-y-2">
          <p className="text-bad" role="alert">{read.message}</p>
          <Button onClick={again}>Try again</Button>
        </div>
      )}
      {read.state === 'ok' && (
        <div className="space-y-2">
          {read.log.text === '' ? (
            <p>{read.log.done ? 'There is no log to show. Logs are removed 30 days after the work is finished, and some attempts never send one.' : 'Nothing has been sent from the machine yet.'}</p>
          ) : (
            <>
              {simple && <Button aria-expanded={shown} onClick={() => setShown(!shown)}>{shown ? 'Hide technical detail' : 'Show technical detail'}</Button>}
              {(!simple || shown) && (
                <>
                  {read.log.from > 0 && <p className="text-mut">Only the end of the log is shown.</p>}
                  <pre tabIndex={0} aria-label="Log text" className="mono max-h-80 overflow-auto whitespace-pre-wrap rounded-ui border border-line bg-sunk p-2 text-sm [overflow-wrap:anywhere]">{read.log.text}</pre>
                </>
              )}
            </>
          )}
          {!read.log.done && <p className="text-mut">The attempt is still running: press Open the log again to read more.</p>}
        </div>
      )}
      <Button onClick={onClose}>Close</Button>
    </section>
  );
}
