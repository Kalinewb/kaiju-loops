// Loops, "AI providers": the key of an OpenAI-compatible provider. It works like any password field (Jakob's Law): Enter
// saves, and the key is dropped from the screen once saved. No Undo, which would mean keeping the key in the database;
// the way back is to save it again.
import { useEffect, useRef, useState } from 'react';
import type { ProviderEntry } from '../../../../shared/providers.ts';
import { Button } from '../../components/Button.tsx';
import { Said } from '../../components/Words.tsx';
import { bothWords, req } from '../../lib/api.ts';
import { toast } from '../../lib/toast.ts';
import { field } from './field.ts';
import { mistake } from './provider-form.tsx';

type Reply = { note: { plain: string } };

export function ProviderKey({ p, reload }: { p: ProviderEntry; reload: () => void }) {
  const [key, setKey] = useState('');
  const [busy, setBusy] = useState(false);
  const [refusal, setRefusal] = useState<ReturnType<typeof bothWords> | null>(null);
  const [refused, setRefused] = useState(0);
  const alertRef = useRef<HTMLParagraphElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const removeRef = useRef<HTMLButtonElement>(null);
  // One request at a time: the disabled button comes too late for a second press in the same moment.
  const sending = useRef(false);
  // Keyboard place: saving or removing swaps the controls, so the one that appears takes the keyboard.
  const swapped = useRef(false);
  useEffect(() => { if (refused > 0) alertRef.current?.focus(); }, [refused]);
  useEffect(() => {
    if (!swapped.current) return;
    swapped.current = false;
    (p.hasKey ? removeRef.current : inputRef.current)?.focus();
  }, [p.hasKey]);
  const refuse = (why: ReturnType<typeof bothWords>) => { setRefusal(why); setRefused((n) => n + 1); };
  const path = `/providers/${encodeURIComponent(p.id)}/key`;

  async function send(method: 'PUT' | 'DELETE', body?: { api_key: string }) {
    if (sending.current) return;
    sending.current = true; setBusy(true); setRefusal(null);
    try {
      const { note } = await req<Reply>(method, path, body);
      toast(note.plain);
      setKey('');
      swapped.current = true;
      reload();
    } catch (x) { refuse(bothWords(x)); }
    finally { sending.current = false; setBusy(false); }
  }
  function save() {
    if (!key.trim()) { refuse(mistake('Type the key first.')); return; }
    void send('PUT', { api_key: key });
  }

  const alert = refusal && <p ref={alertRef} tabIndex={-1} role="alert" className="text-bad"><Said {...refusal} /></p>;

  if (p.hasKey) {
    return (
      <div className="space-y-2">
        <p>A key is saved on this server.</p>
        {alert}
        <div><Button ref={removeRef} aria-label={`Remove key for ${p.name}`} disabled={busy} onClick={() => void send('DELETE')}>Remove key</Button></div>
      </div>
    );
  }
  return (
    <form className="space-y-2" onSubmit={(e) => { e.preventDefault(); save(); }}>
      <div>
        <label htmlFor={`provider-key-${p.id}`}>Key</label>
        <input ref={inputRef} id={`provider-key-${p.id}`} aria-label={`Key for ${p.name}`} type="password" autoComplete="off" value={key} onChange={(e) => setKey(e.target.value)} className={field} />
      </div>
      {alert}
      <div>
        <Button type="submit" aria-label={`Save key for ${p.name}`} disabled={busy} onClick={(e) => { e.preventDefault(); save(); }}>Save key</Button>
      </div>
    </form>
  );
}
