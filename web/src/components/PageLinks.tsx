// Large links to the pages behind a page, each with one plain line under its name.
// UX: few choices at a time (Hick's Law) and related things on a page of their own (chunking, Miller's Law).
import { Link } from 'react-router-dom';
import { cx } from '../lib/ui.ts';

export interface PageLink { to: string; title: string; line: string; warn?: boolean }

export function PageLinks({ label, links }: { label: string; links: PageLink[] }) {
  return (
    <nav aria-label={label}>
      <ul className="space-y-3">
        {links.map((l) => (
          <li key={l.to}>
            <Link to={l.to} className="box block min-h-target p-4 no-underline hover:border-fg">
              <span className="block text-lg font-semibold">{l.title}</span>
              <span className={cx('block', l.warn ? 'text-warn' : 'text-mut')}>{l.line}</span>
            </Link>
          </li>
        ))}
      </ul>
    </nav>
  );
}
