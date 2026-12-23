// Add a project: the guided steps or the one-page settings, on the same draft. Opening the page makes nothing; the
// first answer does. A draft left half-way is picked up again (UX: Zeigarnik effect).
import { useId, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { Button } from '../../components/Button.tsx';
import { LoadState } from '../../components/LoadState.tsx';
import { NoMachine } from '../../components/NoMachine.tsx';
import type { Words as Wording } from '../../../../shared/api.ts';
import type { LoopsAnswer } from '../../../../shared/loops.ts';
import type { SettingsChange } from '../../../../shared/setup-schema.ts';
import { SetupViewSwitch } from '../../components/SetupViewSwitch.tsx';
import { Words } from '../../components/Words.tsx';
import { useResource } from '../../lib/resource.ts';
import { useSetupView } from '../../lib/setup-view.ts';
import { SettingsForm } from '../../setup/SettingsForm.tsx';
import { Wizard } from '../../setup/Wizard.tsx';
import { Page } from '../Page.tsx';
import { ReadProject } from './ReadProject.tsx';
import { StartStep } from './StartStep.tsx';
import { StartTalk } from './StartTalk.tsx';
import { useProjectSetup } from './useProjectSetup.ts';

export function SetupScreen() {
  const view = useSetupView();
  const navigate = useNavigate();
  const s = useProjectSetup();
  const [busy, setBusy] = useState(false);
  const [finished, setFinished] = useState<{ id: string; name: string; note?: Wording } | null>(null);
  // A project that was set up but whose loop never started: offer the Start step again (Zeigarnik effect).
  // Loading or unreadable adds nothing and never blocks the page.
  const loops = useResource<LoopsAnswer>('/api/loops', ['loops']);
  const unstarted = (loops.data?.loops ?? []).filter((l) => l.setup_state === 'ready' && l.state === 'setting_up' && l.machine);
  const hasDraft = Object.keys(s.values).length > 0; // nothing saved yet: nothing to finish
  const needs = useId();
  const sayNeeds = !hasDraft && !busy; // why Finish is off, on the one-page view
  const done = async () => {
    const name = typeof s.values.name === 'string' && s.values.name.trim() ? s.values.name.trim() : 'The project';
    const ready = await s.finish();
    if (ready) setFinished({ ...ready, name });
  };
  const finishHere = async () => { setBusy(true); try { await done(); } finally { setBusy(false); } };
  const props = { kind: 'project' as const, values: s.values, choices: s.choices, onChange: s.change };
  // The guided steps say why a save failed beside Next, so they are handed the reason.
  const guidedChange = async (c: SettingsChange) => {
    let why: Wording | undefined;
    const saved = await s.change(c, (reason) => { why = reason; });
    return why ?? saved;
  };
  if (finished) {
    return (
      <Page title="Add a project">
        <StartStep projectId={finished.id} name={finished.name} note={finished.note} onStarted={() => navigate('/now')} />
      </Page>
    );
  }
  return (
    <Page title="Add a project">
      <Link to="/now" className="inline-flex min-h-target items-center underline">Back to the app</Link>
      <SetupViewSwitch />
      {unstarted.map((l) => (
        <div key={l.project_id} className="flex flex-wrap items-center gap-3">
          <p>{l.name} is set up, but its loop has not started yet.</p>
          <Button onClick={() => setFinished({ id: l.project_id, name: l.name })}>Go to the Start step</Button>
        </div>
      ))}
      {s.error && <p role="alert" className="text-bad">{s.error.tech === s.error.plain ? s.error.plain : <Words t={s.error} />}</p>}
      {s.noMachine && <NoMachine />}
      {!s.waiting && <StartTalk draftId={s.draftId} ensureDraft={s.ensureDraft} />}
      {/* Only a draft that says where its code is has something to read. */}
      {!s.waiting && s.draftId && typeof s.values.repo_url === 'string' && s.values.repo_url.trim() !== '' && (
        <ReadProject key={s.draftId} draftId={s.draftId} stage={s.values.stage} onChange={s.change} />
      )}
      {s.waiting
        ? <LoadState error={s.loadError} problem={s.loadProblem} onRetry={s.reload} />
        : view === 'guided'
          ? <Wizard {...props} onChange={guidedChange} onTold={s.clearError} onDone={done} />
          : (
            <>
              <SettingsForm {...props} />
              <div className="flex flex-wrap items-center gap-3">
                <Button variant="filled" disabled={!hasDraft || busy} aria-describedby={sayNeeds ? needs : undefined} onClick={finishHere}>Finish</Button>
                {sayNeeds && <span id={needs} className="text-sm text-mut">To finish, first fill in where the code is and a name.</span>}
              </div>
            </>
          )}
    </Page>
  );
}
