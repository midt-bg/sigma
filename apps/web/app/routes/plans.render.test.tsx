// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { createRoutesStub } from 'react-router';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parseActiveTendersFilters, parseProcurementPlansFilters } from '../lib/plans-filters';
import Plans, { meta, type PlansLoaderData } from './plans';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const activeOverview: PlansLoaderData['activeOverview'] = {
  totalTenders: 12,
  totalValueEur: 1_500_000,
  euCount: 4,
  complainedCount: 2,
  byStatus: [
    {
      statusCode: 1,
      tenderCount: 8,
      totalValueEur: 900_000,
      authorityCount: 5,
      euCount: 3,
      complainedCount: 0,
    },
    {
      statusCode: 5,
      tenderCount: 2,
      totalValueEur: 300_000,
      authorityCount: 2,
      euCount: 1,
      complainedCount: 2,
    },
    {
      statusCode: 2,
      tenderCount: 1,
      totalValueEur: 200_000,
      authorityCount: 1,
      euCount: 0,
      complainedCount: 0,
    },
    {
      statusCode: 6,
      tenderCount: 1,
      totalValueEur: 100_000,
      authorityCount: 1,
      euCount: 0,
      complainedCount: 0,
    },
  ],
  syncedAt: '2026-12-01T08:00:00Z',
  sourceTotal: 12,
};

const plansOverview: PlansLoaderData['plansOverview'] = {
  year: 2027,
  totalPlans: 10,
  totalValueEur: 2_000_000,
  authorityCount: 4,
  securedCount: 6,
  euCount: 3,
  byContractType: [
    {
      bucket: '3',
      planCount: 4,
      totalValueEur: 1_200_000,
      authorityCount: 2,
      securedCount: 3,
      euCount: 2,
    },
    {
      bucket: '2',
      planCount: 6,
      totalValueEur: 800_000,
      authorityCount: 3,
      securedCount: 3,
      euCount: 1,
    },
  ],
  byCpvDivision: [],
  byMonth: [
    {
      bucket: '2027-03',
      planCount: 6,
      totalValueEur: 1_400_000,
      authorityCount: 3,
      securedCount: 4,
      euCount: 2,
    },
    {
      bucket: 'unspecified',
      planCount: 4,
      totalValueEur: 600_000,
      authorityCount: 2,
      securedCount: 2,
      euCount: 1,
    },
  ],
  byProcedureType: [],
  syncedAt: '2026-12-01T08:00:00Z',
  sourceTotal: 10,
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

async function mount(loaderData: PlansLoaderData, url = '/plans') {
  const Stub = createRoutesStub([{ path: '/plans', Component: Plans, loader: () => loaderData }]);
  await act(async () => {
    root.render(<Stub initialEntries={[url]} />);
  });
}

describe('/plans rendering', () => {
  it('renders active tenders tab with KPIs, badges, authority links, non-EUR note, EOP link, and archive callout', async () => {
    const data: PlansLoaderData = {
      tab: 'active',
      activeOverview,
      plansOverview,
      activeFilters: parseActiveTendersFilters(
        new URLSearchParams('status=all&buyerEik=999000101&page=2'),
      ),
      planFilters: parseProcurementPlansFilters(new URLSearchParams()),
      activePage: {
        items: [
          {
            tenderId: 501,
            publishedTenderId: 601,
            specialNumber: '00999-2026-0001',
            buyerEik: '999000101',
            authorityId: 'auth:999000101',
            authoritySlug: '999000101',
            hasAuthorityProfile: true,
            buyerName: 'Община Тест',
            name: 'Ремонт на тестово училище',
            description: null,
            statusCode: 1,
            contractType: 3,
            procedureType: 2,
            cpvCode: '45214200',
            cpvDivision: '45',
            estimatedValueEur: 350_000,
            originalAmount: 350_000,
            originalCurrency: 'EUR',
            publicationDate: '2026-11-25',
            offersDeadline: '2026-12-18T21:59:59Z',
            lotCount: 3,
            isEuFunded: true,
            isComplained: false,
            isStrategic: false,
            isEco: true,
            isSocial: true,
            criterion: 1,
          },
          {
            tenderId: 502,
            publishedTenderId: 602,
            specialNumber: null,
            buyerEik: '999000202',
            authorityId: 'auth:999000202',
            authoritySlug: null,
            hasAuthorityProfile: false,
            buyerName: 'Агенция Пример',
            name: 'Доставка на тестово гориво',
            description: null,
            statusCode: 5,
            contractType: 2,
            procedureType: 12,
            cpvCode: '09130000',
            cpvDivision: '09',
            estimatedValueEur: null,
            originalAmount: 234_699,
            originalCurrency: 'BGN',
            publicationDate: '2026-11-20',
            offersDeadline: null,
            lotCount: 0,
            isEuFunded: false,
            isComplained: true,
            isStrategic: false,
            isEco: false,
            isSocial: false,
            criterion: 2,
          },
          {
            tenderId: 503,
            publishedTenderId: 603,
            specialNumber: '00999-2026-0003',
            buyerEik: null,
            authorityId: null,
            authoritySlug: null,
            hasAuthorityProfile: false,
            buyerName: 'Институция Без ЕИК',
            name: 'Затворена процедура',
            description: null,
            statusCode: 2,
            contractType: 1,
            procedureType: 14,
            cpvCode: null,
            cpvDivision: null,
            estimatedValueEur: 50_000,
            originalAmount: 50_000,
            originalCurrency: 'EUR',
            publicationDate: '2026-11-10',
            offersDeadline: '2026-11-25',
            lotCount: 1,
            isEuFunded: false,
            isComplained: false,
            isStrategic: false,
            isEco: false,
            isSocial: false,
            criterion: null,
          },
        ],
        total: 60,
        totalValueEur: 1_500_000,
        page: 2,
        pageSize: 25,
        totalPages: 3,
      },
      plansPage: null,
    };

    await mount(data, '/plans?status=all&buyerEik=999000101&page=2');

    expect(container.querySelector('h1')?.textContent).toBe('Предстоящи и текущи поръчки');
    expect(container.textContent).toContain('Текущи процедури');
    expect(container.textContent).toContain('План-график 2027');
    expect(container.textContent).toContain('Бележка за статусите');
    expect(container.textContent).toContain('Обжалвана');
    expect(container.textContent).toContain('Еко');
    expect(container.textContent).toContain('Социална');
    expect(container.textContent).toContain('3 позиции');
    expect(container.textContent).toContain('BGN');
    expect(container.querySelectorAll('dl.totals.plans-totals > .cell')).toHaveLength(4);
    expect(container.querySelectorAll('.plans-filter-field--wide')).toHaveLength(1);
    expect(container.querySelectorAll('.plans-filter-field--half')).toHaveLength(2);
    expect(container.querySelectorAll('.plans-badges .plans-pill').length).toBeGreaterThanOrEqual(
      6,
    );
    expect(container.querySelector('.plans-badges .plans-pill--open')).not.toBeNull();
    expect(container.querySelector('.plans-badges .plans-pill--accent')).not.toBeNull();
    expect(
      container.querySelector('.plans-badges .flag, .plans-badges .chip, .plans-badges .eu'),
    ).toBeNull();
    expect(container.querySelector('td.money')?.getAttribute('data-label')).toBe('Прогноза (€)');
    expect(container.querySelector('.table-wrap.plans-table')).not.toBeNull();
    expect(container.querySelector('a[href="/authorities/999000101"]')?.textContent).toBe(
      'Община Тест',
    );
    expect(container.querySelector('a[href="/authorities/999000202"]')).toBeNull();
    expect(container.querySelector('a[href="/plans/tender/501"]')?.textContent).toBe(
      'Ремонт на тестово училище',
    );
    expect(container.querySelector('a[href="https://app.eop.bg/today/501"]')).toBeNull();
    expect(container.textContent).toContain('Детайли →');
    expect(container.querySelector('a[href^="/plans.csv?tab=active"]')).not.toBeNull();
    expect(container.querySelector('a[rel="prev"]')).not.toBeNull();
    expect(container.querySelector('a[rel="next"]')).not.toBeNull();
  });

  it('renders active tab empty state without archive callout when status=1 and buyerEik fallback', async () => {
    const data: PlansLoaderData = {
      tab: 'active',
      activeOverview: { ...activeOverview, syncedAt: null },
      plansOverview,
      activeFilters: parseActiveTendersFilters(
        new URLSearchParams(
          'status=1&buyerEik=999000999&contractType=3&cpvDivision=45&procedureType=2&minValue=100&maxValue=500',
        ),
      ),
      planFilters: parseProcurementPlansFilters(new URLSearchParams()),
      activePage: { items: [], total: 0, totalValueEur: 0, page: 1, pageSize: 25, totalPages: 1 },
      plansPage: null,
    };

    await mount(data, '/plans?status=1&buyerEik=999000999');
    expect(container.textContent).not.toContain('Бележка за статусите');
    expect(container.textContent).toContain('ЕИК 999000999');
    expect(container.textContent).toContain('Няма намерени процедури за избраните филтри');

    // Also render default unfiltered active tab (no buyerEik)
    await mount(
      {
        ...data,
        activeFilters: parseActiveTendersFilters(new URLSearchParams()),
      },
      '/plans',
    );
    expect(container.querySelector('a[href="/plans?tab=plans"]')).not.toBeNull();
  });

  it('renders plans tab with breakdown cards, month selector, badges, related tender link, and empty state', async () => {
    const data: PlansLoaderData = {
      tab: 'plans',
      activeOverview,
      plansOverview,
      activeFilters: parseActiveTendersFilters(new URLSearchParams()),
      planFilters: parseProcurementPlansFilters(
        new URLSearchParams(
          'tab=plans&contractType=3&buyerEik=999000101&procedureType=2&fundingSource=1&securedFunding=1&minValue=1000&maxValue=900000&page=2',
        ),
      ),
      activePage: null,
      plansPage: {
        items: [
          {
            itemId: 1,
            planId: 10,
            year: 2027,
            planVersion: 1,
            orderNumber: 1,
            buyerEik: '999000101',
            authorityId: 'auth:999000101',
            authoritySlug: '999000101',
            hasAuthorityProfile: true,
            buyerName: 'Община Тест',
            buyerBatchNumber: 100,
            name: 'Строителство на тестова детска градина',
            contractType: 3,
            cpvCode: '45214100',
            cpvDivision: '45',
            procedureType: 2,
            estimatedValueEur: 500_000,
            fundingSource: 1,
            securedFunding: true,
            estimatedProcurementDate: '2027-03-15',
            estimatedContractDate: '2027-05-01',
            estimatedExecutionStartDate: '2027-06-01',
            durationValue: 12,
            durationUnit: 2,
            confirmationDate: '2026-11-15',
            publishedDate: '2026-11-20',
            additionalInfo: 'Уточнение за планирана позиция',
            relatedTenderNumbers: '00999-2026-0001, 00999-2026-0002',
          },
          {
            itemId: 2,
            planId: 20,
            year: 2027,
            planVersion: 1,
            orderNumber: 2,
            buyerEik: '999000202',
            authorityId: 'auth:999000202',
            authoritySlug: null,
            hasAuthorityProfile: false,
            buyerName: 'Агенция Пример',
            buyerBatchNumber: null,
            name: 'Доставка на тестови компютри',
            contractType: 2,
            cpvCode: null,
            cpvDivision: null,
            procedureType: 12,
            estimatedValueEur: null,
            fundingSource: 2,
            securedFunding: false,
            estimatedProcurementDate: null,
            estimatedContractDate: null,
            estimatedExecutionStartDate: '2027-07-01',
            durationValue: null,
            durationUnit: null,
            confirmationDate: null,
            publishedDate: null,
            additionalInfo: null,
            relatedTenderNumbers: null,
          },
          {
            itemId: 3,
            planId: 30,
            year: 2027,
            planVersion: 1,
            orderNumber: 3,
            buyerEik: null,
            authorityId: null,
            authoritySlug: null,
            hasAuthorityProfile: false,
            buyerName: 'Институция Без ЕИК',
            buyerBatchNumber: null,
            name: 'План без вид и финансиране',
            contractType: null,
            cpvCode: null,
            cpvDivision: null,
            procedureType: null,
            estimatedValueEur: null,
            fundingSource: null,
            securedFunding: null,
            estimatedProcurementDate: null,
            estimatedContractDate: '2027-08-15',
            estimatedExecutionStartDate: null,
            durationValue: null,
            durationUnit: null,
            confirmationDate: null,
            publishedDate: null,
            additionalInfo: null,
            relatedTenderNumbers: null,
          },
        ],
        total: 60,
        totalValueEur: 500_000,
        page: 2,
        pageSize: 25,
        totalPages: 3,
      },
    };

    await mount(data, '/plans?tab=plans&contractType=3&buyerEik=999000101&page=2');

    expect(container.textContent).toContain('Обща прогноза без ДДС');
    expect(container.textContent).toContain('Неуточнен месец');
    expect(container.textContent).toContain('Осигурено');
    expect(container.textContent).toContain('Неосигурено');
    expect(container.textContent).toContain('Национално финансиране');
    expect(container.querySelectorAll('dl.totals.plans-totals > .cell')).toHaveLength(4);
    expect(container.querySelector('.plans-sync-note')?.textContent).toContain(
      'Европейско финансиране: 30% (3 позиции)',
    );
    expect(container.querySelectorAll('.plans-filter-field--wide')).toHaveLength(2);
    expect(container.querySelectorAll('.plans-filter-field--half')).toHaveLength(2);
    expect(
      container.querySelector('.plans-badges .flag, .plans-badges .chip, .plans-badges .eu'),
    ).toBeNull();
    expect(container.querySelector('.table-wrap.plans-table')).not.toBeNull();
    expect(container.querySelector('a[href="/authorities/999000101"]')?.textContent).toBe(
      'Община Тест',
    );
    expect(container.querySelector('a[href="/plans/item/1"]')?.textContent).toBe(
      'Строителство на тестова детска градина',
    );
    expect(container.querySelector('a[href="/plans/item/2"]')?.textContent).toBe(
      'Доставка на тестови компютри',
    );
    expect(container.textContent).toContain('Доп. инфо');
    expect(container.textContent).toContain('Начало: 01.07.2027');
    expect(container.textContent).toContain('Начало: 01.06.2027');
    const allLinks = [...container.querySelectorAll('a')];
    expect(
      allLinks.some(
        (a) => a.getAttribute('href') === '/plans?tab=active&status=all&q=00999-2026-0001',
      ),
    ).toBe(true);
    expect(allLinks.some((a) => a.getAttribute('href')?.startsWith('/plans.csv?tab=plans'))).toBe(
      true,
    );
    expect(container.querySelector('a[rel="prev"]')).not.toBeNull();
    expect(container.querySelector('a[rel="next"]')).not.toBeNull();

    // Empty plans state with zero overview totals and securedFunding=0
    await mount(
      {
        ...data,
        plansOverview: {
          ...plansOverview,
          totalPlans: 0,
          totalValueEur: 0,
          authorityCount: 0,
          securedCount: 0,
          euCount: 0,
          byContractType: [],
          syncedAt: null,
        },
        planFilters: parseProcurementPlansFilters(
          new URLSearchParams('tab=plans&buyerEik=999000888&securedFunding=0'),
        ),
        plansPage: { items: [], total: 0, totalValueEur: 0, page: 1, pageSize: 25, totalPages: 1 },
      },
      '/plans?tab=plans&buyerEik=999000888&securedFunding=0',
    );
    expect(container.textContent).toContain('ЕИК 999000888');
    expect(container.textContent).toContain('Няма намерени планирани поръчки за избраните филтри');
    expect(container.querySelector('.plans-sync-note')).toBeNull();
  });

  it('emits SEO meta tags', () => {
    const tags = meta({ matches: [] } as never) as Array<{ title?: string }>;
    expect(tags.some((t) => t.title === 'Предстоящи и текущи поръчки — СИГМА')).toBe(true);
  });
});
