// Handler-level integration: the 0.12.0 request trust fence inside the real
// route handler. Requests are sent with raw node:http (fetch refuses to spoof
// the Host header), so every header below arrives exactly as written.
import http from 'node:http';
import net from 'node:net';
import { register } from 'node:module';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const LOG_PATH = fileURLToPath(new URL('./trust-fence-router-sim.log', import.meta.url));

register('./presenter-stub-loader.mjs', import.meta.url);

// Stage 2: keep the card controller disabled here (same rule as router-sim).
process.env.DSH_NOTICE_CARD = '0';

// Never let the route self-checks write into the operator's real %APPDATA%.
const CONFIG_ROOT = mkdtempSync(join(os.tmpdir(), 'dsh-notice-helper-trust-sim-'));
process.env.APPDATA = CONFIG_ROOT;
process.env.DSH_HOME = join(CONFIG_ROOT, 'dsh-home');
const FIXTURE_ELECTRON = join(CONFIG_ROOT, 'electron.exe');
writeFileSync(FIXTURE_ELECTRON, 'fixture');
process.env.DSH_NOTICE_ELECTRON = FIXTURE_ELECTRON;

const results = [];
function check(name, condition, detail) {
  results.push({ name, ok: Boolean(condition), detail });
}

const indexPath = '../../packages/dsh-notice-helper/lib/index.js';
const mod = await import(indexPath);

// --- fake cordis context (same shape as router-sim) --------------------------
function fakeCtx() {
  const logs = [];
  let registered = null;
  const ctx = {
    logger: { warn: (line) => logs.push(line) },
    on() {
      return () => {};
    },
    webServer: {
      register(options) {
        registered = options;
        return () => {};
      },
      getOrigin: () => 'http://127.0.0.1:60000',
    },
    effect(fn) {
      const disposer = fn();
      return () => {
        if (typeof disposer === 'function') disposer();
      };
    },
  };
  return { ctx, logs, getRegistered: () => registered };
}

const boot = fakeCtx();
mod.apply(boot.ctx);
check('registered one route', boot.getRegistered() !== null, JSON.stringify(boot.getRegistered() && { kind: boot.getRegistered().kind, path: boot.getRegistered().path }));
check('route registered inside ctx.effect', boot.logs.some((line) => line.includes('route ready')), JSON.stringify(boot.logs));

const server = http.createServer((req, res) => {
  boot.getRegistered().handler(req, res);
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;
const HOST = `127.0.0.1:${port}`;

function rawRequest(method, path, headers = {}, body = null) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { port, method, path, headers, setHost: false, agent: false },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {
            json = null;
          }
          resolve({ status: res.statusCode, headers: res.headers, text, json });
        });
      },
    );
    req.on('error', reject);
    if (body !== null) req.write(body);
    req.end();
  });
}

const PATH = '/dsh-notice-helper';
const noCors = (headers) => Object.keys(headers).every((key) => !key.startsWith('access-control-'));

// Raw HTTP/1.0 over TCP: node's own client only speaks 1.1, where the parser
// itself 400s on a missing Host before any handler runs. 1.0 allows the
// request to reach the plugin fence, which is what A8 must exercise.
function rawRequest10(method, path) {
  return new Promise((resolve, reject) => {
    const sock = net.connect(port, '127.0.0.1', () => {
      sock.write(`${method} ${path} HTTP/1.0\r\n\r\n`);
    });
    let data = '';
    sock.on('data', (d) => { data += d; });
    sock.on('end', () => {
      const [head, ...rest] = data.split('\r\n\r\n');
      const status = Number(head.split(' ')[1]);
      const text = rest.join('\r\n\r\n');
      let json = null;
      try { json = JSON.parse(text); } catch { json = null; }
      resolve({ status, head, text, json });
    });
    sock.on('error', reject);
    setTimeout(() => sock.end(), 500);
  });
}

async function getStatus() {
  const r = await rawRequest('GET', `${PATH}/status`, { host: HOST });
  return { r, s: r.json ?? {} };
}

// --- A1: forged Host -> 403 fence=host, recorded in /status.security ---------
{
  const r = await rawRequest('GET', `${PATH}/status`, { host: 'evil.example.com' });
  check('A1 forged host -> 403', r.status === 403, String(r.status));
  check('A1 body ok:false reason fence', r.json?.ok === false && r.json?.reason === 'untrusted-request' && r.json?.fence === 'host', r.text.slice(0, 120));
  check('A1 403 is json, no CORS header', (r.headers['content-type'] || '').includes('application/json') && noCors(r.headers), JSON.stringify(r.headers));
  const { s } = await getStatus();
  check('A1 security.rejected counted', s.security?.rejected === 1, JSON.stringify(s.security));
  check('A1 security.recent entry shape', Array.isArray(s.security?.recent) && s.security.recent.length === 1
    && s.security.recent[0].fence === 'host'
    && s.security.recent[0].host === 'evil.example.com'
    && s.security.recent[0].origin === null
    && typeof s.security.recent[0].time === 'number', JSON.stringify(s.security?.recent));
}

// --- A2: sec-fetch-site cross-site -> 403 fence=cross-site -------------------
{
  const r = await rawRequest('GET', `${PATH}/status`, { host: HOST, 'sec-fetch-site': 'cross-site' });
  check('A2 cross-site -> 403', r.status === 403 && r.json?.fence === 'cross-site', `${r.status} ${r.text.slice(0, 100)}`);
}

// --- A3: foreign Origin -> 403 fence=origin ----------------------------------
{
  const r = await rawRequest('GET', `${PATH}/status`, { host: HOST, origin: 'https://evil.example.com' });
  check('A3 foreign origin -> 403', r.status === 403 && r.json?.fence === 'origin', `${r.status} ${r.text.slice(0, 100)}`);
  const { s } = await getStatus();
  const last = s.security?.recent?.at(-1);
  check('A3 reject recorded with origin', last?.fence === 'origin' && last?.host === HOST && last?.origin === 'https://evil.example.com', JSON.stringify(last));
}

// --- A4: Origin: null -> 403 fence=origin ------------------------------------
{
  const r = await rawRequest('GET', `${PATH}/status`, { host: HOST, origin: 'null' });
  check('A4 origin null -> 403', r.status === 403 && r.json?.fence === 'origin', `${r.status} ${r.text.slice(0, 100)}`);
}

// --- A5: same-origin Origin -> passes ----------------------------------------
{
  const r = await rawRequest('GET', `${PATH}/status`, { host: HOST, origin: `http://${HOST}` });
  check('A5 same-origin origin -> 200', r.status === 200 && r.json?.ok === true, `${r.status} ${r.text.slice(0, 80)}`);
  const r2 = await rawRequest('GET', `${PATH}/status`, { host: HOST, origin: `http://${HOST}`, 'sec-fetch-site': 'same-origin' });
  check('A5 same-origin + sec-fetch-site -> 200', r2.status === 200, String(r2.status));
}

// --- A6: no Origin, no sec-fetch-site -> passes ------------------------------
{
  const r = await rawRequest('GET', `${PATH}/status`, { host: HOST });
  check('A6 bare loopback request -> 200', r.status === 200 && r.json?.ok === true, `${r.status}`);
}

// --- A7: DSH_NOTICE_TRUST_HOSTS escape hatch ---------------------------------
{
  process.env.DSH_NOTICE_TRUST_HOSTS = 'evil.example.com';
  const r = await rawRequest('GET', `${PATH}/status`, { host: 'evil.example.com' });
  check('A7 env extra host -> 200', r.status === 200 && r.json?.ok === true, `${r.status}`);
  const r2 = await rawRequest('GET', `${PATH}/status`, { host: 'evil.example.com:8443' });
  check('A7 portless extra host matches any port -> 200', r2.status === 200, String(r2.status));
  const r3 = await rawRequest('GET', `${PATH}/status`, { host: 'evil.example.com', origin: 'https://other.example.net' });
  check('A7 extra host cannot bypass origin fence -> 403', r3.status === 403 && r3.json?.fence === 'origin', `${r3.status} ${r3.text.slice(0, 100)}`);
  const r4 = await rawRequest('GET', `${PATH}/status`, { host: 'evil.example.com', 'sec-fetch-site': 'cross-site' });
  check('A7 extra host cannot bypass cross-site fence -> 403', r4.status === 403 && r4.json?.fence === 'cross-site', `${r4.status}`);
  delete process.env.DSH_NOTICE_TRUST_HOSTS;
  const r5 = await rawRequest('GET', `${PATH}/status`, { host: 'evil.example.com' });
  check('A7 env unset -> rejected again', r5.status === 403 && r5.json?.fence === 'host', `${r5.status}`);
}

// --- A8: missing Host -> rejected ---------------------------------------------
// Sent as raw HTTP/1.0 (see rawRequest10): HTTP/1.1 without Host is answered
// 400 by node's parser before the plugin ever sees it.
{
  const r = await rawRequest10('GET', `${PATH}/status`);
  check('A8 missing host -> 403', r.status === 403 && r.json?.fence === 'host', `${r.status} ${r.text.slice(0, 100)}`);
  check('A8 missing host is json, no CORS', (r.head.split('\r\n').find((l) => l.toLowerCase().startsWith('content-type')) || '').includes('application/json') && !r.head.toLowerCase().includes('access-control-'), r.head);
  const { s } = await getStatus();
  check('A8 reject recorded with host null', s.security?.recent?.at(-1)?.host === null, JSON.stringify(s.security?.recent?.at(-1)));
}

// --- A9: malformed headers never crash, never trust, never stick --------------
{
  const r1 = await rawRequest('GET', `${PATH}/status`, { host: '127.0.0.1:99999' });
  check('A9 out-of-range port -> 403 fence host', r1.status === 403 && r1.json?.fence === 'host', `${r1.status}`);
  const r2 = await rawRequest('GET', `${PATH}/status`, { host: HOST, origin: 'http://' });
  check('A9 unparseable origin -> 403 fence origin', r2.status === 403 && r2.json?.fence === 'origin', `${r2.status}`);
  const r3 = await rawRequest('GET', `${PATH}/status`, { host: HOST, origin: '::::' });
  check('A9 garbage origin -> 403 fence origin', r3.status === 403 && r3.json?.fence === 'origin', `${r3.status}`);
  const r4 = await rawRequest('GET', `${PATH}/status`, { host: HOST, origin: 'null', 'sec-fetch-site': 'weird-value' });
  check('A9 weird fetch-metadata + null origin -> 403', r4.status === 403 && r4.json?.fence === 'origin', `${r4.status}`);
  const r5 = await rawRequest('GET', `${PATH}/status`, { host: HOST });
  check('A9 same-origin still 200 after malformed batch', r5.status === 200 && r5.json?.ok === true, String(r5.status));
}

// --- A10: security ring buffer caps at 10, keeps the latest -------------------
{
  const { s: beforeRing } = await getStatus();
  const rejectedBefore = beforeRing.security?.rejected ?? 0;
  for (let i = 1; i <= 15; i += 1) {
    await rawRequest('GET', `${PATH}/status`, { host: `ring-${i}.example.com` });
  }
  const { s } = await getStatus();
  const recent = s.security?.recent ?? [];
  check('A10 rejected counts all 15', s.security?.rejected === rejectedBefore + 15, `${s.security?.rejected} vs ${rejectedBefore}+15`);
  check('A10 recent capped at 10', recent.length === 10, String(recent.length));
  check('A10 recent keeps the latest window', recent[0]?.host === 'ring-6.example.com' && recent[9]?.host === 'ring-15.example.com', JSON.stringify(recent.map((e) => e.host)));
  check('A10 recent entries well-formed', recent.every((e) => e.fence === 'host' && typeof e.time === 'number' && e.origin === null), JSON.stringify(recent[0]));
}

// --- A11: HEAD /status --------------------------------------------------------
{
  const r = await rawRequest('HEAD', `${PATH}/status`, { host: HOST });
  check('A11 HEAD same-origin -> 200', r.status === 200, String(r.status));
  const r2 = await rawRequest('HEAD', `${PATH}/status`, { host: 'evil.example.com' });
  check('A11 HEAD forged host -> 403', r2.status === 403, String(r2.status));
}

// --- A12: fence applies before routing ---------------------------------------
{
  const r = await rawRequest('GET', `${PATH}/nope`, { host: 'evil.example.com' });
  check('A12 unknown path forged host -> 403 (fence first)', r.status === 403 && r.json?.fence === 'host', `${r.status}`);
  const r2 = await rawRequest('GET', `${PATH}/nope`, { host: HOST });
  check('A12 unknown path same-origin -> 404 not-found', r2.status === 404 && r2.json?.reason === 'not-found', `${r2.status} ${r2.text.slice(0, 80)}`);
}

// --- A13: drive-by POST /event and /config are fenced -------------------------
{
  const body = JSON.stringify({ event: 'attention' });
  const r = await rawRequest('POST', `${PATH}/event`, { host: 'evil.example.com', 'content-type': 'application/json' }, body);
  check('A13 POST /event forged host -> 403', r.status === 403 && r.json?.fence === 'host', `${r.status}`);
  const r2 = await rawRequest('POST', `${PATH}/event`, { host: HOST, 'content-type': 'application/json' }, body);
  check('A13 POST /event same-origin -> handler answered', r2.status === 200 && typeof r2.json?.ok === 'boolean', `${r2.status} ${r2.text.slice(0, 80)}`);
  const { s: before } = await getStatus();
  const r3 = await rawRequest('POST', `${PATH}/config`, { host: 'evil.example.com', 'content-type': 'application/json' }, JSON.stringify({ enabled: false }));
  check('A13 POST /config forged host -> 403', r3.status === 403 && r3.json?.fence === 'host', `${r3.status}`);
  const { s: after } = await getStatus();
  check('A13 forged /config changed nothing', JSON.stringify(after.config?.enabled) === JSON.stringify(before.config?.enabled), `${JSON.stringify(before.config?.enabled)} -> ${JSON.stringify(after.config?.enabled)}`);
}

// --- A14: per-install state: a second instance starts clean -------------------
{
  const mod2 = await import(`${indexPath}?trust-reset=1`);
  const boot2 = fakeCtx();
  mod2.apply(boot2.ctx);
  const server2 = http.createServer((req, res) => {
    boot2.getRegistered().handler(req, res);
  });
  await new Promise((resolve) => server2.listen(0, '127.0.0.1', resolve));
  const port2 = server2.address().port;
  const raw2 = (method, path, headers = {}, body = null) => new Promise((resolve, reject) => {
    const req = http.request(
      { port: port2, method, path, headers, setHost: false, agent: false },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          let json = null;
          try {
            json = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          } catch {
            json = null;
          }
          resolve({ status: res.statusCode, json });
        });
      },
    );
    req.on('error', reject);
    if (body !== null) req.write(body);
    req.end();
  });
  const s2fresh = (await raw2('GET', `${PATH}/status`, { host: `127.0.0.1:${port2}` })).json;
  const { s: s1 } = await getStatus();
  const n1 = s1.security?.rejected;
  check('A14 second instance starts clean', s2fresh?.security?.rejected === 0 && s2fresh?.security?.recent?.length === 0, JSON.stringify(s2fresh?.security));
  const r2f = await raw2('GET', `${PATH}/status`, { host: 'evil.example.com' });
  const s2after = (await raw2('GET', `${PATH}/status`, { host: `127.0.0.1:${port2}` })).json;
  const { s: s1after } = await getStatus();
  check('A14 reject on instance 2 counts only there', r2f.status === 403 && s2after?.security?.rejected === 1 && s1after?.security?.rejected === n1, `${r2f.status} ${s2after?.security?.rejected}/${s1after?.security?.rejected}`);
  server2.close();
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
server.close();
rmSync(CONFIG_ROOT, { recursive: true, force: true });
