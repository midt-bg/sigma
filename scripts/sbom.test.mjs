import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { buildSbom, parseLockYaml } from './sbom.mjs';

const COMMIT = '0123456789abcdef0123456789abcdef01234567';
const sum = (byte) => Buffer.alloc(64, byte).toString('base64');
const locked = (byte) => `{integrity: sha512-${sum(byte)}}`;

// Invented packages, in the shapes pnpm writes: scopes, peers, an alias, an optional one, a workspace link.
const LOCK = `lockfileVersion: '9.0'

importers:

  .:
    devDependencies:
      '@test/tool':
        specifier: ^1.0.0
        version: 1.0.0(peer@2.0.0)

  apps/site:
    dependencies:
      '@sigma/lib':
        specifier: workspace:*
        version: link:../../packages/lib
      other-name:
        specifier: npm:peer@2.0.0
        version: peer@2.0.0

  packages/lib: {}

packages:

  '@test/tool@1.0.0':
    resolution: ${locked(1)}
    engines: {node: '>=18'}
    peerDependencies:
      peer: ^1 || ^2

  native@3.0.0+build:
    resolution: ${locked(2)}
    cpu: [x64]
    os: [linux]

  peer@2.0.0:
    resolution: ${locked(3)}
    deprecated: 'Not used: it''s only a test'

snapshots:

  '@test/tool@1.0.0(peer@2.0.0)':
    dependencies:
      peer: 2.0.0
    optionalDependencies:
      native: 3.0.0+build
    transitivePeerDependencies:
      - one
      - '@two/three'

  native@3.0.0+build:
    optional: true

  peer@2.0.0: {}
`;
const names = { 'apps/site': '@sigma/site', 'packages/lib': '@sigma/lib' };
const build = (lockText, extra = {}) =>
  buildSbom({
    lockText,
    workspaceNames: names,
    commit: COMMIT,
    date: '2026-12-28T10:00:00.000Z',
    version: 'v9.9.9',
    ...extra,
  });

/** The rules of the CycloneDX 1.6 JSON schema for the fields this document uses. */
function assertCycloneDx(sbom) {
  assert.equal(sbom.bomFormat, 'CycloneDX');
  assert.equal(sbom.specVersion, '1.6');
  assert.equal(sbom.version, 1);
  assert.match(
    sbom.serialNumber,
    /^urn:uuid:[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}$/,
  );
  assert.equal(new Date(sbom.metadata.timestamp).toISOString(), sbom.metadata.timestamp);
  const all = [sbom.metadata.component, ...sbom.components];
  for (const component of all) {
    assert.ok(['application', 'library'].includes(component.type));
    assert.ok(component.name && component.version && component['bom-ref']);
    for (const { alg, content } of component.hashes ?? []) {
      assert.equal(alg, 'SHA-512');
      assert.match(content, /^[0-9a-f]{128}$/);
    }
  }
  const refs = new Set(all.map((c) => c['bom-ref']));
  assert.equal(refs.size, all.length, 'bom-ref is unique');
  assert.deepEqual(new Set(sbom.dependencies.map((d) => d.ref)), refs);
  for (const { dependsOn } of sbom.dependencies) {
    assert.equal(new Set(dependsOn).size, dependsOn.length);
    for (const ref of dependsOn) assert.ok(refs.has(ref), ref);
  }
}

test('lists every locked package with its checksum, and who needs it', () => {
  const sbom = build(LOCK);
  assertCycloneDx(sbom);
  const TOOL = 'pkg:npm/%40test/tool@1.0.0';
  const NATIVE = 'pkg:npm/native@3.0.0%2Bbuild';
  const PEER = 'pkg:npm/peer@2.0.0';
  assert.deepEqual(
    sbom.components.map((c) => c.purl ?? c.name),
    ['@sigma/site', '@sigma/lib', TOOL, NATIVE, PEER],
  );
  const tool = sbom.components.find((c) => c.purl === TOOL);
  assert.deepEqual([tool.group, tool.name, tool.version], ['@test', 'tool', '1.0.0']);
  assert.equal(tool.hashes[0].content, '01'.repeat(64));
  assert.deepEqual(Object.fromEntries(sbom.dependencies.map((d) => [d.ref, d.dependsOn])), {
    sigma: [TOOL, 'sigma/apps/site', 'sigma/packages/lib'],
    'sigma/apps/site': [PEER, 'sigma/packages/lib'],
    'sigma/packages/lib': [],
    [TOOL]: [NATIVE, PEER],
    [NATIVE]: [],
    [PEER]: [],
  });
});

test('names the commit, and the same commit gives the same document', () => {
  const sbom = build(LOCK);
  assert.equal(sbom.metadata.component.purl, `pkg:github/midt-bg/sigma@${COMMIT}`);
  assert.ok(sbom.metadata.component.properties.some(({ value }) => value === COMMIT));
  assert.deepEqual(build(LOCK), sbom);
  const other = build(LOCK, { commit: COMMIT.replace('0', 'f') });
  assert.notEqual(other.serialNumber, sbom.serialNumber);
});

test('a lockfile it does not understand is an error, not a shorter list', () => {
  for (const [from, to, error] of [
    ["lockfileVersion: '9.0'", "lockfileVersion: '10.0'", /not known/],
    [`resolution: ${locked(3)}`, 'resolution: {tarball: https://example.org/x.tgz}', /checksum/],
    ['      peer: 2.0.0\n', '      peer: 2.0.1\n', /not among the locked/],
    ['link:../../packages/lib', 'link:../../packages/gone', /no workspace/],
    ['  peer@2.0.0: {}\n', '  extra@1.0.0: {}\n', /not among the locked/],
    ['    optional: true', '    optional: >-\n      true', /not understood/],
    ['  packages/lib: {}', '  ? packages/lib\n  : {}', /not understood/],
    [/^packages:[\s\S]*?(?=^snapshots:)/m, '', /empty section/],
  ]) {
    const changed = LOCK.replace(from, to);
    assert.notEqual(changed, LOCK);
    assert.throws(() => build(changed), error, String(from));
  }
});

test('understands the repository’s own lockfile', () => {
  const lockText = readFileSync('pnpm-lock.yaml', 'utf8');
  const paths = Object.keys(parseLockYaml(lockText).importers).filter((path) => path !== '.');
  const sbom = build(lockText, { workspaceNames: Object.fromEntries(paths.map((p) => [p, p])) });
  assertCycloneDx(sbom);
  // Counted without the parser: one checksum per package.
  const packages = lockText.match(/^ {4}resolution: \{integrity: /gm).length;
  assert.equal(sbom.components.length, packages + paths.length);
});

test('reads the lockfile of the given commit, not of the working tree', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sbom-'));
  try {
    const git = (...args) =>
      execFileSync(
        'git',
        ['-c', 'user.name=Test', '-c', 'user.email=test@example.org', '-C', dir, ...args],
        { encoding: 'utf8' },
      ).trim();
    for (const [path, name] of Object.entries(names)) {
      mkdirSync(join(dir, path), { recursive: true });
      writeFileSync(join(dir, path, 'package.json'), JSON.stringify({ name }));
    }
    writeFileSync(join(dir, 'pnpm-lock.yaml'), LOCK);
    git('init', '-q');
    git('add', '.');
    git('commit', '-q', '-m', 'test');
    git('tag', '-a', 'v1.0.0', '-m', 'test');
    writeFileSync(join(dir, 'pnpm-lock.yaml'), 'changed since');
    const cli = (...args) =>
      spawnSync(process.execPath, [resolve('scripts/sbom.mjs'), ...args], {
        cwd: dir,
        encoding: 'utf8',
      });
    const { status, stdout, stderr } = cli('v1.0.0');
    assert.equal(status, 0, stderr);
    const sbom = JSON.parse(stdout);
    assertCycloneDx(sbom);
    assert.equal(sbom.metadata.component.version, 'v1.0.0');
    assert.ok(sbom.metadata.component.purl.endsWith(`@${git('rev-parse', 'HEAD')}`));
    assert.equal(cli('v2.0.0').status, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
