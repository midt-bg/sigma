// Bordered metric strip (ink hairlines, serif numerics). Each cell is a big number + a mono caps label.
// A definition list wants the term first, so the label is the <dt>; CSS puts the number back on top.
export interface Total {
  num: string;
  label: string;
}

export function TotalsStrip({
  totals,
  label,
  className,
}: {
  totals: Total[];
  label?: string;
  className?: string;
}) {
  return (
    <dl className={className ? `totals ${className}` : 'totals'} aria-label={label}>
      {totals.map((t, i) => (
        <div className="cell" key={`${i}-${t.label}`}>
          <dt className="label">{t.label}</dt>
          <dd className="num">{t.num}</dd>
        </div>
      ))}
    </dl>
  );
}
