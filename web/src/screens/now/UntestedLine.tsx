// On Now, after the red line: the projects whose full test run on the main line cannot be run. UX: what is wrong stays in
// sight while it is wrong (Von Restorff, Mental Model); a wait and not a failure, since nothing is known to be broken.
import type { RedMain } from '../../../../shared/now-status.ts';
import { StatusLine } from '../../components/StatusLine.tsx';
import { Words } from '../../components/Words.tsx';
import { useMode } from '../../lib/mode.ts';

/** Nothing at all while every full test run works. */
export function UntestedLine({ untested = [] }: { untested?: readonly RedMain[] }) {
  const simple = useMode() === 'simple';
  if (untested.length === 0) return null;
  return (
    <div className="[overflow-wrap:anywhere]">
      <StatusLine state="waiting" why={untested.map((u, i) => <Words key={i} t={u.why} />)}>
        {/* The technical line does not name its project, so Advanced adds it. */}
        {untested.map((u, i) => <span key={i} className="block">{simple ? u.status.plain : <span className="mono">{u.projectName}: {u.status.tech}</span>}</span>)}
      </StatusLine>
    </div>
  );
}
