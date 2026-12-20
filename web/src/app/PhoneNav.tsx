// The phone's layout (UX: Jakob's Law, a phone has a bottom bar; Fitts's Law, the main action is at thumb reach): the four
// places in a bar at the bottom, and "+ Idea" as a round 56 px button above it at the right, labelled "Idea".
import { NavLink } from 'react-router-dom';
import { TABS } from './router.tsx';
import { tabClass } from './TopBar.tsx';

export function PhoneNav({ ideaOpen, onIdea }: { ideaOpen: boolean; onIdea: () => void }) {
  return (
    <>
      <button type="button" data-variant="filled" aria-haspopup="dialog" aria-expanded={ideaOpen} onClick={onIdea}
        className="fixed bottom-[calc(var(--spacing-bar)+1rem)] right-4 z-30 flex size-fab items-center justify-center rounded-round border border-acc bg-acc text-base font-bold text-accfg">
        Idea
      </button>
      <nav aria-label="Main" data-nav="bottom" className="fixed inset-x-0 bottom-0 z-30 grid h-bar grid-cols-4 border-t border-line bg-bg">
        {TABS.map((t) => <NavLink key={t.to} to={t.to} className={`${tabClass} justify-center border-b-0 border-t-2 px-1 text-sm`}>{t.label}</NavLink>)}
      </nav>
    </>
  );
}
