import { describe, expect, it } from 'vitest';
import { BLOCK_EXAMPLES, EMIT_REPORT_JSON_SCHEMA, validateEmitShape } from './emit-report-schema';

describe('validateEmitShape', () => {
  it('accepts a well-formed report (refs not yet resolved — that is bindReport)', () => {
    const r = validateEmitShape({
      title: 'Топ възложители',
      question: 'кои са най-големите?',
      blocks: [
        { type: 'text', md: 'Ето резултатите.' },
        {
          type: 'totals',
          items: [
            { label: 'Общо', ref: { resultId: 'R1', row: 0, col: 'total_eur' }, format: 'money' },
          ],
        },
        {
          type: 'table',
          resultId: 'R2',
          columns: [{ key: 'name', header: 'Институция', format: 'text' }],
        },
      ],
    });
    expect(r.ok).toBe(true);
  });

  it('rejects a missing title and a non-array blocks', () => {
    expect(validateEmitShape({ question: '', blocks: [] }).ok).toBe(false);
    expect(validateEmitShape({ title: 'x', question: '', blocks: 'nope' }).ok).toBe(false);
  });

  it('rejects an unknown block type', () => {
    const r = validateEmitShape({ title: 't', question: '', blocks: [{ type: 'pie' }] });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors[0]).toMatch(/invalid or missing "type"/);
  });

  it('rejects a totals item missing a valid ref or format', () => {
    const r = validateEmitShape({
      title: 't',
      question: '',
      blocks: [
        {
          type: 'totals',
          items: [{ label: 'x', ref: { resultId: 'R1', row: 0 }, format: 'money' }],
        },
      ],
    });
    expect(r.ok).toBe(false);
    const bad = validateEmitShape({
      title: 't',
      question: '',
      blocks: [
        {
          type: 'totals',
          items: [{ label: 'x', ref: { resultId: 'R1', row: 0, col: 'c' }, format: 'pie' }],
        },
      ],
    });
    expect(bad.ok).toBe(false);
  });

  it('rejects a table with no columns and a bar missing valueCol', () => {
    expect(
      validateEmitShape({
        title: 't',
        question: '',
        blocks: [{ type: 'table', resultId: 'R1', columns: [] }],
      }).ok,
    ).toBe(false);
    expect(
      validateEmitShape({
        title: 't',
        question: '',
        blocks: [{ type: 'bar', resultId: 'R1', labelCol: 'a' }],
      }).ok,
    ).toBe(false);
  });

  it('rejects a table column with an invalid link kind, accepts a valid one (review #80)', () => {
    const tbl = (link: unknown) => ({
      title: 't',
      question: '',
      blocks: [
        {
          type: 'table',
          resultId: 'R1',
          columns: [{ key: 'name', header: 'Име', format: 'text', link }],
        },
      ],
    });
    expect(validateEmitShape(tbl({ kind: 'evil', idCol: 'eik' })).ok).toBe(false);
    expect(validateEmitShape(tbl({ kind: 'company', idCol: 'eik' })).ok).toBe(true);
    expect(validateEmitShape(tbl({ kind: 'company' })).ok).toBe(false); // idCol required
  });

  it('rejects a non-integer ref row (review #80)', () => {
    const out = validateEmitShape({
      title: 't',
      question: '',
      blocks: [
        { type: 'facts', items: [{ term: 'x', ref: { resultId: 'R1', row: 1.5, col: 'c' } }] },
      ],
    });
    expect(out.ok).toBe(false);
  });
});

describe('the row of a reference', () => {
  const report = (row: unknown) => {
    const ref = { resultId: 'R1', row, col: 'c' };
    return {
      title: 't',
      question: 'q',
      blocks: [
        { type: 'totals', items: [{ label: 'x', ref, format: 'number' }] },
        { type: 'facts', items: [{ term: 'x', ref, sub: 'y' }] },
      ],
    };
  };

  it('may come as text, and goes on as a number without a change to the input', () => {
    for (const [row, number] of [
      ['0', 0],
      ['12', 12],
      [String(Number.MAX_SAFE_INTEGER), Number.MAX_SAFE_INTEGER],
      [0, 0],
      [12, 12],
    ] as const) {
      const input = report(row);
      expect(validateEmitShape(input)).toEqual({ ok: true, value: report(number) });
      expect(input).toEqual(report(row));
    }
  });

  it('is refused in any other form, by its name', () => {
    const wrong = ['', 'abc', ' 0 ', '0\n', '01', '+1', '-1', '-0', '1.5', '1e3', '0x1', '٣'];
    for (const row of [
      ...wrong,
      String(Number.MAX_SAFE_INTEGER + 1),
      Number.MAX_SAFE_INTEGER + 1,
      ...[1.5, -1, Infinity, NaN, null, undefined, true, [0], {}],
    ])
      expect(validateEmitShape(report(row)), String(row)).toEqual({
        ok: false,
        errors: [
          'block[0] (totals): items[0]: ref.row must be a whole number from 0',
          'block[1] (facts): items[0]: ref.row must be a whole number from 0',
        ],
      });
  });

  it('is not blamed for what is wrong beside it', () => {
    const blocks = [
      { type: 'totals', items: [{ ref: { resultId: '', row: '0' }, format: 'pie' }] },
      { type: 'facts', items: [{ ref: 'R1' }, 'x'] },
    ];
    expect(validateEmitShape({ title: 't', question: 'q', blocks })).toEqual({
      ok: false,
      errors: [
        'block[0] (totals): items[0]: label must be a string; ' +
          'format must be one of money, number, percent, date, text; ' +
          'ref.resultId must be a non-empty string; ref.col must be a non-empty string',
        'block[1] (facts): items[0]: term must be a string; ref must be {resultId, row, col}',
        'block[1] (facts): items[1]: not an object',
      ],
    });
  });
});

describe('a report without content', () => {
  it('is refused', () => {
    for (const blocks of [
      [],
      [{ type: 'text', md: ' ' }],
      [{ type: 'callout', title: 'т', md: '' }],
      [{ type: 'totals', items: [] }],
      [{ type: 'facts', items: [] }],
      [{ type: 'table', resultId: 'R1', columns: [] }],
    ])
      expect(validateEmitShape({ title: 't', question: 'q', blocks }).ok).toBe(false);
  });
});

describe('EMIT_REPORT_JSON_SCHEMA', () => {
  it('is an object schema requiring title/question/blocks', () => {
    expect(EMIT_REPORT_JSON_SCHEMA.type).toBe('object');
    expect(EMIT_REPORT_JSON_SCHEMA.required).toEqual(['title', 'question', 'blocks']);
  });

  it('shows the model a valid example of every block', () => {
    const { description, items } = EMIT_REPORT_JSON_SCHEMA.properties.blocks;
    const blocks = Object.values(BLOCK_EXAMPLES);
    expect(validateEmitShape({ title: 't', question: 'q', blocks })).toMatchObject({ ok: true });
    expect(items.properties.type.enum).toHaveLength(8);
    for (const type of items.properties.type.enum)
      expect(description).toContain(`{"type":"${type}"`);
  });
});

describe('validateEmitShape — remaining block types and negatives', () => {
  it('accepts callout, flows, and timeseries blocks', () => {
    const r = validateEmitShape({
      title: 't',
      question: 'q',
      blocks: [
        { type: 'callout', title: 'Внимание', md: 'бележка' },
        { type: 'flows', resultId: 'R1', fromCol: 'f', toCol: 't', valueCol: 'v' },
        { type: 'timeseries', resultId: 'R1', periodCol: 'p', valueCol: 'v' },
      ],
    });
    expect(r.ok).toBe(true);
  });

  it('rejects a non-object input and a non-string question', () => {
    expect(validateEmitShape(null).ok).toBe(false);
    expect(validateEmitShape('nope').ok).toBe(false);
    expect(validateEmitShape({ title: 't', question: 5, blocks: [] }).ok).toBe(false);
  });

  it('rejects flows and timeseries blocks missing their columns', () => {
    expect(
      validateEmitShape({
        title: 't',
        question: '',
        blocks: [{ type: 'flows', resultId: 'R1', fromCol: 'f' }],
      }).ok,
    ).toBe(false);
    expect(
      validateEmitShape({
        title: 't',
        question: '',
        blocks: [{ type: 'timeseries', resultId: 'R1', periodCol: 'p' }],
      }).ok,
    ).toBe(false);
  });

  it('rejects totals/facts with non-array items and a table with non-array columns', () => {
    expect(
      validateEmitShape({ title: 't', question: '', blocks: [{ type: 'totals', items: 'x' }] }).ok,
    ).toBe(false);
    expect(
      validateEmitShape({ title: 't', question: '', blocks: [{ type: 'facts', items: 'x' }] }).ok,
    ).toBe(false);
    expect(
      validateEmitShape({
        title: 't',
        question: '',
        blocks: [{ type: 'table', resultId: 'R1', columns: 'nope' }],
      }).ok,
    ).toBe(false);
  });
});
