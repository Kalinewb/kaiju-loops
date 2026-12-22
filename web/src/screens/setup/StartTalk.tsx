// "What do you want to build?" on Add a project (PRODUCT.md "Starting a project" and "Dry run"): type an idea, answer a few
// questions, read a plain summary. Only the question agent runs, and the summary changes no setting. Nothing is read until
// a draft exists, and a talk left half-way is picked up again (UX: Zeigarnik effect). A wait says what it is (Doherty).
import { useEffect, useId, useRef, useState } from 'react';
import { usd } from '../../../../shared/insights.ts';
import { Button } from '../../components/Button.tsx';
import { Field } from '../../components/Field.tsx';
import { Words } from '../../components/Words.tsx';
import { ApiError, req } from '../../lib/api.ts';
import { useMode } from '../../lib/mode.ts';
import { useResource } from '../../lib/resource.ts';
import { useOnce } from '../../lib/ui.ts';

/** What GET and POST /api/projects/:id/start-talk answer (server/engine/start-job.ts). */
interface Talk {
  state: 'none' | 'waiting' | 'thinking' | 'questions' | 'summary' | 'failed';
  idea: string;
  questions: string[];
  summary: { name: string; text: string; first_steps: string[] } | null;
  failure: { tech: string; plain: string } | null;
  /** Why the round has not been picked up yet; only while 'waiting'. */
  wait?: { tech: string; plain: string };
  cost_usd: number;
}
type Message = { idea: string } | { answers: string[] } | { again: true };

const BOX = 'w-full min-h-target rounded-ui border border-field bg-panel px-3 py-2';

/** Why a button cannot be pressed, beside it and read out with it. */
function Reasoned({ why, onPress, children }: { why: string | null; onPress: () => void; children: string }) {
  const id = useId();
  return (
    <div className="flex flex-wrap items-center gap-3">
      <Button disabled={why !== null} aria-describedby={why ? id : undefined} onClick={onPress}>{children}</Button>
      {why && <span id={id} className="text-sm text-mut">{why}</span>}
    </div>
  );
}

export function StartTalk({ draftId, ensureDraft }: { draftId: string | null; ensureDraft: () => Promise<string> }) {
  const url = draftId ? `/api/projects/${encodeURIComponent(draftId)}/start-talk` : null;
  const read = useResource<Talk>(url, ['loops', 'machines']);
  const advanced = useMode() === 'advanced';
  const [busy, once] = useOnce();
  const [typed, setTyped] = useState<string | null>(null);
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const [refused, setRefused] = useState<string | null>(null);
  // What the last message was answered with, shown until the talk has been read again.
  const [sent, setSent] = useState<{ id: string; talk: Talk; over: Talk | undefined } | null>(null);
  const latest = useRef(read.data);
  latest.current = read.data;

  const talk = url ? (sent && sent.id === draftId && sent.over === read.data ? sent.talk : read.data) : undefined;
  const state = talk?.state ?? 'none';
  const idea = typed ?? talk?.idea ?? '';
  const questions = talk?.questions ?? [];
  const thinking = state === 'waiting' || state === 'thinking';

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
  }, [state, asked]);

  const send = (message: Message) => once(async () => {
    setRefused(null);
    try {
      const id = await ensureDraft();
      const reply = await req<Talk>('POST', `/projects/${encodeURIComponent(id)}/start-talk`, message);
      waited.current = true;
      setSent({ id, talk: reply, over: latest.current });
      if ('answers' in message) setAnswers({});
    } catch (x) {
      const tech = x instanceof ApiError ? (x.body as { tech?: string } | undefined)?.tech : undefined;
      setRefused(advanced && tech ? tech : (x as Error).message);
    }
  });

  const whyNoAsk = busy ? 'Sending…'
    : thinking ? 'Wait for the reply first.'
      : !idea.trim() ? 'Type your idea first.'
        : state !== 'none' && idea.trim() === talk?.idea ? 'Change your idea to ask again.'
          : null;
  const whyNoAnswers = busy ? 'Sending…' : questions.some((q) => !answers[q]?.trim()) ? 'Answer every question first.' : null;

  return (
    <section aria-labelledby="start-talk" className="box space-y-3 p-5">
      <h2 id="start-talk" className="text-lg">What do you want to build?</h2>
      <textarea aria-labelledby="start-talk" aria-describedby="start-talk-only" rows={3} className={BOX} value={idea} onChange={(e) => setTyped(e.target.value)} />
      <p id="start-talk-only" className="text-sm text-mut">Only the question agent runs, on a small model. Nothing else is started.</p>
      <Reasoned why={whyNoAsk} onPress={() => send({ idea })}>Ask me questions</Reasoned>
      {refused && <p role="alert" className="text-bad">{refused}</p>}
      {url && !talk && read.state === 'error' && (
        <div className="flex flex-wrap items-center gap-3">
          <p role="status">The questions about your idea could not be loaded. {read.error}</p>
          <Button onClick={read.reload}>Load again</Button>
        </div>
      )}
      {thinking && (
        <div role="status">
          <p>Thinking of questions</p>
          {state === 'waiting' && talk?.wait && <p className="text-mut"><Words t={talk.wait} /></p>}
        </div>
      )}
      {state === 'questions' && (
        <div className="space-y-3">
          {questions.map((q, i) => (
            <Field key={q} label={q}>
              {(c) => <textarea {...c} ref={i === 0 ? first : undefined} rows={2} className={BOX} value={answers[q] ?? ''} onChange={(e) => { const v = e.target.value; setAnswers((a) => ({ ...a, [q]: v })); }} />}
            </Field>
          ))}
          <Reasoned why={whyNoAnswers} onPress={() => send({ answers: questions.map((q) => answers[q]) })}>Send answers</Reasoned>
        </div>
      )}
      {state === 'summary' && talk?.summary && (
        <div className="space-y-2">
          <h3 ref={summaryHeading} tabIndex={-1} className="font-medium">{talk.summary.name}</h3>
          <p>{talk.summary.text}</p>
          <p>First steps:</p>
          <ol className="list-decimal pl-6">{talk.summary.first_steps.map((step, i) => <li key={i}>{step}</li>)}</ol>
          <p>Nothing else was started. {talk.cost_usd > 0 ? `Cost: ${usd(talk.cost_usd, true)}.` : 'No cost was reported.'}</p>
        </div>
      )}
      {state === 'failed' && talk?.failure && (
        <div className="space-y-2">
          <p role="status"><Words t={talk.failure} /></p>
          <Reasoned why={busy ? 'Sending…' : null} onPress={() => send({ again: true })}>Try again</Reasoned>
        </div>
      )}
    </section>
  );
}
