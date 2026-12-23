// "View": how the app speaks ("Two modes", or "One view for everyone" where every text is plain first), the Mode while
// there are two, and how it looks (Appearance). Every choice applies at once; a view or mode change offers Undo.
// Last comes the way to the Account page (password, access tokens, safety copies, log out).
import { useId } from 'react';
import { LinkButton } from '../components/Button.tsx';
import { MODES, APPEARANCES } from '../../../shared/api.ts';
import type { Mode } from '../../../shared/api.ts';
import { SelectCard } from '../components/SelectCard.tsx';
import { Segmented } from '../components/Segmented.tsx';
import { SidePanel } from '../components/SidePanel.tsx';
import { APPEARANCE_LABEL, useAppearance } from '../lib/appearance.ts';
import { MODE_LABEL, setMode, useMode } from '../lib/mode.ts';
import { offerUndo } from '../lib/undo.ts';
import { VIEWS, VIEW_LABEL, getView, setView, useView } from '../lib/view.ts';
import type { View } from '../lib/view.ts';

const VIEW_TEXT: Record<View, string> = {
  modes: 'Choose Simple or Advanced below.',
  one: 'Plain words everywhere. The technical detail is one press deeper.',
};

const MODE_TEXT: Record<Mode, string> = {
  simple: 'Plain words. Technical detail stays hidden until you ask.',
  advanced: 'Everything: ids, models, commands, logs.',
};

/** Changes the view at once and offers Undo, which puts the old one back. */
function chooseView(next: View) {
  const old = getView();
  if (next === old) return;
  setView(next);
  offerUndo(`View is now ${VIEW_LABEL[next]}.`, async () => { setView(old); }, `Back to ${VIEW_LABEL[old]}.`);
}

export function ViewPanel({ onClose }: { onClose: () => void }) {
  const view = useView();
  const mode = useMode();
  const [appearance, setAppearance] = useAppearance();
  const viewName = useId();
  const name = useId();
  return (
    <SidePanel title="View" onClose={onClose}>
      <div className="space-y-8">
        <fieldset className="m-0 min-w-0 space-y-2 border-0 p-0">
          <legend className="mb-2 text-lg font-semibold">How it speaks</legend>
          {VIEWS.map((v) => <SelectCard key={v} name={viewName} value={v} checked={view === v} title={VIEW_LABEL[v]} onSelect={(x) => chooseView(x as View)}>{VIEW_TEXT[v]}</SelectCard>)}
        </fieldset>
        {view === 'modes' && (
          <fieldset className="m-0 min-w-0 space-y-2 border-0 p-0">
            <legend className="mb-2 text-lg font-semibold">Mode</legend>
            {MODES.map((m) => <SelectCard key={m} name={name} value={m} checked={mode === m} title={MODE_LABEL[m]} onSelect={(v) => { void setMode(v as Mode); }}>{MODE_TEXT[m]}</SelectCard>)}
          </fieldset>
        )}
        <div className="space-y-2">
          <h3 className="text-lg">Appearance</h3>
          <Segmented label="Appearance" value={appearance} options={APPEARANCES.map((a) => ({ value: a, label: APPEARANCE_LABEL[a] }))} onChange={setAppearance} />
        </div>
        <div className="space-y-2">
          <h3 className="text-lg">Account</h3>
          <LinkButton to="/account" onClick={onClose}>Password, access tokens, safety copies, log out</LinkButton>
        </div>
      </div>
    </SidePanel>
  );
}
