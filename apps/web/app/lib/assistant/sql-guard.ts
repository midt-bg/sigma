// run_sql safety — read-only enforcement (spec §7, hardened by §9 point 4).
//
// LAYERED DEFENCE — this module is the CHEAP, deploy-independent first layer. What it adds: strip
// comments, reject stacked statements, require a leading SELECT/WITH, keyword blocklist, and a hard
// injected LIMIT + result byte cap. Fails closed. Which functions a query may call is decided in one
// place only, by the allowlist in sql-ast-guard.ts: matching names in the text would also refuse a query
// that merely searches for such a word.
//
// Blocklists are bypassable in principle (casing/comments/stacking), so run_sql also runs the
// stronger AST guard in sql-ast-guard.ts (node-sql-parser, SQLite grammar) — it parses the statement
// and FAILS CLOSED unless it is a single read-only SELECT. Behind both stands the read-only handle the route
// passes to the tools (getDb in @sigma/db): it refuses to prepare a statement that writes, so a miss of the
// two guards is a failed query and not a change in the database (spec §9.4). The binding itself can write —
// Cloudflare has no read-only one — which is why nothing here may use `env.DB` directly.

export const MAX_ROWS = 500;
export const RESULT_BYTE_CAP = 64 * 1024; // bytes of JSON returned to the model (spec §7)
export const CELL_BYTE_CAP = 8 * 1024; // UTF-8 bytes of one text cell, far above any real title or subject
export const CELL_CUT_NOTE = ' … [текстът е отрязан]';
const MIN_CELL_BYTES = 64;

// `REPLACE` is intentionally absent: it would also reject the safe, common scalar string function
// `REPLACE(col, a, b)` (e.g. normalising Cyrillic↔Latin look-alikes). The write form `REPLACE INTO` is
// already blocked by the leading-token check (only SELECT/WITH may lead) and, inside a CTE, by the AST
// guard's statement-type/parse check — so dropping it from this list loses no coverage (review #80).
const FORBIDDEN = [
  'INSERT',
  'UPDATE',
  'DELETE',
  'UPSERT',
  'MERGE',
  'DROP',
  'ALTER',
  'CREATE',
  'TRUNCATE',
  'RENAME',
  'ATTACH',
  'DETACH',
  'PRAGMA',
  'VACUUM',
  'REINDEX',
  'ANALYZE',
  'TRIGGER',
  'GRANT',
  'REVOKE',
];

// Strip `/* block */` and `-- line` comments, but NOT when they fall inside a quoted string or name — a
// pass that ignored quotes silently corrupted query semantics: `name = 'a/*b*/c'` became `name = 'a c'`
// (wrong rows), and `'x -- y'` was truncated to an unterminated string (review #80, follow-up). The
// executed SQL is this stripped string. A doubled quote closes and reopens, so it needs no case of its own.
//
// What is executed must also be what the AST layer read, and its parser departs from SQLite twice. It
// skips the rest of the line after a `#`, and it takes `\'` for an escaped quote, while in SQLite the text
// ends there; either way the statement can hold a table or a call the parser never saw. Both are refused
// (issue #155). Bracketed names are a third quote in SQLite; the parser refuses those itself.
function stripComments(sql: string): GuardResult {
  let out = '';
  let i = 0;
  const n = sql.length;
  let quote = '';
  while (i < n) {
    const ch = sql[i]!;
    if (quote) {
      if (ch === quote) {
        if (sql[i - 1] === '\\') {
          return { ok: false, reason: 'a backslash before a closing quote is not allowed' };
        }
        quote = '';
      }
      out += ch;
      i++;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') quote = ch;
    if (ch === '#') return { ok: false, reason: '"#" is not allowed outside quotes' };
    if (ch === '-' && sql[i + 1] === '-') {
      i += 2;
      while (i < n && sql[i] !== '\n') i++; // to end of line (the newline is kept, handled next loop)
      out += ' ';
      continue;
    }
    if (ch === '/' && sql[i + 1] === '*') {
      i += 2;
      while (i < n && !(sql[i] === '*' && sql[i + 1] === '/')) i++;
      i += 2; // skip the closing */ (overshooting n is harmless)
      out += ' ';
      continue;
    }
    out += ch;
    i++;
  }
  return { ok: true, sql: out };
}

// Split on `;` at the top level, treating a `;` inside a single-quoted string literal as data, not a
// statement separator — otherwise a benign `SELECT ';' …` is mis-counted as stacked statements and
// rejected (review #80). SQLite escapes a quote inside a literal by doubling it (`'a''b'` is the value
// `a'b`), so a `''` pair is consumed as data and does NOT toggle the string — a plain toggle on every
// `'` mis-models the literal (review #80). A real stacked statement still splits; an unbalanced quote
// just yields one segment (the AST guard then fails to parse it).
function splitStatements(sql: string): string[] {
  const out: string[] = [];
  let current = '';
  let inString = false;
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i]!;
    if (ch === "'" && inString && sql[i + 1] === "'") {
      // Escaped quote inside a literal: consume both chars and stay in the string.
      current += "''";
      i++;
    } else if (ch === "'") {
      inString = !inString;
      current += ch;
    } else if (ch === ';' && !inString) {
      out.push(current);
      current = '';
    } else {
      current += ch;
    }
  }
  out.push(current);
  return out.map((s) => s.trim()).filter(Boolean);
}

export type GuardResult = { ok: true; sql: string } | { ok: false; reason: string };

/** Structural read-only check. Returns the de-commented, single-statement SQL or a rejection. */
export function assertReadOnlySelect(rawSql: string): GuardResult {
  const decommented = stripComments(rawSql);
  if (!decommented.ok) return decommented;
  const stripped = decommented.sql.trim();
  if (!stripped) return { ok: false, reason: 'empty query' };

  // Reject stacked statements: at most one trailing `;` (ignoring `;` inside string literals).
  const statements = splitStatements(stripped);
  if (statements.length !== 1) {
    return { ok: false, reason: 'only a single statement is allowed' };
  }
  const sql = statements[0]!;

  if (!/^(select|with)\b/i.test(sql)) {
    return { ok: false, reason: 'query must start with SELECT or WITH' };
  }

  // Whole-word keyword blocklist (cheap second layer; the AST parser is the real guard).
  for (const kw of FORBIDDEN) {
    if (new RegExp(`\\b${kw}\\b`, 'i').test(sql)) {
      return { ok: false, reason: `forbidden keyword: ${kw}` };
    }
  }

  // Schema-catalog tables are the crown-jewel enumeration target. The AST guard now scopes CTE names
  // lexically (so an out-of-scope `sqlite_master` CTE can't exempt the real table), but keep a cheap
  // structural backstop on the two catalog names too — no legitimate query references them (review #80).
  if (/\bsqlite_(?:master|schema)\b/i.test(sql)) {
    return { ok: false, reason: 'system catalog tables are not allowed' };
  }

  return { ok: true, sql };
}

/** Inject a LIMIT when absent; clamp it when above `max`. Operates on a guarded single statement. */
export function enforceLimit(sql: string, max = MAX_ROWS): string {
  const m = sql.match(/\blimit\s+(\d+)\b(?![\s\S]*\blimit\b)/i);
  if (!m) return `${sql.replace(/;?\s*$/, '')} LIMIT ${max}`;
  const n = Number(m[1]);
  if (n <= max) return sql;
  return sql.slice(0, m.index) + `LIMIT ${max}` + sql.slice(m.index! + m[0].length);
}

type Row = (string | number | null)[];

const encoder = new TextEncoder();
const CELL_CUT_NOTE_BYTES = encoder.encode(CELL_CUT_NOTE).length;
const jsonBytes = (row: Row): number => encoder.encode(JSON.stringify(row)).length + 1;

/** The row with every text over `limit` bytes cut to fit it, note included. Numbers are never touched. */
function cutCells(row: Row, limit: number): Row {
  const buffer = new Uint8Array(limit);
  const room = buffer.subarray(0, Math.max(0, limit - CELL_CUT_NOTE_BYTES));
  return row.map((cell) => {
    if (typeof cell !== 'string') return cell;
    if (encoder.encodeInto(cell, buffer).read === cell.length) return cell;
    const { read } = encoder.encodeInto(cell, room); // stops at a whole character
    return cell.slice(0, read) + CELL_CUT_NOTE;
  });
}

/**
 * Cap the JSON the model sees (spec §7): cut oversized text cells, then keep appending rows while under
 * the byte budget. Either loss sets `truncated`, so the report callout can say "results truncated". Pure
 * — the caller supplies rows. This runs after D1 has answered, so it bounds the model's context and the
 * report, not the peak memory of the read; that is what the function allowlist is for.
 */
export function capRows(rows: Row[], cap = RESULT_BYTE_CAP): { rows: Row[]; truncated: boolean } {
  const out: Row[] = [];
  let truncated = false;
  let bytes = 2; // []
  for (const row of rows) {
    let limit = Math.min(CELL_BYTE_CAP, cap);
    let kept = cutCells(row, limit);
    let size = jsonBytes(kept);
    // The first row is always kept: a successful query must not yield rows:[], or a model `row:0` ref
    // errors "out of range (0..-1)" (review #80). Its texts are cut further until it fits.
    while (out.length === 0 && bytes + size > cap && limit > MIN_CELL_BYTES) {
      limit = Math.max(MIN_CELL_BYTES, limit >> 1);
      kept = cutCells(row, limit);
      size = jsonBytes(kept);
    }
    if (out.length > 0 && bytes + size > cap) return { rows: out, truncated: true };
    if (kept.some((cell, i) => cell !== row[i])) truncated = true;
    out.push(kept);
    bytes += size;
  }
  return { rows: out, truncated };
}
