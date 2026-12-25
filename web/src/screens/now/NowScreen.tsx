// Now: is it working, what is stuck, what needs me. Until a project exists it says so, and offers the one next step.
// UX: on a wide screen what is broken comes first, then what needs the owner (Von Restorff: a column beside the board) and
// a board that flows left to right (Jakob's Law). On a phone what needs the owner comes first and what is broken right after
// it (Serial Position Effect: the first thing on a small screen is what is seen). Ask, the figures and the team's moves are
// folded away until wanted (Hick's Law), so what stays open is what needs the owner, what is broken and the board. While
// another project or a new day is read the screen keeps its place, open folds and all (Doherty Threshold: it answers at
// once and does not jump).
import { useCallback, useEffect, useRef, useState } from 'react';
import type { Words as Wording } from '../../../../shared/api.ts';
import type { NowAnswer } from '../../../../shared/now.ts';
import { STOPPABLE } from '../../../../shared/flow.ts';
import type { TaskDetail } from '../../../../shared/task-detail.ts';
import { questionsInScope } from '../../../../shared/questions.ts';
import type { OpenQuestion } from '../../../../shared/questions.ts';
import { words } from '../../../../shared/words.ts';
import { Fold } from '../../components/Fold.tsx';
import { LoadState } from '../../components/LoadState.tsx';
import { api, req, recorded } from '../../lib/api.ts';
import { useNarrow } from '../../lib/narrow.ts';
import { useResource } from '../../lib/resource.ts';
import { ALL_PROJECTS, useScope } from '../../lib/scope.ts';
import { tellRefusal } from '../../lib/tell.ts';
import { toast } from '../../lib/toast.ts';
import { useOnce } from '../../lib/ui.ts';
import { offerUndo, undoChange } from '../../lib/undo.ts';
import { Page } from '../Page.tsx';
import { Detail } from './Detail.tsx';
import { EmptyHome } from './EmptyHome.tsx';
import { JobLogView } from './JobLogView.tsx';
import { Ask } from './Ask.tsx';
import { Board } from './Board.tsx';
import { CopyNotice } from './CopyNotice.tsx';
import { NeedsYou } from './NeedsYou.tsx';
import { SampleBar } from './SampleBar.tsx';
import { TodayLine } from './TodayLine.tsx';
import { Stopped } from './Stopped.tsx';
import { Unshaped } from './Unshaped.tsx';
import { Figures, RedLine, TeamMoves } from './Status.tsx';
import { UntestedLine } from './UntestedLine.tsx';

const TOPICS = ['tasks', 'events', 'loops', 'machines', 'questions'] as const;
const QUESTION_TOPICS = ['questions', 'tasks'] as const;
const DETAIL_TOPICS = ['tasks', 'events', 'loops', 'machines'] as const;

/**
 * One change at a time, as useOnce, but a press that is not sent says so; nothing is queued for later. `press` names the
 * button: the same one again while its own request is on its way says nothing, as that change is being made.
 */
function useSend() {
  const [, once] = useOnce();
  const onItsWay = useRef('');
  return useCallback((press: string, job: () => Promise<void>, busy = 'action_not_sent_busy') => {
    let ran = false;
    const done = once(() => { ran = true; onItsWay.current = press; return job(); });
    // useOnce starts a job at once or never, so this is known here.
    if (!ran && onItsWay.current !== press) toast(words(busy));
    return done;
  }, [once]);
}

/**
 * The chosen project's open questions, answered or dismissed at once: each change offers Undo, and a refusal says why.
 * "Show all projects" goes away when pressed. This part stays on the page while all projects are read, so the keyboard
 * goes to the heading at once.
 */
function Questions() {
  const { data, error, problem, reload } = useResource<{ questions: OpenQuestion[] }>('/api/questions', QUESTION_TOPICS);
  const once = useSend();
  // All of them are read; the project chosen in the top bar only decides which are drawn.
  const [scope, choose] = useScope();
  const scoped = data && questionsInScope(data.questions, scope);
  const heading = useRef<HTMLHeadingElement>(null);

  const send = (id: string, path: 'answer' | 'dismiss', body: unknown, done: Wording) => once(id, async () => {
    try {
      const { changeId, note } = await req<{ changeId: string | null; note?: { plain: string; tech?: string } }>('POST', `/questions/${encodeURIComponent(id)}/${path}`, body, 'action_no_answer');
      // The server adds a note when nothing follows from the answer, so it is said in the same message.
      const said = note ? { plain: `${done.plain} ${note.plain}`, tech: `${done.tech} ${note.tech ?? note.plain}` } : done;
      // "Merge it" has no Undo line (the merge has started; Stop is on the card), so only the answer is said.
      if (changeId) offerUndo(said, () => undoChange(changeId));
      else toast(said);
    } catch (x) {
      tellRefusal(x);
      reload(); // Refused: what is on screen may be out of date.
    }
  });

  return (
    <div className="min-w-0 space-y-2">
      {(error || !data) && <LoadState error={error} problem={problem} onRetry={reload} />}
      {scoped && (
        <NeedsYou questions={scoped.shown} hidden={scoped.hidden} headingRef={heading}
          onShowAll={() => { heading.current?.focus(); choose(ALL_PROJECTS); }}
          onAnswer={(id, choice, text) => { void send(id, 'answer', { choice, ...(text ? { text } : {}) }, words('question_answered', { choice })); }}
          onDismiss={(id) => { void send(id, 'dismiss', {}, words('question_dismissed')); }} />
      )}
    </div>
  );
}

/**
 * The panel of the card pressed. It opens at once under the title of what was pressed, then reads the task from the
 * server, so what it shows is what the engine recorded. Only the actions the server can do are given to it; the others
 * are not drawn. Every change offers Undo.
 */
function CardDetail({ id, title, onClose }: { id: string; title: string; onClose: () => void }) {
  const { data, error, problem, refreshing, reload } = useResource<TaskDetail>(`/api/tasks/${encodeURIComponent(id)}`, DETAIL_TOPICS);
  const once = useSend();
  // Each press of "Open the log" counts, so the view mounts again and reads the newest text.
  const [logOpen, setLogOpen] = useState(0);
  // A failure left from an earlier press (its panel was closed before the answer) is not this read's: wait for the new one.
  const earlier = useRef(!data && error !== null);
  useEffect(() => {
    if (refreshing) { earlier.current = false; return; }
    // Nothing to show and no way to get it: say why and go back to the board.
    if (error && !data && !earlier.current) { toast(problem ?? error, { tone: 'bad' }); onClose(); }
  }, [error, problem, data, refreshing, onClose]);
  if (!data) return <Detail title={title} onClose={onClose} />;

  const top = () => once('top', async () => {
    try {
      const { reply, changeId } = await recorded<{ note: { plain: string; tech?: string } }>('POST', `/tasks/${encodeURIComponent(id)}/top`, {}, 'action_no_answer');
      if (changeId) offerUndo(reply.note, () => undoChange(changeId));
      else toast(reply.note);
    } catch (x) { tellRefusal(x); reload(); }
  });
  const assign = (value: string) => once(`assign:${value}`, async () => {
    try {
      const { reply, changeId } = await recorded<{ note: { plain: string; tech?: string } }>('POST', `/tasks/${encodeURIComponent(id)}/assign`, { to: value }, 'action_no_answer');
      if (changeId) offerUndo(reply.note, () => undoChange(changeId));
      else toast(reply.note);
    } catch (x) { tellRefusal(x); reload(); } // Refused: the choice goes back to what the server holds.
  });
  // Answers whether the server took the hint, so the form keeps the text of one it did not.
  const hint = async (text: string) => {
    let taken = false;
    await once('hint', async () => {
      try {
        const { reply, changeId } = await recorded<{ note: { plain: string; tech?: string } }>('POST', `/tasks/${encodeURIComponent(id)}/hint`, { text }, 'action_no_answer');
        taken = true;
        if (changeId) offerUndo(reply.note, () => undoChange(changeId));
        else toast(reply.note);
      } catch (x) { tellRefusal(x); reload(); }
    }, 'hint_not_sent_busy');
    return taken;
  };
  const stop = () => once('stop', async () => {
    try {
      const { reply, changeId } = await recorded<{ note: { plain: string; tech?: string } }>('POST', `/tasks/${encodeURIComponent(id)}/stop`, {}, 'action_no_answer');
      if (changeId) offerUndo(reply.note, () => undoChange(changeId));
      else toast(reply.note);
    } catch (x) { tellRefusal(x); reload(); } // Refused: the task may have moved on, or it is being added to the project right now.
  });
  const start = () => once('start', async () => {
    try {
      const { reply, changeId } = await recorded<{ note: { plain: string; tech?: string } }>('POST', `/tasks/${encodeURIComponent(id)}/start`, {}, 'action_no_answer');
      if (changeId) offerUndo(reply.note, () => undoChange(changeId));
      else toast(reply.note);
    } catch (x) { tellRefusal(x); reload(); }
  });
  const feedback = (verdict: 'good' | 'bad') => once(verdict, async () => {
    try {
      const { reply, changeId } = await api.sendFeedback({ verdict, about: { kind: 'task', id } }, 'action_no_answer') as { reply: { text: string }; changeId: string | undefined };
      if (changeId) offerUndo(reply.text, () => undoChange(changeId));
      else toast(reply.text);
    } catch (x) { tellRefusal(x); }
  });
  // Nobody can be given a merged or dropped task, nor a hint (no attempt would read it), "Move to top" only reorders the ready
  // ones, and Stop is for a task that waits its turn or is being worked on: a held, shaping or ended one has nothing to stop.
  const ended = data.stage === 'merged' || data.stage === 'dropped';
  return (
    <Detail task={data} onClose={onClose} onFeedback={feedback}
      {...(ended ? {} : { onAssign: (to: string) => { void assign(to); }, onHint: hint })}
      {...(data.stage === 'ready' ? { onTop: () => { void top(); } } : {})}
      {...(STOPPABLE.includes(data.stage) ? { onStop: () => { void stop(); } } : {})}
      {...(data.logJob ? { onLog: () => setLogOpen((n) => Math.abs(n) + 1), ...(logOpen > 0 ? { log: <JobLogView key={`${data.logJob}-${logOpen}`} jobId={data.logJob} onClose={() => setLogOpen(0)} /> } : {}) } : {})}
      {...(data.canStart ? { onStart: () => { void start(); } } : {})} />
  );
}

export function NowScreen() {
  // Asked anew on each draw, so a screen left open overnight moves on to the new day.
  const since = new Date().setHours(0, 0, 0, 0);
  // The project chosen in the top bar; 'all' adds nothing to the question.
  const [scope] = useScope();
  const query = new URLSearchParams({ since: String(since) });
  if (scope !== ALL_PROJECTS) query.set('project', scope);
  const { data, error, problem, reload } = useResource<NowAnswer>(`/api/now?${query}`, TOPICS);
  // The last answer drawn, with the project and the `since` it was asked with.
  const last = useRef<{ answer: NowAnswer; scope: string; since: number } | null>(null);
  useEffect(() => { if (data) last.current = { answer: data, scope, since }; }, [data, scope, since]);
  // It stands in only while the address has no answer yet, and never for the empty page.
  const kept = !data && last.current && last.current.answer.projects !== 0 ? last.current : null;
  // What the board and the rest of this read are drawn from, with its own day: on a new day the old one stays until the new
  // one arrives. Another project's is never drawn as the chosen one's; only the frame around it stays.
  const read = data ? { answer: data, since } : kept?.scope === scope ? kept : null;
  const framed = Boolean(data || kept);
  // A fold with nothing to show yet. No role: the one status line where the board will be says it aloud.
  const waiting = !error && <p className="text-mut">Loading…</p>;
  const [open, setOpen] = useState<{ id: string; title: string } | null>(null);
  const opener = useRef<HTMLElement | null>(null);
  // The title comes from the list that was pressed, so the panel can name the task before it has been read.
  const show = (id: string) => {
    const pressed = read?.answer.cards.find((c) => c.id === id) ?? read?.answer.unshaped?.find((t) => t.id === id);
    opener.current = document.activeElement as HTMLElement | null;
    setOpen({ id, title: pressed?.title ?? '' });
  };
  // Close and Escape give the keyboard back to the card that was pressed.
  const close = useCallback(() => {
    setOpen(null);
    const card = opener.current; opener.current = null;
    if (card?.isConnected) queueMicrotask(() => card.focus());
  }, []);
  // Filling or removing the sample data takes the pressed button off the page, so the keyboard goes to the heading.
  const heading = useRef<HTMLHeadingElement>(null);
  const toHeading = useCallback(() => { heading.current?.focus(); }, []);
  const narrow = useNarrow();
  return (
    <Page title="Now" headingRef={heading}>
      {/* When only the latest read failed, what was read before stays on screen under the reason. */}
      {(error || !framed) && <LoadState error={error} problem={problem} onRetry={reload} />}
      {framed && (data?.projects === 0 ? <EmptyHome onAccepted={toHeading} /> : (
        <>
          <SampleBar onAccepted={toHeading} />
          <CopyNotice />
          {read && <TodayLine cards={read.answer.cards} since={read.since} />}
          {!narrow && read && <RedLine red={read.answer.red} />}
          {!narrow && read && <UntestedLine untested={read.answer.untested} />}
          <div className="grid items-start gap-4 wide:grid-cols-[18.75rem_minmax(0,1fr)]">
            <div className="min-w-0 space-y-4">
              <Questions />
              {narrow && read && <RedLine red={read.answer.red} />}
              {narrow && read && <UntestedLine untested={read.answer.untested} />}
              {read && <Unshaped tasks={read.answer.unshaped} onOpen={show} />}
              {read && <Stopped tasks={read.answer.stopped} reload={reload} />}
              <Fold title="Ask"><Ask since={since} titled={false} /></Fold>
            </div>
            {read ? <Board cards={read.answer.cards} onOpen={show} since={read.since} /> : !error && <LoadState error={null} />}
          </div>
          <Fold title="Figures">{read ? <Figures figures={read.answer.figures} /> : waiting}</Fold>
          <Fold title="Team's moves" count={read?.answer.moves.length}>{read ? <TeamMoves moves={read.answer.moves} since={read.since} titled={false} /> : waiting}</Fold>
        </>
      ))}
      {open && <CardDetail key={open.id} id={open.id} title={open.title} onClose={close} />}
    </Page>
  );
}
