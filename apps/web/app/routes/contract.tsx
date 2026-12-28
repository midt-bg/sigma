import { data, Link } from 'react-router';
import {
  count,
  isFutureDate,
  isNaturalPersonProfileName,
  longDate,
  money,
  moneyBare,
  plural,
  signedMoney,
  signedPct,
} from '@sigma/shared';
import {
  authorityIdFromSlug,
  bidderIdFromSlug,
  contractIdFromSlug,
  contractSlug,
  getContract,
  getDb,
  getPartyTotals,
  type PartyTotals,
} from '@sigma/db';
import type { CohortBand, ContractDetail } from '@sigma/api-contract';
import type { Route } from './+types/contract';
import { Breadcrumbs } from '../components/Breadcrumbs';
import { PageHeader } from '../components/PageHeader';
import { FactsList } from '../components/FactsList';
import { Abbr, Chip, Flag, Section, ExternalEikLink, NewTabLink } from '../components/ui';
import { unverifiedValueNote } from '../lib/contractValue';
import { RiskIndicators } from '../components/RiskIndicators';
import { annexNeedsExpand, annexParagraphs, annexPreview } from '../lib/annexText';
import { publicCache } from '../lib/cache';
import { eopSourceFiles } from '../lib/eopSource';
import { withDbRetry } from '../lib/retry';
import { seoMeta } from '../lib/meta';

/**
 * Compose the muted sub-line under „Брой оферти“. The AOP feed gives us the gross submitted count
 * (`bidsReceived`) plus three siblings — `bidsRejected`, `bidsSme`, `bidsNonEea`. Policy:
 *
 *   - `bidsRejected` — surface whenever populated, including 0. „0 отстранени“ is informative as
 *     the explicit „nobody was disqualified“ — it tells the reader the rejection field was
 *     reported, not that data is missing.
 *   - `bidsSme`, `bidsNonEea` — surface only when > 0. A bare „0 от МСП“ / „0 извън ЕИП“ reads as
 *     noise on the majority of contracts where the bidder pool happened not to include those
 *     categories; the headline number already carries the full count.
 *   - NULL on any field — the source never published it for this contract; always hide.
 *
 * Examples (real-data shapes):
 *   - received=25, rejected=24, sme=18, non_eea=NULL → „1 допусната · 24 отстранени · 18 от МСП“
 *   - received=67, rejected=0,  sme=0,  non_eea=NULL → „67 допуснати · 0 отстранени“
 *   - received=8,  rejected=2,  sme=0,  non_eea=NULL → „6 допуснати · 2 отстранени“
 *   - received=N,  rejected=NULL, sme=NULL, non_eea=NULL → null (caller falls back to the source note)
 */
function bidsBreakdown(c: ContractDetail): string | null {
  if (c.bidsReceived == null) return null;
  const parts: string[] = [];
  if (c.bidsRejected != null) {
    const admitted = Math.max(0, c.bidsReceived - c.bidsRejected);
    parts.push(`${count(admitted)} ${plural(admitted, 'допусната', 'допуснати')}`);
    parts.push(`${count(c.bidsRejected)} ${plural(c.bidsRejected, 'отстранена', 'отстранени')}`);
  }
  if (c.bidsSme != null && c.bidsSme > 0) parts.push(`${count(c.bidsSme)} от МСП`);
  if (c.bidsNonEea != null && c.bidsNonEea > 0) parts.push(`${count(c.bidsNonEea)} извън ЕИП`);
  return parts.length > 0 ? parts.join(' · ') : null;
}

/**
 * What the link to a party's contracts says about them. The totals count the contracts with a value, while
 * the list it opens also has the framework agreements and the contracts without one, so they are not called
 * „всички“. A zero here is a counted one; an unknown number is said to be unknown.
 */
function partyTotalsText(totals: PartyTotals | null): string {
  if (!totals) return 'броят и сумата временно не са налични';
  const n = totals.contracts;
  return `${count(n)} ${plural(n, 'договор', 'договора')} със стойност, ${money(totals.valueEur)}`;
}

/**
 * Annex „Основание“ cell. ЦАИС ЕОП ships the amendment clause as one run-on legal block (median
 * ~800 chars, up to ~6k) — too long for a table cell. Long texts collapse to a word-boundary
 * preview with a native <details> expander (works without JS) and open into clause paragraphs;
 * the wording itself is shown verbatim.
 */
function AnnexDescription({ text }: { text: string | null }) {
  if (!text) return <>—</>;
  if (!annexNeedsExpand(text)) return <>{annexPreview(text)}</>;
  return (
    <details className="annex-desc">
      <summary>
        <span className="annex-desc-preview">{annexPreview(text)} </span>
        <span className="annex-desc-toggle">покажи целия текст</span>
        <span className="annex-desc-collapse">свий</span>
      </summary>
      {annexParagraphs(text).map((p, i) => (
        <p key={i} className="annex-desc-para">
          {p}
        </p>
      ))}
    </details>
  );
}

export function meta({ data, params, matches }: Route.MetaArgs) {
  const c = data?.contract;
  const tags = seoMeta({
    matches,
    path: `/contracts/${contractSlug(contractIdFromSlug(params.id))}`,
    title: `${c?.subject ?? 'Договор'} — СИГМА`,
    description: c
      ? `Договор по УНП ${c.unp} между ${c.authority.name} и ${c.bidder.displayName}.`
      : '',
  });
  // GDPR/ЗЗЛД (#219 review): when the bidder is a sole-trader (ЕТ) / natural person, keep this contract
  // page — which carries the „Сигнали за риск“ box — out of search indexes, mirroring the noindex on
  // sole-trader company profiles (company.tsx) and their exclusion from the sitemap. The contract stays
  // fully public on the site; only search-engine amplification of a named individual + risk label is
  // avoided.
  if (c && isNaturalPersonProfileName(c.bidder.displayName, c.bidder.legalForm)) {
    tags.push({ name: 'robots', content: 'noindex' });
  }
  return tags;
}

export function headers({ loaderHeaders }: Route.HeadersArgs) {
  const headers = new Headers(loaderHeaders);
  headers.set('Cache-Control', publicCache(3600));
  return headers;
}

/** Null when the read fails for good: the contract is worth showing without these two numbers. */
async function readPartyTotals(db: D1Database, party: Parameters<typeof getPartyTotals>[1]) {
  try {
    return await withDbRetry(() => getPartyTotals(db, party));
  } catch (error) {
    console.error(
      '[contract] party totals read failed:',
      error instanceof Error ? error.message : error,
    );
    return null;
  }
}

export async function loader({ params, context }: Route.LoaderArgs) {
  if (!params.id?.trim()) throw new Response('Not Found', { status: 404 });
  const contract = await getContract(getDb(context.cloudflare.env), contractIdFromSlug(params.id));
  if (!contract) throw new Response('Not Found', { status: 404 });
  // A party without summed contracts has no row in the rollups, and neither has any party while they are
  // being rebuilt: only then its totals are counted live.
  const db = getDb(context.cloudflare.env);
  const { authority, bidder } = contract;
  const bidderId = bidderIdFromSlug(bidder.slug);
  const [authorityTotals, bidderTotals] = await Promise.all([
    authority.totalContracts > 0
      ? { contracts: authority.totalContracts, valueEur: authority.totalEur }
      : readPartyTotals(db, { authorityId: authorityIdFromSlug(authority.slug) }),
    bidder.totalContracts > 0
      ? { contracts: bidder.totalContracts, valueEur: bidder.totalEur }
      : bidderId
        ? readPartyTotals(db, { bidderId })
        : null,
  ]);
  // The worker keeps a page without them at the edge only briefly (workers/edge-entry.ts).
  if (!authorityTotals || !bidderTotals) context.markDegraded?.('party-totals');
  return data(
    { contract, partyTotals: { authority: authorityTotals, bidder: bidderTotals } },
    {
      headers: isNaturalPersonProfileName(contract.bidder.displayName, contract.bidder.legalForm)
        ? { 'X-Robots-Tag': 'noindex' }
        : {},
    },
  );
}

// Coarse cohort bands only (never a fake-precise "топ 4.7%") - @sigma/db cohortBand only claims a
// fine band when the cohort is large enough and its percentiles are distinct (see cohort.ts).
const COHORT_BAND_LABELS: Record<CohortBand, string> = {
  top1: 'в най-горния 1% по стойност',
  top5: 'в топ 5% по стойност',
  top10: 'в топ 10% по стойност',
  top25: 'в топ 25% по стойност',
  'above-median': 'над медианата',
  'at-median': 'около медианата',
  'below-median': 'под медианата',
  bottom25: 'сред най-ниските 25% по стойност',
};

export default function Contract({ loaderData }: Route.ComponentProps) {
  const { contract: c, partyTotals } = loaderData;
  const cohort = c.cohort;
  const v = c.value;
  // A populated but untrustworthy figure is the dangerous case: it renders exactly like a real one.
  // `unverifiedValueNote` turns the DTO's verdict into copy that names the specific problem and puts
  // it on the source, where it belongs.
  const valueNote = unverifiedValueNote(v);
  const signingUnverified = valueNote != null && valueNote.scope !== 'current';
  const currentUnverified = valueNote != null && valueNote.scope !== 'signing';
  const crumbId = c.unp || c.contractNumber || c.id;
  // Direct links to the day's raw ЦАИС ЕОП open-data files (storage.eop.bg) this record was
  // published in — empty when there's no usable publication date.
  const sourceFiles = eopSourceFiles(c.publishedAt);
  // Procurement subjects range from a few words to 200+ chars. Step the editorial h1 down by length
  // so long titles don't tower; the longest tier (`t-sm`) also line-clamps. Nothing is lost — the
  // full subject is always shown below in „Подробности → Предмет“.
  const titleClass = c.subject.length > 140 ? 't-sm' : c.subject.length > 70 ? 't-md' : undefined;
  const betweenParties = `/contracts?authority=${c.authority.slug}&bidder=${c.bidder.slug}`;

  return (
    <>
      <Breadcrumbs
        items={[
          { label: 'Начало', to: '/' },
          { label: 'Договори', to: '/contracts' },
          { label: crumbId },
        ]}
      />
      <main id="main">
        <PageHeader
          kicker={
            <>
              <Abbr>УНП</Abbr> {c.unp}
              {c.contractNumber && <> · Договор № {c.contractNumber}</>}
              {c.lotLabel && <> · обособена позиция {c.lotLabel}</>}
            </>
          }
          title={c.subject}
          titleClassName={titleClass}
          lede={
            <>
              {c.signedAt ? `Сключен на ${longDate(c.signedAt)} ` : ''}между{' '}
              <Link to={`/authorities/${c.authority.slug}`}>{c.authority.name}</Link> и{' '}
              <Link to={`/companies/${c.bidder.slug}`}>{c.bidder.displayName}</Link>.
            </>
          }
        >
          {c.eopTenderId && (
            // Deep-link to the procedure's page on the public ЦАИС ЕОП portal, where the official
            // documents are published and downloadable. The portal keys this page on the numeric EOP
            // tenderId (preserved on the parent tender as `eop_tender_id`), NOT the noticeId/document
            // number. The portal is a client-rendered SPA, so this is a clickable deep link, not a
            // scrapeable file list.
            <NewTabLink
              className="source-cta"
              href={`https://app.eop.bg/today/${c.eopTenderId}`}
              rel="noopener"
            >
              <svg
                width="16"
                height="16"
                viewBox="0 0 16 16"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.4"
                aria-hidden="true"
              >
                <path d="M3.5 1.75H9l3.5 3.5v9h-9z" />
                <path d="M9 1.75V5.25h3.5" />
              </svg>
              Виж документите в ЦАИС ЕОП
              <span className="cta-ext" aria-hidden="true">
                ↗
              </span>
            </NewTabLink>
          )}
        </PageHeader>

        <RiskIndicators contract={c} />

        <Section
          id="values"
          title="Стойности във времето"
          hint="Договорът минава през няколко стойности: прогнозна (на възложителя), цена при подписване и текуща. Всички в евро. „Стойност“ в списъците по подразбиране е текущата (изчистена) стойност."
        >
          <div className="value-history">
            <div className="vh">
              <div className="step">Прогнозна {c.lots ? '(позицията)' : ''}</div>
              <strong className="num">
                {v.estimatedEur != null ? money(v.estimatedEur) : '—'}
              </strong>
              {c.lots?.numLots && v.procedureEstimatedEur != null ? (
                <div className="sub">цялата преписка: {money(v.procedureEstimatedEur)}</div>
              ) : null}
            </div>
            <div className="vh">
              <div className="step">При сключване</div>
              <strong className={`num${signingUnverified ? ' num-unverified' : ''}`}>
                {v.signingEur != null ? money(v.signingEur) : '—'}
              </strong>
              {signingUnverified && <div className="value-badge">{valueNote!.badge}</div>}
            </div>
            <div className="vh now">
              <div className="step">Текуща стойност</div>
              <strong className={`num${currentUnverified ? ' num-unverified' : ''}`}>
                {v.currentEur != null ? money(v.currentEur) : '—'}
              </strong>
              {currentUnverified && <div className="value-badge">{valueNote!.badge}</div>}
              {v.deltaPct != null && (
                <div className="delta">{signedPct(v.deltaPct)} спрямо сключване</div>
              )}
            </div>
          </div>
          {valueNote && (
            <div className="value-alert">
              <h3 className="value-alert-title">
                <svg
                  width="16"
                  height="16"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2.5"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                >
                  <path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z" />
                  <path d="M12 9v4" />
                  <path d="M12 17h.01" />
                </svg>
                {valueNote.title}
              </h3>
              <p>{valueNote.headline}</p>
              <p className="value-alert-source">
                {valueNote.detail} Виж <Link to="/methodology#flagged">методология</Link>.
              </p>
            </div>
          )}
          {c.frameworkAgreement && (
            <p className="small">
              <Chip>рамково споразумение (таван)</Chip> Стойността е най-многото, което
              възложителите могат да поръчат по това рамково споразумение, а не изразходвана сума.
              Не влиза в сумите и класациите на СИГМА; броят се поръчките по него, всяка като
              отделен договор.
            </p>
          )}
          {c.frameworkAwards != null && !c.frameworkAgreement && (
            <p className="small muted">
              Рамково споразумение / ДСП — едно от {count(c.frameworkAwards)} възлагания по тази
              процедура. Прогнозната стойност е за цялата процедура, а не за отделното възлагане.
            </p>
          )}
        </Section>

        {c.amendments.length > 0 && (
          <Section
            id="amendments"
            title="История на измененията"
            hint="Публикуваните анекси към договора, в хронологичен ред — как се е променяла стойността и на какво основание. Всички суми в евро."
          >
            <div className="table-wrap tbl-prose">
              <table className="lot-table">
                <caption className="sr-only">Анекси към договора в хронологичен ред</caption>
                <thead>
                  <tr>
                    <th scope="col">Дата</th>
                    <th scope="col" className="num">
                      Стойност след (€)
                    </th>
                    <th scope="col" className="num">
                      Промяна (€)
                    </th>
                    <th scope="col">Основание</th>
                  </tr>
                </thead>
                <tbody>
                  {c.amendments.map((a, i) => (
                    <tr key={`${a.documentNumber ?? 'amd'}-${i}`}>
                      <td data-label="Дата">{a.date ? longDate(a.date) : '—'}</td>
                      {/* #305 residual: an uncorrectable double-count — the source's value_after is the
                          untrusted doubled figure, so show „—“ and mark the row rather than a number we
                          can't stand behind. A `restated` row is the opposite: СИГМА corrected the doubled
                          total from the основание text, so we show the corrected number and flag that we
                          rewrote it. */}
                      <td className="money" data-label="Стойност след (€)">
                        {a.suspect ? (
                          <>
                            — <Chip>непотвърден тотал</Chip>
                          </>
                        ) : a.valueAfterEur != null ? (
                          <>
                            {moneyBare(a.valueAfterEur)}
                            {a.restated && (
                              <>
                                {' '}
                                <Chip>коригиран тотал</Chip>
                              </>
                            )}
                          </>
                        ) : (
                          '—'
                        )}
                      </td>
                      <td className="money" data-label="Промяна (€)">
                        {!a.suspect && a.deltaEur != null ? signedMoney(a.deltaEur) : '—'}
                      </td>
                      <td className="annex-desc-cell" data-label="Основание">
                        <AnnexDescription text={a.description} />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <p className="small muted mt-8">
              {count(c.amendments.length)} {plural(c.amendments.length, 'анекс', 'анекса')} ·
              източник: ЦАИС ЕОП.
            </p>
            {v.suspect && (
              <p className="small muted">
                За този договор стойностите по анексите се показват както са в източника — СИГМА не
                ги потвърждава за тоталите (виж <Link to="/methodology">методология</Link>).
              </p>
            )}
          </Section>
        )}

        {c.lots && c.lots.rows.length > 0 && (
          <Section
            id="lots"
            title="Обособени позиции по преписката"
            hint={
              <>
                Преписка <span className="mono">{c.lots.unp}</span> е разделена на обособени
                позиции. Връзката договор↔лот е приблизителна — съпоставяме я по идентификатора на
                позицията (вж. <Link to="/methodology">методология</Link>).
              </>
            }
          >
            <div className="table-wrap tbl-cards">
              <table className="lot-table">
                <caption className="sr-only">Обособени позиции по преписката</caption>
                <thead>
                  <tr>
                    <th scope="col" className="col-w-60">
                      Лот
                    </th>
                    <th scope="col">Участък</th>
                    <th scope="col">Изпълнител</th>
                    <th scope="col" className="num">
                      Прогнозна (€)
                    </th>
                    <th scope="col" className="num">
                      При сключване (€)
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {c.lots.rows.map((l) => (
                    <tr
                      key={l.lotLabel}
                      className={l.isCurrent ? 'current' : undefined}
                      aria-current={l.isCurrent ? 'page' : undefined}
                    >
                      <td className="rank cell-rank" data-label="Лот">
                        {l.lotLabel}
                      </td>
                      <td className="cell-title" data-label="Участък">
                        {l.isCurrent ? (
                          <strong>{l.subject}</strong>
                        ) : l.contractId ? (
                          <Link className="card-link" to={`/contracts/${l.contractId}`}>
                            {l.subject}
                          </Link>
                        ) : (
                          l.subject
                        )}
                      </td>
                      <td data-label="Изпълнител">
                        {l.contractorSlug ? (
                          l.isCurrent ? (
                            <strong>{l.contractorName}</strong>
                          ) : (
                            <Link to={`/companies/${l.contractorSlug}`}>{l.contractorName}</Link>
                          )
                        ) : (
                          <span className="muted">няма сключен договор</span>
                        )}
                      </td>
                      <td className="money" data-label="Прогнозна (€)">
                        {l.estimatedEur != null ? moneyBare(l.estimatedEur) : '—'}
                      </td>
                      <td className="money" data-label="При сключване (€)">
                        {l.signingEur != null ? moneyBare(l.signingEur) : '—'}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {(c.lots.estimatedTotalEur || c.lots.signedTotalEur) && (
              <p className="small muted mt-8">
                {c.lots.estimatedTotalEur && (
                  <>
                    Прогнозна стойност на всички лотове:{' '}
                    <strong>{money(c.lots.estimatedTotalEur)}</strong>.{' '}
                  </>
                )}
                {c.lots.signedTotalEur && (
                  <>
                    Сключени договори: <strong>{money(c.lots.signedTotalEur)}</strong> при
                    подписване.
                  </>
                )}
              </p>
            )}
          </Section>
        )}

        <Section id="facts" title="Подробности">
          <FactsList
            rows={[
              c.contractNumber && {
                term: 'Номер на договор',
                value: c.contractNumber,
                sub: c.documentNumber ? `· документ № ${c.documentNumber}` : undefined,
              },
              { term: 'УНП на преписката', value: <span className="mono">{c.unp}</span> },
              c.lotLabel && { term: 'Обособена позиция', value: c.lotLabel },
              { term: 'Предмет', value: c.subject },
              c.contractKind && { term: 'Обект', value: c.contractKind },
              c.cpvCode && {
                term: 'CPV',
                value: (
                  <>
                    <span className="mono">{c.cpvCode}</span>
                    {c.cpvDescription ? ` ${c.cpvDescription}` : ''}
                  </>
                ),
                sub: 'вторичният CPV код не се публикува в източника',
              },
              c.sector && { term: 'Сектор', value: c.sector.short },
              { term: 'Процедура', value: c.procedureLabel },
              {
                term: 'Брой оферти',
                value:
                  c.bidsReceived != null ? (
                    count(c.bidsReceived)
                  ) : (
                    <span className="muted">не е посочен в данните</span>
                  ),
                // Break the gross count down by status/category — surfaces what „Брой оферти“ actually
                // means (it's the gross submitted count, including rejections — see docs/etl.md
                // and the staging columns at packages/db/migrations/0000_init.sql:363-365). Each clause
                // only appears when the source published a non-zero value, so contracts without any
                // rejection/SME data fall back to the original „самите оферти…“ footnote.
                sub: bidsBreakdown(c) ?? 'самите оферти и стойностите им ги няма в АОП',
              },
              {
                term: 'Финансиране от ЕС',
                value:
                  c.euFunded == null ? (
                    <span className="muted">няма данни</span>
                  ) : c.euFunded ? (
                    <Flag variant="soft">да</Flag>
                  ) : (
                    <Flag variant="soft">не</Flag>
                  ),
                sub: c.euProgramme ?? undefined,
              },
              {
                term: 'Подписан на',
                value: c.signedAt ? (
                  <>
                    {longDate(c.signedAt)}{' '}
                    {c.dateSuspect && (
                      <span className="suspect">
                        {isFutureDate(c.signedAt)
                          ? 'Възможна грешка в датата — тя е в бъдещето'
                          : 'Възможна грешка в датата — договорът е подписан след публикуване на обявлението'}
                      </span>
                    )}
                  </>
                ) : (
                  <span className="muted">липсва</span>
                ),
              },
              {
                term: 'Публикуван в регистъра',
                value: c.publishedAt ? (
                  longDate(c.publishedAt)
                ) : (
                  <span className="muted">липсва</span>
                ),
              },
              {
                term: 'Срок за изпълнение',
                value:
                  c.durationDays != null ? (
                    `${count(c.durationDays)} ${plural(c.durationDays, 'ден', 'дни')}`
                  ) : (
                    <span className="muted">липсва за този запис</span>
                  ),
              },
              {
                term: 'Начална дата',
                value: c.startDate ? longDate(c.startDate) : <span className="muted">липсва</span>,
              },
              {
                term: 'Очакван край',
                value: c.endDate ? longDate(c.endDate) : <span className="muted">липсва</span>,
              },
            ]}
          />
        </Section>

        <Section id="who" title="Възложител и изпълнител">
          <div className="two-col">
            <div>
              <h3>Възложител</h3>
              <p className="figure-amount">
                <Link to={`/authorities/${c.authority.slug}`}>{c.authority.name}</Link>
              </p>
              {c.authority.orderingUnit && (
                <p className="small muted figure-sub">
                  Възложител по документа: {c.authority.orderingUnit}
                </p>
              )}
              <p className="small muted figure-sub">
                {c.authority.typeLabel && <Chip>{c.authority.typeLabel}</Chip>}
                {c.authority.settlement && <> {c.authority.settlement}</>}
              </p>
              <ul className="linklist">
                <li>
                  <Link to={`/contracts?authority=${c.authority.slug}`}>
                    → Всички договори на институцията ({partyTotalsText(partyTotals.authority)})
                  </Link>
                </li>
                <li>
                  <Link to={betweenParties}>
                    → Договори между тази институция и този изпълнител
                  </Link>
                </li>
              </ul>
            </div>
            <div>
              <h3>Изпълнител</h3>
              <p className="figure-amount">
                <Link to={`/companies/${c.bidder.slug}`}>{c.bidder.displayName}</Link>
              </p>
              <p className="small muted figure-sub">
                {c.bidder.eik ? (
                  <>
                    ЕИК <span className="mono">{c.bidder.eik}</span>
                    <ExternalEikLink eik={c.bidder.eik} />
                  </>
                ) : (
                  'непотвърден ЕИК'
                )}
                {c.bidder.settlement && <> · {c.bidder.settlement}</>}
                {c.bidder.kind === 'consortium' && (
                  <>
                    {' '}
                    · <Chip>обединение</Chip>
                  </>
                )}
                {c.bidder.kind === 'framework_parties' && (
                  <>
                    {' '}
                    · <Chip>страни по рамково споразумение</Chip>
                  </>
                )}
                {c.bidder.sector && (
                  <>
                    {' '}
                    · <Chip>{c.bidder.sector.short}</Chip>
                  </>
                )}
              </p>
              <ul className="linklist">
                <li>
                  <Link to={`/contracts?bidder=${c.bidder.slug}`}>
                    → Всички договори на изпълнителя ({partyTotalsText(partyTotals.bidder)})
                  </Link>
                </li>
                <li>
                  <Link to={betweenParties}>
                    → Договори между този изпълнител и тази институция
                  </Link>
                </li>
              </ul>
              {c.subcontractor && (
                <p className="small muted figure-note">
                  Подизпълнител: <strong>{c.subcontractor.name}</strong>
                  {c.subcontractor.eik && (
                    <>
                      {' '}
                      · ЕИК <span className="mono">{c.subcontractor.eik}</span>
                      {/^\d{9}(\d{4})?$/.test(c.subcontractor.eik) && (
                        <ExternalEikLink eik={c.subcontractor.eik} />
                      )}
                    </>
                  )}
                  {c.subcontractor.valueEur != null && <> · {money(c.subcontractor.valueEur)}</>}
                </p>
              )}
            </div>
          </div>
        </Section>

        {cohort && (
          <Section
            id="similar"
            title="Подобни договори"
            hint="Стойността спрямо всички договори с чиста стойност в същия CPV сектор в базата."
          >
            <p>
              <strong>{money(cohort.amountEur)}</strong> е{' '}
              <strong>{COHORT_BAND_LABELS[cohort.band]}</strong> сред{' '}
              {count(cohort.stats.pricedContracts)}{' '}
              {plural(cohort.stats.pricedContracts, 'договор', 'договора')} в сектор „
              {c.sector?.short ?? `CPV ${cohort.stats.division}`}“ (CPV {cohort.stats.division}).
              Медианата за сектора е <strong>{money(cohort.stats.medianEur)}</strong>.
            </p>
            <p className="small muted">
              Приблизителна позиция по предизчислени персентили на сектора, включващи и самия този
              договор. Сравнението дава контекст на мащаба и не е оценка за нередност — голяма
              поръчка може да е напълно обоснована. Използва различен метод от отчета за аномалии,
              затова числата може леко да се разминават.
            </p>
            <p className="small muted">
              <Link to={`/contracts?sector=${cohort.stats.division}&sort=value-desc`}>
                Виж договорите в сектора →
              </Link>
            </p>
          </Section>
        )}

        <Section id="provenance" title="Произход на данните">
          <p>
            Този запис е сглобен от публикуваните в АОП / ЦАИС ЕОП данни за преписката и
            нормализиран от СИГМА. Имената на институцията и компанията са в стандартизиран вид; ЕИК
            и УНП се запазват буквално.
          </p>
          <ul className="linklist">
            <li>
              {/* Plain <a>, not React Router <Link>. The .json endpoint is a resource route
                  (returns application/json, no HTML), so client-side navigation can't render it —
                  React Router would treat the JSON as a route module and crash. target=_blank
                  opens the raw record in a new tab so the visitor doesn't lose the contract page.
                  `c.id` is already the percent-encoded slug (contractSlug output), so the href is
                  path-safe as-is — do not re-encode. The sub-line shows the same encoded path
                  verbatim so copying the visible text yields a working URL — a decoded literal „/“
                  would 404, the exact bug this PR fixes (review #221). */}
              <NewTabLink href={`/contracts/${c.id}.json`} rel="noopener">
                JSON запис в СИГМА
              </NewTabLink>
              <span className="sub">машиночетим, всички полета — /contracts/{c.id}.json</span>
            </li>
          </ul>

          {sourceFiles.length > 0 && (
            <>
              <p className="small muted figure-sub">
                Първични данни от ЦАИС ЕОП (отворени данни) за деня на публикуване (
                {longDate(c.publishedAt!)}). Свалят се директно от storage.eop.bg, без копие в
                СИГМА; всеки файл съдържа пълните данни за деня. Записът за този договор е във файла
                „Договори“.
              </p>
              <ul className="linklist">
                {sourceFiles.map((f) => (
                  <li key={f.url}>
                    {/* Plain <a> to the public MinIO object — external host, opens in a new tab.
                        download is a hint only (ignored cross-origin), so large files open in-tab. */}
                    <NewTabLink href={f.url} rel="noopener" download>
                      {f.label} — storage.eop.bg
                    </NewTabLink>
                    <span className="sub">пълни данни за деня (JSON)</span>
                  </li>
                ))}
              </ul>
            </>
          )}
        </Section>
      </main>
    </>
  );
}
