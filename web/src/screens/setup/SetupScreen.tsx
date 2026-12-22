// Add a project: the guided steps or the one-page settings, on the same draft. Opening the page makes nothing; the
// first answer does. A draft left half-way is picked up again (UX: Zeigarnik effect).
import { useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { Button } from '../../components/Button.tsx';
import { LoadState } from '../../components/LoadState.tsx';
import { SetupViewSwitch } from '../../components/SetupViewSwitch.tsx';
import { useSetupView } from '../../lib/setup-view.ts';
import { SettingsForm } from '../../setup/SettingsForm.tsx';
import { Wizard } from '../../setup/Wizard.tsx';
import { Page } from '../Page.tsx';
import { StartStep } from './StartStep.tsx';
import { useProjectSetup } from './useProjectSetup.ts';

export function SetupScreen() {
  const view = useSetupView();
  const navigate = useNavigate();
  const s = useProjectSetup();
  const [busy, setBusy] = useState(false);
  const [finished, setFinished] = useState<{ id: string; name: string } | null>(null);
  const hasDraft = Object.keys(s.values).length > 0; // nothing saved yet: nothing to finish
  const done = async () => {
    const name = typeof s.values.name === 'string' && s.values.name.trim() ? s.values.name.trim() : 'The project';
    const id = await s.finish();
    if (id) setFinished({ id, name });
  };
  const finishHere = async () => { setBusy(true); try { await done(); } finally { setBusy(false); } };
  const props = { kind: 'project' as const, values: s.values, choices: s.choices, onChange: s.change };
  if (finished) {
    return (
      <Page title="Add a project">
        <StartStep projectId={finished.id} name={finished.name} onStarted={() => navigate('/now')} />
      </Page>
    );
  }
  return (
    <Page title="Add a project">
      <Link to="/now" className="inline-flex min-h-target items-center underline">Back to the app</Link>
      <SetupViewSwitch />
      {s.error && <p role="alert" className="text-bad">{s.error}</p>}
      {s.waiting
        ? <LoadState error={s.loadError} onRetry={s.reload} />
        : view === 'guided'
          ? <Wizard {...props} onDone={done} />
          : (
            <>
              <SettingsForm {...props} />
              <Button variant="filled" disabled={!hasDraft || busy} onClick={finishHere}>Finish</Button>
            </>
          )}
    </Page>
  );
}
