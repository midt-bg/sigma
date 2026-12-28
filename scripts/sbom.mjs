#!/usr/bin/env node
// A CycloneDX 1.6 list of the npm packages a commit locks (.github/workflows/sbom.yml writes one per release
// tag; docs/deploy.md, „Списък на компонентите“).
//
//   node scripts/sbom.mjs <commit or tag> [--version name] [--out file]
//
// It reads pnpm-lock.yaml and the workspaces' package.json out of git at that commit, not from the working
// tree, and takes every date and id from the commit. So the same commit always gives the same file, and the
// list of an old release can be written again at any time.
//
// It holds everything the lockfile does, build and test tools included, with the checksum pnpm installs by and
// the graph of who needs whom. It does not hold licences (the lockfile has none) or the system packages of the
// declarations container's image. A lockfile it does not understand is an error, never a shorter list.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { posix } from 'node:path';
import { parseArgs } from 'node:util';
import { isMain } from './check-docs.mjs';

const REPOSITORY = 'midt-bg/sigma';
const LOCKFILE = 'pnpm-lock.yaml';
const DEPENDENCY_FIELDS = ['dependencies', 'devDependencies', 'optionalDependencies'];

const LINE = /^( *)(?:'((?:[^']|'')+)'|([^\s'"#?\-{[&*!|>%@`][^:]*(?::[^\s:][^:]*)*)):(?: (.+))?$/;
const unquote = (text) => (/^'.*'$/.test(text) ? text.slice(1, -1).replaceAll("''", "'") : text);

/**
 * The part of YAML that pnpm writes: nested maps by indentation, scalars on one line, lists of scalars. Flow
 * values ({…}) stay as text. Anything else throws, with its line.
 */
export function parseLockYaml(text) {
  const root = {};
  const open = [{ indent: -1, value: root }];
  for (const [index, line] of text.split('\n').entries()) {
    if (line.trim() === '') continue;
    const fail = () => {
      throw new Error(`${LOCKFILE}:${index + 1}: not understood: ${line.slice(0, 80)}`);
    };
    const indent = line.search(/\S/);
    while (open.at(-1).indent >= indent) open.pop();
    const parent = open.at(-1);
    const item = /^ *- (.+)$/.exec(line);
    if (item) {
      // A list is the value of the key just above it, which was opened as an empty map.
      if (!Array.isArray(parent.value)) {
        if (!parent.owner || Object.keys(parent.value).length > 0) fail();
        parent.value = parent.owner[parent.key] = [];
      }
      parent.value.push(unquote(item[1]));
      continue;
    }
    const match = LINE.exec(line);
    if (!match || Array.isArray(parent.value)) fail();
    const key = match[2]?.replaceAll("''", "'") ?? match[3];
    if (Object.hasOwn(parent.value, key)) fail();
    const scalar = match[4];
    if (scalar !== undefined && /^([|>&*!]|["{[].*[^"}\]]$)/.test(scalar)) fail();
    const value = scalar === undefined ? Object.create(null) : unquote(scalar);
    parent.value[key] = value;
    if (scalar === undefined) open.push({ indent, value, owner: parent.value, key });
  }
  return root;
}

const withoutPeers = (id) => id.replace(/\(.*$/, '');

function npmComponent(id, entry) {
  const [, name, version] = /^(@?[^@]+)@([^@:/]+)$/.exec(id) ?? [];
  const integrity = /^\{integrity: sha512-([A-Za-z0-9+/]{86}==)\}$/.exec(entry.resolution ?? '');
  // A tarball or git dependency has neither; list it on purpose, with where it comes from, if one is added.
  if (!name || !integrity) throw new Error(`${id}: not a registry package with a SHA-512 checksum`);
  const [group, base] = name.startsWith('@') ? name.split('/') : [undefined, name];
  const purl = `pkg:npm/${group ? `${encodeURIComponent(group)}/` : ''}${base}@${encodeURIComponent(version)}`;
  return {
    type: 'library',
    'bom-ref': purl,
    ...(group && { group }),
    name: base,
    version,
    purl,
    hashes: [{ alg: 'SHA-512', content: Buffer.from(integrity[1], 'base64').toString('hex') }],
  };
}

/**
 * The document. `workspaceNames` maps each importer path of the lockfile (`apps/web`) to its package name.
 */
export function buildSbom({ lockText, workspaceNames, commit, date, version }) {
  const lock = parseLockYaml(lockText);
  if (lock.lockfileVersion !== '9.0')
    throw new Error(`Lockfile version ${lock.lockfileVersion} is not known`);
  const { importers, packages, snapshots } = lock;
  for (const section of [importers, packages, snapshots]) {
    if (!section || Object.keys(section).length === 0)
      throw new Error('The lockfile has an empty section');
  }

  const components = new Map(
    Object.entries(packages).map(([id, entry]) => [id, npmComponent(id, entry)]),
  );
  const workspaceRef = (path) => (path === '.' ? 'sigma' : `sigma/${path}`);
  const refOf = (name, spec, from) => {
    if (spec.startsWith('link:')) {
      const path = posix.join(from, spec.slice('link:'.length));
      if (!Object.hasOwn(importers, path)) throw new Error(`${from}: no workspace at ${path}`);
      return workspaceRef(path);
    }
    // `name: 1.2.3(peers)`, or for an alias `name: other@1.2.3(peers)`.
    const base = withoutPeers(spec);
    const found = components.get(`${name}@${base}`) ?? components.get(base);
    if (!found) throw new Error(`${from}: ${name}@${base} is not among the locked packages`);
    return found['bom-ref'];
  };

  const edges = new Map([...components.values()].map((c) => [c['bom-ref'], new Set()]));
  // A package appears once per set of peers in `snapshots`; its edges are joined here.
  for (const [id, entry] of Object.entries(snapshots)) {
    const component = components.get(withoutPeers(id));
    if (!component) throw new Error(`${id} is installed but not among the locked packages`);
    for (const field of ['dependencies', 'optionalDependencies']) {
      for (const [name, spec] of Object.entries(entry[field] ?? {})) {
        edges.get(component['bom-ref']).add(refOf(name, spec, id));
      }
    }
  }
  const workspaces = [];
  for (const [path, entry] of Object.entries(importers)) {
    const ref = workspaceRef(path);
    const needs = new Set();
    for (const field of DEPENDENCY_FIELDS) {
      for (const [name, dependency] of Object.entries(entry[field] ?? {})) {
        needs.add(refOf(name, dependency.version, path));
      }
    }
    edges.set(ref, needs);
    if (path === '.') continue;
    if (!workspaceNames[path]) throw new Error(`${path}: no package name`);
    workspaces.push({
      type: path.startsWith('apps/') ? 'application' : 'library',
      'bom-ref': ref,
      name: workspaceNames[path],
      version,
    });
    edges.get('sigma')?.add(ref);
  }

  const lockHash = createHash('sha256').update(lockText).digest('hex');
  const id = createHash('sha256').update(`${commit}\n${version}\n${lockHash}`).digest('hex');
  return {
    $schema: 'http://cyclonedx.org/schema/bom-1.6.schema.json',
    bomFormat: 'CycloneDX',
    specVersion: '1.6',
    // A UUID of version 8 (RFC 9562: contents of one's own), from the commit rather than from chance.
    serialNumber: `urn:uuid:${id.slice(0, 8)}-${id.slice(8, 12)}-8${id.slice(13, 16)}-8${id.slice(17, 20)}-${id.slice(20, 32)}`,
    version: 1,
    metadata: {
      timestamp: date,
      lifecycles: [{ phase: 'pre-build' }],
      tools: { components: [{ type: 'application', name: 'scripts/sbom.mjs' }] },
      component: {
        type: 'application',
        'bom-ref': 'sigma',
        name: 'sigma',
        version,
        purl: `pkg:github/${REPOSITORY}@${commit}`,
        externalReferences: [
          { type: 'vcs', url: `https://github.com/${REPOSITORY}/tree/${commit}` },
        ],
        properties: [
          { name: 'sigma:commit', value: commit },
          { name: 'sigma:pnpm-lock-sha256', value: lockHash },
        ],
      },
    },
    components: [...workspaces, ...components.values()],
    dependencies: [...edges].map(([ref, needs]) => ({ ref, dependsOn: [...needs].sort() })),
  };
}

function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { version: { type: 'string' }, out: { type: 'string' } },
  });
  const [ref, ...rest] = positionals;
  if (!ref || ref.startsWith('-') || rest.length > 0) {
    throw new Error('usage: node scripts/sbom.mjs <commit or tag> [--version name] [--out file]');
  }
  const git = (...args) =>
    execFileSync('git', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  const commit = git('rev-parse', '--verify', `${ref}^{commit}`).trim();
  const show = (path) => git('show', `${commit}:${path}`);
  const lockText = show(LOCKFILE);
  const paths = Object.keys(parseLockYaml(lockText).importers ?? {}).filter((path) => path !== '.');
  const sbom = buildSbom({
    lockText,
    workspaceNames: Object.fromEntries(
      paths.map((path) => [path, JSON.parse(show(`${path}/package.json`)).name]),
    ),
    commit,
    date: new Date(git('show', '-s', '--format=%cI', commit).trim()).toISOString(),
    version: values.version ?? ref,
  });
  const text = `${JSON.stringify(sbom, null, 2)}\n`;
  if (!values.out) return void process.stdout.write(text);
  writeFileSync(values.out, text);
  console.log(`${values.out}: ${sbom.components.length} components of ${commit}`);
}

if (isMain(import.meta.url, process.argv[1])) {
  try {
    main();
  } catch (error) {
    console.error(`sbom: ${error.message}`);
    process.exitCode = 1;
  }
}
