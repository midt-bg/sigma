import { getDb, streamActiveTendersCsv, streamProcurementPlansCsv } from '@sigma/db';
import type { Route } from './+types/plans.csv';
import { withDataSource } from '../lib/dataSource';
import {
  parseActiveTendersFilters,
  parsePlansTab,
  parseProcurementPlansFilters,
} from '../lib/plans-filters';

// Resource route: UTF-8 BOM CSV export matching the exact filter state of /plans (both tabs).
export async function loader({ request, context }: Route.LoaderArgs) {
  const sp = new URL(request.url).searchParams;
  const tab = parsePlansTab(sp);
  const db = getDb(context.cloudflare.env);
  const response =
    tab === 'plans'
      ? streamProcurementPlansCsv(db, parseProcurementPlansFilters(sp))
      : streamActiveTendersCsv(db, parseActiveTendersFilters(sp));
  const served = withDataSource(response, true);
  served.headers.set('X-Robots-Tag', 'noindex');
  return served;
}
