// The loop's preset, goal and pace on the Loop page. It is the 'loop' kind of shared/setup-schema.ts, shown with the
// same controls the project page uses: the steps when the setup view is Guided, one page otherwise. Each change is
// one PATCH with only the changed key, acts at once and offers Undo. UX: related things share a box (Law of Common
// Region); a half-set loop shows what is left (Zeigarnik effect).
import type { Option, SettingsChange } from '../../../../shared/setup-schema.ts';
import { LoadState } from '../../components/LoadState.tsx';
import { recorded } from '../../lib/api.ts';
import { useResource } from '../../lib/resource.ts';
import { useSetupView } from '../../lib/setup-view.ts';
import { toast } from '../../lib/toast.ts';
import { offerUndo, undoChange } from '../../lib/undo.ts';
import { SettingsForm } from '../../setup/SettingsForm.tsx';
import { Wizard } from '../../setup/Wizard.tsx';

interface Answer { values: Record<string, unknown>; choices: { presets: Option[] } }

const TOPICS = ['loops'] as const;

/** What was changed, in plain words, from the one key that was sent. */
const SAID: Record<string, string> = {
  preset_id: 'Changed the preset.',
  goal: 'Changed the goal.',
  finish_by: 'Changed the finish date.',
  week_share: 'Changed the share of the week.',
  engineers_max: 'Changed how many engineers work at once.',
  max_attempts: 'Changed the attempts before it asks you.',
  batch_merges: 'Changed the merges between full test runs.',
  batch_age_s: 'Changed the hours between full test runs.',
};

export function LoopSettings({ project }: { project: string }) {
  const view = useSetupView();
  // GET /api/loops/:project/settings reads it, PATCH to the same address changes it (`recorded` adds the /api itself).
  const path = `/loops/${encodeURIComponent(project)}/settings`;
  const settings = useResource<Answer>(`/api/loops/${encodeURIComponent(project)}/settings`, TOPICS);
  const answer = settings.data;

  if (!answer) return <LoadState error={settings.error} onRetry={settings.reload} />;

  // The server's answer is the stored record; a refusal says why and returns false, so the stored value comes back.
  const change = async (what: SettingsChange): Promise<boolean> => {
    try {
      const { changeId } = await recorded('PATCH', path, what);
      const text = SAID[Object.keys(what)[0]] ?? 'Changed the loop.';
      if (changeId) offerUndo(text, () => undoChange(changeId));
      else toast('Nothing was changed.');
      settings.reload();
      return true;
    } catch (x) {
      toast((x as Error).message, { tone: 'bad' });
      return false;
    }
  };

  const props = { kind: 'loop' as const, values: answer.values, choices: { presets: answer.choices.presets }, onChange: change };
  return view === 'guided'
    ? <Wizard key={project} {...props} onDone={() => toast('Everything is saved.')} />
    : <SettingsForm key={project} {...props} />;
}
