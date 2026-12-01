// Unit-level simulation for lib/request-trust.js (0.12.0 request trust fence).
// Pure function checks: no server, no plugin install — header shape in,
// verdict out. Semantics mirror the DSH kernel fence
// (@deepseek-ai/dsh-client-connection src/api-request-trust.ts).
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { checkRequestTrust } from '../../packages/dsh-notice-helper/lib/request-trust.js';

const LOG_PATH = fileURLToPath(new URL('./request-trust-sim.log', import.meta.url));

const results = [];
function check(name, condition, detail) {
  results.push({ name, ok: Boolean(condition), detail });
}

const DECLARED = 'http://127.0.0.1:49230';
const LOOPBACK = '127.0.0.1:49230';
const h = (headers) => ({ headers });
const trust = (req, opts) => checkRequestTrust(req, opts ?? {});
const allow = (name, req, opts) => {
  const v = trust(req, opts);
  check(name, v.trusted === true, JSON.stringify(v));
};
const deny = (name, req, fence, opts) => {
  const v = trust(req, opts);
  check(name, v.trusted === false && v.fence === fence, JSON.stringify(v));
};

// --- fence 1: Host (DNS rebinding) -------------------------------------------
deny('forged host rejected', h({ host: 'evil.example.com' }), 'host', { origin: DECLARED });
allow('loopback 127.0.0.1 host trusted', h({ host: LOOPBACK }), { origin: DECLARED });
allow('localhost host trusted', h({ host: 'localhost' }), { origin: DECLARED });
allow('localhost with port trusted', h({ host: 'localhost:49230' }), { origin: DECLARED });
deny('missing host rejected', h({ origin: DECLARED }), 'host', { origin: DECLARED });
deny('empty host rejected', h({ host: '   ' }), 'host');
deny('host with scheme junk rejected', h({ host: 'http://evil.example.com' }), 'host');
deny('host with out-of-range port rejected', h({ host: '127.0.0.1:99999' }), 'host');
allow('whitespace-padded host trusted', h({ host: ` ${LOOPBACK} ` }), { origin: DECLARED });
deny('128.0.0.1 not loopback', h({ host: '128.0.0.1' }), 'host');
deny('127.0.0.999 not loopback', h({ host: '127.0.0.999' }), 'host');
deny('127.0.0.1.evil.com not loopback', h({ host: '127.0.0.1.evil.com' }), 'host');
allow('127.255.0.3 in 127/8', h({ host: '127.255.0.3' }));
allow('ipv6 [::1] trusted', h({ host: '[::1]' }), { origin: DECLARED });
allow('ipv6 [::1]:8080 trusted', h({ host: '[::1]:8080' }), { origin: DECLARED });
deny('ipv6 [::2] rejected', h({ host: '[::2]' }), 'host', { origin: DECLARED });

// --- fence 1: declared origin authority --------------------------------------
allow('declared authority host trusted', h({ host: '127.0.0.1:49230' }), { origin: DECLARED });
allow('declared non-loopback authority trusted', h({ host: 'hub.internal:8080' }), { origin: 'http://hub.internal:8080' });
deny('declared authority with other port rejected', h({ host: 'hub.internal:9999' }), 'host', { origin: 'http://hub.internal:8080' });
deny('no declared origin + non-loopback host rejected', h({ host: 'hub.internal' }), 'host');
allow('null declared origin ignored', h({ host: LOOPBACK }), { origin: null });

// --- fence 2: sec-fetch-site -------------------------------------------------
deny('cross-site rejected', h({ host: LOOPBACK, 'sec-fetch-site': 'cross-site' }), 'cross-site', { origin: DECLARED });
deny('CROSS-SITE uppercase rejected', h({ host: LOOPBACK, 'sec-fetch-site': 'CROSS-SITE' }), 'cross-site', { origin: DECLARED });
deny('cross-site wins over same origin header', h({ host: LOOPBACK, 'sec-fetch-site': 'cross-site', origin: `http://${LOOPBACK}` }), 'cross-site', { origin: DECLARED });
allow('same-site passes fence 2', h({ host: LOOPBACK, 'sec-fetch-site': 'same-site' }), { origin: DECLARED });
allow('none passes fence 2', h({ host: LOOPBACK, 'sec-fetch-site': 'none' }), { origin: DECLARED });

// --- fence 3: Origin ---------------------------------------------------------
deny('foreign origin rejected', h({ host: LOOPBACK, origin: 'https://evil.example.com' }), 'origin', { origin: DECLARED });
deny('origin null rejected', h({ host: LOOPBACK, origin: 'null' }), 'origin', { origin: DECLARED });
deny('origin NULL uppercase rejected', h({ host: LOOPBACK, origin: 'NULL' }), 'origin', { origin: DECLARED });
allow('same-origin origin trusted', h({ host: LOOPBACK, origin: 'http://127.0.0.1:49230' }), { origin: DECLARED });
allow('no origin header passes (curl/node shape)', h({ host: LOOPBACK }), { origin: DECLARED });
deny('origin localhost vs host 127.0.0.1 rejected', h({ host: LOOPBACK, origin: 'http://localhost:49230' }), 'origin', { origin: DECLARED });
deny('origin ftp scheme rejected', h({ host: LOOPBACK, origin: 'ftp://127.0.0.1:49230' }), 'origin', { origin: DECLARED });
deny('origin file: scheme rejected', h({ host: LOOPBACK, origin: 'file:///C:/evil.html' }), 'origin', { origin: DECLARED });
deny('origin unparseable rejected', h({ host: LOOPBACK, origin: 'http://' }), 'origin', { origin: DECLARED });
deny('origin garbage rejected', h({ host: LOOPBACK, origin: '::::' }), 'origin', { origin: DECLARED });
allow('origin whitespace tolerated', h({ host: LOOPBACK, origin: ` http://${LOOPBACK} ` }), { origin: DECLARED });
allow('origin with path still same-authority', h({ host: LOOPBACK, origin: `http://${LOOPBACK}/evil/path?q=1` }), { origin: DECLARED });
allow('origin default port 80 normalizes', h({ host: 'attacker.test:8080', origin: 'http://attacker.test:8080' }), { extraHosts: 'attacker.test' });

// --- escape hatch: extra hosts ------------------------------------------------
allow('extra host accepted', h({ host: 'evil.example.com' }), { extraHosts: ' evil.example.com , other.test:8443 ' });
allow('extra host portless matches any port', h({ host: 'evil.example.com:8080' }), { extraHosts: 'evil.example.com' });
allow('extra host case-insensitive', h({ host: 'EVIL.Example.COM' }), { extraHosts: 'evil.example.com' });
allow('extra host with exact port accepted', h({ host: 'other.test:8443' }), { extraHosts: 'other.test:8443' });
deny('extra host with other port rejected', h({ host: 'other.test' }), 'host', { extraHosts: 'other.test:8443' });
allow('extra hosts array form works', h({ host: 'h.test:9' }), { extraHosts: ['h.test:9'] });
deny('extra hosts array port mismatch rejected', h({ host: 'h.test' }), 'host', { extraHosts: ['h.test:9'] });
deny('extra host cannot bypass origin fence', h({ host: 'evil.example.com', origin: 'https://other.example.net' }), 'origin', { extraHosts: 'evil.example.com' });
deny('extra host cannot bypass cross-site fence', h({ host: 'evil.example.com', 'sec-fetch-site': 'cross-site' }), 'cross-site', { extraHosts: 'evil.example.com' });
deny('extra host malformed entries ignored', h({ host: 'user@h.test' }), 'host', { extraHosts: 'user@h.test, h2.test/path, javascript:alert(1)' });
allow('extra host empty string ignored', h({ host: LOOPBACK }), { extraHosts: '  ' });

// --- malformed inputs never throw, never trust --------------------------------
const malformedInputs = [
  ['null req', null],
  ['undefined req', undefined],
  ['number req', 42],
  ['string req', 'request'],
  ['headers null', { headers: null }],
  ['headers number', { headers: 42 }],
  ['headers array', { headers: [] }],
  ['header value number', { headers: { host: 42 } }],
  ['headers.get throws', { headers: { get: () => { throw new Error('boom'); } } }],
];
for (const [name, req] of malformedInputs) {
  let verdict = null;
  let threw = null;
  try {
    verdict = checkRequestTrust(req, {});
  } catch (err) {
    threw = err;
  }
  check(`malformed ${name}: no throw, untrusted`, threw === null && verdict !== null && verdict.trusted === false && typeof verdict.fence === 'string', threw ? String(threw) : JSON.stringify(verdict));
}

// Garbage options must never *loosen* the verdict: a valid loopback request
// stays trusted (declared origin merely falls back to loopback rules), and a
// forged-host request stays rejected, for every junk options shape.
{
  const okReq = h({ host: LOOPBACK });
  const badReq = h({ host: 'evil.example.com' });
  const junkOpts = [null, 'garbage', 42, { origin: 42 }, { extraHosts: 42 }, { extraHosts: { host: 'x' } }];
  for (const opts of junkOpts) {
    let threw = null;
    let ok = null;
    let bad = null;
    try {
      ok = checkRequestTrust(okReq, opts).trusted;
      bad = checkRequestTrust(badReq, opts).trusted;
    } catch (err) {
      threw = err;
    }
    check(`junk options ${JSON.stringify(opts)}: no throw, no loosening`, threw === null && ok === true && bad === false, threw ? String(threw) : `ok=${ok} bad=${bad}`);
  }
}

// --- Headers instance (fetch-style) support -----------------------------------
{
  const headersInstance = new Headers({ host: LOOPBACK, origin: 'http://127.0.0.1:49230' });
  allow('Headers instance trusted', headersInstance, { origin: DECLARED });
  const headersCross = new Headers({ host: LOOPBACK, 'sec-fetch-site': 'cross-site' });
  deny('Headers instance cross-site rejected', headersCross, 'cross-site', { origin: DECLARED });
}

// --- summary ------------------------------------------------------------------
const failed = results.filter((r) => !r.ok);
const lines = results.map((r) => `${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.detail ? `  [${r.detail}]` : ''}`);
lines.push('', `${results.length - failed.length}/${results.length} checks passed`);
writeFileSync(LOG_PATH, [...lines, ''].join('\n'));
process.stdout.write(`${lines[lines.length - 1]}\n`);
if (failed.length > 0) {
  for (const f of failed) process.stdout.write(`FAIL ${f.name} [${f.detail}]\n`);
  process.exit(1);
}
