// Loops, "AI providers": the row that adds an OpenAI-compatible address. Connect opens a Name and Address form in place
// (no dialog); the key is saved afterwards on the new row. Adding offers Undo (lawsofux: Undo instead of a confirmation).
import { useEffect, useRef, useState } from 'react';
import { Button } from '../../components/Button.tsx';
import { Said } from '../../components/Words.tsx';
import { bothWords, recorded } from '../../lib/api.ts';
import { toast } from '../../lib/toast.ts';
import { offerUndo, undoChange } from '../../lib/undo.ts';
import { field } from './field.ts';
import { AddressHint, mistake } from './provider-form.tsx';

type Reply = { note: { plain: string } };

export function ConnectProvider({ reload }: { reload: () => void }) {
  const [open, setOpen] = useState(false);
  const [name, setName] = useState('');
  const [address, setAddress] = useState('');
  const [saving, setSaving] = useState(false);
  const [refusal, setRefusal] = useState<ReturnType<typeof bothWords> | null>(null);
  // One request at a time: the disabled button comes too late for a second press in the same moment.
  const sending = useRef(false);
  // Keyboard place: opening goes to the name, closing goes back to Connect, a refusal goes to its line.
  const nameRef = useRef<HTMLInputElement>(null);
  const connectRef = useRef<HTMLButtonElement>(null);
  const alertRef = useRef<HTMLParagraphElement>(null);
  const wasOpen = useRef(false);
  const [refused, setRefused] = useState(0);
  useEffect(() => {
    if (open) nameRef.current?.focus();
    else if (wasOpen.current) connectRef.current?.focus();
    wasOpen.current = open;
  }, [open]);
  useEffect(() => { if (refused > 0) alertRef.current?.focus(); }, [refused]);
  const refuse = (why: ReturnType<typeof bothWords>) => { setRefusal(why); setRefused((n) => n + 1); };

  function openForm() { setName(''); setAddress(''); setRefusal(null); setOpen(true); }

  async function add() {
    if (sending.current) return;
    const body = { name: name.trim(), base_url: address.trim() };
    if (!body.name || !body.base_url) { refuse(mistake('Give it a name and an address.')); return; }
    sending.current = true; setSaving(true); setRefusal(null);
    try {
      const { reply, changeId } = await recorded<Reply>('POST', '/providers/connect', body);
      setOpen(false);
      if (changeId) offerUndo(reply.note.plain, () => undoChange(changeId));
      else toast(reply.note.plain);
      reload();
    } catch (x) { refuse(bothWords(x)); }
    finally { sending.current = false; setSaving(false); }
  }

  return (
    <div className="space-y-2">
      <p className="font-medium">Any OpenAI-compatible address</p>
      <p className="text-mut">A local model or any service that speaks the OpenAI way.</p>
      {!open && <div><Button ref={connectRef} onClick={openForm}>Connect</Button></div>}
      {open && (
        <form className="space-y-2" onSubmit={(e) => { e.preventDefault(); void add(); }}>
          <div>
            <label htmlFor="connect-provider-name">Name</label>
            <input ref={nameRef} id="connect-provider-name" type="text" maxLength={60} value={name} onChange={(e) => setName(e.target.value)} className={field} />
          </div>
          <div>
            <label htmlFor="connect-provider-address">Address</label>
            <input id="connect-provider-address" type="url" aria-describedby="connect-provider-address-hint" value={address} onChange={(e) => setAddress(e.target.value)} className={field} />
            <AddressHint id="connect-provider-address-hint" next="; you save it next" />
          </div>
          {refusal && <p ref={alertRef} tabIndex={-1} role="alert" className="text-bad"><Said {...refusal} /></p>}
          <div className="flex flex-wrap gap-2">
            <Button type="submit" variant="filled" disabled={saving} onClick={(e) => { e.preventDefault(); void add(); }}>Add</Button>
            <Button onClick={() => { setOpen(false); setRefusal(null); }}>Cancel</Button>
          </div>
        </form>
      )}
    </div>
  );
}
