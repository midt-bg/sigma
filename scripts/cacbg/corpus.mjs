// The same crawler/parser reads local files or individual, checksummed R2 objects.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { safeFolder, safeXmlFile } from './guard.mjs';

export const CORPUS_STAMP = '.corpus-complete.json';
// v3 resolves sibling-folder declarations before certifying source gaps. Older stamps need a recrawl.
export const CORPUS_VERSION = 3;
export const digest = (body) => createHash('sha256').update(body).digest('hex');

// Bounded batches hide R2 latency while preserving the parser's deterministic file order.
export async function* corpusFiles(store, folder, files, width = 16) {
  if (!Number.isInteger(width) || width < 1 || width > 32)
    throw Error('Invalid corpus read concurrency');
  for (let i = 0; i < files.length; i += width) {
    const batch = files.slice(i, i + width);
    const bodies = await Promise.all(
      batch.map(({ file, sourceFolder = folder }) => {
        if (safeFolder(sourceFolder).slice(0, 4) !== folder.slice(0, 4))
          throw Error('Corpus source folder escaped publication year');
        return store.get(`${sourceFolder}/${safeXmlFile(file)}`);
      }),
    );
    for (let j = 0; j < batch.length; j++) yield { ...batch[j], bytes: bodies[j] };
  }
}

// The checkpoint namespace of a resumable extract: one head per input fingerprint, one part per
// folder and stream. A head directly under the run is supported for resuming older checkpoints.
// Kept in step with `keyPattern` in apps/etl/src/declaration-corpus.ts — the shared list is asserted
// from both sides in corpus.test.mjs and declaration-corpus.test.ts.
export const CHECKPOINT_KEY =
  /^checkpoints\/[0-9a-f-]{36}\/(?:head\.json|[0-9a-f]{16}\/(?:head\.json|20\d{2}[A-Za-z0-9_]{0,8}\/(?:holdings|related|filings|source-groups|registry-requests|source-quarantine)\.jsonl\.gz))$/;

// The parse cache (parse-cache.mjs): one entry per parser version, folder and inputs, outside any run.
export const PARSE_CACHE_KEY =
  /^parse-cache\/[0-9a-f]{16}\/20\d{2}[A-Za-z0-9_]{0,8}\/[0-9a-f]{64}\.jsonl\.gz$/;

export function safeKey(key) {
  if ([CORPUS_STAMP, 'accepted.json'].includes(key)) return key;
  if (/^fetch-events\/[0-9a-f-]{36}\/[1-9]\d*\.json$/.test(key)) return key;
  if (CHECKPOINT_KEY.test(key) || PARSE_CACHE_KEY.test(key)) return key;
  const parts = key.split('/');
  if (parts.length !== 2) throw Error('Invalid corpus key');
  safeFolder(parts[0]);
  if (parts[1] !== '.index.json') safeXmlFile(parts[1]);
  return key;
}

export function corpusStore(
  rawDir,
  endpoint = process.env.CACBG_CORPUS_URL,
  http = fetch,
  pause = sleep,
) {
  if (!endpoint)
    return {
      remote: false,
      async get(key) {
        const p = path.join(rawDir, safeKey(key));
        return fs.existsSync(p) ? fs.readFileSync(p) : null;
      },
      async download(key, file) {
        const p = path.join(rawDir, safeKey(key));
        if (!fs.existsSync(p)) return false;
        fs.copyFileSync(p, file);
        return true;
      },
      async put(key, body) {
        const p = path.join(rawDir, safeKey(key));
        fs.mkdirSync(path.dirname(p), { recursive: true });
        fs.writeFileSync(`${p}.tmp`, body);
        fs.renameSync(`${p}.tmp`, p);
      },
      async remove(key) {
        fs.rmSync(path.join(rawDir, safeKey(key)), { force: true });
      },
      async files(folder) {
        const dir = path.join(rawDir, safeFolder(folder));
        return new Map(
          (fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.xml')) : []).map(
            (f) => [f, null],
          ),
        );
      },
    };
  // Native Container outbound interception, never a public raw-data endpoint.
  if (endpoint !== 'http://declarations.r2') throw Error('Invalid private corpus endpoint');
  // `read` is part of the attempt: a response can arrive with its headers and be cut off mid-body („other side
  // closed“), the same passing network weather as a refused connection. Only the last attempt's failure is thrown.
  async function request(key, options = {}, read = (res) => res) {
    for (let attempt = 0; ; attempt++) {
      let res;
      try {
        res = await http(`${endpoint}/${key}`, {
          ...options,
          redirect: 'error',
          signal: AbortSignal.timeout(60000),
        });
      } catch (error) {
        if (attempt === 4) throw error;
      }
      if (res && (res.ok || res.status === 404)) {
        try {
          return await read(res);
        } catch (error) {
          if (attempt === 4) throw error;
        }
      } else {
        if (res && res.status !== 429 && res.status < 500)
          throw Error(`Corpus ${options.method ?? 'GET'} failed: ${res.status}`);
        if (attempt === 4) throw Error(`Corpus request failed: ${res?.status ?? 'network'}`);
        await res?.body?.cancel();
      }
      await pause(500 * 2 ** attempt);
    }
  }
  return {
    remote: true,
    async get(key) {
      return request(encodeURI(safeKey(key)), {}, async (res) => {
        if (res.status === 404) return null;
        const body = Buffer.from(await res.arrayBuffer());
        // A body cut short can also end cleanly, so a mismatch is read again too.
        if (res.headers.get('x-corpus-sha256') !== digest(body))
          throw Error(`Corpus checksum mismatch: ${key}`);
        return body;
      });
    },
    // The same read as `get`, streamed to a file: an object the size of a parsed folder never has to sit
    // in memory. The checksum is taken on the way and a mismatch is read again, like a cut body.
    async download(key, file) {
      return request(encodeURI(safeKey(key)), {}, async (res) => {
        if (res.status === 404) return false;
        const hash = createHash('sha256');
        await pipeline(
          Readable.fromWeb(res.body),
          new Transform({
            transform(chunk, _encoding, done) {
              hash.update(chunk);
              done(null, chunk);
            },
          }),
          fs.createWriteStream(file),
        );
        if (res.headers.get('x-corpus-sha256') !== hash.digest('hex'))
          throw Error(`Corpus checksum mismatch: ${key}`);
        return true;
      });
    },
    async put(key, body) {
      const res = await request(encodeURI(safeKey(key)), {
        method: 'PUT',
        body,
        headers: {
          'x-corpus-sha256': digest(body),
          'content-type': key.endsWith('.xml')
            ? 'application/xml'
            : key.endsWith('.gz')
              ? 'application/gzip'
              : 'application/json',
        },
      });
      if (!res.ok) throw Error(`Corpus write failed: ${key}`);
      await res.body?.cancel();
    },
    async remove(key) {
      if (key !== CORPUS_STAMP) throw Error('Only the working corpus stamp can be removed');
      await request(key, { method: 'DELETE' });
    },
    async files(folder) {
      const files = new Map();
      let cursor = '';
      do {
        const query = new URLSearchParams({ prefix: `${safeFolder(folder)}/`, cursor });
        const res = await request(`?${query}`);
        if (!res.ok) throw Error('Corpus listing failed');
        const page = await res.json();
        for (const { key, sha256 } of page.objects) {
          safeKey(key);
          if (!key.startsWith(`${folder}/`)) throw Error('Corpus listing escaped folder');
          if (key.endsWith('.xml')) {
            if (!/^[a-f0-9]{64}$/.test(sha256 ?? ''))
              throw Error(`Missing corpus checksum: ${key}`);
            files.set(key.slice(folder.length + 1), sha256);
          }
        }
        if (page.truncated && (!page.cursor || page.cursor === cursor))
          throw Error('Corpus listing did not advance');
        cursor = page.truncated ? page.cursor : '';
      } while (cursor);
      return files;
    },
  };
}
