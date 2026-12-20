// "View": how the app speaks (Mode) and how it looks (Appearance). Both apply at once; a mode change offers Undo.
import { useId } from 'react';
import { MODES, APPEARANCES } from '../../../shared/api.ts';
import type { Mode } from '../../../shared/api.ts';
import { SelectCard } from '../components/SelectCard.tsx';
import { Segmented } from '../components/Segmented.tsx';
import { SidePanel } from '../components/SidePanel.tsx';
import { APPEARANCE_LABEL, useAppearance } from '../lib/appearance.ts';
import { MODE_LABEL, setMode, useMode } from '../lib/mode.ts';

const MODE_TEXT: Record<Mode, string> = {
  simple: 'Plain words. Technical detail stays hidden until you ask.',
  advanced: 'Everything: ids, models, commands, logs.',
};

export function ViewPanel({ onClose }: { onClose: () => void }) {
  const mode = useMode();
  const [appearance, setAppearance] = useAppearance();
  const name = useId();
  return (
    <SidePanel title="View" onClose={onClose}>
      <div className="space-y-8">
        <fieldset className="m-0 min-w-0 space-y-2 border-0 p-0">
          <legend className="mb-2 text-lg font-semibold">Mode</legend>
          {MODES.map((m) => <SelectCard key={m} name={name} value={m} checked={mode === m} title={MODE_LABEL[m]} onSelect={(v) => { void setMode(v as Mode); }}>{MODE_TEXT[m]}</SelectCard>)}
        </fieldset>
        <div className="space-y-2">
          <h3 className="text-lg">Appearance</h3>
          <Segmented label="Appearance" value={appearance} options={APPEARANCES.map((a) => ({ value: a, label: APPEARANCE_LABEL[a] }))} onChange={setAppearance} />
        </div>
      </div>
    </SidePanel>
  );
}
