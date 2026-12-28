import { data, Link, useLocation } from 'react-router';
import {
  count,
  date,
  isNaturalPersonProfileName,
  money,
  moneyBare,
  pct,
  periodRange,
  plural,
} from '@sigma/shared';
import {
  authoritySlug,
  bidderIdFromSlug,
  getCompany,
  getCompanyDeclarants,
  getParticipantContracts,
  contractSlug,
  getCompanyPeople,
  getCompanyTies,
  getRegistryCompany,
  getSpendingTrend,
  getDb,
  type ParticipantContract,
  type ParticipantContracts,
} from '@sigma/db';
import type { Route } from './+types/company';
import { Breadcrumbs } from '../components/Breadcrumbs';
import { PageHeader } from '../components/PageHeader';
import { FactsList } from '../components/FactsList';
import { StackedBar } from '../components/StackedBar';
import { DataTable } from '../components/DataTable';
import { TrendBlock } from '../components/TrendBlock';
import { hasMoneyTies, withCenterValue } from '../lib/tie-layout';
import { layoutTies } from '../lib/tie-layout.server';
import { TieGraph, tieDescription } from '../components/TieGraph';
import { ContractMiniTable } from '../components/ContractMiniTable';
import { Pagination } from '../components/Pagination';
import { CompanyRolesTables, RegistrySource } from '../components/RegistryRoles';
import { ShareBar, Chip, OwnershipChip, Section, RegistryCta } from '../components/ui';
import { publicCache } from '../lib/cache';
import {
  contractCountNote,
  euShareNote,
  frameworkFact,
  listedContractsText,
  outdatedNote,
  REFRESHING,
} from '../lib/contract-counts';
import { declarantsChip } from '../lib/conflicts';
import { FRAMEWORK_HINT, REPLACED_BADGE, UNVERIFIED_HINT } from '../lib/contractValue';
import { coverageRange, getCoverageMeta } from '../lib/coverage';
import { tieColumns, tieRows } from '../lib/entity-tables';
import { withDbRetry } from '../lib/retry';
import { seoMeta } from '../lib/meta';
import { CompanyDeclarants } from '../components/CompanyDeclarants';

export function meta({ data, params, matches }: Route.MetaArgs) {
  const registry = data && 'registry' in data ? data.registry : null;
  const company = data && 'company' in data ? data.company : null;
  const name = registry?.name ?? company?.displayName ?? 'Компания';
  const range = coverageRange(data?.coverage.coverageEndYear);
  const metaTags = seoMeta({
    matches,
    path: `/companies/${params.eik}`,
    title: `${name} — СИГМА`,
    description: registry
      ? `${name} по Търговския регистър: управление и собственост.`
      : `Профил на ${name} в обществените поръчки ${range}.`,
  });
  if (
    (company && isNaturalPersonProfileName(company.displayName, company.legalForm)) ||
    (registry && isNaturalPersonProfileName(registry.name, registry.legalForm))
  ) {
    metaTags.push({ name: 'robots', content: 'noindex' });
  }
  return metaTags;
}

export function headers({ loaderHeaders }: Route.HeadersArgs) {
  const headers = new Headers(loaderHeaders);
  headers.set('Cache-Control', publicCache(3600));
  return headers;
}

const IN_NO_GROUP: ParticipantContracts = {
  items: [],
  joint: 0,
  agreements: 0,
  page: 1,
  pageCount: 1,
  pageSize: 0,
};

/** Null when the read fails for good: the profile is worth showing without this one list. */
async function readJointContracts(db: D1Database, id: string, page: number) {
  try {
    return await withDbRetry(() => getParticipantContracts(db, id, page));
  } catch (error) {
    console.error(
      '[company] joint contracts read failed:',
      error instanceof Error ? error.message : error,
    );
    return null;
  }
}

export async function loader({ params, request, context }: Route.LoaderArgs) {
  if (!params.eik?.trim()) throw new Response('Not Found', { status: 404 });
  const id = bidderIdFromSlug(params.eik);
  if (!id) throw new Response('Not Found', { status: 404 });
  const db = getDb(context.cloudflare.env);
  const sp = new URL(request.url).searchParams;
  const asked = Number(sp.get('page') || 1);
  const page = Number.isSafeInteger(asked) && asked > 0 ? asked : 1;
  return withDbRetry(async () => {
    const companyRead = getCompany(db, id);
    const [company, coverage, trend, ties, people, jointContracts] = await Promise.all([
      companyRead,
      getCoverageMeta(db),
      getSpendingTrend(db, { bidderId: id, granularity: 'year' }, { includeSectors: false }),
      getCompanyTies(db, id, { includeFunders: true }),
      getCompanyPeople(db, id),
      // Only a company can be named in a group. Chained to its record, so nothing else waits for this read.
      companyRead.then((c) =>
        c?.kind === 'company' ? readJointContracts(db, id, page) : IN_NO_GROUP,
      ),
    ]);
    if (!company) {
      // No procurement record: the register's partida alone, when the site has read it.
      const registry = await getRegistryCompany(db, id);
      if (!registry) throw new Response('Not Found', { status: 404 });
      return data(
        {
          registry,
          coverage,
          ties,
          people,
          // Nothing won is known of it, and the page says so.
          tieLayout: layoutTies(withCenterValue(ties, 0)),
        },
        {
          headers: isNaturalPersonProfileName(registry.name, registry.legalForm)
            ? { 'X-Robots-Tag': 'noindex' }
            : {},
        },
      );
    }
    // The worker keeps a page without them at the edge only briefly (workers/edge-entry.ts).
    if (!jointContracts) context.markDegraded?.('joint-contracts');
    const declarants =
      company.eik && ties.center?.conflictsHref ? await getCompanyDeclarants(db, company.eik) : [];
    return data(
      {
        company,
        coverage,
        trend,
        ties,
        people,
        declarants,
        jointContracts,
        tieLayout: layoutTies(withCenterValue(ties, company.wonEur)),
      },
      {
        headers: isNaturalPersonProfileName(company.displayName, company.legalForm)
          ? { 'X-Robots-Tag': 'noindex' }
          : {},
      },
    );
  });
}

function RegistryCompany({
  loaderData,
}: {
  loaderData: Extract<Route.ComponentProps['loaderData'], { registry: unknown }>;
}) {
  const { registry: r, people, ties, tieLayout } = loaderData;
  const range = coverageRange(loaderData.coverage.coverageEndYear);
  return (
    <>
      <Breadcrumbs
        items={[
          { label: 'Начало', to: '/' },
          { label: 'Компании', to: '/companies' },
          { label: r.name },
        ]}
      />
      <main id="main">
        <PageHeader
          kicker={
            <>
              Дружество · Търговски регистър
              {r.inLiquidation && (
                <>
                  {' '}
                  · <Chip>в ликвидация</Chip>
                </>
              )}
            </>
          }
          title={r.name}
          lede={`Няма договори по обществени поръчки в ЦАИС ЕОП за периода ${range}\u00a0г. Показваме дружеството така, както е вписано в Търговския регистър.`}
        >
          <RegistryCta eik={r.eik} />
        </PageHeader>
        <FactsList
          label="Данни от регистъра"
          rows={[
            { term: 'ЕИК', value: r.eik },
            r.seat && { term: 'Седалище', value: r.seat },
            r.inLiquidation && { term: 'Състояние', value: 'вписан ликвидатор' },
          ]}
        />
        {people.asOf && (
          <Section
            id="people"
            title="Управление и собственост"
            hint="Управители, представители, съдружници и членове на органите, както са вписани в Търговския регистър, с датата на всяко вписване."
          >
            <CompanyRolesTables roles={people.roles} />
            <RegistrySource asOf={people.asOf} eik={r.eik} />
          </Section>
        )}
        {tieLayout && ties.nodes.length > 1 && (
          <Section
            id="network"
            title="Връзки с дружества и лица"
            hint="Лицата, вписани в дружеството, и другите дружества, в които те имат роля по Търговския регистър."
          >
            <TieGraph layout={tieLayout} />
            <div className="tie-table">
              <DataTable
                columns={tieColumns}
                rows={tieRows(ties)}
                getKey={(e) => `${e.from}-${e.to}-${e.kind}`}
                caption="Връзки с дружества и лица"
              />
            </div>
          </Section>
        )}
      </main>
    </>
  );
}

/** The value with the marks and words the other contract lists use for it. */
function JointContractValue({ contract: c }: { contract: ParticipantContract }) {
  if (c.frameworkAgreement)
    return (
      <span className="muted" title={FRAMEWORK_HINT}>
        таван
        {c.frameworkCeilingEur != null && <> {money(c.frameworkCeilingEur)}</>}
        <span className="sr-only"> — {FRAMEWORK_HINT}</span>
      </span>
    );
  if (c.valueEur == null) return <span className="suspect">данните се проверяват</span>;
  if (c.valueUnverified)
    return (
      <span className="money-unverified" title={UNVERIFIED_HINT}>
        {money(c.valueEur)}
        <span className="money-unverified-mark" aria-hidden="true">
          {'\u26A0'}
        </span>
        <span className="sr-only"> — {UNVERIFIED_HINT}</span>
      </span>
    );
  return (
    <>
      {money(c.valueEur)}
      {c.valueReplaced && (
        <>
          <br />
          <span className="small muted">{REPLACED_BADGE}</span>
        </>
      )}
    </>
  );
}

const agreementsText = (n: number) =>
  `${count(n)} ${plural(n, 'рамково споразумение', 'рамкови споразумения')}`;
// Parties to a framework agreement do not perform it together, so without a joint contract neither the fact nor
// the section says „съвместно“.
const jointTitle = (joint: number) =>
  joint > 0 ? 'Съвместно изпълнение' : 'Страна по рамково споразумение';

/** Contracts of groups that name this company. Their amounts belong to the group and enter none of its sums. */
function JointContracts({ contracts }: { contracts: ParticipantContracts | null }) {
  const { pathname } = useLocation();
  if (!contracts)
    return (
      <Section id="joint-contracts" title={jointTitle(1)}>
        <p>Данните за съвместно изпълнение временно не са налични.</p>
      </Section>
    );
  const { items, joint, agreements, page, pageCount, pageSize } = contracts;
  if (items.length === 0) return null;
  const pageHref = (n: number) => `${pathname}?page=${n}#joint-contracts`;
  const first = (page - 1) * pageSize + 1;
  return (
    <Section
      id="joint-contracts"
      title={jointTitle(joint)}
      hint={
        joint > 0
          ? `Източникът посочва участник с това име заедно с други изпълнители; свързваме го по името. Стойностите са за целите договори; индивидуален дял от тях не е установен.${
              agreements > 0
                ? ' Рамковите споразумения са отбелязани и не влизат в броя на договорите.'
                : ''
            }`
          : 'Източникът посочва участник с това име заедно с други доставчици по рамково споразумение; свързваме го по името. Таванът не е изразходвана сума и не влиза в сумите.'
      }
    >
      {pageCount > 1 && (
        <p className="small muted">
          Показани са {count(first)}–{count(first + items.length - 1)} от{' '}
          {count(joint + agreements)}.
        </p>
      )}
      <DataTable
        caption={joint > 0 ? 'Договори за съвместно изпълнение' : 'Рамкови споразумения'}
        rows={items}
        getKey={(r) => r.id}
        columns={[
          {
            key: 'contract',
            header: 'Договор',
            isTitle: true,
            cell: (r) => (
              <>
                <Link to={`/contracts/${contractSlug(r.id)}`}>{r.subject}</Link>
                {r.frameworkAgreement && (
                  <>
                    <br />
                    <span className="small muted">рамково споразумение</span>
                  </>
                )}
              </>
            ),
          },
          { key: 'group', header: 'Посочени изпълнители', cell: (r) => r.groupName },
          {
            key: 'authority',
            header: 'Възложител',
            cell: (r) => (
              <Link to={`/authorities/${authoritySlug(r.authorityId)}`}>{r.authority}</Link>
            ),
          },
          { key: 'date', header: 'Сключен на', cell: (r) => date(r.signedAt) },
          {
            key: 'value',
            header: 'Стойност на договора',
            align: 'money',
            cell: (r) => <JointContractValue contract={r} />,
          },
        ]}
      />
      {pageCount > 1 && (
        <Pagination
          nav={{
            page,
            pageCount,
            prevHref: page > 1 ? pageHref(page - 1) : null,
            nextHref: page < pageCount ? pageHref(page + 1) : null,
          }}
          pageSize={pageSize}
          unit="записи"
        />
      )}
    </Section>
  );
}

export default function Company({ loaderData }: Route.ComponentProps) {
  if ('registry' in loaderData) return <RegistryCompany loaderData={loaderData} />;
  const c = loaderData.company;
  const { trend, ties, people, tieLayout, declarants, jointContracts } = loaderData;
  const range = coverageRange(loaderData.coverage.coverageEndYear);
  const frameworkParties = c.kind === 'framework_parties';
  const noEikCompany = !c.isConsortium && !frameworkParties && !c.hasEik;
  const subjectPhrase = frameworkParties
    ? 'тези доставчици'
    : c.isConsortium
      ? 'това обединение'
      : 'тази компания';
  const wonVerb = frameworkParties ? 'спечелили' : c.isConsortium ? 'спечелило' : 'спечелила';
  // The count is precomputed and the list is read live: while the data is being refreshed either can be empty alone.
  const hasContracts = c.contracts > 0 || c.listedContracts > 0;
  // Contracts with a value in the totals and none among the live rows the four sections below are made of.
  const emptied = c.contracts > 0 && c.topAuthorities.length === 0;
  const hasDeclarants = (declarants?.length ?? 0) > 0;
  return (
    <>
      <Breadcrumbs
        items={[
          { label: 'Начало', to: '/' },
          { label: 'Компании', to: '/companies' },
          { label: c.displayName },
        ]}
      />
      <main id="main">
        <PageHeader
          kicker={
            <>
              {frameworkParties
                ? 'Страни по рамково споразумение'
                : c.isConsortium
                  ? 'Група изпълнители'
                  : noEikCompany
                    ? 'Участник'
                    : 'Компания'}
              {noEikCompany && (
                <>
                  {' '}
                  · <Chip>без ЕИК</Chip>
                </>
              )}
              {c.ownershipKind && (
                <>
                  {' '}
                  · <OwnershipChip kind={c.ownershipKind} />
                </>
              )}
              {hasDeclarants && (
                <>
                  {' · '}
                  <a href="#declared-people">
                    <Chip tone="window" explain={false}>
                      {declarantsChip(declarants.map((l) => l.relation))}
                    </Chip>
                  </a>
                </>
              )}
              {c.sector && (
                <>
                  {' '}
                  · <Chip>{c.sector.short}</Chip>
                </>
              )}
            </>
          }
          title={c.displayName}
          lede={
            noEikCompany
              ? 'Участник, посочен по име в данните за обществени поръчки. Без публикуван идентификатор не установяваме правна форма или самоличност по сходство на името.'
              : `Колко публични средства е ${wonVerb} ${subjectPhrase} по обществени поръчки за периода ${range}\u00a0г.`
          }
        >
          {c.hasEik && c.eik && <RegistryCta eik={c.eik} />}
        </PageHeader>

        <FactsList
          label="Ключови показатели"
          rows={[
            c.hasEik && c.eik && { term: 'ЕИК', value: c.eik },
            c.contracts > 0 && {
              term: 'Общо спечелено',
              value: money(c.wonEur),
              sub: outdatedNote(c),
            },
            jointContracts &&
              jointContracts.items.length > 0 && {
                term: jointTitle(jointContracts.joint),
                value: (
                  <a href="#joint-contracts">
                    {jointContracts.joint > 0
                      ? `${count(jointContracts.joint)} ${plural(jointContracts.joint, 'договор', 'договора')}`
                      : agreementsText(jointContracts.agreements)}
                  </a>
                ),
                sub: [
                  'Свързваме по името на участника.',
                  c.contracts > 0
                    ? 'Отделно от общо спечеленото и броя договори.'
                    : hasContracts && 'Отделно от броя договори.',
                  jointContracts.joint > 0 &&
                    jointContracts.agreements > 0 &&
                    `В същия списък, но извън този брой: ${agreementsText(jointContracts.agreements)}.`,
                  jointContracts.joint > 0
                    ? 'Индивидуалният дял от стойността не е установен.'
                    : 'Таванът не е изразходвана сума и не влиза в сумите.',
                ]
                  .filter(Boolean)
                  .join(' '),
              },
            // Also with none summed: the contracts without a value are its contracts too.
            hasContracts && {
              term: 'Брой договори',
              value: count(c.contracts),
              sub: contractCountNote(c),
            },
            c.contracts > 0 && {
              term: 'Период',
              value: periodRange(c.periodFirst, c.periodLast),
              sub: outdatedNote(c),
            },
            c.contracts > 0 && {
              term: 'Възложители',
              value: count(c.authorities),
              sub: outdatedNote(c),
            },
            c.sector && {
              term: 'Основен сектор',
              value: `${c.sector.label} (CPV ${c.sector.code})`,
              sub: c.sectorSharePct != null ? `${pct(c.sectorSharePct)} от стойността` : undefined,
            },
            c.contracts > 0 && {
              term: 'Дял с финансиране от ЕС',
              value: pct(c.euSharePct),
              sub: euShareNote(c.euSharePct, c.wonEur) ?? outdatedNote(c),
            },
            c.avgBids != null && {
              term: 'Средно оферти на търг',
              value: c.avgBids.toString().replace('.', ','),
            },
            {
              term: 'Вид субект',
              value: frameworkParties
                ? 'страни по рамково споразумение'
                : c.isConsortium
                  ? 'група изпълнители'
                  : noEikCompany
                    ? 'участник без потвърден идентификатор'
                    : 'дружество',
              sub: frameworkParties
                ? 'доставчиците, с които е сключено споразумението; не са обединение'
                : c.isConsortium
                  ? 'съвместно посочени изпълнители в източника'
                  : noEikCompany
                    ? 'без ЕИК в източника'
                    : undefined,
            },
            c.settlement && { term: 'Седалище', value: c.settlement, sub: c.region ?? undefined },
            c.suspect > 0 && {
              term: 'Вероятно грешна или липсваща стойност',
              value: `${count(c.suspect)} ${plural(c.suspect, 'договор', 'договора')}`,
              sub: 'грешните са в сумите, както са подадени; липсващите не са',
            },
            c.frameworkAgreements > 0 && {
              term: 'Рамкови споразумения',
              ...frameworkFact(c),
            },
          ]}
        />

        <CompanyDeclarants links={declarants ?? []} />
        {/* With contracts of its own the company's own record comes first and this list, which can be long,
            follows it at the end of the page. */}
        {!hasContracts && <JointContracts contracts={jointContracts} />}

        {/* Consortium membership. Shown only when the source row gave us something to break out
            (a `;`-list or the rare free-text dump). Plain companies and one-name "ИНТЕРБОЛГАРСТРОЙ
            ДЗЗД"-style rows skip the section — the kind=обединение badge above already says it.
            Per-member ЕИК / profile link is deliberately NOT surfaced even though `eik` /
            `resolvedSlug` are carried on the type — we don't have the data in v1 (parked on the
            Trade Register backfill), and labelling every row „ЕИК неустановен" turned into UI
            noise rather than information. When `resolvedSlug` lands the name will silently become
            a <Link>; until then we just show the names. */}
        {(c.participants.length > 0 || c.membershipNote) && (
          <Section
            id="participants"
            title={
              c.participants.length > 0
                ? `Участници в обединението (${count(c.participants.length)})`
                : 'Описание на обединението'
            }
            hint={
              c.participants.length > 0
                ? 'Имената са от описанието на договора в АОП. Сумите се водят на ниво обединение; отделни профили на участниците ще се появят след свързване с Търговския регистър.'
                : 'Източникът дава свободен текст вместо подреден списък с участници. Запазваме описанието както е в обявата.'
            }
          >
            {c.participants.length > 0 ? (
              <ol className="participants-list">
                {c.participants.map((p, i) => (
                  <li key={`${p.name}-${i}`}>
                    {p.resolvedSlug ? (
                      // Already linked to a real company profile (post-TR resolution).
                      <Link to={`/companies/${p.resolvedSlug}`}>{p.name}</Link>
                    ) : (
                      p.name
                    )}
                  </li>
                ))}
              </ol>
            ) : (
              <blockquote className="empty-quote">{c.membershipNote}</blockquote>
            )}
          </Section>
        )}

        {c.contracts > 0 && (
          <>
            <Section
              id="trend"
              title="Тренд"
              hint={`Спечеленото от ${c.displayName} във времето. Договорите без валидна дата не влизат в графиката.`}
            >
              {emptied ? (
                <p className="muted">{REFRESHING}</p>
              ) : (
                <TrendBlock
                  points={trend.points}
                  years={trend.years}
                  granularity={trend.granularity}
                  caption="Спечелено по години"
                  omitted={{
                    contracts: trend.coverage.omitted,
                    valueEur: trend.coverage.omittedEur,
                  }}
                  split
                />
              )}
            </Section>

            <div className="two-col">
              <Section
                id="how-win"
                title="Как печели"
                hint="Видът процедури, по които компанията е печелила договорите."
              >
                {emptied ? (
                  <p className="muted">{REFRESHING}</p>
                ) : (
                  <StackedBar slices={c.procedureMix.filter((s) => s.sharePct >= 0.0005)} />
                )}
              </Section>

              <Section
                id="bids"
                title="Брой оферти по спечелените договори"
                hint="Колко оферти е имало по спечелените от компанията договори (там, където данните го показват)."
              >
                {emptied ? (
                  <p className="muted">{REFRESHING}</p>
                ) : (
                  <table>
                    <caption className="sr-only">Брой оферти по спечелените договори</caption>
                    <thead className="sr-only">
                      <tr>
                        <th scope="col">Брой оферти</th>
                        <th scope="col">Брой договори</th>
                      </tr>
                    </thead>
                    <tbody>
                      <tr>
                        <td>1 оферта</td>
                        <td className="money">
                          {count(c.bids.one)} {plural(c.bids.one, 'договор', 'договора')}
                        </td>
                      </tr>
                      <tr>
                        <td>2 оферти</td>
                        <td className="money">
                          {count(c.bids.two)} {plural(c.bids.two, 'договор', 'договора')}
                        </td>
                      </tr>
                      <tr>
                        <td>3 оферти</td>
                        <td className="money">
                          {count(c.bids.three)} {plural(c.bids.three, 'договор', 'договора')}
                        </td>
                      </tr>
                      <tr>
                        <td>4 и повече оферти</td>
                        <td className="money">
                          {count(c.bids.fourPlus)} {plural(c.bids.fourPlus, 'договор', 'договора')}
                        </td>
                      </tr>
                      {c.bids.unknown > 0 && (
                        <tr>
                          <td className="muted">няма данни</td>
                          <td className="money muted">
                            {count(c.bids.unknown)} {plural(c.bids.unknown, 'договор', 'договора')}
                          </td>
                        </tr>
                      )}
                    </tbody>
                  </table>
                )}
              </Section>
            </div>

            <Section
              id="from"
              title="Откъде печели"
              hint={`Институции, подредени по стойността на договорите им с ${c.displayName.replace(/\.$/, '')} — стойности на договорите, а не извършени плащания.`}
            >
              {emptied ? (
                <p className="muted">{REFRESHING}</p>
              ) : (
                <div className="table-wrap tbl-cards">
                  <table>
                    <caption className="sr-only">
                      Институции възложители, подредени по стойността на договорите им с компанията
                    </caption>
                    <thead>
                      <tr>
                        <th scope="col">#</th>
                        <th scope="col">Институция</th>
                        <th scope="col" className="num">
                          Стойност на договорите (€)
                        </th>
                        <th scope="col" className="num">
                          Договори
                        </th>
                        <th scope="col">Дял от спечеленото</th>
                      </tr>
                    </thead>
                    <tbody>
                      {c.topAuthorities.map((a, i) => (
                        <tr key={a.slug}>
                          <td className="rank cell-rank" data-label="#">
                            {i + 1}
                          </td>
                          <td className="cell-title" data-label="Институция">
                            <Link to={`/authorities/${a.slug}`}>{a.name}</Link>
                          </td>
                          <td className="money" data-label="Стойност (€)">
                            {moneyBare(a.paidEur)}
                          </td>
                          <td className="money" data-label="Договори">
                            {count(a.contracts)}
                          </td>
                          <td data-label="Дял">
                            <ShareBar ratio={a.sharePct} />
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
              {c.moreAuthorities > 0 && (
                <p className="small muted mt-s3">
                  <Link to={`/contracts?bidder=${c.slug}`}>
                    … още {count(c.moreAuthorities)}{' '}
                    {plural(c.moreAuthorities, 'институция', 'институции')} — виж всички договори →
                  </Link>
                </p>
              )}
            </Section>
          </>
        )}

        {people.asOf && (
          <Section
            id="people"
            title="Управление и собственост"
            hint="Управители, представители, съдружници и членове на органите, както са вписани в Търговския регистър, с датата на всяко вписване."
          >
            <CompanyRolesTables roles={people.roles} />
            <RegistrySource asOf={people.asOf} eik={c.eik} />
          </Section>
        )}

        <Section
          id="network"
          title="Връзки с дружества и лица"
          hint={
            <span>
              С кои дружества и лица {subjectPhrase} има връзки: съвместно изпълнение на договор,
              възлагане на подизпълнител, деклариран интерес на едно и също длъжностно лице, или
              роля по Търговския регистър — управители, съдружници, членове на органите — и другите
              дружества, в които те имат роля. Показани са и институциите, от които идват парите.{' '}
              {/* The flows are of contracts with a value: without one the network has no such centre (404). The
                  count can be of an older state than the flows drawn below, so both have to say so. */}
              {(c.contracts > 0 || hasMoneyTies(ties)) && (
                <Link to={`/network?center=c:${c.slug}`}>Виж паричната мрежа →</Link>
              )}
            </span>
          }
        >
          {tieLayout ? (
            <>
              <TieGraph layout={tieLayout} />
              {/* The graph's content as a table — the same links and the same sentences, for a screen
                  reader and, on a phone where the graph is hidden, for the eye. */}
              <div className="tie-table">
                <DataTable
                  columns={tieColumns}
                  rows={tieRows(ties)}
                  getKey={(r) => `${r.from}-${r.to}-${r.kind}`}
                  caption="Връзки с дружества и лица"
                />
              </div>
              {ties.omitted > 0 && (
                <p className="small muted mt-s3 diagram-only">
                  Показани са най-силните {count(ties.nodes.length - 1)}; още {count(ties.omitted)}{' '}
                  са извън схемата.
                </p>
              )}
            </>
          ) : (
            <p className="muted">
              Не намираме връзки — нито общо обединение, нито подизпълнителство, нито деклариран
              интерес на длъжностно лице, нито общи лица по Търговския регистър.
            </p>
          )}
        </Section>

        {hasContracts && (
          <Section
            id="latest"
            title="Договори"
            hint={
              <span>
                {Math.min(Math.max(c.recentContracts.length, c.topContracts.length), 7)} от{' '}
                {listedContractsText(c)}
                {c.listedContracts > 0 &&
                  ' — превключи между най-новите и най-големите по стойност'}
                .
              </span>
            }
          >
            {c.listedContracts === 0 ? (
              <p className="muted">{REFRESHING}</p>
            ) : (
              <div className="tabset" role="radiogroup" aria-label="Подреждане на договорите">
                <input
                  type="radio"
                  name="company-contracts"
                  id="company-recent"
                  className="tab-input"
                  defaultChecked
                />
                <input
                  type="radio"
                  name="company-contracts"
                  id="company-top"
                  className="tab-input"
                />
                <div className="tab-labels">
                  <label id="tab-company-recent" htmlFor="company-recent">
                    Най-нови
                  </label>
                  <label id="tab-company-top" htmlFor="company-top">
                    Най-големи по стойност
                  </label>
                </div>
                <div
                  className="tab-panel"
                  data-tab="recent"
                  role="group"
                  aria-labelledby="tab-company-recent"
                >
                  <ContractMiniTable items={c.recentContracts} counterparty="authority" />
                </div>
                <div
                  className="tab-panel"
                  data-tab="top"
                  role="group"
                  aria-labelledby="tab-company-top"
                >
                  <ContractMiniTable items={c.topContracts} counterparty="authority" />
                </div>
              </div>
            )}
            <p className="small muted mt-8">
              <Link to={`/contracts?bidder=${c.slug}`}>
                Виж всички / филтрирай / свали като CSV →
              </Link>
            </p>
          </Section>
        )}

        {hasContracts && <JointContracts contracts={jointContracts} />}
      </main>
    </>
  );
}
