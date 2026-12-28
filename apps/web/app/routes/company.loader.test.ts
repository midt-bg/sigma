import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The company loader joins procurement and Trade Register data. Keep the query layer mocked here:
// these tests pin the routing decisions, optional reads and indexing headers without needing D1.
const q = vi.hoisted(() => ({
  bidderIdFromSlug: vi.fn((slug: string) => (/^\d{9}$/.test(slug) ? `eik:${slug}` : null)),
  contractSlug: vi.fn((id: string) => id),
  getCompany: vi.fn(),
  getCompanyDeclarants: vi.fn(),
  getParticipantContracts: vi.fn(),
  getCompanyPeople: vi.fn(),
  getCompanyTies: vi.fn(),
  getRegistryCompany: vi.fn(),
  getSpendingTrend: vi.fn(),
  getPartialStartYear: vi.fn(async () => null),
  getDb: vi.fn((env: { DB: unknown }) => env.DB),
  isD1Overloaded: (error: unknown) => /overloaded/.test(String(error)),
  d1OverloadedResponse: () => new Response(null, { status: 503 }),
}));
vi.mock('@sigma/db', () => q);

import { headers, loader } from './company';

const DB = {
  prepare: vi.fn(() => ({
    first: vi.fn(async () => ({ as_of: '2026-09-01', refreshed_at: '2026-09-02' })),
  })),
};
const markDegraded = vi.fn();
const context = { cloudflare: { env: { DB } }, markDegraded };
const jointList = (items: unknown[] = []) => ({
  items,
  joint: items.length,
  agreements: 0,
  page: 1,
  pageCount: 1,
  pageSize: 100,
});
const ties = { center: null, nodes: [], edges: [], omitted: 0 };
const people = { roles: [], asOf: null };
const trend = {
  granularity: 'year',
  points: [],
  years: [],
  sectors: [],
  totalValueEur: 0,
  coverage: { dated: 0, total: 0, pct: 0, omitted: 0, omittedEur: 0 },
  scope: { sector: null, funding: 'all', granularity: 'year' },
};

const company = {
  slug: '123456789',
  name: '„ТЕСТ ГРУП“ ЕООД',
  displayName: '„ТЕСТ ГРУП“ ЕООД',
  kind: 'company',
  isConsortium: false,
  eik: '123456789',
  hasEik: true,
  ownershipKind: null,
  settlement: 'гр. Тестово',
  region: 'Тестова област',
  legalForm: 'EOOD',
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

const call = (eik: string | undefined, search = '') =>
  (loader as (args: unknown) => Promise<unknown>)({
    params: { eik },
    request: new Request(`https://example.invalid/companies/${eik}${search}`),
    context,
  });

async function expectStatus(promise: Promise<unknown>, status: number) {
  try {
    await promise;
  } catch (thrown) {
    expect(thrown).toBeInstanceOf(Response);
    expect((thrown as Response).status).toBe(status);
    return;
  }
  throw new Error(`expected a ${status} Response to be thrown, but the loader resolved`);
}

beforeEach(() => {
  q.getCompany.mockResolvedValue(company);
  q.getCompanyDeclarants.mockResolvedValue([]);
  q.getParticipantContracts.mockResolvedValue(jointList());
  q.getCompanyPeople.mockResolvedValue(people);
  q.getCompanyTies.mockResolvedValue(ties);
  q.getRegistryCompany.mockResolvedValue(null);
  q.getSpendingTrend.mockResolvedValue(trend);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

describe('company loader', () => {
  it.each([undefined, '', '   ', 'not-an-eik'])(
    '404s an absent or invalid company slug (%s) before reading D1',
    async (eik) => {
      await expectStatus(call(eik), 404);
      expect(q.getCompany).not.toHaveBeenCalled();
      expect(q.getDb).not.toHaveBeenCalled();
    },
  );

  it('404s when neither procurement nor the Trade Register knows the company', async () => {
    q.getCompany.mockResolvedValue(null);
    await expectStatus(call('123456789'), 404);
    expect(q.getRegistryCompany).toHaveBeenCalledWith(DB, 'eik:123456789');
  });

  it('returns a register-only company and keeps a sole trader out of search indices', async () => {
    q.getCompany.mockResolvedValue(null);
    q.getRegistryCompany.mockResolvedValue({
      eik: '123456789',
      name: 'ЕТ ИВАН ПЕТРОВ ТЕСТОВ',
      legalForm: 'ET',
      seat: 'гр. Тестово',
      inLiquidation: false,
      asOf: '2026-09-01',
    });

    const response = (await call('123456789')) as {
      data: { registry: { name: string }; tieLayout: null };
      init: { headers: Record<string, string> };
    };
    expect(response.data.registry.name).toBe('ЕТ ИВАН ПЕТРОВ ТЕСТОВ');
    expect(response.data.tieLayout).toBeNull();
    expect(response.init.headers).toEqual({ 'X-Robots-Tag': 'noindex' });
    expect(q.getCompanyDeclarants).not.toHaveBeenCalled();
    expect(q.getParticipantContracts).not.toHaveBeenCalled();
  });

  it('loads declarants and joint contracts for a company without contracts of its own', async () => {
    q.getCompany.mockResolvedValue({ ...company, legalForm: 'ET' });
    q.getCompanyTies.mockResolvedValue({
      ...ties,
      center: { conflictsHref: '/conflicts/company/123456789' },
    });
    q.getCompanyDeclarants.mockResolvedValue([{ official: 'ИВАН ПЕТРОВ ТЕСТОВ' }]);
    q.getParticipantContracts.mockResolvedValue(jointList([{ id: 'contract-test-1' }]));

    const response = (await call('123456789')) as {
      data: { declarants: unknown[]; jointContracts: { items: unknown[] } };
      init: { headers: Record<string, string> };
    };
    expect(q.getCompanyDeclarants).toHaveBeenCalledWith(DB, '123456789');
    expect(q.getParticipantContracts).toHaveBeenCalledWith(DB, 'eik:123456789', 1);
    expect(response.data.declarants).toHaveLength(1);
    expect(response.data.jointContracts.items).toHaveLength(1);
    expect(markDegraded).not.toHaveBeenCalled();
    expect(response.init.headers).toEqual({ 'X-Robots-Tag': 'noindex' });
  });

  it('loads joint contracts beside the ones the company won alone, whose totals stay as they are', async () => {
    q.getCompany.mockResolvedValue({ ...company, contracts: 2, wonEur: 3000 });
    const joint = jointList([{ id: 'contract-test-1', valueEur: 70_000 }]);
    q.getParticipantContracts.mockResolvedValue(joint);

    const response = (await call('123456789')) as {
      data: { company: unknown; declarants: unknown[]; jointContracts: unknown };
      init: { headers: Record<string, string> };
    };
    expect(q.getParticipantContracts).toHaveBeenCalledExactlyOnceWith(DB, 'eik:123456789', 1);
    expect(response.data.jointContracts).toEqual(joint);
    expect(response.data.company).toMatchObject({ contracts: 2, wonEur: 3000 });
    expect(response.data.declarants).toEqual([]);
    expect(response.init.headers).toEqual({});
    expect(q.getCompanyDeclarants).not.toHaveBeenCalled();
  });

  it.each(['consortium', 'framework_parties'])(
    'does not look for joint contracts of a %s, which no group can name',
    async (kind) => {
      q.getCompany.mockResolvedValue({ ...company, kind, contracts: 2, eik: null, hasEik: false });
      const response = (await call('123456789')) as {
        data: { jointContracts: unknown };
      };
      expect(response.data.jointContracts).toMatchObject({ items: [], joint: 0, agreements: 0 });
      expect(q.getParticipantContracts).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['', 1],
    ['?page=3', 3],
    ['?page=0', 1],
    ['?page=-2', 1],
    ['?page=1.5', 1],
    ['?page=abc', 1],
  ])('reads the page of the joint contracts from the address (%s)', async (search, page) => {
    await call('123456789', search);
    expect(q.getParticipantContracts).toHaveBeenCalledExactlyOnceWith(DB, 'eik:123456789', page);
  });

  it.each([
    ['a lasting fault', () => new Error('D1_ERROR: synthetic lasting fault'), 3],
    ['a refusal', () => new Error('D1_ERROR: D1 DB is overloaded.'), 1],
  ])(
    'shows the profile without the joint contracts on %s of their read alone',
    async (_, error, attempts) => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
      q.getCompany.mockResolvedValue({ ...company, contracts: 2, wonEur: 3000 });
      q.getParticipantContracts.mockImplementation(async () => {
        throw error();
      });
      const response = (await call('123456789')) as {
        data: { company: unknown; jointContracts: unknown };
      };
      expect(response.data.company).toMatchObject({ contracts: 2, wonEur: 3000 });
      // Null, not an empty list: the page must not read as „no joint contracts“.
      expect(response.data.jointContracts).toBeNull();
      expect(markDegraded).toHaveBeenCalledExactlyOnceWith('joint-contracts');
      expect(q.getParticipantContracts).toHaveBeenCalledTimes(attempts);
      expect(q.getCompany).toHaveBeenCalledTimes(1);
      expect(logged).toHaveBeenCalledTimes(1);
    },
  );

  it('puts the sum of the profile at the centre of the ties when they have none stored', async () => {
    const node = (id: string, hop: number, valueEur: number | null) => ({
      id: `eik:${id}`,
      kind: 'company',
      label: `ТЕСТ ${id} ООД`,
      slug: id,
      valueEur,
      hop,
      conflictsHref: null,
    });
    const center = node('123456789', 0, null);
    q.getCompanyTies.mockResolvedValue({
      ...ties,
      center,
      nodes: [center, node('111111111', 1, 500)],
      edges: [
        {
          from: 'eik:123456789',
          to: 'eik:111111111',
          kind: 'subcontract',
          directed: true,
          weightEur: 500,
          occurrences: 1,
          href: null,
        },
      ],
    });
    q.getCompany.mockResolvedValue({ ...company, contracts: 2, wonEur: 3000 });
    const values = async () => {
      const { data } = (await call('123456789')) as {
        data: { tieLayout: { nodes: { valueEur: number | null }[] } };
      };
      return data.tieLayout.nodes.map((n) => n.valueEur);
    };
    expect(await values()).toEqual([3000, 500]);
    // Known to the register alone: the page says that it has won nothing.
    q.getCompany.mockResolvedValue(null);
    q.getRegistryCompany.mockResolvedValue({
      eik: '123456789',
      name: 'ТЕСТ ООД',
      legalForm: 'OOD',
    });
    expect(await values()).toEqual([0, 500]);
  });

  it('still fails when the company itself cannot be read', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    q.getCompany.mockRejectedValue(new Error('D1_ERROR: synthetic lasting fault'));
    await expect(call('123456789')).rejects.toThrow('synthetic lasting fault');
    expect(markDegraded).not.toHaveBeenCalled();
  });
});

it('preserves loader headers and applies the public one-hour cache policy', () => {
  const result = headers({
    loaderHeaders: new Headers({ 'X-Robots-Tag': 'noindex', 'X-Test': 'kept' }),
  } as never);
  expect(result.get('Cache-Control')).toBe('public, s-maxage=3600, stale-while-revalidate=86400');
  expect(result.get('X-Robots-Tag')).toBe('noindex');
  expect(result.get('X-Test')).toBe('kept');
});
