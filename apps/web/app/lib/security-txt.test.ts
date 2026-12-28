import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { unstable_readConfig, unstable_startWorker } from 'wrangler';
import { INDEXED_HOSTS } from './indexing';

// /.well-known/security.txt (RFC 9116) tells a researcher where a vulnerability goes (SECURITY.md). An expired
// file says the contact is stale. Renewing it is one line, `Expires`, at most a year ahead, after checking that
// the contacts still hold: docs/runbooks/secret-rotation.md, „Срокът на security.txt“. The test prints a
// warning for the last WARN_DAYS and fails for the last FAIL_DAYS, so CI turns red after weeks of notice and
// while the published file is still valid.
const WARN_DAYS = 60;
const FAIL_DAYS = 14;
const DAY = 86_400_000;

const publicDir = fileURLToPath(new URL('../../public', import.meta.url));
const text = readFileSync(join(publicDir, '.well-known/security.txt'), 'utf8');
const values = (field: string) =>
  text
    .split('\n')
    .filter((line) => line.startsWith(`${field}: `))
    .map((line) => line.slice(field.length + 2));

describe('security.txt', () => {
  it('sends vulnerabilities to GOVCERT, in the fields RFC 9116 defines', () => {
    for (const line of text.trimEnd().split('\n')) {
      expect(line).toMatch(/^(#.*|(Contact|Expires|Preferred-Languages|Canonical|Policy): \S.*)$/);
    }
    expect(values('Contact')).toEqual([
      'mailto:cert@govcert.bg',
      'https://www.govcert.bg/contact-us/',
    ]);
    expect(values('Preferred-Languages')).toEqual(['bg, en']);
    expect(values('Policy')).toEqual(['https://github.com/midt-bg/sigma/security/policy']);
    expect(values('Canonical')).toEqual(
      [...INDEXED_HOSTS].map((host) => `https://${host}/.well-known/security.txt`),
    );
  });

  it('expires within a year and not soon', () => {
    expect(values('Expires')).toHaveLength(1);
    const daysLeft = (Date.parse(values('Expires')[0]!) - Date.now()) / DAY;
    if (daysLeft < WARN_DAYS) {
      // At the start of a line GitHub Actions shows this as an annotation.
      console.log(
        `\n::warning title=security.txt::Expires in ${Math.floor(daysLeft)} days; renew it (docs/runbooks/secret-rotation.md). This test fails below ${FAIL_DAYS}.`,
      );
    }
    expect(daysLeft).toBeGreaterThan(FAIL_DAYS);
    expect(daysLeft).toBeLessThanOrEqual(366);
  });
});

// The real asset server (workerd) over the real public/ folder, with the site's own asset settings. The Worker
// behind it fails every request: the CSP, the rate limiters and the edge cache live in the Worker, so an answer
// other than 500 proves that the file never reaches them.
describe('GET /.well-known/security.txt', () => {
  let dir: string;
  let site: Awaited<ReturnType<typeof unstable_startWorker>>;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'security-txt-'));
    writeFileSync(
      join(dir, 'worker.js'),
      "export default { fetch: () => new Response('worker', { status: 500 }) };\n",
    );
    const real = unstable_readConfig({
      config: fileURLToPath(new URL('../../wrangler.jsonc', import.meta.url)),
    });
    writeFileSync(
      join(dir, 'wrangler.json'),
      JSON.stringify({
        name: 'security-txt-test',
        main: 'worker.js',
        compatibility_date: real.compatibility_date,
        assets: { ...real.assets, directory: publicDir },
      }),
    );
    site = await unstable_startWorker({
      config: join(dir, 'wrangler.json'),
      dev: { server: { port: 0 }, inspector: false, watch: false, logLevel: 'error' },
    });
    await site.ready;
  }, 60_000);

  afterAll(async () => {
    await site?.dispose();
    rmSync(dir, { recursive: true, force: true });
  });

  it('is served as plain text, without going through the Worker', async () => {
    const response = await site.fetch('http://localhost/.well-known/security.txt');
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toMatch(/^text\/plain; charset=utf-8$/i);
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    expect(await response.text()).toBe(text);
    expect((await site.fetch('http://localhost/no-such-file.txt')).status).toBe(500);
  }, 30_000);
});
