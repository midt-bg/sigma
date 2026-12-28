import { Link } from 'react-router';
import type { AppliedFilter, IgnoredFilter } from '../lib/active-filters';

// Above the results, beside the „Филтрирано по институция“ line. A value the site has no name for is never
// repeated: it is whatever was typed into the address.
export function ActiveFilterNotes({
  applied,
  ignored,
}: {
  applied: AppliedFilter[];
  ignored: IgnoredFilter[];
}) {
  return (
    <>
      {applied.map(({ key, group, value, label, removeHref }) => (
        <p className="active-filters" key={`${key}-${value}`}>
          <span>
            Избран филтър извън списъка — {group}: <strong>{label ?? 'непозната стойност'}</strong>
            {label === null && ', за която няма записи'} ·{' '}
            <Link to={removeHref}>
              премахни
              <span className="sr-only">
                {' '}
                „{label ?? 'непозната стойност'}“ от {group}
              </span>
            </Link>
          </span>
        </p>
      ))}
      {ignored.map(({ key, group, count, removeHref }) => (
        <p className="active-filters" key={key}>
          <span>
            {count === 1
              ? `Една стойност за „${group}“ в адреса не се прилага — списъкът не е филтриран по нея`
              : `${count} стойности за „${group}“ в адреса не се прилагат — списъкът не е филтриран по тях`}{' '}
            ·{' '}
            <Link to={removeHref}>
              {count === 1 ? 'махни я' : 'махни ги'}
              <span className="sr-only"> от адреса ({group})</span>
            </Link>
          </span>
        </p>
      ))}
    </>
  );
}
