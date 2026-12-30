// The dates the data goes up to, for the system prompt (spec §9.7): one per source, from `data_freshness`.

/** What each source of the contracts is called in an answer (scripts/normalize-raw.sql writes the keys). */
const SOURCES: Record<string, string> = {
  eop: 'ЦАИС ЕОП',
  ocds: 'OCDS данни на АОП',
};

/** „ЦАИС ЕОП: договори до 2026-06-18“ for every source with a date, or undefined when there is none. */
export async function readFreshness(db: D1Database): Promise<string | undefined> {
  const { results } = await db
    .prepare('SELECT source, as_of FROM data_freshness ORDER BY source')
    .all<{ source: string; as_of: string | null }>();
  const lines = results.flatMap(({ source, as_of }) => {
    const day = /^\d{4}-\d{2}-\d{2}/.exec(as_of ?? '')?.[0];
    return day ? [`${SOURCES[source] ?? 'други източници'}: договори до ${day}`] : [];
  });
  return lines.length > 0 ? lines.join('; ') : undefined;
}
