// Official ЦАИС ЕОП (app.eop.bg / service.eop.bg) enum dictionaries and formatting helpers for
// Indicative Annual Procurement Plans (чл. 230а ЗОП) and Active Published Tenders.
//
// Numeric codes match NX1.Model.Enums (verified against app.eop.bg and
// storage.eop.bg/translations/bg-BG.json). Pure data + string formatting, safe for client bundles.

export type EopActiveTenderStatusCode = 1 | 2 | 5 | 6;

/** Active tender statuses ingested from GetPublishedTendersAdvancedSearchResult, in display order. */
export const EOP_ACTIVE_TENDER_STATUS_CODES: readonly EopActiveTenderStatusCode[] = [
  1, 5, 2, 6,
] as const;

export const EOP_CONTRACT_TYPES: Readonly<Record<number, string>> = Object.freeze({
  1: 'Услуги',
  2: 'Доставки',
  3: 'Строителство',
});

export const EOP_FUNDING_SOURCES: Readonly<Record<number, string>> = Object.freeze({
  1: 'Европейско финансиране',
  2: 'Национално финансиране',
  3: 'Други',
});

export const EOP_DURATION_UNITS: Readonly<Record<number, string>> = Object.freeze({
  1: 'дни',
  2: 'месеца',
  3: 'години',
});

const EOP_DURATION_UNITS_SINGULAR: Readonly<Record<number, string>> = Object.freeze({
  1: 'ден',
  2: 'месец',
  3: 'година',
});

/** Union of NX1.Model.Enums.ProcedureType and AnnualProcurementPlanItemProcedureType. */
export const EOP_PROCEDURE_TYPES: Readonly<Record<number, string>> = Object.freeze({
  1: 'Договаряне без публикуване на обявление за поръчка',
  2: 'Открита процедура',
  3: 'Ограничена процедура',
  4: 'Състезателна процедура с договаряне',
  5: 'Договаряне с предварителна покана за участие',
  6: 'Състезателен диалог',
  7: 'Партньорство за иновации',
  8: 'Договаряне без предварителна покана за участие',
  9: 'Договаряне без предварително обявление',
  10: 'Договаряне с публикуване на обявление за поръчка',
  11: 'Конкурс за проект - открит',
  12: 'Публично състезание',
  13: 'Пряко договаряне',
  14: 'Събиране на оферти с обява',
  15: 'Покана до определени лица',
  16: 'Вътрешен конкурентен избор по РС',
  17: 'Квалификационна система',
  18: 'Динамична система за покупки',
  19: 'Пазарни консултации',
  20: 'Ограничена процедура по КС',
  21: 'Ограничена процедура по ДСП',
  22: 'Договаряне с предварителна покана за участие по КС',
  23: 'Събиране на заявки',
  24: 'Конкурс за проект - ограничен',
  25: 'Извън приложното поле на ЗОП',
  26: 'Обществени поръчки на стойност по чл. 20, ал. 4, 6 и 8 от ЗОП',
});

/** Official TenderStatusFilter labels for active published tenders. */
export const EOP_TENDER_STATUSES: Readonly<Record<EopActiveTenderStatusCode, string>> =
  Object.freeze({
    1: 'Отворена',
    2: 'Затворена',
    5: 'Спряна',
    6: 'Сложна',
  });

/** Short Bulgarian clarifications for active tender statuses so UI surfaces never mislabel them. */
export const EOP_TENDER_STATUS_DESCRIPTIONS: Readonly<Record<EopActiveTenderStatusCode, string>> =
  Object.freeze({
    1: 'Приема оферти до крайния срок',
    2: 'Срокът за подаване на оферти е изтекъл; процедурата е в оценка',
    5: 'Временно спряна процедура (напр. при обжалване)',
    6: 'Многопозиционна процедура със смесен статус на обособените позиции',
  });

/** Official AwardMethod / Criterion labels. */
export const EOP_CRITERIA: Readonly<Record<number, string>> = Object.freeze({
  1: 'Оптимално съотношение качество/цена',
  2: 'Най-ниска цена',
  3: 'Разходи',
});

/** Official CurrencyType numeric codes from NX1.Model.Enums.CurrencyType. */
export const EOP_CURRENCY_CODES: Readonly<Record<number, string>> = Object.freeze({
  1: 'EUR',
  2: 'USD',
  3: 'BGN',
  4: 'NOK',
  5: 'GBP',
  6: 'ISK',
  8: 'CHF',
  9: 'SEK',
  10: 'JPY',
  16: 'RON',
  17: 'CZK',
  18: 'DKK',
  19: 'PLN',
  20: 'HUF',
  21: 'MKD',
  22: 'TRY',
});

function lookupCode(
  table: Readonly<Record<number, string>>,
  code: number | null | undefined,
): string | null {
  if (typeof code !== 'number' || !Number.isInteger(code)) return null;
  return Object.hasOwn(table, code) ? table[code]! : null;
}

export function formatContractType(code: number | null | undefined): string {
  return lookupCode(EOP_CONTRACT_TYPES, code) ?? '—';
}

export function formatProcedureType(code: number | null | undefined): string {
  return lookupCode(EOP_PROCEDURE_TYPES, code) ?? '—';
}

export function formatTenderStatus(code: number | null | undefined): string {
  return lookupCode(EOP_TENDER_STATUSES, code) ?? '—';
}

export function formatTenderStatusDescription(code: number | null | undefined): string | null {
  return lookupCode(EOP_TENDER_STATUS_DESCRIPTIONS, code);
}

export function formatFundingSource(code: number | null | undefined): string {
  return lookupCode(EOP_FUNDING_SOURCES, code) ?? '—';
}

export function formatCriterion(code: number | null | undefined): string {
  return lookupCode(EOP_CRITERIA, code) ?? '—';
}

export function formatCurrencyCode(code: number | null | undefined): string | null {
  return lookupCode(EOP_CURRENCY_CODES, code);
}

export function formatDuration(
  value: number | null | undefined,
  unit: number | null | undefined,
): string {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return '—';
  const unitLabel =
    value === 1
      ? lookupCode(EOP_DURATION_UNITS_SINGULAR, unit)
      : lookupCode(EOP_DURATION_UNITS, unit);
  if (!unitLabel) return '—';
  return `${value} ${unitLabel}`;
}

export const EOP_ANNUAL_PLANS_PORTAL_URL = 'https://app.eop.bg/today/reporting/search';

export function eopTenderUrl(tenderId: number | string): string {
  return `https://app.eop.bg/today/${String(tenderId).trim()}`;
}

export function eopBuyerProfileUrl(organizationId: number | string): string {
  return `https://app.eop.bg/buyer/${String(organizationId).trim()}`;
}

interface ParsedUrl {
  readonly protocol: string;
  readonly hostname: string;
  readonly username: string;
  readonly password: string;
  readonly href: string;
}

type UrlConstructor = new (input: string) => ParsedUrl;

/**
 * Parse and strictly validate КЗК (Commission for Protection of Competition) dossier URLs.
 * Keeps only http(s) URLs whose host is strictly `reg.cpc.bg`, deduplicated in source order.
 */
export function parseCpcDossierUrls(raw: string | null | undefined): string[] {
  if (typeof raw !== 'string') return [];
  const trimmed = raw.trim();
  if (!trimmed) return [];
  const UrlCtor = (globalThis as unknown as { URL: UrlConstructor }).URL;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const token of trimmed.split(/[\s,;]+/)) {
    if (!token) continue;
    let url: ParsedUrl;
    try {
      url = new UrlCtor(token);
    } catch {
      continue;
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') continue;
    if (url.hostname.toLowerCase() !== 'reg.cpc.bg') continue;
    if (url.username || url.password) continue;
    if (!seen.has(url.href)) {
      seen.add(url.href);
      out.push(url.href);
    }
  }
  return out;
}
