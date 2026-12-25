// The loop's preset, goal and pace on the Loop page. It is the 'loop' kind of shared/setup-schema.ts, shown with the
// same controls the project page uses: the steps when the setup view is Guided, one page otherwise. Each change is
// one PATCH with only the changed key, acts at once and offers Undo. UX: related things share a box (Law of Common
// Region); a half-set loop shows what is left (Zeigarnik effect).
// Both views share one store for as long as the page shows this project, so switching the view keeps the guided step and
// what was typed, refused or not saved (Postel's Law). LoopScreen draws this anew for another project.
import { useState } from 'react';
import type { MetersAnswer } from '../../../../shared/meters.ts';
import { timeOfDay } from '../../../../shared/time-of-day.ts';
import type { Option, SettingsChange } from '../../../../shared/setup-schema.ts';
import { LoadState } from '../../components/LoadState.tsx';
import { ApiError, bothWords, recorded, rereadIfUnanswered } from '../../lib/api.ts';
import { useRedrawAt } from '../../lib/reset-timer.ts';
import { useResource } from '../../lib/resource.ts';
import { useSetupView } from '../../lib/setup-view.ts';
import { tellChange, tellRefusal } from '../../lib/tell.ts';
import { toast } from '../../lib/toast.ts';
import type { Sentence } from '../../lib/toast.ts';
import { newSettingsStore } from '../../setup/fields.tsx';
import { SettingsForm } from '../../setup/SettingsForm.tsx';
import { Wizard } from '../../setup/Wizard.tsx';

interface Answer { values: Record<string, unknown>; choices: { presets: Option[] } }

const TOPICS = ['loops'] as const;

const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

/** The one line under the settings: what the stored goal means for the week. */
export function goalLine(goal: unknown, resetsAt: number | null | undefined, now: number): string {
  if (goal === 'five_hour') return 'At this pace each 5-hour limit is used up just as it resets. The weekly limit is not watched.';
  if (goal === 'half') return 'At this pace half of every 5-hour limit is left for you.';
  if (goal === 'fast' || goal === 'full') return "At this pace the week's limit is reached before it resets. The loops then wait.";
  if (typeof resetsAt !== 'number' || !(resetsAt > now)) return 'At this pace the week lasts until it resets.';
  const at = new Date(resetsAt);
  return `At this pace the week lasts until it resets on ${DAY_NAMES[at.getDay()]} ${timeOfDay(resetsAt)}.`;
}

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
  const [store] = useState(() => newSettingsStore());
  // GET /api/loops/:project/settings reads it, PATCH to the same address changes it (`recorded` adds the /api itself).
  const path = `/loops/${encodeURIComponent(project)}/settings`;
  const settings = useResource<Answer>(`/api/loops/${encodeURIComponent(project)}/settings`, TOPICS);
  const answer = settings.data;
  // A failed or missing read of the meters only shortens the sentence; no error is drawn for it. So does a made-up week.
  const meters = useResource<MetersAnswer>('/api/meters', ['events', 'loops']);
  // When the week's reset passes, read the meters again so the goal line does not name a reset that has happened.
  useRedrawAt([meters.data?.week?.resetsAt], meters.reload);

  if (!answer) return <LoadState what="the settings" error={settings.error} problem={settings.problem} onRetry={settings.reload} />;

  // The server's answer is the stored record. A change that fails is told at once, in both views, and the stored value
  // comes back. `failed` is told what was thrown, and whether no answer came in time, for the caller that has more to say.
  const change = async (what: SettingsChange, failed?: (x: unknown, unanswered: boolean) => void): Promise<boolean> => {
    try {
      // `note` says more than the key sent: who another preset added, put to rest or woke.
      const { reply, changeId } = await recorded<{ note?: Sentence }>('PATCH', path, what, 'action_no_answer');
      tellChange(changeId, reply.note ?? SAID[Object.keys(what)[0]] ?? 'Changed the loop.', 'Nothing was changed.');
      settings.reload();
      return true;
    } catch (x) {
      tellRefusal(x);
      failed?.(x, rereadIfUnanswered(x));
      return false;
    }
  };
  // The guided steps also say why beside Next. They get the reason when the server was reached, and false when it was
  // not: their own line about the connection is true then. No answer in time has a sentence of its own.
  const changeStep = async (what: SettingsChange) => {
    let why: ReturnType<typeof bothWords> | undefined;
    const saved = await change(what, (x, unanswered) => {
      if (unanswered || !(x instanceof ApiError && x.status === 0)) why = bothWords(x);
    });
    return why ?? saved;
  };

  const props = { kind: 'loop' as const, values: answer.values, choices: { presets: answer.choices.presets }, store };
  return (
    <>
      {settings.error && <LoadState what="the settings" error={settings.error} problem={settings.problem} onRetry={settings.reload} />}
      {view === 'guided'
        ? <Wizard key={project} {...props} onChange={changeStep} onDone={() => toast('Everything is saved.')} />
        : <SettingsForm key={project} {...props} onChange={(what) => change(what)} />}
      <p aria-live="polite" data-pick="what the goal means for the week" className="text-sm text-mut">
        {goalLine(answer.values.goal, meters.data?.week?.sample ? null : meters.data?.week?.resetsAt, Date.now())}
      </p>
    </>
  );
}
