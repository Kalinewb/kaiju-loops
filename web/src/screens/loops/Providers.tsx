// Loops, "AI providers": each provider with how it connects, its state in plain words and how many people use it.
// Plain text rows. Colour only for state, always with its word (Law of Common Region).
import type { ProviderEntry, ProvidersAnswer } from '../../../../shared/providers.ts';
import { Chip } from '../../components/Chip.tsx';
import { LoadState } from '../../components/LoadState.tsx';
import { Words } from '../../components/Words.tsx';
import { useResource } from '../../lib/resource.ts';
import { ConnectProvider } from './ConnectProvider.tsx';
import { ProviderChange } from './ProviderChange.tsx';
import { ProviderKey } from './ProviderKey.tsx';
import { ProviderModels } from './ProviderModels.tsx';

export function usage(usedBy: number, people: number): string {
  if (usedBy === 0) return 'Nobody uses it yet';
  if (people > 0 && usedBy === people) return 'Used by every person';
  return `Used by ${usedBy} of ${people} ${people === 1 ? 'person' : 'people'}`;
}

function Row({ p, people, reload }: { p: ProviderEntry; people: number; reload: () => void }) {
  const needsModel = p.status.code === 'provider_needs_model';
  return (
    <li className="space-y-1">
      <p className="font-medium">{p.name}</p>
      <p className="text-mut">{p.how}</p>
      <div className="flex flex-wrap items-start gap-2">
        <Chip tone={p.connected && !needsModel ? 'ok' : 'warn'}>{needsModel ? 'Needs a model' : p.connected ? 'Connected' : 'Not connected'}</Chip>
        <Words t={p.status} />
      </div>
      {p.note && <div className="text-mut"><Words t={p.note} /></div>}
      <p className="text-mut">{usage(p.usedBy, people)}</p>
      {p.kind === 'openai-compat' && <ProviderKey p={p} reload={reload} />}
      {p.kind === 'openai-compat' && <ProviderModels p={p} reload={reload} />}
      {p.kind === 'openai-compat' && <ProviderChange p={p} reload={reload} />}
    </li>
  );
}

export function Providers() {
  const res = useResource<ProvidersAnswer>('/api/providers', ['loops']);
  const list = res.data?.providers ?? [];
  const people = res.data?.people ?? 0;
  return (
    <section aria-labelledby="providers-heading" className="box space-y-3 p-5">
      <h2 id="providers-heading" tabIndex={-1} className="text-lg">AI providers</h2>
      <p className="text-mut">Each person in a loop can use a different one.</p>
      {res.state === 'loading' || res.state === 'error' ? <LoadState error={res.error} problem={res.problem} onRetry={res.reload} /> : (
        // One place for the Connect row, so it keeps the keyboard when the first provider turns the sentence into a list.
        <>
          {list.length === 0 ? (
            <p className="text-mut">No AI provider is known yet. One shows here when a machine that has Claude Code installed joins, or connect an address below.</p>
          ) : (
            <ul className="space-y-4">{list.map((p) => <Row key={p.id} p={p} people={people} reload={res.reload} />)}</ul>
          )}
          <ConnectProvider reload={res.reload} />
        </>
      )}
    </section>
  );
}
