// "The project" on the Loop page: the address, name, machine and the rest of what was entered in the setup, so a
// mistake or a lost machine can be put right. Folded until asked for (Hick's Law: rare settings wait), in one box of its
// own (Law of Common Region). Each change is one PATCH with only that field, acts at once and offers Undo. The stage is
// not here: Stage and risk has it.
import { useEffect, useId, useRef, useState } from 'react';
import { SETUP } from '../../../../shared/setup-schema.ts';
import type { Choices, SettingsChange } from '../../../../shared/setup-schema.ts';
import { Button } from '../../components/Button.tsx';
import { NoMachine } from '../../components/NoMachine.tsx';
import { recorded, rereadIfUnanswered } from '../../lib/api.ts';
import { useResource } from '../../lib/resource.ts';
import { tellRefusal } from '../../lib/tell.ts';
import { toast } from '../../lib/toast.ts';
import { offerUndo, undoChange } from '../../lib/undo.ts';
import { FieldList, useSettings } from '../../setup/fields.tsx';

const ALL = SETUP.project.fields;
const FIELDS = ALL.filter((f) => f.key !== 'stage');

interface Projects {
  projects: { id: string; setup_state: string; values: Record<string, unknown>; machines?: Choices['machines'] }[];
  choices: Choices;
}

function Fields({ project, values, choices, reload }: { project: string; values: Record<string, unknown>; choices: Choices; reload: () => void }) {
  // A refusal says why and returns false: a choice goes back to the stored one, typed text stays in its box.
  const change = async (what: SettingsChange): Promise<boolean> => {
    try {
      const { changeId } = await recorded('PATCH', `/projects/${encodeURIComponent(project)}`, what, 'action_no_answer');
      if (changeId) offerUndo("Changed the project's details.", () => undoChange(changeId));
      else toast('Nothing was changed.');
      reload();
      return true;
    } catch (x) {
      tellRefusal(x);
      // No answer in time reads every list again, this one among them.
      if (!rereadIfUnanswered(x)) reload();
      return false;
    }
  };
  const settings = useSettings({ kind: 'project', values, choices, onChange: change });
  // A chosen machine can be swapped for another, but not taken away: without one the loop has nowhere to work.
  const fields = values.machine_id ? FIELDS.map((f) => (f.key === 'machine_id' ? { ...f, nullable: false } : f)) : FIELDS;
  return <FieldList fields={fields} settings={settings} />;
}

/** `asked`: the keyboard is wanted on 'Runs on'. It is kept until the project has been read, then `onAnswered`. */
export function ProjectDetails({ project, asked, onAnswered }: { project: string; asked: boolean; onAnswered: () => void }) {
  const heading = useId();
  const [open, setOpen] = useState(false);
  // The same address Stage and risk reads, so it is asked once. That section also says when the read failed.
  const answer = useResource<Projects>('/api/projects', ['loops', 'machines']);
  const found = answer.data?.projects.find((p) => p.id === project);
  const ready = found?.setup_state === 'ready';
  const section = useRef<HTMLElement>(null);
  const title = useRef<HTMLHeadingElement>(null);
  const noneJoined = ready && !found.values.machine_id && (found.machines ?? answer.data!.choices.machines)?.length === 0;
  useEffect(() => {
    if (!asked || !ready) return;
    // The list is drawn only in the open details, so open them first and come back.
    if (!open) { setOpen(true); return; }
    // Focusing also scrolls it into sight. With no machine to choose, the heading has the way to add one under it.
    // 'Runs on' is the only list of choices among these fields.
    (noneJoined ? title.current : section.current?.querySelector('select'))?.focus();
    onAnswered();
  }, [asked, ready, open, noneJoined, onAnswered]);
  if (!ready) return null;
  const shared = answer.data!.choices;
  const choices = found.machines ? { ...shared, machines: found.machines } : shared;
  return (
    <section ref={section} aria-labelledby={heading} className="box space-y-4 p-4">
      <h2 ref={title} id={heading} tabIndex={-1} className="text-lg font-semibold">The project</h2>
      <Button aria-expanded={open} onClick={() => setOpen(!open)}>{open ? 'Close the project details' : 'Change the project details'}</Button>
      {/* An empty list with no next step would be a dead end; a chosen machine is still shown, so nothing is missing then. */}
      {open && noneJoined && <NoMachine />}
      {open && <Fields project={project} values={found.values} choices={choices} reload={answer.reload} />}
    </section>
  );
}
