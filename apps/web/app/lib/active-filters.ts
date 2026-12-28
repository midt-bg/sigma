import { AUTHORITY_TYPES, CPV_SECTORS, ENTITY_TYPES, PROCEDURE_GROUPS } from '@sigma/config';
import type { FilterGroup, FilterOption } from '../components/FilterRail';
import { rawMulti, withParams } from './filters';

// What the address asks of a list and the rail alone would not show. No query of its own: it compares the address
// with the filters the loader applied (lib/filters.ts).
//   • applied, but not among the options (?year=1999: a year without contracts) — named, with a link that removes
//     only it, and added to the rail as a ticked option, so ticking another one does not drop it;
//   • not applied (?year=abcd, a second ?value) — said to be left out. Taking it off the address changes no row.

export interface AppliedFilter {
  key: string;
  group: string;
  /** Null for what the site has no name for. The list applies it and it matches nothing. */
  label: string | null;
  /** The values it stands for: one with a name, or all of those without. */
  values: string[];
  removeHref: string;
}

export interface IgnoredFilter {
  key: string;
  group: string;
  count: number;
  removeHref: string;
}

/** A filter without a control in the rail: its param, its name, and the value the list applied, if any. */
export interface ScopeFilter {
  key: string;
  label: string;
  selected: string | null;
}

export interface ActiveFilters {
  groups: FilterGroup[];
  applied: AppliedFilter[];
  ignored: IgnoredFilter[];
}

const NAMES: Record<string, ReadonlyMap<string, string>> = {
  sector: new Map(CPV_SECTORS.map((s) => [s.code, s.short ?? s.label])),
  procedure: new Map(PROCEDURE_GROUPS.map((g) => [g.key, g.label])),
  kind: new Map([
    ...Object.entries(ENTITY_TYPES),
    ['framework_parties', 'Страни по рамково споразумение'],
  ]),
  type: new Map(Object.entries(AUTHORITY_TYPES)),
};

function nameOf(key: string, value: string): string | null {
  if (key === 'year') return value === 'unknown' ? 'Неизвестна' : value;
  return NAMES[key]?.get(value) ?? null;
}

/** What to call `count` values the site has no name for. Never the values: they are whatever was typed. */
export const unnamed = (count: number) =>
  count === 1 ? 'непозната стойност' : `${count} непознати стойности`;

const optionsOf = (group: FilterGroup): FilterOption[] =>
  group.categories ? group.categories.flatMap((c) => c.options) : (group.options ?? []);

function withOptions(group: FilterGroup, extra: FilterOption[]): FilterGroup {
  if (extra.length === 0) return group;
  if (!group.categories) return { ...group, options: [...(group.options ?? []), ...extra] };
  const category = { key: 'other', label: 'Избрани извън списъка', options: extra };
  return { ...group, categories: [...group.categories, category] };
}

/** `groups` come from the route with what the loader applied as `selected`. */
export function activeFilters(
  sp: URLSearchParams,
  groups: FilterGroup[],
  scope: ScopeFilter[] = [],
): ActiveFilters {
  const applied: AppliedFilter[] = [];
  const ignored: IgnoredFilter[] = [];
  const hrefWith = (key: string, values: string[]) =>
    withParams(sp, { [key]: values, cursor: null, page: null });
  const leftOut = (key: string, group: string, asked: string[], kept: string[]) => {
    const count = new Set(asked.filter((v) => v !== '' && !kept.includes(v))).size;
    if (count > 0) ignored.push({ key, group, count, removeHref: hrefWith(key, kept) });
  };

  const shown = groups.map((group) => {
    const { key, label, selected } = group;
    const listed = new Set(optionsOf(group).map((o) => o.value));
    const asked = group.type === 'radio' ? sp.getAll(key) : rawMulti(sp, key);
    const apply = (name: string | null, values: string[]) =>
      applied.push({
        key,
        group: label,
        label: name,
        values,
        removeHref: hrefWith(
          key,
          selected.filter((v) => !values.includes(v)),
        ),
      });
    // Values without a name are applied only when none has one (getMulti): together they match nothing. One line
    // and one ticked option stand for all of them, however many the address holds.
    if (selected.some((v) => !listed.has(v) && nameOf(key, v) === null)) {
      apply(null, asked);
      const value = asked.join(',');
      return withOptions({ ...group, selected: [value] }, [
        { value, label: unnamed(asked.length) },
      ]);
    }

    leftOut(key, label, asked, selected);
    const extra = selected.filter((v) => !listed.has(v));
    for (const value of extra) apply(nameOf(key, value), [value]);
    return withOptions(
      group,
      extra.map((value) => ({ value, label: nameOf(key, value)! })),
    );
  });

  for (const { key, label, selected } of scope)
    leftOut(key, label, sp.getAll(key), selected ? [selected] : []);

  return { groups: shown, applied, ignored };
}
