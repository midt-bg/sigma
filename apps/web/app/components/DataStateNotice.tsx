import type { ReactNode } from 'react';
import { Link } from 'react-router';
import type { DataState } from '../lib/data-state';

const MISSING_TOTALS: Record<string, ReactNode> = {
  home: 'Обобщените числа и класациите липсват или се обновяват в момента.',
  companies: 'Обобщението по компании липсва или се обновява в момента.',
  authorities: 'Обобщението по институции липсва или се обновява в момента.',
  contracts:
    'Броят на договорите по процедура липсва или се обновява в момента. Списъкът с договори не зависи от него.',
  weeks: 'Датата, на която данните са обновени, липсва или се обновява в момента.',
};

/** Says why something is missing from the page. Nothing else on the page gives way to it. */
export function DataStateNotice({
  state,
  page,
  withoutSearch,
}: {
  state: DataState;
  page: 'home' | 'companies' | 'authorities' | 'contracts' | 'weeks';
  /** The same list without its search. */
  withoutSearch?: string;
}) {
  if (state === 'ready') return null;
  return (
    <p className="callout warning" role="status">
      {state === 'empty' && 'Базата е празна: в нея още няма нито един договор.'}
      {state === 'totals-missing' && (
        <>
          {MISSING_TOTALS[page]}
          {page !== 'contracts' && (
            <>
              {' '}
              Самите договори са в базата: <Link to="/contracts">виж списъка с договори</Link>.
            </>
          )}
        </>
      )}
      {state === 'search-missing' && (
        <>
          Търсенето в списъка не работи в момента: данните за него липсват или се обновяват.{' '}
          {withoutSearch != null && <Link to={withoutSearch}>Виж списъка без търсене</Link>}
        </>
      )}
      {state === 'unavailable' &&
        'Не успяхме да проверим дали данните са налични. Липсващите числа не значат, че няма договори. Опитай отново след малко.'}
    </p>
  );
}
