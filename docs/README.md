# Документация на СИГМА

Дизайнът, решенията и спецификациите на платформата за прозрачност на обществените поръчки живеят тук. За преглед на продукта и бърз старт вижте [`README.md`](../README.md) в корена; работните конвенции са в [`AGENTS.md`](../AGENTS.md).

- [`architecture.md`](architecture.md) — преглед на системата с диаграми на **сегашното** състояние (поток на данните, внедряване и среди, път на заявката) и карта към решенията.
- [`adr/`](adr/README.md) — Architecture Decision Records: по едно архитектурно решение на файл, с индекс и шаблон.
- [`runbooks/related-persons-suppression.md`](runbooks/related-persons-suppression.md) — оперативен наръчник за сваляне/поправка на връзка от свързани лица (версиониран списък с HMAC-отпечатък, спешна процедура, ротация на salt-а).
- [`runbooks/release-rollback.md`](runbooks/release-rollback.md) — връщане назад след пускане: доказан край на ходовете, паркиране на ETL без график, план с готови команди, `wrangler rollback`, превключване обратно или Time Travel, изчистване на кеша; кога проверката след внедряване значи връщане и как се репетира на място.
- [`runbooks/production-cutover.md`](runbooks/production-cutover.md) — пускане с изграждане на празния слот и превключване: настройките, временният Worker за изграждане, проверката на слота, превключването в тих прозорец и времената.
- [`runbooks/README.md`](runbooks/README.md) — индекс на оперативните наръчници.
- [`runbooks/refresh-failure.md`](runbooks/refresh-failure.md) — паднало обновяване на поръчките или разминаване в сумите: проверка, кога се лекува само, пълно преизчисление на rollup-ите.
- [`runbooks/data-corruption.md`](runbooks/data-corruption.md) — повредени данни или закъсняло обновяване: спиране на записите, избор между връщане на слот и Time Travel, проверка след това; проект за цели и ред за ескалация.
- [`runbooks/registry-stale.md`](runbooks/registry-stale.md) — `registry_feed_stale`: как се чете състоянието на дневните проходи по Търговския регистър и какво се прави.
- [`runbooks/d1-overload.md`](runbooks/d1-overload.md) — 503 при претоварена D1: как работи пътят, откъде идва натоварването и какво се прави.
- [`runbooks/secret-rotation.md`](runbooks/secret-rotation.md) — смяна на deploy token-а, солта за отпечатъците и ключа на дневника на заявките.
- [`core-scope.md`](core-scope.md) — доменният модел и **речникът на данните**: таблици, rollup-и, `value_flag`/`date_flag`, семантиката на `amount_eur`.
- [`etl.md`](etl.md) — ETL pipeline-ът и open-data емисията на ЦАИС ЕОП (`storage.eop.bg`): зареждане, опресняване и производни таблици.
- [`etl-pipeline-state.md`](etl-pipeline-state.md) — анализ на текущото състояние на ETL pipeline-а.
- [`etl-architecture.md`](etl-architecture.md) — **бъдещата** (целева) ETL архитектура (RFC): предложение за състоянието и реда на изпълнение; сегашната е в [`architecture.md`](architecture.md#поток-на-данните).
- [`v1-implementation-plan.md`](v1-implementation-plan.md) — precompute слоят и пагинацията (защо rollup-и и keyset вместо per-request GROUP BY / OFFSET).
- [`implementation-plans/286-ocds-amendment-unp.md`](implementation-plans/286-ocds-amendment-unp.md) — защо OCDS анексите не се свързват с договор (OCID вместо УНП) и планът за поправка през bridge-а `tender.id → УНП` + prefer-EOP dedup (#286).
- [`implementation-plans/306-amendment-contract-namespace-link.md`](implementation-plans/306-amendment-contract-namespace-link.md) — защо 1 937 EOP анекса не се свързват с договор (номерът на анекса е в друго именно пространство от деловодния номер) и планът за поправка чрез value-anchor (`value_before → signing_value`, 99.99% точност) (#306).
- [`implementation-plans/305-amendment-value-double-count.md`](implementation-plans/305-amendment-value-double-count.md) — защо стойността на анекс се удвоява (ЦАИС ЕОП слага новия **тотал** в полето за промяна) и планът за откриване/поправка: `annex_total_suspect` флаг + текстова хеуристика за възстановяване на истинския тотал (#305).
- [`implementation-plans/287-conflicts-person-table.md`](implementation-plans/287-conflicts-person-table.md) — преработка на `/conflicts` от карта-на-връзка към `DataTable` с ред-на-лице, преместване на детайлите на страницата на лицето/дружеството и поправка на подвеждащия текст „само собствен дял" (ADR-0032) (#287).
- [`integrity-gate.md`](integrity-gate.md) — reconciliation gate-ът: hard asserts върху тоталите при import/CI.
- [`anomaly-report.md`](anomaly-report.md) — cross-row аномалии при опресняване: какво `value_flag` не хваща на ниво отделен договор.
- [`deploy.md`](deploy.md) — деплой към Cloudflare: двата Worker-а (`sigma`, `sigma-etl`) и споделеният D1 per environment.
- [`deploy.md`, „Среди“](deploy.md#среди) — кои среди има и с какво се различават: production, staging и временната Dev2 за репетиция на пускането. Отделна среда или preview за всеки PR няма; промяна се гледа локално ([Бърз старт](../README.md#бърз-старт)), а след сливане в `main` — на staging.
- [`deploy.md`, „0. Предпоставки“](deploy.md#0-предпоставки-еднократно) — стъпките за нова среда: вход в `wrangler` и права на token-а, после [базите D1](deploy.md#1-provisioning-на-d1-за-всяка-среда-локално), [данните](deploy.md#2-зареждане-на-данните-за-всяка-среда-локално), [секретите и променливите в GitHub](deploy.md#3-конфигуриране-на-github-environments) и [кофата R2 и контейнера за декларациите](deploy.md#декларациите-контейнер-в-cloudflare).
- [`api.md`](api.md) — публичните данни и машинно четими endpoint-и (CSV/JSON/sitemap), query грамата на филтрите и лицензът — за разработчици, които строят върху данните.
- [`accessibility.md`](accessibility.md) — достъпност (WCAG 2.1 AA / EN 301 549): какво покрива платформата и наблюденията за вградената приставка за достъпност.
- [`spec/ai-assistant.md`](spec/ai-assistant.md) — спецификация на разговорния аналитичен слой над СИГМА (BgGPT, текст и глас).
- [`spec/assistant-contracts.md`](spec/assistant-contracts.md) — контрактите BE↔FE за AI асистента (Фаза 1 → Фаза 2).
- [`spec/related-persons-foundation.md`](spec/related-persons-foundation.md) — спецификация на „свързани лица" (декларирани интереси × обществени поръчки): обхват, модел на данните, съпоставяне, гаранции.
- [`spec/related-persons-lia.md`](spec/related-persons-lia.md) — лични данни в СИГМА: администратор, основание, източници, какво се публикува и какво не, права на субектите

- [`spec/declaration-semantics.md`](spec/declaration-semantics.md) — проверени източници, времеви смисъл, разграничаване на декларатор и притежател и изисквания за точност.
- [`spec/person-profiles.md`](spec/person-profiles.md) — общи профили, декларации с приоритет, единен списък с договори и правила за представяне.

## Стандарти за ревю

Повтарящите се бележки от ревютата, събрани като конкретни правила — следвайте ги, за да минава PR-ът на първи опит:

- [`review-accuracy.md`](review-accuracy.md) — точност и коректност (блокер за merge): единна база за стойността, непълни периоди, 404 за несъществуващи обекти.
- [`review-accessibility.md`](review-accessibility.md) — достъпност и UI: `sr-only role="status"` за авто-submit филтри, палитрени токени, графики и SVG.
- [`review-security.md`](review-security.md) — Cloudflare, кеш и сигурност: ключове за кеш (CWE-349), rate limiting, CSP, валидация, D1 индекси, AI асистент.
- [`review-testing.md`](review-testing.md) — тестове и CI: `pnpm typecheck` vs vitest, регресионни тестове, `pnpm audit`, integrity gate.
- [`review-code-and-process.md`](review-code-and-process.md) — структура на кода и PR процес: преизползване, SQL в `@sigma/db`, координация на merge, конвенции.
