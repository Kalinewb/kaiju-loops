// "Guided / All settings": both edit the same settings, and the choice is remembered (UX: Guided and direct).
import { Segmented } from './Segmented.tsx';
import { SETUP_VIEW_LABEL, setSetupView, useSetupView } from '../lib/setup-view.ts';
import { SETUP_VIEWS } from '../../../shared/api.ts';

export function SetupViewSwitch() {
  return <Segmented label="How setup opens" value={useSetupView()} options={SETUP_VIEWS.map((v) => ({ value: v, label: SETUP_VIEW_LABEL[v] }))} onChange={(v) => { void setSetupView(v); }} />;
}
