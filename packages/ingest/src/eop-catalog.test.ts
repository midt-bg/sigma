import { describe, expect, it, vi } from 'vitest';
import {
  BGN_EUR_PEG,
  computeActiveTenderStats,
  computePlanStats,
  EOP_ACTIVE_TENDERS_PATH,
  EOP_ANNUAL_PLANS_PATH,
  EOP_SERVICE_BASE_URL,
  fetchActiveTendersPage,
  fetchAllActiveTenders,
  fetchAllActiveTendersForStatus,
  fetchAllAnnualPlans,
  fetchAnnualPlansPage,
  normalizeActiveTender,
  normalizeAnnualPlan,
  normalizeBuyerEik,
  type RawActiveTenderItem,
  type RawAnnualPlanItem,
} from './eop-catalog';

const SYNCED_AT = '2026-12-01T10:00:00Z';

function makeRawPlan(overrides: Partial<RawAnnualPlanItem> = {}): RawAnnualPlanItem {
  return {
    AnnualProcurementPlanItemId: 1001,
    AnnualProcurementPlanId: 201,
    OrganizationId: 500,
    Year: 2027,
    PlanVersion: 2,
    BuyerName: '  Община Тест  ',
    BuyerRegistryNumber: ' 999000101 ',
    BuyerBatchNumber: 42,
    ConfirmationDate: '2026-11-15T12:00:00Z',
    PublishedDate: '2026-11-20T09:14:16Z',
    OrderNumber: 3,
    Name: '  Доставка на тестово оборудване  ',
    TypeOfContract: 2,
    CpvCodeText: '30213000 - Компютри',
    EstimatedValue: 12345.678,
    FundingSource: 1,
    SecuredFunding: true,
    ProcedureType: 12,
    EstimatedProcurementDate: '2027-03-10T00:00:00Z',
    EstimatedContractDate: '2027-05-01T00:00:00Z',
    EstimatedExecutionStartDate: '2027-05-15T00:00:00Z',
    EstimatedExecutionDurationValue: 12,
    EstimatedExecutionDurationUnit: 2,
    AdditionalInformation: '  Допълнителна бележка  ',
    AdministrativeInformation: '  Административни указания  ',
    RelatedTenderSpecialNumbers: '99901-2027-0001',
    ...overrides,
  };
}

function makeRawTender(overrides: Partial<RawActiveTenderItem> = {}): RawActiveTenderItem {
  return {
    TenderId: 500001,
    PublishedTenderId: 600001,
    OrganizationId: 500,
    SpecialNumber: '99901-2026-0042',
    ParentTenderId: 499999,
    ParentTenderSpecialNumber: '99901-2025-0099',
    TenderName: '  Ремонт на тестова сграда  ',
    TenderDescription: '  Основен ремонт  ',
    OrganizationName: '  Община Тест  ',
    OwnerRegistryNumber: '999000101',
    TenderStatus: 1,
    TypeOfContract: 3,
    ProcedureType: 2,
    TenderMainCpv: '45000000',
    TenderAmount: 195583,
    TenderCurrency: 3,
    PublicationDate: '2026-11-28T10:00:00Z',
    OffersReceivingDeadline: '2026-12-20T21:59:59Z',
    LotCount: 2,
    OfferCount: 4,
    Criterion: 1,
    Specialty: {
      IsEUFunded: true,
      IsAppealProceedingsInstituted: false,
      IsSocialService: false,
      HasGreenCriteria: true,
      HasStrategicRequirements: false,
    },
    IsComplainedAbout: false,
    IsStrategicTender: false,
    IsEcoTender: false,
    IsSocialTender: false,
    IsInnovativeTender: true,
    IsFrameworkAgreement: true,
    IsJointProcurement: true,
    HasPreliminaryControl: true,
    HasEuropeanProgramCode: false,
    EuropeanProgramCodes: '  BG16FFPR002  ',
    EuropeanProgramText: '  Програма за тестово развитие  ',
    DossierLinks: '  http://reg.cpc.bg/Dossier.aspx?DossID=9990001  ',
    ...overrides,
  };
}

describe('normalizeBuyerEik', () => {
  it('accepts valid 9- and 13-digit EIKs, extracts the first valid EIK from multi-EIK strings, and rejects invalid values', () => {
    expect(normalizeBuyerEik('999000101')).toBe('999000101');
    expect(normalizeBuyerEik(' 999000102 ')).toBe('999000102');
    expect(normalizeBuyerEik('9990001010001')).toBe('9990001010001');
    expect(normalizeBuyerEik(' 9990001010002 ')).toBe('9990001010002');
    expect(normalizeBuyerEik('999000101, 999000202')).toBe('999000101');
    expect(normalizeBuyerEik('9990001010001;999000202')).toBe('9990001010001');
    expect(normalizeBuyerEik('INVALID, 999000202 ; 999000303')).toBe('999000202');
    expect(normalizeBuyerEik('99900010')).toBeNull();
    expect(normalizeBuyerEik('9990001011')).toBeNull();
    expect(normalizeBuyerEik('99900010112345')).toBeNull();
    expect(normalizeBuyerEik('BG999000101')).toBeNull();
    expect(normalizeBuyerEik(' , ; ')).toBeNull();
    expect(normalizeBuyerEik('')).toBeNull();
    expect(normalizeBuyerEik(null)).toBeNull();
  });
});

describe('normalizeAnnualPlan', () => {
  it('normalizes a complete raw plan item with authority_id, CPV division, and truncated dates', () => {
    const row = normalizeAnnualPlan(makeRawPlan(), SYNCED_AT);
    expect(row).toEqual({
      item_id: 1001,
      plan_id: 201,
      year: 2027,
      plan_version: 2,
      order_number: 3,
      organization_id: 500,
      buyer_eik: '999000101',
      authority_id: 'auth:999000101',
      buyer_name: 'Община Тест',
      buyer_batch_number: 42,
      name: 'Доставка на тестово оборудване',
      contract_type: 2,
      cpv_code: '30213000',
      cpv_division: '30',
      procedure_type: 12,
      estimated_value_eur: 12345.68,
      funding_source: 1,
      secured_funding: 1,
      estimated_procurement_date: '2027-03-10',
      estimated_contract_date: '2027-05-01',
      estimated_execution_start_date: '2027-05-15',
      duration_value: 12,
      duration_unit: 2,
      confirmation_date: '2026-11-15',
      published_date: '2026-11-20',
      additional_info: 'Допълнителна бележка',
      administrative_info: 'Административни указания',
      related_tender_numbers: '99901-2027-0001',
      synced_at: SYNCED_AT,
    });
  });

  it('handles nulls, array related tenders, non-numeric CPV text, false/null secured funding, and default version', () => {
    const row = normalizeAnnualPlan(
      makeRawPlan({
        PlanVersion: null,
        BuyerRegistryNumber: 'INVALID',
        CpvCodeText: 'няма код',
        EstimatedValue: null,
        SecuredFunding: false,
        EstimatedProcurementDate: 'not-a-date',
        AdditionalInformation: '   ',
        RelatedTenderSpecialNumbers: ['99901-2027-0001', ' ', '99901-2027-0002'],
      }),
      SYNCED_AT,
    );
    expect(row?.plan_version).toBe(1);
    expect(row?.buyer_eik).toBeNull();
    expect(row?.authority_id).toBeNull();
    expect(row?.cpv_code).toBe('няма код');
    expect(row?.cpv_division).toBeNull();
    expect(row?.estimated_value_eur).toBeNull();
    expect(row?.secured_funding).toBe(0);
    expect(row?.estimated_procurement_date).toBeNull();
    expect(row?.additional_info).toBeNull();
    expect(row?.related_tender_numbers).toBe('99901-2027-0001,99901-2027-0002');

    const rowNulls = normalizeAnnualPlan(
      makeRawPlan({
        OrderNumber: null,
        BuyerBatchNumber: null,
        CpvCodeText: null,
        SecuredFunding: null,
        RelatedTenderSpecialNumbers: [],
      }),
      SYNCED_AT,
    );
    expect(rowNulls?.order_number).toBeNull();
    expect(rowNulls?.buyer_batch_number).toBeNull();
    expect(rowNulls?.cpv_code).toBeNull();
    expect(rowNulls?.secured_funding).toBeNull();
    expect(rowNulls?.related_tender_numbers).toBeNull();
  });

  it('drops structurally invalid plan rows', () => {
    expect(
      normalizeAnnualPlan(makeRawPlan({ AnnualProcurementPlanItemId: 0 }), SYNCED_AT),
    ).toBeNull();
    expect(
      normalizeAnnualPlan(makeRawPlan({ AnnualProcurementPlanId: null }), SYNCED_AT),
    ).toBeNull();
    expect(normalizeAnnualPlan(makeRawPlan({ Year: undefined }), SYNCED_AT)).toBeNull();
    expect(normalizeAnnualPlan(makeRawPlan({ BuyerName: '  ' }), SYNCED_AT)).toBeNull();
    expect(normalizeAnnualPlan(makeRawPlan({ Name: '' }), SYNCED_AT)).toBeNull();
  });
});

describe('normalizeActiveTender', () => {
  it('converts BGN amounts via the fixed peg and folds Specialty flags cleanly', () => {
    const row = normalizeActiveTender(makeRawTender(), SYNCED_AT);
    expect(row).toEqual({
      tender_id: 500001,
      published_tender_id: 600001,
      special_number: '99901-2026-0042',
      organization_id: 500,
      buyer_eik: '999000101',
      authority_id: 'auth:999000101',
      buyer_name: 'Община Тест',
      name: 'Ремонт на тестова сграда',
      description: 'Основен ремонт',
      status_code: 1,
      contract_type: 3,
      procedure_type: 2,
      cpv_code: '45000000',
      cpv_division: '45',
      estimated_value_eur: Math.round((195583 / BGN_EUR_PEG) * 100) / 100,
      original_amount: 195583,
      original_currency: 'BGN',
      publication_date: '2026-11-28',
      offers_deadline: '2026-12-20T21:59:59Z',
      lot_count: 2,
      offer_count: 4,
      is_eu_funded: 1,
      is_complained: 0,
      is_strategic: 0,
      is_eco: 1,
      is_social: 0,
      is_framework: 1,
      is_joint: 1,
      is_innovative: 1,
      has_preliminary_control: 1,
      criterion: 1,
      eu_program_codes: 'BG16FFPR002',
      eu_program_text: 'Програма за тестово развитие',
      dossier_links: 'http://reg.cpc.bg/Dossier.aspx?DossID=9990001',
      parent_tender_id: 499999,
      parent_tender_number: '99901-2025-0099',
      synced_at: SYNCED_AT,
    });
  });

  it('handles zero offer count, negative/invalid numeric detail fields, and array program/dossier lists', () => {
    const row = normalizeActiveTender(
      makeRawTender({
        OrganizationId: 0,
        OfferCount: 0,
        ParentTenderId: -1,
        ParentTenderSpecialNumber: '  ',
        IsFrameworkAgreement: false,
        IsJointProcurement: false,
        IsInnovativeTender: false,
        HasPreliminaryControl: false,
        EuropeanProgramCodes: ['BG16FFPR001', ' ', 'BG16FFPR002'],
        DossierLinks: [
          'http://reg.cpc.bg/Dossier.aspx?DossID=9990001',
          'http://reg.cpc.bg/Dossier.aspx?DossID=9990002',
        ],
      }),
      SYNCED_AT,
    );
    expect(row?.organization_id).toBeNull();
    expect(row?.offer_count).toBe(0);
    expect(row?.parent_tender_id).toBeNull();
    expect(row?.parent_tender_number).toBeNull();
    expect(row?.is_framework).toBe(0);
    expect(row?.is_joint).toBe(0);
    expect(row?.is_innovative).toBe(0);
    expect(row?.has_preliminary_control).toBe(0);
    expect(row?.eu_program_codes).toBe('BG16FFPR001,BG16FFPR002');
    expect(row?.dossier_links).toBe(
      'http://reg.cpc.bg/Dossier.aspx?DossID=9990001,http://reg.cpc.bg/Dossier.aspx?DossID=9990002',
    );

    const rowNeg = normalizeActiveTender(makeRawTender({ OfferCount: -2 }), SYNCED_AT);
    expect(rowNeg?.offer_count).toBeNull();
  });

  it('keeps EUR as-is, nulls estimated_value_eur for non-EUR/BGN while keeping original amount/currency', () => {
    const eur = normalizeActiveTender(
      makeRawTender({ TenderAmount: 50000.555, TenderCurrency: 1 }),
      SYNCED_AT,
    );
    expect(eur?.estimated_value_eur).toBe(50000.56);
    expect(eur?.original_amount).toBe(50000.56);
    expect(eur?.original_currency).toBe('EUR');

    const usd = normalizeActiveTender(
      makeRawTender({ TenderAmount: 75000, TenderCurrency: 2 }),
      SYNCED_AT,
    );
    expect(usd?.estimated_value_eur).toBeNull();
    expect(usd?.original_amount).toBe(75000);
    expect(usd?.original_currency).toBe('USD');

    const noAmount = normalizeActiveTender(
      makeRawTender({
        TenderAmount: null,
        TenderCurrency: null,
        OffersReceivingDeadline: null,
        Deadline: '2026-12-31',
        LotCount: -1,
        TenderStatus: null,
        OwnerRegistryNumber: null,
        Specialty: null,
        HasEuropeanProgramCode: true,
        IsComplainedAbout: true,
        IsStrategicTender: true,
        IsEcoTender: true,
        IsSocialTender: true,
      }),
      SYNCED_AT,
      5,
    );
    expect(noAmount?.estimated_value_eur).toBeNull();
    expect(noAmount?.original_amount).toBeNull();
    expect(noAmount?.original_currency).toBeNull();
    expect(noAmount?.offers_deadline).toBe('2026-12-31');
    expect(noAmount?.lot_count).toBe(0);
    expect(noAmount?.status_code).toBe(5);
    expect(noAmount?.authority_id).toBeNull();
    expect(noAmount?.is_eu_funded).toBe(1);
    expect(noAmount?.is_complained).toBe(1);
    expect(noAmount?.is_strategic).toBe(1);
    expect(noAmount?.is_eco).toBe(1);
    expect(noAmount?.is_social).toBe(1);

    const invalidDeadline = normalizeActiveTender(
      makeRawTender({ OffersReceivingDeadline: 'invalid', Deadline: null }),
      SYNCED_AT,
    );
    expect(invalidDeadline?.offers_deadline).toBeNull();

    const emptyDeadline = normalizeActiveTender(
      makeRawTender({ OffersReceivingDeadline: null, Deadline: null }),
      SYNCED_AT,
    );
    expect(emptyDeadline?.offers_deadline).toBeNull();
  });

  it('drops structurally invalid tender rows', () => {
    expect(normalizeActiveTender(makeRawTender({ TenderId: null }), SYNCED_AT)).toBeNull();
    expect(normalizeActiveTender(makeRawTender({ TenderStatus: null }), SYNCED_AT)).toBeNull();
    expect(normalizeActiveTender(makeRawTender({ OrganizationName: '' }), SYNCED_AT)).toBeNull();
    expect(normalizeActiveTender(makeRawTender({ TenderName: '  ' }), SYNCED_AT)).toBeNull();
  });
});

describe('computePlanStats and computeActiveTenderStats', () => {
  it('computes deterministic plan rollups across all five dimensions', () => {
    const p1 = normalizeAnnualPlan(
      makeRawPlan({
        AnnualProcurementPlanItemId: 1,
        BuyerRegistryNumber: '999000101',
        TypeOfContract: 1,
        CpvCodeText: '45000000',
        ProcedureType: 2,
        EstimatedValue: 100000,
        FundingSource: 1,
        SecuredFunding: true,
        EstimatedProcurementDate: '2027-02-01T00:00:00Z',
      }),
      SYNCED_AT,
    )!;
    const p2 = normalizeAnnualPlan(
      makeRawPlan({
        AnnualProcurementPlanItemId: 2,
        BuyerRegistryNumber: '999000101',
        TypeOfContract: 1,
        CpvCodeText: '45000000',
        ProcedureType: 26,
        EstimatedValue: 50000,
        FundingSource: 2,
        SecuredFunding: false,
        EstimatedProcurementDate: '2027-02-15T00:00:00Z',
      }),
      SYNCED_AT,
    )!;
    const p3 = normalizeAnnualPlan(
      makeRawPlan({
        AnnualProcurementPlanItemId: 3,
        BuyerRegistryNumber: null,
        BuyerName: 'Институция Тест Без ЕИК',
        TypeOfContract: null,
        CpvCodeText: null,
        ProcedureType: null,
        EstimatedValue: null,
        FundingSource: 3,
        SecuredFunding: null,
        EstimatedProcurementDate: null,
      }),
      SYNCED_AT,
    )!;

    const stats = computePlanStats([p1, p2, p3]);
    expect(stats.find((s) => s.dimension === 'all')).toEqual({
      year: 2027,
      dimension: 'all',
      bucket: 'all',
      plan_count: 3,
      total_value_eur: 150000,
      authority_count: 2,
      secured_count: 1,
      eu_count: 1,
    });
    expect(stats.find((s) => s.dimension === 'month' && s.bucket === '2027-02')).toEqual({
      year: 2027,
      dimension: 'month',
      bucket: '2027-02',
      plan_count: 2,
      total_value_eur: 150000,
      authority_count: 1,
      secured_count: 1,
      eu_count: 1,
    });
    expect(stats.find((s) => s.dimension === 'contract_type' && s.bucket === '1')?.plan_count).toBe(
      2,
    );
    expect(stats.find((s) => s.dimension === 'cpv_division' && s.bucket === '45')?.plan_count).toBe(
      2,
    );
    expect(
      stats.find((s) => s.dimension === 'procedure_type' && s.bucket === '26')?.plan_count,
    ).toBe(1);
    expect(stats.find((s) => s.dimension === 'month' && s.bucket === 'unspecified')).toEqual({
      year: 2027,
      dimension: 'month',
      bucket: 'unspecified',
      plan_count: 1,
      total_value_eur: 0,
      authority_count: 1,
      secured_count: 0,
      eu_count: 0,
    });
  });

  it('buckets out-of-range typo years and invalid months into month=unspecified while keeping [year-1, year+2]', () => {
    const inLow = normalizeAnnualPlan(
      makeRawPlan({
        AnnualProcurementPlanItemId: 10,
        Year: 2027,
        EstimatedProcurementDate: '2026-12-01T00:00:00Z',
        EstimatedValue: 1000,
      }),
      SYNCED_AT,
    )!;
    const inHigh = normalizeAnnualPlan(
      makeRawPlan({
        AnnualProcurementPlanItemId: 11,
        Year: 2027,
        EstimatedProcurementDate: '2029-01-15T00:00:00Z',
        EstimatedValue: 2000,
      }),
      SYNCED_AT,
    )!;
    const typoOld = normalizeAnnualPlan(
      makeRawPlan({
        AnnualProcurementPlanItemId: 12,
        Year: 2027,
        EstimatedProcurementDate: '1899-12-30T00:00:00Z',
        EstimatedValue: 3000,
      }),
      SYNCED_AT,
    )!;
    const typoMid = normalizeAnnualPlan(
      makeRawPlan({
        AnnualProcurementPlanItemId: 13,
        Year: 2027,
        EstimatedProcurementDate: '2007-05-01T00:00:00Z',
        EstimatedValue: 4000,
      }),
      SYNCED_AT,
    )!;
    const typoFuture = normalizeAnnualPlan(
      makeRawPlan({
        AnnualProcurementPlanItemId: 14,
        Year: 2027,
        EstimatedProcurementDate: '2030-01-01T00:00:00Z',
        EstimatedValue: 5000,
      }),
      SYNCED_AT,
    )!;
    const badMonth = {
      ...inLow,
      item_id: 15,
      estimated_procurement_date: '2027-13-01',
      estimated_value_eur: 6000,
    };
    const malformedDate = {
      ...inLow,
      item_id: 16,
      estimated_procurement_date: 'bad-date',
      estimated_value_eur: 7000,
    };

    const stats = computePlanStats([
      inLow,
      inHigh,
      typoOld,
      typoMid,
      typoFuture,
      badMonth,
      malformedDate,
    ]);
    const months = stats
      .filter((s) => s.dimension === 'month')
      .map((s) => [s.bucket, s.plan_count, s.total_value_eur]);
    expect(months).toEqual([
      ['2026-12', 1, 1000],
      ['2029-01', 1, 2000],
      ['unspecified', 5, 25000],
    ]);
  });

  it('computes deterministic active tender stats grouped by status_code', () => {
    const t1 = normalizeActiveTender(
      makeRawTender({
        TenderId: 1,
        TenderStatus: 1,
        OwnerRegistryNumber: '999000101',
        TenderAmount: 10000,
        TenderCurrency: 1,
        Specialty: { IsEUFunded: true },
        IsComplainedAbout: false,
      }),
      SYNCED_AT,
    )!;
    const t2 = normalizeActiveTender(
      makeRawTender({
        TenderId: 2,
        TenderStatus: 1,
        OwnerRegistryNumber: '999000101',
        TenderAmount: null,
        TenderCurrency: 1,
        Specialty: { IsEUFunded: false },
        IsComplainedAbout: true,
      }),
      SYNCED_AT,
    )!;
    const t3 = normalizeActiveTender(
      makeRawTender({
        TenderId: 3,
        TenderStatus: 5,
        OwnerRegistryNumber: null,
        OrganizationName: 'Община Без ЕИК',
        TenderAmount: 20000,
        TenderCurrency: 1,
        Specialty: { IsAppealProceedingsInstituted: true },
      }),
      SYNCED_AT,
    )!;

    expect(computeActiveTenderStats([t3, t1, t2])).toEqual([
      {
        status_code: 1,
        tender_count: 2,
        total_value_eur: 10000,
        authority_count: 1,
        eu_count: 1,
        complained_count: 1,
      },
      {
        status_code: 5,
        tender_count: 1,
        total_value_eur: 20000,
        authority_count: 1,
        eu_count: 0,
        complained_count: 1,
      },
    ]);
  });
});

describe('HTTP paging and retry client', () => {
  const noSleep = async () => {};

  it('pages annual plans through completion, paces requests, and verifies total count', async () => {
    const calls: Array<{ url: string; body: unknown }> = [];
    const sleeps: number[] = [];
    const pages: number[] = [];
    const fakeFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const body = JSON.parse(String(init?.body ?? '{}'));
      calls.push({ url, body });
      const start = body.Request.StartIndex as number;
      if (start === 1) {
        return Response.json({
          ResultsCount: 3,
          CurrentPageResults: [
            makeRawPlan({ AnnualProcurementPlanItemId: 1 }),
            makeRawPlan({ AnnualProcurementPlanItemId: 2 }),
          ],
        });
      }
      return Response.json({
        ResultsCount: 3,
        CurrentPageResults: [makeRawPlan({ AnnualProcurementPlanItemId: 3 })],
      });
    }) as unknown as typeof fetch;

    const result = await fetchAllAnnualPlans({
      year: 2027,
      pageSize: 2,
      paceMs: 25,
      fetch: fakeFetch,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      onPage: (info) => pages.push(info.page),
    });

    expect(result.sourceTotal).toBe(3);
    expect(result.items.map((x) => x.AnnualProcurementPlanItemId)).toEqual([1, 2, 3]);
    expect(calls[0]!.url).toBe(`${EOP_SERVICE_BASE_URL}${EOP_ANNUAL_PLANS_PATH}`);
    expect(sleeps).toEqual([25]);
    expect(pages).toEqual([1, 2]);
  });

  it('handles empty annual plans cleanly without extra requests', async () => {
    const fakeFetch = vi.fn(async () =>
      Response.json({ ResultsCount: 0, CurrentPageResults: [] }),
    ) as unknown as typeof fetch;
    const res = await fetchAllAnnualPlans({ year: 2028, fetch: fakeFetch, sleep: noSleep });
    expect(res).toEqual({ sourceTotal: 0, items: [] });
    expect(fakeFetch).toHaveBeenCalledTimes(1);
  });

  it('retries 429, 5xx, and transient network errors with exponential backoff', async () => {
    const delays: number[] = [];
    let attempt = 0;
    const fakeFetch = vi.fn(async () => {
      attempt += 1;
      if (attempt === 1) return new Response('rate limited', { status: 429 });
      if (attempt === 2) return new Response('server error', { status: 503 });
      if (attempt === 3) throw new Error('socket closed');
      return Response.json({ ResultsCount: 1, CurrentPageResults: [makeRawPlan()] });
    }) as unknown as typeof fetch;

    const page = await fetchAnnualPlansPage({
      year: 2027,
      startIndex: 1,
      endIndex: 10,
      fetch: fakeFetch,
      baseDelayMs: 100,
      maxAttempts: 4,
      sleep: async (ms) => {
        delays.push(ms);
      },
    });

    expect(page.resultsCount).toBe(1);
    expect(delays).toEqual([100, 200, 400]);
  });

  it('fails fast on non-retryable 4xx, cross-host redirects, and malformed payloads', async () => {
    const bad400 = vi.fn(
      async () => new Response('bad', { status: 400 }),
    ) as unknown as typeof fetch;
    await expect(
      fetchAnnualPlansPage({
        year: 2027,
        startIndex: 1,
        endIndex: 10,
        fetch: bad400,
        sleep: noSleep,
      }),
    ).rejects.toThrow(/HTTP 400/);
    expect(bad400).toHaveBeenCalledTimes(1);

    const redirected = vi.fn(async () => {
      const res = new Response('{}', { status: 200 });
      Object.defineProperty(res, 'url', { value: 'https://evil.example/api' });
      return res;
    }) as unknown as typeof fetch;
    await expect(
      fetchActiveTendersPage({
        status: 1,
        startIndex: 1,
        endIndex: 10,
        fetch: redirected,
        sleep: noSleep,
      }),
    ).rejects.toThrow(/blocked redirected EOP catalog/);

    const malformed = vi.fn(async () =>
      Response.json({ ResultsCount: 'bad', CurrentPageResults: null }),
    ) as unknown as typeof fetch;
    await expect(
      fetchActiveTendersPage({
        status: 1,
        startIndex: 1,
        endIndex: 10,
        fetch: malformed,
        sleep: noSleep,
      }),
    ).rejects.toThrow(/malformed EOP catalog response payload/);

    const exhausted = vi.fn(async () => {
      throw new Error('network down');
    }) as unknown as typeof fetch;
    await expect(
      fetchActiveTendersPage({
        status: 1,
        startIndex: 1,
        endIndex: 10,
        fetch: exhausted,
        maxAttempts: 2,
        sleep: noSleep,
      }),
    ).rejects.toThrow(/network down/);
    expect(exhausted).toHaveBeenCalledTimes(2);
  });

  it('detects truncated pages and total count mismatches on plans and active tenders', async () => {
    const truncatedPlans = vi.fn(async () =>
      Response.json({ ResultsCount: 10, CurrentPageResults: [] }),
    ) as unknown as typeof fetch;
    await expect(
      fetchAllAnnualPlans({ year: 2027, pageSize: 5, fetch: truncatedPlans, sleep: noSleep }),
    ).rejects.toThrow(/incomplete paging/);

    const mismatchPlans = vi.fn(async () =>
      Response.json({ ResultsCount: 3, CurrentPageResults: [makeRawPlan()] }),
    ) as unknown as typeof fetch;
    await expect(
      fetchAllAnnualPlans({ year: 2027, pageSize: 5, fetch: mismatchPlans, sleep: noSleep }),
    ).rejects.toThrow(/total count mismatch/);

    const truncatedActive = vi.fn(async () =>
      Response.json({ ResultsCount: 5, CurrentPageResults: [] }),
    ) as unknown as typeof fetch;
    await expect(
      fetchAllActiveTendersForStatus({
        status: 1,
        pageSize: 5,
        fetch: truncatedActive,
        sleep: noSleep,
      }),
    ).rejects.toThrow(/incomplete paging/);

    const mismatchActive = vi.fn(async () =>
      Response.json({ ResultsCount: 2, CurrentPageResults: [makeRawTender()] }),
    ) as unknown as typeof fetch;
    await expect(
      fetchAllActiveTendersForStatus({
        status: 1,
        pageSize: 5,
        fetch: mismatchActive,
        sleep: noSleep,
      }),
    ).rejects.toThrow(/total count mismatch/);
  });

  it('fetches all configured active tender statuses and aggregates counts cleanly', async () => {
    const seenStatuses: string[] = [];
    const fakeFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(String(input)).toBe(`${EOP_SERVICE_BASE_URL}${EOP_ACTIVE_TENDERS_PATH}`);
      const body = JSON.parse(String(init?.body ?? '{}'));
      const status = body.Request.ProcurementStatus as string;
      seenStatuses.push(status);
      if (status === '5') {
        return Response.json({ ResultsCount: 0, CurrentPageResults: [] });
      }
      if (status === '1') {
        const start = body.Request.StartIndex as number;
        return Response.json({
          ResultsCount: 2,
          CurrentPageResults: [makeRawTender({ TenderId: start, TenderStatus: 1 })],
        });
      }
      return Response.json({
        ResultsCount: 1,
        CurrentPageResults: [
          makeRawTender({ TenderId: Number(status) * 100, TenderStatus: Number(status) }),
        ],
      });
    }) as unknown as typeof fetch;

    const result = await fetchAllActiveTenders({
      pageSize: 1,
      paceMs: 10,
      fetch: fakeFetch,
      sleep: noSleep,
    });

    expect(seenStatuses).toEqual(['1', '1', '5', '2', '6']);
    expect(result.sourceTotal).toBe(4);
    expect(result.byStatus).toEqual({ 1: 2, 5: 0, 2: 1, 6: 1 });
    expect(result.items).toHaveLength(4);
  });

  it('supports default sleep, non-Error throw retry exhaustion, and countTolerance on empty trailing page', async () => {
    // Non-Error throw exhausts retries cleanly using default sleep (baseDelayMs=1)
    const nonErrorFetch = vi.fn(async () => {
      throw 'raw-socket-reset';
    }) as unknown as typeof fetch;
    await expect(
      fetchAnnualPlansPage({
        year: 2027,
        startIndex: 1,
        endIndex: 10,
        fetch: nonErrorFetch,
        maxAttempts: 2,
        baseDelayMs: 1,
      }),
    ).rejects.toBe('raw-socket-reset');

    // Trailing empty page within countTolerance breaks cleanly without throwing
    let call = 0;
    const tolerantFetch = vi.fn(async () => {
      call += 1;
      if (call === 1) {
        return Response.json({ ResultsCount: 2, CurrentPageResults: [makeRawPlan()] });
      }
      return Response.json({ ResultsCount: 2, CurrentPageResults: [] });
    }) as unknown as typeof fetch;
    const res = await fetchAllAnnualPlans({
      year: 2027,
      pageSize: 1,
      paceMs: 0,
      countTolerance: 1,
      fetch: tolerantFetch,
    });
    expect(res.items).toHaveLength(1);
    expect(res.sourceTotal).toBe(2);

    // Exhausted 503 throws HTTP 503 after last retry
    const always503 = vi.fn(
      async () => new Response('down', { status: 503 }),
    ) as unknown as typeof fetch;
    await expect(
      fetchActiveTendersPage({
        status: 1,
        startIndex: 1,
        endIndex: 5,
        fetch: always503,
        maxAttempts: 2,
        baseDelayMs: 0,
        sleep: noSleep,
      }),
    ).rejects.toThrow(/HTTP 503/);

    // Global fetch default and default options on fetchAllActiveTenders
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json({ ResultsCount: 0, CurrentPageResults: [] }),
      ) as unknown as typeof fetch,
    );
    try {
      const empty = await fetchAllActiveTenders({ statuses: [1] });
      expect(empty.sourceTotal).toBe(0);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
