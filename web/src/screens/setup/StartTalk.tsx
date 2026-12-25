// "What do you want to build?" on Add a project (PRODUCT.md "Starting a project" and "Dry run"): type an idea, answer a few
// questions, read a plain summary. An earlier answer can be changed (StartAnswers.tsx). While a message still waits it can be
// taken back. Only the question agent runs. The summary changes nothing until "Use this summary" is pressed, which fills in
// the project and offers Undo (UX: Tesler's Law, nothing known is typed twice). Under a summary,
// "Choose a look" (ChooseLook.tsx) offers example screens, and once one is chosen "Try the mock" (TryMock.tsx) follows. Nothing
// is read until a draft exists, and a talk left half-way is picked up again (UX: Zeigarnik effect). A wait says what it is (Doherty),
// and a message that gets no answer ends with the reason, after which the talk is read again.
import { useEffect, useId, useRef, useState } from 'react';
import { START_MAX_SECONDS } from '../../../../shared/start-talk.ts';
import type { Answered, SentAnswer } from '../../../../shared/start-talk.ts';
import { Button } from '../../components/Button.tsx';
import { Words } from '../../components/Words.tsx';
import { bothWords, req, rereadIfUnanswered } from '../../lib/api.ts';
import { useMode } from '../../lib/mode.ts';
import { markStale, useResource } from '../../lib/resource.ts';
import { toast } from '../../lib/toast.ts';
import { useOnce } from '../../lib/ui.ts';
import { offerUndo, undoChange } from '../../lib/undo.ts';
import { ChooseLook, costLine, CoversAll, failedCostSaid } from './ChooseLook.tsx';
import { Confirm } from './Confirm.tsx';
import { Promises } from './Promises.tsx';
import { BOX, Reasoned, Refusal, ReplyField, StartAnswers, toSend } from './StartAnswers.tsx';
import type { Refused, Reply } from './StartAnswers.tsx';
import { TryMock } from './TryMock.tsx';

/** What GET and POST /api/projects/:id/start-talk answer (server/engine/start-job.ts). */
interface Talk {
  state: 'none' | 'waiting' | 'thinking' | 'questions' | 'summary' | 'failed';
  idea: string;
  answered: Answered[];
  questions: string[];
  summary: { name: string; text: string; first_steps: string[]; assumptions?: string[] } | null;
  failure: { tech: string; plain: string } | null;
  /** Why the round has not been picked up yet; only while 'waiting'. */
  wait?: { code: string; tech: string; plain: string };
  cost_usd: number;
  /** Present only when some of that work reported no price, so `cost_usd` leaves it out. */
  cost_partial?: true;
}
/** What POST /api/projects/:id/start-talk/use answers (server/routes/project-start.ts). */
interface Used { changeId: string | null; note: { tech: string; plain: string } }
type Message = { idea: string } | { answers: SentAnswer[] } | { change: { question: string; answer: SentAnswer } } | { again: true };

const NO_REPLY: Reply = { text: '', decide: false };

/** The refusals but the ones that `drop` picks. */
const without = (all: Record<string, Refused>, drop: (question: string, refused: Refused) => boolean) =>
  Object.fromEntries(Object.entries(all).filter(([question, refused]) => !drop(question, refused)));

/** The waits that no computer is working through, so the page must not say one is thinking. */
const HELD = ['start_wait_machine', 'start_wait_slots'];
/** What a waited-for talk turns into. */
const ARRIVED = ['questions', 'summary', 'failed'];

type Both = ReturnType<typeof bothWords>;

/** The server's words for a failure: one sentence, or both wordings when it gave two. */
const said = (t: Both) => (t.tech === t.plain ? t.plain : <Words t={t} />);

/** Fills the project in from the summary. The refusal line belongs to the caller, so it stays when the talk is read again. */
function UseSummary({ draftId, advanced, onRefused }: { draftId: string; advanced: boolean; onRefused: (why: Both | null) => void }) {
  const [busy, once] = useOnce();
  const note = useId();
  const button = useRef<HTMLButtonElement>(null);
  // A button that is switched off loses the keyboard, so it gets it back, unless the person has moved on meanwhile.
  const giveBack = useRef(false);
  useEffect(() => {
    if (busy || !giveBack.current) return;
    giveBack.current = false;
    const at = document.activeElement;
    if (!at || at === document.body || at === button.current) button.current?.focus();
  }, [busy]);
  const use = () => once(async () => {
    onRefused(null);
    try {
      const done = await req<Used>('POST', `/projects/${encodeURIComponent(draftId)}/start-talk/use`, undefined, 'action_no_answer');
      const text = advanced ? done.note.tech : done.note.plain;
      const { changeId } = done;
      if (changeId) offerUndo(text, () => undoChange(changeId));
      else toast(text);
      giveBack.current = true;
      markStale('loops'); // the name and stage below, at once
    } catch (x) {
      onRefused(bothWords(x));
      rereadIfUnanswered(x);
    }
  });
  return (
    <div className="flex flex-wrap items-center gap-3">
      <Button ref={button} disabled={busy} aria-describedby={note} onClick={use}>Use this summary</Button>
      <span id={note} className="text-sm text-mut">Fills in the name and the stage below, and adds the first steps as goals. Nothing is started.</span>
    </div>
  );
}

export function StartTalk({ draftId, ensureDraft }: { draftId: string | null; ensureDraft: () => Promise<string> }) {
  const url = draftId ? `/api/projects/${encodeURIComponent(draftId)}/start-talk` : null;
  const read = useResource<Talk>(url, ['loops', 'machines']);
  const advanced = useMode() === 'advanced';
  const [busy, once] = useOnce();
  const [typed, setTyped] = useState<string | null>(null);
  const [answers, setAnswers] = useState<Record<string, Reply>>({});
  // The line under the idea. `stop`: it refused "Take it back", so it is only true until the reply arrives. `unanswered`: a
  // message got no answer, so it is no longer in doubt once a wait that the next read showed has ended.
  const [refused, setRefused] = useState<{ why: Both; stop?: boolean; unanswered?: boolean } | null>(null);
  // Why a change of an earlier answer was refused, by its question. Each is shown in that answer's line.
  const [notChanged, setNotChanged] = useState<Record<string, Refused>>({});
  // Why "Use this summary" was refused. A new object each time, so the same words take the keyboard again.
  const [notUsed, setNotUsed] = useState<{ why: Both } | null>(null);
  const notUsedLine = useRef<HTMLParagraphElement>(null);
  useEffect(() => { if (notUsed) notUsedLine.current?.focus(); }, [notUsed]);
  // What the last message was answered with, shown until the talk has been read again.
  const [sent, setSent] = useState<{ id: string; talk: Talk; over: Talk | undefined } | null>(null);
  // Where the keyboard goes once a message was taken back, or was refused. A new object each time.
  const [back, setBack] = useState<{ to: 'idea' | 'question' | 'refusal' | 'change' } | null>(null);
  const latest = useRef(read.data);
  latest.current = read.data;

  const talk = url ? (sent && sent.id === draftId && sent.over === read.data ? sent.talk : read.data) : undefined;
  const state = talk?.state ?? 'none';
  const idea = typed ?? talk?.idea ?? '';
  const questions = talk?.questions ?? [];
  const thinking = state === 'waiting' || state === 'thinking';
  const held = state === 'waiting' && HELD.includes(talk?.wait?.code ?? '');
  // With answers the app may sum up instead of asking more, so the line speaks of the answers.
  const working = talk?.answered.length
    ? (held ? 'Your answers are waiting to be read' : 'Thinking about your answers')
    : (held ? 'Your idea is waiting to be asked' : 'Thinking of questions');

  // When what was being waited for arrives, the keyboard moves to it. A talk that was already there when the page opened
  // moves nothing.
  const waited = useRef(false);
  const first = useRef<HTMLTextAreaElement>(null);
  const summaryHeading = useRef<HTMLHeadingElement>(null);
  const asked = questions.join('\n');
  useEffect(() => {
    if (thinking) { waited.current = true; return; }
    if (!waited.current || state === 'none') return;
    if (state === 'questions') first.current?.focus();
    else if (state === 'summary') summaryHeading.current?.focus();
    waited.current = false;
    setRefused((line) => (line?.unanswered ? null : line));
    setNotChanged((all) => without(all, (_, line) => !!line.unanswered));
  }, [state, asked]);

  const ideaBox = useRef<HTMLTextAreaElement>(null);
  const refusedLine = useRef<HTMLParagraphElement>(null);
  // The "Change" button of the question whose change was taken back.
  const changeButton = useRef<HTMLButtonElement>(null);
  const [changed, setChanged] = useState<string | null>(null);
  useEffect(() => {
    if (back) ({ idea: ideaBox, question: first, refusal: refusedLine, change: changeButton })[back.to].current?.focus();
  }, [back]);
  // After the effect above, so a line that has the keyboard, or holds what has it, hands it on before it goes.
  useEffect(() => {
    if (!refused?.stop || !ARRIVED.includes(state)) return;
    if (refusedLine.current?.contains(document.activeElement)) (first.current ?? summaryHeading.current ?? ideaBox.current)?.focus();
    setRefused(null);
  }, [refused, state]);

  /** What was sent goes back where it was typed. Anything typed since then stays. */
  const putBack = (waiting: Talk, asAnswers: boolean) => {
    if (asAnswers) {
      const was = Object.fromEntries(waiting.answered.map((a): [string, Reply] => [a.question, a.decide ? { text: '', decide: true } : { text: a.answer, decide: false }]));
      setAnswers((now) => ({ ...was, ...now }));
    } else if (!waiting.answered.length) setTyped((now) => now || waiting.idea);
  };

  const takeBack = (waiting: Talk) => once(async () => {
    setRefused(null);
    setBack(null);
    try {
      const id = draftId!;
      const reply = await req<Talk>('POST', `/projects/${encodeURIComponent(id)}/start-talk`, { stop: true }, 'action_no_answer');
      // What was waited for will not come, so its arrival must not move the keyboard.
      waited.current = false;
      setSent({ id, talk: reply, over: latest.current });
      setNotChanged({});
      // A change of an earlier answer leaves as many answers as there were, one of them different: the old one shows again.
      const undone = waiting.answered.length === reply.answered.length
        ? waiting.answered.find((a, i) => a.answer !== reply.answered[i].answer || a.decide !== reply.answered[i].decide) : undefined;
      if (undone) {
        setChanged(undone.question);
        setBack({ to: 'change' });
        return;
      }
      const answered = waiting.answered.length > reply.answered.length && reply.state === 'questions';
      putBack(waiting, answered);
      setBack({ to: answered ? 'question' : 'idea' });
    } catch (x) {
      setRefused({ why: bothWords(x), stop: true });
      setBack({ to: 'refusal' });
      if (!rereadIfUnanswered(x)) read.reload();
      // It may have been taken back, and then the boxes show again, so they must not be empty.
      else putBack(waiting, waiting.answered.length > 0);
    }
  });

  const send = (message: Message, taken?: () => void) => once(async () => {
    setBack(null);
    setRefused(null);
    setNotUsed(null);
    const change = 'change' in message ? message.change.question : null;
    if (change !== null) setNotChanged((all) => without(all, (q) => q === change));
    try {
      const id = await ensureDraft();
      const reply = await req<Talk>('POST', `/projects/${encodeURIComponent(id)}/start-talk`, message, 'action_no_answer');
      waited.current = true;
      setSent({ id, talk: reply, over: latest.current });
      if ('answers' in message) setAnswers({});
      setNotChanged({});
      taken?.();
    } catch (x) {
      const line = { why: bothWords(x), unanswered: rereadIfUnanswered(x) };
      if (change === null) setRefused(line);
      else setNotChanged((all) => ({ ...all, [change]: { ...line, fresh: true } }));
    }
  });

  const replyTo = (q: string) => answers[q] ?? NO_REPLY;
  const reply = (q: string, to: Reply) => setAnswers((a) => ({ ...a, [q]: to }));

  const whyNoAsk = busy ? 'Sending…'
    : thinking ? 'Wait for the reply first.'
      : !idea.trim() ? 'Type your idea first.'
        : state !== 'none' && idea.trim() === talk?.idea ? 'Change your idea to ask again.'
          : null;
  const whyNoAnswers = busy ? 'Sending…' : questions.some((q) => !replyTo(q).decide && !replyTo(q).text.trim()) ? 'Answer every question first.' : null;

  return (
    <>
      <section aria-labelledby="start-talk" className="box space-y-3 p-5">
        <h2 id="start-talk" className="text-lg">What do you want to build?</h2>
        <textarea ref={ideaBox} aria-labelledby="start-talk" aria-describedby="start-talk-only" rows={3} className={BOX} value={idea} onChange={(e) => setTyped(e.target.value)} />
        <p id="start-talk-only" className="text-sm text-mut">Only the question agent runs, on a small model. Nothing else is started.</p>
        <Reasoned why={whyNoAsk} onPress={() => send({ idea })}>Ask me questions</Reasoned>
        {refused && <p ref={refusedLine} role="alert" tabIndex={-1} className="text-bad">{said(refused.why)}</p>}
        {/* A refused change whose question is gone has no line to stand in, so it is told here. */}
        {Object.entries(without(notChanged, (q) => !!talk?.answered.some((a) => a.question === q))).map(([q, line]) => <Refusal key={q} refused={line} />)}
        {url && !talk && read.state === 'error' && (
          <div className="flex flex-wrap items-center gap-3">
            <p role="status">The questions about your idea could not be loaded. {read.problem && said(read.problem)}</p>
            <Button onClick={read.reload}>Load again</Button>
          </div>
        )}
        {/* The summary is in two parts with the answers between them. The list keeps its own place among these lines, so
            what is half typed in it stays when the state changes. */}
        {state === 'summary' && talk?.summary && (
          <div className="space-y-2">
            <h3 ref={summaryHeading} tabIndex={-1} className="font-medium">{talk.summary.name}</h3>
            <p>{talk.summary.text}</p>
            <p>First steps:</p>
            <ol className="list-decimal pl-6">{talk.summary.first_steps.map((step, i) => <li key={i}>{step}</li>)}</ol>
          </div>
        )}
        {thinking && (
          <div className="flex flex-wrap items-center gap-3">
            <div role="status">
              <p>{working}</p>
              {state === 'waiting' && talk?.wait && <p className="text-mut"><Words t={talk.wait} /></p>}
            </div>
            {state === 'waiting' && talk && <Button onClick={() => takeBack(talk)}>Take it back</Button>}
          </div>
        )}
        {state === 'thinking' && <p>A computer is thinking about what you wrote. This takes at most {START_MAX_SECONDS / 60} minutes. You can leave this page and come back.</p>}
        {!!talk?.answered.length && (
          <StartAnswers answered={talk.answered} busy={busy} thinking={thinking} focusOn={changed} buttonRef={changeButton}
            onSend={(question, answer, taken) => send({ change: { question, answer } }, taken)}
            refused={notChanged} onKeep={(question) => setNotChanged((all) => without(all, (q) => q === question))} />
        )}
        {state === 'questions' && (
          <div className="space-y-3">
            {questions.map((q, i) => <ReplyField key={q} question={q} value={replyTo(q)} onChange={(to) => reply(q, to)} box={i === 0 ? first : undefined} />)}
            <Reasoned why={whyNoAnswers} onPress={() => send({ answers: questions.map((q) => toSend(replyTo(q))) })}>Send answers</Reasoned>
          </div>
        )}
        {state === 'summary' && talk?.summary && (
          <div className="space-y-2">
            {!!talk.summary.assumptions?.length && (
              <>
                <h3 className="font-medium">What we assumed</h3>
                <ul className="list-disc pl-6">{talk.summary.assumptions.map((line, i) => <li key={i}>{line}</li>)}</ul>
                <p>{talk.answered.length ? 'If one is wrong, press "Change" at an answer above, or change your idea and ask again.' : 'If one is wrong, change your idea above and ask again.'}</p>
            </>
          )}
          <p>{costLine(talk.cost_usd, talk.cost_partial)}</p>
          <CoversAll cost={talk.cost_usd} partial={talk.cost_partial} />
          {draftId && <UseSummary key={draftId} draftId={draftId} advanced={advanced} onRefused={(why) => setNotUsed(why === null ? null : { why })} />}
        </div>
      )}
      {notUsed && <p ref={notUsedLine} role="alert" tabIndex={-1} className="text-bad">{said(notUsed.why)}</p>}
      {state === 'failed' && talk?.failure && (
        <div className="space-y-2">
          <p role="status"><Words t={talk.failure} /></p>
          <Reasoned why={busy ? 'Sending…' : null} onPress={() => send({ again: true })}>Try again</Reasoned>
          {failedCostSaid(talk.cost_usd, talk.cost_partial) && <p>{costLine(talk.cost_usd, talk.cost_partial)}</p>}
          <CoversAll cost={talk.cost_usd} partial={talk.cost_partial} />
        </div>
      )}
    </section>
    {state === 'summary' && talk?.summary && draftId && <ChooseLook key={draftId} draftId={draftId} />}
    {state === 'summary' && talk?.summary && draftId && <TryMock key={`mock:${draftId}`} draftId={draftId} />}
    {state === 'summary' && talk?.summary && draftId && <Promises key={`promises:${draftId}`} draftId={draftId} />}
    {state === 'summary' && talk?.summary && draftId && <Confirm key={`confirm:${draftId}`} draftId={draftId} />}
    </>
  );
}
