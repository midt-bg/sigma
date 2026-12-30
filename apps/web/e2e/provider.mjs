#!/usr/bin/env node
// The provider of the assistant in the browser checks: a local server that speaks chat completions and holds no
// model. It exists only here. Everything around it is the site's own: the route, the tools, the database and the
// screen. Its answers are prepared, but every figure in them comes from the checks' database, as in a real turn.
import { createServer } from 'node:http';

const PORT = Number(process.argv[2]);
/** The requests the site has given up on, by question: a visitor who stops must also stop the model.
 *  @type {Set<string>} */
const abandoned = new Set();

const SQL = {
  authorities: `SELECT a.id, a.name, SUM(c.amount_eur) AS won_eur, COUNT(*) AS contracts FROM contracts c
    JOIN tenders t ON t.id = c.tender_id JOIN authorities a ON a.id = t.authority_id
    GROUP BY a.id, a.name ORDER BY won_eur DESC LIMIT 5`,
  years: `SELECT CAST(substr(signed_at, 1, 4) AS INTEGER) AS year, SUM(amount_eur) AS won_eur FROM contracts
    WHERE signed_at IS NOT NULL GROUP BY year ORDER BY year`,
  pairs: `SELECT a.name AS buyer, b.name AS supplier, SUM(c.amount_eur) AS won_eur FROM contracts c
    JOIN tenders t ON t.id = c.tender_id JOIN authorities a ON a.id = t.authority_id
    JOIN bidders b ON b.id = c.bidder_id GROUP BY a.name, b.name ORDER BY won_eur DESC LIMIT 5`,
};

/** @type {(question: string, handles: (string | undefined)[]) => object} */
const report = (question, [authorities, years, pairs]) => ({
  title: 'Възложители по стойност',
  question,
  blocks: [
    { type: 'text', md: 'Подредени са по **стойност** на договорите.' },
    {
      type: 'totals',
      items: [
        {
          label: 'Най-голяма стойност',
          ref: { resultId: authorities, row: 0, col: 'won_eur' },
          format: 'money',
        },
        {
          label: 'Договори',
          ref: { resultId: authorities, row: 0, col: 'contracts' },
          format: 'number',
        },
      ],
    },
    {
      type: 'facts',
      items: [{ term: 'Първи', ref: { resultId: authorities, row: 0, col: 'name' } }],
    },
    {
      type: 'table',
      resultId: authorities,
      columns: [
        {
          key: 'name',
          header: 'Възложител',
          format: 'text',
          link: { kind: 'authority', idCol: 'id' },
        },
        { key: 'won_eur', header: 'Стойност', format: 'money' },
        { key: 'contracts', header: 'Договори', format: 'number' },
      ],
    },
    { type: 'bar', resultId: authorities, labelCol: 'name', valueCol: 'contracts' },
    { type: 'flows', resultId: pairs, fromCol: 'buyer', toCol: 'supplier', valueCol: 'won_eur' },
    { type: 'timeseries', resultId: years, periodCol: 'year', valueCol: 'won_eur' },
    { type: 'callout', title: 'Метод', md: 'Броят се договорите с известна стойност.' },
  ],
});

/** What the model says next, from what has been said so far in the turn.
 *  @param {string} question @param {string[]} results @returns {{ text?: string, calls?: [string, object][] }} */
function next(question, results) {
  const handles = results.map((text) => /^(R\d+) /.exec(text)?.[1]).filter(Boolean);
  if (results.length === 0)
    return {
      text: 'Ще проверя в базата.',
      calls: Object.values(SQL).map((sql) => ['run_sql', { sql }]),
    };
  // The first attempt points to a result nobody has: the site refuses it and the visitor does not see it.
  if (results.length === 3)
    return {
      calls: [['emit_report', { ...report(question, ['R9', 'R9', 'R9']), title: 'Грешна' }]],
    };
  if (results.length === 4) return { calls: [['emit_report', report(question, handles)]] };
  return {
    text:
      'Справката е готова. Това са 138 договора за 12 млн. евро. Виж [методологията](/methodology), [портала](https://example.org/x)' +
      ' и [това](javascript:alert(1)). <img src=x onerror=alert(1)>',
  };
}

createServer(async (request, response) => {
  if (request.url === '/ready') return response.end('ok');
  if (request.url === '/abandoned') return response.end(JSON.stringify([...abandoned]));

  let raw = '';
  for await (const chunk of request) raw += chunk;
  const body = JSON.parse(raw);
  /** @param {number} status @param {string} message */
  const refuse = (status, message) => {
    response.writeHead(status, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({ error: { message } }));
  };
  // As strict as the real one is about what every request must have.
  if (
    request.url !== '/v1/chat/completions' ||
    request.headers['user-agent'] !== 'Mozilla/5.0' ||
    request.headers.authorization !== 'Bearer e2e-key' ||
    body.stream !== true ||
    body.tool_choice !== 'auto' ||
    body.skip_special_tokens !== false ||
    body.chat_template_kwargs?.enable_thinking !== false
  )
    return refuse(403, 'not the request the provider expects');

  /** @type {{ role: string, content: string | { text: string }[] }[]} */
  const messages = body.messages;
  const asked = messages.map(({ role }) => role).lastIndexOf('user');
  const content = messages[asked]?.content ?? '';
  const question =
    typeof content === 'string' ? content : content.map((part) => part.text).join('');
  if (question.startsWith('Откажи')) return refuse(400, 'internal detail of the provider');

  /** @param {object} delta @param {string | null} [finish_reason] */
  const send = (delta, finish_reason = null) =>
    response.write(
      `data: ${JSON.stringify({
        id: 'e2e',
        object: 'chat.completion.chunk',
        created: 0,
        model: body.model,
        choices: [{ index: 0, delta, finish_reason }],
      })}\n\n`,
    );
  response.writeHead(200, { 'Content-Type': 'text/event-stream' });
  if (question.startsWith('Мълчи')) {
    send({ role: 'assistant', content: '' }, 'stop');
    return response.end('data: [DONE]\n\n');
  }
  if (question.startsWith('Чакай') || question.startsWith('Прекъсни')) {
    send({ role: 'assistant', content: 'Започвам отговора.' });
    // It writes on without an end. The local workerd finds out that a visitor has left only when it has something
    // to send them.
    const writing = setInterval(() => send({ content: ' Още.' }), 100);
    response.on('close', () => {
      clearInterval(writing);
      abandoned.add(question);
    });
    if (question.startsWith('Прекъсни')) setTimeout(() => response.destroy(), 300);
    return;
  }

  const results = messages
    .slice(asked)
    .filter((message) => message.role === 'tool')
    .map((message) => String(message.content));
  const { text = '', calls = [] } = next(question, results);
  for (const word of text.split(/(?<= )/)) if (word) send({ content: word });
  calls.forEach(([name, input], index) => {
    const id = `call-${results.length}-${index}`;
    send({ tool_calls: [{ index, id, type: 'function', function: { name, arguments: '' } }] });
    // In pieces, as a model writes them.
    for (const piece of JSON.stringify(input).match(/[\s\S]{1,200}/g) ?? [])
      send({ tool_calls: [{ index, function: { arguments: piece } }] });
  });
  send({}, calls.length ? 'tool_calls' : 'stop');
  response.end('data: [DONE]\n\n');
}).listen(PORT, '127.0.0.1');
