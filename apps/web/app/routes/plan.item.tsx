import { Link } from 'react-router';
import { getDb, getProcurementPlanDetail, type ProcurementPlanDetail } from '@sigma/db';
import {
  EOP_ANNUAL_PLANS_PORTAL_URL,
  count,
  date,
  eopBuyerProfileUrl,
  formatContractType,
  formatDuration,
  formatFundingSource,
  formatProcedureType,
  formatTenderStatus,
  money,
  moneyBare,
  plural,
} from '@sigma/shared';
import type { Route } from './+types/plan.item';
import { Breadcrumbs } from '../components/Breadcrumbs';
import { FactsList } from '../components/FactsList';
import { PageHeader } from '../components/PageHeader';
import { PlanSectorContext } from '../components/PlanSectorContext';
import { Abbr, NewTabLink, Section } from '../components/ui';
import { cached } from '../lib/cache';
import { seoMeta } from '../lib/meta';
import {
  cpvDivisionLabel,
  formatTenderDeadline,
  parsePositiveIntParam,
  splitProseParagraphs,
  tenderStatusPillClass,
} from '../lib/plans-filters';
import { withDbRetry } from '../lib/retry';

export interface ProcurementPlanLoaderData {
  item: ProcurementPlanDetail;
}

export function meta({ data, params, matches }: Route.MetaArgs) {
  const item = data?.item;
  return seoMeta({
    matches,
    path: `/plans/item/${params.itemId}`,
    title: `${item?.name ?? 'Планирана поръчка'} — СИГМА`,
    description: item
      ? `Индикативна планирана поръчка за ${item.year}\u00a0г. на ${item.buyerName} по чл. 230а ЗОП от ЦАИС ЕОП.`
      : 'Детайли за планирана обществена поръчка от годишния план-график в ЦАИС ЕОП.',
  });
}

export const headers = cached(900);

export async function loader({
  params,
  context,
}: Route.LoaderArgs): Promise<ProcurementPlanLoaderData> {
  const itemId = parsePositiveIntParam(params.itemId);
  if (itemId === null) throw new Response('Not Found', { status: 404 });
  const db = getDb(context.cloudflare.env);
  const item = await withDbRetry(() => getProcurementPlanDetail(db, itemId));
  if (!item) throw new Response('Not Found', { status: 404 });
  return { item };
}

export default function PlanItemDetail({ loaderData }: Route.ComponentProps) {
  const item = loaderData.item;
  const cpvLabel = cpvDivisionLabel(item.cpvDivision);
  const additionalParagraphs = item.additionalInfo ? splitProseParagraphs(item.additionalInfo) : [];
  const adminParagraphs = item.administrativeInfo
    ? splitProseParagraphs(item.administrativeInfo)
    : [];
  const titleClass = item.name.length > 140 ? 't-sm' : item.name.length > 70 ? 't-md' : undefined;

  const matchedNumbers = new Set(
    item.relatedActiveTenders.map((t) => t.specialNumber).filter((n): n is string => Boolean(n)),
  );
  const unmatchedNumbers = item.relatedTenderNumbers.filter((n) => !matchedNumbers.has(n));

  const buyerMetaParts: string[] = [];
  if (item.buyerEik) buyerMetaParts.push(`ЕИК ${item.buyerEik}`);
  if (item.buyerBatchNumber != null) {
    buyerMetaParts.push(`партида в РОП ${String(item.buyerBatchNumber).padStart(5, '0')}`);
  }

  const planDatesParts: string[] = [];
  if (item.confirmationDate) planDatesParts.push(`утвърден на ${date(item.confirmationDate)}`);
  if (item.publishedDate) planDatesParts.push(`публикуван на ${date(item.publishedDate)}`);

  return (
    <>
      <Breadcrumbs
        items={[
          { label: 'Начало', to: '/' },
          { label: 'Предстоящи и текущи поръчки', to: '/plans?tab=plans' },
          { label: `План-график ${item.year}` },
        ]}
      />
      <main id="main">
        <PageHeader
          kicker={`План-график ${item.year} · чл. 230а ЗОП · версия ${item.planVersion}`}
          title={item.name}
          titleClassName={titleClass}
        >
          <div className="plans-badges plans-detail-badges">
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
          </div>

          <div className="plans-detail-actions">
            {item.organizationId != null && (
              <NewTabLink className="plans-btn" href={eopBuyerProfileUrl(item.organizationId)}>
                Профил на купувача в ЦАИС ЕОП ↗
              </NewTabLink>
            )}
            <NewTabLink
              className={
                item.organizationId != null ? 'plans-btn plans-btn-secondary' : 'plans-btn'
              }
              href={EOP_ANNUAL_PLANS_PORTAL_URL}
            >
              Каталог на плановете в ЦАИС ↗
            </NewTabLink>
            {item.hasAuthorityProfile && item.authoritySlug && (
              <Link
                className="plans-btn plans-btn-secondary"
                to={`/authorities/${item.authoritySlug}`}
              >
                Профил в СИГМА →
              </Link>
            )}
          </div>
        </PageHeader>

        <Section id="facts" title="Ключови данни">
          <FactsList
            label="Ключови данни за планираната поръчка"
            rows={[
              {
                term: 'Индикативна прогнозна стойност (без ДДС)',
                value:
                  item.estimatedValueEur != null ? (
                    money(item.estimatedValueEur)
                  ) : (
                    <span className="muted">не е посочена</span>
                  ),
              },
              {
                term: 'Възложител',
                value:
                  item.hasAuthorityProfile && item.authoritySlug ? (
                    <Link to={`/authorities/${item.authoritySlug}`}>{item.buyerName}</Link>
                  ) : (
                    item.buyerName
                  ),
                sub: buyerMetaParts.length > 0 ? buyerMetaParts.join(' · ') : undefined,
              },
              item.contractType != null && {
                term: 'Вид поръчка',
                value: formatContractType(item.contractType),
              },
              item.procedureType != null && {
                term: 'Ред за възлагане',
                value: formatProcedureType(item.procedureType),
              },
              item.cpvCode && {
                term: 'CPV код',
                value: (
                  <>
                    <span className="mono">{item.cpvCode}</span>
                    {cpvLabel ? ` — ${cpvLabel}` : ''}
                  </>
                ),
              },
              item.fundingSource != null && {
                term: 'Финансиране',
                value: formatFundingSource(item.fundingSource),
              },
              item.securedFunding != null && {
                term: 'Осигурено финансиране',
                value: item.securedFunding ? 'Да' : 'Не',
              },
              item.estimatedProcurementDate && {
                term: 'Планирано обявяване',
                value: date(item.estimatedProcurementDate),
              },
              item.estimatedContractDate && {
                term: 'Планиран договор',
                value: date(item.estimatedContractDate),
              },
              item.estimatedExecutionStartDate && {
                term: 'Начало на изпълнение',
                value: date(item.estimatedExecutionStartDate),
              },
              item.durationValue != null &&
                item.durationUnit != null && {
                  term: 'Продължителност',
                  value: formatDuration(item.durationValue, item.durationUnit),
                },
              {
                term: 'Годишен план',
                value: `${item.year}\u00a0г. · версия ${item.planVersion}${item.orderNumber != null ? ` · позиция № ${item.orderNumber}` : ''}`,
                sub: planDatesParts.length > 0 ? planDatesParts.join(' · ') : undefined,
              },
            ]}
          />
        </Section>

        {additionalParagraphs.length > 0 && (
          <Section id="additional-info" title="Допълнителна информация">
            <div className="plans-detail-note plans-detail-prose">
              {additionalParagraphs.map((para, i) => (
                <p key={i}>{para}</p>
              ))}
            </div>
          </Section>
        )}

        {adminParagraphs.length > 0 && (
          <Section id="administrative-info" title="Административна информация">
            <div className="plans-detail-note plans-detail-prose">
              {adminParagraphs.map((para, i) => (
                <p key={i}>{para}</p>
              ))}
            </div>
          </Section>
        )}

        {(item.relatedActiveTenders.length > 0 || unmatchedNumbers.length > 0) && (
          <Section
            id="related-tenders"
            title="Свързани обявени процедури"
            hint="Обявени обществени поръчки, посочени към тази позиция в план-графика."
          >
            {item.relatedActiveTenders.length > 0 && (
              <div className="table-wrap tbl-cards plans-table">
                <table>
                  <caption className="sr-only">Свързани обявени процедури</caption>
                  <thead>
                    <tr>
                      <th scope="col">Процедура</th>
                      <th scope="col">Статус</th>
                      <th scope="col">Краен срок</th>
                      <th scope="col" className="num">
                        Прогноза (€)
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {item.relatedActiveTenders.map((t) => (
                      <tr className="contract-row" key={t.tenderId}>
                        <td className="subj cell-title" data-label="Процедура">
                          <Link className="title card-link" to={`/plans/tender/${t.tenderId}`}>
                            {t.name}
                          </Link>
                          {t.specialNumber && (
                            <span className="unp">
                              <Abbr>УНП</Abbr> {t.specialNumber}
                            </span>
                          )}
                        </td>
                        <td data-label="Статус">
                          <span className={tenderStatusPillClass(t.statusCode)}>
                            {formatTenderStatus(t.statusCode)}
                          </span>
                        </td>
                        <td className="meta" data-label="Краен срок">
                          {formatTenderDeadline(t.offersDeadline)}
                        </td>
                        <td className="money" data-label="Прогноза (€)">
                          {t.estimatedValueEur != null ? moneyBare(t.estimatedValueEur) : '—'}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}

            {unmatchedNumbers.length > 0 && (
              <ul className="linklist">
                {unmatchedNumbers.map((unp) => (
                  <li key={unp}>
                    <Link to={`/plans?tab=active&status=all&q=${encodeURIComponent(unp)}`}>
                      Търси процедура <span className="mono">{unp}</span> в текущите поръчки →
                    </Link>
                  </li>
                ))}
              </ul>
            )}
          </Section>
        )}

        {item.sectorContext && item.sectorContext.contractCount > 0 && (
          <PlanSectorContext
            context={item.sectorContext}
            authoritySlug={item.authoritySlug}
            authorityName={item.buyerName}
          />
        )}

        {item.siblingItems.length > 0 && (
          <Section
            id="sibling-plans"
            title="Други позиции от същия план-график"
            hint={`План-графикът за ${item.year}\u00a0г. съдържа общо ${count(item.planSummary.totalItems)} ${plural(item.planSummary.totalItems, 'позиция', 'позиции')} на прогнозна стойност ${money(item.planSummary.totalValueEur)}.`}
          >
            <div className="table-wrap tbl-cards plans-table">
              <table>
                <caption className="sr-only">
                  Други позиции от план-графика на {item.buyerName} за {item.year}&nbsp;г.
                </caption>
                <thead>
                  <tr>
                    <th scope="col">Планирана поръчка</th>
                    <th scope="col">Вид</th>
                    <th scope="col">Планирана дата</th>
                    <th scope="col" className="num">
                      Прогноза без ДДС (€)
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {item.siblingItems.map((s) => (
                    <tr className="contract-row" key={s.itemId}>
                      <td className="subj cell-title" data-label="Планирана поръчка">
                        <Link className="title card-link" to={`/plans/item/${s.itemId}`}>
                          {s.name}
                        </Link>
                      </td>
                      <td data-label="Вид">
                        {s.contractType != null ? (
                          <span className="plans-pill">{formatContractType(s.contractType)}</span>
                        ) : (
                          '—'
                        )}
                      </td>
                      <td className="meta" data-label="Планирана дата">
                        {s.estimatedProcurementDate
                          ? date(s.estimatedProcurementDate)
                          : s.estimatedExecutionStartDate
                            ? `Начало: ${date(s.estimatedExecutionStartDate)}`
                            : '—'}
                      </td>
                      <td className="money" data-label="Прогноза без ДДС (€)">
                        {s.estimatedValueEur != null ? moneyBare(s.estimatedValueEur) : '—'}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {item.buyerEik && (
              <p className="small muted plans-more-link">
                <Link to={`/plans?tab=plans&buyerEik=${item.buyerEik}`}>
                  Виж целия план-график на възложителя →
                </Link>
              </p>
            )}
          </Section>
        )}

        {item.syncedAt && (
          <p className="plans-sync-note">
            Последно обновяване от <Abbr>ЦАИС ЕОП</Abbr>: {date(item.syncedAt)}
          </p>
        )}
      </main>
    </>
  );
}
