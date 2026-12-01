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
import PlanItemDetail, { headers, loader, meta, type ProcurementPlanLoaderData } from './plan.item';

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
      ('t:00999-2025-0001', '00999-2025-0001', 'Строителство на тестова зала', 'auth:999000101', '45210000', 'Открита процедура');

    INSERT INTO contracts (
      id, tender_id, bidder_id, amount, currency, signed_at, published_at,
      contract_number, bids_received, amount_eur, contract_subject
    ) VALUES
      ('c:e:201', 't:00999-2025-0001', 'eik:999111222', 400000, 'EUR', '2025-09-01', '2025-09-05', 'Д-201', 1, 400000, 'Строителство на зала');

    INSERT INTO active_tenders (
      tender_id, published_tender_id, special_number, buyer_eik, authority_id, buyer_name,
      name, description, status_code, contract_type, procedure_type, cpv_code, cpv_division,
      estimated_value_eur, original_amount, original_currency, publication_date, offers_deadline,
      lot_count, is_eu_funded, is_complained, is_strategic, is_eco, is_social, criterion, synced_at
    ) VALUES
      (501, 601, '00999-2026-0001', '999000101', 'auth:999000101', 'Община Тест',
       'Обявен ремонт на тестова детска градина', NULL, 1, 3, 2, '45214100', '45',
       500000, 500000, 'EUR', '2026-11-25', '2026-12-18T21:59:59Z',
       1, 1, 0, 0, 0, 0, 1, '2026-12-01T08:00:00Z');

    INSERT INTO procurement_plans (
      item_id, plan_id, year, plan_version, order_number, organization_id,
      buyer_eik, authority_id, buyer_name, buyer_batch_number, name, contract_type,
      cpv_code, cpv_division, procedure_type, estimated_value_eur, funding_source,
      secured_funding, estimated_procurement_date, estimated_contract_date,
      estimated_execution_start_date, duration_value, duration_unit,
      confirmation_date, published_date, additional_info, administrative_info,
      related_tender_numbers, synced_at
    ) VALUES
      (1, 10, 2027, 2, 1, 777, '999000101', 'auth:999000101', 'Община Тест', 100,
       'Строителство на тестова детска градина', 3, '45214100', '45', 2,
       500000, 1, 1, '2027-03-15', '2027-05-01', '2027-06-01', 12, 2,
       '2026-11-15', '2026-11-20',
       'Допълнителна информация за финансирането.\nВтори ред с уточнения.',
       'Административен отдел Обществени поръчки.',
       '00999-2026-0001, 00999-2027-8888', '2026-12-01T08:00:00Z'),
      (2, 10, 2027, 2, 2, 777, '999000101', 'auth:999000101', 'Община Тест', 100,
       'Доставка на тестови компютри', 2, '30213000', '30', 12,
       80000, 2, 0, NULL, NULL, '2027-09-01', 6, 2,
       '2026-11-15', '2026-11-20', NULL, NULL, NULL, '2026-12-01T08:00:00Z'),
      (3, 20, 2027, 1, NULL, NULL, NULL, NULL, 'Институция Без Профил', NULL,
       'Минимална планова позиция', NULL, NULL, NULL, NULL,
       NULL, 2, 0, NULL, NULL, NULL, NULL, NULL,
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

async function mount(loaderData: ProcurementPlanLoaderData, itemId = '1') {
  const Stub = createRoutesStub([
    { path: '/plans/item/:itemId', Component: PlanItemDetail, loader: () => loaderData },
  ]);
  await act(async () => {
    root.render(<Stub initialEntries={[`/plans/item/${itemId}`]} />);
  });
}

describe('/plans/item/:itemId loader & render', () => {
  it('returns 404 for non-numeric or missing item IDs', async () => {
    const { db } = createRealD1();
    const call = (itemId?: string) =>
      loader({
        params: { itemId },
        context: { cloudflare: { env: { DB: db } } },
      } as never);

    for (const bad of [undefined, '', 'xyz', '0', '-3', '1.2', '999999']) {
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

  it('loads and renders full plan details, additionalInfo, administrativeInfo, related tenders, SIGMA sector context, siblings, and ЦАИС buttons', async () => {
    const { db } = createRealD1();
    const data = await loader({
      params: { itemId: '1' },
      context: { cloudflare: { env: { DB: db } } },
    } as never);

    await mount(data, '1');

    expect(container.querySelector('h1')?.textContent).toBe(
      'Строителство на тестова детска градина',
    );
    expect(container.textContent).toContain('План-график 2027 · чл. 230а ЗОП · версия 2');
    expect(container.textContent).toContain('Допълнителна информация за финансирането.');
    expect(container.textContent).toContain('Втори ред с уточнения.');
    expect(container.textContent).toContain('Административен отдел Обществени поръчки.');
    expect(container.textContent).toContain('партида в РОП 00100');
    expect(container.textContent).toContain('позиция № 1');
    expect(container.textContent).toContain('Контекст от СИГМА: история в сектор CPV 45');
    expect(container.textContent).toContain('Други позиции от същия план-график');
    expect(container.textContent).toContain('Начало: 01.09.2027');

    const hrefs = [...container.querySelectorAll('a')].map((a) => a.getAttribute('href'));
    expect(hrefs).toContain('https://app.eop.bg/buyer/777');
    expect(hrefs).toContain('https://app.eop.bg/today/reporting/search');
    expect(hrefs).toContain('/authorities/999000101');
    expect(hrefs).toContain('/plans/tender/501');
    expect(hrefs).toContain('/plans?tab=active&status=all&q=00999-2027-8888');
    expect(hrefs).toContain('/companies/999111222');
    expect(hrefs).toContain('/contracts?authority=999000101&sector=45');
    expect(hrefs).toContain('/plans/item/2');
    expect(hrefs).toContain('/plans?tab=plans&buyerEik=999000101');
    expect(
      container
        .querySelector('#sector-context')
        ?.closest('section')
        ?.querySelectorAll('dl.totals > .cell'),
    ).toHaveLength(4);
  });

  it('renders cleanly when optional info, organizationId, siblings, and SIGMA context are absent', async () => {
    const { db } = createRealD1();
    const data = await loader({
      params: { itemId: '3' },
      context: { cloudflare: { env: { DB: db } } },
    } as never);

    await mount(data, '3');

    expect(container.querySelector('h1')?.textContent).toBe('Минимална планова позиция');
    expect(container.textContent).toContain('не е посочена');
    expect(container.textContent).toContain('Неосигурено');
    expect(container.textContent).toContain('Национално финансиране');
    expect(container.querySelector('#additional-info')).toBeNull();
    expect(container.querySelector('#administrative-info')).toBeNull();
    expect(container.querySelector('#related-tenders')).toBeNull();
    expect(container.querySelector('#sector-context')).toBeNull();
    expect(container.querySelector('#sibling-plans')).toBeNull();
    expect(
      container.querySelector('a[href="https://app.eop.bg/today/reporting/search"]'),
    ).not.toBeNull();
  });

  it('covers long titles, nullable sibling/related-tender cells, and unknown CPV label', async () => {
    const { db } = createRealD1();
    const base = await loader({
      params: { itemId: '1' },
      context: { cloudflare: { env: { DB: db } } },
    } as never);

    await mount(
      {
        item: {
          ...base.item,
          name: 'Средно дълго заглавие на планирана поръчка за доставка на специализирана техника и оборудване',
          cpvCode: '99100000',
          cpvDivision: '99',
          relatedActiveTenders: [
            {
              tenderId: 505,
              specialNumber: null,
              name: 'Процедура без УНП и прогноза',
              statusCode: 2,
              estimatedValueEur: null,
              offersDeadline: null,
            },
          ],
          relatedTenderNumbers: [],
          siblingItems: [
            {
              ...base.item.siblingItems[0]!,
              itemId: 21,
              contractType: null,
              estimatedProcurementDate: '2027-04-01',
              estimatedExecutionStartDate: null,
              estimatedValueEur: null,
            },
            {
              ...base.item.siblingItems[0]!,
              itemId: 22,
              contractType: 1,
              estimatedProcurementDate: null,
              estimatedExecutionStartDate: null,
              estimatedValueEur: 12000,
            },
          ],
        },
      },
      '1',
    );
    expect(container.querySelector('h1.t-md')).not.toBeNull();
    expect(container.querySelector('a[href="/plans/tender/505"]')).not.toBeNull();
    expect(container.querySelector('a[href="/plans/item/21"]')).not.toBeNull();
    expect(container.querySelector('a[href="/plans/item/22"]')).not.toBeNull();

    await mount(
      {
        item: {
          ...base.item,
          name: 'Изключително дълго заглавие на планирана обществена поръчка за цялостен инженеринг, проектиране, строителство и авторски надзор на многофункционална общинска инфраструктура в тестовия район',
          buyerEik: null,
        },
      },
      '1',
    );
    expect(container.querySelector('h1.t-sm')).not.toBeNull();
  });

  it('emits SEO meta tags and public CDN Cache-Control headers', async () => {
    const { db } = createRealD1();
    const data = await loader({
      params: { itemId: '1' },
      context: { cloudflare: { env: { DB: db } } },
    } as never);

    const withData = meta({ data, params: { itemId: '1' }, matches: [] } as never) as Array<{
      title?: string;
    }>;
    expect(withData.some((t) => t.title === 'Строителство на тестова детска градина — СИГМА')).toBe(
      true,
    );

    const fallback = meta({
      data: undefined,
      params: { itemId: '999' },
      matches: [],
    } as never) as Array<{ title?: string }>;
    expect(fallback.some((t) => t.title === 'Планирана поръчка — СИГМА')).toBe(true);
    expect(headers()['Cache-Control']).toContain('s-maxage=900');
  });
});
