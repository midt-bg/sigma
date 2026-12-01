import { Link } from 'react-router';
import type { AuthoritySectorContext } from '@sigma/db';
import { count, money, moneyBare, pct, plural } from '@sigma/shared';
import { TotalsStrip, type Total } from './TotalsStrip';
import { Abbr, Section } from './ui';
import { cpvDivisionLabel } from '../lib/plans-filters';

interface PlanSectorContextProps {
  context: AuthoritySectorContext;
  authoritySlug: string | null;
  authorityName: string;
}

export function PlanSectorContext({
  context,
  authoritySlug,
  authorityName,
}: PlanSectorContextProps) {
  const sectorLabel = cpvDivisionLabel(context.cpvDivision);
  const singleOfferShare =
    context.knownBidsCount > 0 ? context.singleOfferCount / context.knownBidsCount : null;

  const totals: Total[] = [
    { num: count(context.contractCount), label: 'Договори в сектора' },
    { num: money(context.totalValueEur), label: 'Обща стойност' },
    { num: money(context.avgValueEur), label: 'Среден договор' },
    { num: pct(singleOfferShare), label: 'С една оферта' },
  ];

  return (
    <Section
      id="sector-context"
      title={`Контекст от СИГМА: история в сектор CPV ${context.cpvDivision}${sectorLabel ? ` (${sectorLabel})` : ''}`}
      hint={`Исторически договори на ${authorityName} в същия CPV сектор с потвърдена стойност в СИГМА.`}
    >
      <TotalsStrip
        className="plans-totals"
        totals={totals}
        label={`Исторически показатели на ${authorityName} в сектор CPV ${context.cpvDivision}`}
      />
      {context.knownBidsCount > 0 && (
        <p className="plans-sync-note">
          С една оферта: {count(context.singleOfferCount)} от {count(context.knownBidsCount)}{' '}
          {plural(context.knownBidsCount, 'договор', 'договора')} с известен брой оферти.
        </p>
      )}

      {context.topContractors.length > 0 && (
        <>
          <h3 className="subhead">Водещи изпълнители в този сектор</h3>
          <div className="table-wrap tbl-cards plans-table">
            <table>
              <caption className="sr-only">
                Водещи изпълнители на {authorityName} в сектор CPV {context.cpvDivision}
              </caption>
              <thead>
                <tr>
                  <th scope="col">Изпълнител</th>
                  <th scope="col" className="num">
                    Договори
                  </th>
                  <th scope="col" className="num">
                    Обща стойност (€)
                  </th>
                </tr>
              </thead>
              <tbody>
                {context.topContractors.map((c) => (
                  <tr key={c.bidderId}>
                    <td className="cell-title" data-label="Изпълнител">
                      <Link className="card-link" to={`/companies/${c.slug}`}>
                        {c.name}
                      </Link>
                      {c.eik && (
                        <span className="plans-sub">
                          <Abbr>ЕИК</Abbr> {c.eik}
                        </span>
                      )}
                    </td>
                    <td className="money" data-label="Договори">
                      {count(c.contractCount)}
                    </td>
                    <td className="money" data-label="Обща стойност (€)">
                      {moneyBare(c.totalValueEur)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}

      {authoritySlug && (
        <p className="small muted plans-more-link">
          <Link to={`/contracts?authority=${authoritySlug}&sector=${context.cpvDivision}`}>
            Виж всички договори на възложителя в сектор CPV {context.cpvDivision} →
          </Link>
        </p>
      )}
    </Section>
  );
}
