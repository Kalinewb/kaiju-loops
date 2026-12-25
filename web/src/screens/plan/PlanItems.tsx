// Plan: what the app must have, the plan items of one project, grouped by part (Chunking, Common Region). Each says who
// asked for it, because only the owner can drop one. An open part with tasks also says how many of them are merged, so
// that it shows how near the end is; the list is read again when the tasks change. A row is reworded in place, moved within its group or dropped, and
// a dropped one is folded away until wanted. A part with everything done is folded under "Finished", so it stays in sight
// (Zeigarnik); a done row can only be dropped. Where an AI suggested dropping one, "Keep" says no to that. The owner adds a
// line with "Add to the plan" (AddPlanItem.tsx). "Change" also moves an item to another part, with the same select as
// adding (PartField.tsx; not for what is not included), and a dropped row says which part it was in. Every change is made at once and offers Undo (UX: Flow, no confirmation
// dialogs). E-ink has pages.
// The section is folded away under its title, which says how many items there are and how many wait for the owner: a
// suggestion to drop one, or a change not yet saved, in its row or in a note, so a form kept from an earlier visit is not
// hidden. A failed read is said above the title, where a closed section cannot hide it.
// The keyboard: after "Drop" and "Open again" it goes to the section's heading, after "Save", "Cancel" or "Keep" to that row's
// "Change" (to the heading on a row that is done and has none), and after a move it follows the item (to its other move button at the end of its group, to the heading when
// it is on another E-ink page). After "Save" moved an item to another part it goes to the row's "Change" in its new place,
// or to the heading when that is on another E-ink page. A refused change keeps what was typed and gives the keyboard back to the pressed button.
// After a saved or refused change, a keyboard the owner has put somewhere else in the meantime stays there.
// While a change runs no other row can be opened and the typed text is locked, so its answer cannot lose anything typed.
// "Change" never throws typed work away (Zeigarnik; Postel). A form with a changed text or part stays open in its row, with
// its own "Save" and "Cancel", when another one is opened, and "Change" on its own row leaves it as it is. A form in which
// nothing was changed closes. Each form is named after its item, so several are told apart.
// An item can stop being open while its form is (dropped elsewhere, marked done, taken back). If the text or the part had
// been changed, a note under the heading says which until "Close". It names the part if another was chosen and shows the
// text if that was changed (Zeigarnik; Postel: what a person put in is kept). The form comes back when the item is open
// again. An unchanged form just goes. A keyboard that was in the form goes to the note, else to the heading (to the heading
// after the owner's own "Drop"). The same holds for a refused or unanswered "Save" whose item is no longer open. "Change"
// on another item leaves such notes and their texts alone. A read that failed or has not come takes nothing away.
// A form with a changed text or part is also kept on this device, per project (kept-forms.ts), so it is open in its row
// again after another screen, another project or a page load, and the keyboard is not moved for it (Zeigarnik; Postel).
// "Cancel", "Close" and a "Save" the server made forget that one form, also when the answer comes after the screen was left.
// A form that was changed further in the meantime stays.
// When the plan is empty the section leaves the page. A keyboard that was in it, its heading too, goes to the heading
// `headingWhenGone` gives (Flow: nobody has to find their place again). Elsewhere it stays. When the whole component goes,
// with another project or another page, nothing is focused.
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { ComponentProps, FormEvent } from 'react';
import { PLAN_ITEM_TEXT_MAX } from '../../../../shared/plan.ts';
import type { Changed, PlanItem, PlanItems as Answer } from '../../../../shared/plan.ts';
import { Button } from '../../components/Button.tsx';
import { Field } from '../../components/Field.tsx';
import { Fold, takeKeyboard } from '../../components/Fold.tsx';
import { Paged } from '../../components/Paged.tsx';
import { Said } from '../../components/Words.tsx';
import { req, rereadIfUnanswered } from '../../lib/api.ts';
import { useMode } from '../../lib/mode.ts';
import { useResource } from '../../lib/resource.ts';
import { tellRefusal } from '../../lib/tell.ts';
import { toast } from '../../lib/toast.ts';
import { useOnce } from '../../lib/ui.ts';
import { offerUndo, undoChange } from '../../lib/undo.ts';
import { AddPlanItem } from './AddPlanItem.tsx';
import { PartField, offers, partName, partsOf, sliceOf } from './PartField.tsx';
import type { Part } from './PartField.tsx';
import { changed, holds, moved, onSaved, readForms, saved, writeForms } from './kept-forms.ts';
import type { Edit } from './kept-forms.ts';

// A merge changes how far a part has got and announces only 'tasks'.
const TOPICS = ['plan', 'tasks'] as const;
const PAGE = 5;
const ASKED = { owner: 'You asked for this', ai: 'The AI added this' } as const;
const address = (itemId: string) => `/plan-items/${encodeURIComponent(itemId)}`;

/** The items of one project. `project` null: not asked for. */
export const usePlanItems = (project: string | null) =>
  ({ ...useResource<Answer>(project ? `/api/projects/${encodeURIComponent(project)}/plan-items` : null, TOPICS), project });

/** A change to one item. With no answer in time it ends with a plain reason. */
const request = (method: 'POST' | 'PATCH', path: string, body: unknown) => req<Changed>(method, path, body, 'action_no_answer');

interface Group { name: string; items: PlanItem[] }

/** Where an item belongs, as its group and a dropped row name it. */
function placeName(item: PlanItem): string {
  if (item.kind === 'not_included') return 'Not included';
  return item.slice === null ? 'The whole app' : `Part ${item.slice}`;
}

/** The parts in order (the server sends them so), then the promises about the whole app, then what is left out. An empty
 * group is not drawn. */
function groups(items: PlanItem[]): Group[] {
  const parts = items.filter((i) => i.slice !== null);
  const rest = [items.find((i) => i.slice === null && i.kind === 'promise'), items.find((i) => i.kind === 'not_included')];
  const names = new Set([...parts, ...rest.flatMap((i) => (i ? [i] : []))].map(placeName));
  return [...names].map((name) => ({ name, items: items.filter((i) => placeName(i) === name) }));
}

/** What became of an item that is no longer open, as its note says it. `now` is undefined when it is not in the plan. */
function happened(name: string, now: PlanItem | undefined): string {
  if (now?.state === 'dropped') return `"${name}" was dropped while you were changing it. Open it again under "Dropped" to go on.`;
  if (now?.state === 'done') return `"${name}" was marked done while you were changing it, so it can no longer be changed.`;
  return `"${name}" is no longer in the plan.`;
}

/** A box that tells when it leaves the page with the keyboard inside it. This runs while it is still on the page. */
function Held({ onGone, place, ...rest }: ComponentProps<'div'> & { onGone: () => void; place?: (node: HTMLDivElement | null) => void }) {
  const box = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const node = box.current;
    place?.(node);
    return () => {
      if (node?.contains(document.activeElement)) onGone();
      place?.(null);
    };
  }, []);
  return <div ref={box} {...rest} />;
}

/** A pressed button whose keyboard still has to be placed. */
interface Pressed {
  key: 'up' | 'down' | 'drop' | 'keep' | 'open' | 'save' | 'part';
  /** The item, and its place in its group when pressed. */
  id: string; from: number;
  node: Element;
  /** Whether the server made the change. Not set while it is running. */
  made?: boolean;
  /** For 'part': the part the item was moved to. */
  slice?: number | null;
}

export function PlanItems({ read, headingWhenGone }: {
  read: ReturnType<typeof usePlanItems>;
  /** The heading to use once the section is gone. It is asked for after the page has changed. */
  headingWhenGone?: () => HTMLElement | null;
}) {
  const simple = useMode() === 'simple';
  const [busy, once] = useOnce();
  // More than one is held while several have something changed, open in their rows or set aside as notes.
  const { project } = read;
  const [forms, setForms] = useState<Edit[]>(() => readForms(project));
  // In the same step as the drawing, so nothing typed is missed when the screen is left right after.
  useLayoutEffect(() => writeForms(project, forms), [forms]);
  const update = (id: string, more: Partial<Edit>) => setForms((all) => all.map((f) => (f.id === id ? { ...f, ...more } : f)));
  const remove = (id: string) => setForms((all) => all.filter((f) => f.id !== id));
  // The box that left the page with the keyboard in it, and the notes on the page.
  const lost = useRef<{ id: string; box: 'form' | 'note' } | null>(null);
  const notes = useRef(new Map<string, HTMLDivElement>());
  // Whether the whole section left the page with the keyboard in it.
  const sectionLost = useRef(false);
  const [folded, setFolded] = useState(true);
  const heading = useRef<HTMLHeadingElement>(null);
  const pressed = useRef<Pressed | null>(null);
  const [ended, setEnded] = useState(0);
  // The buttons on the page, by what they do and to which item.
  const buttons = useRef(new Map<string, HTMLButtonElement>());
  const keep = (name: string) => (el: HTMLButtonElement | null) => {
    if (!el) return;
    buttons.current.set(name, el);
    return () => { buttons.current.delete(name); };
  };

  const items = read.data?.items ?? [];
  const dropped = read.data?.dropped ?? [];
  const all = groups(items);
  const { numbers, next } = partsOf([...items, ...dropped]);
  /** The part a form shows: the one picked, else the one the item is in. */
  const partIn = (item: PlanItem, f: Edit): Part => (f.part !== undefined && offers(f.part, item.kind, numbers) ? f.part : item.slice ?? 'whole');
  const listed = new Map([...items, ...dropped].map((i) => [i.id, i]));
  /** Whether the lists, as last read, no longer have this item as open. */
  const over = (id: string) => read.data !== null && listed.get(id)?.state !== 'open';
  const aside = forms.filter((f) => over(f.id) && changed(f));
  const shown = all.filter((g) => g.items.some((i) => i.state === 'open'));
  const finished = all.filter((g) => !shown.includes(g));
  const [finishedFolded, setFinishedFolded] = useState(true);

  const send = async (job: () => Promise<Changed>): Promise<boolean> => {
    try {
      const { changeId, note } = await job();
      const said = simple ? note.plain : note.tech;
      if (changeId) offerUndo(said, () => undoChange(changeId));
      else toast(said);
      return true;
    } catch (x) {
      tellRefusal(x);
      // It may still have been done, so the lists are read again.
      rereadIfUnanswered(x);
      return false;
    }
  };

  /** "Change": every form with something changed is kept, this row's own too. The unchanged ones close. */
  const openForm = (item: PlanItem) => {
    const kept = forms.filter(changed);
    if (kept.some((f) => f.id === item.id)) setForms(kept);
    else setForms([...kept, { id: item.id, text: item.text, was: item.text, slice: item.slice ?? 'whole' }]);
  };

  const change = (p: Pressed, job: () => Promise<Changed>) => once(async () => {
    pressed.current = p;
    p.made = await send(job);
    setEnded((n) => n + 1);
  });

  useLayoutEffect(() => {
    const from = lost.current;
    lost.current = null;
    // A form of an item that is still open was closed or moved by the owner, and has its keyboard placed below.
    if (!from || (from.box === 'form' && !over(from.id))) return;
    const here = document.activeElement;
    if (here && here !== document.body && here.isConnected) return;
    const ownDrop = pressed.current?.key === 'drop' && pressed.current.id === from.id;
    const note = from.box === 'form' && !ownDrop ? notes.current.get(from.id) : undefined;
    takeKeyboard(note ?? heading.current);
  }, [read.data, forms]);

  // The section has gone and the component has not, so the plan is empty. When both go, this does not run.
  useLayoutEffect(() => {
    if (!sectionLost.current) return;
    sectionLost.current = false;
    headingWhenGone?.()?.focus();
  });

  // An unchanged form of an item that is no longer open is not kept.
  useEffect(() => {
    if (forms.some((f) => over(f.id) && !changed(f))) setForms(forms.filter((f) => !over(f.id) || changed(f)));
  }, [read.data, forms]);

  // The new list is read after the request has ended, so after a move this waits for the groups to show it.
  useEffect(() => {
    const p = pressed.current;
    if (!p || p.made === undefined || busy) return;
    const group = shown.find((g) => g.items.some((i) => i.id === p.id))?.items ?? [];
    const at = group.findIndex((i) => i.id === p.id);
    const move = p.key === 'up' || p.key === 'down';
    if (p.made && move && at === p.from) return;
    // The row is still in its old place.
    const row = items.find((i) => i.id === p.id);
    if (p.key === 'part' && row && row.slice !== p.slice) return;
    pressed.current = null;
    const here = document.activeElement;
    if (here && here !== document.body && here !== p.node) return;
    if (!p.made) {
      // The form of an item that is no longer open is gone, with its "Save". Its note has what was typed.
      if (p.key === 'save' && over(p.id)) takeKeyboard(notes.current.get(p.id) ?? heading.current);
      else buttons.current.get(`${p.key}:${p.id}`)?.focus();
      return;
    }
    if (p.key === 'keep' || p.key === 'part') { takeKeyboard(buttons.current.get(`change:${p.id}`) ?? heading.current); return; }
    if (!move) { takeKeyboard(heading.current); return; }
    let key = p.key;
    if (key === 'up' && at === 0) key = 'down';
    else if (key === 'down' && at === group.length - 1) key = 'up';
    takeKeyboard(buttons.current.get(`${key}:${p.id}`) ?? heading.current);
  }, [read.data, busy, ended]);

  // "Save" and "Cancel" take the form away, so the keyboard goes back to the row's "Change".
  const [leftForm, setLeftForm] = useState<string | null>(null);
  useEffect(() => {
    // "Change" is switched off while a change is saved, and a switched-off button cannot take the keyboard.
    if (leftForm === null || busy) return;
    buttons.current.get(`change:${leftForm}`)?.focus();
    setLeftForm(null);
  }, [leftForm, busy]);
  const close = (itemId: string) => { remove(itemId); setLeftForm(itemId); };

  // A "Save" sent before the screen was left and answered after the return takes its form away here too.
  const openForms = useRef(forms);
  openForms.current = forms;
  // The forms this drawing sent itself; `save` sees to those.
  const mine = useRef(new WeakSet<Edit>());
  useLayoutEffect(() => onSaved(project, (sent) => {
    if (mine.current.has(sent) || !openForms.current.some((f) => holds(f, sent))) return;
    if (buttons.current.get(`save:${sent.id}`)?.closest('form')?.contains(document.activeElement)) setLeftForm(sent.id);
    setForms((all) => all.filter((f) => !holds(f, sent)));
  }), []);

  const save = (e: FormEvent, item: PlanItem, edit: Edit) => {
    e.preventDefault();
    const text = edit.text.trim();
    if (!text) { update(item.id, { blank: true }); return; }
    const body: { text?: string; slice?: number | null } = {};
    if (text !== item.text) body.text = text;
    const slice = item.kind === 'not_included' ? item.slice : sliceOf(partIn(item, edit), next);
    if (slice !== item.slice) body.slice = slice;
    if (Object.keys(body).length === 0) { close(item.id); return; }
    const form = e.currentTarget as HTMLFormElement;
    // Taken now: "Save" is switched off while the change is saved, which drops the keyboard.
    const node = buttons.current.get(`save:${item.id}`);
    mine.current.add(edit);
    void once(async () => {
      if (await send(() => request('PATCH', address(item.id), body))) {
        // The keyboard follows only when the owner has not taken it elsewhere while the change was saved.
        const here = document.activeElement;
        const follows = !here || here === document.body || here === buttons.current.get(`change:${item.id}`) || form.contains(here);
        saved(project, edit);
        if (!follows) { remove(item.id); return; }
        if (body.slice === undefined || !node) { close(item.id); return; }
        // The row moves once the list is read again, and the keyboard goes with it then.
        remove(item.id);
        pressed.current = { key: 'part', id: item.id, from: 0, node: here ?? node, made: true, slice: body.slice };
        setEnded((n) => n + 1);
        return;
      }
      if (node) pressed.current = { key: 'save', id: item.id, from: 0, node, made: false };
      setEnded((n) => n + 1);
    });
  };

  const words = (item: PlanItem) => (
    <div className="min-w-0 flex-1 basis-60 [overflow-wrap:anywhere]">
      <p className="font-medium">{item.text}</p>
      <p className="text-sm text-mut">{ASKED[item.askedBy]}</p>
      {item.progress && <p className="text-sm text-mut">{simple ? item.progress.plain : item.progress.tech}</p>}
      {item.state === 'dropped' && <p className="text-sm text-mut">{placeName(item)}</p>}
      {item.state === 'done' && <p className="text-sm text-mut">Done</p>}
      {item.state !== 'dropped' && item.dropSuggested !== null && (
        <div className="flex flex-wrap items-center gap-3">
          <p className="text-sm">Suggested: drop this. {item.dropSuggested}</p>
          <Button ref={keep(`keep:${item.id}`)} disabled={busy} aria-label={`Keep: ${item.text}`}
            onClick={(e) => change({ key: 'keep', id: item.id, from: 0, node: e.currentTarget }, () => request('POST', `${address(item.id)}/keep`, {}))}>Keep</Button>
        </div>
      )}
    </div>
  );

  const drawn = (group: Group) => (
    <div key={group.name} className="space-y-2">
      <h3 className="font-medium">{group.name}</h3>
      <Paged items={group.items.map((item, i) => ({ item, i }))} pageSize={PAGE} label={group.name} keyOf={({ item }) => item.id}>
        {({ item, i }) => {
          const edit = item.state === 'open' ? forms.find((f) => f.id === item.id) : undefined;
          return (
          <div className="flex flex-wrap items-center gap-3 border-t border-line pt-2">
            {words(item)}
            {item.state === 'open' && (
              <>
                <Button ref={keep(`change:${item.id}`)} aria-label={`Change: ${item.text}`} aria-expanded={edit !== undefined} disabled={busy}
                  onClick={() => openForm(item)}>Change</Button>
                {(['up', 'down'] as const).map((dir) => (
                  <Button key={dir} ref={keep(`${dir}:${item.id}`)} disabled={busy || i === (dir === 'up' ? 0 : group.items.length - 1)} aria-label={`Move ${dir}: ${item.text}`}
                    onClick={(e) => change({ key: dir, id: item.id, from: i, node: e.currentTarget }, () => request('POST', `${address(item.id)}/move`, { dir }))}>Move {dir}</Button>
                ))}
              </>
            )}
            <Button ref={keep(`drop:${item.id}`)} disabled={busy} aria-label={`Drop: ${item.text}`}
              onClick={(e) => change({ key: 'drop', id: item.id, from: i, node: e.currentTarget }, () => request('POST', `${address(item.id)}/drop`, {}))}>Drop</Button>
            {edit && (
              <Held className="contents" onGone={() => { lost.current = { id: item.id, box: 'form' }; }}>
                <form aria-label={`Rewording: ${item.text}`} className="flex basis-full flex-wrap items-end gap-3" onSubmit={(e) => save(e, item, edit)}>
                  <div className="min-w-0 flex-1 basis-60">
                    <Field label="What it should say" error={edit.blank ? 'Write what it should say.' : null}>
                      {(c) => <input {...c} type="text" maxLength={PLAN_ITEM_TEXT_MAX} readOnly={busy} value={edit.text} onChange={(e) => update(item.id, { text: e.target.value, blank: false })} />}
                    </Field>
                  </div>
                  {item.kind !== 'not_included' && (
                    <div className="basis-full">
                      <PartField kind={item.kind} numbers={numbers} next={next} value={partIn(item, edit)} disabled={busy} onChange={(part) => update(item.id, { part })} />
                    </div>
                  )}
                  <Button ref={keep(`save:${item.id}`)} type="submit" disabled={busy}>Save</Button>
                  <Button type="button" disabled={busy} onClick={() => close(item.id)}>Cancel</Button>
                </form>
              </Held>
            )}
          </div>
          );
        }}
      </Paged>
    </div>
  );

  const failed = read.error !== null && (
    <div className="flex flex-wrap items-center gap-3">
      <p role="status">What the app must have could not be loaded. {read.problem && <Said {...read.problem} />}</p>
      <Button onClick={read.reload}>Load again</Button>
    </div>
  );
  // A project without items has no section, unless a note with typed text is still to be closed.
  const empty = items.length === 0 && dropped.length === 0;
  if (empty && aside.length === 0) return failed || null;
  // A suggestion to drop an item waits for the owner's "Keep" or "Drop"; a dropped item has nothing left to decide.
  const suggested = items.filter((i) => i.dropSuggested !== null).length;

  return (
    <Held className="space-y-3" onGone={() => { sectionLost.current = true; }}>
      {failed}
      <div data-pick="what the app must have">
        <Fold title="What the app must have" count={items.length} waiting={suggested + forms.filter(changed).length} headingRef={heading}>
          <div className="box space-y-3 p-4">
            {aside.map((f) => {
              const name = listed.get(f.id)?.text ?? f.was;
              return (
                <Held key={f.id} tabIndex={-1} className="box space-y-2 p-3 [overflow-wrap:anywhere]" onGone={() => { lost.current = { id: f.id, box: 'note' }; }}
                  place={(node) => { if (node) notes.current.set(f.id, node); else notes.current.delete(f.id); }}>
                  <div role="status" className="space-y-1">
                    <p>{happened(name, listed.get(f.id))}</p>
                    {moved(f) && <p>Which part you chose: {partName(f.part, next)}</p>}
                    {f.text !== f.was && <p className="select-text whitespace-pre-wrap">What you wrote: {f.text}</p>}
                  </div>
                  <Button aria-label={`Close: ${name}`} onClick={() => { takeKeyboard(heading.current); remove(f.id); }}>Close</Button>
                </Held>
              );
            })}
            {items.length > 0 && shown.length === 0 && <p className="text-mut">Everything in the plan is done.</p>}
            {shown.map(drawn)}
            {finished.length > 0 && (
              <div className="space-y-2">
                <Button variant="quiet" aria-expanded={!finishedFolded} onClick={() => setFinishedFolded(!finishedFolded)}>Finished ({finished.length})</Button>
                {!finishedFolded && finished.map(drawn)}
              </div>
            )}
            {!empty && (
              <AddPlanItem items={[...items, ...dropped]} busy={busy} once={once}
                add={(added) => send(() => request('POST', `/projects/${encodeURIComponent((items[0] ?? dropped[0]!).projectId)}/plan-items`, added))} />
            )}
            {dropped.length > 0 && (
              <div className="space-y-2">
                <Button variant="quiet" aria-expanded={!folded} onClick={() => setFolded(!folded)}>Dropped ({dropped.length})</Button>
                {!folded && (
                  <Paged items={dropped} pageSize={PAGE} label="Dropped" keyOf={(item) => item.id}>
                    {(item) => (
                      <div className="flex flex-wrap items-center gap-3 border-t border-line pt-2">
                        {words(item)}
                        <Button ref={keep(`open:${item.id}`)} disabled={busy} aria-label={`Open again: ${item.text}`}
                          onClick={(e) => change({ key: 'open', id: item.id, from: 0, node: e.currentTarget }, () => request('POST', `${address(item.id)}/open`, {}))}>Open again</Button>
                      </div>
                    )}
                  </Paged>
                )}
              </div>
            )}
          </div>
        </Fold>
      </div>
    </Held>
  );
}
