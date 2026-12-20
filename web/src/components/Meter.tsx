// A thin bar with its figure in words ("Week 66%"). UX: figures come in small groups and are always written out, never
// only drawn (Chunking, Von Restorff); the line around the bar keeps it visible in AMOLED and E-ink.
export function Meter({ label, value }: { label: string; value: number }) {
  const v = Math.max(0, Math.min(100, Math.round(value)));
  return (
    <div className="flex items-center gap-2 text-sm">
      <span className="figures">{label} {v}%</span>
      <div role="progressbar" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={v} className="h-2 w-20 overflow-hidden rounded-ui border border-field bg-sunk">
        <div className="h-full bg-acc" style={{ width: `${v}%` }} />
      </div>
    </div>
  );
}
