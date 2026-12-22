// The top bar, exactly as designed. Left: wordmark, project, the four places. Right: "+ Idea" (the only filled button),
// "Feedback" and "View: Dark · Simple". Under 760 px the places move to the bottom bar (PhoneNav) and Idea becomes round.
import { useLayoutEffect, useRef } from 'react';
import { Link, NavLink } from 'react-router-dom';
import { Button } from '../components/Button.tsx';
import { APPEARANCE_LABEL, useAppearance } from '../lib/appearance.ts';
import { MODE_LABEL, useMode } from '../lib/mode.ts';
import { useNarrow } from '../lib/narrow.ts';
import { ALL_PROJECTS, useProjectChoices, useScope } from '../lib/scope.ts';
import { TABS } from './router.tsx';
import { LoopPills } from './LoopPills.tsx';
import { TopMeters } from './TopMeters.tsx';

export type PanelName = 'idea' | 'feedback' | 'view';

/** The class of a place in the navigation: the chosen one has a 2 px ink underline and a heavier weight (never colour alone). */
export const tabClass = 'flex min-h-target items-center border-b-2 border-transparent px-3 font-medium text-mut hover:text-fg aria-[current=page]:border-acc aria-[current=page]:font-bold aria-[current=page]:text-fg';

/** The project select: "All projects", then every project by name. A stored choice that is gone, or a list that cannot be read, shows "All projects". */
function ProjectSelect() {
  const { projects } = useProjectChoices();
  const [chosen, setScope] = useScope();
  const value = projects.some((p) => p.id === chosen) ? chosen : ALL_PROJECTS;
  return (
    <select aria-label="Project" className="w-auto max-w-48" value={value} onChange={(e) => setScope(e.target.value)}>
      <option value={ALL_PROJECTS}>All projects</option>
      {projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
    </select>
  );
}

export function TopBar({ open, onToggle }: { open: PanelName | null; onToggle: (p: PanelName) => void }) {
  const narrow = useNarrow();
  const [appearance] = useAppearance();
  const mode = useMode();
  const bar = useRef<HTMLElement>(null);
  // Panels open under the bar, so they need to know how tall it is (it wraps on narrow screens).
  useLayoutEffect(() => {
    const el = bar.current; const root = document.documentElement;
    if (!el || !root?.style) return;
    const set = () => root.style.setProperty('--topbar-h', `${el.offsetHeight || 56}px`);
    set();
    if (typeof ResizeObserver === 'undefined') return;
    const watch = new ResizeObserver(set); watch.observe(el);
    return () => watch.disconnect();
  }, []);
  const toggle = (p: PanelName) => ({ 'aria-haspopup': 'dialog' as const, 'aria-expanded': open === p, onClick: () => onToggle(p) });
  return (
    <header ref={bar} data-pick="the top bar" className="sticky top-0 z-50 border-b border-line bg-bg">
      <a href="#main" className="sr-only focus:not-sr-only focus:absolute focus:left-2 focus:top-2 focus:z-50 focus:rounded-ui focus:bg-panel focus:p-3">Skip to the page</a>
      <div className="mx-auto flex max-w-[90rem] flex-wrap items-center gap-x-4 gap-y-1 px-4 py-1">
        <Link to="/now" className="flex min-h-target items-center text-xl font-bold no-underline">VibMngr</Link>
        <ProjectSelect />
        {!narrow && (
          <nav aria-label="Main" data-nav="top" className="flex">
            {TABS.map((t) => <NavLink key={t.to} to={t.to} className={tabClass}>{t.label}</NavLink>)}
          </nav>
        )}
        <TopMeters />
        <LoopPills />
        <div className="ml-auto flex items-center gap-2">
          {!narrow && <Button variant="filled" {...toggle('idea')}>+ Idea</Button>}
          <Button variant="plain" {...toggle('feedback')}>Feedback</Button>
          <Button variant="plain" {...toggle('view')}>View: {APPEARANCE_LABEL[appearance]} · {MODE_LABEL[mode]}</Button>
        </div>
      </div>
    </header>
  );
}
