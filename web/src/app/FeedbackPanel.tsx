// "Feedback": send what is good or bad, and about what. UX: few choices, words never colour alone; no fake success while
// the server cannot take it yet.
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { Button } from '../components/Button.tsx';
import { Field } from '../components/Field.tsx';
import { SelectCard } from '../components/SelectCard.tsx';
import { SidePanel } from '../components/SidePanel.tsx';
import { Said } from '../components/Words.tsx';
import type { ChoiceTask, FeedbackChoices } from '../../../shared/feedback.ts';
import { ApiError, api, bothWords } from '../lib/api.ts';
import { feedbackDraft, useDraft, useSend, type FeedbackDraft } from '../lib/drafts.ts';
import { useMode } from '../lib/mode.ts';
import { useNarrow } from '../lib/narrow.ts';
import { useResource } from '../lib/resource.ts';
import { offerUndo, undoChange } from '../lib/undo.ts';
import { words } from '../../../shared/words.ts';
import { CHOICES_URL, NOT_BUILT } from './IdeaPanel.tsx';

type Verdict = NonNullable<FeedbackDraft['verdict']>;
const SAVED: Record<Verdict, string> = {
  good: words('feedback_saved_good').plain,
  bad: words('feedback_saved_bad').plain,
};
/** The server replies with the outcome text; until it says one, the design's own words. */
const outcome = (reply: unknown, verdict: Verdict) => {
  const r = reply as { outcome?: unknown; text?: unknown } | null;
  return typeof r?.outcome === 'string' ? r.outcome : typeof r?.text === 'string' ? r.text : SAVED[verdict];
};

/** A task as the owner reads it: the title in Simple mode, the task id before the title in Advanced. */
const taskLabel = (task: ChoiceTask, advanced: boolean) => (advanced ? `${task.id} · ${task.title}` : task.title);

/** "Try again" under the list that could not be read. It says when it leaves the page while it has the keyboard. */
function TryAgain({ onPress, onLost }: { onPress: () => void; onLost: () => void }) {
  const button = useRef<HTMLButtonElement>(null);
  const lost = useRef(onLost);
  // A layout effect's cleanup runs while the button is still on the page, so the keyboard can still be seen on it.
  useLayoutEffect(() => {
    const own = button.current;
    return () => { if (document.activeElement === own) lost.current(); };
  }, []);
  return <Button ref={button} variant="plain" onClick={onPress}>Try again</Button>;
}

export function FeedbackPanel({ onClose }: { onClose: () => void }) {
  const { data: choices, error, refreshing, reload } = useResource<FeedbackChoices>(CHOICES_URL, ['tasks', 'plan']);
  const advanced = useMode() === 'advanced';
  const verdictName = useId(); const aboutName = useId(); const reasonId = useId();
  // What is chosen and typed here is kept when the panel closes (lib/drafts.ts).
  const [draft, change] = useDraft(feedbackDraft, () => setReply(''));
  const { verdict, picked, taskId, note } = draft;
  const about = draft.about ?? 'last';
  const [picking, setPicking] = useState(false);
  const [reply, setReply] = useState('');
  // A send goes on when the panel closes, so the next panel shows it too, and why it failed (lib/drafts.ts).
  const { busy, problem, said, send: sendOnce } = useSend(feedbackDraft);
  // On a phone the panel covers the whole page, so while picking it shrinks to a strip and the page can be tapped. The
  // rest of the form is only out of sight: what was chosen and typed is kept here and comes back.
  const narrow = useNarrow();
  const docked = narrow && picking && about === 'screen';

  // The choices are not read yet, or could not be: say which, and never claim what only the list could tell.
  // A read after a failure counts as loading again.
  const loading = !choices && (refreshing || !error);
  const aboutRadio = useRef<HTMLInputElement>(null);
  // "Try again" leaves the page while the list is read, so the keyboard goes to the chosen subject first.
  const retry = () => { aboutRadio.current?.focus(); reload(); };
  // The list is also read again by itself. If "Try again" had the keyboard then, it goes to the chosen subject too.
  const lostKeyboard = useRef(false);
  useLayoutEffect(() => {
    if (!lostKeyboard.current) return;
    lostKeyboard.current = false;
    aboutRadio.current?.focus();
  });
  const unread = loading ? <p className="pl-8 text-mut" role="status">Loading the tasks</p> : (
    <div className="space-y-1 pl-8">
      <p className="text-mut" role="alert">The list of tasks could not be read.</p>
      <TryAgain onPress={retry} onLost={() => { lostKeyboard.current = true; }} />
    </div>
  );

  const pickButton = useRef<HTMLButtonElement>(null);
  // "Pick it on the screen": the next click on the page names what was meant. A click inside the panel is not a pick.
  // The keyboard does the same: Tab to a control in a region, Enter or Space picks that region (Postel: accept every way
  // of input). Escape stops picking and keeps the rest; the keyboard goes back to the button.
  useEffect(() => {
    if (!picking) return;
    const choose = (el: Element | null) => {
      const name = el?.closest?.('[data-pick]')?.getAttribute('data-pick');
      change({ picked: name ?? 'the page' }); setPicking(false);
      pickButton.current?.focus();
    };
    const h = (e: MouseEvent) => {
      const el = e.target as Element | null;
      if (el?.closest?.('[role="dialog"]')) return;
      e.preventDefault(); e.stopPropagation();
      choose(el);
    };
    let swallowKeyUp = false;
    const down = (e: KeyboardEvent) => {
      if (e.isComposing) return;
      if (e.key === 'Escape') {
        if (e.repeat) return;
        e.preventDefault(); e.stopPropagation();
        setPicking(false); pickButton.current?.focus();
        return;
      }
      if (e.key !== 'Enter' && e.key !== ' ') return;
      const el = document.activeElement;
      if (!el || el === document.body || el.closest?.('[role="dialog"]') || !el.closest?.('[data-pick]')) return;
      e.preventDefault(); e.stopPropagation();
      swallowKeyUp = e.key === ' ';
      choose(el);
    };
    // Space acts on release in some browsers: that release must not also press the control that was just picked.
    const up = (e: KeyboardEvent) => { if (swallowKeyUp && e.key === ' ') { swallowKeyUp = false; e.preventDefault(); e.stopPropagation(); } };
    document.addEventListener('click', h, true);
    window.addEventListener('keydown', down, true); window.addEventListener('keyup', up, true);
    return () => { document.removeEventListener('click', h, true); window.removeEventListener('keydown', down, true); window.removeEventListener('keyup', up, true); };
  }, [picking]);
  const startPicking = () => {
    if (picking) { setPicking(false); return; }
    setPicking(true);
    document.getElementById('main')?.focus({ preventScroll: true }); // Tab then goes on from the top of the page
  };

  // Why Send is off, the first that holds; '' when it works (every wait has a cause). "A task I pick" always needs a
  // task from the list, so without the list it cannot be sent; the other subjects can.
  const listedTask = choices?.tasks.some((task) => task.id === taskId) ? taskId : ''; // a kept task may be gone
  const noTask = !choices ? (loading ? 'Wait for the tasks to load, or choose something else above.' : 'There is no list to pick a task from. Try again, or choose something else above.')
    : listedTask ? ''
      : choices.tasks.length ? 'Pick a task first.' : 'There is no task to pick yet. Choose something else above.';
  const reason = verdict === null ? 'Choose Good or Bad first.'
    : about === 'task' ? noTask
      : about === 'screen' && !picked ? 'Pick something on the screen first.' : '';
  const ready = reason === '';
  const shownReason = busy ? '' : reason;
  const send = () => sendOnce(async () => {
    if (!verdict) return;
    const sent = draft;
    const subject = about === 'screen' ? { kind: about, name: picked } : about === 'task' ? { kind: about, id: taskId } : { kind: about };
    const { reply: r, changeId } = await api.sendFeedback({ verdict, about: subject, note: note.trim() || undefined });
    feedbackDraft.sent(sent);
    const sentence = outcome(r, verdict);
    setReply(sentence);
    // Undo takes the feedback back, and the form comes back with what was chosen, to change or send again.
    if (changeId) offerUndo('Feedback sent.', async () => { await undoChange(changeId); feedbackDraft.restore(sent); }, 'Feedback taken back.');
    return { plain: sentence };
  }, (x) => (x instanceof ApiError && x.status === 404 ? { plain: NOT_BUILT, tech: NOT_BUILT } : bothWords(x)));

  return (
    <SidePanel title="Tell the team" onClose={onClose} scrim={!picking} trap={!picking} docked={docked}>
      {said && !reply && !docked && <p role="status" className="mb-5">{said.plain}</p>}
      {reply ? (
        <div className="space-y-4"><p role="status">{reply}</p><Button variant="plain" onClick={onClose}>Close</Button></div>
      ) : (
        <form className="space-y-5" onSubmit={(e) => { e.preventDefault(); if (ready) void send(); }}>
          {!docked && (
            <fieldset className="m-0 grid min-w-0 grid-cols-2 gap-2 border-0 p-0">
              <legend className="sr-only">Is it good or bad?</legend>
              <SelectCard name={verdictName} value="good" checked={verdict === 'good'} onSelect={() => change({ verdict: 'good' })} title="Good: keep doing this" />
              <SelectCard name={verdictName} value="bad" checked={verdict === 'bad'} onSelect={() => change({ verdict: 'bad' })} title="Bad: change this" />
            </fieldset>
          )}
          <fieldset className="m-0 min-w-0 space-y-1 border-0 p-0">
            {!docked && (
              <>
                <legend className="mb-1 font-medium">About</legend>
                <label className="flex min-h-target items-center gap-3"><input type="radio" ref={about === 'last' ? aboutRadio : undefined} name={aboutName} checked={about === 'last'} onChange={() => change({ about: 'last' })} />The last change</label>
                {about === 'last' && (choices ? <p className="pl-8 text-mut">{choices.last ? taskLabel(choices.last, advanced) : 'Nothing has merged yet.'}</p> : unread)}
                <label className="flex min-h-target items-center gap-3"><input type="radio" ref={about === 'task' ? aboutRadio : undefined} name={aboutName} checked={about === 'task'} onChange={() => change({ about: 'task' })} />A task I pick</label>
                {about === 'task' && !choices && unread}
                {about === 'task' && choices && (choices.tasks.length ? (
                  <select aria-label="Task" value={listedTask} onChange={(e) => change({ taskId: e.target.value })} className="ml-8 w-auto max-w-full">
                    <option value="">Pick a task</option>
                    {choices.tasks.map((task) => <option key={task.id} value={task.id}>{taskLabel(task, advanced)}</option>)}
                  </select>
                ) : <select aria-label="Task" disabled className="ml-8 w-auto"><option>No tasks yet</option></select>)}
                <label className="flex min-h-target items-center gap-3"><input type="radio" ref={about === 'screen' ? aboutRadio : undefined} name={aboutName} checked={about === 'screen'} onChange={() => change({ about: 'screen' })} />Something on the screen</label>
              </>
            )}
            {about === 'screen' && (
              <div className={docked ? 'space-y-1' : 'space-y-1 pl-8'}>
                <Button ref={pickButton} variant="plain" onClick={startPicking}>{picking ? 'Cancel picking' : 'Pick it on the screen'}</Button>
                <p className="text-mut" role="status">{docked ? 'Tap what you mean on the page.' : picking ? 'Press Tab to move to what you mean, then Enter. Escape stops picking.' : picked ? `Picked: ${picked}` : 'Nothing picked yet.'}</p>
              </div>
            )}
          </fieldset>
          {!docked && (
            <>
              <Field label="Say more (optional)">{(c) => <input {...c} type="text" value={note} onChange={(e) => change({ note: e.target.value })} />}</Field>
              {problem && <p role="alert" className="text-bad"><Said {...problem} /></p>}
              <Button type="submit" variant="filled" disabled={busy || !ready} aria-describedby={shownReason ? reasonId : undefined}>{busy ? 'Sending…' : 'Send'}</Button>
              {shownReason && <p id={reasonId} className="text-sm text-mut">{shownReason}</p>}
            </>
          )}
        </form>
      )}
    </SidePanel>
  );
}
