# Повредени данни или закъсняло обновяване

Кога: сайтът показва **грешни или липсващи данни** (сгрешени суми, изчезнали или удвоени договори, чужди
стойности), или данните са спрели да се обновяват. Наръчникът помага да спрете щетата, да изберете път за
връщане и да проверите резултата. Записите в production са на човека, който пуска production.

Първо вижте дали случаят няма собствен, по-кратък път:

| признак | наръчник |
|---|---|
| само обобщенията не съвпадат с договорите, или ход е паднал | [refresh-failure.md](refresh-failure.md) |
| публикувана е връзка или лице, които трябва да се свалят | [related-persons-suppression.md](related-persons-suppression.md) |
| `registry_feed_stale` | [registry-stale.md](registry-stale.md) |
| страници с 503 | [d1-overload.md](d1-overload.md) |
| грешката е дошла с ново пускане, а данните са здрави | [release-rollback.md](release-rollback.md) |

## Признаци

| къде | какво се вижда |
|---|---|
| `/health` | `runs.refresh.verdict` е `violation` или `unverified`; `unsettledWindows` над 0 повече от 6 часа; неочаквани `data.version` или `data.builtAt` |
| логовете на `sigma-etl` | `etl_integrity_violation` с името на проверката; `etl_integrity_unverified`; `etl_window_capped` или `etl_refresh_window_uncovered` (има дни, които обновяването не е покрило) |
| сайтът | съобщение, че обобщенията или търсенето липсват (`X-Sigma-Degraded: data`), което остава и след края на хода |
| външен сигнал | потребител или институция показва разлика с източника |

`verdict: ok` **не** изключва повреда. Проверката сравнява таблиците помежду им, не с източника: сгрешена
стойност, пренесена еднакво навсякъде, минава ([integrity-gate.md](../integrity-gate.md)).

## 1. Запишете състоянието, преди да променяте каквото и да е

```bash
curl -fsS https://sigma.midt.bg/health > ../health.json                 # извън хранилището
wrangler d1 time-travel info <жив слот>                          # bookmark на сегашното състояние
wrangler d1 execute <жив слот> --remote --command \
  "SELECT run_started_at, decided_at, verdict, checks, window_from, window_to FROM refresh_verdict ORDER BY decided_at DESC LIMIT 20"
wrangler d1 execute <жив слот> --remote --json --command \
  "SELECT link_key FROM interest_links WHERE status = 'suppressed'" > ../suppressed.json   # извън хранилището
node -p "JSON.parse(require('node:fs').readFileSync('../suppressed.json', 'utf8'))[0].results.length"
```

Последният ред трябва да даде число (и 0 е отговор). **При грешка не продължавайте:** след връщане този списък вече
го няма откъде да се вземе. „no such table: refresh_verdict“ значи само, че в този слот още няма проверен ход.

Запишете и часа по UTC, живия слот (`SIGMA_D1_NAME` на средата), един-два конкретни примера с очакваната
стойност от източника и **последния момент, в който данните със сигурност са били верни**. Без този момент
Time Travel не може да се избере разумно.

## 2. Спрете записите

1. **Задръжте графика**, после го **паркирайте** ([release-rollback.md](release-rollback.md#стъпки-в-този-ред),
   стъпка 2):

   ```bash
   node scripts/scheduled-pause.mjs set <кофа на средата> --hours 24 --reason "повредени данни"
   node scripts/scheduled-pause.mjs show <кофа на средата>      # трябва да каже „HELD until …“
   ```

   Паузата действа веднага, но не е гаранция: ако при тика R2 не отговори, ETL пуска хода. **Без паркиран график
   няма връщане.** Паркиран е, когато в Cloudflare → `sigma-etl` → Settings → Trigger Events няма cron.
2. **Спрете внедряванията и ръчните скриптове.** Откажете чакащите внедрявания на средата и предупредете
   всеки с токен за нея. **До раздел 4, стъпка 11 не пускайте Deploy с `component: site`, таг `v*` или „Re-run jobs“
   на такова внедряване:** всяко от тях връща графика преди сверката. За пълното изграждане са позволени само Deploy с
   `component: rebuild-runner` от Фаза 1, който не пипа `sigma-etl`, и тагът от Фаза 4.
3. **Оставете вървящите ходове да свършат. Не ги прекратявайте:** прекъснат ход оставя данните наполовина
   записани и забранява връщането, докато нов не завърши успешно.
4. **Докажете края на всеки процес, който пише в D1.** Гледа се последният му ход. Процес, който никога не е
   пускан, не пречи.

   | процес | тръгва | пише в | върви или чака, ако | успешен край |
   |---|---|---|---|---|
   | `sigma-refresh` | 00, 06, 12, 18 UTC; ръчно | живия слот | има инстанция в друго състояние (виж по-долу) | `Completed` и `etl_refresh_complete` в логовете |
   | `sigma-registry` | същият тик, чака 5 минути; ръчно | живия слот | същото | `Completed` и `registry_refresh_complete` в логовете |
   | декларации от графика | 03 UTC | живия слот | **не личи в списъка с потоци** | `accepted.json` носи `result.runId` от последния `etl_scheduled` с `job: "declarations"`, или по-късна `sigma-declarations` е `Completed` |
   | `sigma-declarations` | ръчно; ако вече върви ход от графика, следи него | живия слот | има инстанция в друго състояние | `Completed` |
   | `sigma-rebuild` | ръчно | слота, подаден при пускането | същото | `Completed` |
   | `sigma-rebuild-cutover` на временния Worker `sigma-rebuild-runner` | ръчно | слота, подаден при пускането. Помни живия слот отпреди превключването и **може да изтрие сегашния** | същото. След превключване Worker-ът и потокът са махнати ([Фаза 4](production-cutover.md#фаза-4--превключването-в-тих-прозорец), стъпка 1) и списъкът дава грешка | `Completed`; при махнат поток — записаният тогава `Completed` |
   | GitHub Deploy | таг `v*` или ръчно; на staging и при сливане в `main` | слота от настройките на средата: схема и списъци | в Actions има изпълнение `In progress`, `Queued` или `Waiting` (чака одобрение) | `Success`; отказ с „nothing was written“ също не е писал |
   | човек с токен: `import`, `load-eop`, `load-fx`, `ship-domain`, `ship-related-persons`, `related-persons-job`, `rebuild-slot`, `release-schema apply`, `sync-eop-catalog`, `d1-file.sh`, `wrangler d1 …` | ръчно | посочената база | системата не го показва; питайте всеки с токен | изпълнителят потвърждава изход 0 |

   Web Worker-ът не пише в D1. В staging имената на потоците са със `-stage`.

   ```bash
   for flow in sigma-refresh sigma-registry sigma-declarations sigma-rebuild sigma-rebuild-cutover; do
     echo "== $flow"
     wrangler workflows instances list "$flow"            # последният ход
     for status in queued running paused waiting waitingForPause; do
       echo "-- $status"
       wrangler workflows instances list "$flow" --status "$status"
     done
   done
   wrangler r2 object get <кофа на средата>/declarations/corpus-v2/accepted.json --remote --pipe
   ```

   Нищо не чака само ако и под петте състояния пише „No instances in workflow … matched the provided filters“.
   Грешка не е празен списък. Списъкът без филтър е само първата страница: ползвайте го за последния ход, не за
   доказателство, че няма по-стар чакащ. Ако в него няма ход от последния тик, добавете `--date-start <дата>`.

   Свършили са само `Completed`, `Errored` и `Terminated`; всяко друго състояние върви или чака. `Completed` със
   `skipped: "lease-held"` (`etl_refresh_lease_held`, `registry_lease_held`) не е успешен край: ходът само е
   отстъпил на друг.

**Връщане на слот или база е позволено само когато нищо не върви и не чака, последният ход на всеки ред има
успешен край и след това спрените връзки са [прочетени отново](#накрая-прочетете-спрените-връзки-отново).**
`Errored`, `Terminated`, `declarations_run_failed`, спрян контейнер, липсващ лог и „не знам“ не са успешен край. Тогава връщане няма:

- **Повторение има само за `sigma-refresh`, `sigma-registry` и `sigma-declarations`:**
  `wrangler workflows trigger <поток>`, до успешен край. Паузата и паркирането не го спират. След прекъсване нов ход
  може да отстъпи или да падне веднага; повторете след 30 минути.
- **`sigma-declarations` — само след раздел 4, стъпка 2** за живия слот **и проверката на образа** в края на стъпка 3.
  Ходът публикува връзките наново със списъците от образа на контейнера и би върнал спешно оттеглена връзка, която
  липсва в тях.
- **Ръчен запис и Deploy не се повтарят.** Прекъснат ръчен запис може вече да е стигнал до базата и второ пускане
  би го приложило два пъти. Пътят е поправка напред или пълно изграждане.
- Неуспешно изграждане: слотът, в който е писало, не става за връщане. Ново — по Фаза 2 на
  [production-cutover.md](production-cutover.md), до `Completed`.
- Ако успешен край не се постига: пълно изграждане в празния слот или поправка напред. Не пускайте изграждане,
  докато върви другият от двата потока за изграждане: нищо не им пречи да пишат в един и същ слот. Преди тага от
  Фаза 4 пуснете `listed` за неговия комит (раздел 4, стъпка 2).

Докато записите са спрени, сайтът продължава да показва сегашните данни. Режим „само за поддръжка“ няма.

### Накрая: прочетете спрените връзки отново

Списъкът от раздел 1 е отпреди края на вървящите ходове. Ход на декларациите, завършил след него, може да е спрял още
връзки. След доказания край на **всички** записи и преди всяко връщане прочетете същия жив слот още веднъж и добавете
новите ключове към първия списък:

```bash
wrangler d1 execute <жив слот> --remote --json --command \
  "SELECT link_key FROM interest_links WHERE status = 'suppressed'" > ../suppressed-live.json
node -e "
  const { readFileSync, writeFileSync } = require('node:fs');
  const [first, now] = ['../suppressed.json', '../suppressed-live.json'].map((file) =>
    JSON.parse(readFileSync(file, 'utf8'))[0].results.map((row) => row.link_key));
  const all = [...new Set([...first, ...now])];
  writeFileSync('../suppressed.json', JSON.stringify([{ results: all.map((link_key) => ({ link_key })) }]));
  console.log('first', first.length, 'now', now.length, 'all', all.length);"
```

Минава само при ред `first … now … all …`. При грешка връщане няма: първият списък остава какъвто е бил, повторете
двете команди. Ключ от първия списък не се маха, и когато вече не е спрян. Оттук нататък `suppressed.json` е общият
списък. **Сверка по раздел 3, направена преди това четене, не важи, също и подадената в плана като
`--target-checked yes`: повторете я цялата с общия списък.** Ако после нещо пак е писало в живия слот, повторете и
четенето, и сверката.

## 3. Изберете път за връщане

| положение | път | какво се губи |
|---|---|---|
| Договорите са верни, грешат само обобщенията | пълно преизчисление ([refresh-failure.md](refresh-failure.md#разминаване-което-не-се-лекува-само)) | нищо |
| Повредата е дошла **с превключване** на слот или след него, предишният слот е здрав и раздел 2 е изпълнен | **връщане на слота** ([release-rollback.md](release-rollback.md), стъпки 3–4) | всичко, записано след превключването, докато обновяването не го навакса |
| Живият слот е бил здрав до **известен момент** в срока на Time Travel, раздел 2 е изпълнен и **никога нищо не е оттегляно** (по-долу) | **Time Travel** (по-долу) | всички записи в базата след този момент |
| Грешен е самият източник или правилото за изчисление | поправка в кода, после пълно изграждане и превключване ([production-cutover.md](production-cutover.md)) | нищо, но трае часове |
| Няма успешен край по раздел 2 или не е ясно кога е започнало | пълно изграждане; не гадайте момент за Time Travel | нищо, но трае часове |

### Първо: оттеглените данни

Сверката важи само с общия `suppressed.json` от
[края на раздел 2](#накрая-прочетете-спрените-връзки-отново). Направена по-рано, тя е предварителна и се повтаря.

Копието връща всичко, оттеглено след **неговия** момент. За Time Travel важи само условието му по-долу. При слот
моментът е този, в който той е спрял да се обновява, и може да е много преди последния здрав момент. Намерете го:

```bash
wrangler d1 execute <предишен слот> --remote --command \
  "SELECT (SELECT built_at FROM data_version WHERE id = 1) AS built, (SELECT refreshed_at FROM home_totals WHERE id = 1) AS procurement, (SELECT COUNT(*) FROM sqlite_master WHERE name = 'rp_generation') AS has_persons"
wrangler d1 execute <предишен слот> --remote --command \
  "SELECT MAX(published_at) AS persons FROM rp_generation"      # само ако has_persons е 1
git rev-parse --is-shallow-repository                         # false
git fetch origin main
SINCE=<секунда преди момента на копието, напр. 2026-01-31T04:59:59Z>
BASE=$(git rev-list -1 --first-parent --before="$SINCE" FETCH_HEAD); echo "$BASE"   # празно: спрете
git log -p --diff-merges=separate --full-history --no-follow --text --no-color --no-ext-diff --no-textconv \
  --format= "$BASE"..FETCH_HEAD -- scripts/cacbg/link-suppressions.jsonl scripts/cacbg/link-corrections.jsonl
```

Командата показва всичко, влязло в `main` след копието, също и оттегляне, записано в клон **преди** него и слято
след него. Само по датата на записа (`git log --since`) то се пропуска.

Ако `built` е след превключването, слотът вече е изграден наново и не е предишният: не го връщайте. Ако
`has_persons` е 0 или `persons` е празно, моментът за лицата е `built`. Вземете по-ранния от `procurement` и `persons`.
Датата в `SINCE` е точно в този вид: при неразбрана дата git не дава грешка, а празен отговор.

- **Слот:** преди превключването сверете самия него за **всички** действащи оттегляния, не само за новите. Редът на
  корекция е еднократен и се трие след внедряването, затова се взема цялата история на двата списъка:

  ```bash
  git log -p --diff-merges=separate --full-history --no-follow --text --no-color --no-ext-diff --no-textconv \
    --format= FETCH_HEAD -- \
    scripts/cacbg/link-suppressions.jsonl scripts/cacbg/link-corrections.jsonl | LC_ALL=C sed -n 's/^+[^{]*{/{/p' > ../withdrawn.jsonl
  echo "${PIPESTATUS[@]}"                                 # 0 0; иначе спрете: историята не е прочетена
  ```

  При празен файл сверете само ключовете от `suppressed.json`. Иначе сверете `../withdrawn.jsonl` с ключовете на
  **предишния** слот (те отиват в `../built.json`) по
  [production-cutover.md](production-cutover.md#фаза-4--превключването-в-тих-прозорец), Фаза 4, стъпка 2, от командата
  за `../built.json` нататък: за **всяка** `key_version`, със солта от нейната версия. Всеки намерен ключ и всеки ключ
  от `suppressed.json` трябва там да е `suppressed` или да липсва. За всеки друг пуснете в предишния слот команда 1 от
  [спешното спиране](related-persons-suppression.md#urgent-takedown-cannot-wait-for-a-ship) и сверете наново. Изключение
  е само спиране, махнато нарочно от `link-suppressions.jsonl`. Ако някоя сол не е достъпна или версия не е сверена,
  не превключвайте.

  Спряната връзка не стига: сумата ѝ в търсенето и името на роднината в профилите се пазят отделно, а спирането на
  ръка не ги променя. Затова **винаги**, и когато всички ключове вече са `suppressed`, пуснете в предишния слот
  команди 2 и 3 оттам. Ако команда 2 даде грешка или команда 3 не даде три нули, не превключвайте. Само слот изобщо
  без таблица `interest_links` няма какво да чисти. В по-стар слот може да липсва само `person_relatives` или `company_links`
  (`SELECT name FROM sqlite_master WHERE name IN ('person_relatives', 'company_links')`): тогава махнете от двете
  команди единствено частите за липсващата таблица, останалите са задължителни.
- **Time Travel:** копието не може да се прегледа предварително, а кога едно оттегляне е стигнало точно до тази база,
  не е записано никъде накуп. Затова Time Travel е допустим **само ако никога нищо не е оттегляно или коригирано**:
  - общият `suppressed.json` от края на раздел 2 е с 0 реда (`all 0`) и не е имало спешно спиране
    направо в базата, дори вече отменено;
  - двата списъка са били празни винаги, а не само сега. От пълен checkout:

    ```bash
    git rev-parse --is-shallow-repository                 # false
    git fetch origin main
    git log -p --diff-merges=separate --full-history --no-follow --text --no-color --no-ext-diff --no-textconv \
      --format= FETCH_HEAD -- \
      scripts/cacbg/link-suppressions.jsonl scripts/cacbg/link-corrections.jsonl | grep '^[-+][^-+]'
    echo "${PIPESTATUS[@]}"                               # 0 1 и нито един ред над него
    ```

    `0 1` значи, че git е прочел историята и в нея няма нито един добавен или махнат ред. Всеки друг отговор е отказ.

  Има ли дори едно оттегляне или корекция, Time Travel няма, колкото и старо да е то: пътят е пълно изграждане
  ([production-cutover.md](production-cutover.md)): то прилага списъците от своя комит, а спряното сверява Фаза 4, стъпка 2.
- **Несверен ключ, друго оттеглено съдържание или съмнение:** спрете и следвайте
  [„Връщане след оттегляне“](release-rollback.md#връщане-след-оттегляне) вместо обичайните стъпки.

### Връщане на слот или Time Travel

- **Слотът е по-безопасният избор, когато е възможен:** нищо не се презаписва, а повреденото състояние остава
  за разследване. Предишният слот обаче не се обновява след превключването и трябва да се догони (раздел 4).
- **Данните и кодът се връщат заедно,** ако версията на данните е различна: `data_version` на слота трябва да
  е тази, с която работи върнатият web.
- **Time Travel връща цялата база,** не една таблица. Връщат се и лицата, регистърът, журналът на
  миграциите, спешните спирания, присъдите и lease-ът на обновяването. Ако след избрания момент е приложена
  миграция, сегашният код може да не работи със старата схема.
- **Срокът на Time Travel** зависи от плана в Cloudflare: 7 дни при безплатния и 30 дни при платения според
  помощта на wrangler. Кой важи за нашия акаунт, не е записано в хранилището — проверете преди решението.

### Time Travel, стъпка по стъпка

1. Уверете се, че раздел 2 още важи. Запишете два bookmark-а:

   ```bash
   wrangler d1 time-travel info <жив слот>                       # сегашният: обратният път
   wrangler d1 time-travel info <жив слот> --timestamp=<час по UTC, напр. 2026-01-31T05:00:00Z>
   ```

2. Втори човек потвърждава името на базата, момента и какво се губи.
3. Възстановете. Командата работи само върху отдалечената база и **не приема `--remote`** (проверено с
   wrangler 4.173.1):

   ```bash
   wrangler d1 time-travel restore <жив слот> --bookmark=<bookmark>
   ```

   При грешка или прекъсната връзка не продължавайте, докато примерите от раздел 1 не покажат коя версия на
   данните е в базата.
4. Сверете схемата с кода:

   ```bash
   SIGMA_D1_ID=<id на живия слот> SIGMA_D1_NAME=<жив слот> node scripts/wrangler-render.mjs apps/web/wrangler.jsonc
   node scripts/release-schema.mjs plan <жив слот>               # „0 to mark, 0 to apply, 0 refused“ и „OK“
   ```

   При друг отговор ETL остава паркиран до поправка напред.

## 4. Проверете и пуснете отново

Графикът остава паркиран до стъпка 11.

1. Проверете на ръка примерите от раздел 1 направо в базата, преди да ги търсите на сайта.
2. **Спешните оттегляния и корекции да са във внедрения ETL.** Ходът на декларациите строи връзките наново с кода и
   списъците от **своята** версия. Прочетете и слота, който ще обслужва:

   ```bash
   wrangler d1 execute <слот, който ще обслужва> --remote --json --command \
     "SELECT link_key FROM interest_links WHERE status = 'suppressed'" > ../suppressed-2.json
   ```

   Вижте какво е внедрено. С `--json`, защото без него SHA е съкратен:

   ```bash
   wrangler deployments status --name sigma-etl           # id на обслужващата версия; трябва да е една
   wrangler versions view <version-id> --name sigma-etl --json | node -p \
     "JSON.parse(require('node:fs').readFileSync(0, 'utf8')).resources.bindings.filter((b) => ['SIGMA_SOURCE_COMMIT', 'DB'].includes(b.name))"
   ```

   Сверете двата списъка на този комит: в bash, от корена на пълен checkout, със `SUPPRESSION_SALT` и
   `SUPPRESSION_KEY_VERSION` на средата:

   ```bash
   listed() {                                             # <пълен SHA> [<комит на поправка на входа> …]
     local fix lists=(scripts/cacbg/link-suppressions.jsonl scripts/cacbg/link-corrections.jsonl)
     [[ $1 =~ ^[0-9a-f]{40}$ ]] || { echo 'STOP: иска се пълен SHA'; return 1; }
     git fetch origin main || { echo 'STOP: main не е изтеглен'; return 1; }
     git cat-file blob "$1:${lists[0]}" > ../etl-list.jsonl || { echo 'STOP: списъкът не се чете'; return 1; }
     git diff --quiet --no-ext-diff --no-textconv "$1" FETCH_HEAD -- "${lists[@]}" || { echo 'STOP: списъците не са като в main'; return 1; }
     [ -z "$(git rev-list --full-history "$1"..FETCH_HEAD -- "${lists[1]}" || echo error)" ] || { echo 'STOP: в main има по-нова корекция'; return 1; }
     for fix in "${@:2}"; do
       git merge-base --is-ancestor "$fix" "$1" || { echo "STOP: поправката $fix не е в този комит"; return 1; }
     done
     git log -p --diff-merges=separate --full-history --no-follow --text --no-color --no-ext-diff --no-textconv \
       --format= "$1" -- "${lists[1]}" | LC_ALL=C sed -n 's/^+[^{]*{/{/p' > ../etl-corrections.jsonl
     node -e "
       const { readFileSync } = require('node:fs');
       const salt = process.env.SUPPRESSION_SALT;
       const stopped = (file) => JSON.parse(readFileSync(file, 'utf8'))[0].results.map((row) => row.link_key);
       import('./scripts/cacbg/suppressions.mjs').then((m) => {
         const known = new Set(m.loadSuppressions('../etl-list.jsonl', salt).map((e) => e.fp));
         const fixed = new Set(readFileSync('../etl-corrections.jsonl', 'utf8').split('\n').filter((line) => line.trim())
           .map((line) => JSON.parse(line)).filter((row) => String(row.key_version) === m.SUPPRESSION_KEY_VERSION).map((row) => row.fp));
         const keys = ['../suppressed.json', '../suppressed-2.json'].flatMap(stopped);
         const unlisted = [...new Set(keys)].filter((key) => known.has(m.fingerprint(key, salt)) === false);
         const corrected = unlisted.filter((key) => fixed.has(m.fingerprint(key, salt)));
         const missing = unlisted.filter((key) => corrected.includes(key) === false);
         for (const key of corrected) console.log('CORRECTED', key);
         for (const key of missing) console.log('MISSING', key);
         if (corrected.length && process.argv[1] === '0') throw new Error('STOP: подайте комита на поправката на входа');
         if (missing.length) process.exitCode = 1;
         else console.log('checked', keys.length);
       });" "$(($# - 1))" && echo "fixes $(($# - 1))"
   }
   listed <пълен SHA от SIGMA_SOURCE_COMMIT> <комит на поправката> …
   ```

   Минава само при `checked` и `fixes` с броя на всички корекции:

   - **Оттегляне:** всяко записано при вас има ред в `link-suppressions.jsonl`. `checked` доказва това само за
     връзките, спрени в базата.
   - **Корекция:** редът в `link-corrections.jsonl` само я обяснява на одита и **не спира** грешната връзка. Спира я
     поправката на входа (кодът или данните, които я носят). Подайте комита ѝ в `main` за всяка корекция. Връзка,
     спряна на ръка и после поправена, излиза като `CORRECTED`: тя **не** се добавя в `link-suppressions.jsonl`, защото
     вече не се строи и редът би спрял зареждането. За всяка `CORRECTED` уверете се, че точно подаденият комит поправя
     нейния вход и че негов тест доказва, че връзката не се строи. Ред под друга `key_version` не се признава: запишете
     корекцията наново под сегашната.
   - **Друг произход:** и одитът на хода записва `suppressed` за връзка, която не потвърждава, а нарочно отменено
     спиране остава `suppressed` до следващия ход. От базата това не личи, затова правилото е едно: всяка `MISSING`
     получава ред в `link-suppressions.jsonl`, все едно е спряна на ръка. Връзката остава скрита, а не загубена: редът
     се преглежда в стъпка 12. Ако зареждането откаже реда, защото връзката вече не се строи, не го заобикаляйте: ETL
     остава паркиран, а пътят е пълно изграждане.
   - `STOP` заради ред, добавен или изтрит в `main` след внедряването, е нарочен: внедрете ETL от сегашния `main`.

   При липса, `MISSING` или `STOP`: ред в списъка или поправка на входа по
   [related-persons-suppression.md](related-persons-suppression.md), сливане в `main` и внедряване по стъпка 3.
   **Дотогава не пускайте `sigma-declarations` и не връщайте графика.**
3. **ETL да пише в слота, който обслужва.** `wrangler rollback` сменя базата само на web. Прочетете по същия начин
   `DB` на `sigma`. Ако е като на `sigma-etl` и стъпка 2 е минала, внедряване не е нужно: минете на
   проверката на образа в края на тази стъпка. Иначе внедрете ETL **с паркиран график**.

   GitHub Deploy не става: `deploy.yml` не подава `SIGMA_ETL_SCHEDULE` и винаги връща графика. Остава ръчното
   внедряване от [deploy.md](../deploy.md), от чист checkout, с Docker, токена на production, `SUPPRESSION_SALT` и
   `SUPPRESSION_KEY_VERSION`. **С паркиран график то не е пробвано.**

   Първо изберете комита: той трябва да смята **версията на данните в слота**.

   ```bash
   wrangler d1 execute <слот, който ще обслужва> --remote --command "SELECT version FROM data_version WHERE id = 1"
   git show FETCH_HEAD:packages/db/data-version.json | grep '"version"'          # main
   ```

   - **Същата като в `main`:** комит от `main` с поправките и със сегашните списъци.
   - **Друга** (след връщане от голяма промяна): кодът от `main` не може да пише в този слот и проверката по-долу
     отказва. Вземете комита, до който е върнат web: неговият ETL е писал в слота. Става само ако `listed` минава за
     него и `git diff <SHA от SIGMA_SOURCE_COMMIT> <SHA за внедряване> -- apps/etl/wrangler.toml` не показва разлика в
     `[[migrations]]`: миграция на Durable Object не се връща.
   - **Няма такъв комит:** ETL остава паркиран, а слотът обслужва без обновяване. Стъпки 4, 5 и 11 отпадат; никой
     `sigma-*` ход не се пуска на ръка. Обновяването се връща с ново пълно изграждане в другия слот и превключване
     ([production-cutover.md](production-cutover.md)). То изтрива повреденото състояние там: запазете преди това
     нужното за разследването.

   Изпълнявайте ред по ред:

   ```bash
   env | grep '^SIGMA_'                                   # празно
   listed <SHA за внедряване> <комит на поправката> …     # checked и fixes
   git checkout --detach <SHA за внедряване>
   git status --porcelain                                 # празно
   pnpm install --frozen-lockfile
   export SIGMA_D1_ID=<id на слота> SIGMA_D1_NAME=<слот> SIGMA_ETL_SCHEDULE=off
   export SIGMA_SOURCE_COMMIT=$(git rev-parse HEAD)
   node scripts/wrangler-render.mjs apps/web/wrangler.jsonc
   node scripts/deploy-preflight.mjs production           # „production OK“
   node scripts/release-schema.mjs plan "$SIGMA_D1_NAME"  # „0 to mark, 0 to apply, 0 refused“ и „OK“
   node scripts/wrangler-render.mjs apps/etl/wrangler.toml
   grep '^crons' apps/etl/wrangler.deploy.toml            # crons = []
   loaded=yes
   for list in seed-state-owned seed-authority-registers; do   # само списъците на този комит: по-старият няма втория
     [ ! -f "scripts/$list.sql" ] || bash scripts/d1-file.sh "$SIGMA_D1_NAME" "../../scripts/$list.sql" || loaded="STOP: $list"
   done
   echo "$loaded"
   [ "$loaded" = yes ] && pnpm --filter @sigma/etl run deploy
   ```

   При друг отговор спрете: ETL остава паркиран до поправка напред, а стъпки 4, 5 и 11 чакат. Накрая, и след
   грешка при внедряването, прочетете отново версията на `sigma-etl` и пуснете `listed` за **действително**
   внедрения SHA. `DB` трябва да е id-то на слота, а в Trigger Events да няма cron.

   **Проверка на образа — преди всяко пускане на `sigma-declarations`,** и без ново внедряване, и при повторение по
   раздел 2. Ходът работи от образа на контейнера, а wrangler качва първо Worker-а и чак после образа: прекъснато
   внедряване оставя нов SHA със стар образ и стари списъци (по кода на wrangler, не е пробвано):

   ```bash
   wrangler containers list                               # id на контейнера на sigma-etl
   wrangler containers info <id> --json
   ```

   Трябва да няма `active_rollout_id`, а образът да е този от лога на внедряването на проверения SHA, което е
   завършило без грешка. Ако логът липсва, внедряването е прекъснато или не сте сигурни, не пускайте
   `sigma-declarations`: първо внедрете ETL наново по тази стъпка.
4. **Догонете целия период**, и след слот, и след Time Travel. Обичайният ход стига най-много 21 дни назад и
   записва като дължим само отрязания прозорец: по-старите дни се губят без следа. Нека N е броят дни от 3 дни
   преди момента на копието до днес, включително. Ако N е над 21:

   ```bash
   wrangler workflows trigger sigma-refresh '{"maxWindowDays": <N>}'
   ```

   Колко дни издържа един ход, не е проверено. На части, от най-старата:
   `'{"today": "<последен ден на частта>", "maxWindowDays": <дни>}'`. `import.mjs` не е път към обслужвана база
   ([etl.md](../etl.md)).

   **Продължете към следващата част само ако** `etl_refresh_complete` на този ход в логовете на `sigma-etl` показва:
   - `from` и `to` без дупка спрямо предишната част. Ако `from` е по-късно от нужното, добавете по-голям
     `lookbackDays`;
   - `capped: false`, `integrity: "ok"` и `uncoveredWindows: 0`;
   - `staged` над 0. Ако източникът отказва всеки ден с 403, ходът пак няма непокрити прозорци, но `staged` е 0.

   **Тези условия не доказват отделните дни.** Вижте ги в `wrangler workflows instances describe sigma-refresh <id>`,
   стъпките `ingest-storage-eop-bucket:<ден>`. Всеки ден с `found: false` или с 0 в `baseContracts`, `baseTenders`,
   `baseAmendments` или `ocdsContracts` е **непокрит**, докато не го сверите с
   `https://storage.eop.bg/open-data-<ден>/` и с ЦАИС ЕОП: файл с непознато име се прескача без никакъв сигнал.
   Ако източникът има данни, които ходът не е взел, повторението не помага: нужна е поправка в кода, а графикът
   остава паркиран. Без `etl_refresh_complete` в логовете частта се повтаря. При N до 21 същото важи за обичайния ход.
5. Пуснете и един обичаен ход: `wrangler workflows trigger sigma-refresh`. Очаква се `etl_refresh_complete` с
   `integrity: "ok"`, `capped: false` и `activeTenders.ok: true`; това не доказва догонването. При `ok: false` или
   липсващо `activeTenders` списъкът с активните поръчки може да е наполовина записан, а `/health` не го показва:
   пуснете хода отново и **не връщайте графика, докато не стане `true`**. Ако повредата се върне, причината е в
   източника или в кода: спрете отново и минете на пълно изграждане. После обновете лицата:
   `wrangler workflows trigger sigma-declarations`, до `Completed` (часове). Веднага след него пуснете сверката на
   връзките от стъпка 10: тя показва дали поправена връзка все пак е построена и публикувана.
6. `/health`: `status` и `verdict` са `ok`, `verifiedAt` е от този ход, `unsettledWindows` е 0.
   Това **не** доказва, че няма пропуснати дни. И стъпка 4 не доказва пълнота докрай: втори файл от същия вид за
   деня се пропуска и при ненулев брояч, затова сверете с източника и броя на файловете за всеки ден.
7. `node scripts/post-deploy-check.mjs https://sigma.midt.bg --commit <sha на обслужвания web код> --strict`.
8. **Кешът.** Връщането на данните не чисти страниците в кеша на края: те стоят до изтичането си, най-много 6
   часа. Изчистете кеша на зоната ([release-rollback.md](release-rollback.md#стъпки-в-този-ред), стъпка 5).
9. **CSV.** `/contracts.csv`, `/companies.csv` и `/authorities.csv` без филтър са файлове в R2 с ключ от
   `home_totals.refreshed_at`; ходът мести ключа. `/plans.csv` се чете направо от D1. Изтеглете и четирите
   (`/plans.csv` и с `?tab=plans`) и проверете примерите. Ако повредата е била в първите три, минете и
   [проверката на CSV](release-rollback.md#проверка-на-csv-след-превключване).
10. Проверете на сайта примерите, началната страница, един договор, една фирма, една институция и търсенето.
    Накрая докажете, че никоя оттеглена или коригирана връзка не е публикувана отново и не е останала с друг статус,
    при който още личи в профила: трябва да е `suppressed` или да я няма. Празен резултат от заявката в
    стъпка 2 не го доказва. Редът на корекция е еднократен и се трие след внедряването, затова корекциите се вземат от
    историята на списъка. От пълен checkout на внедрения SHA, със същите `SUPPRESSION_*`. Не съкращавайте
    флаговете: без тях личните настройки на git могат да скрият ред, записан или махнат при сливане:

    ```bash
    git fetch origin main
    git log -p --diff-merges=separate --full-history --no-follow --text --no-color --no-ext-diff --no-textconv \
      --format= HEAD FETCH_HEAD -- scripts/cacbg/link-corrections.jsonl | LC_ALL=C sed -n 's/^+[^{]*{/{/p' > ../corrections.jsonl
    echo "${PIPESTATUS[@]}"                               # 0 0; иначе спрете: историята не е прочетена
    wrangler d1 execute <обслужван слот> --remote --json --command \
      "SELECT link_key, status FROM interest_links WHERE status <> 'suppressed'" > ../published.json
    node -e "
      const { readFileSync } = require('node:fs');
      const shallow = require('node:child_process').execSync('git rev-parse --is-shallow-repository', { encoding: 'utf8' });
      if (shallow.trim() !== 'false') throw new Error('STOP: непълен клон, историята на корекциите липсва');
      const salt = process.env.SUPPRESSION_SALT;
      const keys = (file) => JSON.parse(readFileSync(file, 'utf8'))[0].results.map((row) => row.link_key);
      import('./scripts/cacbg/suppressions.mjs').then((m) => {
        const saved = new Set([...keys('../suppressed.json'), ...keys('../suppressed-2.json')]);
        const version = m.SUPPRESSION_KEY_VERSION;
        const rows = ['scripts/cacbg/link-suppressions.jsonl', '../corrections.jsonl'].flatMap((file) =>
          readFileSync(file, 'utf8').split('\n').filter((line) => line.trim()).map((line) => JSON.parse(line)));
        if (rows.length > 0 && [salt, version].some((value) => (value || '') === '')) throw new Error('STOP: липсва SUPPRESSION_SALT или SUPPRESSION_KEY_VERSION');
        const listed = new Set(rows.filter((row) => String(row.key_version) === version).map((row) => row.fp));
        const shown = JSON.parse(readFileSync('../published.json', 'utf8'))[0].results;
        const published = shown.filter((row) => row.status === 'published');
        const back = shown.map((row) => row.link_key).filter((key) => saved.has(key) || (listed.size > 0 && listed.has(m.fingerprint(key, salt))));
        for (const key of back) console.log('REPUBLISHED', key);
        if (back.length || published.length === 0) process.exitCode = 1;
        console.log('published', published.length, 'back', back.length, 'key_version', version, 'listed', listed.size);
        console.log('all versions', [...new Set(rows.map((row) => String(row.key_version)))].join(' '));
      });"
    ```

    Минава само при изход 0, `back 0` и брой `published`, близък до обичайния. Нула публикувани също е грешка.
    Числото `listed` е броят на различните отпечатъци под `key_version`. Командата сверява само тази версия:
    повторете само `node -e` за **всяка** друга от `all versions`, със `SUPPRESSION_SALT` и `SUPPRESSION_KEY_VERSION` от нея, до `back 0`
    за всички. Файловете не се променят. Сборът на `listed` трябва да отговаря на оттеглянията и корекциите, които
    водите. С грешна сол също излиза `back 0`: солта на всяка версия трябва да е доказана, както е описано в
    [production-cutover.md](production-cutover.md#фаза-4--превключването-в-тих-прозорец), Фаза 4, стъпка 2. Без пълна
    сверка не връщайте графика.
    `REPUBLISHED` значи: спрете връзката по [related-persons-suppression.md](related-persons-suppression.md), не връщайте
    графика и повторете от стъпка 2.
11. **Върнете графика.** Първо прочетете пак версията на `sigma-etl` и пуснете `listed` за нея, със същите
    условия като в стъпка 2 и с правилния `DB`. После, в нова обвивка без `SIGMA_*`:

    ```bash
    SIGMA_D1_ID=<id на живия слот> SIGMA_ETL_SCHEDULE=on node scripts/wrangler-render.mjs apps/etl/wrangler.toml
    grep -E '^name|^crons' apps/etl/wrangler.deploy.toml   # първият name е "sigma-etl"; два cron-а
    pnpm --filter @sigma/etl exec wrangler triggers deploy --config wrangler.deploy.toml
    node scripts/scheduled-pause.mjs clear <кофа на средата>
    ```

    Проследете първия тик в 00, 06, 12 или 18 UTC, в който няма ход на декларациите. В логовете трябва да има
    `etl_scheduled` без `skipped` за `refresh` и за `registry`, после `etl_refresh_complete` и
    `registry_refresh_complete`. Тикът в 03 UTC не доказва нищо: в него може да няма събитие и при работещ график.
    Ако `etl_scheduled` липсва, вижте графика и грешките при стартиране; `/health` още ще показва `ok`.
12. Запишете какво е станало, откога докога са били грешни публичните данни и какво би го хванало по-рано.
    Изтрийте `../suppressed.json`, `../suppressed-live.json`, `../suppressed-2.json`, `../published.json`,
    `../corrections.jsonl`, `../withdrawn.jsonl`, `../built.json`, `../live.json`, `../etl-list.jsonl` и
    `../etl-corrections.jsonl`: в тях има ключове или отпечатъци на лица. Изтрийте и `../health.json`.
    Прегледайте редовете, добавени в стъпка 2 само заради `MISSING`. Ред се маха с отделна промяна, ако записите ви
    показват, че никой не е искал спирането: следващият ход на декларациите проверява връзката наново.

## Закъсняло обновяване

Най-тихият случай е графикът изобщо да не тръгне. Тогава няма ход, който да се оплаче:

| източник | какво казва, когато обновяването не тръгне |
|---|---|
| `/health` | `status` и `verdict` остават `ok`, `unsettledWindows` остава 0. Само `verifiedAt` и `verdictAt` остаряват, без извод от това |
| `post-deploy-check` | печата `verifiedAt`, но не го сравнява с часовника; върви само при внедряване |
| `sigma-etl` | при пауза пише `etl_scheduled` със `skipped: "paused"`, при ход на декларациите — `declarations_running`, при неуспешно пускане — грешка. Ако cron-ът не се задейства, не пише нищо |
| `registry_feed_stale` | нищо: и тази проверка тръгва от същия график |

`publishedAt` и `data.generation` не са сигнал за успешен ход: местят се още в началото на записа.
`data.asOf` е датата на последния договор и може да стои на място и при редовно обновяване.

Проверката сравнява `verifiedAt` с часовника и само чете:

```bash
curl -fsS https://sigma.midt.bg/health | node scripts/refresh-freshness.mjs --max-age-hours <часове>
```

| резултат | изход | значение |
|---|---|---|
| `on-time` | 0 | последният проверен ход е в срока |
| `late` | 1 | по-стар е от срока |
| `missing` | 1 | в този слот още няма проверен ход; очаквано само между превключването и първото обновяване |
| `unreadable` | 2 | времето не се чете или е в бъдещето |
| `unknown` | 2 | базата не е отговорила или това не е отчет от `/health`; повторете |

Срокът няма стойност по подразбиране, защото е решение на собственика (по-долу). **Нищо не пуска проверката
само и нищо не изпраща известие**; дали в Cloudflare има настроено известие, не е проверено.

При `late` или `missing`:

1. `node scripts/scheduled-pause.mjs show <кофа на средата>` — забравена пауза?
2. `wrangler workflows instances list sigma-refresh` — има ли ходове и как завършват? Паднал ход →
   [refresh-failure.md](refresh-failure.md).
3. Има ли `etl_scheduled` в логовете около 00, 06, 12 и 18 UTC? Ако няма, вижте графика на Worker-а в
   Cloudflare: може да е паркиран след връщане.
4. Ходовете завършват, но `verifiedAt` не мърда: проверката не минава (`verdict`) или източникът не дава нищо
   (`etl_zero_ingest`; такъв ход не сменя присъдата).
5. Пуснете обновяване на ръка и проверете отново.

**Предложен тест на сигнала (не е правен):** на Stage, след разрешение, пауза за по-дълго от избрания срок;
проверката трябва да мине от `on-time` в `late`, а след махане на паузата и един ход — обратно.

## Цели — проект за избор от собственика

**Това са предложения, не поети ангажименти.** Нито една стойност не е приета. Постоянно
измерване няма, а за последната цел няма и готова мярка.

| цел | предложение | основание | как се мери | роля |
|---|---|---|---|---|
| Свежест на поръчките | последният проверен ход е отпреди най-много 14 часа | графикът е на 6 часа, а ход на декларациите може да измести един тик, т.е. до 12 часа е нормално | `/health` → `verifiedAt`, с проверката по-горе | дежурен оператор |
| Успешни обновявания | поне 95% от ходовете за 30 дни са с `ok` | допуска единични откази на източника | редовете в `refresh_verdict` (пазят се 90 дни) спрямо очакваните тикове; паднал преди проверката ход няма ред | отговорник за данните |
| Свежест на регистъра | при дължими проходи последният завършен е отпреди най-много 2 дни | `registry_feed_stale` също чака 48 часа | заявката под таблицата; не е в `/health` | отговорник за данните |
| Свежест на лицата и връзките | публикувани преди най-много 8 дни | ходът е седмичен, плюс един ден за повторение | `/health` → `relatedPersonsPublishedAt` | отговорник за данните |
| Наличност на сайта | 99,5% от заявките за месец не са 5xx | начална стойност; няма измерена база | полето `status` в дневника на заявките; колко дълго се пазят логовете, не е проверено | дежурен оператор |
| Спиране на записите при повреда | до 1 час от потвърждението до края на последния запис | начална стойност; ход на декларациите от графика не може да се спре и може да я надхвърли | **днес няма мярка**: краят на последния ход се записва на ръка от раздел 2 | дежурен оператор |

`changesThrough` в `/health` не мери напредъка на регистъра: показва докога са **насрочени** дните, дори нито един
да не е обработен. `setAt` на паузата показва кога е зададена, не кога е свършил последният запис. Действителният
напредък на регистъра:

```bash
wrangler d1 execute <жив слот> --remote --command \
  "SELECT MAX(completed_at) AS last_done, SUM(completed_at IS NULL AND due_on <= date('now')) AS due, MIN(CASE WHEN completed_at IS NULL THEN day END) AS oldest_open FROM registry_entry_passes"
```

Собственикът решава: приема ли всяка цел, с каква стойност, кой изпълнява ролята и дали да има автоматична
проверка с известие.

## Ред за ескалация — проект

Само роли; кой ги изпълнява и как се намира, се пази извън публичното хранилище.

| стъпка | кога | роля | какво прави |
|---|---|---|---|
| 1 | при всеки признак | дежурен оператор | записва състоянието, спира записите при потвърдена повреда |
| 2 | веднага след това | отговорник за данните | определя обхвата, последния верен момент и предлага път |
| 3 | преди Time Travel, превключване или пълно изграждане в production | собственик на продукта | одобрява пътя и приема какво се губи |
| 4 | ако са засегнати лица или оттеглени данни | отговорник за личните данни | решава преди всяко връщане |
| 5 | ако причината е в правило или в кода | разработчик | прави поправката; тя минава първо през Stage |
| 6 | ако публично са показани грешни числа | собственик на продукта | решава дали и как да се съобщи |

Ако следващата роля не отговаря, записите остават спрени. Спирането е обратимо, а прибързаното връщане — не
винаги.
