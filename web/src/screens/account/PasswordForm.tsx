// Account, "Password": the current one and the new one twice. It works like any password form (Jakob's Law). Each refusal
// is said at its field and what was typed stays; a password is only ever in these fields and in the request.
import { useEffect, useId, useState } from 'react';
import type { FormEvent } from 'react';
import { Button } from '../../components/Button.tsx';
import { Field } from '../../components/Field.tsx';
import { Saving, offWhile } from '../../components/Saving.tsx';
import { Said } from '../../components/Words.tsx';
import { ApiError, api, bothWords } from '../../lib/api.ts';
import { useOnce } from '../../lib/ui.ts';

const SAVED = 'Password saved. You stay logged in here. Every other device has to log in again with the new password.';

/** One of the form's own sentences, or both wordings of a refusal from the server. */
type Problem = string | ReturnType<typeof bothWords>;
interface Problems { current?: Problem; next?: Problem; again?: Problem; other?: Problem }
const said = (p: Problem | undefined) => (typeof p === 'object' ? <Said {...p} /> : p);

export function PasswordForm() {
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [again, setAgain] = useState('');
  const [problems, setProblems] = useState<Problems>({});
  const [saved, setSaved] = useState(false);
  const [min, setMin] = useState<number | null>(null);
  const [, once] = useOnce();
  // Only while the request is out: a form with something missing sends nothing, so it says nothing is being saved.
  const [sending, setSending] = useState(false);
  const savingId = useId();
  // Only for the hint: without it the form still works, and the server still says when a password is too short.
  useEffect(() => { api.authStatus().then((s) => setMin(s.minPassword), () => {}); }, []);

  function save(e: FormEvent) {
    e.preventDefault();
    void once(async () => {
      setSaved(false);
      const missing: Problems = {
        current: current ? undefined : 'Type your password now.',
        next: next ? undefined : 'Type a new password.',
        again: !again ? 'Type the new password again.' : next && again !== next ? 'The two new passwords are not the same.' : undefined,
      };
      setProblems(missing);
      if (missing.current || missing.next || missing.again) return;
      setSending(true);
      try {
        await api.changePassword(current, next);
        setCurrent(''); setNext(''); setAgain('');
        setSaved(true);
      } catch (x) {
        const status = x instanceof ApiError ? x.status : 0;
        setProblems({ [status === 401 ? 'current' : status === 400 ? 'next' : 'other']: bothWords(x) });
      } finally {
        setSending(false);
      }
    });
  }

  return (
    <form className="max-w-sm space-y-4" noValidate onSubmit={save}>
      <Field label="Your password now" error={said(problems.current)}>
        {(c) => <input {...c} type="password" autoComplete="current-password" value={current} onChange={(e) => setCurrent(e.target.value)} />}
      </Field>
      <Field label="New password" hint={min === null ? undefined : `At least ${min} characters.`} error={said(problems.next)}>
        {(c) => <input {...c} type="password" autoComplete="new-password" value={next} onChange={(e) => setNext(e.target.value)} />}
      </Field>
      <Field label="New password again" error={said(problems.again)}>
        {(c) => <input {...c} type="password" autoComplete="new-password" value={again} onChange={(e) => setAgain(e.target.value)} />}
      </Field>
      {problems.other && <p role="alert" className="text-bad">{said(problems.other)}</p>}
      {sending && <Saving id={savingId} />}
      <Button type="submit" variant="filled" {...offWhile(sending, savingId)}>Save the new password</Button>
      <p role="status">{saved && SAVED}</p>
    </form>
  );
}
