import { Breadcrumbs } from '../Breadcrumbs';
import { PageHeader } from '../PageHeader';
import { AssistantLabel, AssistantStyles, Conversation } from './Conversation';

export default function AssistantPage() {
  return (
    <>
      <AssistantStyles />
      <Breadcrumbs items={[{ label: 'Начало', to: '/' }, { label: 'Асистент' }]} />
      <main id="main" className="assistant-page">
        <PageHeader
          kicker="BgGPT"
          title="Асистент"
          lede="Задай въпрос за обществените поръчки. Асистентът търси в базата на СИГМА и съставя справка. Той може да сгреши или да не разбере въпроса, затова провери важното в страниците на сайта."
        />
        <noscript>
          <p className="callout">
            Асистентът работи само с JavaScript, а той е изключен в браузъра ти. Останалата част от
            сайта — търсенето, списъците и профилите — работи и без него.
          </p>
        </noscript>
        <AssistantLabel />
        <Conversation />
      </main>
    </>
  );
}
