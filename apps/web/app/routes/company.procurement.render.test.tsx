// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { createRoutesStub } from 'react-router';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type {
  CompanyDetail,
  CompanyTieNetwork,
  ConflictLink,
  ContractListItem,
  TrendData,
} from '@sigma/api-contract';
import type { ParticipantContract, ParticipantContracts } from '@sigma/db';
import { layoutTies } from '../lib/tie-layout.server';
import Company, { meta } from './company';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const contract: ContractListItem = {
  id: 'contract-test-1',
  subject: 'Доставка за тестова лаборатория',
  unp: 'TEST-2026-1',
  sectorCode: '38',
  euFunded: true,
  isConsortium: true,
  authoritySlug: 'test-authority',
  authorityName: 'Тестова институция',
  bidderSlug: 'test-group',
  bidderName: '„ТЕСТ ГРУП“ ДЗЗД',
  bidderDisplayName: '„Тест Груп“ и партньори',
  bidderKind: 'consortium',
  procedureLabel: 'Открита процедура',
  signedAt: '2025-04-03',
  bidsReceived: 3,
  valueEur: 120_000,
  valueUnverified: false,
  frameworkAgreement: false,
  frameworkCeilingEur: null,
};

const richCompany: CompanyDetail = {
  slug: 'test-group',
  name: '„ТЕСТ ГРУП“ ДЗЗД',
  displayName: '„Тест Груп“ и партньори',
  kind: 'consortium',
  isConsortium: true,
  eik: '123456789',
  hasEik: true,
  ownershipKind: 'mixed',
  settlement: 'гр. Тестово',
  region: 'Тестова област',
  legalForm: null,
  wonEur: 320_000,
  contracts: 8,
  authorities: 3,
  sector: { code: '38', label: 'Тестови услуги', short: 'Услуги' },
  sectorSharePct: 0.75,
  euSharePct: 0.25,
  avgBids: 2.5,
  periodFirst: '2021-01-01',
  periodLast: '2025-04-03',
  suspect: 2,
  missingValue: 0,
  listedContracts: 8,
  frameworkAgreements: 0,
  frameworkCeilingEur: null,
  frameworkCeilingMissing: 0,
  totalsOutdated: false,
  euFundingKnown: true,
  topAuthorities: [
    {
      slug: 'test-authority',
      name: 'Тестова институция',
      paidEur: 240_000,
      contracts: 6,
      sharePct: 0.75,
    },
  ],
  moreAuthorities: 2,
  procedureMix: [
    {
      key: 'open',
      label: 'Открита процедура',
      color: '#334455',
      competitive: true,
      contracts: 8,
      valueEur: 320_000,
      sharePct: 1,
      contractSharePct: 1,
    },
  ],
  bids: { one: 1, two: 2, three: 3, fourPlus: 1, unknown: 1 },
  topContracts: [contract],
  recentContracts: [contract],
  participants: [
    { name: '„ТЕСТ ГРУП“ ЕООД', eik: '111111111', resolvedSlug: '111111111' },
    { name: '„ПРИМЕР ПАРТНЬОР“ ООД', eik: null, resolvedSlug: null },
  ],
  membershipNote: null,
};

const trend: TrendData = {
  granularity: 'year',
  points: [
    { period: '2024', valueEur: 200_000, contracts: 5, partial: false },
    { period: '2025', valueEur: 120_000, contracts: 3, partial: true },
  ],
  years: [
    { year: '2024', valueEur: 200_000, contracts: 5, yoyPct: null, partial: false },
    { year: '2025', valueEur: 120_000, contracts: 3, yoyPct: null, partial: true },
  ],
  sectors: [],
  totalValueEur: 320_000,
  coverage: { dated: 8, total: 8, pct: 1, omitted: 0, omittedEur: 0 },
  scope: { sector: null, funding: 'all', granularity: 'year' },
};

const ties: CompanyTieNetwork = {
  center: {
    id: 'eik:123456789',
    kind: 'company',
    label: '„ТЕСТ ГРУП“ ДЗЗД',
    slug: 'test-group',
    valueEur: 320_000,
    hop: 0,
    conflictsHref: '/conflicts/company/123456789',
  },
  nodes: [
    {
      id: 'eik:123456789',
      kind: 'company',
      label: '„ТЕСТ ГРУП“ ДЗЗД',
      slug: 'test-group',
      valueEur: 320_000,
      hop: 0,
      conflictsHref: '/conflicts/company/123456789',
    },
    {
      id: 'eik:111111111',
      kind: 'company',
      label: '„ПРИМЕР ПАРТНЬОР“ ООД',
      slug: '111111111',
      valueEur: 80_000,
      hop: 1,
      conflictsHref: null,
    },
  ],
  edges: [
    {
      from: 'eik:123456789',
      to: 'eik:111111111',
      kind: 'consortium',
      directed: false,
      weightEur: 120_000,
      occurrences: 2,
      href: null,
    },
  ],
  omitted: 2,
};

const declarant: ConflictLink = {
  linkKey: 'test-person|123456789|family',
  officialSlug: 'test-person',
  official: 'ИВАН ПЕТРОВ ТЕСТОВ',
  institution: 'Тестова институция',
  position: 'Тестова длъжност',
  company: '„ТЕСТ ГРУП“ ДЗЗД',
  eik: '123456789',
  relation: 'related',
  contemporaneous: true,
  ownInstitution: false,
  firstDeclaredYear: '2023',
  lastDeclaredYear: '2025',
  contractCount: 8,
  contractValueEur: 320_000,
  contemporaneousContractCount: 3,
  contemporaneousValueEur: 120_000,
  firstContractYear: '2021',
  lastContractYear: '2025',
  sourceUrl: null,
  sourceYear: '2025',
  evidenceKind: 'document',
  registryRole: 'owner',
  registryEntryNumber: 'test-entry-1',
  registryEntryDate: '2020-01-01',
  registryLookupDate: '2026-09-01',
  declaredOffices: [
    { institution: 'Тестова институция', position: 'Тестова длъжност', year: '2025' },
  ],
};

const jointContract: ParticipantContract = {
  id: 'contract-test-2',
  subject: 'Съвместна тестова доставка',
  signedAt: '2024-02-01',
  valueEur: 45_000,
  valueReplaced: false,
  valueUnverified: false,
  frameworkAgreement: false,
  frameworkCeilingEur: null,
  authority: 'Тестова институция',
  authorityId: 'auth:test-authority',
  groupName: '„ТЕСТ ГРУП“ ДЗЗД',
};
const agreement: ParticipantContract = {
  ...jointContract,
  id: 'agreement-test-1',
  subject: 'Тестово споразумение за доставки',
  valueEur: null,
  frameworkAgreement: true,
  frameworkCeilingEur: 900_000,
};
function jointList(items: ParticipantContract[], paging = {}): ParticipantContracts {
  const agreements = items.filter((c) => c.frameworkAgreement).length;
  return {
    items,
    joint: items.length - agreements,
    agreements,
    page: 1,
    pageCount: 1,
    pageSize: 100,
    ...paging,
  };
}

const baseData = {
  company: richCompany,
  coverage: { asOf: '2026-09-01', refreshedAt: '2026-09-02', coverageEndYear: 2026 },
  trend,
  ties,
  people: {
    asOf: '2026-09-01',
    roles: [
      {
        holder: {
          kind: 'person' as const,
          name: 'ИВАН ПЕТРОВ ТЕСТОВ',
          href: '/persons/test-person',
          eik: null,
          country: null,
        },
        role: 'manager' as const,
        share: null,
        sharePct: null,
        addedOn: '2020-01-01',
        removedOn: null,
        entryNumber: 'test-entry-1',
      },
    ],
  },
  declarants: [declarant],
  jointContracts: jointList([jointContract]),
  tieLayout: layoutTies(ties),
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

async function mount(loaderData: unknown) {
  const Stub = createRoutesStub([
    { path: '/companies/:eik', Component: Company, loader: () => loaderData },
  ]);
  await act(async () => {
    root.render(<Stub initialEntries={['/companies/test-group']} />);
  });
}

const section = (id: string) => container.querySelector(`#${id}`)?.closest('section') ?? null;

describe('/companies/:eik — procurement profile', () => {
  it('renders the complete consortium profile and every source-backed section', async () => {
    await mount(baseData);

    expect(container.querySelector('h1')?.textContent).toBe('„Тест Груп“ и партньори');
    expect(container.querySelector('.kicker')?.textContent).toContain('Група изпълнители');
    expect(container.querySelector('.kicker')?.textContent).toContain('дял на свързано лице');
    expect(container.textContent).toContain('Общо спечелено');
    expect(container.textContent).toContain('Вероятно грешна или липсваща стойност');
    expect(section('joint-contracts')?.textContent).toContain('Съвместна тестова доставка');

    const participants = section('participants')!;
    expect(participants.querySelectorAll('li')).toHaveLength(2);
    expect(participants.querySelector('a')?.getAttribute('href')).toBe('/companies/111111111');
    expect(section('trend')).not.toBeNull();
    expect(section('how-win')?.textContent).toContain('Открита процедура');
    expect(section('bids')?.textContent).toContain('няма данни');
    expect(section('from')?.textContent).toContain('още 2 институции');
    expect(section('people')?.textContent).toContain('Иван Петров Тестов');
    expect(section('network')?.textContent).toContain('още 2 са извън схемата');
    expect(section('network')!.querySelector('a[href^="/network?center=c:"]')).not.toBeNull();
    expect(section('latest')?.querySelectorAll('tbody tr')).toHaveLength(2);
  });

  it('keeps joint contracts apart from the sums and lists them after the own contracts', async () => {
    const own: CompanyDetail = {
      ...richCompany,
      kind: 'company',
      isConsortium: false,
      participants: [],
    };
    await mount({ ...baseData, company: own });

    const fact = [...container.querySelectorAll('.facts .row')].find(
      (row) => row.querySelector('dt')?.textContent === 'Съвместно изпълнение',
    )!;
    expect(fact.querySelector('a')?.getAttribute('href')).toBe('#joint-contracts');
    expect(fact.querySelector('a')?.textContent).toBe('1 договор');
    expect(fact.textContent).toContain('Отделно от общо спечеленото и броя договори.');

    const joint = section('joint-contracts')!;
    expect(joint.querySelectorAll('tbody tr')).toHaveLength(1);
    expect(joint.textContent).toContain('индивидуален дял от тях не е установен');
    expect(section('latest')!.compareDocumentPosition(joint)).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
  });

  it('shows a company with joint contracts only those, above its ties', async () => {
    await mount({
      ...baseData,
      company: {
        ...richCompany,
        kind: 'company',
        isConsortium: false,
        contracts: 0,
        listedContracts: 0,
        wonEur: 0,
        participants: [],
      },
    });
    expect(section('latest')).toBeNull();
    expect(container.querySelectorAll('#joint-contracts')).toHaveLength(1);
    expect(container.querySelector('.facts')?.textContent).not.toContain('Отделно от общо');
    expect(section('joint-contracts')!.compareDocumentPosition(section('network')!)).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
  });

  const ownCompany: CompanyDetail = {
    ...richCompany,
    kind: 'company',
    isConsortium: false,
    participants: [],
  };
  const jointFact = () =>
    [...container.querySelectorAll('.facts .row')].find((row) =>
      row.querySelector('a[href="#joint-contracts"]'),
    );

  it('says in the fact and in the section that companies are linked by name', async () => {
    await mount({ ...baseData, company: ownCompany });
    expect(jointFact()!.textContent).toContain('Свързваме по името на участника.');
    expect(section('joint-contracts')!.textContent).toContain('свързваме го по името');
  });

  it('marks a framework agreement and leaves it out of the number of joint contracts', async () => {
    await mount({
      ...baseData,
      company: ownCompany,
      jointContracts: jointList([jointContract, agreement]),
    });
    expect(jointFact()!.querySelector('dt')?.textContent).toBe('Съвместно изпълнение');
    expect(jointFact()!.querySelector('a')?.textContent).toBe('1 договор');
    expect(jointFact()!.textContent).toContain('извън този брой: 1 рамково споразумение.');

    const [contractRow, agreementRow] = section('joint-contracts')!.querySelectorAll('tbody tr');
    expect(contractRow!.textContent).not.toContain('рамково споразумение');
    expect(agreementRow!.textContent).toContain('рамково споразумение');
    expect(agreementRow!.textContent).toMatch(/таван\s900\sхил\.\s€/);
    expect(
      [...agreementRow!.querySelectorAll('a')].map((link) => link.getAttribute('href')),
    ).toEqual(['/contracts/agreement-test-1', '/authorities/test-authority']);
  });

  it('keeps the fact, the row and its links when the company is only a party to agreements', async () => {
    await mount({
      ...baseData,
      company: { ...ownCompany, contracts: 0, listedContracts: 0, wonEur: 0 },
      jointContracts: jointList([agreement]),
    });
    expect(jointFact()!.querySelector('dt')?.textContent).toBe('Страна по рамково споразумение');
    expect(jointFact()!.querySelector('a')?.textContent).toBe('1 рамково споразумение');
    const parties = section('joint-contracts')!;
    expect(parties.querySelector('h2')?.textContent).toBe('Страна по рамково споразумение');
    expect(parties.textContent).toContain('свързваме го по името');
    expect(parties.textContent).not.toMatch(/съвместно/i);
    expect(parties.querySelectorAll('tbody a')).toHaveLength(2);
  });

  it.each([
    [
      'a replaced value',
      { valueEur: 10_000, valueReplaced: true },
      /^10\sхил\.\s€заменена с прогнозната$/,
    ],
    [
      'an unconfirmed value',
      { valueEur: 7, valueUnverified: true },
      /^7\s€\u26A0 — стойността в източника изглежда грешна$/,
    ],
    ['a missing value', { valueEur: null }, /^данните се проверяват$/],
    ['a confirmed value', {}, /^45\sхил\.\s€$/],
  ])('shows %s of a joint contract as the other lists do', async (_, value, text) => {
    await mount({
      ...baseData,
      company: ownCompany,
      jointContracts: jointList([{ ...jointContract, ...value }]),
    });
    expect(section('joint-contracts')!.querySelector('tbody td:last-child')?.textContent).toMatch(
      text,
    );
  });

  it('says that the joint contracts are unavailable instead of showing none', async () => {
    await mount({ ...baseData, company: ownCompany, jointContracts: null });
    expect(section('joint-contracts')?.textContent).toContain(
      'Данните за съвместно изпълнение временно не са налични.',
    );
    expect(section('joint-contracts')?.querySelector('table')).toBeNull();
    expect(jointFact()).toBeUndefined();
    expect(section('latest')?.querySelectorAll('tbody tr')).toHaveLength(2);
  });

  it('links to the other pages of a long list and says how many contracts it has', async () => {
    const paged = (page: number) =>
      mount({
        ...baseData,
        company: ownCompany,
        jointContracts: jointList([jointContract], { joint: 250, page, pageCount: 3 }),
      });
    const links = () =>
      ['prev', 'next'].map((rel) =>
        container.querySelector(`#joint-contracts ~ .paging a[rel="${rel}"]`)?.getAttribute('href'),
      );
    await paged(2);
    expect(jointFact()!.querySelector('a')?.textContent).toBe('250 договора');
    expect(section('joint-contracts')!.textContent).toContain('Показани са 101–101 от 250.');
    expect(container.querySelector('.paging-status')?.textContent).toContain('Страница 2 от 3');
    expect(links()).toEqual([
      '/companies/test-group?page=1#joint-contracts',
      '/companies/test-group?page=3#joint-contracts',
    ]);
    act(() => root.unmount());
    root = createRoot(container);
    await paged(3);
    expect(links()).toEqual(['/companies/test-group?page=2#joint-contracts', undefined]);
  });

  it('counts the agreements in the length of a long list, and not as contracts', async () => {
    await mount({
      ...baseData,
      company: ownCompany,
      jointContracts: jointList([jointContract, agreement], {
        joint: 104,
        agreements: 3,
        page: 2,
        pageCount: 2,
      }),
    });
    expect(section('joint-contracts')!.textContent).toContain('Показани са 101–102 от 107.');
    expect(jointFact()!.querySelector('a')?.textContent).toBe('104 договора');
    expect(container.querySelector('.paging-status')?.textContent).toContain(
      'по 100 на страница (записи)',
    );
  });

  it('has no pager when the list fits on one page', async () => {
    await mount({ ...baseData, company: ownCompany });
    expect(container.querySelector('.paging')).toBeNull();
    expect(section('joint-contracts')!.textContent).not.toContain('Показани са');
  });

  it('explains a procurement participant without a confirmed EIK and hides contract-only sections', async () => {
    const company: CompanyDetail = {
      ...richCompany,
      slug: 'test-participant',
      name: 'ТЕСТОВ УЧАСТНИК',
      displayName: 'ТЕСТОВ УЧАСТНИК',
      kind: 'company',
      isConsortium: false,
      eik: null,
      hasEik: false,
      ownershipKind: null,
      settlement: null,
      region: null,
      wonEur: 0,
      contracts: 0,
      authorities: 0,
      sector: null,
      sectorSharePct: null,
      euSharePct: 0,
      avgBids: null,
      periodFirst: null,
      periodLast: null,
      suspect: 0,
      missingValue: 0,
      listedContracts: 0,
      topAuthorities: [],
      moreAuthorities: 0,
      procedureMix: [],
      bids: { one: 0, two: 0, three: 0, fourPlus: 0, unknown: 0 },
      topContracts: [],
      recentContracts: [],
      participants: [],
      membershipNote: null,
    };
    await mount({
      ...baseData,
      company,
      ties: { center: null, nodes: [], edges: [], omitted: 0 },
      people: { asOf: null, roles: [] },
      declarants: [],
      jointContracts: jointList([]),
      tieLayout: null,
    });

    expect(container.querySelector('.kicker')?.textContent).toContain('Участник');
    expect(container.querySelector('.kicker')?.textContent).toContain('без ЕИК');
    expect(container.textContent).toContain('Без публикуван идентификатор');
    expect(container.textContent).toContain('участник без потвърден идентификатор');
    expect(section('trend')).toBeNull();
    expect(section('people')).toBeNull();
    expect(section('network')?.textContent).toContain('Не намираме връзки');
    // The network is of contracts with a value: this link would open a 404.
    expect(section('network')!.querySelector('a[href^="/network"]')).toBeNull();
    expect(section('latest')).toBeNull();
    expect(container.querySelector('.facts')?.textContent).not.toContain('Брой договори');
  });

  it('names the parties to a framework agreement as such, with the ceiling apart from any sum', async () => {
    const company: CompanyDetail = {
      ...richCompany,
      slug: 'test-agreement-parties',
      name: 'ДОСТАВЧИК АЛФА ЕООД; ДОСТАВЧИК БЕТА ЕООД',
      displayName: 'ДОСТАВЧИК АЛФА ЕООД и др.',
      kind: 'framework_parties',
      isConsortium: false,
      eik: null,
      hasEik: false,
      ownershipKind: null,
      wonEur: 0,
      contracts: 0,
      authorities: 0,
      sector: null,
      sectorSharePct: null,
      euSharePct: 0,
      avgBids: null,
      suspect: 0,
      missingValue: 0,
      listedContracts: 1,
      frameworkAgreements: 1,
      frameworkCeilingEur: 1_000_000,
      topAuthorities: [],
      moreAuthorities: 0,
      procedureMix: [],
      bids: { one: 0, two: 0, three: 0, fourPlus: 0, unknown: 0 },
      topContracts: [],
      recentContracts: [],
      participants: [],
      membershipNote: null,
    };
    await mount({
      ...baseData,
      company,
      ties: { center: null, nodes: [], edges: [], omitted: 0 },
      people: { asOf: null, roles: [] },
      declarants: [],
      jointContracts: jointList([]),
      tieLayout: null,
    });

    const kicker = container.querySelector('.kicker')?.textContent ?? '';
    expect(kicker).toContain('Страни по рамково споразумение');
    expect(kicker).not.toContain('Участник');
    expect(kicker).not.toContain('без ЕИК');
    expect(container.textContent).toContain('не са обединение');
    expect(container.textContent).toContain('Рамкови споразумения');
    expect(container.textContent).toMatch(/1 · таван 1\sмлн/);
    // Its one record is in the list of contracts, so the profile leads there.
    expect(section('latest')!.querySelector('p:last-child a')?.getAttribute('href')).toBe(
      '/contracts?bidder=test-agreement-parties',
    );
  });

  const fact = (term: string) =>
    [...container.querySelectorAll('.facts .row')]
      .find((row) => row.querySelector('dt')?.textContent === term)
      ?.querySelector('dd');

  it('gives the length of the list it shows, and names the summed contracts apart', async () => {
    // 4 contracts with a value, 2 without one and a framework agreement: 7 rows, never „7 от 4“.
    const seven = Array.from({ length: 7 }, (_, i) => ({
      ...richCompany.topContracts[0]!,
      id: `test-${i}`,
    }));
    await mount({
      ...baseData,
      company: {
        ...ownCompany,
        contracts: 4,
        missingValue: 2,
        frameworkAgreements: 1,
        frameworkCeilingEur: 90_000,
        listedContracts: 7,
        recentContracts: seven,
        topContracts: seven,
      },
    });
    expect(section('latest')!.querySelector('.section-hint')?.textContent).toBe(
      '7 от 7 записа, от тях 4 договора със стойност — превключи между най-новите и най-големите по стойност.',
    );
    expect(fact('Брой договори')!.textContent).toBe(
      '4със стойност; в списъка са 7 — още 2 без стойност и 1 рамково споразумение',
    );
    // The ceiling stays a fact of its own.
    expect(fact('Рамкови споразумения')!.textContent).toMatch(/^1 · таван 90\sхил\.\s€/);
  });

  it('keeps the count, the list and its link when none of the contracts has a value', async () => {
    const own: CompanyDetail = {
      ...ownCompany,
      wonEur: 0,
      contracts: 0,
      authorities: 0,
      sector: null,
      sectorSharePct: null,
      euSharePct: 0,
      avgBids: null,
      periodFirst: null,
      periodLast: null,
      suspect: 2,
      missingValue: 2,
      frameworkAgreements: 1,
      frameworkCeilingEur: 90_000,
      listedContracts: 3,
      topAuthorities: [],
      moreAuthorities: 0,
      procedureMix: [],
      bids: { one: 0, two: 0, three: 0, fourPlus: 0, unknown: 0 },
    };
    await mount({ ...baseData, company: own });
    expect(fact('Брой договори')!.textContent).toBe(
      '0със стойност; в списъка са 3: 2 без стойност и 1 рамково споразумение',
    );
    const list = section('latest')!;
    expect(list.querySelector('.section-hint')?.textContent).toContain(
      '1 от 3 записа, от тях 0 договора със стойност',
    );
    expect(list.querySelectorAll('tbody tr')).toHaveLength(2);
    expect([...list.querySelectorAll('a')].at(-1)?.getAttribute('href')).toBe(
      '/contracts?bidder=test-group',
    );
    // No sum is claimed where nothing was summed, and nothing is drawn from it.
    expect(fact('Общо спечелено')).toBeUndefined();
    expect(section('trend')).toBeNull();
    // The joint contracts stay apart, after the company's own list.
    expect(jointFact()!.textContent).toContain('Отделно от броя договори.');
    expect(container.querySelectorAll('#joint-contracts')).toHaveLength(1);
    expect(list.compareDocumentPosition(section('joint-contracts')!)).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
  });

  it('keeps the count, the list and its link when the rows are gone and the totals are not yet', async () => {
    await mount({
      ...baseData,
      company: {
        ...ownCompany,
        contracts: 2,
        listedContracts: 0,
        totalsOutdated: true,
        topAuthorities: [],
        moreAuthorities: 1,
        procedureMix: [],
        bids: { one: 0, two: 0, three: 0, fourPlus: 0, unknown: 0 },
        topContracts: [],
        recentContracts: [],
      },
    });
    expect(fact('Брой договори')!.textContent).toBe(
      '2със стойност по обобщение, което се обновява; сега в списъка са 0',
    );
    for (const term of ['Общо спечелено', 'Период', 'Възложители', 'Дял с финансиране от ЕС'])
      expect(fact(term)!.textContent, term).toContain('по обобщение, което се обновява');
    const list = section('latest')!;
    expect(list.querySelector('.section-hint')?.textContent).toBe(
      '0 от 0 записа (по обобщение, което се обновява: 2 договора със стойност).',
    );
    expect(list.querySelector('.tabset')).toBeNull();
    expect([...list.querySelectorAll('a')].at(-1)?.getAttribute('href')).toBe(
      '/contracts?bidder=test-group',
    );
    // An empty table or „0 договора“ would be an answer.
    for (const id of ['trend', 'how-win', 'bids', 'from']) expect(section(id), id).toBeNull();
    // The joint contracts stay after the company's own, as with a full list.
    expect(jointFact()!.textContent).toContain('Отделно от общо спечеленото и броя договори.');
    expect(container.querySelectorAll('#joint-contracts')).toHaveLength(1);
    expect(list.compareDocumentPosition(section('joint-contracts')!)).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
  });

  it('does not claim a part larger than its whole while the totals are refreshed', async () => {
    await mount({
      ...baseData,
      company: {
        ...ownCompany,
        contracts: 4,
        missingValue: 2,
        frameworkAgreements: 1,
        listedContracts: 3,
        totalsOutdated: true,
      },
    });
    expect(section('latest')!.textContent).toContain(
      '3 записа (по обобщение, което се обновява: 4 договора със стойност)',
    );
    expect(container.textContent).not.toContain('от тях 4');
    expect(fact('Брой договори')!.textContent).toBe(
      '4със стойност по обобщение, което се обновява; сега в списъка са 3, от тях 2 без стойност и 1 рамково споразумение',
    );
    // How many more there are is not known until the totals are; the link stays.
    const more = [...section('from')!.querySelectorAll('a[href="/contracts?bidder=test-group"]')];
    expect(more.map((x) => x.textContent)).toEqual(['Виж всички договори →']);
  });

  it('leads to the money network when its flows are drawn, whatever the count says', async () => {
    const flow: CompanyTieNetwork = {
      ...ties,
      edges: [{ ...ties.edges[0]!, kind: 'money', directed: true }],
    };
    const link = () => section('network')!.querySelector('a[href^="/network?center=c:"]');
    await mount({ ...baseData, company: { ...ownCompany, contracts: 0 }, ties: flow });
    expect(link()).not.toBeNull();
    act(() => root.unmount());
    root = createRoot(container);
    await mount({ ...baseData, company: { ...ownCompany, contracts: 0 } });
    expect(link()).toBeNull();
  });

  it('gives no share it cannot compute and no ceiling it does not know', async () => {
    await mount({
      ...baseData,
      company: {
        ...ownCompany,
        euSharePct: null,
        euFundingKnown: false,
        topAuthorities: [{ ...richCompany.topAuthorities[0]!, sharePct: null }],
        frameworkAgreements: 1,
        frameworkCeilingEur: null,
        frameworkCeilingMissing: 1,
        listedContracts: 9,
      },
    });
    expect(fact('Дял с финансиране от ЕС')!.textContent).toBe(
      '—няма данни за финансирането на договорите със стойност',
    );
    expect(section('from')!.querySelector('.share-num')?.textContent).toBe('—');
    expect(fact('Рамкови споразумения')!.textContent).toMatch(/^1 · таванът не е известен/);
    expect(fact('Рамкови споразумения')!.textContent).not.toContain('€');
  });

  it('gives one number when every contract in the list has a value', async () => {
    await mount({ ...baseData, company: ownCompany });
    expect(section('latest')!.querySelector('.section-hint')?.textContent).toContain(
      '1 от 8 договора — превключи',
    );
    expect(fact('Брой договори')!.textContent).toBe('8');
  });

  it('quotes a consortium membership note when the source has no structured member list', async () => {
    await mount({
      ...baseData,
      company: {
        ...richCompany,
        contracts: 0,
        participants: [],
        membershipNote: 'Тестово описание на участниците в обединението.',
      },
      declarants: [],
      jointContracts: jointList([]),
      tieLayout: null,
    });

    expect(section('participants')?.querySelector('h2')?.textContent).toBe(
      'Описание на обединението',
    );
    expect(section('participants')?.querySelector('blockquote')?.textContent).toBe(
      'Тестово описание на участниците в обединението.',
    );
  });
});

describe('/companies/:eik — meta', () => {
  const titleOf = (tags: ReturnType<typeof meta>) =>
    tags.find((tag): tag is { title: string } => 'title' in tag)?.title;

  it('describes a procurement profile and builds its canonical URL', () => {
    const tags = meta({
      data: baseData,
      params: { eik: 'test-group' },
      matches: [{ id: 'root', data: { origin: 'https://sigma.test' } }],
    } as never);
    expect(titleOf(tags)).toBe('„Тест Груп“ и партньори — СИГМА');
    expect(tags).toContainEqual({
      tagName: 'link',
      rel: 'canonical',
      href: 'https://sigma.test/companies/test-group',
    });
    expect(tags.find((tag) => 'name' in tag && tag.name === 'description')).toEqual({
      name: 'description',
      content: 'Профил на „Тест Груп“ и партньори в обществените поръчки 2020–\u20602026.',
    });
  });

  it('uses a generic fallback on errors and noindexes a sole-trader procurement profile', () => {
    const fallback = meta({ data: undefined, params: { eik: 'missing' }, matches: [] } as never);
    expect(titleOf(fallback)).toBe('Компания — СИГМА');

    const naturalPerson = meta({
      data: {
        ...baseData,
        company: {
          ...richCompany,
          name: 'ЕТ ИВАН ПЕТРОВ ТЕСТОВ',
          displayName: 'ЕТ ИВАН ПЕТРОВ ТЕСТОВ',
          legalForm: 'ET',
        },
      },
      params: { eik: '123456789' },
      matches: [],
    } as never);
    expect(naturalPerson).toContainEqual({ name: 'robots', content: 'noindex' });
  });
});
