// describe_schema — the curated data dictionary the model reads before writing any SQL.
//
// It is ALSO the allow-list the SQL guard enforces (`ALLOWED_TABLES`, sql-ast-guard.ts), so a table
// listed here is a table the model can read. The line is drawn at what the site PUBLISHES, not at
// whether a row names a person: the assistant is a better way to search what is already on the page,
// and refusing it there would only make the same public fact harder to reach. `search_index` is
// therefore listed — its rows are the profiles the site serves, 'official' and 'person' included.
// What the site does not publish stays out at every route: `related_persons_internal` carries names
// that are never shown (ADR-0032), and the guard's own test walks every way of reaching it.
//
// Per spec §9 point 2 this is the highest-leverage prompt asset: a weak 27B writes correct SQL only
// if the dictionary spells out the non-obvious traps it cannot guess. Getting `SUM(amount)` instead
// of `SUM(amount_eur)` returns a garbage total attributed to АОП — defamation/disinfo by accident.
// Grounded in packages/db/migrations/0000_init.sql; keep in sync when the schema changes.

// Explicit assistant field contracts for the two procurement tables. The existing columns keep
// their order and names for wildcard queries and report bindings.
export const PUBLIC_PROCUREMENT_FIELDS = {
  contracts: [
    'id',
    'tender_id',
    'bidder_id',
    'amount',
    'currency',
    'signed_at',
    'contract_number',
    'signing_value',
    'current_value',
    'annex_count',
    'eu_funded',
    'bids_received',
    'contract_kind',
    'awarded_to_group',
    'value_flag',
    'date_flag',
    'amount_eur',
    'fx_converted',
    'fx_rate',
    'signing_value_eur',
    'current_value_eur',
    'lot_id',
    'document_number',
    'published_at',
    'contract_subject',
    'eu_programme',
    'duration_days',
    'winner_size',
    'contractor_country',
    'bids_sme',
    'bids_rejected',
    'bids_non_eea',
    'subcontractor_eik',
    'subcontractor_name',
    'subcontract_value',
    'eauction',
    'framework',
    'accelerated',
    'strategic',
    'created_at',
    'current_value_currency',
    'ordering_unit_name',
  ],
  amendments: [
    'id',
    'natural_key',
    'contract_number',
    'unp',
    'value_before',
    'value_after',
    'value_delta',
    'currency',
    'published_at',
    'document_number',
    'description',
    'source',
    'value_restated',
    'value_treatment',
    'value_suspect',
    'contract_number_raw',
    'link_method',
  ],
} as const;

export type ProjectedProcurementTable = keyof typeof PUBLIC_PROCUREMENT_FIELDS;

function procurementColumns(table: ProjectedProcurementTable, notes: Record<string, string>) {
  return PUBLIC_PROCUREMENT_FIELDS[table].map((field) => notes[field] ?? field).join(', ');
}

// Imperative rules — stated as MUST/NEVER so the model treats them as hard constraints, not hints.
export const DATA_TRAPS: string[] = [
  'Парични агрегати: СУМИРАЙ САМО `contracts.amount_eur` (каноничен EUR, безопасен за сумиране). ' +
    'НИКОГА не сумирай `contracts.amount` — то е „както е записано" в смесена валута (`currency`), само за показване.',
  'Канонична база за всяка парична сума: `contracts.amount_eur IS NOT NULL`. НЕ филтрирай по ' +
    '`value_flag`: включи `ok`, `review`, `annex_suspect`, `annex_total_suspect`, `value_low` и ' +
    'поправените `value_suspect` редове.',
  '`amount_eur IS NULL` означава, че няма използваема EUR стойност (например `value_suspect` без ' +
    'прогноза за поправка или чужда валута без FX курс); само тези редове се изключват от парични суми.',
  '`value_flag` ∈ {ok, review, annex_suspect, annex_total_suspect, value_suspect, value_low} мени ' +
    'значението на стойността на реда, но не и каноничната база; `date_flag` ∈ {ok, ' +
    'signed_after_publication} е вердикт за датата.',
  "`tenders.procedure_type = 'неизвестна'` маркира СИНТЕТИЧНИ (само-договорни) преписки — " +
    'изключи ги при анализ на разпределението по процедура, освен ако нарочно ги искаш.',
  '`lots` са на grain по обособена позиция — не ги брой едно към едно срещу `contracts`.',
  '`parties.ocid` НЕ Е УНП и никога не се join-ва като равно на УНП. УНП (`uniqueProcurementNumber`) ' +
    'свързва `tenders`/`contracts`.',
  'За класации/тотали предпочитай готовите rollup таблици (`authority_totals.spent_eur`, ' +
    '`company_totals.won_eur`) — те съвпадат с водещите числа на самия сайт.',
  'Свежест и обхват на данните идват от `data_freshness`; всяка справка цитира свежест по източник.',
  'В `JOIN … ON` ВИНАГИ квалифицирай колоните с псевдоним на таблицата (`a.id = b.id`) и свържи двете ' +
    'страни — константно или едностранно условие (`ON 1=1`) се отхвърля като декартово произведение.',
  '`run_sql` НЕ поддържа FTS `MATCH` (заявката се отхвърля от парсера) — за неточно/свободно търсене ' +
    'по име ползвай `semantic_search`, после join-вай по върнатия id; за класации ползвай rollup-ите.',
  '`run_sql` отхвърля функциите, които събират или раздуват текст: `group_concat`, `string_agg`, `concat`, ' +
    '`printf`, `format`, `hex`, `quote` и `json_*` — връщай отделни редове вместо един слепен текст.',
];

export interface TableDoc {
  name: string;
  grain: string;
  columns: string; // compact "col (note)" list — full DDL lives in the migration
}

export const TABLES: TableDoc[] = [
  {
    name: 'authorities',
    grain: 'един възложител',
    columns: 'id, name, type_group, settlement, region, bulstat',
  },
  {
    name: 'tenders',
    grain: 'една преписка/процедура',
    columns:
      "id, source_id (УНП), authority_id→authorities, cpv_code, cpv_description, procedure_type ('неизвестна'=синтетична)",
  },
  {
    name: 'lots',
    grain: 'обособена позиция',
    columns: 'id, tender_id→tenders, cpv_code, value_amount',
  },
  {
    name: 'bidders',
    grain: 'един изпълнител',
    columns:
      "id, name, kind ('company'|'consortium'|'framework_parties' — страните по рамково споразумение, " +
      'не обединение), eik_normalized, eik_valid',
  },
  {
    name: 'contracts',
    grain: 'един възложен договор (на ниво лот)',
    columns: procurementColumns('contracts', {
      tender_id: 'tender_id→tenders',
      bidder_id: 'bidder_id→bidders',
      amount: 'amount (за показване, в currency)',
      amount_eur: 'amount_eur (каноничен EUR; сумирай с amount_eur IS NOT NULL)',
      framework:
        'framework (1 = поръчка по рамково споразумение; 2 = самото споразумение — таванът му е в ' +
        'signing_value_eur, а amount_eur е NULL; таванът не се сумира)',
    }),
  },
  {
    name: 'amendments',
    grain: 'един анекс',
    columns: procurementColumns('amendments', {
      unp: 'unp (УНП→tenders.source_id)',
      contract_number: 'contract_number (за връзка с contracts използвай и УНП на процедурата)',
    }),
  },
  {
    name: 'parties',
    grain: 'страна по OCDS преписка',
    columns:
      'party_key, eik, source, ocid (≠ УНП!), party_id, name, street_address, locality, ' +
      'region_nuts, contact_email, contact_phone',
  },
  {
    name: 'authority_totals',
    grain: 'rollup на възложител',
    columns:
      'authority_id, name, region (NUTS3; NULL=неразпределени), spent_eur, contracts, suppliers, …',
  },
  {
    name: 'company_totals',
    grain: 'rollup на изпълнител',
    columns: 'bidder_id, won_eur, contracts, authorities, …',
  },
  {
    name: 'sector_totals',
    grain: 'rollup по CPV раздел',
    columns: 'division, value_eur, contracts',
  },
  {
    name: 'home_totals',
    grain: 'единичен ред — глобални суми',
    columns: 'contracts, value_eur, authorities, bidders, suspect, as_of',
  },
  {
    name: 'facet_counts',
    grain: 'брой за филтър-фасет',
    columns:
      "facet ('procedure'|'eu'|'sector'|'year'|'single_offer'), key, contracts, value_eur (при 'single_offer': key 'known' = договорите с известен брой оферти, 'one' = тези с една оферта; value_eur — сумата на положителните стойности)",
  },
  {
    name: 'contract_rollup',
    grain: 'обобщение на списъка с договори за всяка комбинация от филтрите',
    columns:
      "procedure_type, eu, sector, one_offer, value_bucket, year ('(all)' = филтърът не е зададен), contracts, value_eur, unverified",
  },
  {
    name: 'flow_pairs',
    grain: 'поток възложител→изпълнител',
    columns:
      'authority_id, bidder_id, authority_name, bidder_name, bidder_kind, won_eur, contracts',
  },
  {
    name: 'search_index',
    grain: 'FTS5 индекс',
    columns:
      "kind ('authority'|'company'|'contract'|'official'|'person'), ref, title, ident, subtitle, amount UNINDEXED",
  },
  {
    name: 'data_freshness',
    grain: 'view — свежест/обхват',
    columns: 'source, as_of, refreshed_at',
  },
];

// Canonical example queries — the model adapts these rather than inventing joins from scratch.
export const CANONICAL_QUERIES: { intent: string; sql: string }[] = [
  {
    intent: 'Най-големи възложители по похарчено',
    sql: 'SELECT a.name, a.id AS authority_id, t.spent_eur\nFROM authority_totals t JOIN authorities a ON a.id = t.authority_id\nORDER BY t.spent_eur DESC LIMIT 20;',
  },
  {
    intent: 'Най-големи изпълнители по спечелено',
    sql: 'SELECT b.name, b.id AS bidder_id, t.won_eur\nFROM company_totals t JOIN bidders b ON b.id = t.bidder_id\nORDER BY t.won_eur DESC LIMIT 20;',
  },
  {
    intent: 'Разход по година (timeseries) — само чисти EUR редове',
    sql: 'SELECT substr(c.signed_at, 1, 4) AS year, SUM(c.amount_eur) AS total_eur\nFROM contracts c\nWHERE c.amount_eur IS NOT NULL AND c.signed_at IS NOT NULL\nGROUP BY year ORDER BY year;',
  },
  {
    intent:
      'Дял на договорите с една оферта — сред договорите с известен брой оферти, както на сайта (стойност само от положителните суми)',
    sql: 'SELECT\n  SUM(CASE WHEN c.bids_received = 1 THEN 1 ELSE 0 END) AS single_offer,\n  COUNT(*) AS contracts,\n  SUM(CASE WHEN c.bids_received = 1 AND c.amount_eur > 0 THEN c.amount_eur ELSE 0 END) AS single_offer_eur,\n  SUM(CASE WHEN c.amount_eur > 0 THEN c.amount_eur ELSE 0 END) AS total_eur\nFROM contracts c WHERE c.bids_received >= 1;',
  },
  {
    intent: 'Разход по CPV сектор',
    sql: 'SELECT s.division, s.value_eur, s.contracts\nFROM sector_totals s ORDER BY s.value_eur DESC LIMIT 20;',
  },
  {
    intent: 'Възложители с най-висок дял договори с една оферта (сигнал за слаба конкуренция)',
    sql: 'SELECT a.name, t.authority_id AS authority_id, COUNT(*) AS contracts,\n  SUM(CASE WHEN c.bids_received = 1 THEN 1 ELSE 0 END) AS single_offer,\n  SUM(CASE WHEN c.bids_received = 1 THEN 1 ELSE 0 END) * 1.0 / COUNT(*) AS single_offer_share\nFROM contracts c JOIN tenders t ON t.id = c.tender_id JOIN authorities a ON a.id = t.authority_id\nWHERE c.bids_received >= 1\nGROUP BY t.authority_id HAVING COUNT(*) >= 20\nORDER BY single_offer_share DESC, contracts DESC LIMIT 20;',
  },
  {
    intent:
      'Концентрация на доставчици при възложител (HHI — близо до 1 = малко доставчици взимат всичко)',
    sql: 'WITH pair AS (\n  SELECT t.authority_id AS authority_id, c.bidder_id AS bidder_id, SUM(c.amount_eur) AS spent\n  FROM contracts c JOIN tenders t ON t.id = c.tender_id\n  WHERE c.amount_eur IS NOT NULL\n  GROUP BY t.authority_id, c.bidder_id\n), tot AS (\n  SELECT authority_id, SUM(spent) AS total, COUNT(*) AS suppliers FROM pair GROUP BY authority_id\n)\nSELECT a.name, p.authority_id AS authority_id, tot.suppliers AS suppliers,\n  SUM((p.spent / tot.total) * (p.spent / tot.total)) AS hhi\nFROM pair p JOIN tot ON tot.authority_id = p.authority_id JOIN authorities a ON a.id = p.authority_id\nWHERE tot.suppliers >= 2\nGROUP BY p.authority_id ORDER BY hhi DESC LIMIT 20;',
  },
  {
    intent: 'Разход по месеци (timeseries) — само валидно датирани, чисти EUR редове',
    sql: "SELECT substr(c.signed_at, 1, 7) AS period, SUM(c.amount_eur) AS total_eur, COUNT(*) AS contracts\nFROM contracts c\nWHERE c.amount_eur IS NOT NULL AND substr(c.signed_at, 1, 4) GLOB '[0-9][0-9][0-9][0-9]'\n  AND c.signed_at >= '2020-01-01' AND c.signed_at <= date('now')\nGROUP BY period ORDER BY period;",
  },
  {
    intent: 'Разход по област (NUTS3) — от rollup-а; празно region = неразпределени',
    sql: 'SELECT region, SUM(spent_eur) AS value_eur, SUM(contracts) AS contracts\nFROM authority_totals GROUP BY region ORDER BY value_eur DESC;',
  },
  {
    intent:
      'Най-големи потоци възложител→изпълнител (ребрата на графа на връзките; за един субект добави WHERE authority_id = … или bidder_id = …)',
    sql: 'SELECT authority_name, bidder_name, won_eur, contracts\nFROM flow_pairs ORDER BY won_eur DESC LIMIT 20;',
  },
];

/** Build the schema prompt asset the agent reads before writing SQL (returned by the tool). */
export function describeSchema(): string {
  const traps = DATA_TRAPS.map((t, i) => `${i + 1}. ${t}`).join('\n');
  const tables = TABLES.map((t) => `- ${t.name} — grain: ${t.grain}\n    ${t.columns}`).join('\n');
  const queries = CANONICAL_QUERIES.map((q) => `-- ${q.intent}\n${q.sql}`).join('\n\n');
  return [
    '# Речник на данните (чети преди да пишеш SQL)',
    '\n## Задължителни правила (капани в данните)\n' + traps,
    '\n## Таблици\n' + tables,
    '\n## Канонични примерни заявки\n' + queries,
  ].join('\n');
}
