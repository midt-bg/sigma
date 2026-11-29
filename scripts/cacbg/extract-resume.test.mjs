import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { digest } from './corpus.mjs';
import { STREAMS, headKey } from './extract-checkpoint.mjs';

// One temp staging dir for the whole file: extract.mjs reads its paths when the module loads.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sigma-extract-resume-'));
const staging = path.join(dir, 'staging');
process.env.CACBG_RAW = path.join(dir, 'raw');
process.env.CACBG_STAGING = staging;
delete process.env.CACBG_REGISTRY_DB;
const { run } = await import('./extract.mjs');

const FOLDERS = ['2024', '2025', '2026'];
const person = (n) => `Иван Петров Тест${n}`;
const xml = (name, hash) =>
  `<PublicPerson><Personal><Name>${name}</Name><Work>Тест институция</Work><Position>Директор</Position></Personal>` +
  `<DeclarationData><Year>2025</Year><ControlHash>${hash}</ControlHash><DeclarationType>Annualy</DeclarationType></DeclarationData>` +
  `<Tables><Table Num="10" Declared="True" Description="Дялове в дружества с ограничена отговорност">` +
  `<Row><Cell Num="4" Description="Наименование на дружеството">„Алфа“ ООД</Cell>` +
  `<Cell Num="7" Description="Име собствено бащино фамилно">${name}</Cell></Row></Table></Tables></PublicPerson>`;

/** An in-memory corpus in the remote shape: stamped inventory, per-folder index, checksummed files. */
function corpus() {
  const objects = new Map();
  const inventory = [];
  for (const folder of FOLDERS) {
    const docs = [1, 2].map((n) => [`d${n}.xml`, person(`${folder}-${n}`)]);
    // The same document body repeats across folders, so the duplicate map is exercised on resume too.
    const files = docs.map(([file, name]) => {
      const body = Buffer.from(xml(name, 'HASH1'));
      objects.set(`${folder}/${file}`, body);
      return { file, sha256: digest(body) };
    });
    const list = Buffer.from(
      `<root><MainCategory><Category Name="Годишни"><Institution Name="Тест институция">${docs
        .map(
          ([file, name]) =>
            `<Person><Name>${name}</Name><Position><Name>Директор</Name><Declaration><xmlFile>${file}</xmlFile></Declaration></Position></Person>`,
        )
        .join('')}</Institution></Category></MainCategory></root>`,
    );
    objects.set(`${folder}/list.xml`, list);
    const index = Buffer.from(JSON.stringify({ listHash: digest(list), files, missing: [] }));
    objects.set(`${folder}/.index.json`, index);
    inventory.push({ folder, sha256: digest(index) });
  }
  objects.set(
    '.corpus-complete.json',
    Buffer.from(JSON.stringify({ schemaVersion: 3, inventory, incomplete: false })),
  );
  return {
    objects,
    store: {
      remote: true,
      get: async (key) => objects.get(key) ?? null,
      put: async (key, body) => {
        objects.set(key, Buffer.from(body));
      },
    },
  };
}

const outputs = () =>
  Object.fromEntries(
    STREAMS.map((stream) => [stream, fs.readFileSync(path.join(staging, `${stream}.jsonl`))]),
  );
const manifest = () => {
  const { extractedAt, ...rest } = JSON.parse(
    fs.readFileSync(path.join(staging, 'manifest.json'), 'utf8'),
  );
  return rest;
};
const clearStaging = () => fs.rmSync(staging, { recursive: true, force: true });
const heads = (objects, runId = process.env.SIGMA_RUN_ID) =>
  [...objects]
    .filter(([key]) => key.startsWith(`checkpoints/${runId}/`) && key.endsWith('/head.json'))
    .map(([, body]) => JSON.parse(body.toString('utf8')));

test('an extract interrupted at any folder resumes into byte-identical output', async () => {
  const { store } = corpus();
  delete process.env.SIGMA_RUN_ID;
  assert.equal(await run({ store }), 0);
  const golden = outputs();
  const goldenManifest = manifest();
  assert.ok(golden.filings.length > 0);

  for (let cut = 1; cut <= FOLDERS.length - 1; cut++) {
    clearStaging();
    const fresh = corpus();
    process.env.SIGMA_RUN_ID = `00000000-0000-4000-8000-00000000000${cut}`;
    assert.equal(await run({ store: fresh.store, yieldAfterFolders: cut }), 75);
    // A yield leaves no completion marker and an accepted head naming exactly the read folders.
    assert.equal(fs.existsSync(path.join(staging, 'manifest.json')), false);
    const [head] = heads(fresh.objects);
    assert.deepEqual(head.folders, FOLDERS.slice(0, cut));

    assert.equal(await run({ store: fresh.store }), 0);
    assert.deepEqual(outputs(), golden);
    assert.deepEqual(manifest(), goldenManifest);
  }
  delete process.env.SIGMA_RUN_ID;
  clearStaging();
});

test('a resumed slot rebuild reads on from the checkpoint of the run it continues', async () => {
  clearStaging();
  const { store } = corpus();
  delete process.env.SIGMA_RUN_ID;
  assert.equal(await run({ store }), 0);
  const golden = outputs();

  clearStaging();
  const shared = corpus();
  const earlier = '00000000-0000-4000-8000-0000000000a1';
  const resumed = '00000000-0000-4000-8000-0000000000b2';
  process.env.SIGMA_RUN_ID = earlier;
  assert.equal(await run({ store: shared.store, yieldAfterFolders: 1 }), 75);
  // A new logical run: on its own it would read every folder again.
  clearStaging();
  process.env.SIGMA_RUN_ID = resumed;
  process.env.SIGMA_CHECKPOINT_RUN_ID = earlier;
  const reads = [];
  const get = shared.store.get;
  shared.store.get = async (key) => {
    reads.push(key);
    return get(key);
  };
  try {
    assert.equal(await run({ store: shared.store }), 0);
  } finally {
    delete process.env.SIGMA_CHECKPOINT_RUN_ID;
    delete process.env.SIGMA_RUN_ID;
  }
  assert.deepEqual(outputs(), golden);
  assert.ok(
    !reads.includes('2024/list.xml'),
    'the folder the earlier run accepted is not read again',
  );
  assert.ok(reads.includes('2025/list.xml'));
  const [head] = heads(shared.objects, earlier);
  assert.deepEqual(head.folders, FOLDERS, 'it reads on under the run it continues');
  assert.deepEqual(heads(shared.objects, resumed), []);
});

test('an adopted checkpoint that lost a part is no checkpoint: the resume reads from the start', async () => {
  clearStaging();
  const { store } = corpus();
  delete process.env.SIGMA_RUN_ID;
  assert.equal(await run({ store }), 0);
  const golden = outputs();

  clearStaging();
  const shared = corpus();
  const earlier = '00000000-0000-4000-8000-0000000000c1';
  const resumed = '00000000-0000-4000-8000-0000000000d2';
  process.env.SIGMA_RUN_ID = earlier;
  assert.equal(await run({ store: shared.store, yieldAfterFolders: 2 }), 75);
  // Days later the bucket has expired the first folder's parts, while the head is still there.
  for (const key of [...shared.objects.keys()])
    if (key.startsWith(`checkpoints/${earlier}/`) && key.includes('/2024/'))
      shared.objects.delete(key);
  clearStaging();
  process.env.SIGMA_RUN_ID = resumed;
  process.env.SIGMA_CHECKPOINT_RUN_ID = earlier;
  const reads = [];
  const get = shared.store.get;
  shared.store.get = async (key) => {
    reads.push(key);
    return get(key);
  };
  try {
    assert.equal(await run({ store: shared.store }), 0);
  } finally {
    delete process.env.SIGMA_CHECKPOINT_RUN_ID;
    delete process.env.SIGMA_RUN_ID;
  }
  assert.deepEqual(outputs(), golden, 'nothing of the broken checkpoint is used');
  assert.ok(
    reads.some((key) => key.startsWith('parse-cache/') && key.includes('/2024/')),
    'the first folder is decided again, from its parse records',
  );
  const [head] = heads(shared.objects, resumed);
  assert.deepEqual(head.folders, FOLDERS, 'it reads under its own run');
});

test('changed registry facts get a separate checkpoint and reuse the warm parse cache', async () => {
  clearStaging();
  const registry = path.join(dir, 'registry.sqlite');
  const db = new DatabaseSync(registry);
  const { store, objects } = corpus();
  const runId = '00000000-0000-4000-8000-0000000000e1';
  process.env.CACBG_REGISTRY_DB = registry;
  process.env.SIGMA_RUN_ID = runId;
  try {
    db.exec(
      `CREATE TABLE registry_deeds (eik TEXT PRIMARY KEY, name TEXT, legal_form TEXT, outcome TEXT)`,
    );
    assert.equal(await run({ store }), 0);
    const [before] = heads(objects);
    const firstKey = headKey(runId, before.fingerprint);
    const firstBody = objects.get(firstKey);
    db.exec("INSERT INTO registry_deeds VALUES ('999000101', 'ДОГОНВАНЕ ТЕСТ ООД', 'OOD', 'ok')");

    const get = store.get;
    const reads = [];
    store.get = async (key) => {
      reads.push(key);
      return get(key);
    };
    assert.equal(await run({ store }), 0);
    assert.equal(heads(objects).length, 2);
    assert.equal(objects.get(firstKey), firstBody);
    assert.ok(!reads.includes(firstKey), 'the new fingerprint cannot restore the first pass');
    assert.equal(reads.filter((key) => key.startsWith('parse-cache/')).length, FOLDERS.length);
    assert.ok(!reads.some((key) => key.endsWith('.xml')), 'cached parses supply every XML record');
  } finally {
    db.close();
    delete process.env.CACBG_REGISTRY_DB;
    delete process.env.SIGMA_RUN_ID;
  }
});

test('a legacy head is fingerprint checked, and a missing part refuses the whole head', async () => {
  clearStaging();
  const first = corpus();
  process.env.SIGMA_RUN_ID = '00000000-0000-4000-8000-0000000000ff';
  assert.equal(await run({ store: first.store, yieldAfterFolders: 1 }), 75);
  const [old] = heads(first.objects);
  const legacyKey = `checkpoints/${process.env.SIGMA_RUN_ID}/head.json`;
  const key = headKey(process.env.SIGMA_RUN_ID, old.fingerprint);
  const accepted = first.objects.get(key);
  first.objects.delete(key);
  first.objects.set(legacyKey, accepted);
  assert.equal(await run({ store: first.store }), 0, 'the older head is still readable');
  assert.deepEqual(
    heads(first.objects).find(
      (head) => head.fingerprint === old.fingerprint && head.folders.length === 3,
    )?.folders,
    FOLDERS,
  );

  // Same run id, a corpus whose inventory changed: the head no longer describes these inputs.
  clearStaging();
  const other = corpus();
  other.objects.set('2024/d1.xml', Buffer.from(xml(person('changed'), 'HASH2')));
  const index = JSON.parse(other.objects.get('2024/.index.json').toString('utf8'));
  index.files[0].sha256 = digest(other.objects.get('2024/d1.xml'));
  other.objects.set('2024/.index.json', Buffer.from(JSON.stringify(index)));
  const stamp = JSON.parse(other.objects.get('.corpus-complete.json').toString('utf8'));
  stamp.inventory[0].sha256 = digest(other.objects.get('2024/.index.json'));
  other.objects.set('.corpus-complete.json', Buffer.from(JSON.stringify(stamp)));
  delete process.env.SIGMA_RUN_ID;
  assert.equal(await run({ store: other.store }), 0);
  const changedGolden = outputs();
  // Now the same changed corpus, but carrying the head of the previous inputs: it must be ignored.
  clearStaging();
  process.env.SIGMA_RUN_ID = '00000000-0000-4000-8000-0000000000ff';
  other.objects.set(legacyKey, accepted);
  assert.equal(await run({ store: other.store }), 0);
  assert.deepEqual(outputs(), changedGolden);

  // The head is for these inputs, but a part is gone: refuse rather than resume half a folder.
  clearStaging();
  const third = corpus();
  process.env.SIGMA_RUN_ID = '00000000-0000-4000-8000-0000000000fe';
  assert.equal(await run({ store: third.store, yieldAfterFolders: 1 }), 75);
  for (const key of [...third.objects.keys()])
    if (key.includes('/2024/')) third.objects.delete(key);
  await assert.rejects(run({ store: third.store }), /Checkpoint part missing/);
  delete process.env.SIGMA_RUN_ID;
  fs.rmSync(dir, { recursive: true, force: true });
});
