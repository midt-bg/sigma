import { Link, useNavigation } from 'react-router';
import { CPV_SECTORS } from '@sigma/config';
import {
  getActiveTendersOverview,
  getDb,
  getPlansOverview,
  listActiveTenders,
  listProcurementPlans,
  type ActiveTenderListItem,
  type ActiveTendersOverview,
  type ActiveTendersPage,
  type PlansOverview,
  type ProcurementPlanListItem,
  type ProcurementPlansPage,
} from '@sigma/db';
import {
  EOP_ACTIVE_TENDER_STATUS_CODES,
  EOP_CONTRACT_TYPES,
  EOP_FUNDING_SOURCES,
  EOP_PROCEDURE_TYPES,
  count,
  date,
  formatContractType,
  formatDuration,
  formatFundingSource,
  formatProcedureType,
  formatTenderStatus,
  formatTenderStatusDescription,
  money,
  moneyBare,
  pct,
  plural,
  type EopActiveTenderStatusCode,
} from '@sigma/shared';
import type { Route } from './+types/plans';
import { Breadcrumbs } from '../components/Breadcrumbs';
import { PageHeader } from '../components/PageHeader';
import { Pagination } from '../components/Pagination';
import { TotalsStrip, type Total } from '../components/TotalsStrip';
import { Abbr, Callout } from '../components/ui';
import { cached } from '../lib/cache';
import { seoMeta } from '../lib/meta';
import {
  PLANS_PAGE_SIZE,
  buildActiveHref,
  buildPlansHref,
  cpvDivisionLabel,
  formatPlanMonthBucket,
  formatTenderDeadline,
  parseActiveTendersFilters,
  parsePlansTab,
  parseProcurementPlansFilters,
  tenderStatusPillClass,
  type ParsedActiveFilters,
  type ParsedPlanFilters,
} from '../lib/plans-filters';
import { withDbRetry } from '../lib/retry';

const CONTRACT_TYPE_ENTRIES = Object.entries(EOP_CONTRACT_TYPES);
const FUNDING_SOURCE_ENTRIES = Object.entries(EOP_FUNDING_SOURCES);
const PROCEDURE_TYPE_ENTRIES = Object.entries(EOP_PROCEDURE_TYPES);

export function meta({ matches }: Route.MetaArgs) {
  return seoMeta({
    matches,
    path: '/plans',
    title: 'Предстоящи и текущи поръчки — СИГМА',
    description:
      'Текущи публикувани процедури и индикативен годишен план-график за обществени поръчки по чл. 230а ЗОП от ЦАИС ЕОП, с филтри и CSV експорт.',
  });
}

export const headers = cached(900);

interface PlansLoaderBase {
  activeOverview: ActiveTendersOverview;
  plansOverview: PlansOverview;
  activeFilters: ParsedActiveFilters;
  planFilters: ParsedPlanFilters;
}

export type PlansLoaderData =
  | (PlansLoaderBase & { tab: 'active'; activePage: ActiveTendersPage; plansPage: null })
  | (PlansLoaderBase & { tab: 'plans'; activePage: null; plansPage: ProcurementPlansPage });

export async function loader({ request, context }: Route.LoaderArgs): Promise<PlansLoaderData> {
  const sp = new URL(request.url).searchParams;
  const tab = parsePlansTab(sp);
  const activeFilters = parseActiveTendersFilters(sp);
  const planFilters = parseProcurementPlansFilters(sp);
  const db = getDb(context.cloudflare.env);

  return withDbRetry(async () => {
    if (tab === 'plans') {
      const [activeOverview, plansOverview, plansPage] = await Promise.all([
        getActiveTendersOverview(db),
        getPlansOverview(db, planFilters.year),
        listProcurementPlans(db, { ...planFilters, pageSize: PLANS_PAGE_SIZE }),
      ]);
      return {
        tab: 'plans',
        activeOverview,
        plansOverview,
        activeFilters,
        planFilters,
        activePage: null,
        plansPage,
      };
    }

    const [activeOverview, plansOverview, activePage] = await Promise.all([
      getActiveTendersOverview(db),
      getPlansOverview(db, planFilters.year),
      listActiveTenders(db, { ...activeFilters, pageSize: PLANS_PAGE_SIZE }),
    ]);
    return {
      tab: 'active',
      activeOverview,
      plansOverview,
      activeFilters,
      planFilters,
      activePage,
      plansPage: null,
    };
  });
}

function ActiveTenderRow({ item }: { item: ActiveTenderListItem }) {
  const cpvLabel = cpvDivisionLabel(item.cpvDivision);
  const hasOriginalNonEur =
    item.originalCurrency && item.originalCurrency !== 'EUR' && item.originalAmount != null;

  return (
    <tr className="contract-row">
      <td className="subj cell-title" data-label="Процедура">
        <Link className="title card-link" to={`/plans/tender/${item.tenderId}`}>
          {item.name}
        </Link>
        <div className="plans-badges">
          <span
            className={tenderStatusPillClass(item.statusCode)}
            title={formatTenderStatusDescription(item.statusCode) ?? undefined}
          >
            {formatTenderStatus(item.statusCode)}
          </span>
          {item.isEuFunded && <span className="plans-pill plans-pill--accent">ЕС</span>}
          {item.isComplained && <span className="plans-pill plans-pill--accent">Обжалвана</span>}
          {item.isEco && <span className="plans-pill">Еко</span>}
          {item.isSocial && <span className="plans-pill">Социална</span>}
          {item.lotCount > 1 && <span className="plans-pill">{count(item.lotCount)} позиции</span>}
        </div>
        <span className="unp">
          {item.specialNumber ? (
            <>
              <Abbr>УНП</Abbr> {item.specialNumber}
            </>
          ) : (
            `ID ${item.tenderId}`
          )}
          {item.cpvCode ? ` · CPV ${item.cpvCode}` : ''}
          {cpvLabel ? ` (${cpvLabel})` : ''}
        </span>
        <Link className="plans-eop-link" to={`/plans/tender/${item.tenderId}`}>
          Детайли →
        </Link>
      </td>
      <td className="parties" data-label="Възложител">
        <span className="from">
          {item.hasAuthorityProfile && item.authoritySlug ? (
            <Link to={`/authorities/${item.authoritySlug}`}>{item.buyerName}</Link>
          ) : (
            item.buyerName
          )}
        </span>
        {item.buyerEik && (
          <span className="plans-sub">
            <Abbr>ЕИК</Abbr> {item.buyerEik}
          </span>
        )}
      </td>
      <td className="meta col-secondary" data-label="Вид и процедура">
        <span className="pr">{formatContractType(item.contractType)}</span>
        <br />
        {formatProcedureType(item.procedureType)}
      </td>
      <td className="meta" data-label="Срокове">
        <span className="pr">{formatTenderDeadline(item.offersDeadline)}</span>
        <span className="plans-sub">Публ. {date(item.publicationDate)}</span>
      </td>
      <td className="money" data-label="Прогноза (€)">
        {item.estimatedValueEur != null ? (
          moneyBare(item.estimatedValueEur)
        ) : (
          <span className="muted">—</span>
        )}
        {hasOriginalNonEur && (
          <span className="plans-sub">
            {count(item.originalAmount)} {item.originalCurrency}
          </span>
        )}
      </td>
    </tr>
  );
}

function PlanItemRow({ item }: { item: ProcurementPlanListItem }) {
  const cpvLabel = cpvDivisionLabel(item.cpvDivision);
  const firstRelated = item.relatedTenderNumbers
    ? item.relatedTenderNumbers
        .split(',')
        .map((s) => s.trim())
        .find(Boolean)
    : null;

  return (
    <tr className="contract-row">
      <td className="subj cell-title" data-label="Планирана поръчка">
        <Link className="title card-link" to={`/plans/item/${item.itemId}`}>
          {item.name}
        </Link>
        <div className="plans-badges">
          {item.contractType != null && (
            <span className="plans-pill">{formatContractType(item.contractType)}</span>
          )}
          {item.fundingSource === 1 ? (
            <span className="plans-pill plans-pill--accent">ЕС</span>
          ) : item.fundingSource != null ? (
            <span className="plans-pill">{formatFundingSource(item.fundingSource)}</span>
          ) : null}
          {item.securedFunding === true && <span className="plans-pill">Осигурено</span>}
          {item.securedFunding === false && (
            <span className="plans-pill plans-pill--accent">Неосигурено</span>
          )}
          {item.additionalInfo && <span className="plans-pill">Доп. инфо</span>}
        </div>
        <span className="unp">
          {item.cpvCode ? `CPV ${item.cpvCode}` : 'Без CPV код'}
          {cpvLabel ? ` (${cpvLabel})` : ''}
        </span>
        {firstRelated && (
          <Link
            className="plans-eop-link"
            to={`/plans?tab=active&status=all&q=${encodeURIComponent(firstRelated)}`}
          >
            Свързана процедура {firstRelated} →
          </Link>
        )}
      </td>
      <td className="parties" data-label="Възложител">
        <span className="from">
          {item.hasAuthorityProfile && item.authoritySlug ? (
            <Link to={`/authorities/${item.authoritySlug}`}>{item.buyerName}</Link>
          ) : (
            item.buyerName
          )}
        </span>
        {item.buyerEik && (
          <span className="plans-sub">
            <Abbr>ЕИК</Abbr> {item.buyerEik}
          </span>
        )}
      </td>
      <td className="meta col-secondary" data-label="Процедура и срок">
        <span className="pr">{formatProcedureType(item.procedureType)}</span>
        <span className="plans-sub">
          Срок на изпълнение: {formatDuration(item.durationValue, item.durationUnit)}
        </span>
      </td>
      <td className="meta" data-label="Планирани дати">
        {item.estimatedProcurementDate ? (
          <>
            <span className="pr">{date(item.estimatedProcurementDate)}</span>
            {item.estimatedContractDate && (
              <span className="plans-sub">Договор: {date(item.estimatedContractDate)}</span>
            )}
            {item.estimatedExecutionStartDate && (
              <span className="plans-sub">Начало: {date(item.estimatedExecutionStartDate)}</span>
            )}
          </>
        ) : item.estimatedExecutionStartDate ? (
          <>
            <span className="pr">Начало: {date(item.estimatedExecutionStartDate)}</span>
            {item.estimatedContractDate && (
              <span className="plans-sub">Договор: {date(item.estimatedContractDate)}</span>
            )}
          </>
        ) : item.estimatedContractDate ? (
          <span className="pr">Договор: {date(item.estimatedContractDate)}</span>
        ) : (
          <span className="pr">—</span>
        )}
      </td>
      <td className="money" data-label="Прогноза без ДДС (€)">
        {item.estimatedValueEur != null ? (
          moneyBare(item.estimatedValueEur)
        ) : (
          <span className="muted">—</span>
        )}
      </td>
    </tr>
  );
}

function ActiveTendersPanel({
  overview,
  filters,
  page,
  busy,
}: {
  overview: ActiveTendersOverview;
  filters: ParsedActiveFilters;
  page: ActiveTendersPage;
  busy: boolean;
}) {
  const statusMap = new Map(overview.byStatus.map((s) => [s.statusCode, s]));
  const selectedStatusSummary =
    filters.status === 'all' ? null : (statusMap.get(filters.status) ?? null);

  const kpiTotals: Total[] = [
    {
      num: count(selectedStatusSummary ? selectedStatusSummary.tenderCount : overview.totalTenders),
      label:
        filters.status === 'all'
          ? 'Общо процедури'
          : `Статус „${formatTenderStatus(filters.status)}“`,
    },
    {
      num: money(
        selectedStatusSummary ? selectedStatusSummary.totalValueEur : overview.totalValueEur,
      ),
      label: 'Прогнозна стойност',
    },
    {
      num: count(selectedStatusSummary ? selectedStatusSummary.euCount : overview.euCount),
      label: 'С финансиране от ЕС',
    },
    {
      num: count(
        selectedStatusSummary ? selectedStatusSummary.complainedCount : overview.complainedCount,
      ),
      label: 'Обжалвани',
    },
  ];

  const showArchiveNote = filters.status === 2 || filters.status === 6 || filters.status === 'all';
  const csvHref = buildActiveHref('/plans.csv', filters);
  const clearHref = '/plans?tab=active';
  const filterBuyerName = filters.buyerEik ? (page.items[0]?.buyerName ?? null) : null;

  const nav = {
    page: page.page,
    pageCount: page.totalPages,
    prevHref: page.page > 1 ? buildActiveHref('/plans', filters, { page: page.page - 1 }) : null,
    nextHref:
      page.page < page.totalPages
        ? buildActiveHref('/plans', filters, { page: page.page + 1 })
        : null,
  };

  return (
    <>
      <div className="plans-status-bar" role="navigation" aria-label="Статус на процедурата">
        {EOP_ACTIVE_TENDER_STATUS_CODES.map((code: EopActiveTenderStatusCode) => {
          const stat = statusMap.get(code);
          const active = filters.status === code;
          return (
            <Link
              key={code}
              className="plans-status-chip"
              to={buildActiveHref('/plans', filters, { status: code, page: 1 })}
              aria-current={active ? 'true' : undefined}
              title={formatTenderStatusDescription(code) ?? undefined}
            >
              <span>{formatTenderStatus(code)}</span>
              <span className="plans-tab-count">{count(stat?.tenderCount ?? 0)}</span>
            </Link>
          );
        })}
        <Link
          className="plans-status-chip"
          to={buildActiveHref('/plans', filters, { status: 'all', page: 1 })}
          aria-current={filters.status === 'all' ? 'true' : undefined}
        >
          <span>Всички</span>
          <span className="plans-tab-count">{count(overview.totalTenders)}</span>
        </Link>
      </div>

      {showArchiveNote && (
        <Callout>
          <p className="m-0">
            <strong>Бележка за статусите:</strong> <Abbr>ЦАИС ЕОП</Abbr> запазва по-стари процедури
            в статуси „Затворена“ и „Сложна“, докато възложителят не ги приключи ръчно в системата.
            За процедури, които в момента приемат оферти, използвайте статус „Отворена“.
          </p>
        </Callout>
      )}

      <TotalsStrip
        className="plans-totals"
        totals={kpiTotals}
        label="Обобщени показатели за текущите процедури"
      />
      {overview.syncedAt && (
        <p className="plans-sync-note">
          Последно обновяване от <Abbr>ЦАИС ЕОП</Abbr>: {date(overview.syncedAt)}
        </p>
      )}

      {filters.buyerEik && (
        <p className="active-filters">
          Филтрирано по възложител <strong>{filterBuyerName ?? `ЕИК ${filters.buyerEik}`}</strong> (
          {filters.buyerEik}) ·{' '}
          <Link to={buildActiveHref('/plans', filters, { buyerEik: null, page: 1 })}>изчисти</Link>
        </p>
      )}

      <form
        className="plans-filter-form"
        method="get"
        action="/plans"
        aria-label="Филтри за текущи процедури"
      >
        <input type="hidden" name="tab" value="active" />
        <input type="hidden" name="status" value={String(filters.status)} />
        {filters.buyerEik && <input type="hidden" name="buyerEik" value={filters.buyerEik} />}
        <div className="plans-filter-grid">
          <div className="plans-filter-field plans-filter-field--wide">
            <label htmlFor="active-q">Търсене</label>
            <input
              id="active-q"
              type="search"
              name="q"
              defaultValue={filters.q ?? ''}
              placeholder="Предмет, възложител или УНП…"
            />
          </div>
          <div className="plans-filter-field">
            <label htmlFor="active-contract-type">Вид поръчка</label>
            <span className="plans-select-wrap">
              <select
                id="active-contract-type"
                name="contractType"
                defaultValue={filters.contractType != null ? String(filters.contractType) : ''}
              >
                <option value="">Всички видове</option>
                {CONTRACT_TYPE_ENTRIES.map(([code, label]) => (
                  <option key={code} value={code}>
                    {label}
                  </option>
                ))}
              </select>
            </span>
          </div>
          <div className="plans-filter-field">
            <label htmlFor="active-cpv">Сектор (CPV)</label>
            <span className="plans-select-wrap">
              <select id="active-cpv" name="cpvDivision" defaultValue={filters.cpvDivision ?? ''}>
                <option value="">Всички сектори</option>
                {CPV_SECTORS.map((s) => (
                  <option key={s.code} value={s.code}>
                    {s.code} — {s.short ?? s.label}
                  </option>
                ))}
              </select>
            </span>
          </div>
          <div className="plans-filter-field">
            <label htmlFor="active-procedure">Вид процедура</label>
            <span className="plans-select-wrap">
              <select
                id="active-procedure"
                name="procedureType"
                defaultValue={filters.procedureType != null ? String(filters.procedureType) : ''}
              >
                <option value="">Всички процедури</option>
                {PROCEDURE_TYPE_ENTRIES.map(([code, label]) => (
                  <option key={code} value={code}>
                    {label}
                  </option>
                ))}
              </select>
            </span>
          </div>
          <div className="plans-filter-field plans-filter-field--half">
            <label htmlFor="active-min">Мин. стойност (€)</label>
            <input
              id="active-min"
              type="number"
              name="minValue"
              min="0"
              step="any"
              defaultValue={filters.minValue != null ? String(filters.minValue) : ''}
              placeholder="0"
            />
          </div>
          <div className="plans-filter-field plans-filter-field--half">
            <label htmlFor="active-max">Макс. стойност (€)</label>
            <input
              id="active-max"
              type="number"
              name="maxValue"
              min="0"
              step="any"
              defaultValue={filters.maxValue != null ? String(filters.maxValue) : ''}
              placeholder="без горна граница"
            />
          </div>
          <div className="plans-filter-field">
            <label htmlFor="active-sort">Подредба</label>
            <span className="plans-select-wrap">
              <select id="active-sort" name="sort" defaultValue={filters.sort}>
                <option value="deadline_asc">Краен срок ↑</option>
                <option value="published_desc">Най-нови публикации</option>
                <option value="value_desc">Прогнозна стойност ↓</option>
              </select>
            </span>
          </div>
        </div>
        <div className="plans-filter-actions">
          <div className="plans-filter-checks">
            <label className="plans-check">
              <input type="checkbox" name="euOnly" value="1" defaultChecked={filters.euOnly} />
              Само с финансиране от ЕС
            </label>
            <label className="plans-check">
              <input
                type="checkbox"
                name="complainedOnly"
                value="1"
                defaultChecked={filters.complainedOnly}
              />
              Само обжалвани
            </label>
          </div>
          <div className="plans-filter-buttons">
            <button type="submit" className="plans-btn">
              Приложи
            </button>
            <Link className="plans-btn plans-btn-secondary" to={clearHref}>
              Изчисти
            </Link>
            <a className="plans-btn plans-btn-secondary" href={csvHref}>
              Свали CSV
            </a>
          </div>
        </div>
      </form>

      <p className="sr-only" role="status" aria-live="polite">
        {plural(page.total, 'Намерена', 'Намерени')} {count(page.total)}{' '}
        {plural(page.total, 'процедура', 'процедури')}.
      </p>

      <div className="list-controls">
        <p>
          {plural(page.total, 'Намерена', 'Намерени')} <strong>{count(page.total)}</strong>{' '}
          {plural(page.total, 'процедура', 'процедури')} ·{' '}
          <strong>{money(page.totalValueEur)}</strong>
        </p>
      </div>

      {page.items.length === 0 ? (
        <p className="muted">
          Няма намерени процедури за избраните филтри. <Link to={clearHref}>Изчисти филтрите</Link>
        </p>
      ) : (
        <div className="table-wrap tbl-cards plans-table" aria-busy={busy || undefined}>
          <table>
            <caption className="sr-only">Текущи публикувани процедури от ЦАИС ЕОП</caption>
            <thead>
              <tr>
                <th scope="col">Процедура</th>
                <th scope="col">Възложител</th>
                <th scope="col" className="col-secondary">
                  Вид и процедура
                </th>
                <th scope="col">Краен срок</th>
                <th scope="col" className="num">
                  Прогноза (€)
                </th>
              </tr>
            </thead>
            <tbody>
              {page.items.map((item) => (
                <ActiveTenderRow key={item.tenderId} item={item} />
              ))}
            </tbody>
          </table>
        </div>
      )}

      {page.items.length > 0 && <Pagination nav={nav} pageSize={PLANS_PAGE_SIZE} />}
    </>
  );
}

function PlansSchedulePanel({
  overview,
  filters,
  page,
  busy,
}: {
  overview: PlansOverview;
  filters: ParsedPlanFilters;
  page: ProcurementPlansPage;
  busy: boolean;
}) {
  const securedShare = overview.totalPlans > 0 ? overview.securedCount / overview.totalPlans : null;
  const euShare = overview.totalPlans > 0 ? overview.euCount / overview.totalPlans : null;

  const kpiTotals: Total[] = [
    { num: count(overview.totalPlans), label: `Планирани за ${overview.year}\u00a0г.` },
    { num: money(overview.totalValueEur), label: 'Обща прогноза без ДДС' },
    { num: count(overview.authorityCount), label: 'Възложители' },
    { num: pct(securedShare), label: 'Осигурено финансиране' },
  ];

  const csvHref = buildPlansHref('/plans.csv', filters);
  const clearHref = '/plans?tab=plans';
  const filterBuyerName = filters.buyerEik ? (page.items[0]?.buyerName ?? null) : null;

  const nav = {
    page: page.page,
    pageCount: page.totalPages,
    prevHref: page.page > 1 ? buildPlansHref('/plans', filters, { page: page.page - 1 }) : null,
    nextHref:
      page.page < page.totalPages
        ? buildPlansHref('/plans', filters, { page: page.page + 1 })
        : null,
  };

  return (
    <>
      <TotalsStrip
        className="plans-totals"
        totals={kpiTotals}
        label="Обобщени показатели за план-графика"
      />
      {(euShare != null || overview.syncedAt) && (
        <p className="plans-sync-note">
          {euShare != null && (
            <>
              Европейско финансиране: {pct(euShare)} ({count(overview.euCount)}{' '}
              {plural(overview.euCount, 'позиция', 'позиции')})
            </>
          )}
          {euShare != null && overview.syncedAt && ' · '}
          {overview.syncedAt && (
            <>
              Последно обновяване от <Abbr>ЦАИС ЕОП</Abbr>: {date(overview.syncedAt)}
            </>
          )}
        </p>
      )}

      {overview.byContractType.length > 0 && (
        <div className="plans-breakdown" role="navigation" aria-label="Разбивка по вид поръчка">
          {overview.byContractType.map((b) => {
            const code = Number(b.bucket);
            const active = filters.contractType === code;
            return (
              <Link
                key={b.bucket}
                className="plans-breakdown-card"
                to={buildPlansHref('/plans', filters, {
                  contractType: active ? null : code,
                  page: 1,
                })}
                aria-current={active ? 'true' : undefined}
              >
                <span className="plans-breakdown-label">{formatContractType(code)}</span>
                <span className="plans-breakdown-value">{money(b.totalValueEur)}</span>
                <span className="plans-breakdown-meta">
                  {count(b.planCount)} {plural(b.planCount, 'позиция', 'позиции')} ·{' '}
                  {count(b.authorityCount)} {plural(b.authorityCount, 'възложител', 'възложители')}
                </span>
              </Link>
            );
          })}
        </div>
      )}

      {filters.buyerEik && (
        <p className="active-filters">
          Филтрирано по възложител <strong>{filterBuyerName ?? `ЕИК ${filters.buyerEik}`}</strong> (
          {filters.buyerEik}) ·{' '}
          <Link to={buildPlansHref('/plans', filters, { buyerEik: null, page: 1 })}>изчисти</Link>
        </p>
      )}

      <form
        className="plans-filter-form"
        method="get"
        action="/plans"
        aria-label="Филтри за годишен план-график"
      >
        <input type="hidden" name="tab" value="plans" />
        <input type="hidden" name="year" value={String(filters.year)} />
        {filters.buyerEik && <input type="hidden" name="buyerEik" value={filters.buyerEik} />}
        <div className="plans-filter-grid">
          <div className="plans-filter-field plans-filter-field--wide">
            <label htmlFor="plans-q">Търсене</label>
            <input
              id="plans-q"
              type="search"
              name="q"
              defaultValue={filters.q ?? ''}
              placeholder="Предмет или възложител…"
            />
          </div>
          <div className="plans-filter-field plans-filter-field--wide">
            <label htmlFor="plans-cpv">Сектор (CPV)</label>
            <span className="plans-select-wrap">
              <select id="plans-cpv" name="cpvDivision" defaultValue={filters.cpvDivision ?? ''}>
                <option value="">Всички сектори</option>
                {CPV_SECTORS.map((s) => (
                  <option key={s.code} value={s.code}>
                    {s.code} — {s.short ?? s.label}
                  </option>
                ))}
              </select>
            </span>
          </div>
          <div className="plans-filter-field">
            <label htmlFor="plans-contract-type">Вид поръчка</label>
            <span className="plans-select-wrap">
              <select
                id="plans-contract-type"
                name="contractType"
                defaultValue={filters.contractType != null ? String(filters.contractType) : ''}
              >
                <option value="">Всички видове</option>
                {CONTRACT_TYPE_ENTRIES.map(([code, label]) => (
                  <option key={code} value={code}>
                    {label}
                  </option>
                ))}
              </select>
            </span>
          </div>
          <div className="plans-filter-field">
            <label htmlFor="plans-procedure">Вид процедура</label>
            <span className="plans-select-wrap">
              <select
                id="plans-procedure"
                name="procedureType"
                defaultValue={filters.procedureType != null ? String(filters.procedureType) : ''}
              >
                <option value="">Всички процедури</option>
                {PROCEDURE_TYPE_ENTRIES.map(([code, label]) => (
                  <option key={code} value={code}>
                    {label}
                  </option>
                ))}
              </select>
            </span>
          </div>
          <div className="plans-filter-field">
            <label htmlFor="plans-funding">Финансиране</label>
            <span className="plans-select-wrap">
              <select
                id="plans-funding"
                name="fundingSource"
                defaultValue={filters.fundingSource != null ? String(filters.fundingSource) : ''}
              >
                <option value="">Всички източници</option>
                {FUNDING_SOURCE_ENTRIES.map(([code, label]) => (
                  <option key={code} value={code}>
                    {label}
                  </option>
                ))}
              </select>
            </span>
          </div>
          <div className="plans-filter-field">
            <label htmlFor="plans-secured">Осигурено</label>
            <span className="plans-select-wrap">
              <select
                id="plans-secured"
                name="securedFunding"
                defaultValue={
                  filters.securedFunding === true
                    ? '1'
                    : filters.securedFunding === false
                      ? '0'
                      : ''
                }
              >
                <option value="">Всички</option>
                <option value="1">Осигурено</option>
                <option value="0">Неосигурено</option>
              </select>
            </span>
          </div>
          <div className="plans-filter-field">
            <label htmlFor="plans-month">Планиран месец</label>
            <span className="plans-select-wrap">
              <select id="plans-month" name="month" defaultValue={filters.month ?? ''}>
                <option value="">Всички месеци</option>
                {overview.byMonth.map((b) => (
                  <option key={b.bucket} value={b.bucket}>
                    {formatPlanMonthBucket(b.bucket)} ({count(b.planCount)})
                  </option>
                ))}
              </select>
            </span>
          </div>
          <div className="plans-filter-field plans-filter-field--half">
            <label htmlFor="plans-min">Мин. прогноза (€)</label>
            <input
              id="plans-min"
              type="number"
              name="minValue"
              min="0"
              step="any"
              defaultValue={filters.minValue != null ? String(filters.minValue) : ''}
              placeholder="0"
            />
          </div>
          <div className="plans-filter-field plans-filter-field--half">
            <label htmlFor="plans-max">Макс. прогноза (€)</label>
            <input
              id="plans-max"
              type="number"
              name="maxValue"
              min="0"
              step="any"
              defaultValue={filters.maxValue != null ? String(filters.maxValue) : ''}
              placeholder="без горна граница"
            />
          </div>
          <div className="plans-filter-field">
            <label htmlFor="plans-sort">Подредба</label>
            <span className="plans-select-wrap">
              <select id="plans-sort" name="sort" defaultValue={filters.sort}>
                <option value="value_desc">Прогнозна стойност ↓</option>
                <option value="value_asc">Прогнозна стойност ↑</option>
                <option value="date_asc">Планирана дата ↑</option>
                <option value="date_desc">Планирана дата ↓</option>
              </select>
            </span>
          </div>
        </div>
        <div className="plans-filter-actions">
          <span className="small muted">
            Индикативни стойности без ДДС, публикувани по чл. 230а <Abbr>ЗОП</Abbr>.
          </span>
          <div className="plans-filter-buttons">
            <button type="submit" className="plans-btn">
              Приложи
            </button>
            <Link className="plans-btn plans-btn-secondary" to={clearHref}>
              Изчисти
            </Link>
            <a className="plans-btn plans-btn-secondary" href={csvHref}>
              Свали CSV
            </a>
          </div>
        </div>
      </form>

      <p className="sr-only" role="status" aria-live="polite">
        {plural(page.total, 'Намерена', 'Намерени')} {count(page.total)}{' '}
        {plural(page.total, 'планирана позиция', 'планирани позиции')}.
      </p>

      <div className="list-controls">
        <p>
          {plural(page.total, 'Намерена', 'Намерени')} <strong>{count(page.total)}</strong>{' '}
          {plural(page.total, 'позиция', 'позиции')} · <strong>{money(page.totalValueEur)}</strong>
        </p>
      </div>

      {page.items.length === 0 ? (
        <p className="muted">
          Няма намерени планирани поръчки за избраните филтри.{' '}
          <Link to={clearHref}>Изчисти филтрите</Link>
        </p>
      ) : (
        <div className="table-wrap tbl-cards plans-table" aria-busy={busy || undefined}>
          <table>
            <caption className="sr-only">
              Индикативен годишен план-график за обществени поръчки ({filters.year}&nbsp;г.)
            </caption>
            <thead>
              <tr>
                <th scope="col">Планирана поръчка</th>
                <th scope="col">Възложител</th>
                <th scope="col" className="col-secondary">
                  Процедура и срок
                </th>
                <th scope="col">Планирани дати</th>
                <th scope="col" className="num">
                  Прогноза без ДДС (€)
                </th>
              </tr>
            </thead>
            <tbody>
              {page.items.map((item) => (
                <PlanItemRow key={item.itemId} item={item} />
              ))}
            </tbody>
          </table>
        </div>
      )}

      {page.items.length > 0 && <Pagination nav={nav} pageSize={PLANS_PAGE_SIZE} />}
    </>
  );
}

export default function Plans({ loaderData }: Route.ComponentProps) {
  const { activeOverview, plansOverview, activeFilters, planFilters } = loaderData;
  const busy = useNavigation().state !== 'idle';
  const preservedEik = loaderData.tab === 'active' ? activeFilters.buyerEik : planFilters.buyerEik;
  const activeTabHref = preservedEik
    ? `/plans?tab=active&buyerEik=${encodeURIComponent(preservedEik)}`
    : '/plans?tab=active';
  const plansTabHref = preservedEik
    ? `/plans?tab=plans&buyerEik=${encodeURIComponent(preservedEik)}`
    : '/plans?tab=plans';

  return (
    <>
      <Breadcrumbs
        items={[{ label: 'Начало', to: '/' }, { label: 'Предстоящи и текущи поръчки' }]}
      />
      <main id="main">
        <PageHeader
          kicker="ЦАИС ЕОП · чл. 230а ЗОП"
          title="Предстоящи и текущи поръчки"
          lede="Текущи публикувани процедури за възлагане на обществени поръчки и индикативните годишни планове за 2027 г. Данните идват директно от публичния каталог на ЦАИС ЕОП, с филтри в адреса и сваляне в CSV."
        />

        <nav className="plans-tabs" aria-label="Раздели">
          <Link
            className="plans-tab"
            to={activeTabHref}
            aria-current={loaderData.tab === 'active' ? 'page' : undefined}
          >
            <span>Текущи процедури</span>
            <span className="plans-tab-count">{count(activeOverview.totalTenders)}</span>
          </Link>
          <Link
            className="plans-tab"
            to={plansTabHref}
            aria-current={loaderData.tab === 'plans' ? 'page' : undefined}
          >
            <span>План-график {plansOverview.year}</span>
            <span className="plans-tab-count">{count(plansOverview.totalPlans)}</span>
          </Link>
        </nav>

        <section id="results" tabIndex={-1}>
          {loaderData.tab === 'active' ? (
            <ActiveTendersPanel
              overview={activeOverview}
              filters={activeFilters}
              page={loaderData.activePage}
              busy={busy}
            />
          ) : (
            <PlansSchedulePanel
              overview={plansOverview}
              filters={planFilters}
              page={loaderData.plansPage}
              busy={busy}
            />
          )}
        </section>
      </main>
    </>
  );
}
