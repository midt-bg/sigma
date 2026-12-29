// HTTPS access to the declarations register, limited to its one exact host. The host serves its full
// certificate chain, so the standard check applies: Node's default trusted roots and the name in the
// certificate.

import https from 'node:https';

export const CACBG_HOST = 'register.accbg.bg';

export const MAX_CONCURRENCY = 8;

// One keep-alive agent for getPinned().
const agent = new https.Agent({
  keepAlive: true,
  maxSockets: MAX_CONCURRENCY,
  // Node does not check the certificate's name again on a resumed TLS session. Without a session cache
  // every new connection does a full handshake and the full check; keep-alive still reuses open sockets.
  maxCachedSessions: 0,
  // Stated although it is the default: an explicit value wins over NODE_TLS_REJECT_UNAUTHORIZED.
  rejectUnauthorized: true,
});

// Accepts only https://register.accbg.bg/… on the default port and without credentials. A refusal never
// repeats the address, which may carry a password.
function registerUrl(address) {
  const url = URL.parse(address);
  if (!url) throw new Error('getPinned refuses an address that is not a valid URL');
  if (
    url.protocol !== 'https:' ||
    url.hostname !== CACBG_HOST ||
    !['', '443'].includes(url.port) ||
    url.username !== '' ||
    url.password !== ''
  )
    throw new Error(
      `getPinned refuses any address outside https://${CACBG_HOST}/ (default port, no credentials)`,
    );
  return url;
}

/**
 * GET an address on the register's host. Redirects are not followed: a 3xx is returned like any response.
 * @returns {Promise<{status:number, headers:object, body:Buffer}>}
 */
export function getPinned(url, { timeoutMs = 30000 } = {}) {
  const checked = registerUrl(url);
  return new Promise((resolve, reject) => {
    const req = https.get(
      checked,
      {
        agent,
        // The name the certificate is checked against. Unset, Node would take it from a Host header.
        servername: CACBG_HOST,
        headers: { 'user-agent': 'sigma-transparency (+github.com/midt-bg/sigma)' },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () =>
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks),
            address: res.socket?.remoteAddress,
          }),
        );
        res.on('error', reject);
      },
    );
    // No default socket timeout: a connection the server accepts but never answers would hang this slot
    // forever. Bound it and surface as an error so politeGet's retry/backoff handles it like any 5xx.
    req.setTimeout(timeoutMs, () =>
      req.destroy(new Error(`request timeout after ${timeoutMs}ms: ${checked}`)),
    );
    req.on('error', reject);
  });
}
