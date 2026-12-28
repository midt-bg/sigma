// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { createRoutesStub } from 'react-router';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type {
  AuthorityDetail,
  CompanyTieNetwork,
  CompetitionTotals,
  ContractListItem,
  ProcedureCompetition,
  TrendData,
} from '@sigma/api-contract';
import { layoutTies } from '../lib/tie-layout.server';
import Authority, { meta } from './authority';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const authority: AuthorityDetail = {
  slug: '000000000',
  name: 'Тестова институция',
  eik: '000000000',
  typeGroup: 'агенция',
  typeLabel: 'Агенция',
  settlement: 'гр. Тестово',
  region: 'Тестова област',
  spentEur: 1_000_000,
  contracts: 20,
  suppliers: 6,
  avgEur: 50_000,
  euSharePct: 0.1,
  avgBids: 2.5,
  periodFirst: '2021-01-01',
  periodLast: '2025-06-30',
  suspect: 0,
  missingValue: 0,
  listedContracts: 20,
  frameworkAgreements: 0,
  frameworkCeilingEur: null,
  frameworkCeilingMissing: 0,
  totalsOutdated: false,
  topContractors: [],
  moreContractors: 0,
  sectors: [],
  sectorsOther: null,
  // 20 contracts: 11 open, 3 direct, 1 with an invitation, 5 with no recorded procedure.
  procedureMix: [
    {
      key: 'open',
      label: 'Открита',
      color: '#334455',
      competitive: true,
      contracts: 11,
      valueEur: 800_000,
      sharePct: 0.8,
      contractSharePct: 0.55,
    },
    {
      key: 'negotiated_invited',
      label: 'Договаряне с покана',
      color: '#556677',
      competitive: null,
      contracts: 1,
      valueEur: 20_000,
      sharePct: 0.02,
      contractSharePct: 0.05,
    },
    {
      key: 'direct',
      label: 'Пряко / без обявление',
      color: '#aa0000',
      competitive: false,
      contracts: 3,
      valueEur: 80_000,
      sharePct: 0.08,
      contractSharePct: 0.15,
    },
    {
      key: 'unknown',
      label: 'Неизвестна',
      color: '#778899',
      competitive: null,
      contracts: 5,
      valueEur: 100_000,
      sharePct: 0.1,
      contractSharePct: 0.25,
    },
  ],
  recentContracts: [],
  topContracts: [],
};

const trend: TrendData = {
  granularity: 'year',
  points: [],
  years: [],
  sectors: [],
  totalValueEur: 0,
  coverage: { dated: 0, total: 0, pct: 0, omitted: 0, omittedEur: 0 },
  scope: { sector: null, funding: 'all', granularity: 'year' },
};

const ties: CompanyTieNetwork = { center: null, nodes: [], edges: [], omitted: 0 };

const competition: CompetitionTotals = {
  contracts: 10,
  singleOffer: 2,
  singleOfferShare: 0.2,
  valueEur: 500_000,
  singleOfferValueEur: 50_000,
  singleOfferValueShare: 0.1,
};

// The direct-award share counts the classified contracts only: 3 of the 14 open or direct ones.
const procedure: ProcedureCompetition = {
  classifiedContracts: 14,
  nonCompetitiveContracts: 3,
  nonCompetitiveShare: 3 / 14,
  nonCompetitiveValueEur: 80_000,
  totalContracts: 20,
};

const baseData = {
  authority,
  coverage: {
    asOf: '2025-06-30',
    refreshedAt: '2025-07-01T00:00:00Z',
    coverageEndYear: 2025,
    partialStartYear: null,
  },
  trend,
  ties,
  tieLayout: null,
  competition,
  procedure,
  conflicts: { companies: 0, ownCompanies: 0 },
  plansAndActive: null,
};

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

async function mount(loaderData: unknown, slug = authority.slug) {
  const Stub = createRoutesStub([
    { path: '/authorities/:eik', Component: Authority, loader: () => loaderData },
  ]);
  await act(async () => {
    root.render(<Stub initialEntries={[`/authorities/${slug}`]} />);
  });
}

const section = (id: string) => container.querySelector(`#${id}`)?.closest('section') ?? null;

describe('authority identifiers', () => {
  it.each([
    ['ocds-auth:74657374', null],
    ['123456786', '123456786'],
  ])('uses the identifier for the header and the slug for navigation (%s)', async (slug, eik) => {
    await mount(
      { ...baseData, authority: { ...authority, slug, eik, name: 'ТЕСТ ВЪЗЛОЖИТЕЛ ЕООД' } },
      slug,
    );
    const header = container.querySelector('main .page-header')!;
    const registryLink = header.querySelector('a.source-cta');
    expect([
      header.querySelector('abbr')?.textContent ?? null,
      Boolean(registryLink),
      Boolean(container.querySelector(`a[href="/contracts?authority=${slug}"]`)),
    ]).toEqual([eik ? 'ЕИК' : null, Boolean(eik), true]);
    if (eik) expect(header.textContent).toContain(eik);
  });
});

describe('/authorities/:eik — the direct-award share', () => {
  it('shows one direct-award percentage, with the groups its base leaves out named beside it', async () => {
    await mount(baseData);

    const gauge = section('single-offer')!.textContent;
    expect(gauge).toContain('21,4');
    expect(gauge).toContain(
      '3 от 14 класифицирани договора (без „Договаряне с покана“, „Друго“ и „Неизвестна“)',
    );

    // The procedure bar counts contracts — all 20, on the same set — and gives no second percentage.
    const how = section('how')!.textContent;
    expect(how).toContain('всички 20 договора на институцията');
    expect(how).toContain('Пряко / без обявление · 3 договора');
    expect(how).toContain('Неизвестна · 5 договора');
    expect(how).not.toMatch(/\d %|\d%/);
  });
});

// A fuller profile: every optional fact, the contractors table and the ties drawing.
const ties2: CompanyTieNetwork = {
  center: {
    id: 'auth:000000000',
    kind: 'authority',
    label: 'Тестова институция',
    slug: '000000000',
    valueEur: 1_000_000,
    hop: 0,
    conflictsHref: null,
  },
  nodes: [
    {
      id: 'auth:000000000',
      kind: 'authority',
      label: 'Тестова институция',
      slug: '000000000',
      valueEur: 1_000_000,
      hop: 0,
      conflictsHref: null,
    },
    {
      id: 'eik:111111111',
      kind: 'company',
      label: '„ТЕСТ ГРУП“ ЕООД',
      slug: '111111111',
      valueEur: 600_000,
      hop: 1,
      conflictsHref: null,
    },
  ],
  edges: [
    {
      from: 'auth:000000000',
      to: 'eik:111111111',
      kind: 'money',
      directed: true,
      weightEur: 600_000,
      occurrences: 3,
      href: null,
    },
  ],
  omitted: 0,
};

const fullData = {
  ...baseData,
  authority: {
    ...authority,
    name: '„ТЕСТ ЕНЕРДЖИ“ ЕАД',
    settlement: null,
    avgBids: null,
    suspect: 3,
    frameworkAgreements: 2,
    frameworkCeilingEur: 2_000_000,
    sectors: [
      {
        code: '45',
        label: 'Строителство',
        short: 'Строителство',
        valueEur: 900_000,
        sharePct: 0.9,
      },
    ],
    sectorsOther: {
      code: 'other',
      label: '… още CPV категории',
      short: 'други',
      valueEur: 100_000,
      sharePct: 0.1,
    },
    topContractors: [
      {
        slug: '111111111',
        name: '„ТЕСТ ГРУП“ ЕООД',
        displayName: '„ТЕСТ ГРУП“ ЕООД',
        kind: 'consortium' as const,
        wonEur: 600_000,
        contracts: 3,
        sharePct: 0.85,
      },
    ],
    moreContractors: 5,
  },
  ties: ties2,
  tieLayout: layoutTies(ties2),
  conflicts: { companies: 2, ownCompanies: 1 },
};

describe('/authorities/:eik — the profile', () => {
  it('shows every optional fact, the contractors and the ties', async () => {
    await mount(fullData);

    const facts = container.querySelector('dl')!.textContent;
    expect(facts).toContain('Вероятно грешна или липсваща стойност3 договора');
    expect(facts).toContain('Рамкови споразумения2 · таван');
    expect(facts).toContain('2 изпълнители');
    expect(facts).toContain('в т.ч. 1 — на лице от самата институция');
    expect(facts).toContain('няма данни'); // no seat
    expect(section('what')!.textContent).toContain('… още CPV категории');
    expect(section('top-contractors')!.textContent).toContain('обединение');
    expect(section('top-contractors')!.textContent).toContain('още 5 изпълнители');
    expect(section('top-contractors')!.querySelector('caption')?.textContent).toBe(
      'Топ изпълнители',
    );
    expect(section('network')!.querySelector('svg')).not.toBeNull();
  });

  it('says so when no contract has a known number of offers or a classified procedure', async () => {
    await mount({
      ...baseData,
      competition: { ...competition, contracts: 0 },
      procedure: { ...procedure, classifiedContracts: 0 },
    });

    const block = section('single-offer')!.textContent;
    expect(block).toContain('Няма договори с известен брой оферти.');
    expect(block).toContain('Няма класифицирани договори по тип процедура.');
    expect(section('plans-and-active')).toBeNull();
  });

  it('renders active tenders and 2027 plan schedule when present for the authority', async () => {
    await mount({
      ...baseData,
      plansAndActive: {
        eik: '000000000',
        year: 2027,
        activeCount: 2,
        activeOpenCount: 1,
        activeValueEur: 450_000,
        upcomingActive: [
          {
            tenderId: 501,
            publishedTenderId: 601,
            specialNumber: '00999-2026-0001',
            buyerEik: '000000000',
            authorityId: 'auth:000000000',
            authoritySlug: '000000000',
            hasAuthorityProfile: true,
            buyerName: 'Тестова институция',
            name: 'Ремонт на тестова сграда',
            description: null,
            statusCode: 1,
            contractType: 3,
            procedureType: 2,
            cpvCode: '45000000',
            cpvDivision: '45',
            estimatedValueEur: 350_000,
            originalAmount: 350_000,
            originalCurrency: 'EUR',
            publicationDate: '2026-11-25',
            offersDeadline: '2026-12-18T21:59:59Z',
            lotCount: 1,
            isEuFunded: true,
            isComplained: false,
            isStrategic: false,
            isEco: false,
            isSocial: false,
            criterion: 1,
          },
          {
            tenderId: 502,
            publishedTenderId: 602,
            specialNumber: null,
            buyerEik: '000000000',
            authorityId: 'auth:000000000',
            authoritySlug: '000000000',
            hasAuthorityProfile: true,
            buyerName: 'Тестова институция',
            name: 'Процедура без УНП и прогноза',
            description: null,
            statusCode: 5,
            contractType: null,
            procedureType: null,
            cpvCode: null,
            cpvDivision: null,
            estimatedValueEur: null,
            originalAmount: null,
            originalCurrency: null,
            publicationDate: null,
            offersDeadline: null,
            lotCount: 0,
            isEuFunded: false,
            isComplained: true,
            isStrategic: false,
            isEco: false,
            isSocial: false,
            criterion: null,
          },
        ],
        planCount: 3,
        planValueEur: 750_000,
        topPlans: [
          {
            itemId: 1,
            planId: 10,
            year: 2027,
            planVersion: 1,
            orderNumber: 1,
            buyerEik: '000000000',
            authorityId: 'auth:000000000',
            authoritySlug: '000000000',
            hasAuthorityProfile: true,
            buyerName: 'Тестова институция',
            buyerBatchNumber: 1,
            name: 'Доставка на тестови компютри',
            contractType: 2,
            cpvCode: '30213000',
            cpvDivision: '30',
            procedureType: 12,
            estimatedValueEur: 250_000,
            fundingSource: 2,
            securedFunding: true,
            estimatedProcurementDate: '2027-04-01',
            estimatedContractDate: null,
            estimatedExecutionStartDate: null,
            durationValue: 6,
            durationUnit: 2,
            confirmationDate: null,
            publishedDate: null,
            additionalInfo: null,
            relatedTenderNumbers: null,
          },
          {
            itemId: 2,
            planId: 10,
            year: 2027,
            planVersion: 1,
            orderNumber: 2,
            buyerEik: '000000000',
            authorityId: 'auth:000000000',
            authoritySlug: '000000000',
            hasAuthorityProfile: true,
            buyerName: 'Тестова институция',
            buyerBatchNumber: 1,
            name: 'План без вид и стойност',
            contractType: null,
            cpvCode: null,
            cpvDivision: null,
            procedureType: null,
            estimatedValueEur: null,
            fundingSource: null,
            securedFunding: null,
            estimatedProcurementDate: null,
            estimatedContractDate: null,
            estimatedExecutionStartDate: null,
            durationValue: null,
            durationUnit: null,
            confirmationDate: null,
            publishedDate: null,
            additionalInfo: null,
            relatedTenderNumbers: null,
          },
        ],
      },
    });

    const sec = section('plans-and-active')!;
    expect(sec).not.toBeNull();
    expect(sec.textContent).toContain('Текущи процедури и план-график 2027');
    expect(sec.textContent).toContain('Ремонт на тестова сграда');
    expect(sec.textContent).toContain('Доставка на тестови компютри');
    expect(sec.querySelectorAll('dl.totals > .cell')).toHaveLength(4);
    expect(sec.textContent).toContain('Текущи (1 отворена)');
    expect(sec.querySelectorAll('.plans-pill').length).toBeGreaterThanOrEqual(3);
    expect(sec.querySelector('.flag, .chip')).toBeNull();
    expect(sec.querySelectorAll('.plans-more-link')).toHaveLength(2);
    const links = [...sec.querySelectorAll('a')];
    expect(links.some((a) => a.getAttribute('href') === '/plans/tender/501')).toBe(true);
    expect(links.some((a) => a.getAttribute('href') === 'https://app.eop.bg/today/501')).toBe(
      false,
    );
    expect(links.some((a) => a.getAttribute('href') === '/plans/item/1')).toBe(true);
    expect(links.some((a) => a.getAttribute('href') === '/plans/item/2')).toBe(true);
    expect(
      links.find(
        (a) => a.getAttribute('href') === '/plans?tab=active&status=all&buyerEik=000000000',
      )?.textContent,
    ).toContain('Виж всички текущи');
    expect(
      links.find((a) => a.getAttribute('href') === '/plans?tab=plans&buyerEik=000000000')
        ?.textContent,
    ).toContain('Виж целия план-график 2027');

    // When none of the active tenders are currently open, keep the plain KPI label.
    await mount({
      ...baseData,
      plansAndActive: {
        eik: '000000000',
        year: 2027,
        activeCount: 1,
        activeOpenCount: 0,
        activeValueEur: 100_000,
        upcomingActive: [],
        planCount: 0,
        planValueEur: 0,
        topPlans: [],
      },
    });
    const closedSec = section('plans-and-active')!;
    expect(closedSec.querySelectorAll('dl.totals > .cell')).toHaveLength(4);
    expect(closedSec.textContent).toContain('Текущи процедури');
    expect(closedSec.textContent).not.toContain('отворена');
  });
});

const contractItem: ContractListItem = {
  id: 'test-1',
  subject: 'Тестова доставка',
  unp: 'ТЕСТ-1',
  sectorCode: null,
  euFunded: false,
  isConsortium: false,
  authoritySlug: '000000000',
  authorityName: 'Тестова институция',
  bidderSlug: '111111111',
  bidderName: 'ТЕСТ ГРУП ЕООД',
  bidderDisplayName: 'ТЕСТ ГРУП ЕООД',
  bidderKind: 'company',
  procedureLabel: 'Открита процедура',
  signedAt: '2024-05-10',
  bidsReceived: 1,
  valueEur: null,
  valueUnverified: false,
  frameworkAgreement: false,
  frameworkCeilingEur: null,
};

describe('/authorities/:eik — the contract counts', () => {
  const fact = (term: string) =>
    [...container.querySelectorAll('.facts .row')]
      .find((row) => row.querySelector('dt')?.textContent === term)
      ?.querySelector('dd')?.textContent;
  const hint = () => section('all')!.querySelector('.section-hint')?.textContent;

  it('gives the length of the list, and names the summed contracts apart', async () => {
    await mount({
      ...baseData,
      authority: {
        ...authority,
        contracts: 4,
        missingValue: 2,
        frameworkAgreements: 1,
        frameworkCeilingEur: 90_000,
        listedContracts: 7,
      },
    });
    expect(hint()).toContain(
      '7 записа, от тях 4 договора със стойност, 2020–\u20602025 — превключи',
    );
    expect(fact('Брой договори')).toBe(
      '4със стойност; в списъка са 7 — още 2 без стойност и 1 рамково споразумение',
    );
    expect(fact('Рамкови споразумения')).toMatch(/^1 · таван 90\sхил\.\s€/);
  });

  it('gives one number when every contract in the list has a value', async () => {
    await mount(baseData);
    expect(hint()).toContain('20 договора, 2020–\u20602025 — превключи');
    expect(fact('Брой договори')).toBe('20');
    expect(
      section('network')!.querySelector('a[href="/network?center=a:000000000"]'),
    ).not.toBeNull();
  });

  // None of its contracts has a value.
  const unpriced: AuthorityDetail = {
    ...authority,
    spentEur: 0,
    contracts: 0,
    suppliers: 0,
    avgEur: 0,
    euSharePct: 0,
    avgBids: null,
    periodFirst: null,
    periodLast: null,
    missingValue: 2,
    suspect: 2,
    frameworkAgreements: 1,
    frameworkCeilingEur: 90_000,
    listedContracts: 3,
    recentContracts: [contractItem],
    topContracts: [contractItem],
  };

  it('keeps the contracts of an authority none of which has a value, and claims no zero for them', async () => {
    await mount({ ...baseData, authority: unpriced });
    expect(fact('Обща стойност')).toBe('—няма договори със стойност');
    expect(fact('Брой договори')).toBe(
      '0със стойност; в списъка са 3: 2 без стойност и 1 рамково споразумение',
    );
    expect(fact('Изпълнители')).toBe('—броят се по договорите със стойност');
    expect(fact('Дял с финансиране от ЕС')).toBeUndefined();
    expect(fact('Рамкови споразумения')).toMatch(/^1 · таван 90\sхил\.\s€/);
    expect(hint()).toContain('3 записа, от тях 0 договора със стойност');
    const links = [...section('all')!.querySelectorAll('a')].map((a) => a.getAttribute('href'));
    expect(links).toContain('/contracts/test-1');
    expect(links.at(-1)).toBe('/contracts?authority=000000000');
    // No empty table and no reason that is not the real one.
    for (const id of ['trend', 'what', 'top-contractors']) {
      expect(section(id)!.textContent, id).toContain('Няма договори със стойност');
      expect(section(id)!.querySelector('table'), id).toBeNull();
    }
    // The network is of contracts with a value: this link would open a 404.
    expect(section('network')!.querySelector('a[href^="/network"]')).toBeNull();
  });

  it('says that an authority has no contracts instead of showing an empty list', async () => {
    await mount({
      ...baseData,
      authority: {
        ...unpriced,
        missingValue: 0,
        suspect: 0,
        frameworkAgreements: 0,
        frameworkCeilingEur: 0,
        listedContracts: 0,
        procedureMix: [],
        recentContracts: [],
        topContracts: [],
      },
    });
    expect(fact('Брой договори')).toBe('0като водещ възложител');
    // It can still have a part in joint procurement, whose contracts are the lead's.
    expect(section('all')!.textContent).toContain(
      'Няма договори, по които институцията е водещ възложител.',
    );
    expect(section('all')!.textContent).not.toContain('в данните');
    expect(hint()).not.toContain('превключи');
    expect(section('all')!.querySelector('table')).toBeNull();
    // A sum of no contracts at all is zero.
    expect(fact('Обща стойност')).toMatch(/^0\s€/);
  });

  it('keeps a true sum of zero, and gives no shares of it', async () => {
    await mount({
      ...baseData,
      authority: {
        ...authority,
        spentEur: 0,
        euSharePct: null,
        sectors: [
          { code: '45', label: 'Строителство', short: 'Строителство', valueEur: 0, sharePct: null },
        ],
        topContractors: [{ ...fullData.authority.topContractors[0]!, wonEur: 0, sharePct: null }],
      },
    });
    expect(fact('Обща стойност')).toMatch(/^0\s€$/);
    expect(fact('Дял с финансиране от ЕС')).toBe('—не се изчислява без обща стойност над 0\u00a0€');
    expect(fact('Основни сектори')).toBe('строителство');
    expect(section('top-contractors')!.querySelector('.share-num')?.textContent).toBe('—');
  });

  it('does not blame the source when only the contracts with a value are gone for a while', async () => {
    await mount({
      ...baseData,
      authority: {
        ...authority,
        listedContracts: 1,
        missingValue: 1,
        frameworkAgreements: 0,
        totalsOutdated: true,
        sectors: [],
        topContractors: [],
      },
    });
    for (const id of ['trend', 'what', 'top-contractors'])
      expect(section(id)!.textContent, id).toContain('Данните за договорите се обновяват');
    expect(section('all')!.textContent).not.toContain('Данните за договорите се обновяват');
  });

  it('says that the lists are being refreshed when the rows are gone and the totals are not yet', async () => {
    await mount({
      ...baseData,
      authority: { ...authority, listedContracts: 0, totalsOutdated: true },
    });
    expect(fact('Брой договори')).toBe(
      '20със стойност по обобщение, което се обновява; сега в списъка са 0',
    );
    for (const term of ['Обща стойност', 'Период', 'Изпълнители', 'Дял с финансиране от ЕС'])
      expect(fact(term), term).toContain('по обобщение, което се обновява');
    for (const id of ['trend', 'what', 'top-contractors', 'all']) {
      expect(section(id)!.textContent, id).toContain('Данните за договорите се обновяват');
      expect(section(id)!.querySelector('table'), id).toBeNull();
    }
    expect(
      section('all')!.querySelector('a[href="/contracts?authority=000000000"]'),
    ).not.toBeNull();
  });

  it('says why a table is empty when the contracts are there', async () => {
    await mount(baseData);
    expect(section('what')!.textContent).toContain('нямат посочена CPV категория');
    expect(section('top-contractors')!.textContent).toContain('нямат установен изпълнител');
  });

  it('leads to the money network when its flows are drawn, whatever the count says', async () => {
    await mount({ ...baseData, authority: unpriced, ties: ties2, tieLayout: layoutTies(ties2) });
    expect(
      section('network')!.querySelector('a[href="/network?center=a:000000000"]'),
    ).not.toBeNull();
  });

  it('names a ceiling it does not know as such, and a sum of ceilings as incomplete', async () => {
    await mount({
      ...baseData,
      authority: { ...unpriced, frameworkCeilingEur: null, frameworkCeilingMissing: 1 },
    });
    expect(fact('Рамкови споразумения')).toMatch(/^1 · таванът не е известен/);
    expect(fact('Рамкови споразумения')).not.toContain('€');
  });

  it('gives the single-offer share by value only of a value', async () => {
    const single = async (over: Partial<CompetitionTotals>, a = unpriced) => {
      act(() => root.unmount());
      root = createRoot(container);
      await mount({ ...baseData, authority: a, competition: { ...competition, ...over } });
      return section('single-offer')!.textContent;
    };
    // A framework agreement and two contracts, none with a value.
    const none = await single({
      contracts: 3,
      singleOffer: 3,
      valueEur: 0,
      singleOfferValueEur: 0,
      singleOfferValueShare: 0,
    });
    expect(none).toContain(
      '3 от 3 договора · делът по стойност е неизвестен: няма стойност над 0\u00a0€. Броят се и договорите без стойност и рамковите споразумения.',
    );
    expect(none).not.toContain('(0%)');
    // The contracts with one offer have no value, others do.
    const other = await single({ singleOfferValueEur: 0, singleOfferValueShare: 0 });
    expect(other).toContain('няма стойност над 0\u00a0€ по договорите с една оферта.');
    expect(other).not.toContain('(0%)');
    // None with one offer: a true zero.
    expect(
      await single(
        { singleOffer: 0, singleOfferShare: 0, singleOfferValueEur: 0, singleOfferValueShare: 0 },
        authority,
      ),
    ).toMatch(/0 от 10 договора · 0\s€ от 500\sхил\.\s€ по стойност \(0%\)/);
    expect(section('how')!.textContent).toContain('всички 20 договора на институцията');
    await single({});
    expect(section('how')!.textContent).toContain(
      'всички 20 на институцията: договорите със и без стойност и рамковите споразумения.',
    );
  });
});

describe('/authorities/:eik — meta', () => {
  it('names the authority, with a fallback when the data is missing', () => {
    const titleOf = (tags: ReturnType<typeof meta>) =>
      tags.find((tag): tag is { title: string } => 'title' in tag)?.title;
    expect(
      titleOf(meta({ data: baseData, params: { eik: '000000000' }, matches: [] } as never)),
    ).toBe('Тестова институция — СИГМА');
    expect(titleOf(meta({ data: undefined, params: { eik: 'x' }, matches: [] } as never))).toBe(
      'Институция — СИГМА',
    );
  });
});
