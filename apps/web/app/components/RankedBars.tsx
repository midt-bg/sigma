import { Link } from 'react-router';
import { money } from '@sigma/shared';

// Horizontal ranked bar chart — CSS only, no chart lib (same spirit as StackedBar). Each row is a
// link to the authority, or plain text without a slug; a soft fill bar behind the label is proportional to spend (scaled to the
// column max). Items must already be sorted descending by spentEur.
export function RankedBars({
  items,
}: {
  /** `text` stands for the value when it is not an amount in EUR. */
  items: { slug?: string; name: string; spentEur: number; text?: string }[];
}) {
  const max = Math.max(...items.map((i) => i.spentEur));
  const row = (a: (typeof items)[number]) => (
    <>
      <span
        className="rb-fill"
        style={{
          width: a.spentEur > 0 ? `${Math.max(3, (a.spentEur / max) * 100).toFixed(1)}%` : 0,
        }}
        aria-hidden="true"
      />
      {/* The space keeps the name and the value apart where the styles do not: read aloud, or as plain text. */}
      <span className="rb-name">{a.name}</span>{' '}
      <span className="rb-val num">{a.text ?? money(a.spentEur)}</span>
    </>
  );
  return (
    <ul className="ranked-bars">
      {items.map((a, i) => (
        <li key={a.slug ?? i}>
          {a.slug ? (
            <Link to={`/authorities/${a.slug}`}>{row(a)}</Link>
          ) : (
            <span className="rb-row">{row(a)}</span>
          )}
        </li>
      ))}
    </ul>
  );
}
