// One project's loop: the Guided / All settings switch and "Who gets what", the rules the lead follows when it assigns
// work. Move and Remove act at once and offer Undo (UX: Flow); a failed call says why and leaves the list as it was.
// Edit and Add a rule wait for their form, so no button for them is drawn here yet.
import { Link, useParams } from 'react-router-dom';
import { LoadState } from '../../components/LoadState.tsx';
import { SetupViewSwitch } from '../../components/SetupViewSwitch.tsx';
import { req } from '../../lib/api.ts';
import { useResource } from '../../lib/resource.ts';
import { toast } from '../../lib/toast.ts';
import { offerUndo, undoChange } from '../../lib/undo.ts';
import { Page } from '../Page.tsx';
import { Rules } from './Rules.tsx';
import type { RuleRow } from './Rules.tsx';

// The server publishes `loops` whenever a rule changes.
const TOPICS = ['loops'] as const;

interface Changed { changeId: string | null; note: { plain: string } }

export function LoopScreen() {
  const { project = '' } = useParams();
  const url = `/api/projects/${encodeURIComponent(project)}/rules`;
  const rules = useResource<{ rules: RuleRow[] }>(url, TOPICS);
  const rows = rules.data?.rules.map(({ id, labelPlain, labelTech }) => ({ id, labelPlain, labelTech }));

  // The server's answer is what is told; Undo is offered only when something changed.
  const changed = async (call: Promise<Changed>) => {
    try {
      const done = await call;
      const changeId = done.changeId;
      if (changeId) offerUndo(done.note.plain, () => undoChange(changeId));
      else toast(done.note.plain);
    } catch (x) {
      toast((x as Error).message, { tone: 'bad' });
    }
  };
  const move = (id: string, place: number) => changed(req<Changed>('POST', `/rules/${encodeURIComponent(id)}/move`, { to: place + 1 }));
  const remove = (id: string) => changed(req<Changed>('DELETE', `/rules/${encodeURIComponent(id)}`));

  return (
    <Page title={`${project} · loop`}>
      <Link to="/now" className="inline-flex min-h-target items-center underline">Back to the app</Link>
      <SetupViewSwitch />
      {(rules.error || !rows) && <LoadState error={rules.error} onRetry={rules.reload} />}
      {rows && <Rules rows={rows} onMove={move} onRemove={remove} />}
    </Page>
  );
}
