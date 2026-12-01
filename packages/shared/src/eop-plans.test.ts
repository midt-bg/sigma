import { describe, expect, it } from 'vitest';
import {
  EOP_ACTIVE_TENDER_STATUS_CODES,
  EOP_ANNUAL_PLANS_PORTAL_URL,
  EOP_CONTRACT_TYPES,
  EOP_CRITERIA,
  EOP_CURRENCY_CODES,
  EOP_DURATION_UNITS,
  EOP_FUNDING_SOURCES,
  EOP_PROCEDURE_TYPES,
  EOP_TENDER_STATUS_DESCRIPTIONS,
  EOP_TENDER_STATUSES,
  eopBuyerProfileUrl,
  eopTenderUrl,
  formatContractType,
  formatCriterion,
  formatCurrencyCode,
  formatDuration,
  formatFundingSource,
  formatProcedureType,
  formatTenderStatus,
  formatTenderStatusDescription,
  parseCpcDossierUrls,
} from './index';

describe('eop-plans shared labels and helpers', () => {
  it('defines official Bulgarian contract types, funding sources, duration units, and criteria', () => {
    expect(EOP_CONTRACT_TYPES).toEqual({
      1: 'Услуги',
      2: 'Доставки',
      3: 'Строителство',
    });
    expect(EOP_FUNDING_SOURCES).toEqual({
      1: 'Европейско финансиране',
      2: 'Национално финансиране',
      3: 'Други',
    });
    expect(EOP_DURATION_UNITS).toEqual({
      1: 'дни',
      2: 'месеца',
      3: 'години',
    });
    expect(EOP_CRITERIA).toEqual({
      1: 'Оптимално съотношение качество/цена',
      2: 'Най-ниска цена',
      3: 'Разходи',
    });
  });

  it('covers all official active tender statuses with clear descriptions', () => {
    expect(EOP_ACTIVE_TENDER_STATUS_CODES).toEqual([1, 5, 2, 6]);
    expect(EOP_TENDER_STATUSES).toEqual({
      1: 'Отворена',
      2: 'Затворена',
      5: 'Спряна',
      6: 'Сложна',
    });
    expect(EOP_TENDER_STATUS_DESCRIPTIONS[2]).toContain('оценка');
    expect(EOP_TENDER_STATUS_DESCRIPTIONS[6]).toContain('обособените позиции');
    expect(formatTenderStatusDescription(1)).toContain('оферти');
    expect(formatTenderStatusDescription(99)).toBeNull();
  });

  it('covers all official procedure types for plans and active tenders', () => {
    const requiredCodes = [
      1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26,
    ];
    for (const code of requiredCodes) {
      expect(EOP_PROCEDURE_TYPES[code]).toBeTruthy();
      expect(formatProcedureType(code)).toBe(EOP_PROCEDURE_TYPES[code]);
    }
    expect(formatProcedureType(2)).toBe('Открита процедура');
    expect(formatProcedureType(12)).toBe('Публично състезание');
    expect(formatProcedureType(14)).toBe('Събиране на оферти с обява');
    expect(formatProcedureType(26)).toBe(
      'Обществени поръчки на стойност по чл. 20, ал. 4, 6 и 8 от ЗОП',
    );
  });

  it('formats known enum codes and falls back cleanly on missing or invalid inputs', () => {
    expect(formatContractType(1)).toBe('Услуги');
    expect(formatContractType(null)).toBe('—');
    expect(formatContractType(undefined)).toBe('—');
    expect(formatContractType(999)).toBe('—');
    expect(formatContractType(1.5)).toBe('—');

    expect(formatFundingSource(1)).toBe('Европейско финансиране');
    expect(formatFundingSource(2)).toBe('Национално финансиране');
    expect(formatFundingSource(3)).toBe('Други');
    expect(formatFundingSource(0)).toBe('—');

    expect(formatTenderStatus(1)).toBe('Отворена');
    expect(formatTenderStatus(5)).toBe('Спряна');
    expect(formatTenderStatus(2)).toBe('Затворена');
    expect(formatTenderStatus(6)).toBe('Сложна');
    expect(formatTenderStatus(7)).toBe('—');

    expect(formatProcedureType(null)).toBe('—');
    expect(formatProcedureType(0)).toBe('—');

    expect(formatCriterion(1)).toBe('Оптимално съотношение качество/цена');
    expect(formatCriterion(2)).toBe('Най-ниска цена');
    expect(formatCriterion(3)).toBe('Разходи');
    expect(formatCriterion(null)).toBe('—');

    expect(EOP_CURRENCY_CODES[1]).toBe('EUR');
    expect(EOP_CURRENCY_CODES[3]).toBe('BGN');
    expect(formatCurrencyCode(1)).toBe('EUR');
    expect(formatCurrencyCode(3)).toBe('BGN');
    expect(formatCurrencyCode(999)).toBeNull();
    expect(formatCurrencyCode(null)).toBeNull();
  });

  it('formats singular and plural durations and rejects invalid values', () => {
    expect(formatDuration(1, 1)).toBe('1 ден');
    expect(formatDuration(15, 1)).toBe('15 дни');
    expect(formatDuration(1, 2)).toBe('1 месец');
    expect(formatDuration(12, 2)).toBe('12 месеца');
    expect(formatDuration(1, 3)).toBe('1 година');
    expect(formatDuration(3, 3)).toBe('3 години');
    expect(formatDuration(0, 2)).toBe('—');
    expect(formatDuration(-5, 2)).toBe('—');
    expect(formatDuration(Number.NaN, 2)).toBe('—');
    expect(formatDuration(null, 2)).toBe('—');
    expect(formatDuration(12, null)).toBe('—');
    expect(formatDuration(12, 99)).toBe('—');
  });

  it('builds official app.eop.bg tender and buyer profile URLs and exposes the plans portal URL', () => {
    expect(eopTenderUrl(123456)).toBe('https://app.eop.bg/today/123456');
    expect(eopTenderUrl(' 987654 ')).toBe('https://app.eop.bg/today/987654');
    expect(eopBuyerProfileUrl(4567)).toBe('https://app.eop.bg/buyer/4567');
    expect(eopBuyerProfileUrl(' 8901 ')).toBe('https://app.eop.bg/buyer/8901');
    expect(EOP_ANNUAL_PLANS_PORTAL_URL).toBe('https://app.eop.bg/today/reporting/search');
  });

  it('strictly validates and deduplicates КЗК dossier URLs on reg.cpc.bg', () => {
    expect(parseCpcDossierUrls(null)).toEqual([]);
    expect(parseCpcDossierUrls(undefined)).toEqual([]);
    expect(parseCpcDossierUrls('   ')).toEqual([]);
    expect(
      parseCpcDossierUrls(
        'http://reg.cpc.bg/Dossier.aspx?DossID=9990001, https://REG.CPC.BG/Dossier.aspx?DossID=9990002; http://reg.cpc.bg/Dossier.aspx?DossID=9990001',
      ),
    ).toEqual([
      'http://reg.cpc.bg/Dossier.aspx?DossID=9990001',
      'https://reg.cpc.bg/Dossier.aspx?DossID=9990002',
    ]);
    expect(
      parseCpcDossierUrls(
        [
          'javascript:alert(1)',
          'https://evil.example/reg.cpc.bg/Dossier.aspx?DossID=1',
          'https://reg.cpc.bg.evil.example/Dossier.aspx?DossID=2',
          'ftp://reg.cpc.bg/Dossier.aspx?DossID=3',
          'https://user:pass@reg.cpc.bg/Dossier.aspx?DossID=4',
          'not-a-url',
          'https://reg.cpc.bg/Dossier.aspx?DossID=9990003',
        ].join('\n'),
      ),
    ).toEqual(['https://reg.cpc.bg/Dossier.aspx?DossID=9990003']);
  });
});
