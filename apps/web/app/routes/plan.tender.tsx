import { Link } from 'react-router';
import { getActiveTenderDetail, getDb, type ActiveTenderDetail } from '@sigma/db';
import {
  count,
  date,
  eopBuyerProfileUrl,
  eopTenderUrl,
  formatContractType,
  formatCriterion,
  formatProcedureType,
  formatTenderStatus,
  formatTenderStatusDescription,
  money,
  moneyBare,
  parseCpcDossierUrls,
} from '@sigma/shared';
import type { Route } from './+types/plan.tender';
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

export interface ActiveTenderLoaderData {
  tender: ActiveTenderDetail;
}

export function meta({ data, params, matches }: Route.MetaArgs) {
  const t = data?.tender;
  return seoMeta({
    matches,
    path: `/plans/tender/${params.tenderId}`,
    title: `${t?.name ?? 'Текуща процедура'} — СИГМА`,
    description: t
      ? `Текуща обществена поръчка${t.specialNumber ? ` (УНП ${t.specialNumber})` : ''} на ${t.buyerName} от ЦАИС ЕОП.`
      : 'Детайли за текуща обществена поръчка от ЦАИС ЕОП.',
  });
}

export const headers = cached(900);

export async function loader({
  params,
  context,
}: Route.LoaderArgs): Promise<ActiveTenderLoaderData> {
  const tenderId = parsePositiveIntParam(params.tenderId);
  if (tenderId === null) throw new Response('Not Found', { status: 404 });
  const db = getDb(context.cloudflare.env);
  const tender = await withDbRetry(() => getActiveTenderDetail(db, tenderId));
  if (!tender) throw new Response('Not Found', { status: 404 });
  return { tender };
}

export default function PlanTenderDetail({ loaderData }: Route.ComponentProps) {
  const t = loaderData.tender;
  const cpvLabel = cpvDivisionLabel(t.cpvDivision);
  const cpcUrls = parseCpcDossierUrls(t.dossierLinks);
  const descriptionParagraphs = t.description ? splitProseParagraphs(t.description) : [];
  const hasOriginalNonEur =
    t.originalCurrency && t.originalCurrency !== 'EUR' && t.originalAmount != null;
  const titleClass = t.name.length > 140 ? 't-sm' : t.name.length > 70 ? 't-md' : undefined;

  return (
    <>
      <Breadcrumbs
        items={[
          { label: 'Начало', to: '/' },
          { label: 'Предстоящи и текущи поръчки', to: '/plans' },
          { label: 'Текуща процедура' },
        ]}
      />
      <main id="main">
        <PageHeader
          kicker={
            <>
              Текуща процедура ·{' '}
              {t.specialNumber ? (
                <>
                  <Abbr>УНП</Abbr> {t.specialNumber}
                </>
              ) : (
                `ID ${t.tenderId}`
              )}
            </>
          }
          title={t.name}
          titleClassName={titleClass}
        >
          <div className="plans-badges plans-detail-badges">
            <span
              className={tenderStatusPillClass(t.statusCode)}
              title={formatTenderStatusDescription(t.statusCode) ?? undefined}
            >
              {formatTenderStatus(t.statusCode)}
            </span>
            {t.isEuFunded && <span className="plans-pill plans-pill--accent">ЕС</span>}
            {t.isComplained && <span className="plans-pill plans-pill--accent">Обжалвана</span>}
            {t.isFramework && <span className="plans-pill">Рамково споразумение</span>}
            {t.isJoint && <span className="plans-pill">Съвместна</span>}
            {t.isEco && <span className="plans-pill">Еко</span>}
            {t.isSocial && <span className="plans-pill">Социална</span>}
            {t.isInnovative && <span className="plans-pill">Иновативна</span>}
            {t.hasPreliminaryControl && (
              <span className="plans-pill">Предварителен контрол от АОП</span>
            )}
            {t.lotCount > 1 && <span className="plans-pill">{count(t.lotCount)} позиции</span>}
          </div>

          <div className="plans-detail-actions">
            <NewTabLink className="plans-btn" href={eopTenderUrl(t.tenderId)}>
              Отвори преписката в ЦАИС ЕОП ↗
            </NewTabLink>
            {t.organizationId != null && (
              <NewTabLink
                className="plans-btn plans-btn-secondary"
                href={eopBuyerProfileUrl(t.organizationId)}
              >
                Профил на купувача в ЦАИС ↗
              </NewTabLink>
            )}
            {t.hasAuthorityProfile && t.authoritySlug && (
              <Link
                className="plans-btn plans-btn-secondary"
                to={`/authorities/${t.authoritySlug}`}
              >
                Профил в СИГМА →
              </Link>
            )}
            {cpcUrls.map((url, idx) => (
              <NewTabLink
                key={url}
                className="plans-btn plans-btn-secondary plans-btn-accent"
                href={url}
              >
                Преписка в КЗК{cpcUrls.length > 1 ? ` #${idx + 1}` : ''} ↗
              </NewTabLink>
            ))}
          </div>
        </PageHeader>

        <Section id="facts" title="Ключови данни">
          <FactsList
            label="Ключови данни за процедурата"
            rows={[
              {
                term: 'Прогнозна стойност',
                value:
                  t.estimatedValueEur != null ? (
                    money(t.estimatedValueEur)
                  ) : (
                    <span className="muted">не е посочена</span>
                  ),
                sub: hasOriginalNonEur
                  ? `Оригинална сума: ${count(t.originalAmount)} ${t.originalCurrency}`
                  : undefined,
              },
              {
                term: 'Възложител',
                value:
                  t.hasAuthorityProfile && t.authoritySlug ? (
                    <Link to={`/authorities/${t.authoritySlug}`}>{t.buyerName}</Link>
                  ) : (
                    t.buyerName
                  ),
                sub: t.buyerEik ? (
                  <>
                    <Abbr>ЕИК</Abbr> <span className="mono">{t.buyerEik}</span>
                  </>
                ) : undefined,
              },
              {
                term: 'Статус',
                value: formatTenderStatus(t.statusCode),
                sub: formatTenderStatusDescription(t.statusCode) ?? undefined,
              },
              {
                term: 'Краен срок за оферти',
                value: formatTenderDeadline(t.offersDeadline),
              },
              {
                term: 'Публикувана на',
                value: date(t.publicationDate),
              },
              t.offerCount != null && {
                term: 'Подадени оферти',
                value: count(t.offerCount),
              },
              t.contractType != null && {
                term: 'Вид поръчка',
                value: formatContractType(t.contractType),
              },
              t.procedureType != null && {
                term: 'Вид процедура',
                value: formatProcedureType(t.procedureType),
              },
              t.criterion != null && {
                term: 'Критерий за възлагане',
                value: formatCriterion(t.criterion),
              },
              t.cpvCode && {
                term: 'Основен CPV код',
                value: (
                  <>
                    <span className="mono">{t.cpvCode}</span>
                    {cpvLabel ? ` — ${cpvLabel}` : ''}
                  </>
                ),
              },
              t.lotCount > 0 && {
                term: 'Обособени позиции',
                value: count(t.lotCount),
              },
              (t.euProgramText || t.euProgramCodes) && {
                term: 'Европейска програма',
                value: t.euProgramText ?? t.euProgramCodes,
                sub: t.euProgramText && t.euProgramCodes ? `Код: ${t.euProgramCodes}` : undefined,
              },
              (t.parentTenderId != null || t.parentTenderNumber) && {
                term: 'Родителска процедура',
                value:
                  t.parentTenderId != null ? (
                    <Link to={`/plans/tender/${t.parentTenderId}`}>
                      {t.parentTenderNumber ?? `ID ${t.parentTenderId}`}
                    </Link>
                  ) : (
                    <span className="mono">{t.parentTenderNumber}</span>
                  ),
              },
            ]}
          />
        </Section>

        {descriptionParagraphs.length > 0 && (
          <Section id="description" title="Описание на поръчката">
            <div className="plans-detail-prose">
              {descriptionParagraphs.map((para, i) => (
                <p key={i}>{para}</p>
              ))}
            </div>
          </Section>
        )}

        {t.relatedPlans.length > 0 && (
          <Section
            id="related-plans"
            title="Свързан план-график"
            hint="Позиции от индикативния годишен план-график по чл. 230а ЗОП, свързани с тази процедура."
          >
            <div className="table-wrap tbl-cards plans-table">
              <table>
                <caption className="sr-only">Свързани позиции от годишен план-график</caption>
                <thead>
                  <tr>
                    <th scope="col">Позиция в план-графика</th>
                    <th scope="col">Година</th>
                    <th scope="col">Планирано обявяване</th>
                    <th scope="col" className="num">
                      Прогноза (€)
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {t.relatedPlans.map((p) => (
                    <tr className="contract-row" key={p.itemId}>
                      <td className="subj cell-title" data-label="Позиция в план-графика">
                        <Link className="title card-link" to={`/plans/item/${p.itemId}`}>
                          {p.name}
                        </Link>
                      </td>
                      <td className="meta" data-label="Година">
                        {p.year}
                      </td>
                      <td className="meta" data-label="Планирано обявяване">
                        {date(p.estimatedProcurementDate)}
                      </td>
                      <td className="money" data-label="Прогноза (€)">
                        {p.estimatedValueEur != null ? moneyBare(p.estimatedValueEur) : '—'}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Section>
        )}

        {t.awardedContracts.length > 0 && (
          <Section
            id="awarded-contracts"
            title="Сключени договори по тази процедура в СИГМА"
            hint="Регистрирани договори по същото УНП в базата данни на СИГМА."
          >
            <div className="table-wrap tbl-cards plans-table">
              <table>
                <caption className="sr-only">Сключени договори по процедурата</caption>
                <thead>
                  <tr>
                    <th scope="col">Договор</th>
                    <th scope="col">Изпълнител</th>
                    <th scope="col">Дата</th>
                    <th scope="col" className="num">
                      Стойност (€)
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {t.awardedContracts.map((c) => (
                    <tr className="contract-row" key={c.id}>
                      <td className="subj cell-title" data-label="Договор">
                        <Link className="title card-link" to={`/contracts/${c.slug}`}>
                          {c.title}
                        </Link>
                        {c.contractNumber && (
                          <span className="plans-sub">Договор № {c.contractNumber}</span>
                        )}
                      </td>
                      <td className="parties" data-label="Изпълнител">
                        <Link to={`/companies/${c.contractorSlug}`}>{c.contractorName}</Link>
                        {c.contractorEik && (
                          <span className="plans-sub">
                            <Abbr>ЕИК</Abbr> {c.contractorEik}
                          </span>
                        )}
                      </td>
                      <td className="meta" data-label="Дата">
                        {date(c.signedAt ?? c.publishedAt)}
                      </td>
                      <td className="money" data-label="Стойност (€)">
                        {c.amountEur != null ? moneyBare(c.amountEur) : '—'}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Section>
        )}

        {t.sectorContext && t.sectorContext.contractCount > 0 && (
          <PlanSectorContext
            context={t.sectorContext}
            authoritySlug={t.authoritySlug}
            authorityName={t.buyerName}
          />
        )}

        {t.siblingActiveTenders.length > 0 && (
          <Section
            id="sibling-tenders"
            title="Други текущи процедури на същия възложител"
            hint={`Други публикувани процедури на ${t.buyerName} в ЦАИС ЕОП.`}
          >
            <div className="table-wrap tbl-cards plans-table">
              <table>
                <caption className="sr-only">Други текущи процедури на {t.buyerName}</caption>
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
                  {t.siblingActiveTenders.map((s) => (
                    <tr className="contract-row" key={s.tenderId}>
                      <td className="subj cell-title" data-label="Процедура">
                        <Link className="title card-link" to={`/plans/tender/${s.tenderId}`}>
                          {s.name}
                        </Link>
                        <span className="unp">
                          {s.specialNumber ? (
                            <>
                              <Abbr>УНП</Abbr> {s.specialNumber}
                            </>
                          ) : (
                            `ID ${s.tenderId}`
                          )}
                        </span>
                      </td>
                      <td data-label="Статус">
                        <span className={tenderStatusPillClass(s.statusCode)}>
                          {formatTenderStatus(s.statusCode)}
                        </span>
                      </td>
                      <td className="meta" data-label="Краен срок">
                        {formatTenderDeadline(s.offersDeadline)}
                      </td>
                      <td className="money" data-label="Прогноза (€)">
                        {s.estimatedValueEur != null ? moneyBare(s.estimatedValueEur) : '—'}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {t.buyerEik && (
              <p className="small muted plans-more-link">
                <Link to={`/plans?tab=active&status=all&buyerEik=${t.buyerEik}`}>Виж всички →</Link>
              </p>
            )}
          </Section>
        )}

        {t.syncedAt && (
          <p className="plans-sync-note">
            Последно обновяване от <Abbr>ЦАИС ЕОП</Abbr>: {date(t.syncedAt)}
          </p>
        )}
      </main>
    </>
  );
}
