import { describe, expect, it } from 'vitest';
import { SAMPLE } from './records';
import { links, OTHER_HOST, PRODUCTION, useSite } from './site';

const { get } = useSite();
const { authority, company } = SAMPLE;

const contractLink = expect.objectContaining({
  href: `/contracts/${SAMPLE.id}`,
  text: expect.stringContaining(SAMPLE.subject),
});
const companyLink = expect.objectContaining({
  href: `/companies/${company.eik}`,
  text: company.name,
});

describe('pages render records from the database', () => {
  it.each([
    ['the home page', '/', companyLink],
    ['search', '/search?q=надзор', contractLink],
    ['the list of companies', '/companies', companyLink],
    ['the profile of a company', `/companies/${company.eik}`, contractLink],
    ['the list of contracts', '/contracts', contractLink],
    ['a contract', `/contracts/${SAMPLE.id}`, companyLink],
  ])('%s', async (_, path, link) => {
    const page = await get(path);
    expect(page.status).toBe(200);
    expect(page.headers.get('Content-Type')).toBe('text/html; charset=utf-8');
    expect(links(page.body)).toContainEqual(link);
  });

  it('a search lists what matches and nothing else', async () => {
    // Every record has an address below its list's; „виж всички“ repeats the query.
    const results = async (query: string) =>
      links((await get(`/search?q=${query}`)).body).filter(({ href }) =>
        /^\/(?:authorities|companies|contracts|persons|conflicts\/official)\/.|[?&]q=/.test(
          href ?? '',
        ),
      );
    expect(await results('надзор')).toEqual([contractLink]);

    const page = await get('/search?q=няматакава');
    expect(page.status).toBe(200);
    expect(page.body).toContain('Нищо не намерихме');
    expect(await results('няматакава')).toEqual([]);
  });

  // In-app navigation asks for the loader data alone, at `<path>.data`.
  it.each([
    ['/search.data?q=надзор', SAMPLE.subject],
    ['/companies.data', company.name],
  ])('%s carries the same record', async (path, text) => {
    const twin = await get(path);
    expect(twin.status).toBe(200);
    expect(twin.headers.get('Content-Type')).toBe('text/x-script');
    expect(twin.headers.get('X-Robots-Tag')).toBe('noindex');
    expect(twin.body).toContain(text);
  });

  it('/search/suggest names the company as JSON', async () => {
    const suggestions = await get('/search/suggest?q=алфа');
    expect(suggestions.status).toBe(200);
    expect(suggestions.headers.get('Content-Type')).toBe('application/json; charset=utf-8');
    const { groups } = JSON.parse(suggestions.body);
    expect(groups.find((group: { kind: string }) => group.kind === 'company').hits).toEqual([
      expect.objectContaining({
        title: company.name,
        href: `/companies/${company.eik}`,
        amountEur: SAMPLE.valueEur,
      }),
    ]);
  });

  it('a contract as JSON', async () => {
    const record = await get(`/contracts/${SAMPLE.id}.json`);
    expect(record.status).toBe(200);
    expect(record.headers.get('Content-Type')).toBe('application/json; charset=utf-8');
    expect(JSON.parse(record.body)).toMatchObject({
      id: SAMPLE.id,
      unp: SAMPLE.unp,
      subject: SAMPLE.subject,
      signedAt: SAMPLE.signedAt,
      authority,
      bidder: company,
      sourceNames: { authority: authority.name, bidder: company.name },
    });
  });

  it('a contract that does not exist is a 404, as a page and as JSON', async () => {
    const page = await get('/contracts/no-such-contract');
    expect(page.status).toBe(404);
    expect(page.headers.get('Content-Type')).toBe('text/html; charset=utf-8');
    const record = await get('/contracts/no-such-contract.json');
    expect(record.status).toBe(404);
    expect(JSON.parse(record.body)).toEqual({ error: 'not_found' });
  });
});

describe('what crawlers read', () => {
  const locations = (xml: string) => [...xml.matchAll(/<loc>([^<]*)<\/loc>/g)].map((m) => m[1]!);

  it('the sitemap index leads to every kind of page', async () => {
    const index = await get('/sitemap.xml');
    expect(index.status).toBe(200);
    expect(index.body).toContain(
      '<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
    );

    const listed: string[] = [];
    for (const map of locations(index.body)) {
      const { status, headers, body } = await get(map);
      expect(status, map).toBe(200);
      expect(headers.get('Content-Type'), map).toBe('application/xml; charset=utf-8');
      expect(body, map).toMatch(
        /^<\?xml version="1\.0" encoding="UTF-8"\?>\n<urlset [^]*<\/urlset>\s*$/,
      );
      listed.push(...locations(body));
    }
    expect(listed).toEqual(
      expect.arrayContaining([
        `${PRODUCTION}/companies`,
        `${PRODUCTION}/authorities/${authority.eik}`,
        `${PRODUCTION}/companies/${company.eik}`,
        `${PRODUCTION}/contracts/${SAMPLE.id}`,
      ]),
    );
    expect(new Set(listed).size).toBe(listed.length);
  });

  it('robots.txt opens the production host and names its sitemap', async () => {
    const robots = await get('/robots.txt');
    expect(robots.status).toBe(200);
    expect(robots.headers.get('Content-Type')).toBe('text/plain; charset=utf-8');
    expect(robots.headers.get('X-Robots-Tag')).toBeNull();
    const lines = robots.body.split('\n');
    expect(lines).toEqual(
      expect.arrayContaining(['User-agent: *', 'Allow: /', `Sitemap: ${PRODUCTION}/sitemap.xml`]),
    );
    expect(lines).not.toContain('Disallow: /');
  });

  it('robots.txt closes every other host', async () => {
    const robots = await get(`${OTHER_HOST}/robots.txt`);
    expect(robots.status).toBe(200);
    expect(robots.body).toBe('User-agent: *\nDisallow: /\n');
    expect(robots.headers.get('X-Robots-Tag')).toBe('noindex');
  });
});
