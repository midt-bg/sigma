import { Link, useRouteLoaderData } from 'react-router';
import { count, date, moneyBare } from '@sigma/shared';
import { getHomeData, getDb, getPartialStartYear } from '@sigma/db';
import type { ContractListItem } from '@sigma/api-contract';
import type { Route } from './+types/home';
import { PageHeader } from '../components/PageHeader';
import { DataStateNotice } from '../components/DataStateNotice';
import { SmartSearch } from '../components/SmartSearch';
import { TotalsStrip } from '../components/TotalsStrip';
import { RankedBars } from '../components/RankedBars';
import { SingleOfferPortion } from '../components/SingleOfferPortion';
import { Abbr, NewTabLink, OwnershipChip } from '../components/ui';
import { ANALYTICS_LENSES } from '../lib/analytics-lenses';
import { dataState, type Part } from '../lib/data-state';
import { cached } from '../lib/cache';
import { coverageEndYear, coveragePartialNote, coverageRange } from '../lib/coverage';
import { seoMeta } from '../lib/meta';

const metaTitle = 'СИГМА — Платформа за прозрачност на обществените поръчки';
const metaDescription =
  'СИГМА показва как държавните институции и общините харчат парите на данъкоплатците чрез обществени поръчки във всички сектори. Без регистрация. Зад всяко число стои конкретен договор.';

export function meta({ matches }: Route.MetaArgs) {
  return seoMeta({ matches, path: '/', title: metaTitle, description: metaDescription });
}

export const headers = cached(3600);

export async function loader({ context }: Route.LoaderArgs) {
  const { env } = context.cloudflare;
  // Identical for every visitor between refreshes — the `Cache-Control` above (publicCache(3600))
  // memoises this response at the edge; no separate data cache.
  const db = getDb(env);
  const [home, partialStartYear] = await Promise.all([getHomeData(db), getPartialStartYear(db)]);
  const { totals } = home;
  const empty: Part[] = [];
  if (totals.contracts === 0) empty.push('contracts');
  if (totals.valueEur === 0) empty.push('value');
  if (totals.authorities === 0) empty.push('authorities');
  if (totals.bidders === 0 || home.topCompanies.length === 0) empty.push('companies');
  if (home.topMinistries.length === 0 && home.topMunicipalities.length === 0)
    empty.push('authority-ranking');
  const { state, missing } = await dataState(db, context, { empty });
  return { ...home, partialStartYear, state, missing };
}

const noRanking = <p className="small muted">Няма данни за този изглед.</p>;
const missingRanking = <p className="small muted">Класацията липсва или се обновява в момента.</p>;

function SingleOfferTable({ items, allHref }: { items: ContractListItem[]; allHref: string }) {
  if (items.length === 0) return noRanking;
  return (
    <>
      <div className="table-wrap tbl-cards">
        <table>
          <caption className="sr-only">Поръчки с една оферта</caption>
          <thead>
            <tr>
              <th scope="col">Дата</th>
              <th scope="col">Договор</th>
              <th scope="col">Възложител · Изпълнител</th>
              <th scope="col" className="num">
                Стойност (€)
              </th>
            </tr>
          </thead>
          <tbody>
            {items.map((c) => (
              <tr key={c.id}>
                <td className="nowrap" data-label="Дата">
                  {date(c.signedAt)}
                </td>
                <td className="cell-title" data-label="Договор">
                  <Link to={`/contracts/${c.id}`}>{c.subject}</Link>
                </td>
                <td data-label="Възложител · Изпълнител">
                  <Link to={`/authorities/${c.authoritySlug}`}>{c.authorityName}</Link>
                  {' · '}
                  <Link to={`/companies/${c.bidderSlug}`}>{c.bidderDisplayName}</Link>
                </td>
                <td className="money" data-label="Стойност (€)">
                  {c.valueEur != null ? moneyBare(c.valueEur) : '—'}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="small muted mt-8">
        <Link to={allHref}>Виж всички →</Link>
      </p>
    </>
  );
}

export default function Home({ loaderData }: Route.ComponentProps) {
  // СИГМА Бюджет (lib/sister-sites.ts), from the root loader; null while the setting is empty.
  const budgetUrl = (useRouteLoaderData('root') as { budgetUrl?: string | null } | undefined)
    ?.budgetUrl;
  const {
    totals,
    topCompanies,
    topMinistries,
    topMunicipalities,
    recentSingleOffer,
    topSingleOffer,
    singleOffer,
    partialStartYear,
    state,
    missing,
  } = loaderData;
  // Each number stands for itself: one that is there is shown, whatever else is missing.
  const total = (part: Part, value: number, shown: (value: number) => string) =>
    value === 0 && missing.includes(part) ? '—' : shown(value);
  const noAuthorities = missing.includes('authority-ranking') ? missingRanking : noRanking;
  const endYear = coverageEndYear(totals.asOf);
  const range = coverageRange(endYear);
  return (
    <main id="main">
      <div className="hero-panel">
        <PageHeader
          kicker="Обществени поръчки"
          title={
            <>
              Къде отиват <em>парите</em> на държавата?
            </>
          }
          lede="СИГМА показва как държавните институции и общините харчат парите на данъкоплатците чрез обществени поръчки във всички сектори. Без регистрация. Зад всяко число стои конкретен договор — можеш да го отвориш."
        >
          <SmartSearch variant="hero" />
        </PageHeader>
        <img
          className="hero-mark"
          src="/hero-mark.png"
          alt=""
          aria-hidden="true"
          width={900}
          height={900}
        />
      </div>

      <DataStateNotice state={state} page="home" />
      <TotalsStrip
        label="Накратко"
        totals={[
          {
            num: total('contracts', totals.contracts, count),
            label: 'Договори и обособени позиции',
          },
          {
            num: total('value', totals.valueEur, moneyBare),
            label: 'Обща стойност на договорите (€)',
          },
          { num: total('authorities', totals.authorities, count), label: 'Институции възложители' },
          { num: total('companies', totals.bidders, count), label: 'Компании изпълнители' },
        ]}
      />
      <p className="small muted coverage-note">
        Обхват: {coveragePartialNote(endYear, partialStartYear)}
        {totals.asOf ? `, последен договор ${date(totals.asOf)}` : ''}.
      </p>

      <section className="section" aria-labelledby="find-yours">
        <h2 id="find-yours">
          Най-активните <em>институции</em>
        </h2>
        <p className="section-hint">
          Започни оттук, ако те интересува конкретно министерство, община, агенция или болница.
          Подредени по обема на поръчките за {range}&nbsp;г.
        </p>
        <div className="two-col">
          <div>
            <p className="subhead">Министерства, агенции и държавни предприятия</p>
            <RankedBars items={topMinistries} />
            {topMinistries.length === 0 && noAuthorities}
          </div>
          <div>
            <p className="subhead">Общини</p>
            <RankedBars items={topMunicipalities} />
            {topMunicipalities.length === 0 && noAuthorities}
            <p className="small muted mt-8">
              <Link to="/authorities">Виж пълния списък на институциите →</Link>
            </p>
          </div>
        </div>
      </section>

      <section className="section" aria-labelledby="top-bene">
        <h2 id="top-bene">
          Топ 10 печеливши <em>компании</em>
        </h2>
        <p className="section-hint">
          Компании, подредени по обща стойност на спечелените договори за {range}&nbsp;г.
          Обединенията (ДЗЗД/консорциуми) се броят като един изпълнител.{' '}
          <Link to="/companies">Виж пълния списък →</Link>
        </p>
        <div className="table-wrap tbl-cards">
          <table>
            <caption className="sr-only">
              Топ печеливши компании по стойност на спечелените договори
            </caption>
            <thead>
              <tr>
                <th scope="col">#</th>
                <th scope="col">Компания</th>
                <th scope="col" className="num">
                  Спечелено (€)
                </th>
                <th scope="col" className="num">
                  Договори
                </th>
                <th scope="col" className="num">
                  Институции
                </th>
              </tr>
            </thead>
            <tbody>
              {topCompanies.map((c, i) => (
                <tr key={c.slug}>
                  <td className="rank cell-rank" data-label="#">
                    {i + 1}
                  </td>
                  <td className="cell-title" data-label="Компания">
                    <Link to={`/companies/${c.slug}`}>{c.displayName}</Link>
                    <br />
                    <span className="small muted">
                      {c.kind === 'consortium' ? (
                        <span className="flag soft">обединение</span>
                      ) : (
                        <>
                          {c.eik ? (
                            <>
                              <Abbr>ЕИК</Abbr> {c.eik}
                            </>
                          ) : (
                            <>
                              непотвърден <Abbr>ЕИК</Abbr>
                            </>
                          )}
                          {c.sector ? ` · ${c.sector.short}` : ''}
                        </>
                      )}
                      {c.ownershipKind && (
                        <>
                          {' '}
                          <OwnershipChip kind={c.ownershipKind} />
                        </>
                      )}
                    </span>
                  </td>
                  <td className="money" data-label="Спечелено (€)">
                    {moneyBare(c.wonEur)}
                  </td>
                  <td className="money" data-label="Договори">
                    {count(c.contracts)}
                  </td>
                  <td className="money" data-label="Институции">
                    {count(c.authorities)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {topCompanies.length === 0 && (missing.includes('companies') ? missingRanking : noRanking)}
      </section>

      <section className="section" aria-labelledby="single-offer">
        <h2 id="single-offer">
          Поръчки с <em>една оферта</em>
        </h2>
        <p className="section-hint">
          Една оферта означава липса на ценова конкуренция. Ето поръчките с един участник —
          подредени по време или по стойност.
        </p>
        <SingleOfferPortion
          valueEur={singleOffer.valueEur}
          totalEur={singleOffer.baseValueEur}
          singleOffer={singleOffer.contracts}
          contracts={singleOffer.baseContracts}
          scopeLabel="на договорите с известен брой оферти"
        />
        <div
          className="tabset"
          role="radiogroup"
          aria-label="Подреждане на поръчките с една оферта"
        >
          <input
            type="radio"
            name="single-offer"
            id="so-recent"
            className="tab-input"
            defaultChecked
          />
          <input type="radio" name="single-offer" id="so-top" className="tab-input" />
          <div className="tab-labels">
            <label id="tab-so-recent" htmlFor="so-recent">
              Скорошни
            </label>
            <label id="tab-so-top" htmlFor="so-top">
              Най-големи по стойност
            </label>
          </div>
          <div className="tab-panel" data-tab="recent" role="group" aria-labelledby="tab-so-recent">
            <SingleOfferTable
              items={recentSingleOffer}
              allHref="/contracts?bids=1&sort=date-desc"
            />
          </div>
          <div className="tab-panel" data-tab="top" role="group" aria-labelledby="tab-so-top">
            <SingleOfferTable items={topSingleOffer} allHref="/contracts?bids=1&sort=value-desc" />
          </div>
        </div>
      </section>

      <section className="section" aria-labelledby="analytics">
        <h2 id="analytics">
          <Link to="/analytics">Анализи</Link>
        </h2>
        <p className="section-hint">
          Избери гледна точка към същите договори: време, място, движение на пари или конкуренция.
        </p>
        <div className="tiles">
          {ANALYTICS_LENSES.map((item) => (
            <article className="tile" key={item.href}>
              <p className="kicker info">Анализ</p>
              <h3>
                <Link to={item.href}>{item.title}</Link>
              </h3>
              <p className="desc">{item.desc}</p>
            </article>
          ))}
        </div>
      </section>

      <section className="section" aria-labelledby="how">
        <h2 id="how">
          Как да четем <em>данните</em>
        </h2>
        <div className="two-col">
          <div>
            <h3 className="mb-8">Какво показва СИГМА</h3>
            <p>
              СИГМА — Система за Интегриран Граждански Мониторинг и Анализ — обединява публични
              данни от Регистъра на обществените поръчки (<Abbr>АОП</Abbr> / <Abbr>ЦАИС ЕОП</Abbr>):
              кой какво възлага, на кого и за колко. Зад всяко число тук стоят конкретните договори,
              които го формират.
            </p>
          </div>
          <div>
            <h3 className="mb-8">Основната единица: договорът</h3>
            <p>
              Всяко обобщение тук — обща сума за институция, за компания или поток между двете — се
              свежда до конкретните възложени договори. „Брой оферти“ показваме само като число;
              самите оферти ги няма в публичните данни.{' '}
              <Link to="/methodology">Виж методологията →</Link>
            </p>
          </div>
        </div>
      </section>

      {budgetUrl ? (
        <section className="section" aria-labelledby="budget">
          <h2 id="budget">
            Държавният <em>бюджет</em>
          </h2>
          <div className="budget-promo">
            <p>
              Обществените поръчки са един от начините, по които държавата харчи. Колко пари събира,
              за какво ги планира и колко от тях е изразходвала досега показва сестринският сайт{' '}
              <strong>СИГМА Бюджет</strong>: приходи, разходи, дълг и месечното изпълнение, по
              официални данни и на разбираем език.
            </p>
            <NewTabLink className="budget-promo-link" href={budgetUrl}>
              Отвори СИГМА Бюджет
            </NewTabLink>
          </div>
        </section>
      ) : null}
    </main>
  );
}
