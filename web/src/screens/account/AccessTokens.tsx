// Account, "Access tokens": see them, make one and remove one. Folded until asked for, and nothing is read before that.
// Three levels with the safest chosen first (lawsofux: Hick's Law). No dialog: the server cannot bring a removed token
// back, so that is said above the list, before the press. A new token lives only in this component's state: never in a
// message, in storage, in the address or in the console.
import { useEffect, useId, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { dayMonthYear } from '../../../../shared/day-month.ts';
import { TOKEN_LEVELS, tokenLevelTitle } from '../../../../shared/token-levels.ts';
import { Button } from '../../components/Button.tsx';
import { Field } from '../../components/Field.tsx';
import { LoadState } from '../../components/LoadState.tsx';
import { Paged } from '../../components/Paged.tsx';
import { Saving, offWhile } from '../../components/Saving.tsx';
import { SelectCard } from '../../components/SelectCard.tsx';
import { Said } from '../../components/Words.tsx';
import { TOKENS_URL, api, bothWords, rereadIfUnanswered } from '../../lib/api.ts';
import type { AccessToken, TokenLevel } from '../../lib/api.ts';
import { useResource } from '../../lib/resource.ts';
import { toast } from '../../lib/toast.ts';
import { useOnce } from '../../lib/ui.ts';

const levelName = (scope: string) => tokenLevelTitle(scope) ?? 'Unknown level';

export function AccessTokens() {
  const [open, setOpen] = useState(false);
  const heading = useRef<HTMLHeadingElement>(null);
  return (
    <section aria-labelledby="account-tokens" className="space-y-3">
      <h2 ref={heading} tabIndex={-1} id="account-tokens" className="text-xl">Access tokens</h2>
      <p>An access token lets another program or a script work with VibMngr for you.</p>
      <Button aria-expanded={open} onClick={() => setOpen(!open)}>{open ? 'Hide access tokens' : 'Show access tokens'}</Button>
      {/* Folding takes this away, and a new token with it. */}
      {open && <Unfolded onRemoved={() => heading.current?.focus()} />}
    </section>
  );
}

function Unfolded({ onRemoved }: { onRemoved: () => void }) {
  const { data, error, problem, reload } = useResource<AccessToken[]>(TOKENS_URL);
  const [made, setMade] = useState<{ id: string; token: string } | null>(null);
  const [refused, setRefused] = useState<ReturnType<typeof bothWords> | null>(null);
  const [removing, once] = useOnce();
  const removingId = useId();
  const now = Date.now();
  // Nothing says when a token was used, so a list kept from an earlier look is read again.
  useEffect(() => { if (data) reload(); }, []);

  const remove = (id: string) => once(async () => {
    setRefused(null);
    try {
      await api.removeToken(id);
      // A token that was just removed is no use to copy.
      setMade((m) => (m?.id === id ? null : m));
      onRemoved();
    } catch (x) { setRefused(bothWords(x)); rereadIfUnanswered(x); }
  });

  return (
    <div className="space-y-4">
      <p>A removed token stops working at once and cannot be brought back.</p>
      {(!data || error) && <LoadState error={error} problem={problem} onRetry={reload} />}
      {data && (data.length === 0 ? <p className="text-mut">No access tokens yet.</p> : (
        <Paged items={data} label="Access tokens" keyOf={(t) => t.id}>
          {(t) => (
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="min-w-0">
                <p className="break-words font-medium">{t.name}</p>
                <p className="figures text-mut">{levelName(t.scope)} · Made {dayMonthYear(t.created_at, now)} · {t.last_used === null ? 'Never used' : `Last used ${dayMonthYear(t.last_used, now)}`}</p>
              </div>
              <Button aria-label={`Remove ${t.name}`} {...offWhile(removing, removingId)} onClick={() => void remove(t.id)}>Remove</Button>
            </div>
          )}
        </Paged>
      ))}
      {removing && <Saving id={removingId} />}
      {refused && <p role="alert" className="text-bad"><Said {...refused} /></p>}
      {/* Only a newly made token replaces the one shown: a refused or failed attempt must not lose it. */}
      <MakeToken onMade={setMade} />
      {made && <NewToken key={made.id} token={made.token} />}
    </div>
  );
}

function MakeToken({ onMade }: { onMade: (made: { id: string; token: string }) => void }) {
  const [name, setName] = useState('');
  const [level, setLevel] = useState<TokenLevel>('read');
  const [refused, setRefused] = useState<ReturnType<typeof bothWords> | null>(null);
  const [busy, once] = useOnce();
  const group = useId();
  const savingId = useId();

  function make(e: FormEvent) {
    e.preventDefault();
    void once(async () => {
      setRefused(null);
      try {
        const { id, token } = await api.makeToken(name, level);
        setName(''); setLevel('read');
        onMade({ id, token });
      } catch (x) { setRefused(bothWords(x)); rereadIfUnanswered(x); } // a token may have been made after all
    });
  }

  return (
    <form className="max-w-sm space-y-4" noValidate onSubmit={make}>
      <Field label="Name">
        {(c) => <input {...c} type="text" maxLength={60} autoComplete="off" value={name} onChange={(e) => setName(e.target.value)} />}
      </Field>
      <fieldset className="m-0 min-w-0 space-y-2 border-0 p-0">
        <legend className="font-medium">What it may do</legend>
        {TOKEN_LEVELS.map((l) => (
          <SelectCard key={l.value} name={group} value={l.value} checked={level === l.value} title={l.title} onSelect={() => setLevel(l.value)}>{l.line}</SelectCard>
        ))}
      </fieldset>
      {refused && <p role="alert" className="text-bad"><Said {...refused} /></p>}
      {busy && <Saving id={savingId} />}
      <Button type="submit" variant="filled" {...offWhile(busy, savingId)}>Make a token</Button>
    </form>
  );
}

// The one time the token is shown. The keyboard goes to it, which selects it for copying.
function NewToken({ token }: { token: string }) {
  const field = useRef<HTMLInputElement>(null);
  const note = useId();
  useEffect(() => { field.current?.focus(); }, []);
  async function copy() {
    try { await navigator.clipboard.writeText(token); toast('Copied.'); }
    catch { toast('Could not copy. Select the line and copy it yourself.', { tone: 'bad' }); }
  }
  return (
    <div className="space-y-2">
      <p id={note}>Copy it now. It cannot be shown again.</p>
      <div className="flex flex-wrap items-center gap-2">
        <input ref={field} readOnly aria-label="Your new access token" aria-describedby={note} value={token} className="mono min-h-target min-w-0 flex-1" onFocus={(e) => e.currentTarget.select()} />
        <Button onClick={() => void copy()}>Copy</Button>
      </div>
    </div>
  );
}
