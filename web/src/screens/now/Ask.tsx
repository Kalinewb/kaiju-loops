// The Ask box on Now, under "Needs you": one plain button, "Why is it waiting?", and its answer under it. UX: Mental Model
// (every wait has a cause, and the answer names it), Hick's Law (one choice until there are more), Cognitive Load (five
// titles, then "and N more"). A plain panel, not a chat: no bubbles, no history. Asked only when pressed; while open it
// is read on the topics that change it, so it stays true. A failed read shows its reason here and touches nothing else.
import { useId, useRef, useState } from 'react';
import type { Words } from '../../../../shared/api.ts';
import type { AskAnswer, AskGroup } from '../../../../shared/ask.ts';
import { Button } from '../../components/Button.tsx';
import { LoadState } from '../../components/LoadState.tsx';
import { Paged } from '../../components/Paged.tsx';
import { useAppearance } from '../../lib/appearance.ts';
import { useMode } from '../../lib/mode.ts';
import { useResource } from '../../lib/resource.ts';

const TOPICS = ['tasks', 'loops', 'events'] as const;
/** Titles shown before "and N more", and the titles on a page in E-ink. */
const SHOWN = 5;

function Wording({ t }: { t: Words }) {
  return useMode() === 'simple' ? <>{t.plain}</> : <span className="mono">{t.tech}</span>;
}

function Group({ group: g }: { group: AskGroup }) {
  const simple = useMode() === 'simple';
  const eink = useAppearance()[0] === 'eink';
  // Elsewhere five titles are shown; in E-ink every listed title is, in pages.
  const titles = eink ? g.tasks : g.tasks.slice(0, SHOWN);
  const more = g.taskCount - titles.length;
  return (
    <li className="space-y-1">
      <p className="font-medium">
        <span className="figures">{g.count} {g.count === 1 ? 'task' : 'tasks'}</span>: <Wording t={g.text} />
      </p>
      <p className="text-sm text-mut">{g.projectName ?? 'All projects'}</p>
      <Paged items={titles} pageSize={SHOWN} label={`Tasks: ${g.text.plain}`}>
        {(x) => <span className="block">{!simple && <span className="mono">{x.id} · </span>}{x.title}</span>}
      </Paged>
      {more > 0 && <p className="text-sm text-mut">and {more} more</p>}
    </li>
  );
}

function Answer({ answer }: { answer: AskAnswer }) {
  return (
    <div role="status" className="box space-y-3 p-3 [overflow-wrap:anywhere]">
      <p className="font-medium"><Wording t={answer.lead} /></p>
      {answer.groups.length > 0 && <ul aria-label="Reasons" className="space-y-3">{answer.groups.map((g, i) => <Group key={i} group={g} />)}</ul>}
    </div>
  );
}

export function Ask({ since }: { since: number }) {
  const heading = useId();
  const [open, setOpen] = useState(false);
  const opener = useRef<HTMLButtonElement>(null);
  const { data, error, reload } = useResource<AskAnswer>(open ? `/api/ask?q=waiting&since=${since}` : null, TOPICS);
  // The button that opened the answer is still there, so the keyboard goes back to it.
  const close = () => { setOpen(false); opener.current?.focus(); };
  return (
    <section aria-labelledby={heading} data-pick="the Ask box" className="min-w-0 space-y-2">
      <h2 id={heading} className="text-lg">Ask</h2>
      <Button ref={opener} aria-expanded={open} onClick={() => setOpen(true)}>Why is it waiting?</Button>
      {open && (
        <div className="space-y-2">
          {/* When only the latest read failed, what was read before stays on screen under the reason. */}
          {(error || !data) && <LoadState error={error} onRetry={reload} />}
          {data && <Answer answer={data} />}
          <Button variant="quiet" onClick={close}>Close</Button>
        </div>
      )}
    </section>
  );
}
