import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import {
  REGISTERS,
  assertAuthorityRegisters,
  checkedRegister,
  expectedLines,
  isValidEik,
  registerCheckSql,
  seedSql,
} from '../../../scripts/authority-registers.mjs';
import {
  dropTransientStagingStatements,
  refreshSliceStatementGroups,
} from '../../ingest/src/refresh';

// The category of an authority (ADR-0053) through the REAL derive scripts, on both paths. Every name and ЕИК
// is invented: the control digits hold, and none is in the real registers.
const root = resolve(import.meta.dirname, '../../..');
const read = (path: string) => readFileSync(resolve(root, path), 'utf8');
const migrationNames = readdirSync(resolve(root, 'packages/db/migrations'))
  .filter((name) => name.endsWith('.sql'))
  .sort();
const migrations = migrationNames.map((name) => read(`packages/db/migrations/${name}`));
const REAL_SCHEMA = read('scripts/work-staging-schema.sql');
const REAL_SEED = read('scripts/seed-authority-registers.sql');
const PATHS = ['normalize-raw', 'refresh-slice'] as const;
type Path = (typeof PATHS)[number];

const eik = (body: string) => {
  const found = [...'0123456789'].map((d) => body + d).find(isValidEik);
  if (!found) throw new Error(`no control digit for ${body}`);
  return found;
};
const MUNICIPALITY = eik('99910001');
const DISTRICT = eik(`${MUNICIPALITY}001`);
const MUNICIPAL_COMPANY = eik('99910002');
const PARKS = eik('99910003');
const ONCOLOGY = eik('99910004');
const DISPENSARY = eik('99910005');
const CENTRE = eik('99910006');
const NAMED_HOSPITAL = eik('99910007');
const LISTED_HOSPITAL = eik('99910008');
const LISTED_AGENCY = eik('99910009');
const LISTED_SCHOOL = eik('99910010');
const LISTED_COMPANY = eik('99910011');
const LISTED_MUNICIPALITY = eik('99910012');
const HOSPITAL_BRANCH = eik(`${ONCOLOGY}001`);
const MINISTRY = eik('99910013');
const UTILITY = eik('99910014');

const PUBLIC_BODY = 'Публичноправна организация';
const AUTHORITIES: [eik: string, name: string, type: string, category: string][] = [
  [MUNICIPALITY, 'Кмет на община Тестово', 'Местен орган', 'община'],
  [DISTRICT, 'Община Тестово - район Първи', 'Местен орган', 'друго'],
  [
    MUNICIPAL_COMPANY,
    'Община Тестово - Тест паркинги ЕООД',
    'Публично предприятие',
    'държавна компания',
  ],
  [PARKS, 'ОБЩИНА ТЕСТОВО - ТЕСТ ПАРКОВЕ', PUBLIC_BODY, 'друго'],
  [ONCOLOGY, 'Комплексен онкологичен център - Тест ЕООД', PUBLIC_BODY, 'болница'],
  [DISPENSARY, 'Диспансер Тест ЕООД', PUBLIC_BODY, 'болница'],
  [CENTRE, 'Център Тест ООД', PUBLIC_BODY, 'друго'],
  [NAMED_HOSPITAL, 'МБАЛ Тест ЕООД', PUBLIC_BODY, 'болница'],
  [LISTED_HOSPITAL, 'Център за здраве Тест ЕАД', 'Публично предприятие', 'болница'],
  [LISTED_AGENCY, 'Агенция Тест ЕАД', PUBLIC_BODY, 'агенция'],
  [LISTED_SCHOOL, 'Военна академия Тест ЕАД', PUBLIC_BODY, 'образование'],
  [LISTED_COMPANY, 'Тест Пристанища ЕАД', PUBLIC_BODY, 'държавна компания'],
  [LISTED_MUNICIPALITY, 'Тестоград', PUBLIC_BODY, 'община'],
  [HOSPITAL_BRANCH, 'Клон Тест', PUBLIC_BODY, 'друго'],
  [MINISTRY, 'Министерство на тестовете', PUBLIC_BODY, 'министерство'],
  [UTILITY, 'Тест Вода ЕООД', 'Комунални услуги', 'държавна компания'],
];

const rows = (...eiks: string[]) => eiks.map((e) => ({ eik: e, name: `Тест ${e}` }));
const HELD = [
  rows(MUNICIPALITY, LISTED_MUNICIPALITY),
  rows(ONCOLOGY, DISPENSARY, LISTED_HOSPITAL),
  rows(LISTED_HOSPITAL, LISTED_AGENCY, LISTED_SCHOOL, LISTED_COMPANY, LISTED_MUNICIPALITY),
];
/** The seed for these registers, and the staging schema of code that expects exactly them. */
function version(held = HELD, asOf = '2026-01-01') {
  const registers = REGISTERS.map((definition, i) =>
    checkedRegister({ ...definition, expected: held[i]!.length }, { asOf, rows: held[i]! }),
  );
  const lines = /(VALUES\n) *\('municipalities'[\s\S]+?\)(?=;?\n)(?!,)(?=;|\n\))/;
  expect(REAL_SCHEMA).toMatch(lines);
  return {
    seed: seedSql(registers),
    schema: REAL_SCHEMA.replace(lines, (_, a) => a + expectedLines(registers)),
  };
}

const handles: DatabaseSync[] = [];
afterEach(() => {
  for (const db of handles.splice(0)) db.close();
});

function staged(db: DatabaseSync, schema: string, authorities: string[][], day = '2026-06-01') {
  db.exec(dropTransientStagingStatements().join(';'));
  db.exec(schema);
  const insert = db.prepare(
    `INSERT INTO raw_contracts (source, fetched_at, unp, contract_number, contract_date, published_at,
       authority_eik, authority_name, authority_type, procurement_subject, signing_value, currency,
       contractor_eik, contractor_name)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'Тест', 1000, 'EUR', '', 'ТЕСТ ГРУП ЕООД')`,
  );
  for (const [e, name, type] of authorities)
    insert.run(
      `eop:contracts:${day}`,
      day,
      `T-${e}-${day}`,
      `C-${e}-${day}`,
      day,
      day,
      e!,
      name!,
      type!,
    );
}

function database({ seed, schema } = version(), authorities: string[][] = AUTHORITIES) {
  const db = new DatabaseSync(':memory:');
  handles.push(db);
  for (const migration of migrations) db.exec(migration);
  db.exec(seed);
  staged(db, schema, authorities);
  return db;
}

function derive(db: DatabaseSync, path: Path) {
  db.exec(read(`scripts/${path}.sql`));
  if (path === 'normalize-raw') db.exec(read('scripts/precompute.sql'));
}

const categories = (db: DatabaseSync, table: 'authorities' | 'authority_totals' = 'authorities') =>
  Object.fromEntries(
    db
      .prepare(
        `SELECT ${table === 'authorities' ? 'id' : 'authority_id'} id, type_group g FROM ${table}`,
      )
      .all()
      .map((r) => [String(r.id).slice(5), r.g]),
  );

describe.each(PATHS)('the category of an authority on %s', (path) => {
  it('follows the registers, then the name, then the type its notices give', () => {
    const db = database();
    derive(db, path);
    const expected = Object.fromEntries(AUTHORITIES.map(([e, , , category]) => [e, category]));
    expect(categories(db)).toEqual(expected);
    expect(categories(db, 'authority_totals')).toEqual(expected);
  });
});

it('the migration and an empty refresh leave the categories a full build gives, joint members included', () => {
  const LEAD = eik('99910020');
  const MEMBER = eik('99910021');
  const COMPANY = 'Публично предприятие';
  const notices = [
    // One type for the whole group: it says nothing about either of them.
    [`${LEAD};${MEMBER}`, 'Тест Едно;Тест Две', COMPANY],
    [UTILITY, 'Тест Вода ЕООД', 'Комунални услуги'],
    [CENTRE, 'Център Тест ООД', PUBLIC_BODY],
  ];
  const full = database(version(), notices);
  derive(full, 'normalize-raw');

  const db = new DatabaseSync(':memory:');
  handles.push(db);
  const at = migrationNames.indexOf('0037_authority_registers.sql');
  for (const migration of migrations.slice(0, at)) db.exec(migration);
  // As the rule before stored them: `type` from the row of the group, the category from a notice of its own.
  const insert = db.prepare(
    'INSERT INTO authorities (id, name, bulstat, type, type_group) VALUES (?, ?, ?, ?, ?)',
  );
  for (const [e, name, type, category] of [
    [LEAD, 'Тест Едно', COMPANY, 'друго'],
    [MEMBER, 'Тест Две', COMPANY, 'друго'],
    [UTILITY, 'Тест Вода ЕООД', 'Комунални услуги', 'държавна компания'],
    [CENTRE, 'Център Тест ООД', PUBLIC_BODY, 'друго'],
  ] as const)
    insert.run(`auth:${e}`, name, e, type, category);
  for (const migration of migrations.slice(at)) db.exec(migration);
  db.exec(version().seed);
  staged(db, version().schema, []);
  derive(db, 'refresh-slice');

  expect(categories(db)).toEqual(categories(full));
  expect(categories(db)).toEqual({
    [LEAD]: 'друго',
    [MEMBER]: 'друго',
    [UTILITY]: 'държавна компания',
    [CENTRE]: 'друго',
  });
});

it('applies one rule and one guard on both paths', () => {
  const [full, slice] = PATHS.map((path) => read(`scripts/${path}.sql`)) as [string, string];
  const blocks = (sql: string, name: string) =>
    [
      ...sql.matchAll(
        new RegExp(`-- @${name} start\\n(?:--.*\\n)*([\\s\\S]+?)-- @${name} end`, 'g'),
      ),
    ].map((m) => m[1]!);
  const [guard] = blocks(full, 'authority-registers');
  expect(guard).toContain('raw_authority_register_check');
  expect(blocks(full, 'authority-registers')).toEqual([guard]);
  expect(blocks(slice, 'authority-registers')).toEqual([guard]);
  const [write] = blocks(full, 'authority-categories');
  // The categories read the copy that the guard's batch made, never the loaded registers.
  expect(guard).toContain('INSERT INTO raw_checked_authority_registers');
  const rule = /CREATE VIEW IF NOT EXISTS raw_authority_categories AS\n([\s\S]+?);\n/.exec(
    REAL_SCHEMA,
  )![1];
  expect(rule).toContain('raw_checked_authority_registers');
  expect(rule).not.toContain('authority_register_eik');
  expect(write).toContain('raw_authority_categories');
  expect(blocks(full, 'authority-categories')).toEqual([write]);
  expect(blocks(slice, 'authority-categories')).toEqual([write]);
  // The refresh writes the versions down in the batch of the categories, a full build as its last write.
  const [basis] = blocks(full, 'authority-category-basis');
  expect(basis).toContain('INSERT INTO authority_category_basis');
  expect(blocks(slice, 'authority-category-basis')).toEqual([basis]);
  expect(full.split('-- @authority-category-basis end')[1]).not.toMatch(
    /^\s*(?:INSERT|UPDATE|DELETE|REPLACE|DROP|CREATE|WITH)\b/im,
  );
  for (const sql of [full, slice]) {
    // No category is written outside that block, a reset to NULL included.
    expect(sql.match(/^UPDATE authorit(?:ies|y_totals) SET type_group/gm)).toHaveLength(2);
    expect(sql).not.toMatch(/type_group = NULL/);
  }
  for (const sql of [full, slice]) {
    // Nothing served is touched before the guard, and no second copy of the rule can drift from the view.
    expect(sql.indexOf('@authority-registers start')).toBeLessThan(
      sql.search(/^(?:DELETE FROM|UPDATE|INSERT) /m),
    );
    expect(sql).not.toContain("THEN 'болница'");
  }
});

describe('a new version of the registers', () => {
  it('reaches rows stored long ago and their totals, on a refresh that brings only another authority', () => {
    const db = database();
    derive(db, 'refresh-slice');
    const before = categories(db);
    const sums = () =>
      db
        .prepare('SELECT authority_id, spent_eur, contracts FROM authority_totals ORDER BY 1')
        .all()
        .map((r) => ({ ...r }));
    const money = sums();

    const [municipalities, hospitals, enterprises] = HELD as [
      (typeof HELD)[0],
      (typeof HELD)[0],
      (typeof HELD)[0],
    ];
    const next = version(
      [
        municipalities,
        [...hospitals.filter((r) => r.eik !== DISPENSARY), ...rows(CENTRE)],
        enterprises.filter((r) => r.eik !== LISTED_COMPANY),
      ],
      '2026-02-01',
    );
    db.exec(next.seed);
    const other = eik('99910015');
    staged(db, next.schema, [[other, 'Тест Друг', PUBLIC_BODY]], '2026-06-02');
    derive(db, 'refresh-slice');

    const after = {
      ...before,
      [CENTRE]: 'болница',
      [DISPENSARY]: 'друго',
      [LISTED_COMPANY]: 'друго',
      [other]: 'друго',
    };
    // The companies known only by the type in their notices are outside this window and keep their category.
    expect(after[UTILITY]).toBe('държавна компания');
    expect(categories(db)).toEqual(after);
    expect(categories(db, 'authority_totals')).toEqual(after);
    expect(sums().filter((r) => r.authority_id !== `auth:${other}`)).toEqual(money);
  });

  it('writes nothing when no category changes', () => {
    const db = database();
    derive(db, 'refresh-slice');
    db.exec(`CREATE TABLE writes (n);
      CREATE TRIGGER count_writes AFTER UPDATE OF type_group ON authorities BEGIN INSERT INTO writes VALUES (1); END;`);
    staged(db, version().schema, []);
    derive(db, 'refresh-slice');
    expect(db.prepare('SELECT COUNT(*) n FROM writes').get()).toMatchObject({ n: 0 });
  });
});

describe('a refresh cut between its batches', () => {
  const GROUPS = refreshSliceStatementGroups(read('scripts/refresh-slice.sql'));
  const names = GROUPS.map((g) => g.name);
  /** One batch as D1 runs it: whole or not at all. */
  const batch = (db: DatabaseSync, statements: string[]) => {
    db.exec('BEGIN');
    try {
      for (const sql of statements) db.exec(sql);
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  };
  const run = (
    db: DatabaseSync,
    { until, before }: { until?: string; before?: () => void } = {},
  ) => {
    for (const { name, statements } of GROUPS) {
      if (name === until && !before) return;
      if (name === until) before!();
      batch(db, statements);
    }
  };
  // A new version of the registers and a renamed authority, over rows stored by the version before.
  const next = version(
    [
      HELD[0]!,
      [...HELD[1]!.filter((r) => r.eik !== DISPENSARY), ...rows(CENTRE)],
      HELD[2]!.filter((r) => r.eik !== LISTED_COMPANY),
    ],
    '2026-02-01',
  );
  const stored = () => {
    const db = database();
    run(db);
    db.exec(next.seed);
    staged(db, next.schema, [[PARKS, 'Агенция Тест', PUBLIC_BODY]], '2026-06-02');
    return db;
  };
  const old = Object.fromEntries(AUTHORITIES.map(([e, , , category]) => [e, category]));
  const renewed = { ...old, [CENTRE]: 'болница', [DISPENSARY]: 'друго', [LISTED_COMPANY]: 'друго' };

  it.each(names)(
    'before %s serves one version in both tables, and the next run finishes it',
    (until) => {
      const db = stored();
      run(db, { until });
      const cut = categories(db);
      // A name that ties is settled by the letters, so the renamed one is compared only between the tables.
      const { [PARKS]: _, ...others } = cut;
      const { [PARKS]: __, ...before } = old;
      const { [PARKS]: ___, ...after } = renewed;
      expect(others).toEqual(
        names.indexOf(until) <= names.indexOf('authorities-bidders') ? before : after,
      );
      expect(categories(db, 'authority_totals')).toEqual(cut);

      staged(db, next.schema, [[PARKS, 'Агенция Тест', PUBLIC_BODY]], '2026-06-02');
      run(db);
      expect(categories(db)).toMatchObject(after);
      expect(categories(db, 'authority_totals')).toEqual(categories(db));
    },
  );

  it.each(names)('before %s does not stop the next full build', (until) => {
    const joint = [`${CENTRE};${DISPENSARY}`, 'Център Тест ООД;Диспансер Тест ЕООД', PUBLIC_BODY];
    const db = database(version(), [...AUTHORITIES, joint]);
    run(db, { until });
    staged(db, version().schema, [...AUTHORITIES, joint]);
    derive(db, 'normalize-raw');
    expect(categories(db)).toEqual(old);
  });

  it.each([
    ['emptied', 'DELETE FROM authority_register_eik; DELETE FROM authority_registers;'],
    ['replaced', version(HELD, '2026-03-01').seed],
  ])(
    'takes every category from the registers it checked first, also when they are %s later',
    (_, sql) => {
      const state = (db: DatabaseSync) => [
        categories(db),
        categories(db, 'authority_totals'),
        db
          .prepare('SELECT party_key, name FROM parties ORDER BY 1')
          .all()
          .map((r) => ({ ...r })),
        db
          .prepare('SELECT * FROM authority_category_basis')
          .all()
          .map((r) => ({ ...r })),
      ];
      const undisturbed = stored();
      run(undisturbed);
      for (const until of names.slice(1)) {
        const db = stored();
        run(db, { until, before: () => db.exec(sql) });
        expect(state(db), `changed before ${until}`).toEqual(state(undisturbed));
      }
    },
  );

  it('a batch that refuses the registers leaves the earlier copy and every served row', () => {
    const db = stored();
    run(db);
    const before = [categories(db), db.prepare('SELECT refreshed_at FROM home_totals').get()];
    db.exec('DELETE FROM authority_register_eik; DELETE FROM authority_registers;');
    expect(() => run(db)).toThrow(/authority registers of an unknown version/);
    expect([categories(db), db.prepare('SELECT refreshed_at FROM home_totals').get()]).toEqual(
      before,
    );
  });

  it('writes down the versions the categories came from, in the batch that writes them', () => {
    const stale = (db: DatabaseSync) =>
      db
        .prepare('SELECT DISTINCT stale FROM raw_authority_register_check')
        .all()
        .map((r) => r.stale);
    const writer = names.indexOf('authorities-bidders');
    for (const [until, answer] of [
      [names[writer], 1],
      [names[writer + 1], 0],
    ] as const) {
      const db = stored();
      run(db, { until });
      expect(stale(db), until).toEqual([answer]);
    }
    // A full build cut anywhere before its end: a local file keeps what ran until then.
    const db = database();
    derive(db, 'normalize-raw');
    expect(stale(db)).toEqual([0]);
    for (const cut of ['-- @authority-categories start', '-- @authority-category-basis start']) {
      staged(db, version().schema, AUTHORITIES);
      db.exec(read('scripts/normalize-raw.sql').split(cut)[0]!);
      expect(stale(db), cut).toEqual([1]);
    }
  });
});

describe.each(PATHS)(
  'registers other than the expected stop %s before it changes anything',
  (path) => {
    const broken: [what: string, sql: string, message: RegExp][] = [
      [
        'missing tables',
        'DROP TABLE authority_register_eik; DROP TABLE authority_registers;',
        /authority registers are missing, apply migration 0037/,
      ],
      [
        'registers never loaded',
        'DELETE FROM authority_register_eik; DELETE FROM authority_registers;',
        /unknown version, load scripts\/seed-authority-registers\.sql/,
      ],
      [
        'an empty register',
        "DELETE FROM authority_register_eik WHERE register = 'hospitals';",
        /registers are incomplete/,
      ],
      [
        'an incomplete register',
        `DELETE FROM authority_register_eik WHERE register = 'hospitals' AND eik = '${DISPENSARY}';`,
        /registers are incomplete/,
      ],
      [
        'a register that expects another number of rows',
        "UPDATE authority_registers SET expected_rows = 1 WHERE register = 'hospitals';",
        /registers are incomplete/,
      ],
      [
        'a wrong control digit',
        `UPDATE authority_register_eik SET eik = '${DISPENSARY.slice(0, 8)}${(Number(DISPENSARY[8]) + 1) % 10}'
       WHERE eik = '${DISPENSARY}';`,
        /registers are altered/,
      ],
      [
        'an ЕИК with a space after it',
        `UPDATE authority_register_eik SET eik = eik || ' ' WHERE eik = '${MUNICIPALITY}';`,
        /registers are altered/,
      ],
      [
        'an ЕИК with a letter after it',
        `UPDATE authority_register_eik SET eik = eik || 'А' WHERE eik = '${ONCOLOGY}';`,
        /registers are altered/,
      ],
      [
        'a substituted row',
        `UPDATE authority_register_eik SET eik = '${CENTRE}' WHERE eik = '${DISPENSARY}';`,
        /registers are altered/,
      ],
      [
        'a row under another category',
        `UPDATE authority_register_eik SET type_group = 'община' WHERE eik = '${DISPENSARY}';`,
        /registers are altered/,
      ],
      [
        'an unknown version',
        "UPDATE authority_registers SET as_of = '2026-02-01' WHERE register = 'hospitals';",
        /unknown version/,
      ],
      [
        'a register the code does not know',
        "INSERT INTO authority_registers VALUES ('other', 'Тест', 'https://example.test', '2026-01-01', 0);",
        /unknown version/,
      ],
    ];
    it.each(broken)('%s', (_, sql, message) => {
      const db = database();
      derive(db, path);
      const served = () =>
        ['authorities', 'authority_totals', 'tenders', 'contracts', 'bidders', 'home_totals'].map(
          (t) =>
            db
              .prepare(`SELECT * FROM ${t} ORDER BY 1`)
              .all()
              .map((r) => ({ ...r })),
        );
      const before = served();
      expect(before.every((rows) => rows.length > 0)).toBe(true);
      db.exec('PRAGMA foreign_keys = OFF');
      db.exec(sql);
      staged(db, version().schema, [[eik('99910016'), 'Тест Нов', PUBLIC_BODY]], '2026-06-02');
      // No transaction here, so a write before the guard would stay and show.
      expect(() => derive(db, path)).toThrow(message);
      expect(served()).toEqual(before);
      expect(() =>
        assertAuthorityRegisters((check) => db.prepare(check).all(), 'test', {
          checkSql: registerCheckSql(version().schema),
        }),
      ).toThrow(/^test: /);
    });

    it('a key that is not plain text, though it reads like the expected one', () => {
      const keys = [
        ['authority_register_eik', 'eik', `eik = '${MUNICIPALITY}'`],
        ['authority_register_eik', 'type_group', `eik = '${MUNICIPALITY}'`],
        ['authority_register_eik', 'register', "register = 'municipalities'"],
        ['authority_registers', 'register', "register = 'municipalities'"],
        ['authority_registers', 'as_of', "register = 'municipalities'"],
      ] as const;
      const accepted: string[] = [];
      const attempt = (what: string, sql: string) => {
        const db = database();
        derive(db, path);
        const before = categories(db);
        db.exec('PRAGMA foreign_keys = OFF');
        db.exec(sql);
        staged(db, version().schema, [[eik('99910016'), 'Тест Нов', PUBLIC_BODY]], '2026-06-02');
        try {
          derive(db, path);
          accepted.push(what);
        } catch (error) {
          expect(String(error), what).toMatch(/authority registers/);
          expect(categories(db), what).toEqual(before);
        }
      };
      for (const [table, column, where] of keys)
        for (const value of [`${column} || CHAR(0)`, `CAST(${column} AS BLOB)`])
          attempt(
            `${table}.${column} = ${value}`,
            `UPDATE ${table} SET ${column} = ${value} WHERE ${where}`,
          );
      attempt(
        'a count kept as a BLOB',
        "UPDATE authority_registers SET expected_rows = CAST('265' AS BLOB) WHERE register = 'municipalities'",
      );
      // Thirteen characters by the length, nine by the digits.
      attempt(
        'four NUL after nine digits',
        `UPDATE authority_register_eik SET eik = eik || CHAR(0,0,0,0) WHERE eik = '${MUNICIPALITY}'`,
      );
      attempt(
        'a register without a name',
        "INSERT INTO authority_registers VALUES (NULL, 'Тест', 'https://example.test', '2026-01-01', 0)",
      );
      expect(accepted).toEqual([]);
    });

    it('a register with a duplicate does not load, and what it leaves is refused', () => {
      const db = database();
      const { seed } = version();
      const row = seed.split('\n').find((line) => line.includes(DISPENSARY))!;
      expect(() => db.exec(seed.replace(row, `${row}\n${row}`))).toThrow(/UNIQUE/);
      expect(() => derive(db, path)).toThrow(/authority registers/);
      expect(db.prepare('SELECT COUNT(*) n FROM authorities').get()).toMatchObject({ n: 0 });
    });
  },
);

describe('the committed registers', () => {
  it('are the ones the staging schema expects, by SQL and by the check outside a derive', () => {
    const db = database({ seed: REAL_SEED, schema: REAL_SCHEMA });
    expect(() => derive(db, 'normalize-raw')).not.toThrow();
    expect(() => assertAuthorityRegisters((sql) => db.prepare(sql).all(), 'test')).not.toThrow();
    // The invented ones above are in none of them.
    const held = new Set(
      db
        .prepare('SELECT eik FROM authority_register_eik')
        .all()
        .map((r) => r.eik),
    );
    expect(AUTHORITIES.filter(([e]) => held.has(e))).toEqual([]);
  });

  it('hold only valid ЕИК, and every row is under its register’s category', () => {
    const db = database({ seed: REAL_SEED, schema: REAL_SCHEMA }, []);
    const all = db
      .prepare('SELECT register, eik, type_group FROM authority_register_eik')
      .all() as { register: string; eik: string; type_group: string }[];
    expect(all.filter((r) => !isValidEik(r.eik))).toEqual([]);
    for (const { register, typeGroup, expected } of REGISTERS)
      expect(all.filter((r) => r.register === register && r.type_group === typeGroup)).toHaveLength(
        expected,
      );
  });
});
