// The general methodology must describe the site as it is: every source the pages draw on, one rule for
// how names are shown, and no internal column names in the public copy.
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, it, vi } from 'vitest';

const db = vi.hoisted(() => ({
  getDb: vi.fn((env: { DB: unknown }) => env.DB),
  getMethodologyStats: vi.fn(),
  getPartialStartYear: vi.fn(async () => '2020'),
}));
vi.mock('@sigma/db', () => db);

import Methodology, { loader, meta } from './methodology';

const loaderData = {
  totals: {
    contracts: 1200,
    valueEur: 5e8,
    authorities: 40,
    bidders: 300,
    suspect: 2,
    asOf: '2026-09-30' as string | null,
    refreshedAt: '2026-10-01',
  },
  firstDate: '2020-01-02' as string | null,
  lastDate: '2026-09-30',
  coverage: { bids: 0.8, eu: 0.3, duration: 0.5, lot: 0.4 },
  sectors: 45 as number | null,
  totalsMissing: false,
  valueVerdicts: {
    ok: 1100,
    value_low: 10,
    value_suspect: 3,
    annex_suspect: 1,
    annex_total_suspect: 1,
    review: 5,
    missing: 4,
    framework: 6,
  },
  partialStartYear: null as string | null,
};

function text(data: typeof loaderData = loaderData): string {
  const html = renderToStaticMarkup(
    <MemoryRouter>
      <Methodology {...({ loaderData: data } as unknown as Parameters<typeof Methodology>[0])} />
    </MemoryRouter>,
  );
  return html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
}

describe('/methodology', () => {
  it('names every source the site draws on, the FX rates and the map boundaries included', () => {
    const t = text();
    expect(t).toContain('Издание 2');
    for (const source of [
      'АОП / ЦАИС ЕОП',
      'Търговски регистър',
      'регистър на декларациите',
      'Агенцията за публичните предприятия и контрол',
      'Европейската централна банка',
      'EuroGeographics',
      'Шрифтът ADYS',
      'service.eop.bg',
      'Индикативен годишен план-график',
    ])
      expect(t).toContain(source);
  });

  it('names the registers behind the kind of an institution, with their dates', () => {
    const t = text().replace(/\u00a0/g, ' ');
    expect(t).toContain(
      'Административният регистър на Министерския съвет (към 28 декември 2026 г.)',
    );
    expect(t).toMatch(/Регистърът на лечебните заведения .*?\(към 28 декември 2026 г\.\)/);
    expect(t).toMatch(/Списъкът на публичните предприятия .*?\(към 18 юни 2026 г\.\)/);
    expect(t).toContain('районните администрации и общинските предприятия не са');
    expect(t).toContain('на една община ЕИК е взет от обявление в TED, а не от регистъра');
    // The notice gives the kind of a state company in two ways, as raw_public_enterprise_notices reads it.
    expect(t).toContain('като публично предприятие или с дейност „Комунални услуги“');
  });

  it('says one thing about names and nothing about owners and risk signals being future work', () => {
    const t = text();
    expect(t).not.toMatch(/канонизирани|каноничен вид|в процес на разработка|първата версия/);
    expect(t).toContain('най-честото ѝ изписване в източника');
  });

  it('keeps internal table and column names out of the public copy', () => {
    expect(text()).not.toMatch(
      /GROUP BY|substr\(|tenders\.|bidders\.|authorities\.|contracts\.|value_flag|bids_received/,
    );
  });

  it('explains the signing correction and contractual amendment value rules', () => {
    const t = text();
    expect(t).toContain('по-висока или по-ниска от стойността при сключване');
    expect(t).toContain('Отразяваме техническа поправка в стойността при сключване');
    expect(t).toContain('когато източникът изрично потвърждава грешката');
    expect(t).toContain('по номер, дата на подписване и валута');
    expect(t).toContain('една и съща първоначална сума');
    expect(t).toContain('поне половин стотна');
    expect(t).toContain('отчитаме последната по момента на публикуване');
    expect(t).toMatch(/„История на измененията“ включваме публикации/);
    expect(t).toContain('даваме предимство на ЕОП пред OCDS');
    expect(t).toContain('преминава проверките за съпоставимост');
    expect(t).not.toContain('законно я е увеличил');
  });

  it('cites the edition of the merger guidelines and writes thresholds with a decimal comma', () => {
    const t = text();
    expect(t).toContain('2010');
    expect(t).not.toMatch(/0\.25|1\.2 ×/);
  });

  it('reads the live figures and the partial first year, and says both years are partial', async () => {
    db.getMethodologyStats.mockResolvedValueOnce(loaderData);
    const data = await loader({ context: { cloudflare: { env: { DB: {} } } } } as never);
    expect(data.partialStartYear).toBe('2020');
    expect(text(data as typeof loaderData)).toMatch(/2020 и 2026\sг\. частично/);
  });

  it('is indexed under its own title', () => {
    const tags = meta({ matches: [] } as never) as Array<{ title?: string }>;
    expect(tags.some((t) => t.title === 'Методология и речник — СИГМА')).toBe(true);
  });

  it('writes no dates and the default first year when the corpus has none yet', () => {
    const t = text({
      ...loaderData,
      totals: { ...loaderData.totals, asOf: null, refreshedAt: null as never },
      firstDate: null,
      partialStartYear: '2026',
    });
    expect(t).not.toMatch(/Издание 2|последен договор|данни обновени|обновени на/);
    expect(t).toMatch(/2020\sг\. — 2026\sг\. \(2026\sг\. частично\)/);
  });

  it('says that the totals are missing instead of writing zeros, and is not kept for long', async () => {
    const missing = {
      ...loaderData,
      totals: { contracts: 0, valueEur: 0, authorities: 0, bidders: 0, suspect: 0, asOf: null },
      sectors: null,
      totalsMissing: true,
    };
    const markDegraded = vi.fn();
    for (const [stats, times] of [
      [loaderData, 0],
      [missing, 1],
    ] as const) {
      db.getMethodologyStats.mockResolvedValueOnce(stats);
      await loader({ context: { cloudflare: { env: { DB: {} } }, markDegraded } } as never);
      expect(markDegraded).toHaveBeenCalledTimes(times);
    }
    const t = text(missing as never);
    expect(t).toContain('Обобщените числа липсват или се обновяват в момента.');
    expect(t).toContain('Броят на разделите липсва или се обновява в момента.');
    expect(t).not.toMatch(/ 0 (договора|институции|компании|раздела)/);
    expect(text()).toMatch(/1.?200 договора/);
    expect(text()).toContain('налични са всичките 45 раздела на CPV.');
  });
});
