import { REPORTS } from '../../lib/assistant-demo/reports';
import { Breadcrumbs } from '../Breadcrumbs';
import { PageHeader } from '../PageHeader';
import { Conversation, DemoBanner, DemoStyles, ReportView } from './Conversation';

export default function AssistantDemoPage() {
  return (
    <>
      <DemoStyles />
      <Breadcrumbs items={[{ label: 'Начало', to: '/' }, { label: 'Асистент (демо)' }]} />
      <main id="main" className="assistant-demo-page">
        <PageHeader
          kicker="Демо"
          title="Асистент"
          lede="Така би изглеждал асистентът за обществени поръчки. Отговорите са подготвени предварително, а числата и организациите в тях са измислени."
        />
        <DemoBanner />
        <Conversation />
        <noscript>
          <p>
            Без JavaScript не можете да задавате въпроси. Ето всички примерни справки от демото.
          </p>
          {REPORTS.map((report) => (
            <section className="section" key={report.id}>
              <ReportView report={report} />
            </section>
          ))}
        </noscript>
      </main>
    </>
  );
}
