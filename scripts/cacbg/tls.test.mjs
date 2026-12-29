// getPinned() is the only way out to the declarations register. No test here leaves the machine: https.get
// is replaced, or its connection is led to a local server.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import https from 'node:https';
import { inspect } from 'node:util';
import { CACBG_HOST, getPinned } from './tls.mjs';

const HOST = 'register.accbg.bg';

test('the register is read at its current address', () => {
  assert.equal(CACBG_HOST, HOST);
});

for (const [what, address] of [
  ['plain http', `http://${HOST}/2024/list.xml`],
  ['another host', 'https://example.org/2024/list.xml'],
  ['a subdomain', `https://www.${HOST}/2024/list.xml`],
  ['the host as a prefix of another', `https://${HOST}.example.org/2024/list.xml`],
  ['the former host', 'https://register.cacbg.bg/2024/list.xml'],
  ['another port', `https://${HOST}:8443/2024/list.xml`],
  ['a user and a password', `https://reader:hunter2@${HOST}/2024/list.xml`],
  ['a user alone', `https://reader@${HOST}/2024/list.xml`],
  ['a password alone', `https://:hunter2@${HOST}/2024/list.xml`],
  ['an address that does not parse', `https://reader:hunter2@${HOST}:port/`],
])
  test(`refuses ${what} before any request`, async (t) => {
    const get = t.mock.method(https, 'get', () => assert.fail('a request was made'));
    await assert.rejects(
      async () => getPinned(address),
      (error) => {
        assert.match(error.message, /^getPinned refuses /);
        // Everything a log could print, not only the message.
        assert.doesNotMatch(inspect(error, { showHidden: true }), /hunter2/);
        return true;
      },
    );
    assert.equal(get.mock.callCount(), 0);
  });

// --- a real TLS connection ---

// Node can sign but cannot issue a certificate, so the few DER fields are put together here. The key lives
// only in memory.
const der = (tag, ...parts) => {
  const body = Buffer.concat(parts);
  const size =
    body.length < 128
      ? [body.length]
      : body.length < 256
        ? [0x81, body.length]
        : [0x82, body.length >> 8, body.length & 255];
  return Buffer.concat([Buffer.from([tag, ...size]), body]);
};
const sequence = (...parts) => der(0x30, ...parts);
const oid = (hex) => der(0x06, Buffer.from(hex, 'hex'));
const utcTime = (ms) =>
  der(0x17, Buffer.from(new Date(ms).toISOString().replace(/^..|[-:T]|\..*$/g, '') + 'Z'));

function selfSigned(host) {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const ecdsaSha256 = sequence(oid('2a8648ce3d040302'));
  const name = sequence(der(0x31, sequence(oid('550403'), der(0x0c, Buffer.from(host)))));
  const day = 86_400_000;
  const subjectAltName = sequence(oid('551d11'), der(0x04, sequence(der(0x82, Buffer.from(host)))));
  const body = sequence(
    der(0xa0, der(0x02, Buffer.from([2]))), // version 3
    der(0x02, Buffer.from([1])), // serial number
    ecdsaSha256,
    name, // issuer
    sequence(utcTime(Date.now() - day), utcTime(Date.now() + day)),
    name, // subject
    publicKey.export({ type: 'spki', format: 'der' }),
    der(0xa3, sequence(subjectAltName)),
  );
  const signature = crypto.sign('sha256', body, privateKey);
  const cert = sequence(body, ecdsaSha256, der(0x03, Buffer.from([0]), signature));
  return {
    key: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    cert: `-----BEGIN CERTIFICATE-----\n${cert.toString('base64')}\n-----END CERTIFICATE-----\n`,
  };
}

async function serve(certificateHost) {
  const { key, cert } = selfSigned(certificateHost);
  const requests = [];
  const server = https.createServer({ key, cert }, (req, res) => {
    requests.push(`${req.headers.host}${req.url}`);
    if (req.url === '/moved') res.writeHead(301, { location: `https://${HOST}/elsewhere` }).end();
    else res.end('<x/>');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, cert, requests };
}

let register, stranger;
before(async () => {
  register = await serve(HOST);
  stranger = await serve('register.example.org');
});
after(() => {
  for (const { server } of [register, stranger]) {
    server.close();
    server.closeAllConnections();
  }
});

// The real https.get with getPinned's own URL and options; only the connection goes to the local server.
// `trusted` adds the test certificate as a root, which getPinned itself has no way to do.
const realGet = https.get;
function connectTo(t, { server, cert, requests }, { trusted = false } = {}) {
  requests.length = 0;
  return t.mock.method(https, 'get', (url, options, onResponse) =>
    realGet(
      url,
      {
        ...options,
        port: server.address().port,
        lookup: (_host, { all }, done) =>
          all ? done(null, [{ address: '127.0.0.1', family: 4 }]) : done(null, '127.0.0.1', 4),
        ...(trusted ? { ca: cert } : {}),
      },
      onResponse,
    ),
  );
}

for (const [what, address] of [
  ['without a port', `https://${HOST}/2024/list.xml`],
  ['with :443', `https://${HOST}:443/2024/list.xml`],
])
  test(`reads an address ${what}, over an agent that always checks the certificate`, async (t) => {
    const get = connectTo(t, register, { trusted: true });
    const { status, headers, body } = await getPinned(address);
    assert.equal(status, 200);
    assert.equal(headers['content-length'], '4');
    assert.equal(body.toString(), '<x/>');
    assert.equal(get.mock.callCount(), 1);
    const [url, options] = get.mock.calls[0].arguments;
    assert.ok(url instanceof URL, 'the request uses the checked URL, not the original string');
    assert.equal(url.href, `https://${HOST}/2024/list.xml`);
    assert.equal(options.agent.options.rejectUnauthorized, true);
    assert.equal(options.agent.options.ca, undefined);
  });

test('a redirect is returned, not followed', async (t) => {
  const get = connectTo(t, register, { trusted: true });
  const { status, headers } = await getPinned(`https://${HOST}/moved`);
  assert.equal(status, 301);
  assert.equal(headers.location, `https://${HOST}/elsewhere`);
  assert.equal(get.mock.callCount(), 1);
  assert.equal(register.requests.length, 1);
  assert.match(register.requests[0], /\/moved$/);
});

test('a self-signed certificate is refused, whatever the environment says', async (t) => {
  connectTo(t, register);
  const saved = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
  t.after(() => {
    if (saved === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
    else process.env.NODE_TLS_REJECT_UNAUTHORIZED = saved;
  });
  for (const value of [undefined, '0']) {
    if (value === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
    else process.env.NODE_TLS_REJECT_UNAUTHORIZED = value;
    await assert.rejects(getPinned(`https://${HOST}/`), { code: 'DEPTH_ZERO_SELF_SIGNED_CERT' });
  }
  assert.deepEqual(register.requests, []);
});

test('a trusted certificate for another name is refused', async (t) => {
  connectTo(t, stranger, { trusted: true });
  await assert.rejects(getPinned(`https://${HOST}/`), { code: 'ERR_TLS_CERT_ALTNAME_INVALID' });
  assert.deepEqual(stranger.requests, []);
});

for (const header of ['Host', 'host', 'HoSt'])
  test(`a caller's ${header} header changes neither the checked name nor the sent one`, async (t) => {
    const options = { headers: { [header]: 'register.example.org' } };
    const get = connectTo(t, stranger, { trusted: true });
    await assert.rejects(getPinned(`https://${HOST}/`, options), {
      code: 'ERR_TLS_CERT_ALTNAME_INVALID',
    });
    assert.deepEqual(stranger.requests, []);
    get.mock.restore();

    connectTo(t, register, { trusted: true });
    assert.equal((await getPinned(`https://${HOST}/`, options)).status, 200);
    assert.deepEqual(register.requests, [`${HOST}:${register.server.address().port}/`]);
  });

test('a server that never answers is cut off at the time limit', async (t) => {
  const { key, cert } = selfSigned(HOST);
  const silent = https.createServer({ key, cert }, () => {});
  await new Promise((resolve) => silent.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    silent.close();
    silent.closeAllConnections();
  });
  connectTo(t, { server: silent, cert, requests: [] }, { trusted: true });
  await assert.rejects(getPinned(`https://${HOST}/`, { timeoutMs: 200 }), {
    message: `request timeout after 200ms: https://${HOST}/`,
  });
});
