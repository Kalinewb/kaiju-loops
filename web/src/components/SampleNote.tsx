// Under a page heading while the page shows made-up projects: says which, so made-up figures never look real. The one
// removal button is on Now. UX: the state of the system is always visible. Plain text, no link.
import type { SampleAnswer } from '../../../shared/sample.ts';
import { useResource } from '../lib/resource.ts';
import { ReadAgain } from './ReadAgain.tsx';

const TOPICS = ['tasks', 'loops'] as const;

/** "A", "A and B", "A, B and C". */
const joined = (names: string[]) => (names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`);

export function SampleNote({ project }: {
  /** The one project the page is about. Left out: the page shows every project. */
  project?: string;
}) {
  const { data, error, reload } = useResource<SampleAnswer>('/api/sample', TOPICS);
  const box = 'box min-w-0 p-3 [overflow-wrap:anywhere]';
  // Only when nothing was ever read: after a later failure what was read before stays.
  if (!data && error) {
    return (
      <div className={`${box} flex flex-wrap items-center justify-between gap-2`}>
        <p>It is not known whether this is sample data, because the check failed.</p>
        <ReadAgain className="max-[47.5rem]:w-full" onRead={reload}>Check again</ReadAgain>
      </div>
    );
  }
  const list = (data?.present && data.list) || [];
  if (project) {
    if (!list.some((p) => p.id === project)) return null;
    return <p className={box}>This project is sample data. It is made up. You can remove it on Now.</p>;
  }
  if (!list.length) return null;
  const one = list.length === 1;
  return <p className={box}>{`${joined(list.map((p) => p.name))} ${one ? 'is sample data. It is' : 'are sample data. They are'} made up. You can remove ${one ? 'it' : 'them'} on Now.`}</p>;
}
