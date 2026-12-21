// Add a project: the guided steps or the one-page settings, on the same draft. Opening the page makes nothing; the
// first answer does. A draft left half-way is picked up again (UX: Zeigarnik effect).
import { Link, useNavigate } from 'react-router-dom';
import { LoadState } from '../../components/LoadState.tsx';
import { SetupViewSwitch } from '../../components/SetupViewSwitch.tsx';
import { useSetupView } from '../../lib/setup-view.ts';
import { SettingsForm } from '../../setup/SettingsForm.tsx';
import { Wizard } from '../../setup/Wizard.tsx';
import { Page } from '../Page.tsx';
import { useProjectSetup } from './useProjectSetup.ts';

export function SetupScreen() {
  const view = useSetupView();
  const navigate = useNavigate();
  const s = useProjectSetup();
  const props = { kind: 'project' as const, values: s.values, choices: s.choices, onChange: s.change };
  return (
    <Page title="Add a project">
      <Link to="/now" className="inline-flex min-h-target items-center underline">Back to the app</Link>
      <SetupViewSwitch />
      {s.error && <p role="alert" className="text-bad">{s.error}</p>}
      {s.waiting
        ? <LoadState error={s.loadError} onRetry={s.reload} />
        : view === 'guided'
          ? <Wizard {...props} onDone={async () => { if (await s.finish()) navigate('/now'); }} />
          : <SettingsForm {...props} />}
    </Page>
  );
}
