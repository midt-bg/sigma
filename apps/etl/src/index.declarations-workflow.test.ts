import { readFileSync, readdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { d1FromSqlite } from '@sigma/test-support';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { NonRetryableError } from 'cloudflare:workflows';
import worker, { declarationsDue, DeclarationsWorkflow, RebuildWorkflow } from './index';
import type { Env } from './index';
import { SCHEDULED_PAUSE_KEY } from './pause';
import { DECLARATIONS_CRON } from './schedule';

// `scheduled` tells the weekly tick from the six-hourly one by comparing the platform's cron string to
// DECLARATIONS_CRON, so the deployed schedule and the constant must be the same string. The tick is daily:
// which day starts a run is decided in code (declarationsDue), not by Cloudflare's weekday numbering.
it('deploys the very cron the weekly branch compares against', () => {
  const toml = readFileSync(
    resolve(dirname(fileURLToPath(import.meta.url)), '../wrangler.toml'),
    'utf8',
  );
  const crons = /^crons = \[(.*)\]$/m.exec(toml)?.[1];
  expect(crons, 'no crons in wrangler.toml').toBeDefined();
  expect(crons).toContain(`"${DECLARATIONS_CRON}"`);
  expect(DECLARATIONS_CRON.split(' ').at(-1), 'the tick is daily').toBe('*');
});

// workerd takes every named export of the entry module for a handler and refuses to start on a plain value.
it('exports nothing but functions and classes from the worker entry', async () => {
  const plain = Object.entries(await import('./index')).filter(
    ([name, value]) => name !== 'default' && typeof value !== 'function',
  );
  expect(plain).toEqual([]);
});

// dev and the deployed Workers must run the same compatibility date: the declarations container reaches
// the corpus through `exports` from `cloudflare:workers`, which simply is not there on an older date. A
// dev config that runs ahead proves a feature the deployed Worker cannot use — staging died on exactly
// that, with the corpus entrypoint reported as "not a function".
it('runs dev and the deployed Worker on one compatibility date', () => {
  const dir = dirname(fileURLToPath(import.meta.url));
  const toml = readFileSync(resolve(dir, '../wrangler.toml'), 'utf8');
  const dev = readFileSync(resolve(dir, '../wrangler.dev.jsonc'), 'utf8');
  const deployed = /^compatibility_date = "([\d-]+)"$/m.exec(toml)?.[1];
  const local = /"compatibility_date":\s*"([\d-]+)"/.exec(dev)?.[1];
  expect(deployed, 'no compatibility_date in wrangler.toml').toBeDefined();
  expect(local, 'no compatibility_date in wrangler.dev.jsonc').toBeDefined();
  expect(deployed).toBe(local);
});

it('starts one declarations run and waits for the container outcome', async () => {
  const startRun = vi.fn(async () => ({ runId: 'run-1', state: 'running' }));
  const getRun = vi
    .fn()
    .mockResolvedValueOnce({ runId: 'run-1', state: 'running' })
    .mockResolvedValue({ runId: 'run-1', state: 'complete' });
  const env = { DECLARATIONS: { getByName: () => ({ startRun, getRun }) } };
  const step = { do: async (_name: string, fn: () => unknown) => fn(), sleep: vi.fn() };
  const run = (overrides = {}) =>
    new DeclarationsWorkflow({} as never, { ...env, ...overrides } as never).run(
      { instanceId: 'workflow-1' } as never,
      step as never,
    );
  await expect(run({ DECLARATIONS: undefined })).rejects.toThrow('not bound');
  expect(startRun).not.toHaveBeenCalled();
  await expect(run()).resolves.toMatchObject({ runId: 'run-1', state: 'complete' });
  expect(getRun).toHaveBeenCalledTimes(2);
  expect(startRun).toHaveBeenCalledWith('workflow-1');
  expect(step.sleep).toHaveBeenCalledWith('wait-0', '5 minutes');
  getRun.mockResolvedValue({ runId: 'run-1', state: 'failed', reason: 'deadline' });
  await expect(run()).rejects.toThrow('Declaration run failed: deadline');
  getRun.mockResolvedValue(null);
  await expect(run()).rejects.toThrow('Declaration run changed');
  getRun.mockResolvedValue({ runId: 'run-2', state: 'running' });
  await expect(run()).rejects.toThrow('Declaration run changed');
});

it('the weekly cron starts only the declarations; every other tick refreshes procurement and the register', async () => {
  const create = vi.fn().mockResolvedValue({ id: 'wf' });
  const startRun = vi.fn().mockResolvedValue({ runId: 'declarations' });
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  const env = {
    REFRESH: { create },
    REGISTRY: { create },
    REGISTRY_API_BASE_URL: 'https://published.test',
    DECLARATIONS_ENABLED: 'true',
    DECLARATIONS: { getByName: () => ({ startRun, getRun: async () => null }) },
  } as unknown as Env;
  await worker.scheduled({ cron: DECLARATIONS_CRON } as never, env);
  expect(startRun).toHaveBeenCalledOnce();
  expect(create).not.toHaveBeenCalled();
  await worker.scheduled({ cron: '0 */6 * * *' } as never, env);
  expect(create).toHaveBeenCalledTimes(2);
  expect(startRun).toHaveBeenCalledOnce();
  // Disabled declarations make the weekly tick a no-op rather than a failure.
  await worker.scheduled(
    { cron: DECLARATIONS_CRON } as never,
    { ...env, DECLARATIONS_ENABLED: 'false' } as Env,
  );
  expect(startRun).toHaveBeenCalledOnce();
  // Stage runs the same schedule half an hour later: the minute does not decide which tick it is.
  await worker.scheduled({ cron: '30 3 * * *' } as never, env);
  expect(startRun).toHaveBeenCalledTimes(2);
  await worker.scheduled({ cron: '30 */6 * * *' } as never, env);
  expect(create).toHaveBeenCalledTimes(4);
  log.mockRestore();
});

it('the regular schedule retries failed or missed runs and always runs on Sundays', () => {
  const monday = new Date('2026-11-02T03:00:00Z');
  const sunday = new Date('2026-11-01T03:00:00Z');
  const finished = { state: 'complete', startedAt: sunday.getTime() };
  expect(declarationsDue({ state: 'failed', startedAt: sunday.getTime() }, monday)).toBe(true);
  expect(declarationsDue(finished, monday)).toBe(false);
  expect(declarationsDue(finished, sunday)).toBe(true);
  expect(declarationsDue(undefined, monday)).toBe(true);
  // A state that could not be read starts only the weekly run.
  expect(declarationsDue('unknown', monday)).toBe(false);
  expect(declarationsDue('unknown', sunday)).toBe(true);
  // A run the Sunday tick missed is made up for rather than waiting another week.
  const old = { state: 'complete', startedAt: new Date('2026-10-20T03:00:00Z').getTime() };
  expect(declarationsDue(old, monday)).toBe(true);
});

describe('weekday declarations catch-up', () => {
  const scheduledTime = Date.parse('2026-11-02T03:00:00Z');
  const finishedAt = '2026-11-01T18:09:00.123Z';
  const newer = '2026-11-01T18:09:00.124Z';

  function setup({ legacy = false, completedAt = finishedAt as string | null } = {}) {
    const sqlite = new DatabaseSync(':memory:');
    onTestFinished(() => sqlite.close());
    const migrations = resolve(
      dirname(fileURLToPath(import.meta.url)),
      '../../../packages/db/migrations',
    );
    for (const file of readdirSync(migrations).sort()) {
      if (file.endsWith('.sql') && !(legacy && file.startsWith('0032_')))
        sqlite.exec(readFileSync(resolve(migrations, file), 'utf8'));
    }
    sqlite.exec(`
      INSERT INTO registry_requested_companies VALUES ('999000201','fixture-1','ТЕСТ ПО ЕИК ЕООД');
      INSERT INTO authorities (id,name) VALUES ('a:test','ОБЩИНА ТЕСТ');
      INSERT INTO tenders (id,source_id,title,authority_id,procedure_type)
        VALUES ('t:test','fixture-tender','Тестова поръчка','a:test','открита процедура');
      INSERT INTO bidders (id,name,bulstat,eik_normalized,eik_valid,kind)
        VALUES ('b:test','ТЕСТ ИЗПЪЛНИТЕЛ ЕООД','999000203','999000203',1,'company');
      INSERT INTO contracts (id,tender_id,bidder_id,amount,currency,signed_at,contract_number,amount_eur)
        VALUES ('c:test','t:test','b:test',1,'EUR','2026-11-01','fixture-contract',1);
    `);
    if (!legacy)
      sqlite.exec(`
        INSERT INTO registry_requested_names VALUES ('ТЕСТ ПО ИМЕ','fixture-2','ТЕСТ ПО ИМЕ ЕООД');
        INSERT INTO registry_company_hits VALUES
          ('ТЕСТ ПО ИМЕ','999000202'), ('ТЕСТ СТАРО ИМЕ','999000204');
      `);
    const create = vi.fn();
    const startRun = vi.fn(async () => ({ runId: 'catch-up' }));
    const getRun = async () => ({
      state: 'complete',
      startedAt: Date.parse('2026-11-01T03:00:00Z'),
      finishedAt: completedAt,
    });
    const env = {
      DB: d1FromSqlite(sqlite),
      REFRESH: { create },
      DECLARATIONS_ENABLED: 'true',
      DECLARATIONS: { getByName: () => ({ startRun, getRun }) },
    } as unknown as Env;
    const scheduled = (overrides: Partial<Env> = {}) =>
      worker.scheduled({ cron: DECLARATIONS_CRON, scheduledTime } as never, {
        ...env,
        ...overrides,
      });
    const deed = (eik: string, fetchedAt: string) =>
      sqlite
        .prepare("INSERT INTO registry_deeds (eik,outcome,fetched_at) VALUES (?,'ok',?)")
        .run(eik, fetchedAt);
    return { create, deed, scheduled, startRun };
  }

  it.each([
    ['a directly requested EIK was read after completion', '999000201', newer, true],
    ['an active name hit was read after completion', '999000202', newer, true],
    ['only an unrelated winner was read', '999000203', newer, false],
    ['only a hit for a removed name was read', '999000204', newer, false],
    ['the latest requested deed was read at completion', '999000201', finishedAt, false],
    [
      'the latest requested deed was read during the successful run',
      '999000201',
      '2026-11-01T12:00:00.000Z',
      false,
    ],
  ] as const)('%s', async (_name, eik, date, due) => {
    const { create, deed, scheduled, startRun } = setup();
    deed(eik, date);
    await scheduled();
    expect(startRun).toHaveBeenCalledTimes(due ? 1 : 0);
    expect(create).not.toHaveBeenCalled();
  });

  it('keeps the regular schedule before the company search migration is present', async () => {
    const { deed, scheduled, startRun } = setup({ legacy: true });
    deed('999000201', newer);
    await scheduled();
    expect(startRun).not.toHaveBeenCalled();
  });

  it('keeps the regular schedule if the successful run has no completion timestamp', async () => {
    const { deed, scheduled, startRun } = setup({ completedAt: null });
    deed('999000201', newer);
    await scheduled();
    expect(startRun).not.toHaveBeenCalled();
  });

  it('holds a deed-triggered declarations run under scheduled-pause', async () => {
    const { deed, scheduled, startRun } = setup();
    deed('999000202', newer);
    const pause = { until: new Date(Date.now() + 3_600_000).toISOString(), reason: 'test hold' };
    const get = vi.fn(async () => ({ text: async () => JSON.stringify(pause) }));
    await scheduled({ DECLARATIONS_CORPUS: { get } as unknown as R2Bucket });
    expect(get).toHaveBeenCalledExactlyOnceWith(SCHEDULED_PAUSE_KEY);
    expect(startRun).not.toHaveBeenCalled();
  });
});

it('passes the operator resume flag to the rebuild', async () => {
  const startRun = vi.fn(async () => ({ runId: 'rb', state: 'running' }));
  const getRun = vi.fn().mockResolvedValue({ runId: 'rb', state: 'complete', stage: 'verify' });
  const env = {
    DECLARATIONS: { getByName: () => ({ startRun, getRun }) },
  } as unknown as Env;
  const step = {
    do: async (_name: string, fn: () => Promise<unknown>) => fn(),
    sleep: async () => {},
  };
  await new RebuildWorkflow({} as never, env).run(
    {
      instanceId: 'wf-resume',
      payload: { targetName: 'sigma-green', targetId: 'x', resume: true },
    } as never,
    step as never,
  );
  expect(startRun).toHaveBeenCalledWith('wf-resume', {
    name: 'sigma-green',
    id: 'x',
    resume: true,
  });
  // A verification on its own: the flag travels; false is no flag.
  for (const [verify, expected] of [
    [true, { name: 'sigma-green', id: 'x', verify: true }],
    [false, { name: 'sigma-green', id: 'x' }],
  ] as const) {
    startRun.mockClear();
    await new RebuildWorkflow({} as never, env).run(
      {
        instanceId: 'wf-verify',
        payload: { targetName: 'sigma-green', targetId: 'x', verify },
      } as never,
      step as never,
    );
    expect(startRun).toHaveBeenCalledWith('wf-verify', expected);
  }
});

it('refuses a flag it does not understand instead of building the slot from nothing', async () => {
  const startRun = vi.fn(async () => ({ runId: 'rb', state: 'running' }));
  const env = { DECLARATIONS: { getByName: () => ({ startRun }) } } as unknown as Env;
  const step = { do: async (_name: string, fn: () => Promise<unknown>) => fn(), sleep: vi.fn() };
  for (const [extra, refusal] of [
    [{ verify: 'true' }, /"verify" must be true or false, not "true"/],
    [{ verify: 'yes' }, /"verify" must be true or false/],
    [{ resume: 1 }, /"resume" must be true or false, not 1/],
    [{ verfy: true }, /Unknown rebuild input: verfy/],
  ] as const) {
    const run = new RebuildWorkflow({} as never, env).run(
      {
        instanceId: 'wf-typo',
        payload: { targetName: 'sigma-green', targetId: 'x', ...extra },
      } as never,
      step as never,
    );
    await expect(run).rejects.toThrow(refusal);
    await expect(run).rejects.toBeInstanceOf(NonRetryableError);
  }
  expect(startRun).not.toHaveBeenCalled();
});

it('starts a rebuild of the named idle slot and waits for it', async () => {
  const startRun = vi.fn(async () => ({ runId: 'rb', state: 'running' }));
  const getRun = vi.fn().mockResolvedValue({ runId: 'rb', state: 'complete', stage: 'verify' });
  const getByName = vi.fn(() => ({ startRun, getRun }));
  const step = { do: async (_name: string, fn: () => unknown) => fn(), sleep: vi.fn() };
  const run = (payload?: object) =>
    new RebuildWorkflow({} as never, { DECLARATIONS: { getByName } } as never).run(
      { instanceId: 'wf', payload } as never,
      step as never,
    );
  await expect(
    new RebuildWorkflow({} as never, {} as never).run(
      {
        instanceId: 'wf',
        payload: { targetName: 'sigma-idle', targetId: 'x' },
      } as never,
      step as never,
    ),
  ).rejects.toThrow('not bound');
  await expect(run()).rejects.toThrow('Name the idle slot');
  await expect(run({ targetName: 'sigma-idle', targetId: 'x' })).resolves.toMatchObject({
    state: 'complete',
  });
  expect(getByName).toHaveBeenCalledWith('rebuild');
  expect(startRun).toHaveBeenCalledWith('wf', { name: 'sigma-idle', id: 'x' });

  getRun
    .mockReset()
    .mockResolvedValueOnce({ runId: 'rb', state: 'running', stage: 'import' })
    .mockResolvedValue({ runId: 'rb', state: 'complete', stage: 'verify' });
  await expect(run({ targetName: 'sigma-idle', targetId: 'x' })).resolves.toMatchObject({
    state: 'complete',
  });
  expect(step.sleep).toHaveBeenCalledWith('wait-1', '10 minutes');

  getRun.mockResolvedValue(null);
  await expect(run({ targetName: 'sigma-idle', targetId: 'x' })).rejects.toThrow(
    'Rebuild run changed',
  );
  getRun.mockResolvedValue({ runId: 'another-run', state: 'running' });
  await expect(run({ targetName: 'sigma-idle', targetId: 'x' })).rejects.toThrow(
    'Rebuild run changed',
  );
  getRun.mockResolvedValue({ runId: 'rb', state: 'failed' });
  await expect(run({ targetName: 'sigma-idle', targetId: 'x' })).rejects.toThrow(/Rebuild failed:/);
  getRun.mockResolvedValue({ runId: 'rb', state: 'failed', reason: 'counts' });
  await expect(run({ targetName: 'sigma-idle', targetId: 'x' })).rejects.toThrow(
    'Rebuild failed: counts',
  );
});

// A Workflow instance is capped at 1,024 steps on the free plan and each poll costs two, so an
// unbounded wait ends in an opaque platform failure rather than a sentence naming what happened.
it('gives up on a run that never finishes, with its own message', async () => {
  const startRun = vi.fn(async () => ({ runId: 'run-1', state: 'running' }));
  const getRun = vi.fn(async () => ({ runId: 'run-1', state: 'running' }));
  const sleeps: string[] = [];
  const step = {
    do: async (_name: string, fn: () => unknown) => fn(),
    sleep: async (name: string) => void sleeps.push(name),
  };
  await expect(
    new DeclarationsWorkflow(
      {} as never,
      {
        DECLARATIONS: { getByName: () => ({ startRun, getRun }) },
      } as never,
    ).run({ instanceId: 'workflow-1' } as never, step as never),
  ).rejects.toThrow(/still running after 1440 minutes/);
  expect(sleeps.length).toBe(288); // 24 hours at five minutes, well under the step cap
});
