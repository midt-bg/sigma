# Архитектура

Преглед на системата на едно място и указател към записаните решения. **Архитектурните решения
живеят като ADR в [`adr/`](adr/README.md)** — този файл е картата, не източникът на истина за
отделните решения.

Трите диаграми по-долу показват **сегашното** състояние, както го прави кодът. Под всяка има същото
съдържание като текст и списък на файловете, с които е сверена. Накъде искаме да стигне ETL-ът, е
отделен документ — [целевата архитектура](etl-architecture.md#архитектура--три-зони); нищо от
нейната диаграма не бива да се чете като вече направено.

- [Поток на данните](#поток-на-данните) — кой процес откъде чете и какво пише.
- [Внедряване и среди](#внедряване-и-среди) — двата Worker-а, слотовете, графикът, превключването.
- [Път на заявката](#път-на-заявката) — кеш, ограничители, D1, CSV, оттегляне на остаряло копие.

## Поток на данните

```mermaid
flowchart LR
    subgraph SRC["Източници"]
        EOP["storage.eop.bg<br/>дневни кофи на ЦАИС ЕОП"]
        FX["api.frankfurter.dev<br/>валутни курсове"]
        LIVE["service.eop.bg<br/>текущи процедури"]
        TR["Търговски регистър<br/>партиди и дневни промени"]
        CAC["register.cacbg.bg<br/>декларации"]
    end

    subgraph RUN["sigma-etl"]
        REF["sigma-refresh<br/>на всеки 6 часа"]
        REG["sigma-registry<br/>на всеки 6 часа, 5 мин по-късно"]
        DEC["декларации: Durable Object + контейнер<br/>дневен тик"]
        REB["sigma-rebuild<br/>само ръчно, контейнер"]
    end

    subgraph D1["D1, жив слот"]
        RAW["raw_* staging<br/>временни"]
        DOM["доменни таблици<br/>contracts, tenders, bidders, authorities"]
        SUM["обобщения и търсене<br/>home_totals, company_totals, search_index"]
        ACT["active_tenders"]
        RTB["registry_* без registry_requested_*<br/>public_owned_eik"]
        RP["лица, връзки и поискани партиди<br/>persons, interest_links, registry_requested_*"]
    end

    IDLE[("D1, празен слот")]
    R2C[("R2: корпус и<br/>контролни точки")]
    WEB["sigma<br/>сайтът, само чете D1"]

    EOP --> REF
    FX --> REF
    LIVE --> REF
    REF -->|"зареждане"| RAW
    RAW -->|"нормализиране"| DOM
    DOM -->|"преизчисляване на докоснатото"| SUM
    REF --> ACT
    REF -.->|"проверка на сумите след записа"| SUM
    TR --> REG
    REG --> RTB
    CAC --> DEC
    DEC <--> R2C
    DEC -->|"размяна на поколения"| RP
    DEC -->|"след публикуването: фирми и лица"| SUM
    RP -.->|"какво да се търси"| REG
    SRC --> REB
    REB -->|"изгражда всичко наново"| IDLE
    DOM --> WEB
    SUM --> WEB
    ACT --> WEB
    RTB --> WEB
    RP --> WEB
```

**Същото като текст.** Данните пристигат като **периодични bulk зареждания**, не като жива емисия. ETL-ът
минава през load → normalize → derive → precompute и пише в D1; сайтът чете от **същия** D1. В v1 няма
публичен write път и няма автентикация.

| процес | тръгва | чете | пише |
|---|---|---|---|
| `sigma-refresh` (`RefreshWorkflow`) | на всеки 6 часа | дневните кофи на `storage.eop.bg` за последните дни; курсовете от `api.frankfurter.dev`; текущите процедури от `service.eop.bg` | временните `raw_*`; доменните таблици (`authorities`, `bidders`, `tenders`, `lots`, `contracts`, `amendments`, `parties`); обобщенията (`company_totals`, `authority_totals`, `flow_pairs`, `home_totals`, `sector_totals`, `facet_counts`) и `search_index`; `fx_rates`; `active_tenders`; служебните `refresh_lease`, `refresh_pending_window`, `refresh_verdict` |
| `sigma-registry` (`RegistryWorkflow`) | на същия тик, 5 минути по-късно | партидите и дневните промени в Търговския регистър | `registry_*` без `registry_requested_*`; `public_owned_eik` |
| декларации (`DeclarationContainer`) | дневен тик: в неделя винаги, в друг ден след неуспешен или твърде стар ход или при нови поискани партиди | регистъра на декларациите; корпуса и контролните точки в R2; снимка на живата база | лицата, връзките, поисканите партиди и имена (`registry_requested_companies`, `registry_requested_names`) и разписката `rp_generation` — цяло ново поколение, разменено наведнъж; след това `search_index` за фирмите и лицата, на части |
| `sigma-rebuild` (`RebuildWorkflow`) | само ръчно | поръчките, Търговския регистър и декларациите от начало; живия слот само за четене | **празния** слот: всички таблици, обобщенията от `scripts/precompute.sql`, `data_version` |

Подробности, които диаграмата не показва:

- **Обновяването пише направо в живия слот**, на поредица от отделни партиди, не наведнъж. Проверката на
  сумите (`integrity-gate`) е **след** записа: тя вдига сигнал и оставя прозореца за повторение, но не
  връща вече записаното ([integrity-gate.md](integrity-gate.md)).
- **Две обновявания не пишат едновременно** — пази ги `refresh_lease`. Регистърът има собствен lease.
- **Връзките между фирми** (`company_links`, `consortium_members`) се изчисляват само от
  `scripts/precompute.sql`, тоест при пълно изграждане или пълно преизчисление, не на всеки 6 часа.
- **Workflow `sigma-declarations`** е ръчното пускане на декларациите. Графикът вика Durable Object-а
  направо.
- **Внедряването също пише в D1**: миграциите, списъка на държавните дружества и регистрите на
  възложителите.

*Сверено с:* [apps/etl/src/index.ts](../apps/etl/src/index.ts),
[eop.ts](../apps/etl/src/eop.ts), [eop-catalog.ts](../apps/etl/src/eop-catalog.ts),
[registry.ts](../apps/etl/src/registry.ts), [declarations.ts](../apps/etl/src/declarations.ts),
[schedule.ts](../apps/etl/src/schedule.ts), [wrangler.toml](../apps/etl/wrangler.toml),
[packages/ingest/src/refresh.ts](../packages/ingest/src/refresh.ts),
[fx.ts](../packages/ingest/src/fx.ts), [scripts/refresh-slice.sql](../scripts/refresh-slice.sql),
[scripts/precompute.sql](../scripts/precompute.sql),
[scripts/rebuild-slot.mjs](../scripts/rebuild-slot.mjs),
[scripts/cacbg/fetch.mjs](../scripts/cacbg/fetch.mjs).

## Двата Worker-а

| Worker     | Роля                                                              |
| ---------- | ----------------------------------------------------------------- |
| `sigma`    | SSR explorer (`apps/web`) — чете D1 директно, edge-кешира HTML.    |
| `sigma-etl`| cron-задействани процеси (`apps/etl`) — пише в D1. Няма публичен адрес. |

## Внедряване и среди

```mermaid
flowchart TD
    PR["сливане в main"] -->|"staging"| DEP
    TAG["таг v*"] -->|"production"| DEP
    MAN["ръчно пускане"] -->|"избрана среда"| DEP

    subgraph DEP["GitHub Actions: deploy.yml"]
        direction TB
        PRE["проверка преди запис<br/>среда, слот, версия на данните"] --> SCH["схема: план и миграции"]
        SCH --> LST["списъци: държавни дружества,<br/>регистри на възложителите"]
        LST --> DW["web Worker"]
        DW --> DE["ETL Worker, Workflows и график"]
        DE --> CHK["проверка след внедряване"]
    end

    subgraph ENV["Една среда"]
        WEB["sigma"]
        ETL["sigma-etl"]
        PTR["SIGMA_D1_ID + SIGMA_D1_NAME<br/>сочат живия слот"]
        LIVE[("жив слот")]
        IDLE[("празен слот")]
        CRON["cron, UTC<br/>0 */6 * * * и 0 3 * * *"]
        PAUSE["пауза в R2<br/>control/scheduled-pause.json"]
    end

    DW --> WEB
    DE --> ETL
    PTR --> LIVE
    PTR -.->|"превключване: внедряване<br/>със сменена двойка"| IDLE
    WEB -->|"чете"| LIVE
    ETL -->|"пише"| LIVE
    ETL -.->|"ръчно изграждане"| IDLE
    CRON --> ETL
    PAUSE -.->|"задържа графика"| CRON
```

**Същото като текст.**

1. Сливане в `main` внедрява в staging, таг `v*` — в production, а ръчното пускане — в избраната среда.
2. Преди да запише нещо, внедряването проверява настройките на средата, че името и идентификаторът на
   базата са един и същ слот, версията на данните и че в момента не върви обновяване.
3. След това, в този ред: миграциите върху живия слот, списъците, web Worker-ът, ETL Worker-ът с
   неговите Workflows и график, проверката след внедряване. На staging неуспешна проверка проваля
   внедряването; на production само предупреждава.
4. Всяка среда има два постоянни D1 слота. Живият е този, към който сочи двойката `SIGMA_D1_ID` и
   `SIGMA_D1_NAME`; и двата Worker-а се внедряват с нея. Другият е за пълно изграждане и за връщане.
5. **Превключването** е внедряване на двата Worker-а със сменена двойка, не преместване на данни.
   Предишният слот остава, но вече не се обновява.
6. Графикът е по UTC: на всеки 6 часа обновяването и регистърът, в 03:00 дневният тик на декларациите. На
   staging минутата е 30, за да не удрят двете среди източниците едновременно. Докато върви ход на
   декларациите, шестчасовите ходове отстъпват, но най-много 8 часа от началото му.
7. Паузата е обект в R2 кофата на средата, който ETL-ът чете преди всяко пускане от графика. Тя изтича
   сама и не спира нито тръгнал ход, нито ръчно пускане.

| среда | Worker-и | слотове | как се внедрява |
|---|---|---|---|
| production | `sigma`, `sigma-etl` | `sigma-green`, `sigma-blue` | таг `v*` или ръчно |
| staging | `sigma-stage`, `sigma-etl-stage` | `sigma-stage-blue`, `sigma-stage-green` | сливане в `main` или ръчно |
| Dev2 (временна, за репетиция) | `sigma-dev2`, `sigma-etl-dev2` | `sigma-dev2-green`, `sigma-dev2-blue` | от оператор, извън `deploy.yml` |

За пускане с превключване има и трети, временен Worker — `sigma-rebuild-runner`. Той само изгражда празния
слот с новия код, няма график и няма връзка към D1
([production-cutover.md](runbooks/production-cutover.md)). Отделната „Production-v2“ в
[deploy.md](deploy.md#среди) е бъдеща и я няма на диаграмата. Кой слот е жив в момента, е настройка на
средата и не се вижда от кода.

*Сверено с:* [.github/workflows/deploy.yml](../.github/workflows/deploy.yml),
[apps/etl/wrangler.toml](../apps/etl/wrangler.toml),
[apps/etl/wrangler.rebuild-runner.toml](../apps/etl/wrangler.rebuild-runner.toml),
[apps/web/wrangler.jsonc](../apps/web/wrangler.jsonc),
[scripts/wrangler-render.mjs](../scripts/wrangler-render.mjs),
[scripts/deploy-preflight.mjs](../scripts/deploy-preflight.mjs),
[scripts/scheduled-pause.mjs](../scripts/scheduled-pause.mjs),
[apps/etl/src/index.ts](../apps/etl/src/index.ts) (`scheduled`),
[pause.ts](../apps/etl/src/pause.ts), [deploy.md](deploy.md). Състоянието в Cloudflare и GitHub не е
проверявано.

## Път на заявката

```mermaid
flowchart TD
    REQ["заявка към sigma"] --> CANON{"HTTPS и<br/>каноничен адрес?"}
    CANON -->|"не"| RED["301"]
    CANON -->|"да"| HLT{"/health?"}
    HLT -->|"да"| HRES["отчет, без кеш"]
    HLT -->|"не"| CSVL{"CSV над лимита?"}
    CSVL -->|"да"| R429["429"]
    CSVL -->|"не"| CACHE{"свежо копие в<br/>кеша на края?"}
    CACHE -->|"HIT"| OUT["отговор"]
    CACHE -->|"няма"| LIM{"лимит по маршрут:<br/>обобщения, търсене, асистент"}
    LIM -->|"над лимита"| R429
    LIM -->|"в лимита"| GATE["едно изобразяване на ключ,<br/>другите чакат него"]
    GATE --> ROUTE["маршрут и loader"]
    ROUTE -->|"страници и .data"| DB[("D1")]
    ROUTE -->|"договори, фирми, институции:<br/>CSV без филтър"| R2[("R2: CSV_CACHE")]
    R2 -->|"няма файл: изчисли и запиши"| DB
    ROUTE -->|"CSV с филтър<br/>и /plans.csv"| DB
    DB --> RES{"какъв е<br/>отговорът?"}
    R2 --> RES
    RES -->|"200 с s-maxage"| PUT["запис в кеша на края"] --> OUT
    RES -->|"404, 410, пренасочване<br/>или отказ от кеш"| WD["оттегляне: изтрий<br/>старото копие"] --> OUT
    RES -->|"друго"| OUT
```

**Същото като текст.** Стъпките са в реда, в който ги минава `respond`:

1. Заявка по HTTP или с неканоничен адрес получава 301. `OPTIONS` се отговаря веднага.
2. `/health` се отговаря преди кеша и никога не се записва.
3. Параметрите се свеждат до тези, които маршрутът чете, за да не създава излишен параметър нов ключ.
4. Ограничителят за CSV се проверява **преди** кеша.
5. Търси се свежо копие в кеша на края (Cache API). Ключът е пътят, допустимите параметри и етикетът на
   build-а, затова ново внедряване не чете старите копия. Заявки с `Cookie` или `Authorization` и частичните
   `.data?_routes=…` не ползват кеша. Намерено копие се връща веднага, без останалите ограничители.
6. Без копие се проверяват ограничителите за обобщения, търсене и асистент. Над лимита отговорът е 429.
7. За един ключ в рамките на един isolate се изобразява веднъж; едновременните заявки чакат резултата.
8. Loader-ът на маршрута чете D1. Само `/map` и `/trends` може да четат от реплика; всичко останало чете
   основната база.
9. `/contracts.csv`, `/companies.csv` и `/authorities.csv` без филтър се четат от R2 под ключ с версията на
   данните; ако файлът липсва, се изчислява от D1 и се записва. С филтър или без известна версия на данните се
   смятат при заявката. `/plans.csv` винаги се чете направо от D1, без R2.
10. Само отговор 200 с `s-maxage` и без `Set-Cookie` се записва в кеша на края, за най-много 6 часа. Страница
    без част от данните си се пази най-много 30 секунди.
11. **Оттегляне.** Ако новият отговор е 404, 410, пренасочване или изрично отказва кеширане, старото копие
    под същия ключ се изтрива, но само в текущия център на Cloudflare. Копие в друг център се обслужва до
    изтичането му. За пълно оттегляне — [release-rollback.md](runbooks/release-rollback.md#връщане-след-оттегляне).
12. Към браузъра страниците и `.data` тръгват с `max-age=0, must-revalidate`, а 5xx — с `no-store`.

| ограничител | заявки за 60 s | кога се проверява | ако самият ограничител не работи |
|---|---|---|---|
| CSV износ | 10 | преди кеша | пропуска |
| обобщения (начална, списъци, анализи, карта, връзки, договор) | 30 | само без копие в кеша | пропуска |
| търсене | 20 | само без копие в кеша | пропуска |
| предложения при търсене | 60 | само без копие в кеша | пропуска |
| асистент | 10 | след кеша; отговорите му не се кешират | отказва |

Броенето е на IPv4 адрес или на IPv6 мрежа /64.

*Сверено с:* [apps/web/workers/app.ts](../apps/web/workers/app.ts),
[cache-key.ts](../apps/web/workers/cache-key.ts), [edge-entry.ts](../apps/web/workers/edge-entry.ts),
[cache-fence.ts](../apps/web/workers/cache-fence.ts), [render-gate.ts](../apps/web/workers/render-gate.ts),
[rate-limit.ts](../apps/web/workers/rate-limit.ts) и четирите `*-rate-limit.ts` до него,
[health.ts](../apps/web/workers/health.ts), [csv-export.ts](../apps/web/app/lib/csv-export.ts),
[plans.csv.tsx](../apps/web/app/routes/plans.csv.tsx),
[read-session.ts](../packages/db/src/read-session.ts), [apps/web/wrangler.jsonc](../apps/web/wrangler.jsonc).

## Рендиране и сигурност (резюме)

- **Рендиране:** хибридно според повърхността — пре-рендиране за статичните страници, SSR + edge
  кеш за обемните детайлни/explorer страници, клиентски „острови" за интерактивните визуализации.
- **Сигурност:** приоритет интегритет ≈ наличност ≫ конфиденциалност (данните са публични). Read
  пътят остава read-only; строг CSP + security headers; D1 само с bound параметри.

Пълната обосновка и приетите компромиси — [ADR-0001](adr/0001-rendering-and-security.md).

## Решения (ADR)

Виж индекса в [`adr/README.md`](adr/README.md). Ключовите за v1: рендиране/сигурност (0001),
D1 като хранилище (0002), `value_flag` стойностна база (0003), CSP `style-src` (0004), blue/green
rollback (0005), dedup на двата източника (0006).

## Справочни документи

- [`core-scope.md`](core-scope.md) — доменен модел и речник на данните.
- [`etl.md`](etl.md) — ETL pipeline и емисията от ЦАИС ЕОП.
- [`etl-architecture.md`](etl-architecture.md) — **бъдещата** ETL архитектура (предложение).
- [`v1-implementation-plan.md`](v1-implementation-plan.md) — precompute слой и пагинация.
- [`integrity-gate.md`](integrity-gate.md) — reconciliation gate (hard asserts върху тоталите).
- [`deploy.md`](deploy.md) — деплой към Cloudflare.
- [`accessibility.md`](accessibility.md) — достъпност (WCAG 2.1 AA).
- [`spec/ai-assistant.md`](spec/ai-assistant.md) — спецификация на AI асистента (в кода; изключен, докато средата няма ключ и дневен таван).
