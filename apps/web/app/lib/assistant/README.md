# AI асистент — имплементация

Наша имплементация на [`docs/spec/ai-assistant.md`](../../../../../docs/spec/ai-assistant.md),
включително хардунирането от **§9** (PR #79). Backend-ът на асистента е **опроводен от край до край в
кода**: чистите тествани модули → tool registry → agent loop → ресурс route-а `/assistant/chat`.
Остават потребителските части (dock UI, renderer на справките и `/reports/:id`, глас) и provisioning-ът
(`BGGPT_API_KEY` + bindings) — виж „Какво остава".

## Какво има (имплементирано)

| Файл                        | Роля                                                          | Спец.        | Проверка  |
| --------------------------- | ------------------------------------------------------------- | ------------ | --------- |
| `report-schema.ts`          | Block речник + **сървърно обвързване на стойностите**         | §4, §9.1, §7 | unit      |
| `sql-guard.ts`              | Read-only структурен guard + LIMIT + byte cap                 | §7, §9.4     | unit      |
| `sql-ast-guard.ts`          | AST guard: read-only, таблици и функции по списък, LIMIT      | §9.4         | unit      |
| `describe-schema.ts`        | Куриран речник на данните с капаните                          | §9.2         | unit      |
| `rag.ts`                    | Vectorize + Workers AI RAG (grounding + semantic search)      | _добавка_    | unit      |
| `bindings.ts`               | Workers AI → `EmbeddingRunner` без преобразуване на типа      | _добавка_    | unit      |
| `system-prompt.ts`          | emit-report политика, values-by-reference, data-trust, скелет | §4/§7/§9.10  | unit      |
| `tool-results.ts`           | D1 редове → хендълнат `QueryResult`                           | §7           | unit      |
| `eop-fetch.ts`              | `eop_fetch` — валидация + fixed base (no SSRF) + cap          | §9.7         | unit      |
| `source-link.ts`            | Официални линкове (ЦАИС ЕОП) за цитиране                      | §3           | unit      |
| `emit-report-schema.ts`     | Структурна валидация + model-facing JSON Schema               | §4           | unit      |
| `render-format.ts`          | format-by-hint + entity-ref линкове                           | §4           | unit      |
| `tools.ts`                  | Tool registry (SDK-агностичен) + `finalizeReport`             | §2/§3        | unit      |
| `log-safety.ts`             | Ред в журнала при грешка: само числа и константи, без текст   | §7           | unit      |
| `model-quota.ts`            | Общ бюджет на обръщенията към модела: дневен и минутен        | §7           | unit      |
| `agent.ts`                  | Vercel AI SDK glue: BgGPT през AI Gateway + `streamText`      | §2/§9.5      | typecheck |
| `routes/assistant.chat.tsx` | Stateless chat ресурс route                                   | §2/§5        | typecheck |

**Проверено:** `pnpm --filter web typecheck` → 0; **150 теста** преминават; `pnpm audit --audit-level=high`
чист; Prettier чист. Чистите модули са unit-тествани и deploy-независими; agent loop-ът и route-ът са
typecheck-проверени, но **не са runtime-проверени** (няма `BGGPT_API_KEY` / облачни bindings в тази среда).

В `run_sql` имената `contracts` и `amendments` сочат към публичните полета, изброени в
`describe_schema`. Пиши ги без префикс за база. `SELECT *` запазва полетата и реда им от
миграции 0000–0028. Тези полета са достъпни и за справките. Доказателствата за оценката,
валидирания ЕИК на доставчика и избора на възложител служат на ETL.

## Ключово решение: стойностите се владеят от сървъра (§9.1)

Сърцето на интегритета. Моделът **не пише числа** — `emit_report` блоковете _референцират_ хендъли към
резултатни множества, които сървърът реално е изпълнил, а `bindReport()` пре-свързва реалните стойности.
Таблиците взимат редовете изцяло от резултата, така че моделът не може да инжектира измислен ред или да
напише „12 млрд." вместо „1,2 млрд." — векторът за клевета от
[architecture.md](../../../../../docs/architecture.md) §3. Само `text`/`callout` носят авторска проза и
са markdown-санитизирани (без raw HTML → затваря stored-XSS на публичния `/reports/:id`).

## RAG — добавка спрямо спецификацията

Спецификацията е **text→SQL агент с инструменти, БЕЗ векторно извличане.** RAG е добавен нарочно на двете
места с най-голяма полза при слаб 27B: (1) **grounding на схемата** — извлича най-релевантните trap-правила
и примерни заявки за конкретния въпрос в системния prompt (retrieval-augmented формата на §9.2); (2)
**`semantic_search`** — допълва FTS за парафрази/синоними. Пада обратно до статичния `describeSchema()`,
ако се реши, че RAG е извън v1.

## ⚠️ Provisioning gate (трябва да предхожда `wrangler deploy`)

Това PR добавя bindings към Cloudflare ресурси, които трябва да **съществуват преди deploy** — иначе
`wrangler deploy` се проваля и блокира CD за целия екип (бележка от ревюто на #80). Преди мърдж/deploy на
средата с асистента осигурете: `BGGPT_API_KEY` (secret, `wrangler secret put`), Vectorize индекс
`sigma-assistant`, R2 кофа `sigma-reports`, и еднократно индексиране на схема-корпуса (`indexSchemaCorpus`).

```bash
# Веднъж на средата, ПРЕДИ `wrangler deploy` (иначе deploy-ът пада и блокира CD на целия екип):
wrangler vectorize create sigma-assistant --dimensions=1024 --metric=cosine  # ТРЯБВА 1024/cosine (bge-m3) — грешни размери чупят RAG
wrangler r2 bucket create sigma-reports
wrangler secret put BGGPT_API_KEY                                            # интерактивно; никога не се комитва
# `AI` (Workers AI) не изисква създаване на ресурс — account capability; включи Workers AI за акаунта.
# След като индексът съществува, еднократно: indexSchemaCorpus(env.AI, env.VECTORIZE) пълни схема-корпуса.
```

Докато бекендът не е напълно осигурен, `/assistant/chat` връща контролирано **503**, а грешка по време на
streaming се показва като четим текст — не като счупена връзка или 500 (graceful degradation, §7).

**Блокиращо преди прод ключ:** само ключът не пуска асистента. Маршрутът връща 503, докато няма и работещ
`ASSISTANT_RATE_LIMITER`, дневен таван `BGGPT_DAILY_CALLS` и кофа `REPORTS`. Когато ги има, `run_sql` се
изпълнява, а D1 binding-ът все още е read-write. Затова НЕ задавайте прод `BGGPT_API_KEY`, докато:

1. `run_sql` не работи срещу read-only D1 binding/реплика. Двуслойният SQL guard е defense-in-depth, не
   единствената бариера пред write достъп (ревю на #80).
2. Собственикът не е избрал дневен таван.
3. Общият брояч не е в Durable Object, ако се очаква наплив (виж „Предел“ по-долу).

## Общ бюджет на модела

Всяка заявка към доставчика (стъпка, повторен опит, друг модел) първо взима едно обръщение от общия бюджет
(`model-quota.ts`), който важи за всички посетители заедно:

- `BGGPT_DAILY_CALLS` е таванът за ден по UTC. Нарочно няма стойност: решава я собственикът. Докато липсва
  или не е цяло положително число, маршрутът връща 503 и с ключ.
- `BGGPT_RATE_LIMIT_RPM` е таванът за минута (120, ако не е зададен).

Броят стои в кофата `REPORTS`, по един малък обект на ден (`model-quota/2031-02-03.json`), и се сменя само с
условен запис. Затова преживява deploy и рестарт и не иска нов ресурс. Цената е поне едно четене и един запис в
R2 на обръщение. Кофата не бива да се чисти през деня, иначе броенето започва отначало.

**Предел.** R2 приема около един запис в секунда на обект. Това стига за около 60 обръщения в минута за целия
сайт, и то само при равномерен поток, а не за 120-те от `BGGPT_RATE_LIMIT_RPM`. Едновременните обръщения
изчакват и след шест опита се отказват. По локална симулация с този предел отказите са около 1 от 5
едновременни обръщения, 5 от 10 и 14–15 от 20. При очакван наплив броячът трябва първо да се премести в
Durable Object, което е нов binding.

**Кофата е обща със справките.** Бъдещ маршрут, който чете `REPORTS` (`/reports/:id`), трябва да допуска само
собствен префикс и сам да го добавя към проверено id. Иначе `model-quota/` става публичен.

При изчерпан бюджет посетителят вижда кратко съобщение, а готовата справка от същия ход остава. При грешка от
доставчика SDK-то прави един повторен опит с изчакване и той също се брои. Когато посетителят се откаже,
чакането за брояча спира.

## Журнал при грешка

Всяка грешка в хода на асистента, и прекъснатият поток, минава през `logAssistantError` (`log-safety.ts`) и
оставя един ред JSON. Повторен опит към D1 добавя по едно предупреждение с `attempt`. Когато клиентът се
откаже, прекъсването на потока не се записва.

```text
{"evt":"assistant.error","step":"stream","requestId":"…","type":"AI_APICallError","code":"rate_limit_exceeded","status":429,"retryable":true}
```

Обектът на грешката носи целия разговор и отговора на доставчика, а съобщението му може да ги цитира.
Затова от него не се преписва текст: `type` и `code` са константи от списъците в модула, а непознатото се
записва като `unrecognised` или без `code`. За нов вид грешка добави константа, не текста ѝ. `requestId` е
`CF-Ray` на заявката. Не ползвай `console.*` за грешки другаде в асистента: `streamText` и React Router
сами записват суровия обект, ако `onError` липсва или маршрутът хвърли. Прекъснат поток заобикаля `onError`,
затова тялото на отговора минава през `withSafeBody`: четящият получава грешка с постоянен текст.

## Сигурност — затворено по ред-тийма на #80

AST table-allowlist + забрана на comma cross-join/`WITH RECURSIVE` + AST-достоверен LIMIT
(`sql-ast-guard.ts`, §9.4); guardrail **E2** (детерминистична проверка „без едри числа в прозата");
санитизация на data-cells (не само проза); fix на `eop_fetch` byte-cap-а (отказва вместо да парсва);
**per-IP rate-limit** на `/assistant/chat`; cap на история/тяло + `abortSignal` + явни
`maxRetries`/`maxOutputTokens`; entity-link id-та в bound-натите редове; + low-ове (`encodeURI` на href,
embed cap + проверка за брой, без raw D1 грешка към модела). Подробности: коментарите на #80.

**Denial-of-Wallet на `run_sql` (#122):** `LIMIT` ограничава върнатите, не сканираните редове, а D1
таксува по прочетени — затова `run_sql` натрупва `meta.rows_read` за хода и отказва по-нататъшни
заявки при надхвърляне на `D1_ROWS_READ_BUDGET` (per-ход бюджет, tunable var). raw огледалата
(`raw_*`) са изрично извън table-allowlist-а, така че неиндексираните им full-scan-ове са недостъпни.

## Какво остава

- **Фаза 2 — потребителски слой:** глобален dock (`useChat`); renderer `emit_report` → компонентите на
  сайта + нов `timeseries`; `/reports/:id`, chat карти, индекс `/reports`; воден знак „AI-генерирано,
  неофициално" + показан въпрос (§9.12); достъпни таблици-алтернативи за SVG блоковете (§9.6).
- **Фаза 2 — XSS бариера (gating за renderer PR-а):** markdown renderer-ът на `/reports/:id`/dock-а
  ЗАДЪЛЖИТЕЛНО allowlist-ва URL схемите (`urlTransform` → само http/https/mailto) и НЕ ползва
  `dangerouslySetInnerHTML` за проза/data-cells. `sanitizeProse` е само defense-in-depth и нарочно
  непълна (не хваща whitespace-разделени схеми, напр. `java<TAB>script:`) — allowlist-ът е
  **авторитетната** бариера (ревю #80).
- **Фаза 3:** глас (`/assistant/transcribe` → Whisper).
- **`semantic_search` — пространството `ENTITY_NS` е празно** докато не се добави entity indexer (ETL pipeline,
  Фаза 2). Инструментът е регистриран и работи, но ще връща 0 попадения за всяко запитване, докато
  pipeline-ът не напълни Vectorize с имена на компании/договори/възложители.
- **`eop_fetch` връща само БРОЙ редове на ден, не самите данни** (днес): инструментът сваля, капва и
  парсва файла, но връща „N реда" и не пуска `QueryResult` в `ctx.results`, така че моделът НЕ може да
  обвърже EOP стойност в `emit_report`. Засега е probe за наличие/свежест, не източник на данни (ревю #80).
- **Freshness не е свързан:** route-ът извиква `runAssistant` без `freshness`, така че редът за свежест в
  системния prompt не се появява. Да се подаде `data_freshness` (по източник) — follow-up, не в това PR.
- **Втвърдяване:** read-only D1 data path + неотменяем per-query timeout за `run_sql` (§9.4 — AST guard-ът
  и allowlist-ът вече са налице); HMAC-подпис на сървърните съобщения (§9.3); memoize
  `(sql_hash, freshness)` + дедуп на справки (§9.8); golden-report CI, вкл. adversarial prompt-injection
  (§9.9); launch gate (Turnstile).
