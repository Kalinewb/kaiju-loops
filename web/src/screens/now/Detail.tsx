// A card's detail, beside the board: where the task is on its way, what was tried, who has it and what you can do.
// UX: the context stays on screen (Working Memory), the strip shows progress towards the end, few actions with
// the dangerous one apart at the far end (Hick, Fitts), and who has the task comes with the reason. Props only; no
// confirmation dialogs: whoever mounts this offers Undo.
// A half-written hint is unfinished work and is kept on this device by task id (Zeigarnik, `kept-texts.ts`): closing the
// panel, another card, another screen or a page load loses nothing. It goes once the server has taken it.
import { useState } from 'react';
import type { ReactNode } from 'react';
import { PRIORITY_LETTER } from '../../../../shared/board.ts';
import { HINT_MAX, taskSteps } from '../../../../shared/task-detail.ts';
import type { TaskDetail } from '../../../../shared/task-detail.ts';
import type { Words as Wording } from '../../../../shared/api.ts';
import type { Stage } from '../../../../shared/flow.ts';
import { words } from '../../../../shared/words.ts';
import { Button } from '../../components/Button.tsx';
import { Field } from '../../components/Field.tsx';
import { Fold } from '../../components/Fold.tsx';
import { LoadState } from '../../components/LoadState.tsx';
import { Paged } from '../../components/Paged.tsx';
import { SidePanel } from '../../components/SidePanel.tsx';
import { Words } from '../../components/Words.tsx';
import { useMode } from '../../lib/mode.ts';
import { cx } from '../../lib/ui.ts';
import { keptTexts, withText } from './kept-texts.ts';

const hints = keptTexts('vibmngr-draft-hints');
// Read again right before the write, so a hint of another task kept meanwhile is not lost.
const keepHint = (id: string, text: string) => hints.write(withText(hints.read(), id, text));

/** Closing is always there. Every other action is given only when something answers it: a control that is not given is not drawn. */
export interface DetailActions {
  onClose: () => void;
  /** The `value` of the chosen assignee. */
  onAssign?: (value: string) => void;
  /** A promise of false says the hint was not taken: the form then stays open with the text. */
  onHint?: (text: string) => void | Promise<boolean>;
  onTop?: () => void;
  onStop?: () => void;
  /** Puts a held task back in the queue. */
  onStart?: () => void;
  onLog?: () => void;
  /** The opened log, drawn under the actions and, while the hint form is open, under that form. */
  log?: ReactNode;
  onFeedback?: (verdict: 'good' | 'bad') => void;
}

function Strip({ stage }: { stage: Stage }) {
  return (
    <ol aria-label="Steps" className="grid gap-1 grid-cols-[repeat(auto-fit,minmax(4rem,1fr))]">
      {taskSteps(stage).map((s) => (
        <li key={s.key} aria-current={s.state === 'current' ? 'step' : undefined}
          className={cx('rounded-ui border p-1 text-center text-sm', s.state === 'current' ? 'border-2 border-fg font-semibold' : 'border-line text-mut')}>
          <span className="block">{s.name}</span>
          {/* A word, so the state never rests on the line or the colour. Once merged, "Now" would read wrong. */}
          {s.state !== 'todo' && <span className="block">{s.state === 'done' || s.key === 'merged' ? 'Done' : 'Now'}</span>}
        </li>
      ))}
    </ol>
  );
}

/** The text is held by Body and kept on this device, so closing the form or the panel does not throw it away. While the answer is awaited it cannot be changed or sent again. */
function Hint({ text, sending, onText, onSend }: { text: string; sending: boolean; onText: (text: string) => void; onSend: (hint: string) => void }) {
  const simple = useMode() === 'simple';
  const hint = text.trim();
  const left = HINT_MAX - hint.length;
  const room = left < 0 ? words('hint_over', { n: -left }) : left < 100 ? words('hint_room', { n: left }) : undefined;
  const can = hint !== '' && left >= 0 && !sending;
  return (
    <form className="space-y-2" onSubmit={(e) => { e.preventDefault(); if (can) onSend(hint); }}>
      {/* The count is the box's description, not a live region, so it is not read out at every key. No maxLength: nothing is cut off. */}
      <Field label="Your hint" hint={room && (simple ? room.plain : room.tech)}>{(c) => <input {...c} type="text" value={text} readOnly={sending} onChange={(e) => onText(e.target.value)} />}</Field>
      <Button type="submit" variant="filled" disabled={!can}>{sending ? 'Sending…' : 'Send'}</Button>
    </form>
  );
}

function Body({ task, onAssign, onHint, onTop, onStop, onStart, onLog, log, onFeedback }: { task: TaskDetail } & Omit<DetailActions, 'onClose'>) {
  const simple = useMode() === 'simple';
  const say = (w: Wording) => (simple ? w.plain : w.tech);
  const [hintText, setHintText] = useState(() => hints.read().get(task.id) ?? '');
  // Open when there is a kept text, so that it is seen. The keyboard is not moved into it.
  const [hinting, setHinting] = useState(hintText !== '');
  const [sending, setSending] = useState(false);
  // Only an answer of false keeps the form: what was written is thrown away only once it has been taken.
  const sendHint = (text: string) => {
    const settle = (taken: boolean) => {
      if (!taken) return;
      // This also runs when the panel was closed before the answer. Something typed since, in a panel opened again, stays.
      if (hints.read().get(task.id)?.trim() === text) keepHint(task.id, '');
      setHinting(false);
      setHintText('');
    };
    const answer = onHint?.(text);
    if (!(answer instanceof Promise)) { settle(true); return; }
    setSending(true);
    void answer.then(settle).finally(() => setSending(false));
  };
  return (
    <div className="space-y-4 [overflow-wrap:anywhere]">
      <p className="text-mut">
        {!simple && <span className="mono">{task.id} · </span>}
        {task.projectName} · {PRIORITY_LETTER[task.priority].word} priority
      </p>
      {task.part && <p className="text-mut">{say(task.part)}</p>}
      {/* E-ink draws the box's line solid, dashed or double, as on the card; the words say the state. */}
      <div className="box p-2" data-state={task.line}><Words t={task.status} /></div>
      {task.stuck && <div className="text-warn" data-pick="stuck"><Words t={task.stuck} /></div>}
      {task.problem && (
        <div>
          <p className="font-medium text-bad">Problem</p>
          <Words t={task.problem} />
        </div>
      )}
      <Strip stage={task.stage} />
      {task.stage === 'merged' && onFeedback && (
        <div className="flex flex-wrap gap-2">
          <Button onClick={() => onFeedback('good')}>Good</Button>
          <Button onClick={() => onFeedback('bad')}>Bad</Button>
        </div>
      )}
      {task.attempts.length > 0 && (
        // Folded, so what can be done stays in sight (Cognitive Load: the current state first, the past one press away).
        <Fold title="Attempts" count={task.attempts.length}>
          <div className="[&_nav]:flex-wrap">
            <Paged items={task.attempts} pageSize={5} label="Attempts">
              {(a) => <p key={a.n} className={simple ? undefined : 'mono'}>{say(a.text)}</p>}
            </Paged>
          </div>
        </Fold>
      )}
      {onAssign ? (
        <Field label="Assigned to" hint={say(task.reason)}>
          {(c) => (
            <select {...c} value={task.assigned} onChange={(e) => onAssign(e.target.value)}>
              {task.assignees.map((a) => <option key={a.value} value={a.value}>{say(a.label)}</option>)}
            </select>
          )}
        </Field>
      ) : (
        <div>
          <p className="font-medium">Assigned to</p>
          <p>{say(task.assignees.find((a) => a.value === task.assigned)?.label ?? task.reason)}</p>
          <p className="text-mut">{say(task.reason)}</p>
        </div>
      )}
      {(onHint || onTop || onLog || onStop || onStart) && (
        <div className="flex flex-wrap gap-2">
          {onHint && <Button aria-expanded={hinting} onClick={() => setHinting(!hinting)}>Give a hint</Button>}
          {onTop && <Button onClick={() => onTop()}>Move to top</Button>}
          {onLog && <Button onClick={() => onLog()}>Open the log</Button>}
          {onStart && <Button className="ml-auto" onClick={() => onStart()}>Start</Button>}
          {onStop && <Button variant="danger" className="ml-auto" onClick={() => onStop()}>Stop</Button>}
        </div>
      )}
      {/* Right under its button and above the log, however long that is (Proximity). Whoever mounts this says why a hint was not taken. */}
      {onHint && hinting && <Hint text={hintText} sending={sending} onText={(t) => { setHintText(t); keepHint(task.id, t); }} onSend={sendHint} />}
      {log}
    </div>
  );
}

/** Until the task has been read there is only its `title`, as the pressed list had it, and nothing to do but close. */
export function Detail({ task, title, onClose, ...actions }: ({ task: TaskDetail; title?: string } | { task?: undefined; title: string }) & DetailActions) {
  return (
    // One panel before and after the read, so the keyboard is moved into it only once and goes back to what was pressed.
    <SidePanel title={task?.title ?? title!} onClose={onClose}>
      {/* Keyed, so a half-written hint or an opened detail never carries over to another task (each has its own kept hint). */}
      {task ? <Body key={task.id} task={task} {...actions} /> : <LoadState error={null} what="this task" />}
    </SidePanel>
  );
}
