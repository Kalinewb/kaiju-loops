// Add a project: the guided steps or the one-page settings, on the same draft. Opening the page makes nothing; the
// first answer does. A draft left half-way is picked up again, and named, and the owner can start another or take up a
// different one (UX: Zeigarnik effect; Tesler's Law, the page keeps track of what is unfinished). Finishing never leaves
// behind what was put in: it waits until that is saved (UX: Postel's Law, Peak-End Rule). A reload on the Start step
// shows it again (UX: Jakob's Law, Zeigarnik effect).
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { Button } from '../../components/Button.tsx';
import { LoadState } from '../../components/LoadState.tsx';
import { NoMachine } from '../../components/NoMachine.tsx';
import type { Words as Wording } from '../../../../shared/api.ts';
import type { LoopsAnswer } from '../../../../shared/loops.ts';
import { DRAFT_NAME, SETUP } from '../../../../shared/setup-schema.ts';
import type { SettingsChange } from '../../../../shared/setup-schema.ts';
import { SetupViewSwitch } from '../../components/SetupViewSwitch.tsx';
import { Words } from '../../components/Words.tsx';
import { useResource } from '../../lib/resource.ts';
import { useSetupView } from '../../lib/setup-view.ts';
import { newSettingsStore, unsavedReason } from '../../setup/fields.tsx';
import type { Settings, SettingsStore } from '../../setup/fields.tsx';
import { SettingsForm } from '../../setup/SettingsForm.tsx';
import { Wizard } from '../../setup/Wizard.tsx';
import { Page } from '../Page.tsx';
import { ReadProject } from './ReadProject.tsx';
import { StartStep } from './StartStep.tsx';
import { StartTalk } from './StartTalk.tsx';
import { useProjectSetup } from './useProjectSetup.ts';
import type { Unfinished } from './useProjectSetup.ts';

const IDEA_WORDS = 8;
const NAME_FIELD = SETUP.project.fields.find((f) => f.key === 'name')!;
const textOf = (v: unknown) => (typeof v === 'string' ? v.trim() : '');

/** What the Start step is for. `values` are the draft's when Finish was pressed, when this page finished it. */
interface Step { id: string; name: string; note?: Wording; values?: Unfinished['values'] }

/** A project's name, or else the first words of its idea, or else where its code is. */
function ProjectName({ project }: { project: Unfinished }) {
  const name = textOf(project.values.name);
  const named = name !== '' && name !== DRAFT_NAME;
  // The list of projects holds no idea, so it is read from the start talk, only for a project without a name.
  const talk = useResource<{ idea?: string }>(named ? null : `/api/projects/${encodeURIComponent(project.id)}/start-talk`, ['loops']);
  if (named) return <>{name}</>;
  const words = textOf(talk.data?.idea).split(/\s+/).filter(Boolean);
  if (words.length) return <>“{words.slice(0, IDEA_WORDS).join(' ')}{words.length > IDEA_WORDS && '…'}”</>;
  return <>{textOf(project.values.repo_url) || 'a project with no name yet'}</>;
}

interface UnfinishedProps { projects: Unfinished[]; openId: string | null; busy: boolean; onPick: (to: Unfinished | null) => void }

/** Says which unfinished project is open. With more to choose from, lists them, newest first. */
function UnfinishedProjects({ projects, openId, busy, onPick }: UnfinishedProps) {
  const id = useId();
  if (!projects.length) return null;
  const another = openId !== null && <Button disabled={busy} onClick={() => onPick(null)}>Start another project</Button>;
  if (projects.length === 1 && projects[0]!.id === openId) {
    return (
      <div className="flex flex-wrap items-center gap-3">
        <p className="min-w-0 break-words">You are still setting up <ProjectName project={projects[0]!} />.</p>
        {another}
      </div>
    );
  }
  return (
    <section aria-labelledby={id} className="box space-y-3 p-4">
      <h2 id={id} className="text-lg">Projects still being set up</h2>
      {openId === null && <p>You are starting a new project. The earlier ones are kept.</p>}
      <ul className="space-y-2">
        {projects.map((p) => (
          <li key={p.id} className="flex flex-wrap items-center gap-3">
            <span id={`${id}-${p.id}`} className="min-w-0 flex-1 break-words"><ProjectName project={p} /></span>
            {p.id === openId && <span className="text-sm text-mut">Open below</span>}
            <Button disabled={busy} aria-describedby={`${id}-${p.id}`} onClick={() => onPick(p)}>Continue</Button>
          </li>
        ))}
      </ul>
      {another}
    </section>
  );
}

interface FinishProps {
  settings: Settings;
  off: boolean;
  /** Say what is missing before Finish can be pressed. */
  sayNeeds: boolean;
  onPress: () => void;
  /** Called when the page stays open because a save failed. */
  onStayed: () => void;
  /** Called when a press is over, whatever came of it. */
  onEnd: () => void;
  onFinish: (name: unknown) => Promise<void>;
}

/**
 * "Finish" of the one-page view. A press applies what is still being typed, sends what was not saved once more and waits
 * for every save on its way. The project is finished only when all of them went through.
 */
function FinishRow({ settings, off, sayNeeds, onPress, onStayed, onEnd, onFinish }: FinishProps) {
  const needs = useId();
  const [press, setPress] = useState<'none' | 'waiting' | 'answered'>('none');
  const locked = useRef(false); // a ref: a second press can arrive before the next draw
  const shown = () => SETUP.project.fields.filter(settings.shown);

  // Run with the settings of the newest draw, so a save made during the wait and the name just saved are seen.
  const goOn = async () => {
    const saves = settings.pending();
    if (saves) {
      setPress('waiting');
      void saves.then(() => setPress('answered'));
      return;
    }
    setPress('none');
    if (!settings.allSaved()) onStayed();
    // A value that fails its check, or text typed during the wait, is still only in its box: nothing is finished.
    else if (!shown().some(settings.typing)) await onFinish(settings.value(NAME_FIELD));
    locked.current = false;
    onEnd();
  };
  useLayoutEffect(() => { if (press === 'answered') void goOn(); }, [press]);

  const finish = () => {
    if (locked.current) return;
    locked.current = true;
    onPress();
    settings.allSaved(); // forgets earlier failures: a refused choice went back, and refused text is sent again now
    shown().forEach(settings.enter);
    void goOn();
  };

  return (
    <div className="flex flex-wrap items-center gap-3">
      {/* The box is not left by pressing here: a save refused before the press ends would be sent a second time by it. */}
      <Button variant="filled" disabled={off || press !== 'none'} aria-describedby={sayNeeds ? needs : undefined}
        onMouseDown={(e) => e.preventDefault()} onClick={finish}>Finish</Button>
      <span role="status" className="text-sm text-mut">{press !== 'none' && 'Saving…'}</span>
      {sayNeeds && <span id={needs} className="text-sm text-mut">To finish, first fill in where the code is and a name.</span>}
    </div>
  );
}

export function SetupScreen() {
  const view = useSetupView();
  const navigate = useNavigate();
  const s = useProjectSetup();
  const [busy, setBusy] = useState(false);
  const [finished, setFinished] = useState<Step | null>(null);
  // A project that was set up but whose loop never started: offer the Start step again (Zeigarnik effect).
  // Loading or unreadable adds nothing and never blocks the page.
  const loops = useResource<LoopsAnswer>('/api/loops', ['loops']);
  const unstarted = (loops.data?.loops ?? []).filter((l) => l.setup_state === 'ready' && l.state === 'setting_up' && l.machine);
  const startStep = (l: (typeof unstarted)[number]) => setFinished({ id: l.project_id, name: l.name, note: l.start_note });
  // A page opened at the address of a project that is set up waits for the list of loops, and opens its Start step when
  // its loop has not started. Decided once: a later address or list never swaps what is on the page.
  const [opening, setOpening] = useState(s.named !== null);
  useEffect(() => {
    if (!opening || s.waiting) return;
    if (s.namedReady) {
      if (loops.state === 'loading') return;
      const l = unstarted.find((x) => x.project_id === s.named);
      if (l) startStep(l);
    }
    setOpening(false);
  }, [opening, s.waiting, s.namedReady, loops.data, loops.state]);
  const hasDraft = Object.keys(s.values).length > 0; // nothing saved yet: nothing to finish
  // Undo of the finish: the project is being set up again, or gone, so the Start step goes and the setup is back. It is
  // seen in two ways, and the first one takes the page back: the Undo this page offered has worked, or the list of loops
  // says so, also after an Undo made elsewhere.
  const heading = useRef<HTMLHeadingElement>(null);
  const onPage = useRef<Step | null>(null); // the Start step on the page; none once it was left
  useLayoutEffect(() => {
    onPage.current = finished;
    return () => { onPage.current = null; };
  }, [finished]);
  const back = (step: Step, gone = false) => {
    if (onPage.current !== step) return;
    onPage.current = null;
    // The draft that comes back is the one that was finished, not whichever is newest.
    // A project that is gone leaves nothing to go back to: the page starts from nothing.
    void s.switchTo(gone ? null : { id: step.id, values: step.values ?? s.unfinished.find((p) => p.id === step.id)?.values ?? {} });
    setFinished(null);
    heading.current?.focus();
  };
  // Only after an answer has shown it as set up: one read before the finish still says it is being set up.
  const seenReady = useRef<object | null>(null); // the Start step for which the project was seen as set up
  useEffect(() => {
    if (!finished || !loops.data) return;
    const entry = loops.data.loops.find((l) => l.project_id === finished.id);
    if (entry?.setup_state === 'ready') seenReady.current = finished;
    else if (seenReady.current === finished) back(finished, !entry);
  }, [finished, loops.data]);
  const valuesNow = useRef(s.values); // `done` may be of an earlier draw, from before the last answer was saved
  valuesNow.current = s.values;
  // What had failed when Finish was last pressed. Both views wait for their own saves before `done`, and a suggestion
  // that is refused during that wait must still hold the finish back.
  const pressedAt = useRef<ReturnType<typeof s.mark>>(null);
  const pressed = () => { pressedAt.current = s.mark(); };
  // No switching while a finish is on its way: its answer belongs to the project it was asked for.
  const done = async (saved: unknown = s.values.name) => {
    const name = textOf(saved) || 'The project';
    setBusy(true);
    const values = valuesNow.current;
    let step: Step | null = null;
    try {
      const ready = await s.finish(() => { if (step) back(step); }, pressedAt.current);
      if (ready) {
        if (held.current) held.current.store.step = null; // a setup that comes back by Undo starts at step 1
        setFinished(step = { ...ready, name, values });
      }
    } finally { setBusy(false); }
  };
  // What is typed, refused, on its way or not saved. One for both views, so switching loses nothing. It belongs to one
  // draft: a new one starts with another draft, and not when this one is only just made.
  const held = useRef<{ form: number; draft: string | null; store: SettingsStore } | null>(null);
  const last = held.current;
  if (!last || last.form !== s.form || (last.draft !== null && s.draftId !== null && last.draft !== s.draftId)) {
    held.current = { form: s.form, draft: s.draftId, store: newSettingsStore() };
  } else last.draft = s.draftId;
  const { store } = held.current!;
  // The line at the top is cleared by a save that goes through, also when another one of the same press of Finish
  // failed. So the reason is kept here, and said when the page stays open because of it.
  const why = useRef<Wording | null>(null);
  const [stayed, setStayed] = useState<Wording | null>(null);
  // The other view is told why text is still not saved: the view that was left may have said it in its own place.
  useLayoutEffect(() => {
    const said = unsavedReason(store);
    if (said) setStayed((now) => now ?? said);
  }, [view]);
  // After a choice the keyboard goes to the project it opened. A new object each time.
  const [picked, setPicked] = useState<object | null>(null);
  const opened = useRef<HTMLDivElement>(null);
  useEffect(() => { if (picked) opened.current?.focus(); }, [picked]);
  const pick = async (to: Unfinished | null) => { await s.switchTo(to); setStayed(null); setPicked({}); };
  // A refusal is answered with the server's reason. A server that was not reached is only "not saved": the guided steps
  // have their own sentence for that.
  const save = async (c: SettingsChange) => {
    setStayed(null);
    let refusal: Wording | undefined;
    const saved = await s.change(c, (reason, reached) => {
      why.current = reason;
      if (reached) refusal = reason;
    });
    return refusal ?? saved;
  };
  // A press on Finish of the one-page view is answered at its end, and the reason stands at the top of a long page: the
  // keyboard goes there (UX: Doherty Threshold, a press is answered where the person looks). A new object for each press.
  const [ended, setEnded] = useState<object | null>(null);
  const alert = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    if (!ended || view !== 'all') return;
    alert.current?.focus();
    alert.current?.scrollIntoView({ block: 'center' });
  }, [ended]);
  const props = { kind: 'project' as const, values: s.values, choices: s.choices, onChange: save, store };
  const told = () => { s.clearError(); setStayed(null); };
  const failure = s.error ?? stayed;
  if (finished) {
    return (
      <Page title="Add a project" headingRef={heading}>
        <StartStep projectId={finished.id} name={finished.name} note={finished.note} onStarted={() => navigate('/now')} />
      </Page>
    );
  }
  const leave = <Link to="/now" className="inline-flex min-h-target items-center underline">Back to the app</Link>;
  // No form of another project while it is not known whether the named one's Start step opens.
  if (opening && !s.waiting && s.namedReady) {
    return (
      <Page title="Add a project" headingRef={heading}>
        {leave}
        <LoadState error={null} />
      </Page>
    );
  }
  return (
    <Page title="Add a project" headingRef={heading}>
      {leave}
      <SetupViewSwitch />
      {unstarted.map((l) => (
        <div key={l.project_id} className="flex flex-wrap items-center gap-3">
          <p>{l.name} is set up, but its loop has not started yet.</p>
          <Button onClick={() => { s.name(l.project_id); startStep(l); }}>Go to the Start step</Button>
        </div>
      ))}
      {failure && <p ref={alert} role="alert" tabIndex={-1} className="text-bad">{failure.tech === failure.plain ? failure.plain : <Words t={failure} />}</p>}
      {s.noMachine && <NoMachine />}
      <UnfinishedProjects projects={s.unfinished} openId={s.draftId} busy={busy} onPick={pick} />
      <div key={s.form} ref={opened} tabIndex={-1} className="space-y-4">
        {!s.waiting && <StartTalk draftId={s.draftId} ensureDraft={s.ensureDraft} />}
        {/* Only a draft that says where its code is has something to read. */}
        {!s.waiting && s.draftId && typeof s.values.repo_url === 'string' && s.values.repo_url.trim() !== '' && (
          <ReadProject key={s.draftId} draftId={s.draftId} stage={s.values.stage} onChange={s.change} />
        )}
        {s.waiting
          ? <LoadState error={s.loadError} problem={s.loadProblem} onRetry={s.reload} />
          : view === 'guided'
            // The guided steps say nothing of a press, so it is seen on its way in, before the form acts on it.
            ? <div onSubmitCapture={pressed}><Wizard {...props} onTold={told} onDone={done} /></div>
            : (
              <SettingsForm {...props} below={(settings) => (
                <FinishRow settings={settings} off={!hasDraft || busy} sayNeeds={!hasDraft && !busy} onFinish={done}
                  onPress={() => { pressed(); why.current = null; setStayed(null); }} onStayed={() => setStayed(why.current)}
                  onEnd={() => setEnded({})} />
              )} />
            )}
      </div>
    </Page>
  );
}
