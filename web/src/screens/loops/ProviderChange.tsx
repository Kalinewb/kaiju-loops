// Loops, "AI providers": correct the name or address of an OpenAI-compatible provider, or remove it. Folded until asked
// for, as it is rarely needed (Hick's Law). Removing acts at once and offers Undo (no confirmation dialog).
import { useEffect, useRef, useState } from 'react';
import type { ProviderEntry } from '../../../../shared/providers.ts';
import { Button } from '../../components/Button.tsx';
import { Said } from '../../components/Words.tsx';
import { bothWords, recorded } from '../../lib/api.ts';
import { toast } from '../../lib/toast.ts';
import { offerUndo, undoChange } from '../../lib/undo.ts';
import { field } from './field.ts';
import { AddressHint, mistake } from './provider-form.tsx';

// A long provider name wraps inside its button on a narrow screen.
const long = 'max-w-full py-2 [overflow-wrap:anywhere]';

type Reply = { note: { plain: string } };

export function ProviderChange({ p, reload }: { p: ProviderEntry; reload: () => void }) {
  const [open, setOpen] = useState(false);
  const [name, setName] = useState('');
  const [address, setAddress] = useState('');
  const [busy, setBusy] = useState(false);
  const [refusal, setRefusal] = useState<ReturnType<typeof bothWords> | null>(null);
  const [refused, setRefused] = useState(0);
  // What the form was filled with, so only what the person changed is sent.
  const filled = useRef({ name: '', address: '' });
  const sending = useRef(false);
  const removing = useRef(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const openRef = useRef<HTMLButtonElement>(null);
  const nameRef = useRef<HTMLInputElement>(null);
  const alertRef = useRef<HTMLParagraphElement>(null);
  const wasOpen = useRef(false);
  useEffect(() => {
    if (open) nameRef.current?.focus();
    else if (wasOpen.current) openRef.current?.focus();
    wasOpen.current = open;
  }, [open]);
  useEffect(() => { if (refused > 0) alertRef.current?.focus(); }, [refused]);
  // A removed provider takes this row with it, so the keyboard moves to the heading of the list.
  useEffect(() => {
    const heading = rootRef.current?.closest('section')?.querySelector('h2');
    return () => { if (removing.current) heading?.focus(); };
  }, []);
  const refuse = (why: ReturnType<typeof bothWords>) => { setRefusal(why); setRefused((n) => n + 1); };
  const path = `/providers/${encodeURIComponent(p.id)}`;

  function openForm() {
    filled.current = { name: p.name, address: /^https?:\/\//.test(p.how) ? p.how : '' };
    setName(filled.current.name); setAddress(filled.current.address);
    setRefusal(null); sending.current = false; setOpen(true);
  }

  /** One request at a time. True when the server did it; its note then shows, with Undo when it recorded a change. */
  async function send(method: 'PATCH' | 'DELETE', body?: { name?: string; base_url?: string }) {
    sending.current = true; setBusy(true); setRefusal(null);
    try {
      const { reply, changeId } = await recorded<Reply>(method, path, body);
      if (changeId) offerUndo(reply.note.plain, () => undoChange(changeId));
      else toast(reply.note.plain);
      reload();
      return true;
    } catch (x) {
      sending.current = false;
      refuse(bothWords(x));
      return false;
    } finally { setBusy(false); }
  }

  async function save() {
    if (sending.current) return;
    const now = { name: name.trim(), address: address.trim() };
    if (!now.name || !now.address) { refuse(mistake('Give it a name and an address.')); return; }
    const body: { name?: string; base_url?: string } = {};
    if (now.name !== filled.current.name) body.name = now.name;
    if (now.address !== filled.current.address) body.base_url = now.address;
    if (body.name === undefined && body.base_url === undefined) { setOpen(false); return; }
    if (await send('PATCH', body)) { sending.current = false; setOpen(false); }
  }

  async function remove() {
    if (sending.current) return;
    removing.current = true;
    // After a removal nothing more is sent: the row is about to go.
    if (!await send('DELETE')) removing.current = false;
  }

  const id = `change-provider-${p.id}`;
  // Said before saving: where the saved key will go (docs/UX.md: say what will happen before it does).
  const keyMoves = p.hasKey && address.trim() !== '' && address.trim() !== filled.current.address;
  return (
    <div ref={rootRef} className="space-y-2">
      {!open && <div><Button ref={openRef} aria-label={`Change or remove ${p.name}`} aria-expanded={false} onClick={openForm}>Change or remove</Button></div>}
      {open && (
        <form className="space-y-2" aria-label={`Change or remove ${p.name}`} noValidate onSubmit={(e) => { e.preventDefault(); void save(); }}>
          <div>
            <label htmlFor={`${id}-name`}>Name</label>
            <input ref={nameRef} id={`${id}-name`} type="text" maxLength={60} value={name} onChange={(e) => setName(e.target.value)} className={field} />
          </div>
          <div>
            <label htmlFor={`${id}-address`}>Address</label>
            <input id={`${id}-address`} type="url" aria-describedby={`${id}-hint`} value={address} onChange={(e) => setAddress(e.target.value)} className={field} />
            <AddressHint id={`${id}-hint`} />
          </div>
          {refusal && <p ref={alertRef} tabIndex={-1} role="alert" className="text-bad"><Said {...refusal} /></p>}
          {p.hasKey && <p>Removing it also removes its key. Undo brings it back without the key.</p>}
          {/* Always there while the form is open, so that a screen reader hears the line arrive. */}
          <p role="status">{keyMoves ? 'When you save, its saved key is sent to the new address from then on.' : ''}</p>
          <div className="flex flex-wrap gap-2">
            <Button type="submit" variant="filled" disabled={busy} onClick={(e) => { e.preventDefault(); void save(); }}>Save</Button>
            <Button variant="danger" className={long} disabled={busy} onClick={() => void remove()}>Remove {p.name}</Button>
            <Button disabled={busy} onClick={() => setOpen(false)}>Cancel</Button>
          </div>
        </form>
      )}
    </div>
  );
}
