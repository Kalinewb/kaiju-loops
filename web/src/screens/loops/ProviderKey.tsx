// Loops, "AI providers": the key of an OpenAI-compatible provider. It works like any password field (Jakob's Law): Enter
// saves, and the key is dropped from the screen once saved. No Undo, which would mean keeping the key in the database;
// the way back is to save it again.
import { useEffect, useRef, useState } from 'react';
import type { ProviderEntry } from '../../../../shared/providers.ts';
import { Button } from '../../components/Button.tsx';
import { req } from '../../lib/api.ts';
import { toast } from '../../lib/toast.ts';

const field = 'min-h-target w-full rounded-ui border border-field bg-panel px-3 text-fg';

type Reply = { note: { plain: string } };

export function ProviderKey({ p, reload }: { p: ProviderEntry; reload: () => void }) {
  const [key, setKey] = useState('');
  const [busy, setBusy] = useState(false);
  const [refusal, setRefusal] = useState<string | null>(null);
  const [refused, setRefused] = useState(0);
  const alertRef = useRef<HTMLParagraphElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const removeRef = useRef<HTMLButtonElement>(null);
  // Keyboard place: saving or removing swaps the controls, so the one that appears takes the keyboard.
  const swapped = useRef(false);
  useEffect(() => { if (refused > 0) alertRef.current?.focus(); }, [refused]);
  useEffect(() => {
    if (!swapped.current) return;
    swapped.current = false;
    (p.hasKey ? removeRef.current : inputRef.current)?.focus();
  }, [p.hasKey]);
  const refuse = (text: string) => { setRefusal(text); setRefused((n) => n + 1); };
  const path = `/providers/${encodeURIComponent(p.id)}/key`;

  async function send(method: 'PUT' | 'DELETE', body?: { api_key: string }) {
    setBusy(true); setRefusal(null);
    try {
      const { note } = await req<Reply>(method, path, body);
      toast(note.plain);
      setKey('');
      swapped.current = true;
      reload();
    } catch (x) { refuse((x as Error).message); }
    finally { setBusy(false); }
  }
  function save() {
    if (!key.trim()) { refuse('Type the key first.'); return; }
    void send('PUT', { api_key: key });
  }

  const alert = refusal && <p ref={alertRef} tabIndex={-1} role="alert" className="text-bad">{refusal}</p>;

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
