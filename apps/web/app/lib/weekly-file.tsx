import { renderToStaticMarkup } from 'react-dom/server';
import { StaticRouter } from 'react-router';
import type { WeeklyReport as Report } from '@sigma/db';
import { WeeklyReport, weekName } from '../components/WeeklyReport';

/** The weekly report as one HTML file that needs nothing else (scripts/weekly-report.mjs): the component of
 *  /weeks/:iso with the styles inside and its links leading to `site`. */
export function weeklyFile(report: Report, { css, site }: { css: string; site: string }): string {
  const html = renderToStaticMarkup(
    <html lang="bg">
      <head>
        <meta charSet="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <meta name="robots" content="noindex" />
        <title>{`${weekName(report.week)} — седмичен отчет — СИГМА`}</title>
        <style dangerouslySetInnerHTML={{ __html: css }} />
      </head>
      <body>
        <main id="main">
          <StaticRouter location="/">
            <WeeklyReport report={report} />
          </StaticRouter>
          <p className="small muted">
            Източник: АОП / ЦАИС ЕОП — отворени данни (storage.eop.bg), CC BY 4.0. Изготвено от
            СИГМА.
          </p>
        </main>
      </body>
    </html>,
  );
  // In text and in attribute values React writes a quote as &quot;, so this is only ever a link.
  return `<!DOCTYPE html>\n${html.replaceAll(' href="/', ` href="${site}/`)}\n`;
}
