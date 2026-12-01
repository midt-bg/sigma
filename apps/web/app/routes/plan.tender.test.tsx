// @vitest-environment jsdom
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { createRoutesStub } from 'react-router';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { d1FromSqlite } from '@sigma/test-support';
import PlanTenderDetail, {
  headers,
  loader,
  meta,
  type ActiveTenderLoaderData,
} from './plan.tender';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const migrationsDir = resolve(
  dirname(fileURLToPath(import.meta.url)),
  '../../../../packages/db/migrations',
);

const openDbs: DatabaseSync[] = [];

function createRealD1(): { sqlite: DatabaseSync; db: D1Database } {
  const sqlite = new DatabaseSync(':memory:');
  openDbs.push(sqlite);
  for (const file of readdirSync(migrationsDir)
    .filter((f) => f.endsWith('.sql'))
    .sort()) {
    sqlite.exec(readFileSync(resolve(migrationsDir, file), 'utf8'));
  }
  sqlite.exec(`
    INSERT INTO authorities (id, name, bulstat) VALUES
      ('auth:999000101', 'Община Тест', '999000101');

    INSERT INTO bidders (id, name, bulstat, eik_normalized, eik_valid, kind) VALUES
      ('eik:999111222', 'ТЕСТ СТРОЙ ЕООД', '999111222', '999111222', 1, 'company');

    INSERT INTO tenders (id, source_id, title, authority_id, cpv_code, procedure_type) VALUES
      ('t:00999-2026-0001', '00999-2026-0001', 'Ремонт на тестово училище', 'auth:999000101', '45214200', 'Открита процедура'),
      ('t:00999-2025-0002', '00999-2025-0002', 'Саниране на тестова сграда', 'auth:999000101', '45210000', 'Открита процедура');

    INSERT INTO contracts (
      id, tender_id, bidder_id, amount, currency, signed_at, published_at,
      contract_number, bids_received, amount_eur, contract_subject
    ) VALUES
      ('c:e:101', 't:00999-2026-0001', 'eik:999111222', 300000, 'EUR', '2026-11-28', '2026-11-29', 'Д-101', 1, 300000, 'Договор за ремонт на тестово училище'),
      ('c:e:102', 't:00999-2025-0002', 'eik:999111222', 150000, 'EUR', '2025-06-10', '2025-06-15', 'Д-102', 3, 150000, 'Саниране на корпус А');

    INSERT INTO procurement_plans (
      item_id, plan_id, year, plan_version, order_number, organization_id,
      buyer_eik, authority_id, buyer_name, buyer_batch_number, name, contract_type,
      cpv_code, cpv_division, procedure_type, estimated_value_eur, funding_source,
      secured_funding, estimated_procurement_date, related_tender_numbers, synced_at
    ) VALUES
      (10, 100, 2027, 1, 1, 777, '999000101', 'auth:999000101', 'Община Тест', 100,
       'Планов ремонт на тестово училище', 3, '45214200', '45', 2, 350000, 1, 1,
       '2027-02-01', '00999-2026-0001', '2026-12-01T08:00:00Z');

    INSERT INTO active_tenders (
      tender_id, published_tender_id, special_number, organization_id, buyer_eik, authority_id,
      buyer_name, name, description, status_code, contract_type, procedure_type,
      cpv_code, cpv_division, estimated_value_eur, original_amount, original_currency,
      publication_date, offers_deadline, lot_count, offer_count,
      is_eu_funded, is_complained, is_strategic, is_eco, is_social,
      is_framework, is_joint, is_innovative, has_preliminary_control,
      criterion, eu_program_codes, eu_program_text, dossier_links,
      parent_tender_id, parent_tender_number, synced_at
    ) VALUES
      (501, 601, '00999-2026-0001', 777, '999000101', 'auth:999000101',
       'Община Тест', 'Ремонт на тестово училище',
       'Първи абзац с описание на ремонта.\n\nВтори абзац с технически детайли.',
       1, 3, 2, '45214200', '45', 350000, 684540.5, 'BGN',
       '2026-11-25', '2026-12-18T21:59:59Z', 2, 4,
       1, 1, 1, 1, 1, 1, 1, 1, 1, 1,
       'BG16FFPR002', 'Тестова оперативна програма',
       'http://reg.cpc.bg/Dossier.aspx?DossID=9990001, https://evil.example/bad, https://reg.cpc.bg/Dossier.aspx?DossID=9990002',
       499, '00999-2025-0099', '2026-12-01T08:00:00Z'),
      (502, 602, '00999-2026-0002', 777, '999000101', 'auth:999000101',
       'Община Тест', 'Доставка на тестово гориво', NULL, 5, 2, 12,
       '09130000', '09', 120000, 120000, 'EUR',
       '2026-11-20', '2026-12-10T21:59:59Z', 0, NULL,
       0, 1, 0, 0, 0, 0, 0, 0, 0, 2,
       NULL, NULL, NULL, NULL, NULL, '2026-12-01T08:00:00Z'),
      (503, NULL, NULL, NULL, NULL, NULL,
       'Институция Без Профил', 'Минимална процедура без допълнителни полета', NULL, 2, NULL, NULL,
       NULL, NULL, NULL, NULL, NULL,
       NULL, NULL, 0, NULL,
       0, 0, 0, 0, 0, 0, 0, 0, 0, NULL,
       NULL, NULL, NULL, NULL, NULL, '2026-12-01T08:00:00Z');
  `);
  return { sqlite, db: d1FromSqlite(sqlite) };
}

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
  while (openDbs.length) openDbs.pop()!.close();
});

async function mount(loaderData: ActiveTenderLoaderData, tenderId = '501') {
  const Stub = createRoutesStub([
    { path: '/plans/tender/:tenderId', Component: PlanTenderDetail, loader: () => loaderData },
  ]);
  await act(async () => {
    root.render(<Stub initialEntries={[`/plans/tender/${tenderId}`]} />);
  });
}

describe('/plans/tender/:tenderId loader & render', () => {
  it('returns 404 for non-numeric or missing tender IDs', async () => {
    const { db } = createRealD1();
    const call = (tenderId?: string) =>
      loader({
        params: { tenderId },
        context: { cloudflare: { env: { DB: db } } },
      } as never);

    for (const bad of [undefined, '', 'abc', '0', '-12', '501.5', '999999']) {
      let caught: unknown;
      try {
        await call(bad);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(Response);
      expect((caught as Response).status).toBe(404);
    }
  });

  it('loads and renders full tender details, ЦАИС & КЗК buttons, awarded contracts, related plans, SIGMA sector context, and siblings', async () => {
    const { db } = createRealD1();
    const data = await loader({
      params: { tenderId: '501' },
      context: { cloudflare: { env: { DB: db } } },
    } as never);

    await mount(data, '501');

    expect(container.querySelector('h1')?.textContent).toBe('Ремонт на тестово училище');
    expect(container.textContent).toContain('00999-2026-0001');
    expect(container.textContent).toContain('Рамково споразумение');
    expect(container.textContent).toContain('Съвместна');
    expect(container.textContent).toContain('Иновативна');
    expect(container.textContent).toContain('Предварителен контрол от АОП');
    expect(container.textContent).toContain('2 позиции');
    expect(container.textContent).toContain('Тестова оперативна програма');
    expect(container.textContent).toContain('Код: BG16FFPR002');
    expect(container.textContent).toContain('Първи абзац с описание на ремонта.');
    expect(container.textContent).toContain('Втори абзац с технически детайли.');
    expect(container.textContent).toContain('BGN');

    // Action bar buttons: ЦАИС tender, ЦАИС buyer profile, SIGMA profile, and ONLY valid КЗК URLs
    const hrefs = [...container.querySelectorAll('a')].map((a) => a.getAttribute('href'));
    expect(hrefs).toContain('https://app.eop.bg/today/501');
    expect(hrefs).toContain('https://app.eop.bg/buyer/777');
    expect(hrefs).toContain('/authorities/999000101');
    expect(hrefs).toContain('http://reg.cpc.bg/Dossier.aspx?DossID=9990001');
    expect(hrefs).toContain('https://reg.cpc.bg/Dossier.aspx?DossID=9990002');
    expect(hrefs).not.toContain('https://evil.example/bad');
    expect(hrefs).toContain('/plans/tender/499');

    // Related plan, awarded contract, SIGMA sector context, and sibling active tender
    expect(hrefs).toContain('/plans/item/10');
    expect(hrefs).toContain('/contracts/e:101');
    expect(hrefs).toContain('/companies/999111222');
    expect(hrefs).toContain('/contracts?authority=999000101&sector=45');
    expect(hrefs).toContain('/plans/tender/502');
    expect(hrefs).toContain('/plans?tab=active&status=all&buyerEik=999000101');
    expect(container.textContent).toContain('Контекст от СИГМА: история в сектор CPV 45');
    expect(container.textContent).toContain('Сключени договори по тази процедура в СИГМА');
    expect(
      container
        .querySelector('#sector-context')
        ?.closest('section')
        ?.querySelectorAll('dl.totals > .cell'),
    ).toHaveLength(4);
  });

  it('renders cleanly when optional fields and SIGMA context are absent', async () => {
    const { db } = createRealD1();
    const data = await loader({
      params: { tenderId: '503' },
      context: { cloudflare: { env: { DB: db } } },
    } as never);

    await mount(data, '503');

    expect(container.querySelector('h1')?.textContent).toBe(
      'Минимална процедура без допълнителни полета',
    );
    expect(container.textContent).toContain('ID 503');
    expect(container.textContent).toContain('не е посочена');
    expect(container.querySelector('#description')).toBeNull();
    expect(container.querySelector('#related-plans')).toBeNull();
    expect(container.querySelector('#awarded-contracts')).toBeNull();
    expect(container.querySelector('#sector-context')).toBeNull();
    expect(container.querySelector('#sibling-tenders')).toBeNull();
    expect(container.querySelector('a[href="https://app.eop.bg/today/503"]')).not.toBeNull();
  });

  it('covers long titles, single КЗК link, code-only EU program, parent fallback variants, and nullable table cells', async () => {
    const { db } = createRealD1();
    const base = await loader({
      params: { tenderId: '501' },
      context: { cloudflare: { env: { DB: db } } },
    } as never);

    // Medium title (>70), single КЗК URL, EU code without text, parent number without parentTenderId,
    // nullable sibling/contract/plan fields, and sectorContext without knownBids / known CPV label
    await mount(
      {
        tender: {
          ...base.tender,
          name: 'Средно дълго заглавие на тестова процедура за доставка и монтаж на специализирано оборудване',
          cpvCode: '99100000',
          cpvDivision: '99',
          euProgramText: null,
          euProgramCodes: 'BG16TEST',
          dossierLinks: 'http://reg.cpc.bg/Dossier.aspx?DossID=9990001',
          parentTenderId: null,
          parentTenderNumber: '00999-2025-0077',
          hasAuthorityProfile: false,
          authoritySlug: null,
          relatedPlans: [
            {
              itemId: 11,
              planId: 100,
              year: 2027,
              name: 'Свързан план без стойност',
              estimatedValueEur: null,
              estimatedProcurementDate: null,
              buyerName: 'Община Тест',
            },
          ],
          awardedContracts: [
            {
              id: 'c:e:999',
              slug: 'e:999',
              title: 'Договор без номер и сума',
              signedAt: null,
              publishedAt: '2026-11-30',
              amountEur: null,
              contractNumber: null,
              contractorName: 'ТЕСТ СТРОЙ ЕООД',
              contractorEik: null,
              contractorSlug: '999111222',
            },
          ],
          siblingActiveTenders: [
            {
              ...base.tender.siblingActiveTenders[0]!,
              specialNumber: null,
              estimatedValueEur: null,
            },
          ],
          sectorContext: {
            authorityId: 'auth:999000101',
            cpvDivision: '99',
            contractCount: 1,
            totalValueEur: 10000,
            avgValueEur: 10000,
            singleOfferCount: 0,
            knownBidsCount: 0,
            topContractors: [],
            recentContracts: [],
          },
        },
      },
      '501',
    );
    expect(container.querySelector('h1.t-md')).not.toBeNull();
    expect(container.textContent).toContain('Преписка в КЗК ↗');
    expect(container.textContent).toContain('BG16TEST');
    expect(container.textContent).toContain('00999-2025-0077');
    expect(container.textContent).toContain('ID 502');

    // Very long title (>140), parentTenderId without parentTenderNumber, and zero sectorContext
    await mount(
      {
        tender: {
          ...base.tender,
          name: 'Изключително дълго заглавие на тестова процедура за комплексна реконструкция, модернизация, обзавеждане и оборудване на общински образователен комплекс с множество сгради и прилежащи площи',
          parentTenderId: 498,
          parentTenderNumber: null,
          buyerEik: null,
          sectorContext: {
            ...base.tender.sectorContext!,
            contractCount: 0,
          },
        },
      },
      '501',
    );
    expect(container.querySelector('h1.t-sm')).not.toBeNull();
    expect(container.querySelector('a[href="/plans/tender/498"]')?.textContent).toBe('ID 498');
    expect(container.querySelector('#sector-context')).toBeNull();
  });

  it('emits SEO meta tags and public CDN Cache-Control headers', async () => {
    const { db } = createRealD1();
    const data = await loader({
      params: { tenderId: '501' },
      context: { cloudflare: { env: { DB: db } } },
    } as never);

    const withData = meta({ data, params: { tenderId: '501' }, matches: [] } as never) as Array<{
      title?: string;
    }>;
    expect(withData.some((t) => t.title === 'Ремонт на тестово училище — СИГМА')).toBe(true);

    const fallback = meta({
      data: undefined,
      params: { tenderId: '999' },
      matches: [],
    } as never) as Array<{ title?: string }>;
    expect(fallback.some((t) => t.title === 'Текуща процедура — СИГМА')).toBe(true);
    expect(headers()['Cache-Control']).toContain('s-maxage=900');
  });
});
