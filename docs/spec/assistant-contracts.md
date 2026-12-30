# AI асистент — контракти между BE и FE (Фаза 1 → Фаза 2)

> Три замразени контракта, за да тръгнат FE и BE паралелно срещу fixtures, без да чакат BE
> имплементацията. Източник на истината са типовете в `apps/web/app/lib/assistant/report-schema.ts`
> (block-spec) и `agent.ts`/`assistant.chat.tsx` (SSE). Машинните fixtures са в
> [`apps/web/app/lib/assistant/fixtures/`](../../apps/web/app/lib/assistant/fixtures/).
>
> Версия на контракта: **v1**. Промяна → bump на `schemaVersion` в R2 обекта + ред в „Промени" долу.

Свързано: [`ai-assistant.md`](ai-assistant.md) (§4 block-spec, §5 R2, §9 hardening). Owner на трите
контракта: BE integrity core (`apps/web/app/lib/assistant/*`). FE lane-овете ги **консумират, без да ги
пипат**.

---

## 1. Block-spec (`ResolvedReport`) — входът на renderer-а

Това, което `/reports/:id` и chat-картите рендират. Това е **bound** формата: сървърът вече е свързал
реалните стойности от изпълнените резултати (`bindReport`), така че renderer-ът никога не вижда
референции към хендъли, а готови стойности. Числата се **владеят от сървъра** (§9.1) — renderer-ът
само форматира и линква.

```ts
type CellFormat = 'money' | 'number' | 'percent' | 'date' | 'text';
type EntityKind = 'company' | 'authority' | 'contract';

interface ResolvedReport {
  title: string;
  question: string; // зададеният въпрос — показва се като watermark (§9.12)
  blocks: ResolvedBlock[];
  watermark: 'ai-generated'; // renderer-ът ВИНАГИ показва „AI-генерирано, неофициално"
}

type ResolvedBlock =
  | { type: 'text'; md: string } // прозата е markdown БЕЗ raw HTML (вж. гаранции)
  | { type: 'callout'; title: string; md: string }
  | { type: 'totals'; items: { label: string; value: string | number | null; format: CellFormat }[] }
  | { type: 'facts'; items: { term: string; value: string | number | null; unit?: 'eur'; sub?: string }[] }
  | { type: 'table'; columns: ResolvedColumn[]; rows: ResolvedRow[]; truncated?: boolean }
  | {
      type: 'bar';
      points: { label: string | number | null; value: number }[];
      unit?: 'eur';
      truncated?: boolean;
    }
  | { type: 'flows'; edges: { from: string; to: string; valueEur: number }[]; truncated?: boolean }
  | {
      type: 'timeseries';
      points: { period: string | number | null; value: number }[];
      unit?: 'eur';
      truncated?: boolean;
    };

interface ResolvedColumn {
  key: string;
  header: string;
  align?: 'left' | 'right';
  format: CellFormat;
  link?: { kind: EntityKind; idCol: string }; // renderer строи каноничния /companies/:eik и т.н.
}

interface ResolvedRow {
  cells: (string | number | null)[]; // подравнени с `columns`
  links?: (string | null)[]; // подравнени с `columns`: raw id за колоните с `link`, иначе null
}
```

**Линкове в таблица:** за колона `i` с `link`, href-ът е `entityHref(column.link.kind, row.links[i])`.
`links[i]` е `null`, ако колоната няма `link` или id-то липсва. Така id-то **не е видима колона**, а
неизменният R2 обект пак може да реконструира линковете.

**Форматиране и линкове — НЕ ги преоткривай.** Ползвай `render-format.ts`:

- `formatCell(value, format)` → display низ (делегира на `@sigma/shared` money/count/pct/date, за да
  съвпада с останалата част от сайта; `money` е в EUR, `percent` очаква 0..1 ratio; празно → „—").
- `entityHref(kind, id)` → каноничен вътрешен href (делегира на `@sigma/db` `hrefForEntity`).
  `table.columns[].link.idCol` сочи коя колона на реда носи raw id-то.

**Гаранции на binding слоя (на какво можеш да разчиташ):**

1. **Числата са на сървъра.** Всяка стойност в `totals`/`facts`/table-cells/points/edges идва от
   реално изпълнен SQL резултат, не от модела (§9.1). `bar`/`flows`/`timeseries` стойностите са вече
   числа (невалидните → `0`).
2. **Без raw HTML — нийде.** `text`/`callout` прозата е tag-stripped (`sanitizeProse`). **Също и
   текстовите data-cells** (имена на фирми/възложители) се tag-strip-ват при bind — повлияемото от
   подателя съдържание не носи markup (затваря stored-XSS на публичния `/reports/:id`, §7). Renderer-ът
   въпреки това трябва да третира всичко като текст (React escape-ва по подразбиране — не ползвай
   `dangerouslySetInnerHTML` за data-cells/прозата).
3. **Таблиците са „as-is".** `rows` са точно редовете на резултата — нито повече, нито по-малко.
4. **Watermark винаги.** `watermark: 'ai-generated'` присъства винаги; показвай етикета + `question`.
5. **Числа в проза:** всяка цифра в текста на модела, както го вижда потребителят, се отказва (guardrail E2), преди да стане справка. Остават само
   изброените в `HARMLESS` (`report-schema.ts`): години и дати, срокове, номера и членове, „топ 10“, и имената, които
   ходът е прочел от базата („125 СУ“). Число с думи се хваща само за хиляди, милиони, милиарди и проценти. Същата проверка
   пази и текста извън справките (`prose-guard.ts`): сървърът го пуска изречение по изречение и вместо изречение с
   число праща кратка бележка.
6. **`truncated`.** `table`/`bar`/`flows`/`timeseries` носят опционален `truncated?: boolean` — `true`,
   когато подлежащият резултат е ударил byte cap-а на `run_sql`. Renderer-ът показва индикатор
   „резултатите са отрязани", за да не се чете отрязана таблица/графика като пълна.
7. **`unit`.** `facts`/`bar`/`timeseries` носят `unit: 'eur'`, когато колоната на стойността завършва на `eur`.
   Без него числото се показва без валута. Формат `money` и блокът `flows` приемат само такава колона: брой или
   `contracts.amount`, което е във валутата на реда, се отказва, за да не излезе като евро. Формат `percent`
   приема само дял от 0 до 1, за да не излезе 71 като 7100%. Дума в колона с числов формат се отказва, вместо да излезе „—“.

Fixture: [`fixtures/report.fixture.json`](../../apps/web/app/lib/assistant/fixtures/report.fixture.json).

---

## 2. R2 report object — неизменният артефакт (§5)

Output-ът на агента се записва като **един неизменен JSON обект** в R2 под случаен, непогадаем id.
`/reports/:id` чете точно този обект и го рендира server-side (`Cache-Control: immutable`, CDN edge) —
**никога не пуска агента отново и не докосва D1**.

```ts
interface StoredReport {
  schemaVersion: 1;
  id: string; // случаен, непогадаем (= /reports/:id сегментът; R2 ключът е собственият префикс + id)
  createdAt: string; // ISO-8601 UTC
  model: string; // напр. "bggpt-gemma4-31b-it-bg-gptq-w4a16" — за прозрачност
  report: ResolvedReport; // т.1 по-горе — носи целия snapshot на данните
  provenance: {
    question: string; // дублира report.question за удобство при индексиране
    queries: { handle: string; sql: string; rows: number }[]; // SQL-ите, които я произведоха
    freshness?: string; // свежест по източник, цитирана в callout (§9.7)
  };
}
```

- **id**: непогадаемият id е единствената (мека) privacy граница — unlisted-by-link, без auth за
  гледане. Минимум 128 бита ентропия, URL-safe (base64url/hex).
- **Собствен префикс**: в същата кофа стои и броячът на модела (`model-quota/`). Маршрутът чете само под
  префикса на справките и отказва id извън азбуката по-горе, за да не стане публичен.
- **Immutable**: написва се веднъж, не се пипа. Lifecycle правила на R2 може да изтрият стари справки
  (остарял линк → 404, приемливо).
- `provenance.queries.sql` е за одит/прозрачност (как е получено числото) — не се пуска повторно.

Fixture: [`fixtures/r2-report-object.fixture.json`](../../apps/web/app/lib/assistant/fixtures/r2-report-object.fixture.json).

---

## 3. SSE протокол за чата — `POST /assistant/chat`

Stateless resource route. Клиентът post-ва скорошната история като UIMessages; сървърът пуска един ход
на агента (BgGPT през AI Gateway + read-only tool loop) и **стриймва** обратно UI-message stream-а на
Vercel AI SDK (v6).

**Заявка:**

```http
POST /assistant/chat
Content-Type: application/json

{ "messages": UIMessage[] }   // историята + новото съобщение
```

**Отговор:** `text/event-stream` (UI message stream на AI SDK). Екранът го чете със
собствен малък четец (`ui-stream.ts`): този на SDK-то тежи в браузъра над 580 KB. Името на инструмента идва в
началото на извикването, а справката — в резултата му:

```ts
{ type: 'tool-input-available', toolCallId: string, toolName: 'emit_report', input: … }
{ type: 'tool-output-available', toolCallId: string,
  output: { ok: true, report: ResolvedReport } | { ok: false, errors: string[] } }
```

При `output.ok === true` екранът рендира `output.report` с block renderer-а (т.1). Отказан опит не се показва: моделът
го поправя сам. Непознати части, непознати видове блокове и повредени редове се прескачат. Текстовите части са
разговорният control-plane; продуктът е справката.

**Устойчивост и матрица на грешките (на какво да разчита FE):**

Грешки връщат **два различни слоя**: rate-limit слоят (worker-level, **преди** route-а) и самият
route. Телата им се различават по форма — затова FE-то **не бива да приема `{ "error": … }` JSON при
всяка не-2xx**: rate-limit отговорите са `text/plain`, route отговорите са JSON.

| Статус | Слой / условие | Тяло | Форма | `Retry-After` |
| ------ | -------------- | ---- | ----- | ------------- |
| `429` | rate-limit: надхвърлен per-IP лимит | `Твърде много заявки към асистента. Опитай отново след малко.` | `text/plain` | `60` |
| `503` | rate-limit: fail-closed (липсващ/счупен binding; в прод или при зададен ключ) | `Сайтът е зает в момента. Опитай пак след минута.` | `text/plain` | `60` |
| `405` | route: метод ≠ `POST` | `{ "error": "методът не е разрешен" }` | JSON | — |
| `403` | route: cross-site заявка (`Sec-Fetch-Site`) | `{ "error": "заявка от друг произход не е разрешена" }` | JSON | — |
| `415` | route: `Content-Type` ≠ `application/json` | `{ "error": "изисква се Content-Type: application/json" }` | JSON | — |
| `413` | route: тялото надхвърля ~256 KB | `{ "error": "историята е твърде голяма" }` | JSON | — |
| `413` | route: едно съобщение надхвърля ~64 KB | `{ "error": "съобщението е твърде дълго" }` | JSON | — |
| `400` | route: невалиден JSON | `{ "error": "невалиден JSON" }` | JSON | — |
| `400` | route: няма годни `messages` | `{ "error": "няма съобщения" }` | JSON | — |
| `503` | route: липсва `BGGPT_API_KEY` (непровизиран) | `{ "error": "Асистентът все още не е конфигуриран." }` | JSON | — |
| `503` | route: липсва дневен таван `BGGPT_DAILY_CALLS` или кофата `REPORTS`; или зададен лимит (`BGGPT_DAILY_CALLS`, `BGGPT_RATE_LIMIT_RPM`, `MAX_STEPS`, `D1_ROWS_READ_BUDGET`) не е цяло положително число с до девет цифри, без водеща нула | `{ "error": "Асистентът все още не е конфигуриран." }` | JSON | — |
| `503` | route: грешка при стартиране на хода | `{ "error": "Асистентът временно не е достъпен. Опитай отново след малко." }` | JSON | — |
| `200` | **грешка по време на streaming** (BgGPT outage/timeout) | четим текст в стрийма през `onError`: `Асистентът временно не е достъпен. Опитай отново след малко.` | в SSE стрийма | — |
| `200` | **изчерпан общ бюджет** (за деня или за минутата) | в стрийма: `Дневният лимит на асистента е изчерпан. Опитай отново утре.` или `Асистентът е зает в момента. Опитай отново след минута.` Ако ходът вече е показал готова справка, между двете изречения стои „Готовите справки остават.“ | в SSE стрийма | — |

- **First-party guard (CSRF/DoW):** ендпойнтът приема само `POST` с `Content-Type: application/json`
  от същия произход (екранът праща точно това). Cross-site / `text/plain` / `<form>` заявки се
  отхвърлят с `403`/`415`/`405` **преди** платения ход, така че чужда страница не може да стартира
  BgGPT turn от браузъра на жертвата (review #80).
- **Грешка СЛЕД като стриймът е тръгнал** не е HTTP грешка: status-ът е вече `200`, а съобщението идва
  като четим текст в стрийма (не като счупена връзка). Идва като част `error` и екранът я показва под отговора, с „Опитай отново“.
- **`Retry-After: 60`** има само на `429` и rate-limit `503` — FE-то може да го ползва за backoff;
  route-овите `4xx`/`503` нямат заглавка за повторен опит.
- **Език:** всички съобщения, които достигат потребител, са на български, включително общия `503` на
  непровизиран лимитер. FE-то така или иначе показва собствена приятелска реплика и оставя retry на
  потребителя.

Fixture (последователност от raw SSE chunk-ове, за reference): [`fixtures/sse-stream.fixture.txt`](../../apps/web/app/lib/assistant/fixtures/sse-stream.fixture.txt).

---

## Промени

| Версия | Дата       | Промяна                                  |
| ------ | ---------- | ---------------------------------------- |
| v1     | 2026-06-21 | Първоначални три контракта (Фаза 1 → 2). |
| v1     | 2026-12-30 | Незадължително `unit` в `facts`/`bar`/`timeseries`; собствен четец вместо `useChat`. |
