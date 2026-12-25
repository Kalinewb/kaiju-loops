// A text the system recorded in both wordings (shared/api.ts Words). UX: Simple mode speaks plainly; technical detail is
// one press away, and Advanced shows it first (Cognitive Load, Paradox of the Active User).
import { useState } from 'react';
import type { Words as Wording } from '../../../shared/api.ts';
import { useMode } from '../lib/mode.ts';
import { Button } from './Button.tsx';

/**
 * `<Words tech=".." plain=".." />`, or `<Words t={recorded} />`. `about` is the id of the element that names what the text
 * belongs to; the button is described by it, where one screen repeats it (Law of Proximity). `explains` says in words what
 * the text is about; the button's name is then its visible words and that, so that buttons side by side differ (Law of
 * Similarity).
 */
export function Words(p: (Wording | { t: Wording }) & { about?: string; explains?: string }) {
  const { tech, plain } = 't' in p ? p.t : p;
  const simple = useMode() === 'simple';
  const [other, setOther] = useState(false);
  const label = simple ? (other ? 'Hide technical detail' : 'Show technical detail') : (other ? 'Hide plain wording' : 'Show plain wording');
  return (
    <span className="block">
      <span>{simple ? plain : <span className="mono">{tech}</span>}</span>
      <Button variant="quiet" aria-expanded={other} aria-describedby={p.about} aria-label={p.explains && `${label}: ${p.explains}`} className="ml-1 min-h-target text-sm" onClick={() => setOther(!other)}>
        {label}
      </Button>
      {other && <span className="mono mt-1 block rounded-ui bg-sunk p-2 text-sm [overflow-wrap:anywhere]" data-other>{simple ? tech : plain}</span>}
    </span>
  );
}

/** One sentence, or both wordings: the sentence alone, with no button, when the two say the same. */
export function Said({ tech, plain, about }: Pick<Wording, 'tech' | 'plain'> & { about?: string }) {
  return tech === plain ? <>{plain}</> : <Words tech={tech} plain={plain} about={about} />;
}
