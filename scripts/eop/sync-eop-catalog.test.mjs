import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import '../cacbg/register-ts.mjs';

const [
  {
    ACTIVE_FILE_NAME,
    MANIFEST_FILE_NAME,
    buildD1ActiveBatches,
    buildD1PlanBatches,
    loadCatalogIntoD1,
    loadCatalogIntoSqlite,
    parseArgs,
    plansFileName,
    readSnapshotDir,
    runSync,
    writeSnapshotDir,
  },
  { computeActiveTenderStats, computePlanStats, normalizeActiveTender, normalizeAnnualPlan },
] = await Promise.all([
  import('./sync-eop-catalog.mjs'),
  import('../../packages/ingest/src/eop-catalog.ts'),
]);

const SYNCED_AT = '2026-12-01T11:00:00Z';
const migrationsDir = resolve(import.meta.dirname, '../../packages/db/migrations');

function freshDb(path) {
  const db = new DatabaseSync(path);
  for (const file of readdirSync(migrationsDir)
    .filter((f) => f.endsWith('.sql'))
    .sort()) {
    db.exec(readFileSync(join(migrationsDir, file), 'utf8'));
  }
  db.close();
}

const samplePlan = normalizeAnnualPlan(
  {
    AnnualProcurementPlanItemId: 101,
    AnnualProcurementPlanId: 11,
    OrganizationId: 500,
    Year: 2027,
    PlanVersion: 1,
    OrderNumber: 1,
    BuyerName: 'Община Тест',
    BuyerRegistryNumber: '999000101',
    Name: 'Доставка на тестови консумативи',
    TypeOfContract: 2,
    CpvCodeText: '30190000',
    EstimatedValue: 45000,
    FundingSource: 1,
    SecuredFunding: true,
    ProcedureType: 12,
    EstimatedProcurementDate: '2027-04-01T00:00:00Z',
    AdministrativeInformation: 'Тестова административна информация',
  },
  SYNCED_AT,
);

const sampleTender = normalizeActiveTender(
  {
    TenderId: 7001,
    PublishedTenderId: 8001,
    OrganizationId: 500,
    SpecialNumber: '99901-2026-0007',
    ParentTenderId: 6999,
    ParentTenderSpecialNumber: '99901-2025-0007',
    TenderName: 'Ремонт на тестова улица',
    TenderDescription: 'Асфалтиране на тестова отсечка',
    OrganizationName: 'Община Тест',
    OwnerRegistryNumber: '999000101',
    TenderStatus: 1,
    TypeOfContract: 3,
    ProcedureType: 2,
    TenderMainCpv: '45233140',
    TenderAmount: 195583,
    TenderCurrency: 3,
    PublicationDate: '2026-11-29T00:00:00Z',
    OffersReceivingDeadline: '2026-12-22T21:59:59Z',
    LotCount: 1,
    OfferCount: 5,
    IsFrameworkAgreement: true,
    IsJointProcurement: true,
    IsInnovativeTender: false,
    HasPreliminaryControl: true,
    EuropeanProgramCodes: 'BG16FFPR002',
    EuropeanProgramText: 'Тестова програма ЕС',
    DossierLinks: 'http://reg.cpc.bg/Dossier.aspx?DossID=9990001',
    Criterion: 2,
    Specialty: { IsEUFunded: true },
  },
  SYNCED_AT,
);

test('parseArgs validates flags, defaults, and remote safety guards', () => {
  assert.deepEqual(parseArgs(['--out', '/tmp/snap']), {
    only: 'all',
    year: 2027,
    out: '/tmp/snap',
    fromDir: null,
    db: null,
    d1: null,
    remote: false,
    yes: false,
    chunkSize: 500,
  });
  assert.deepEqual(
    parseArgs([
      '--only=plans',
      '--year=2028',
      '--from-dir=/tmp/snap',
      '--d1=sigma-dev',
      '--remote',
      '--yes',
      '--chunk-size=250',
    ]),
    {
      only: 'plans',
      year: 2028,
      out: null,
      fromDir: '/tmp/snap',
      db: null,
      d1: 'sigma-dev',
      remote: true,
      yes: true,
      chunkSize: 250,
    },
  );
  assert.throws(() => parseArgs(['--only', 'invalid', '--out', '/tmp/x']), /Invalid --only/);
  assert.throws(() => parseArgs(['--year', '1999', '--out', '/tmp/x']), /Invalid --year/);
  assert.throws(() => parseArgs(['--out', '/a', '--from-dir', '/b']), /Cannot pass both/);
  assert.throws(() => parseArgs(['--d1', 'sigma-dev', '--remote']), /without explicit --yes/);
  assert.throws(() => parseArgs(['--remote', '--yes']), /requires --d1/);
  assert.throws(() => parseArgs([]), /Specify at least one target/);
  assert.throws(() => parseArgs(['--unknown']), /Unknown argument/);
});

test('writeSnapshotDir and readSnapshotDir round-trip with strict SHA-256 verification', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'sigma-eop-snap-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const written = writeSnapshotDir(dir, {
    syncedAt: SYNCED_AT,
    year: 2027,
    plans: [samplePlan],
    plansSourceTotal: 1,
    activeTenders: [sampleTender],
    activeSourceTotal: 1,
  });
  assert.ok(written.manifestSha256.length === 64);

  const loaded = readSnapshotDir(dir, { only: 'all', year: 2027 });
  assert.equal(loaded.syncedAt, SYNCED_AT);
  assert.equal(loaded.manifestSha256, written.manifestSha256);
  assert.deepEqual(loaded.plans, [samplePlan]);
  assert.deepEqual(loaded.activeTenders, [sampleTender]);

  // Tampering with a snapshot file fails SHA-256 verification immediately.
  writeFileSync(join(dir, plansFileName(2027)), Buffer.from('corrupted'));
  assert.throws(() => readSnapshotDir(dir, { only: 'plans', year: 2027 }), /SHA-256 mismatch/);

  // Active-only read still passes while plans file is corrupted.
  const activeOnly = readSnapshotDir(dir, { only: 'active', year: 2027 });
  assert.equal(activeOnly.plans, null);
  assert.deepEqual(activeOnly.activeTenders, [sampleTender]);

  // Tampering with row count in manifest also fails closed.
  const manifest = JSON.parse(readFileSync(join(dir, MANIFEST_FILE_NAME), 'utf8'));
  manifest.files[ACTIVE_FILE_NAME].rows = 99;
  writeFileSync(join(dir, MANIFEST_FILE_NAME), JSON.stringify(manifest));
  assert.throws(() => readSnapshotDir(dir, { only: 'active', year: 2027 }), /Row count mismatch/);
});

test('loadCatalogIntoSqlite populates tables, FTS5 indexes, stats, and eop_catalog_sync', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'sigma-eop-db-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = join(dir, 'test.sqlite');
  freshDb(dbPath);

  const summary = loadCatalogIntoSqlite(dbPath, {
    syncedAt: SYNCED_AT,
    year: 2027,
    manifestSha256: 'abc123',
    plans: [samplePlan],
    plansSourceTotal: 1,
    activeTenders: [sampleTender],
    activeSourceTotal: 1,
  });
  assert.equal(summary.plans, 1);
  assert.equal(summary.activeTenders, 1);

  const db = new DatabaseSync(dbPath, { readOnly: true });
  t.after(() => db.close());

  const planDetail = db
    .prepare(
      'SELECT organization_id, administrative_info FROM procurement_plans WHERE item_id = 101',
    )
    .get();
  assert.deepEqual(
    { ...planDetail },
    { organization_id: 500, administrative_info: 'Тестова административна информация' },
  );

  const tenderDetail = db
    .prepare(
      `SELECT organization_id, offer_count, is_framework, is_joint, is_innovative,
              has_preliminary_control, eu_program_codes, eu_program_text, dossier_links,
              parent_tender_id, parent_tender_number
       FROM active_tenders
       WHERE tender_id = 7001`,
    )
    .get();
  assert.deepEqual(
    { ...tenderDetail },
    {
      organization_id: 500,
      offer_count: 5,
      is_framework: 1,
      is_joint: 1,
      is_innovative: 0,
      has_preliminary_control: 1,
      eu_program_codes: 'BG16FFPR002',
      eu_program_text: 'Тестова програма ЕС',
      dossier_links: 'http://reg.cpc.bg/Dossier.aspx?DossID=9990001',
      parent_tender_id: 6999,
      parent_tender_number: '99901-2025-0007',
    },
  );

  const planMatch = db
    .prepare(
      "SELECT p.item_id FROM procurement_plans_fts f JOIN procurement_plans p ON p.item_id = f.rowid WHERE procurement_plans_fts MATCH 'консумативи*'",
    )
    .all();
  assert.deepEqual(
    planMatch.map((r) => r.item_id),
    [101],
  );

  const tenderMatch = db
    .prepare(
      "SELECT a.tender_id FROM active_tenders_fts f JOIN active_tenders a ON a.tender_id = f.rowid WHERE active_tenders_fts MATCH 'асфалтиране*'",
    )
    .all();
  assert.deepEqual(
    tenderMatch.map((r) => r.tender_id),
    [7001],
  );

  const planAllStat = db
    .prepare(
      "SELECT plan_count, total_value_eur, authority_count, secured_count, eu_count FROM procurement_plan_stats WHERE year = 2027 AND dimension = 'all' AND bucket = 'all'",
    )
    .get();
  assert.deepEqual(
    { ...planAllStat },
    {
      plan_count: 1,
      total_value_eur: 45000,
      authority_count: 1,
      secured_count: 1,
      eu_count: 1,
    },
  );

  const activeStat = db
    .prepare(
      'SELECT status_code, tender_count, total_value_eur, authority_count, eu_count, complained_count FROM active_tender_stats',
    )
    .get();
  assert.deepEqual(
    { ...activeStat },
    {
      status_code: 1,
      tender_count: 1,
      total_value_eur: 100000,
      authority_count: 1,
      eu_count: 1,
      complained_count: 0,
    },
  );

  const syncRows = db
    .prepare(
      'SELECT kind, row_count, source_total, year, manifest_sha256 FROM eop_catalog_sync ORDER BY kind',
    )
    .all()
    .map((r) => ({ ...r }));
  assert.deepEqual(syncRows, [
    {
      kind: 'active_tenders',
      row_count: 1,
      source_total: 1,
      year: null,
      manifest_sha256: 'abc123',
    },
    {
      kind: 'procurement_plans',
      row_count: 1,
      source_total: 1,
      year: 2027,
      manifest_sha256: 'abc123',
    },
  ]);
});

test('D1 batches execute in bounded chunks, rebuild FTS5, stamp eop_catalog_sync last, and guard --remote', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'sigma-eop-d1-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = join(dir, 'd1.sqlite');
  freshDb(dbPath);
  const db = new DatabaseSync(dbPath);
  t.after(() => db.close());

  const plan2 = { ...samplePlan, item_id: 102, name: 'Втора тестова позиция' };
  const tender2 = { ...sampleTender, tender_id: 7002, name: 'Втора тестова процедура' };
  const sent = [];
  let authorizedName = null;

  const summary = loadCatalogIntoD1({
    d1Name: 'sigma-dev',
    remote: true,
    yes: true,
    chunkSize: 1,
    authorize: (name) => {
      authorizedName = name;
    },
    apply: (label, sql) => {
      sent.push(label);
      db.exec(sql);
    },
    payload: {
      syncedAt: SYNCED_AT,
      year: 2027,
      manifestSha256: 'deadbeef',
      plans: [samplePlan, plan2],
      plansSourceTotal: 2,
      activeTenders: [sampleTender, tender2],
      activeSourceTotal: 2,
    },
  });

  assert.equal(authorizedName, 'sigma-dev');
  assert.equal(summary.plans, 2);
  assert.equal(summary.activeTenders, 2);
  assert.deepEqual(sent, [
    'plans-2027-clear',
    'plans-2027-0000',
    'plans-2027-0001',
    'plans-2027-fts',
    'plans-2027-stats-sync',
    'active-clear',
    'active-0000',
    'active-0001',
    'active-fts',
    'active-stats-sync',
  ]);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM procurement_plans').get().n, 2);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM active_tenders').get().n, 2);
  assert.equal(
    db
      .prepare(
        "SELECT COUNT(*) n FROM procurement_plans_fts WHERE procurement_plans_fts MATCH 'втора*'",
      )
      .get().n,
    1,
  );
  assert.equal(
    db
      .prepare("SELECT COUNT(*) n FROM active_tenders_fts WHERE active_tenders_fts MATCH 'втора*'")
      .get().n,
    1,
  );

  // Verify build helpers directly too
  const pStats = computePlanStats([samplePlan]);
  const pBatches = buildD1PlanBatches(2027, [samplePlan], pStats, {
    syncedAt: SYNCED_AT,
    sourceTotal: 1,
  });
  assert.match(pBatches.batches.at(-1)[1], /INSERT OR REPLACE INTO eop_catalog_sync/);
  const aStats = computeActiveTenderStats([sampleTender]);
  const aBatches = buildD1ActiveBatches([sampleTender], aStats, {
    syncedAt: SYNCED_AT,
    sourceTotal: 1,
  });
  assert.match(aBatches.batches.at(-1)[1], /INSERT OR REPLACE INTO eop_catalog_sync/);
});

test('runSync supports live fetch -> --out snapshot -> --from-dir -> --db end-to-end', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'sigma-eop-e2e-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const snapDir = join(dir, 'snap');
  const dbPath = join(dir, 'local.sqlite');
  freshDb(dbPath);

  const logs = [];
  const res1 = await runSync(parseArgs(['--out', snapDir, '--year', '2027']), {
    now: () => SYNCED_AT,
    log: (line) => logs.push(JSON.parse(line)),
    fetchPlans: async () => ({
      sourceTotal: 1,
      items: [
        {
          AnnualProcurementPlanItemId: 101,
          AnnualProcurementPlanId: 11,
          Year: 2027,
          BuyerName: 'Община Тест',
          BuyerRegistryNumber: '999000101',
          Name: 'Тестова доставка',
          TypeOfContract: 2,
          EstimatedValue: 10000,
        },
      ],
    }),
    fetchActive: async () => ({
      sourceTotal: 1,
      byStatus: { 1: 1 },
      items: [
        {
          status: 1,
          raw: {
            TenderId: 7001,
            OrganizationName: 'Община Тест',
            OwnerRegistryNumber: '999000101',
            TenderName: 'Тестова процедура',
            TenderStatus: 1,
            TenderAmount: 5000,
            TenderCurrency: 1,
          },
        },
      ],
    }),
  });
  assert.equal(res1.plansCount, 1);
  assert.equal(res1.activeTendersCount, 1);
  assert.ok(res1.manifestSha256);

  const res2 = await runSync(parseArgs(['--from-dir', snapDir, '--db', dbPath]), {
    log: (line) => logs.push(JSON.parse(line)),
  });
  assert.equal(res2.sqlite.plans, 1);
  assert.equal(res2.sqlite.activeTenders, 1);
  assert.equal(logs.length, 2);
});
