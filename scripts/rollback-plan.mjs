#!/usr/bin/env node
// Prints the plan for taking production back to the version before a release, with the commands filled in
// (docs/runbooks/release-rollback.md). It changes nothing: it calls no wrangler, opens no connection and runs
// only reading git commands on this checkout.
//
//   node scripts/rollback-plan.mjs \
//     --from-version <uuid> --from-commit <sha> --live-slot <name> --live-slot-id <uuid> \
//     --to-version <uuid> --to-commit <sha> --target-slot <name> --target-slot-id <uuid> \
//     --withdrawals none|present [--bookmark <bookmark>] [--target-as-of <UTC time> --target-checked yes|no]
//
// „from“ is what production serves now, „to“ is the version it goes back to; the target slot is the one that
// version read. When the data goes back too (another slot, or a bookmark), --target-as-of is the moment that
// copy stopped being written, or the moment of the bookmark, and --target-checked says whether the operator
// found nothing withdrawn in it.
//
// It refuses, and points to „Връщане след оттегляне“, when public data was withdrawn or corrected since the
// version or the copy it goes back to, and just as much when nobody said whether it was: a missing answer is
// not „none“. The git history can only contradict „none“ (the takedown lists changed), never prove it: a
// correction may have been written straight to the database, and a listed one reaches a slot only with the next
// declarations run, so a copy may still publish what was listed before it.
//
// Exit 0 when it printed a plan, 1 when it refused, 2 when the arguments cannot be read.
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { parseArgs as parseOptions } from 'node:util';
import { RELEASE_ENVIRONMENTS } from './deploy-preflight.mjs';
import { TAKEDOWN_LISTS } from './release-readiness.mjs';

const root = resolve(import.meta.dirname, '..');
const RUNBOOK = 'docs/runbooks/release-rollback.md';
const CORRUPTION = 'docs/runbooks/data-corruption.md';
const DATA_VERSION = 'packages/db/data-version.json';
const MIGRATIONS = 'packages/db/migrations';
/** Everything that writes a slot. The last one is of the temporary Worker that builds the empty slot. */
export const WORKFLOWS = [
  'sigma-refresh',
  'sigma-registry',
  'sigma-declarations',
  'sigma-rebuild',
  'sigma-rebuild-cutover',
];

/** The commands as the runbook writes them; the test holds each one to its text. */
export const COMMANDS = {
  list: 'wrangler workflows instances list <поток>',
  describe: 'wrangler workflows instances describe <поток> <id>',
  clean: "env | grep '^SIGMA_'",
  render:
    'SIGMA_D1_ID=<id на живия слот> SIGMA_ETL_SCHEDULE=off node scripts/wrangler-render.mjs apps/etl/wrangler.toml',
  rendered: "grep -E '^name|^crons' apps/etl/wrangler.deploy.toml",
  triggers: 'pnpm --filter @sigma/etl exec wrangler triggers deploy --config wrangler.deploy.toml',
  web: 'wrangler rollback <id на версията отпреди пускането> --name sigma',
  withdrawn: `wrangler d1 execute <база> --remote --command "SELECT status FROM interest_links WHERE link_key = '<link_key>'"`,
  restore: 'wrangler d1 time-travel restore <база> --bookmark=<bookmark>',
};

/** A template with its placeholders filled in. */
const fill = (template, values) =>
  Object.entries(values).reduce((text, [key, value]) => text.replace(`<${key}>`, value), template);

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const COMMIT = /^[0-9a-f]{40}$/;
const SLOTS = RELEASE_ENVIRONMENTS.production.slots;
const uuid = [UUID, 'UUID с малки букви'];
const commit = [COMMIT, 'пълен commit SHA (40 знака)'];
const slot = [new RegExp(`^(${SLOTS.join('|')})$`), `слот на production (${SLOTS.join(' или ')})`];

/** Every option with the shape it must have. The values go into commands, so nothing else is let through. */
const OPTIONS = {
  'from-version': uuid,
  'from-commit': commit,
  'live-slot': slot,
  'live-slot-id': uuid,
  'to-version': uuid,
  'to-commit': commit,
  'target-slot': slot,
  'target-slot-id': uuid,
};
const BOOKMARK = [/^([0-9a-f]{8}-){3}[0-9a-f]{32}$/, 'bookmark от стъпката „Schema apply“'];
const WITHDRAWALS = [/^(none|present)$/, 'none или present'];
const AS_OF = [/^\d{4}-\d\d-\d\dT\d\d:\d\d(:\d\d)?Z$/, 'час по UTC като 2026-01-31T05:00:00Z'];
const CHECKED = [/^(yes|no)$/, 'yes или no'];
/** The most days one refresh catches up by itself (apps/etl/src/eop.ts, MAX_WORKER_WINDOW_DAYS). */
export const CATCH_UP_DAYS = 21;

const USAGE = `node scripts/rollback-plan.mjs ${Object.keys(OPTIONS)
  .map((name) => `--${name} …`)
  .join(' ')} --withdrawals none|present [--bookmark …] [--target-as-of … --target-checked yes|no]`;

/** Whether the rollback puts older data in front of the reader, not only older code. */
const dataGoesBack = (values) =>
  values['live-slot'] !== values['target-slot'] || values.bookmark !== undefined;

/** Whether a UTC time is on the calendar. Date.parse moves 31 February on to March instead of refusing it. */
function exists(utc) {
  const at = Date.parse(utc);
  return !Number.isNaN(at) && new Date(at).toISOString().startsWith(utc.slice(0, -1));
}

/** The arguments, or an Error that says which one is wrong. An answer about withdrawals is refused, not wrong. */
export function parseArgs(argv) {
  const shapes = {
    ...OPTIONS,
    bookmark: BOOKMARK,
    withdrawals: WITHDRAWALS,
    'target-as-of': AS_OF,
    'target-checked': CHECKED,
  };
  const { values, tokens } = parseOptions({
    args: argv,
    options: Object.fromEntries(Object.keys(shapes).map((name) => [name, { type: 'string' }])),
    tokens: true,
  });
  // The parser keeps the last answer, so „present“ followed by „none“ would read as „none“.
  const given = tokens.filter(({ kind }) => kind === 'option').map(({ name }) => name);
  const repeated = given.find((name, i) => given.indexOf(name) !== i);
  if (repeated) throw new Error(`--${repeated} е подаден повече от веднъж`);
  for (const [name, [pattern, meaning]] of Object.entries(shapes)) {
    if (values[name] === undefined) {
      if (name in OPTIONS) throw new Error(`липсва --${name}: ${meaning}`);
    } else if (!pattern.test(values[name])) throw new Error(`--${name} не е ${meaning}`);
  }
  if (values['target-as-of'] && !exists(values['target-as-of']))
    throw new Error('--target-as-of не е съществуващ час');
  return values;
}

/** What this checkout knows about the way from one commit to the other. Reads only. */
export function readHistory({ from, to, since, cwd = root }) {
  const git = (...args) =>
    execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      // A partial clone would otherwise fetch what it lacks.
      env: { ...process.env, GIT_NO_LAZY_FETCH: '1' },
    }).trim();
  // The commits as well as the two ends: a change that a later commit took back is still a change between them.
  const changed = (...paths) =>
    git('log', '--full-history', '--no-merges', '--format=%H', `${to}..${from}`, '--', ...paths) !==
      '' || git('diff', '--name-only', to, from, '--', ...paths) !== '';
  // Null for a commit older than the file.
  const dataVersion = (sha) =>
    git('ls-tree', '--name-only', sha, '--', DATA_VERSION) === ''
      ? null
      : JSON.parse(git('show', `${sha}:${DATA_VERSION}`)).version;
  for (const sha of [from, to]) git('cat-file', '-e', `${sha}^{commit}`);
  return {
    // A shallow checkout may end between the two commits and hide the changes beyond its edge.
    complete: git('rev-parse', '--is-shallow-repository') === 'false',
    ancestor: git('merge-base', from, to) === to,
    takedownsChanged: changed(...TAKEDOWN_LISTS),
    takedownsSince:
      since !== undefined &&
      git('log', '--full-history', '--no-merges', '--format=%ct', from, '--', ...TAKEDOWN_LISTS)
        .split('\n')
        .some((seconds) => Number(seconds) * 1000 >= Date.parse(since)),
    migrationsChanged: changed(MIGRATIONS),
    dataVersions: { from: dataVersion(from), to: dataVersion(to) },
  };
}

/** Why there is no ordinary way back: `{ reason, takedown }`, or null. `history` is null when git had no answer. */
export function refusal(values, history, now) {
  const takedown = (reason) => ({ reason, takedown: true });
  const inputs = (reason) => ({ reason, takedown: false });
  if (values.withdrawals === undefined)
    return takedown(
      'не е посочено дали след целевата версия и нейните данни има оттегляне или корекция на публични данни. Липсващ отговор ' +
        'не значи „няма“: проверете и подайте --withdrawals none или --withdrawals present',
    );
  if (values.withdrawals === 'present')
    return takedown(
      'отбелязано е оттегляне или корекция на публични данни след целевата версия или данните ѝ',
    );
  if (values['from-version'] === values['to-version'])
    return inputs('--from-version и --to-version са една и съща версия');
  if (values['from-commit'] === values['to-commit'])
    return inputs('--from-commit и --to-commit са един и същ комит');
  const sameSlot = values['live-slot'] === values['target-slot'];
  if (sameSlot !== (values['live-slot-id'] === values['target-slot-id']))
    return inputs('имената и идентификаторите на слотовете не си съответстват');
  if (dataGoesBack(values)) {
    if (values['target-as-of'] === undefined)
      return takedown(
        'не е посочено от кога са данните, към които се връща сайтът (--target-as-of): часът на последния запис в ' +
          'предишния слот или часът на bookmark-а',
      );
    if (Date.parse(values['target-as-of']) > now) return inputs('--target-as-of е в бъдещето');
    if (values['target-checked'] !== 'yes')
      return takedown(
        'не е потвърдено, че в самите целеви данни няма вече оттеглено твърдение (--target-checked yes). Списъкът с ' +
          'оттеглянията стига до слота чак със следващия ход на декларациите, така че и по-старо оттегляне може да липсва в него',
      );
  }
  if (!history)
    return takedown(
      '„няма оттегляне“ не може да се провери: в този checkout липсва някой от двата комита или git не отговаря',
    );
  if (!history.complete)
    return takedown(
      '„няма оттегляне“ не може да се провери: историята в този checkout е съкратена',
    );
  if (!history.ancestor)
    return takedown(
      '„няма оттегляне“ не може да се провери: --to-commit не е в историята на --from-commit',
    );
  if (history.takedownsChanged)
    return takedown(
      `отбелязано е --withdrawals none, но между двата комита се променя ${TAKEDOWN_LISTS.join(' или ')}`,
    );
  if (dataGoesBack(values) && history.takedownsSince)
    return takedown(
      `след ${values['target-as-of']} е променян ${TAKEDOWN_LISTS.join(' или ')}, а целевите данни са отпреди това`,
    );
  if (sameSlot && history.dataVersions.from !== history.dataVersions.to)
    return inputs(
      `двете версии смятат по различни правила (версия на данните ${history.dataVersions.to ?? 'няма'} и ` +
        `${history.dataVersions.from ?? 'няма'}), а слотът е един и същ: проверете кой слот е четяла предишната версия`,
    );
  if (!sameSlot && values.bookmark)
    return inputs(
      '--bookmark е за промяна върху същия слот, а слотовете са различни: предишният слот не се възстановява',
    );
  return null;
}

/** The refusal as it is printed. */
export function renderRefusal({ reason, takedown }) {
  const lines = [`ОТКАЗ: ${reason}.`, ''];
  if (takedown)
    lines.push(
      'Обичайното връщане може отново да публикува оттеглени данни. Първо минете стъпки 1 и 2',
      `в ${RUNBOOK}, после следвайте „Връщане след оттегляне“ там.`,
    );
  else lines.push(`Сверете стойностите със записаното преди пускането (${RUNBOOK}).`);
  return lines.join('\n');
}

/** The plan as it is printed. Call it only when `refusal` has nothing to say. */
export function renderPlan(values, history, now) {
  const sameSlot = values['live-slot'] === values['target-slot'];
  const kind = !sameSlot
    ? 'голяма промяна (изграждане и превключване)'
    : values.bookmark
      ? 'малка промяна (миграции на място), с връщане на базата'
      : 'само web, базата остава каквато е';
  const command = (template, filled = {}) => `     ${fill(template, filled)}`;
  const target = `${values['target-slot']} (${values['target-slot-id']})`;

  const database = !sameSlot
    ? [
        `   Не пипайте нито една база. В средата „production“ в GitHub върнете SIGMA_D1_ID и SIGMA_D1_NAME към`,
        `   ${target}, иначе следващото внедряване ще превключи обратно.`,
      ]
    : values.bookmark
      ? [
          command(COMMANDS.restore, { база: values['target-slot'], bookmark: values.bookmark }),
          '   Връща цялата база към точката. Записаното след нея се губи, а обновяването го записва наново.',
        ]
      : [
          '   Нищо: слотът е същият и не е подаден --bookmark.',
          ...(history.migrationsChanged
            ? [
                '   Между двата комита има промяна в миграциите. Ако предишната версия не работи с новата схема, пуснете',
                '   плана отново с --bookmark от стъпката „Schema apply“.',
              ]
            : []),
        ];

  const goesBack = dataGoesBack(values);
  const days = Math.ceil((now - Date.parse(values['target-as-of'])) / 86_400_000);
  const catchUp = [
    goesBack && days > CATCH_UP_DAYS
      ? `   - Догонване: данните са отпреди ${days} дни, а едно обновяване само стига ${CATCH_UP_DAYS}. Нужен е по-широк прозорец`
      : `   - Догонване: ако от последния запис в слота са минали над ${CATCH_UP_DAYS} дни, е нужен по-широк прозорец`,
    '     (maxWindowDays). Доказва се с etl_refresh_complete за целия период, не с integrity "ok".',
  ];

  return [
    'ПЛАН ЗА ВРЪЩАНЕ НА PRODUCTION. Нищо не е изпълнено.',
    '',
    `              сега → след връщането`,
    `Версия:       ${values['from-version']} → ${values['to-version']}`,
    `Комит:        ${values['from-commit']} → ${values['to-commit']}`,
    `Слот:         ${values['live-slot']} (${values['live-slot-id']}) → ${sameSlot ? 'същият' : target}`,
    `Вид:          ${kind}`,
    ...(goesBack ? [`Данни от:     ${values['target-as-of']}`] : []),
    '',
    'Скриптът не може да провери следното. Сверете го със записаното преди пускането:',
    '- че версиите са от тези комити и предишната чете посочения слот;',
    '- че няма оттегляне или корекция, записани направо в базата. Проверени са само списъците в git.',
    ...(goesBack
      ? [
          '- че в целевите данни няма вече оттеглено твърдение: приема се отговорът в --target-checked;',
          '- че --target-as-of е верният час.',
        ]
      : []),
    '',
    'Не започвайте в ±30 минути около 00/06/12/18 UTC и около 03:00 UTC.',
    '',
    '1. Намерете последния ход на всеки поток. Не прекратявайте ход, който върви: след прекъснат ход няма връщане.',
    ...WORKFLOWS.flatMap((поток) => [
      command(COMMANDS.list, { поток }),
      command(COMMANDS.describe, { поток }),
    ]),
    '   Запишете и ключовете на оттеглените връзки в живия слот:',
    `   ${CORRUPTION}, раздел 1.`,
    '2. Махнете графика на ETL, без да качвате код. Първата команда не трябва да показва нищо, а третата',
    '   трябва да покаже първо име "sigma-etl" и crons = []:',
    command(COMMANDS.clean),
    command(COMMANDS.render, { 'id на живия слот': values['live-slot-id'] }),
    command(COMMANDS.rendered),
    command(COMMANDS.triggers),
    '',
    '   СПРЕТЕ ТУК, докато не е доказан УСПЕШЕН край на последния ход на всеки поток, който пише:',
    '   - обновяване и регистър: Complete и съответно etl_refresh_complete или registry_refresh_complete в',
    '     логовете на sigma-etl; изграждане: Complete;',
    '   - декларации: разписката accepted.json носи runId на последния ход, и когато той е тръгнал от графика.',
    '     Такъв ход не е в списъка от стъпка 1.',
    '   Спрян контейнер, declarations_run_failed и липсващ лог не доказват край.',
    '   Последният ход е прекъснат или неуспешен: връщане няма. Пуснете нов ход до успешен край или постройте',
    `   данните в празен слот. Как се доказва краят: ${CORRUPTION}, раздел 2.`,
    '',
    '3. Върнете web:',
    command(COMMANDS.web, { 'id на версията отпреди пускането': values['to-version'] }),
    '4. Базата:',
    ...database,
    '5. Изчистете кеша: Cloudflare → Caching → Purge Everything на зоната midt.bg. Засяга всички хостове в нея.',
    '6. Проверете. Скриптът се пуска от checkout на предишния комит, защото очакваното идва от кода:',
    `     node scripts/post-deploy-check.mjs https://sigma.midt.bg --commit ${values['to-commit']} --strict`,
    '   Отворете и началната страница, списъците, един договор, една фирма, търсенето и методологията.',
    '7. Не връщайте графика и не пускайте ход на ръка, докато не потвърдите за sigma-etl всичко изброено:',
    `   - Базата: вързан е за ${sameSlot ? values['live-slot'] : target}.`,
    ...(sameSlot
      ? []
      : [
          `     Стъпка 3 сменя базата само на web. ETL-ът остава вързан за ${values['live-slot']}, докато не се внедри наново.`,
        ]),
    '   - Кодът: работи със схемата и версията на данните в този слот.',
    '   - Оттеглянията и корекциите, и спешните: в списъците са и в комита, който ще се внедрява, и после в',
    '     комита на действително внедрения ETL. Дотогава графикът стои паркиран, иначе следващият ход на',
    '     декларациите може да върне оттеглена връзка.',
    ...catchUp,
    `   Как се проверяват списъците и догонването: ${CORRUPTION}, раздел 4.`,
    '',
    `Подробностите и какво не се прави, докато трае връщането: ${RUNBOOK}`,
  ].join('\n');
}

/** Prints the plan or the refusal and answers the exit code. */
export function main(
  argv,
  { history = readHistory, now = Date.now(), log = console.log, error = console.error } = {},
) {
  let values;
  try {
    values = parseArgs(argv);
  } catch (e) {
    error(`${e.message}\n\n${USAGE}`);
    return 2;
  }
  let known = null;
  try {
    known = history({
      from: values['from-commit'],
      to: values['to-commit'],
      since: values['target-as-of'],
    });
  } catch {
    // Left null: what cannot be read is refused below.
  }
  const refused = refusal(values, known, now);
  if (refused) {
    error(renderRefusal(refused));
    return 1;
  }
  log(renderPlan(values, known, now));
  return 0;
}

if (import.meta.main) process.exitCode = main(process.argv.slice(2));
