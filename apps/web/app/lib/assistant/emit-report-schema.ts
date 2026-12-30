// emit_report shape validation + the model-facing JSON Schema.
//
// Two-stage validation of what the model emits (spec §4: "invalid output → the model retries"):
//   1. validateEmitShape (here)   — is it STRUCTURALLY a valid EmitReportInput? (block types, required
//      fields). Hand-rolled so it stays dependency-free and unit-testable.
//   2. bindReport (report-schema) — do the result-handle REFERENCES resolve, and re-bind real values.
// The JSON Schema is the contract handed to the model via the tool definition (the AI SDK can take a
// zod schema or this JSON Schema). Pure — no deps/bindings.

import type { CellFormat, CellRef, EmitBlock, EmitReportInput } from './report-schema';

const FORMATS = new Set<CellFormat>(['money', 'number', 'percent', 'date', 'text']);
const BLOCK_TYPES = new Set([
  'text',
  'callout',
  'totals',
  'facts',
  'table',
  'bar',
  'flows',
  'timeseries',
]);

const ENTITY_KINDS = new Set(['company', 'authority', 'contract']);

const isStr = (v: unknown): v is string => typeof v === 'string';
const isNonEmptyStr = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0;
// row indices are 0-based, non-negative INTEGERS. A non-integer (1.5) slips bindReport's `row < length`
// range check, then `rows[1.5]` is undefined and the slot silently binds null (review #80).
const isIndex = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0;
const isObj = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v);
const isFormat = (v: unknown): v is CellFormat => isStr(v) && FORMATS.has(v as CellFormat);
// A table column's optional entity link. `kind` must be a known EntityKind (it reaches entityHref,
// where an unknown kind silently builds a wrong-entity `/contracts/…` citation — review #80).
const isLink = (v: unknown): boolean =>
  v === undefined ||
  (isObj(v) && isStr(v.kind) && ENTITY_KINDS.has(v.kind) && isNonEmptyStr(v.idCol));

function isCellRef(v: unknown): v is CellRef {
  return isObj(v) && isNonEmptyStr(v.resultId) && isIndex(v.row) && isNonEmptyStr(v.col);
}

export type ShapeResult = { ok: true; value: EmitReportInput } | { ok: false; errors: string[] };

/** Structurally validate a model-emitted report. On success the value is a typed EmitReportInput. */
export function validateEmitShape(input: unknown): ShapeResult {
  const errors: string[] = [];
  if (!isObj(input)) return { ok: false, errors: ['report must be an object'] };
  if (!isNonEmptyStr(input.title)) errors.push('title must be a non-empty string');
  if (!isStr(input.question)) errors.push('question must be a string');
  if (!Array.isArray(input.blocks)) {
    errors.push('blocks must be an array');
    return { ok: false, errors };
  }
  if (input.blocks.length === 0) errors.push('blocks must not be empty');

  input.blocks.forEach((b, i) => {
    const at = `block[${i}]`;
    if (!isObj(b) || !isStr(b.type) || !BLOCK_TYPES.has(b.type)) {
      errors.push(`${at}: invalid or missing "type"`);
      return;
    }
    const need = (cond: boolean, msg: string) => {
      if (!cond) errors.push(`${at} (${b.type as string}): ${msg}`);
    };
    switch (b.type) {
      case 'text':
        need(isNonEmptyStr(b.md), 'md must be a non-empty string');
        break;
      case 'callout':
        need(isNonEmptyStr(b.title), 'title required');
        need(isNonEmptyStr(b.md), 'md must be a non-empty string');
        break;
      case 'totals':
        need(Array.isArray(b.items) && b.items.length > 0, 'items must be a non-empty array');
        if (Array.isArray(b.items))
          b.items.forEach((it, j) =>
            need(
              isObj(it) && isStr(it.label) && isCellRef(it.ref) && isFormat(it.format),
              `items[${j}] needs {label, ref:{resultId,row,col}, format}`,
            ),
          );
        break;
      case 'facts':
        need(Array.isArray(b.items) && b.items.length > 0, 'items must be a non-empty array');
        if (Array.isArray(b.items))
          b.items.forEach((it, j) =>
            need(isObj(it) && isStr(it.term) && isCellRef(it.ref), `items[${j}] needs {term, ref}`),
          );
        break;
      case 'table':
        need(isNonEmptyStr(b.resultId), 'resultId required');
        need(Array.isArray(b.columns) && b.columns.length > 0, 'columns must be a non-empty array');
        if (Array.isArray(b.columns))
          b.columns.forEach((c, j) =>
            need(
              isObj(c) &&
                isNonEmptyStr(c.key) &&
                isStr(c.header) &&
                isFormat(c.format) &&
                isLink(c.link),
              `columns[${j}] needs {key, header, format, link?:{kind:company|authority|contract, idCol}}`,
            ),
          );
        break;
      case 'bar':
        need(isNonEmptyStr(b.resultId), 'resultId required');
        need(
          isNonEmptyStr(b.labelCol) && isNonEmptyStr(b.valueCol),
          'labelCol and valueCol required',
        );
        break;
      case 'flows':
        need(isNonEmptyStr(b.resultId), 'resultId required');
        need(
          isNonEmptyStr(b.fromCol) && isNonEmptyStr(b.toCol) && isNonEmptyStr(b.valueCol),
          'fromCol, toCol and valueCol required',
        );
        break;
      case 'timeseries':
        need(isNonEmptyStr(b.resultId), 'resultId required');
        need(
          isNonEmptyStr(b.periodCol) && isNonEmptyStr(b.valueCol),
          'periodCol and valueCol required',
        );
        break;
    }
  });

  if (errors.length) return { ok: false, errors };
  return { ok: true, value: input as unknown as EmitReportInput };
}

/** One example of every block. They tell the model the fields: without them it learns those only from the refusals
 *  of validateEmitShape, and a turn has few steps. */
export const BLOCK_EXAMPLES: { [T in EmitBlock['type']]: Extract<EmitBlock, { type: T }> } = {
  text: { type: 'text', md: 'Отговорът с едно изречение, без числа.' },
  totals: {
    type: 'totals',
    items: [
      { label: 'Обща стойност', ref: { resultId: 'R1', row: 0, col: 'won_eur' }, format: 'money' },
    ],
  },
  facts: {
    type: 'facts',
    items: [{ term: 'Първи по стойност', ref: { resultId: 'R1', row: 0, col: 'name' } }],
  },
  table: {
    type: 'table',
    resultId: 'R1',
    columns: [
      {
        key: 'name',
        header: 'Възложител',
        format: 'text',
        link: { kind: 'authority', idCol: 'id' },
      },
      { key: 'won_eur', header: 'Стойност', format: 'money' },
    ],
  },
  bar: { type: 'bar', resultId: 'R1', labelCol: 'name', valueCol: 'won_eur' },
  flows: {
    type: 'flows',
    resultId: 'R1',
    fromCol: 'buyer',
    toCol: 'supplier',
    valueCol: 'won_eur',
  },
  timeseries: { type: 'timeseries', resultId: 'R1', periodCol: 'year', valueCol: 'won_eur' },
  callout: { type: 'callout', title: 'Източник', md: 'Откъде са данните.' },
};

// Model-facing contract for the emit_report tool. The fields of a block are told by example, not by a schema of
// alternatives, which the chat templates of open models often leave out; validateEmitShape enforces them.
export const EMIT_REPORT_JSON_SCHEMA = {
  type: 'object',
  required: ['title', 'question', 'blocks'],
  additionalProperties: false,
  properties: {
    title: { type: 'string', description: 'Кратко заглавие на справката (на български)' },
    question: {
      type: 'string',
      description: 'Зададеният от потребителя въпрос (показва се на справката)',
    },
    blocks: {
      type: 'array',
      minItems: 1,
      description:
        'Блокове на справката. Числата НЕ се пишат тук — препращат към резултатни хендъли (ref:{resultId,row,col}) или resultId+колони; сървърът свързва стойностите. ' +
        'Всеки вид блок има точно полетата от примера си; колоните са имената от твоя резултат, редовете се броят от 0. ' +
        `format е ${[...FORMATS].join(' | ')} (money и flows са само за суми в евро, от колона с окончание _eur; percent е само за дял от 0 до 1: 0.25 се показва като 25%); link.kind е ${[...ENTITY_KINDS].join(' | ')} и не е задължителен. ` +
        `Примери: ${Object.values(BLOCK_EXAMPLES)
          .map((block) => JSON.stringify(block))
          .join(' ')}`,
      items: {
        type: 'object',
        required: ['type'],
        properties: { type: { enum: Object.keys(BLOCK_EXAMPLES) } },
      },
    },
  },
};
