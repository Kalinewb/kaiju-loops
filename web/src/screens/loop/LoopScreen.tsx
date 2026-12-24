// One project's loop: the Guided / All settings switch and "Who gets what", the rules the lead follows when it assigns
// work. Move and Remove act at once and offer Undo (UX: Flow); a failed call says why and leaves the list as it was.
// Add a person, Add a rule and Edit each open a form under their list (never a dialog); a save is one recorded change.
import type { LoopsAnswer } from '../../../../shared/loops.ts';
import type { SettingsChange, Choices } from '../../../../shared/setup-schema.ts';
import { Fragment, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { LoadState } from '../../components/LoadState.tsx';
import { SampleNote } from '../../components/SampleNote.tsx';
import { SetupViewSwitch } from '../../components/SetupViewSwitch.tsx';
import { bothWords, recorded, req } from '../../lib/api.ts';
import { useResource } from '../../lib/resource.ts';
import { tellRefusal } from '../../lib/tell.ts';
import { toast } from '../../lib/toast.ts';
import { offerUndo, undoChange } from '../../lib/undo.ts';
import { Page } from '../Page.tsx';
import { AddPerson } from './AddPerson.tsx';
import { Approvals } from './Approvals.tsx';
import { Checks } from './Checks.tsx';
import { Areas } from './Areas.tsx';
import type { AreaEdit, AreaRow } from './Areas.tsx';
import { LoopSettings } from './LoopSettings.tsx';
import { MyPresets } from './MyPresets.tsx';
import { People } from './People.tsx';
import type { PersonRow } from './People.tsx';
import { ProjectDetails } from './ProjectDetails.tsx';
import { ProjectLoops } from './ProjectLoops.tsx';
import { RuleForm, RuleFormGone, RuleFormUnread } from './RuleForm.tsx';
import type { RuleBody, RuleFull } from './RuleForm.tsx';
import { Rules } from './Rules.tsx';
import type { RuleRow } from './Rules.tsx';
import { StageRisk } from './StageRisk.tsx';

// The server publishes `loops` whenever a rule changes.
const TOPICS = ['loops'] as const;

interface Changed { changeId: string | null; note: { plain: string } }

export function LoopScreen() {
  const { project = '' } = useParams();
  // The page is titled with the project's name, never its id: just "Loop" until the name is known.
  const loops = useResource<LoopsAnswer>('/api/loops', TOPICS);
  const entry = loops.data?.loops.find((l) => l.project_id === project);
  const name = entry?.name;
  const url = `/api/projects/${encodeURIComponent(project)}/rules`;
  const rules = useResource<{ rules: (RuleRow & RuleFull)[] }>(url, TOPICS);
  // null: no form; 'new': adding; otherwise the id of the rule being edited. It belongs to the project it was asked on.
  const [open, setOpen] = useState<{ project: string; form: string | null }>({ project, form: null });
  if (open.project !== project) setOpen({ project, form: null });
  const form = open.project === project ? open.form : null;
  const setForm = (next: string | null) => setOpen({ project, form: next });
  // 'Choose a machine' was pressed and the project's details have still to answer it. It too belongs to its project.
  const [asking, setAsking] = useState<string | null>(null);
  if (asking !== null && asking !== project) setAsking(null);
  const noMachine = entry?.setup_state === 'ready' && entry.machine === null;
  const rows = rules.data?.rules.map(({ id, labelPlain, labelTech }) => ({ id, labelPlain, labelTech }));

  const people = useResource<{ people: PersonRow[]; choices?: Choices }>(`/api/projects/${encodeURIComponent(project)}/people`, TOPICS);

  const areas = useResource<{ areas: AreaRow[] }>(`/api/projects/${encodeURIComponent(project)}/areas`, TOPICS);

  // A person's change: the server's words are shown when it refuses, and Undo is offered only when something was recorded.
  const change = async (id: string, what: SettingsChange): Promise<boolean> => {
    const person = people.data?.people.find((p) => p.id === id);
    const name = person?.name ?? 'This person';
    try {
      const { reply, changeId } = await recorded<{ modelId?: string | null }>('PATCH', `/people/${encodeURIComponent(id)}`, what);
      // Another AI provider can take the exact model with it (server/routes/people.ts): say so, since only Advanced mode shows it.
      const cleared = 'provider_id' in what && !('model_id' in what) && !!person?.modelId && reply?.modelId === null;
      const text = 'working' in what ? (what.working ? `${name} is working.` : `${name} is resting. Nothing is lost.`)
        : cleared ? `Changed ${name}. The exact model was cleared, because it belongs to the other AI provider.` : `Changed ${name}.`;
      if (changeId) offerUndo(text, () => undoChange(changeId));
      else toast('Nothing was changed.');
      return true;
    } catch (x) {
      tellRefusal(x);
      return false;
    }
  };

  // Adding records one change, so Undo removes the person again; a refusal keeps the form and says why.
  const add = async (values: SettingsChange): Promise<boolean> => {
    try {
      const { reply, changeId } = await recorded<{ name?: string }>('POST', `/projects/${encodeURIComponent(project)}/people`, values);
      const text = `Added ${reply?.name ?? String(values.name ?? 'the person')}.`;
      if (changeId) offerUndo(text, () => undoChange(changeId));
      else toast(text);
      return true;
    } catch (x) {
      tellRefusal(x);
      return false;
    }
  };

  // The server's answer is what is told; Undo is offered only when something changed.
  const changed = async (call: Promise<Changed>) => {
    try {
      const done = await call;
      const changeId = done.changeId;
      if (changeId) offerUndo(done.note.plain, () => undoChange(changeId));
      else toast(done.note.plain);
    } catch (x) {
      tellRefusal(x);
    }
  };
  const move = (id: string, place: number) => changed(req<Changed>('POST', `/rules/${encodeURIComponent(id)}/move`, { to: place + 1 }));
  const remove = (id: string) => changed(req<Changed>('DELETE', `/rules/${encodeURIComponent(id)}`));

  const removeArea = (id: string) => changed(req<Changed>('DELETE', `/areas/${encodeURIComponent(id)}`));
  // Adding says what the server said; a refusal keeps the form and its text.
  const addArea = async (name: string, globs: string[]): Promise<boolean> => {
    try {
      const done = await req<Changed>('POST', `/projects/${encodeURIComponent(project)}/areas`, { name, globs });
      const changeId = done.changeId;
      if (changeId) offerUndo(done.note.plain, () => undoChange(changeId));
      else toast(done.note.plain);
      return true;
    } catch (x) {
      tellRefusal(x);
      return false;
    }
  };

  const changeArea = async (id: string, edit: AreaEdit): Promise<boolean> => {
    try {
      const done = await req<Changed>('PATCH', `/areas/${encodeURIComponent(id)}`, edit);
      const changeId = done.changeId;
      if (changeId) offerUndo(done.note.plain, () => undoChange(changeId));
      else toast(done.note.plain);
      return true;
    } catch (x) {
      tellRefusal(x);
      return false;
    }
  };

  // A save posts or patches; the server's note is told, and a refusal comes back in both wordings for the form to show.
  const saveRule = async (id: string | null, body: RuleBody): Promise<ReturnType<typeof bothWords> | null> => {
    try {
      const done = await (id === null
        ? req<Changed>('POST', `/projects/${encodeURIComponent(project)}/rules`, body)
        : req<Changed>('PATCH', `/rules/${encodeURIComponent(id)}`, body));
      const changeId = done.changeId;
      if (changeId) offerUndo(done.note.plain, () => undoChange(changeId));
      else toast(done.note.plain);
      rules.reload();
      return null;
    } catch (x) {
      return bothWords(x);
    }
  };
  const editing = form && form !== 'new' ? rules.data?.rules.find((r) => r.id === form) : undefined;
  const asked = rows !== undefined && (form === 'new' || editing !== undefined);
  // The rule asked for was removed, here or elsewhere. An Undo brings it, and its form, back.
  const gone = rows !== undefined && form !== null && form !== 'new' && editing === undefined;
  // While it is being read again it counts as loading, so "Try again" is seen to do something.
  const unread = (r: { error: string | null; refreshing: boolean; reload: () => void }) => ({ failed: r.error !== null && !r.refreshing, retry: r.reload });

  return (
    <Page title={name ? `${name} · loop` : 'Loop'}>
      <SampleNote project={project} />
      <Link to="/now" className="inline-flex min-h-target items-center underline">Back to the app</Link>
      {/* Another project starts all of this afresh: no typed text, open form or save in progress goes with it. */}
      <Fragment key={project}>
        <ProjectLoops project={project} ready={entry && entry.setup_state === 'ready'} startNote={entry?.start_note} onChooseMachine={noMachine ? () => setAsking(project) : undefined} />
        <p className="text-mut">The sections below are for the Build loop. Some, like approvals and the project&apos;s details, count for every loop.</p>
        <SetupViewSwitch />
        <LoopSettings project={project} />
        <MyPresets project={project} />
        <StageRisk project={project} />
        {(rules.error || !rows) && <LoadState what="the rules" error={rules.error} problem={rules.problem} onRetry={rules.reload} />}
        {rows && <Rules rows={rows} onMove={move} onRemove={remove} onAdd={() => setForm('new')} onEdit={setForm} />}
        {gone && <RuleFormGone onClose={() => setForm(null)} />}
        {asked && !people.data && <RuleFormUnread editing={editing !== undefined} people={unread(people)} onClose={() => setForm(null)} />}
        {asked && people.data && (
          <RuleForm key={form} rule={editing} people={people.data.people} areas={areas.data ? areas.data.areas.map((a) => a.name) : unread(areas)}
            onSave={(body) => saveRule(editing?.id ?? null, body)} onClose={() => setForm(null)} />
        )}
        <Approvals project={project} />
        <Checks project={project} />
        {(areas.error || !areas.data) && <LoadState what="the sensitive areas" error={areas.error} problem={areas.problem} onRetry={areas.reload} />}
        {areas.data && <Areas rows={areas.data.areas} onRemove={removeArea} onAdd={addArea} onChange={changeArea} />}
        {(people.error || !people.data) && <LoadState what="the people" error={people.error} problem={people.problem} onRetry={people.reload} />}
        {people.data && <People rows={people.data.people} choices={people.data.choices} onChange={change} />}
        {people.data && <AddPerson choices={people.data.choices} onAdd={add} />}
        <ProjectDetails project={project} asked={asking === project} onAnswered={() => setAsking(null)} />
      </Fragment>
    </Page>
  );
}
