// Docs integrity gate (#102, #214). Three asserts, mirroring the philosophy of
// scripts/integrity-checks.mjs: don't just print — fail CI on drift.
//
//   1. No dangling refs. Every repo-root-relative `docs/<path>.md` mentioned in
//      source (code comments, README, the docs themselves) must resolve to a
//      real file. Refs inside a URL/longer path are ignored, and test files
//      (*.test.*) are skipped — their doc-shaped strings are fixtures, not refs.
//      Applied migrations are skipped too: their text is frozen. This one reads the
//      raw text on purpose, code blocks included: a command or a comment that names
//      a doc must name a real one.
//   2. No broken relative links. In every markdown document of the repo, wherever
//      it is (gitignored directories aside), the target of a relative link must
//      exist: a document, any other file, or a directory. Inline links, images, reference definitions
//      and <a href>/<img src> count; percent-encoded paths are decoded; a leading
//      `/` means the repo root, as on GitHub. A path that climbs out of the repo is
//      an error even when something is there on this machine, and so is a symlink
//      that leads out. A `#anchor` into a
//      markdown document (the same one, another one, or a directory's README.md)
//      must be a heading's GitHub anchor, the -1, -2 of a repeated heading
//      included, or an explicit id (<a id>, <a name>).
//      Not checked: external addresses (anything with a scheme, or `//host`), code
//      blocks, code spans and HTML comments, and `#L10` anchors into source files.
//      This is a line scanner, not a markdown parser: a quote nested in a list item
//      on the item's first line (`- > …`) is read as plain text.
//   3. No orphan docs. Every `docs/**/*.md` must be reachable from the docs index
//      (docs/README.md), or — for ADRs — from docs/adr/README.md. Keeps the
//      index honest so a new doc can't land unlinked.
//
// The scanning/matching logic is pure (strings + path lists) and is exercised
// adversarially by scripts/check-docs.test.mjs; main() wires it to the real repo
// and exits non-zero if any of the three finds something, after printing all of it.

import { readFileSync, readdirSync, realpathSync, statSync, existsSync } from 'node:fs';
import { join, relative, dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

// Where source-level doc references can live. Excludes node_modules, build
// output and the lockfile by construction (we never descend into them).
const SCAN_ROOTS = [
  'README.md',
  'AGENTS.md',
  'CONTRIBUTING.md',
  'docs',
  'packages',
  'apps',
  'scripts',
];
// .git and what .gitignore keeps out of the repo.
const SKIP_DIRS = new Set([
  ...[
    '.git',
    'node_modules',
    '.pnpm-store',
    'dist',
    'build',
    '.react-router',
    '.turbo',
    '.wrangler',
  ],
  ...['data', 'coverage', 'playwright-report', 'test-results', 'scratch', '.policy-source'],
  ...['.worktrees', '.codex-workers'],
]);
const TEXT_EXT = /\.(md|ts|tsx|js|mjs|cjs|jsx|sql|json|yml|yaml)$/;
const DOCS_REF = /\bdocs\/[A-Za-z0-9_./-]+\.md\b/g;

const LINK_TITLE = /(?:\s+(?:"[^"]*"|'[^']*'|\([^()]*\)))?/.source;
// Inline `](target "title")`; the target may be in <…> or hold one level of balanced parentheses.
const INLINE_LINK = new RegExp(
  /(?<!\\)\]\(\s*(<[^<>\n]*>|(?:\\.|[^\s()\\]|\([^\s()]*\))*)/.source + LINK_TITLE + /\s*\)/.source,
  'g',
);
// Reference-style definition `[label]: target "title"`; the target may be on the next line, unless that is a
// rule or a heading's underline. `[^1]:` is a footnote, not a link.
const LINK_DEFINITION = new RegExp(
  /^[ \t>]*\[(?!\^)[^\]\n]+\]:[ \t]*(?:\n[ \t>]*(?![-=*_]+[ \t]*$))?(<[^<>\n]*>|[^\s<]\S*)/.source +
    LINK_TITLE +
    /[ \t]*$/.source,
  'gm',
);
const HTML_LINK = /<(?:a|img)\b[^>]*?\s(?:href|src)\s*=\s*(?:"([^"]*)"|'([^']*)')/gi;
const HTML_ID = /<[a-z][^>]*?\sid\s*=\s*(?:"([^"]*)"|'([^']*)')/gi;
const HTML_NAME = /<a\b[^>]*?\sname\s*=\s*(?:"([^"]*)"|'([^']*)')/gi;
const EXTERNAL = /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i;
const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0' };

// ── pure helpers (unit-tested in check-docs.test.mjs) ──────────────────────────

/** `true` for a markdown doc path. Non-.md files under docs/ (schemas, fixtures) are not docs. */
export function isMarkdown(path) {
  return path.endsWith('.md');
}

/** `true` for a test/spec file — excluded from the ref scan (its doc paths are fixtures). */
export function isTestFile(path) {
  return /\.(test|spec)\.[mc]?[jt]sx?$/.test(path);
}

/**
 * `true` for a migration: its text is frozen once applied (packages/db/migrations.lock), so a doc it names
 * may move after it and the migration cannot follow. 0000_init.sql still names the pipeline doc by the name
 * it had in June.
 */
export function isLockedMigration(path) {
  return /(^|\/)packages\/db\/migrations\/\d{4}_[^/]+\.sql$/.test(path);
}

/** `true` iff this module is the entry point — URL-safe (percent-encoded paths, spaces, non-ASCII). */
export function isMain(importMetaUrl, argvPath) {
  return Boolean(argvPath) && importMetaUrl === pathToFileURL(argvPath).href;
}

/**
 * Root-relative `docs/<path>.md` refs in a blob of text. Excludes any occurrence
 * that is a segment inside a URL or a longer path (immediately preceded by `/`):
 * a ref we validate is repo-root-relative, so it is never preceded by `/`.
 */
export function extractDocsRefs(text) {
  const refs = [];
  for (const m of text.matchAll(DOCS_REF)) {
    if (m.index > 0 && text[m.index - 1] === '/') continue; // URL / non-root path segment
    refs.push(m[0]);
  }
  return refs;
}

/** The same text with every character but the line breaks blanked, so offsets and line numbers hold. */
function blank(text) {
  return text.replace(/[^\n]/g, ' ');
}

/** A line without its quote markers, at most `max` of them, and how many there were. */
function unquote(line, max = Infinity) {
  let body = line;
  let depth = 0;
  for (let m; depth < max && (m = /^ {0,3}> ?/.exec(body)); depth++) body = body.slice(m[0].length);
  return { body, depth };
}

/**
 * The text without front matter, fenced code, indented code and comments that start a line: what is left is
 * prose, where a link is a link and a heading a heading. Inside a list item code is indented past the item's
 * own text, so the open items are tracked.
 */
export function stripCodeBlocks(text) {
  const lines = text.split('\n');
  const out = [];
  let items = []; // text columns of the open list items, outermost first
  let block = null; // the open fence or comment: what closes it, and the quote and list item it is in
  let afterBlank = true; // indented code cannot interrupt a paragraph
  let inIndented = false;
  let i = 0;
  if (lines[0].trim() === '---') {
    const end = lines.findIndex((line, n) => n > 0 && line.trim() === '---');
    if (end > 0) for (; i <= end; i++) out.push(blank(lines[i]));
  }
  for (; i < lines.length; i++) {
    const line = lines[i];
    const quoted = unquote(line, block?.depth);
    const body = quoted.body.replace(/\t/g, '    ');
    const indent = body.search(/\S/); // -1 on a blank line
    // Without its own end, a block ends with the quote or the list item it is in.
    if (block && (quoted.depth < block.depth || (indent >= 0 && indent < block.column)))
      block = null;
    if (block) {
      out.push(blank(line));
      if (block.end.test(body.slice(block.column))) block = null;
      continue;
    }
    if (indent < 0) {
      out.push(line);
      afterBlank = true;
      continue;
    }
    const open = items.filter((column) => column <= indent);
    let base = open.at(-1) ?? 0;
    if (indent - base >= 4 && (afterBlank || inIndented)) {
      out.push(blank(line));
      afterBlank = false;
      inIndented = true;
      continue;
    }
    inIndented = false;
    // A lazy continuation line keeps the item open; anything after a blank line, or a new marker, does not.
    let rest = body.slice(base);
    const marker = /^(\s*)([-*+]|\d{1,9}[.)])(\s+)(?=\S)/;
    if (afterBlank || marker.test(body)) items = open;
    for (let m = marker.exec(body), column = 0; m; m = marker.exec(rest)) {
      column += m[1].length + m[2].length + (m[3].length > 4 ? 1 : m[3].length);
      items.push(column);
      base = column;
      rest = body.slice(column);
    }
    afterBlank = false;
    const fence = /^ {0,3}(`{3,}(?=[^`]*$)|~{3,})/.exec(rest)?.[1];
    const comment = /^ {0,3}<!--(?!.*-->)/.test(rest);
    if (fence || comment) {
      const end = fence ? new RegExp(`^ {0,3}${fence[0]}{${fence.length},}\\s*$`) : /-->/;
      block = { end, depth: quoted.depth, column: base };
    }
    out.push(block ? blank(line) : line);
  }
  return out.join('\n');
}

/** Prose with code spans and HTML comments blanked. A span ends with its paragraph, list item or table row. */
function stripInlineCode(prose) {
  return prose
    .split(/(\n(?=[ \t>]*(?:\n|[-*+] |\d+[.)] |#{1,6} |\|)))/)
    .map((block) => block.replace(/(?<![\\`])(`+)(?!`)[\s\S]*?(?<!`)\1(?!`)/g, blank))
    .join('')
    .replace(/<!--[\s\S]*?-->/g, blank);
}

function decodeEntities(text) {
  return text.replace(/&(?:#(\d+)|#x([0-9a-f]+)|([a-z]+));/gi, (all, dec, hex, name) => {
    if (name) return ENTITIES[name] ?? all;
    const code = dec ? Number(dec) : parseInt(hex, 16);
    return code <= 0x10ffff ? String.fromCodePoint(code) : all;
  });
}

/** Every link target in a markdown text, as written, with its line. External ones included. */
export function extractLinks(text) {
  const prose = stripInlineCode(stripCodeBlocks(text));
  const links = [];
  for (const re of [INLINE_LINK, LINK_DEFINITION, HTML_LINK]) {
    for (const m of prose.matchAll(re)) {
      const raw = (m[1] ?? m[2]).replace(/^<(.*)>$/, '$1');
      const target =
        re === HTML_LINK ? raw : raw.replace(/\\([!-/:-@[-`{-~])/g, (_, escaped) => escaped);
      const at = m.index + m[0].search(/\S/);
      links.push({ target: decodeEntities(target), line: prose.slice(0, at).split('\n').length });
    }
  }
  return links.sort((a, b) => a.line - b.line);
}

/** `path` and `anchor` of a relative target, percent-decoded; `null` if the encoding is malformed. */
export function splitTarget(target) {
  const [, path, anchor] = /^([^?#]*)(?:\?[^#]*)?(?:#(.*))?$/s.exec(target);
  try {
    return { path: decodeURIComponent(path), anchor: decodeURIComponent(anchor ?? '') };
  } catch {
    return null;
  }
}

/** The anchor GitHub gives a heading, before the suffix of a repeated one. */
export function headingAnchor(markdown) {
  const code = [];
  const rendered = decodeEntities(
    markdown
      // Code spans keep their text as it is, so it is set aside while the markup around it goes.
      .replace(/(?<![\\`])(`+)(?!`)(.*?)(?<!`)\1(?!`)/g, (_, _ticks, span) => {
        code.push(span.replace(/^ (.*\S.*) $/, '$1'));
        return `\u0000${code.length - 1}\u0000`;
      })
      .replace(/<!--.*?-->|<\/?[a-z][^>]*>/gi, '')
      .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
      .replace(/\[([^\]]*)\](?:\((?:[^()]|\([^()]*\))*\)|\[[^\]]*\])/g, '$1')
      .replace(/(?<![\p{L}\p{N}\\_])(_{1,3})(?=\S)(.+?)(?<=[^\s\\])\1(?![\p{L}\p{N}_])/gu, '$2'),
  ).replace(/\u0000(\d+)\u0000/g, (_, n) => code[n]);
  return rendered
    .trim()
    .toLowerCase()
    .replace(/[^\p{Alphabetic}\p{M}\p{Nd}\p{Pc}\- ]/gu, '')
    .replace(/ /g, '-');
}

/** All anchors of a markdown document: headings in GitHub's numbering, plus explicit ids. */
export function documentAnchors(text) {
  const prose = stripCodeBlocks(text);
  const anchors = new Set();
  const seen = new Map();
  const addHeading = (heading) => {
    const base = headingAnchor(heading);
    let anchor = base;
    while (seen.has(anchor)) {
      seen.set(base, seen.get(base) + 1);
      anchor = `${base}-${seen.get(base)}`;
    }
    seen.set(anchor, 0);
    anchors.add(anchor);
  };
  let paragraph = [];
  for (const line of prose.split('\n')) {
    const body = unquote(line).body.replace(/^\s*(?:(?:[-*+]|\d+[.)])\s+)+/, '');
    const atx = /^\s*#{1,6}(?:\s+(.*?))??(?:\s+#+)?\s*$/.exec(body);
    if (atx) {
      addHeading(atx[1] ?? '');
      paragraph = [];
    } else if (paragraph.length && /^ {0,3}(?:=+|-+)\s*$/.test(line)) {
      addHeading(paragraph.join(' '));
      paragraph = [];
    } else if (!body.trim() || body !== line || /^\s*(?:\||<!--)/.test(line)) {
      paragraph = []; // a list item, a quote or a table row is not the text of an underlined heading
    } else {
      paragraph.push(line.trim());
    }
  }
  const markup = stripInlineCode(prose);
  for (const re of [HTML_ID, HTML_NAME])
    for (const m of markup.matchAll(re)) anchors.add(decodeEntities(m[1] ?? m[2]));
  return anchors;
}

/**
 * Repo-relative path a link in `fromFile` points to, or `null` when it climbs out of the repo — even if it
 * comes back in, since that only works under one name of the checkout directory.
 */
export function resolveInRepo(fromFile, path) {
  const segments = path.startsWith('/') ? [] : fromFile.split('/').slice(0, -1);
  for (const part of path.split('/')) {
    if (part === '' || part === '.') continue;
    if (part !== '..') segments.push(part);
    else if (segments.pop() === undefined) return null;
  }
  return segments.join('/');
}

/**
 * Repo-internal markdown documents an index file's text links to; external URLs skipped.
 * Handles every form extractLinks does (`#anchor`, `"title"`, reference-style definitions, …),
 * so a doc linked in any of those forms is not miscounted as an orphan.
 */
export function linkTargets(text) {
  return extractLinks(text)
    .filter(({ target }) => !EXTERNAL.test(target))
    .map(({ target }) => splitTarget(target)?.path ?? '')
    .filter(isMarkdown);
}

/** Docs not reachable from an index and not explicitly exempt. */
export function computeOrphans(mdDocs, indexed, exempt) {
  return mdDocs.filter((p) => !exempt.has(p) && !indexed.has(p));
}

// ── fs wiring ──────────────────────────────────────────────────────────────────

function walk(abs, out = []) {
  if (!existsSync(abs)) return out;
  const st = statSync(abs);
  if (st.isFile()) {
    if (TEXT_EXT.test(abs)) out.push(abs);
    return out;
  }
  for (const entry of readdirSync(abs, { withFileTypes: true })) {
    // What a symlink leads to is read where it is, if it is in the repo at all.
    if (SKIP_DIRS.has(entry.name) || entry.isSymbolicLink()) continue;
    walk(join(abs, entry.name), out);
  }
  return out;
}

// Markdown link targets of an index file, resolved to repo-relative doc paths.
function linkedFrom(indexAbs) {
  const from = relative(ROOT, indexAbs);
  return new Set(
    linkTargets(readFileSync(indexAbs, 'utf8')).map((target) => resolveInRepo(from, target)),
  );
}

export function findDanglingRefs(files) {
  const dangling = [];
  for (const abs of files) {
    for (const ref of extractDocsRefs(readFileSync(abs, 'utf8'))) {
      if (!existsSync(join(ROOT, ref))) {
        dangling.push({ file: relative(ROOT, abs), ref });
      }
    }
  }
  return dangling;
}

/** Relative links of the given markdown files whose target file, directory or anchor is not there. */
export function findBrokenLinks(files) {
  const anchorsOf = new Map();
  const hasAnchor = (abs, anchor) => {
    if (!anchorsOf.has(abs)) anchorsOf.set(abs, documentAnchors(readFileSync(abs, 'utf8')));
    return anchorsOf.get(abs).has(anchor);
  };
  const problem = (file, target) => {
    const parts = splitTarget(target);
    if (!parts) return 'malformed percent-encoding';
    const to = parts.path ? resolveInRepo(file, parts.path) : file;
    if (to === null) return 'points outside the repository';
    let abs = join(ROOT, to);
    if (!existsSync(abs)) return 'no such file or directory';
    if (relative(realpathSync(ROOT), realpathSync(abs)).split('/')[0] === '..')
      return 'points outside the repository';
    const isDirectory = statSync(abs).isDirectory();
    if (!isDirectory && parts.path.endsWith('/')) return 'not a directory';
    if (!parts.anchor) return null;
    // GitHub shows a directory with its README below the listing, so an anchor there is the README's.
    if (isDirectory) abs = join(abs, 'README.md');
    if (!existsSync(abs)) return `no README.md for #${parts.anchor}`;
    if (isMarkdown(abs) && !hasAnchor(abs, parts.anchor)) return `no anchor #${parts.anchor}`;
    return null;
  };

  const broken = [];
  for (const abs of files) {
    const file = relative(ROOT, abs);
    for (const { target, line } of extractLinks(readFileSync(abs, 'utf8'))) {
      if (EXTERNAL.test(target)) continue;
      const reason = problem(file, target);
      if (reason) broken.push({ file, line, target, reason });
    }
  }
  return broken;
}

export function findOrphanDocs() {
  const docsRoot = join(ROOT, 'docs');
  const allDocs = walk(docsRoot)
    .map((abs) => relative(ROOT, abs))
    .filter(isMarkdown); // only markdown is a "doc" that must be indexed
  const indexed = new Set();
  const topIndex = join(docsRoot, 'README.md');
  const adrIndex = join(docsRoot, 'adr', 'README.md');
  if (existsSync(topIndex)) for (const p of linkedFrom(topIndex)) indexed.add(p);
  if (existsSync(adrIndex)) for (const p of linkedFrom(adrIndex)) indexed.add(p);

  // The index files themselves and the ADR template are reachable by definition.
  const exempt = new Set(['docs/README.md', 'docs/adr/README.md', 'docs/adr/_template.md']);
  return computeOrphans(allDocs, indexed, exempt);
}

function main() {
  const files = SCAN_ROOTS.flatMap((r) => walk(join(ROOT, r))).filter(
    (abs) => !isTestFile(abs) && !isLockedMigration(abs),
  );
  const dangling = findDanglingRefs(files);
  const broken = findBrokenLinks(walk(ROOT).filter(isMarkdown));
  const orphans = findOrphanDocs();

  for (const d of dangling) console.error(`dangling docs ref: ${d.ref} (in ${d.file})`);
  for (const b of broken)
    console.error(`broken link: ${b.target} (in ${b.file}:${b.line}): ${b.reason}`);
  for (const o of orphans)
    console.error(`orphan doc (not linked from docs/README.md or docs/adr/README.md): ${o}`);

  if (dangling.length || broken.length || orphans.length) {
    console.error(
      `\ncheck-docs: ${dangling.length} dangling ref(s), ${broken.length} broken link(s), ` +
        `${orphans.length} orphan doc(s).`,
    );
    process.exit(1);
  }
  console.log(
    'check-docs: ok — all docs refs and relative links resolve and every doc is indexed.',
  );
}

if (isMain(import.meta.url, process.argv[1])) main();
