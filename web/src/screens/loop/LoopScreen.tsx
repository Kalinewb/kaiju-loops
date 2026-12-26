// One project's loop, on five short pages. The project's own page lists its loops, with their Start and Stop, and links
// to the other four: Team ("Who gets what", the people and your own presets), Checks and approvals, Settings, and Lessons.
// UX: few choices at a time (Hick's Law) and related things on a page of their own (chunking, Miller's Law).
// Team: Move and Remove act at once and offer Undo (UX: Flow); a failed call says why and leaves the list as it was.
// Add a person, Add a rule and Edit each open a form under their list (never a dialog); a save is one recorded change.
import type { Words } from '../../../../shared/api.ts';
import type { LoopsAnswer } from '../../../../shared/loops.ts';
import type { SettingsChange, Choices } from '../../../../shared/setup-schema.ts';
import { Fragment, useState } from 'react';
import type { ReactNode } from 'react';
import { Link, useLocation, useNavigate, useParams } from 'react-router-dom';
import { LoadState } from '../../components/LoadState.tsx';
import { PageLinks } from '../../components/PageLinks.tsx';
import { SampleNote } from '../../components/SampleNote.tsx';
import { SetupViewSwitch } from '../../components/SetupViewSwitch.tsx';
import { bothWords, recorded, req, rereadIfUnanswered } from '../../lib/api.ts';
import { useResource } from '../../lib/resource.ts';
import { tellChange, tellRefusal } from '../../lib/tell.ts';
import { Page } from '../Page.tsx';
import { AddPerson } from './AddPerson.tsx';
import type { AddEnd } from './AddPerson.tsx';
import { Approvals } from './Approvals.tsx';
import { Checks } from './Checks.tsx';
import { Areas } from './Areas.tsx';
import type { AreaEdit, AreaRow } from './Areas.tsx';
import { changePerson } from './changePerson.ts';
import { forgetRule, readRule } from './kept-rule.ts';
import { Lessons } from './Lessons.tsx';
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
// The people's read also says who is at work, which tasks and computers change.
const PEOPLE_TOPICS = ['loops', 'tasks', 'machines'] as const;

interface Changed { changeId: string | null; note: { plain: string } }

const PAGES = {
  team: { title: 'Team', line: 'Who gets what work, who is in this loop and your own presets.' },
  checks: { title: 'Checks and approvals', line: 'What waits for your OK, how changes are tested, sensitive areas and how careful the loop is.' },
  settings: { title: 'Settings', line: 'The preset, goal and pace, how setup opens and the project\u2019s details.' },
  lessons: { title: 'Lessons', line: 'What the engineers and the reviewer are told before every task.' },
} as const;

/** What the Settings page is opened with by 'Choose a machine': the keyboard is wanted on the machine field. */
const CHOOSE_MACHINE = { chooseMachine: true } as const;

const projectPage = (project: string) => `/loop/${encodeURIComponent(project)}`;

// The server's answer is what is told; Undo is offered only when something changed. Null: refused, and that was told.
const changed = async (call: Promise<Changed>): Promise<Changed | null> => {
  try {
    const done = await call;
    tellChange(done.changeId ?? undefined, done.note.plain);
    return done;
  } catch (x) {
    tellRefusal(x);
    rereadIfUnanswered(x);
    return null;
  }
};
const send = (method: string, path: string, body?: unknown) => changed(req<Changed>(method, path, body, 'action_no_answer'));

/** The project's entry in the list of loops; undefined until it has been read. */
function useEntry(project: string) {
  const loops = useResource<LoopsAnswer>('/api/loops', TOPICS);
  return loops.data?.loops.find((l) => l.project_id === project);
}

/** One of the four pages behind the project's page: a heading, the way back and its sections. */
function SubPage({ project, page, children }: { project: string; page: keyof typeof PAGES; children: ReactNode }) {
  // The page is titled with the project's name, never its id: just the page's own name until that is known.
  const name = useEntry(project)?.name;
  const { title } = PAGES[page];
  return (
    <Page title={name ? `${name} · ${title.toLowerCase()}` : title}>
      <SampleNote project={project} />
      <Link to={projectPage(project)} className="inline-flex min-h-target items-center underline">Back to the project</Link>
      {/* Another project starts all of this afresh: no typed text, open form or save in progress goes with it. */}
      <Fragment key={project}>{children}</Fragment>
    </Page>
  );
}

export function LoopScreen() {
  const { project = '' } = useParams();
  const entry = useEntry(project);
  // The page is titled with the project's name, never its id: just "Loop" until the name is known.
  const name = entry?.name;
  const navigate = useNavigate();
  const noMachine = entry?.setup_state === 'ready' && entry.machine === null;
  const toMachine = () => { void navigate(`${projectPage(project)}/settings`, { state: CHOOSE_MACHINE }); };

  return (
    <Page title={name ? `${name} · loop` : 'Loop'}>
      <SampleNote project={project} />
      <Link to="/now" className="inline-flex min-h-target items-center underline">Back to the app</Link>
      <Fragment key={project}>
        <ProjectLoops project={project} ready={entry && entry.setup_state === 'ready'} startNote={entry?.start_note} onChooseMachine={noMachine ? toMachine : undefined} />
        <p className="text-mut">The pages below are for the Build loop. Some things on them, like approvals and the project&apos;s details, count for every loop.</p>
        <PageLinks label="More about this project" links={Object.entries(PAGES).map(([path, page]) => ({ ...page, to: `${projectPage(project)}/${path}` }))} />
      </Fragment>
    </Page>
  );
}

export function LoopTeamScreen() {
  const { project = '' } = useParams();
  const url = `/api/projects/${encodeURIComponent(project)}/rules`;
  const rules = useResource<{ rules: (RuleRow & RuleFull)[] }>(url, TOPICS);
  // null: no form; 'new': adding; otherwise the id of the rule being edited. It belongs to the project it was asked on.
  // A project with an unfinished new rule shows it again by itself; the keyboard stays where it is.
  const atFirst = (): { project: string; form: string | null } => ({ project, form: readRule(project) ? 'new' : null });
  const [open, setOpen] = useState(atFirst);
  if (open.project !== project) setOpen(atFirst());
  const form = open.project === project ? open.form : null;
  const setForm = (next: string | null) => setOpen({ project, form: next });
  const rows = rules.data?.rules.map(({ id, labelPlain, labelTech, note }) => ({ id, labelPlain, labelTech, note }));

  const people = useResource<{ people: PersonRow[]; choices?: Choices; load?: Words[] }>(`/api/projects/${encodeURIComponent(project)}/people`, PEOPLE_TOPICS);

  // Only the rule form asks for these here: the sensitive areas are changed under Checks and approvals.
  const areas = useResource<{ areas: AreaRow[] }>(`/api/projects/${encodeURIComponent(project)}/areas`, TOPICS);

  const change = (id: string, what: SettingsChange) => changePerson(people.data?.people.find((p) => p.id === id), id, what);

  // Adding records one change, so Undo removes the person again; a refusal keeps the form and says why.
  const add = async (values: SettingsChange): Promise<AddEnd> => {
    try {
      const { reply, changeId } = await recorded<{ name?: string }>('POST', `/projects/${encodeURIComponent(project)}/people`, values, 'action_no_answer');
      tellChange(changeId, `Added ${reply?.name ?? String(values.name ?? 'the person')}.`);
      return 'added';
    } catch (x) {
      tellRefusal(x);
      return rereadIfUnanswered(x) ? 'unanswered' : 'failed';
    }
  };

  const move = (id: string, place: number) => send('POST', `/rules/${encodeURIComponent(id)}/move`, { to: place + 1 });
  const remove = (id: string) => send('DELETE', `/rules/${encodeURIComponent(id)}`);

  // A save posts or patches; the server's note is told, and a refusal comes back in both wordings for the form to show.
  const saveRule = async (id: string | null, body: RuleBody): Promise<ReturnType<typeof bothWords> | null> => {
    try {
      const done = await (id === null
        ? req<Changed>('POST', `/projects/${encodeURIComponent(project)}/rules`, body, 'action_no_answer')
        : req<Changed>('PATCH', `/rules/${encodeURIComponent(id)}`, body, 'action_no_answer'));
      tellChange(done.changeId ?? undefined, done.note.plain);
      rules.reload();
      return null;
    } catch (x) {
      rereadIfUnanswered(x);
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
    <SubPage project={project} page="team">
      <p className="text-mut">This is the team of the Build loop.</p>
      {(rules.error || !rows) && <LoadState what="the rules" error={rules.error} problem={rules.problem} onRetry={rules.reload} />}
      {rows && <Rules rows={rows} onMove={move} onRemove={remove} onAdd={() => setForm('new')} onEdit={setForm} />}
      {gone && <RuleFormGone onClose={() => setForm(null)} />}
      {asked && !people.data && <RuleFormUnread editing={editing !== undefined} people={unread(people)} onClose={() => { if (form === 'new') forgetRule(project); setForm(null); }} />}
      {asked && people.data && (
        <RuleForm key={form} rule={editing} people={people.data.people} areas={areas.data ? areas.data.areas.map((a) => a.name) : unread(areas)}
          onSave={(body) => saveRule(editing?.id ?? null, body)} onClose={() => setForm(null)} />
      )}
      {(people.error || !people.data) && <LoadState what="the people" error={people.error} problem={people.problem} onRetry={people.reload} />}
      {people.data && <People rows={people.data.people} choices={people.data.choices} load={people.data.load} onChange={change} />}
      {people.data && <AddPerson choices={people.data.choices} onAdd={add} />}
      <MyPresets project={project} />
    </SubPage>
  );
}

export function LoopChecksScreen() {
  const { project = '' } = useParams();
  const areas = useResource<{ areas: AreaRow[] }>(`/api/projects/${encodeURIComponent(project)}/areas`, TOPICS);

  // A removal that recorded nothing removed nothing, so its button is to work again.
  const removeArea = async (id: string) => !!(await send('DELETE', `/areas/${encodeURIComponent(id)}`))?.changeId;
  // Adding and changing say what the server said; a refusal keeps the form and its text.
  const addArea = async (name: string, globs: string[]) => (await send('POST', `/projects/${encodeURIComponent(project)}/areas`, { name, globs })) !== null;
  const changeArea = async (id: string, edit: AreaEdit) => (await send('PATCH', `/areas/${encodeURIComponent(id)}`, edit)) !== null;

  return (
    <SubPage project={project} page="checks">
      <p className="text-mut">These are for the Build loop. Some, like approvals, count for every loop.</p>
      <Approvals project={project} />
      <Checks project={project} />
      {(areas.error || !areas.data) && <LoadState what="the sensitive areas" error={areas.error} problem={areas.problem} onRetry={areas.reload} />}
      {areas.data && <Areas rows={areas.data.areas} onRemove={removeArea} onAdd={addArea} onChange={changeArea} />}
      <StageRisk project={project} />
    </SubPage>
  );
}

export function LoopSettingsScreen() {
  const { project = '' } = useParams();
  const { pathname, state } = useLocation();
  const navigate = useNavigate();
  // 'Choose a machine' was pressed and the project's details have still to answer it. It goes with this visit only.
  const asked = (state as Partial<typeof CHOOSE_MACHINE> | null)?.chooseMachine === true;
  // The project's details read this too, and draw nothing until it has been read: a failure is said here.
  const details = useResource<unknown>('/api/projects', ['loops', 'machines']);
  return (
    <SubPage project={project} page="settings">
      <p className="text-mut">These are for the Build loop. Some, like the project&apos;s details, count for every loop.</p>
      <SetupViewSwitch />
      <LoopSettings project={project} />
      {(details.error || !details.data) && <LoadState what="the project's details" error={details.error} problem={details.problem} onRetry={details.reload} />}
      <ProjectDetails project={project} asked={asked} onAnswered={() => { void navigate(pathname, { replace: true, state: null }); }} />
    </SubPage>
  );
}

export function LoopLessonsScreen() {
  const { project = '' } = useParams();
  return (
    <SubPage project={project} page="lessons">
      <Lessons project={project} />
    </SubPage>
  );
}
