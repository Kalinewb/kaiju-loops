// The Ask box on Now, under "Needs you": the input "Ask, or add an idea…", three plain buttons ("Why is it waiting?",
// "Merged today", "Failed today") and the answer under them. Typed text is told apart by shared/ask.ts: a question is
// answered, anything else is an idea (Postel's Law); a wrong reading never loses an idea. While an idea is being sent the
// input is read-only and the box says so, so no typed word is lost. What is in the input, and an idea's words waiting under
// it, are kept on this device (lib/drafts.ts): another screen or a page load loses nothing (Zeigarnik, Postel).
// UX: Mental Model (every wait has a cause, and the answer names it), Hick's Law (three choices), Cognitive Load (five
// titles, then "and N more"). A plain panel, not a chat: no bubbles, no history. Asked only when pressed; while open it is
// read on the topics that change it, so it stays true. A failed read shows its reason here and touches nothing else.
import { useId, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import type { Words } from '../../../../shared/api.ts';
import { ASK_BUTTONS, ASK_QUESTIONS, UNKNOWN_QUESTION, classifyTyped } from '../../../../shared/ask.ts';
import type { AskAnswer, AskGroup, AskQuestion } from '../../../../shared/ask.ts';
import { SentenceText, ideaSentence } from '../../app/IdeaPanel.tsx';
import { Button } from '../../components/Button.tsx';
import { LoadState } from '../../components/LoadState.tsx';
import { Paged } from '../../components/Paged.tsx';
import { Said } from '../../components/Words.tsx';
import { useAppearance } from '../../lib/appearance.ts';
import { useMode } from '../../lib/mode.ts';
import { api, bothWords } from '../../lib/api.ts';
import { askDraft, useDraft, useSend, type Sentence } from '../../lib/drafts.ts';
import { useResource } from '../../lib/resource.ts';
import { ALL_PROJECTS, useProjectChoices, useScope } from '../../lib/scope.ts';
import { offerUndo, undoChange } from '../../lib/undo.ts';
import { Field } from '../../components/Field.tsx';

const TOPICS = ['tasks', 'loops', 'events', 'machines'] as const;
/** Titles shown before "and N more", and the titles on a page in E-ink. */
const SHOWN = 5;
const SENDING: Words = { tech: 'sending the idea', plain: 'Sending…' };

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

function Wording({ t }: { t: Words }) {
  return useMode() === 'simple' ? <>{t.plain}</> : <span className="mono">{t.tech}</span>;
}

/** `oneProject`: the answer is about the chosen project, named once above, so no group or title names a project. */
function Group({ group: g, q, oneProject }: { group: AskGroup; q: AskQuestion; oneProject: boolean }) {
  const simple = useMode() === 'simple';
  const eink = useAppearance()[0] === 'eink';
  // Elsewhere five titles are shown; in E-ink every listed title is, in pages.
  const titles = eink ? g.tasks : g.tasks.slice(0, SHOWN);
  const more = g.taskCount - titles.length;
  return (
    <li className="space-y-1">
      <p className="font-medium">
        <span className="figures">{q === 'failed' ? `${plural(g.count, 'try', 'tries')} on ${plural(g.taskCount, 'task', 'tasks')}` : plural(g.count, 'task', 'tasks')}</span>: <Wording t={g.text} />
      </p>
      {!oneProject && <p className="text-sm text-mut">{g.projectName ?? 'All projects'}</p>}
      <Paged items={titles} pageSize={SHOWN} label={`Tasks: ${g.text.plain}`}>
        {(x) => <span className="block">{!simple && <span className="mono">{x.id} · </span>}{x.title}{x.mergedSince && <span className="text-mut"> · {simple ? 'merged since' : 'merged_since'}</span>}{!oneProject && g.projectName === null && <span className="text-mut"> · {x.projectName}</span>}</span>}
      </Paged>
      {more > 0 && <p className="text-sm text-mut">and {more} more</p>}
    </li>
  );
}

/** `projectName` stays out while the chosen project's name is not known yet. */
function Answer({ answer, oneProject, projectName }: { answer: AskAnswer; oneProject: boolean; projectName?: string }) {
  return (
    <div role="status" className="box space-y-3 p-3 [overflow-wrap:anywhere]">
      <div>
        <p className="font-medium"><Wording t={answer.lead} /></p>
        {oneProject && projectName && <p className="text-sm text-mut">{projectName}</p>}
      </div>
      {answer.groups.length > 0 && <ul aria-label="Reasons" className="space-y-3">{answer.groups.map((g, i) => <Group key={i} group={g} q={answer.q} oneProject={oneProject} />)}</ul>}
    </div>
  );
}

/** The answer to one question, read while it is open on the topics that change it. A failed read shows its reason and touches nothing else. */
function Panel({ q, since, scope, onClose }: { q: AskQuestion; since: number; scope: string; onClose: () => void }) {
  // The top bar's choice goes along, so the answer covers the same projects as the board beside it.
  const oneProject = scope !== ALL_PROJECTS;
  const project = oneProject ? `&project=${encodeURIComponent(scope)}` : '';
  const projectName = useProjectChoices().projects.find((p) => p.id === scope)?.name;
  const { data, error, problem, reload } = useResource<AskAnswer>(`/api/ask?q=${q}&since=${since}${project}`, TOPICS);
  return (
    <div className="space-y-2">
      {/* When only the latest read failed, what was read before stays on screen under the reason. */}
      {(error || !data) && <LoadState error={error} problem={problem} onRetry={reload} />}
      {data && data.q === q && <Answer answer={data} oneProject={oneProject} projectName={projectName} />}
      <Button variant="quiet" onClick={onClose}>Close</Button>
    </div>
  );
}

/** `titled` is off where a Fold around the box already carries its title. */
export function Ask({ since, titled = true }: { since: number; titled?: boolean }) {
  const heading = useId();
  // The top bar's choice: questions ask about it and an idea goes to it.
  const [scope] = useScope();
  const [shown, setShown] = useState<AskQuestion | null>(null);
  // The input's words, and those of an idea taken back while the input held others, are kept (lib/drafts.ts).
  const [{ text, back }, change] = useDraft(askDraft, () => setSaved(null));
  // What the input holds right now, for the code that runs when an answer arrives long after the press.
  const typed = useRef(text);
  typed.current = text;
  const write = (value: string) => { typed.current = value; change({ text: value }); };
  // The text that was asked as a question: while it stands, "Add it as an idea" is offered.
  const [asked, setAsked] = useState(false);
  const [note, setNote] = useState('');
  const [saved, setSaved] = useState<Sentence | null>(null); // the sentence after a sent idea; null when there is none
  // A send goes on when the owner leaves Now, so the box they come back to says so, and why it failed (lib/drafts.ts).
  const { busy, problem, send: sendOnce } = useSend(askDraft);
  const input = useRef<HTMLInputElement>(null);
  const openers = useRef<Partial<Record<AskQuestion, HTMLButtonElement | null>>>({});
  const open = (q: AskQuestion) => { setShown(q); setNote(''); };
  // The button that opened the answer is still there, so the keyboard goes back to it.
  const close = (q: AskQuestion) => () => { setShown(null); openers.current[q]?.focus(); };

  const addIdea = (idea: string) => sendOnce(async () => {
    const sent = idea.trim();
    if (!sent) return;
    const { reply, changeId } = await api.sendIdea(scope === ALL_PROJECTS ? { text: sent } : { text: sent, project: scope });
    // Only what was sent is cleared away: other words in the input were not sent, so they stay and nothing says "Saved".
    const unchanged = typed.current === idea;
    askDraft.sent({ text: idea, back: '' });
    if (!unchanged) return;
    setAsked(false); setNote(''); setShown(null); setSaved(ideaSentence(reply.note));
    // Undo takes the idea back and puts the words back in the input. If other words are there, they stay and the idea's
    // words wait on a line under the input (replacing any earlier one), so neither is lost.
    if (changeId) offerUndo('Idea added.', async () => { await undoChange(changeId); askDraft.restore({ text: sent, back: '' }); }, 'Idea taken back.');
  }, bothWords);

  const send = (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    const t = classifyTyped(text);
    setSaved(null); askDraft.sending.dismiss();
    if (t.kind === 'empty') return;
    if (t.kind !== 'idea') change({ back: '' });
    if (t.kind === 'idea') { void addIdea(text); return; }
    setAsked(true);
    if (t.kind === 'question') { open(t.q); return; }
    setShown(null); setNote(UNKNOWN_QUESTION);
  };

  const chip = (q: AskQuestion) => (
    <Button key={q} ref={(el) => { openers.current[q] = el; }} aria-expanded={shown === q} onClick={() => { setSaved(null); open(q); }}>{ASK_BUTTONS[q]}</Button>
  );

  return (
    <section aria-labelledby={titled ? heading : undefined} data-pick="the Ask box" className="min-w-0 space-y-2">
      {titled && <h2 id={heading} className="text-lg">Ask</h2>}
      <form className="space-y-2" onSubmit={send}>
        <Field label="Ask, or add an idea…" error={problem && <Said {...problem} />}>
          {(c) => <input {...c} ref={input} type="text" readOnly={busy} value={text} onChange={(e) => { write(e.target.value); setAsked(false); setNote(''); }} />}
        </Field>
        <div className="flex flex-wrap items-center gap-2">
          <Button type="submit">Send</Button>
          {busy && <span role="status"><Wording t={SENDING} /></span>}
        </div>
      </form>
      <div className="flex flex-wrap gap-2">{ASK_QUESTIONS.map(chip)}</div>
      {note && <p role="status" className="text-sm">{note}</p>}
      {/* This button goes away once the idea is saved, so the keyboard moves to the input first. */}
      {asked && <Button onClick={() => { input.current?.focus(); void addIdea(text); }}>Add it as an idea</Button>}
      {saved && <p role="status"><SentenceText s={saved} /></p>}
      {/* The idea's line is a polite live region that is always in the page (empty and out of the layout until an idea is
          taken back), so a screen reader says the words when they appear. The button sits beside it, not inside it. */}
      <div className={back ? 'flex flex-wrap items-center gap-2' : 'sr-only'}>
        <p aria-live="polite" aria-atomic="true" className="min-w-0 [overflow-wrap:anywhere]">{back && <>Your idea: {back}</>}</p>
        {back && <Button onClick={() => { change({ text: text.trim() ? `${text} ${back}` : back, back: '' }); input.current?.focus(); }}>Put it back</Button>}
      </div>
      {shown && <Panel q={shown} since={since} scope={scope} onClose={close(shown)} />}
    </section>
  );
}
