// The official registers that say what an authority IS → scripts/seed-authority-registers.sql (ADR-0053).
//
//   node scripts/authority-registers.mjs <municipalities.json> <hospitals.json>
//
// It reads saved files, never a live address. To take a new version:
//   * municipalities: https://iisda.government.bg/ras/adm_structures/ (the Council of Ministers'
//     Administrative Register), the municipal administrations of all 28 districts. Save
//     { "fetched": "YYYY-MM-DD", "rows": [{ "eik", "name" }] }. District administrations inside a
//     municipality are not municipalities and do not belong in the file;
//   * hospitals: https://www.mh.government.bg/bg/administrativni-uslugi/registri/lechebni-zavedeniya/ (the
//     Ministry of Health's register), all 28 districts, one row for each entry that carries exactly one ЕИК.
//     Same shape;
//   * public enterprises come from scripts/seed-state-owned.sql, so run this after
//     scripts/appk-public-enterprises.mjs, never instead of it.
// Then set the expected count in REGISTERS, run the script and copy the lines it prints into
// raw_authority_register_check (scripts/work-staging-schema.sql). A derive accepts only the registers that view
// names, so the list and the code that reads it are always deployed together.
import { readFileSync, writeFileSync } from 'node:fs';
import { PUBLIC_BODIES } from './appk-public-enterprises.mjs';

export const REGISTERS = [
  {
    register: 'municipalities',
    typeGroup: 'община',
    title: 'Административен регистър, общински администрации (Министерски съвет)',
    url: 'https://iisda.government.bg/ras/adm_structures/',
    expected: 265,
    eik: /^\d{9}$/,
  },
  {
    register: 'hospitals',
    typeGroup: 'болница',
    title:
      'Регистър на лечебните заведения за болнична помощ, центровете за психично здраве, центровете за кожно-венерически заболявания, комплексните онкологични центрове, домовете за медико-социални грижи, диализните центрове и тъканните банки (Министерство на здравеопазването)',
    url: 'https://www.mh.government.bg/bg/administrativni-uslugi/registri/lechebni-zavedeniya/',
    expected: 369,
    eik: /^(\d{9}|\d{13})$/,
  },
  {
    register: 'public-enterprises',
    typeGroup: 'държавна компания',
    title: 'Списък на публичните предприятия (Агенция за публичните предприятия и контрол)',
    url: 'https://appk.government.bg/bg/162',
    expected: 260,
    eik: /^(\d{9}|\d{13})$/,
  },
];

/** Entries whose procurement notices carry another ЕИК than the register: the notices' one is the key here. */
const NOTICE_EIK = { '000931205': { eik: '000931422', source: 'TED 427778-2026' } };

const weighted = (digits, weights) => weights.reduce((sum, w, i) => sum + w * digits[i], 0) % 11;
const control = (digits, first, second) => {
  const r = weighted(digits, first);
  return r < 10 ? r : weighted(digits, second) % 10;
};

/** An ЕИК of 9 or 13 digits whose control digits hold. */
export function isValidEik(eik) {
  if (!/^(\d{9}|\d{13})$/.test(eik)) return false;
  const d = [...eik].map(Number);
  if (control(d, [1, 2, 3, 4, 5, 6, 7, 8], [3, 4, 5, 6, 7, 8, 9, 10]) !== d[8]) return false;
  return d.length === 9 || control(d.slice(8), [2, 7, 3, 5], [4, 9, 5, 7]) === d[12];
}

/** One register, checked: rows in ЕИК order, or an error that says what is wrong with the file. */
export function checkedRegister(definition, { asOf, rows }) {
  const { register, expected } = definition;
  const stop = (why) => {
    throw new Error(`Register ${register}: ${why}`);
  };
  if (!/^\d{4}-\d{2}-\d{2}$/.test(asOf ?? '')) stop(`no date (${asOf})`);
  if (!Array.isArray(rows) || !rows.length) stop('no rows');
  const seen = new Set();
  for (const { eik, name } of rows) {
    if (!name?.trim()) stop(`no name for ${eik}`);
    if (!definition.eik.test(eik)) stop(`not an ЕИК of the expected length: ${eik}`);
    if (!isValidEik(eik)) stop(`wrong control digit: ${eik}`);
    if (seen.has(eik)) stop(`duplicate ЕИК: ${eik}`);
    seen.add(eik);
  }
  if (rows.length !== expected) stop(`${rows.length} rows, expected ${expected}`);
  return { ...definition, asOf, rows: rows.toSorted((a, b) => (a.eik < b.eik ? -1 : 1)) };
}

/** The checksum raw_authority_register_check computes in SQL: it does not depend on the order of the rows. */
export const registerChecksum = (rows) =>
  rows
    .map(({ eik }) => Number(`1${eik}`))
    .reduce((sum, n) => sum + (n % 1000003) * (n % 999983), 0);

/** The Agency's enterprises in the seed, without the public bodies kept by hand: those are not on its list. */
export function publicEnterprises(seed) {
  const day = seed.match(/as of (\d{2})\.(\d{2})\.(\d{4})/);
  const byHand = new Set(PUBLIC_BODIES.map(([eik]) => eik));
  return {
    asOf: day && `${day[3]}-${day[2]}-${day[1]}`,
    rows: [...seed.matchAll(/^ {2}\('(\d+)', '\w+', '((?:[^']|'')*)'\)[,;]$/gm)]
      .map((m) => ({ eik: m[1], name: m[2].replaceAll("''", "'") }))
      .filter(({ eik }) => !byHand.has(eik)),
  };
}

const sql = (s) => (s == null ? 'NULL' : `'${s.replaceAll("'", "''")}'`);

export function seedSql(registers) {
  const out = [
    '-- Sigma - what an authority is by the official registers, generated by scripts/authority-registers.mjs.',
    '-- Do not edit by hand: a derive refuses a list other than the one raw_authority_register_check names',
    '-- (scripts/work-staging-schema.sql). `source` is set where a row does not come from the register itself.',
    '',
    'DELETE FROM authority_register_eik;',
    'DELETE FROM authority_registers;',
  ];
  for (const r of registers) {
    out.push(
      '',
      'INSERT INTO authority_registers (register, title, url, as_of, expected_rows) VALUES',
      `  (${[r.register, r.title, r.url, r.asOf].map(sql).join(', ')}, ${r.expected});`,
      'INSERT INTO authority_register_eik (register, eik, type_group, name, source) VALUES',
      r.rows
        .map(
          (row) =>
            `  (${[r.register, row.eik, r.typeGroup, row.name, row.source].map(sql).join(', ')})`,
        )
        .join(',\n') + ';',
    );
  }
  return `${out.join('\n')}\n`;
}

/** The lines of raw_authority_register_versions that accept exactly these registers. */
export const expectedLines = (registers) =>
  registers
    .map(
      (r) =>
        `  (${[r.register, r.typeGroup, r.asOf].map(sql).join(', ')}, ${r.expected}, ${registerChecksum(r.rows)})`,
    )
    .join(',\n');

/** The query of raw_authority_register_check, for a check outside a derive. */
export function registerCheckSql(
  schema = readFileSync(new URL('./work-staging-schema.sql', import.meta.url), 'utf8'),
) {
  const versions = schema.match(
    /CREATE VIEW IF NOT EXISTS (raw_authority_register_versions \([^)]+\)) AS\n([\s\S]+?);\n/,
  );
  const check = schema.match(
    /CREATE VIEW IF NOT EXISTS raw_authority_register_check AS\nWITH ([\s\S]+?);\n/,
  );
  if (!versions || !check)
    throw new Error('work-staging-schema.sql does not define raw_authority_register_check');
  return `WITH ${versions[1]} AS (\n${versions[2]}\n), ${check[1]}`;
}

/**
 * Whether an answer to registerCheckSql() is whole: it says something about each expected register, once, and
 * holds as many rows as each of them says there are. An empty or cut answer is a read that failed, never a pass.
 */
export const isRegisterCheck = (rows) =>
  Array.isArray(rows) &&
  REGISTERS.every(({ register }) => rows.filter((r) => r?.register === register).length === 1) &&
  rows.every(
    (r) =>
      r?.answers === rows.length &&
      [r.unknown, r.incomplete, r.altered, r.stale].every((v) => v === 0 || v === 1),
  );

/** What is wrong with the registers, as `register (why)`. Empty when they are the expected ones. */
export const registerProblems = (rows) =>
  rows
    .filter((r) => r.unknown || r.incomplete || r.altered)
    .map((r) => {
      const why = r.unknown ? 'unknown version' : r.incomplete ? 'incomplete' : 'altered';
      return `${r.register} (${why})`;
    });

/**
 * Stops unless the database behind `query` holds exactly the registers this code expects. With `categories`,
 * also unless its stored categories came from them: a database that is about to be served has them already.
 */
export function assertAuthorityRegisters(
  query,
  where,
  { categories = false, checkSql = registerCheckSql() } = {},
) {
  let rows;
  try {
    rows = query(checkSql);
  } catch (error) {
    throw new Error(
      `${where}: the authority registers cannot be read (apply the migrations first): ${error.message}`,
      { cause: error },
    );
  }
  if (!isRegisterCheck(rows))
    throw new Error(
      `${where}: the check of the authority registers gave no full answer for all ${REGISTERS.length}`,
    );
  const problems = registerProblems(rows);
  if (problems.length)
    throw new Error(
      `${where}: refusing the authority registers, load scripts/seed-authority-registers.sql: ` +
        problems.join(', '),
    );
  if (categories && rows[0].stale)
    throw new Error(
      `${where}: the authority categories came from other registers than this code expects, derive them again`,
    );
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const files = process.argv.slice(2);
  if (files.length !== 2)
    throw new Error('usage: authority-registers.mjs <municipalities.json> <hospitals.json>');
  const [municipalities, hospitals] = files.map((f) => {
    const { fetched, rows } = JSON.parse(readFileSync(f, 'utf8'));
    return { asOf: fetched, rows: rows?.map((r) => ({ ...r, ...NOTICE_EIK[r.eik] })) };
  });
  const enterprises = publicEnterprises(
    readFileSync(new URL('./seed-state-owned.sql', import.meta.url), 'utf8'),
  );
  const registers = [municipalities, hospitals, enterprises].map((file, i) =>
    checkedRegister(REGISTERS[i], file),
  );
  writeFileSync(new URL('./seed-authority-registers.sql', import.meta.url), seedSql(registers));
  console.log(expectedLines(registers));
}
