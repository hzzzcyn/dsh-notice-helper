// 0.12.0 route-layer bootstrap wiring: the real lib/index.js install() against
// a fake cordis ctx and a fully mocked network (never touches the real
// ~/.dsh/electron — USERPROFILE is redirected into a scratch dir first).
//
// What this proves beyond the unit-level bootstrap-sim:
//   1. install() with no electron.exe auto-starts the download and /status
//      reports it (state/target), while the notification chain stays responsive.
//   2. card.show() during an in-flight bootstrap answers exactly like today
//      ({ spawned:false, reason:'no-electron' }) — no waiting, no blocking —
//      and the retrig merges into the single flight (attempt stays 1).
//   3. POST /config { card.bootstrapDownload } drives the switch off/on; with
//      the exe already present, enabling reuses it (zero new downloads).
//   4. POST /config { bootstrapRetry:true } is the manual「立即下载/重试」path:
//      it downloads when the exe is missing and bypasses a disabled switch.
//   5. /status and /config response shapes keep every existing key and only
//      ADD the bootstrap diagnostic.
import http from 'node:http';
import { mkdtempSync, rmSync, statSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';

const LOG_PATH = fileURLToPath(new URL('./bootstrap-wiring-sim.log', import.meta.url));

// --- environment BEFORE importing lib/index.js (router-sim.mjs order) --------
const ROOT = mkdtempSync(join(os.tmpdir(), 'dsh-notice-helper-bootstrap-wiring-'));
process.env.APPDATA = ROOT; // config store lands in scratch
process.env.DSH_HOME = join(ROOT, 'dsh-home'); // landing must IGNORE this
delete process.env.DSH_NOTICE_ELECTRON; // kill candidate #1: we want no-electron
// candidate #2/#3 live under <home>\.dsh\electron and <resources>; redirect the
// homedir so neither can accidentally hit the real machine.
process.env.USERPROFILE = join(ROOT, 'home-fake');
process.env.HOME = process.env.USERPROFILE;
const LANDING = join(process.env.USERPROFILE, '.dsh', 'electron');
const EXE_PATH = join(LANDING, 'electron.exe');

const results = [];
function check(name, condition, detail) {
  results.push({ name, ok: Boolean(condition), detail: detail == null ? '' : String(detail) });
}

// --- fake network: deterministic, with a gate to park the zip download -------
// The pipeline hands the zip to the REAL tar.exe, so the fixture must be a
// genuine zip archive: build one on the fly with tar -a (single member dir
// holding a fake electron.exe, same layout as the official artifact).
import { mkdirSync, writeFileSync, readFileSync, appendFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
function buildZipFixture() {
  // The official electron win32-x64 zip is FLAT: electron.exe sits at the
  // archive root (verified against the real npmmirror artifact). Fixture
  // mirrors that so real tar.exe extraction lands it where the pipeline looks.
  const stage = mkdtempSync(join(os.tmpdir(), 'dsh-notice-helper-zipfix-'));
  writeFileSync(join(stage, 'electron.exe'), Buffer.from('mz-fake-electron-exe-for-wiring-sim', 'utf8'));
  const zipPath = join(stage, 'fixture.zip');
  execFileSync('tar.exe', ['-a', '-cf', zipPath, 'electron.exe'], { cwd: stage, stdio: 'ignore' });
  const zip = readFileSync(zipPath);
  rmSync(stage, { recursive: true, force: true });
  return zip;
}
const ZIP_BODY = buildZipFixture();
const SHA = createHash('sha256').update(ZIP_BODY).digest('hex');
const SHASUMS = `${SHA}  electron-v43.3.0-win32-x64.zip\n`;
const calls = { shasums: 0, zip: 0 };
let zipGate = null; // when set, the FIRST zip fetch parks until opened
function makeGate() {
  let openIt = null;
  const promise = new Promise((resolve) => { openIt = resolve; });
  return { promise, open: () => openIt() };
}
function textResponse(text) {
  return {
    status: 200,
    headers: { get: () => null },
    body: (async function* () { yield Buffer.from(text, 'utf8'); })(),
  };
}
const fetchImpl = async (url) => {
  const s = String(url);
  if (s.endsWith('SHASUMS256.txt')) {
    calls.shasums += 1;
    return textResponse(SHASUMS);
  }
  calls.zip += 1;
  if (zipGate) {
    const gate = zipGate;
    zipGate = null; // only the first fetch parks
    await gate.promise;
  }
  return {
    status: 200,
    headers: { get: (name) => (String(name).toLowerCase() === 'content-length' ? String(ZIP_BODY.length) : null) },
    body: (async function* () { yield ZIP_BODY; })(),
  };
};

// --- import the real plugin AFTER the env is staged --------------------------
const mod = await import('../../packages/dsh-notice-helper/lib/index.js');
// Real fetch is gone from the pipeline only via injection — but install()
// creates the bootstrap controller internally, so the wiring sim must let
// lib/index.js build it with the global fetch. Intercept it here.
const realFetch = globalThis.fetch;
globalThis.fetch = fetchImpl;

async function waitFor(fn, timeoutMs = 4000, stepMs = 10) {
  const start = Date.now();
  for (;;) {
    let v = null;
    try { v = await fn(); } catch { /* keep polling */ }
    if (v) return v;
    if (Date.now() - start > timeoutMs) return null;
    await new Promise((resolve) => setTimeout(resolve, stepMs));
  }
}

function makeCtx(logs) {
  let registered = null;
  const disposers = [];
  const ctx = {
    logger: {
      info: (line) => logs.push(line),
      warn: (line) => logs.push(line),
    },
    on() { return () => {}; },
    webServer: {
      register(options) {
        registered = options;
        return () => { registered = null; };
      },
      getOrigin: () => 'http://127.0.0.1:60000',
    },
    effect(fn) {
      const disposer = fn();
      disposers.push(typeof disposer === 'function' ? disposer : null);
      return () => {
        if (typeof disposer === 'function') disposer();
      };
    },
  };
  return {
    ctx,
    getRegistered: () => registered,
    disposeAll() {
      for (const d of disposers.reverse()) {
        try { if (d) d(); } catch { /* cleanup best effort */ }
      }
    },
  };
}

async function listen(registered) {
  const server = http.createServer((req, res) => { registered.handler(req, res); });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}/dsh-notice-helper`;
  async function call(method, path, { body, headers } = {}) {
    const response = await realFetch(`${base}${path}`, { method, body, headers });
    const text = await response.text();
    let json = null;
    try { json = JSON.parse(text); } catch { json = null; }
    return { status: response.status, json, text };
  }
  return { server, call, base };
}

// ============================================================================
// Instance 1: fresh machine, no electron.exe anywhere -> auto bootstrap
// ============================================================================
const logs1 = [];
const inst1 = makeCtx(logs1);
const gate1 = makeGate(); // park the very first zip download mid-flight
zipGate = gate1;
mod.apply(inst1.ctx);
const registered1 = inst1.getRegistered();
check('wiring: route registered', registered1 !== null && registered1.path === '/dsh-notice-helper', JSON.stringify(registered1 && { kind: registered1.kind, path: registered1.path }));
const srv1 = await listen(registered1);

const statusDuringDownload = await waitFor(async () => {
  const r = await srv1.call('GET', '/status');
  const bs = r.json?.card?.bootstrap;
  return bs && (bs.state === 'downloading' || bs.state === 'checking') ? r.json : null;
});
{
  const bs = statusDuringDownload?.card?.bootstrap ?? null;
  check('1 install: auto bootstrap started without any event', bs !== null, JSON.stringify(statusDuringDownload?.card?.bootstrap ?? null));
  check('1 install: state is downloading (zip parked mid-flight)', bs?.state === 'downloading', String(bs?.state));
  check('1 install: target is <home>\\.dsh\\electron\\electron.exe', bs?.target === EXE_PATH, String(bs?.target));
  check('1 install: attempt is 1', bs?.attempt === 1, String(bs?.attempt));
  check('1 install: exe not landed yet', existsSync(EXE_PATH) === false, EXE_PATH);
  check('1 install: DSH_HOME ignored for landing', !String(bs?.target ?? '').includes('dsh-home'), String(bs?.target));
}

// --- card.show() during bootstrap: same behaviour as today, non-blocking -----
{
  const t0 = Date.now();
  const r = await srv1.call('POST', '/event', {
    body: JSON.stringify({ event: 'attention', count: 1, title: 't', kind: 'approval', body: 'b' }),
    headers: { 'content-type': 'application/json' },
  });
  const elapsed = Date.now() - t0;
  check('2 event during bootstrap: HTTP 200', r.status === 200, String(r.status));
  check('2 event during bootstrap: card.spawned false', r.json?.card?.spawned === false, JSON.stringify(r.json?.card));
  check('2 event during bootstrap: reason stays no-electron', r.json?.card?.reason === 'no-electron', String(r.json?.card?.reason));
  check('2 event during bootstrap: response did not wait for the download (<2s, gate still parked)', elapsed < 2000, `${elapsed}ms`);
  const bs = (await srv1.call('GET', '/status')).json?.card?.bootstrap;
  check('2 event during bootstrap: single-flight kept (attempt still 1)', bs?.attempt === 1, String(bs?.attempt));
  check('2 event during bootstrap: run still in flight (running true)', bs?.running === true, JSON.stringify(bs));
  check('2 event during bootstrap: no second zip fetch (gate still parked)', calls.zip === 1, String(calls.zip));
}

// --- release the gate -> ready ----------------------------------------------
// The parked fetch awaits gate1's promise; opening it lets the download finish.
gate1.open();
const statusReady = await waitFor(async () => {
  const r = await srv1.call('GET', '/status');
  return r.json?.card?.bootstrap?.state === 'ready' ? r.json : null;
});
{
  const bs = statusReady?.card?.bootstrap ?? {};
  const exeStat = existsSync(EXE_PATH) ? statSync(EXE_PATH) : null;
  check('3 ready: state ready', bs.state === 'ready', JSON.stringify(bs));
  check('3 ready: exe landed non-empty', exeStat !== null && exeStat.size > 0, String(exeStat?.size));
  check('3 ready: attempt still 1 (event retrigger merged)', bs.attempt === 1, String(bs.attempt));
  check('3 ready: lastResult.url is the npmmirror zip', bs.lastResult?.url === 'https://npmmirror.com/mirrors/electron/v43.3.0/electron-v43.3.0-win32-x64.zip', String(bs.lastResult?.url));
  check('3 ready: lastResult.sha256 matches zip body', bs.lastResult?.sha256 === SHA, String(bs.lastResult?.sha256));
  check('3 ready: lastResult.bytes matches zip body', bs.lastResult?.bytes === ZIP_BODY.length, String(bs.lastResult?.bytes));
  check('3 ready: work dir cleaned (zip not kept)', existsSync(join(LANDING, '.bootstrap-tmp')) === false, join(LANDING, '.bootstrap-tmp'));
  check('3 ready: error null', bs.error === null, String(bs.error));
}

// ============================================================================
// Instance 2: config switch + manual retry through POST /config
// ============================================================================
const logs2 = [];
const inst2 = makeCtx(logs2);
mod.apply(inst2.ctx);
const registered2 = inst2.getRegistered();
const srv2 = await listen(registered2);
{
  // exe now exists (landed by instance 1) -> install-time auto = reuse
  const s = (await srv2.call('GET', '/status')).json;
  check('4 reuse at install: state ready without a download', s?.card?.bootstrap?.state === 'ready' && calls.zip === 1, JSON.stringify({ state: s?.card?.bootstrap?.state, zip: calls.zip }));
}
{
  const off = await srv2.call('POST', '/config', { body: JSON.stringify({ card: { bootstrapDownload: false } }), headers: { 'content-type': 'application/json' } });
  check('4 switch: POST off ok', off.json?.ok === true, JSON.stringify(off.json));
  check('4 switch: changed includes card.bootstrapDownload', Array.isArray(off.json?.changed) && off.json.changed.includes('card.bootstrapDownload'), JSON.stringify(off.json?.changed));
  check('4 switch: response carries bootstrap snapshot', typeof off.json?.bootstrap?.state === 'string', JSON.stringify(off.json?.bootstrap));
  const s = (await srv2.call('GET', '/status')).json;
  check('4 switch: state disabled', s?.card?.bootstrap?.state === 'disabled', String(s?.card?.bootstrap?.state));
  // persistence lives on the config file, readable via GET /config
  const cfgOff = (await srv2.call('GET', '/config')).json;
  check('4 switch: config persisted off', cfgOff?.config?.card?.bootstrapDownload === false, JSON.stringify(cfgOff?.config?.card));

  const on = await srv2.call('POST', '/config', { body: JSON.stringify({ card: { bootstrapDownload: true } }), headers: { 'content-type': 'application/json' } });
  const s2 = (await srv2.call('GET', '/status')).json;
  check('4 switch: POST on ok', on.json?.ok === true, JSON.stringify(on.json));
  check('4 switch: enabling with exe present reuses it (ready, no download)', s2?.card?.bootstrap?.state === 'ready' && calls.zip === 1, JSON.stringify({ state: s2?.card?.bootstrap?.state, zip: calls.zip }));
}
{
  // manual retry with the exe removed -> real download through the route
  rmSync(EXE_PATH, { force: true });
  const retry = await srv2.call('POST', '/config', { body: JSON.stringify({ bootstrapRetry: true }), headers: { 'content-type': 'application/json' } });
  check('5 retry: POST ok', retry.json?.ok === true, JSON.stringify(retry.json));
  check('5 retry: flag not persisted (changed empty)', Array.isArray(retry.json?.changed) && retry.json.changed.length === 0, JSON.stringify(retry.json?.changed));
  const s = await waitFor(async () => {
    const r = await srv2.call('GET', '/status');
    return r.json?.card?.bootstrap?.state === 'ready' ? r.json : null;
  });
  check('5 retry: manual download ran to ready', s?.card?.bootstrap?.state === 'ready', JSON.stringify(s?.card?.bootstrap));
  check('5 retry: zip fetched exactly once more', calls.zip === 2, String(calls.zip));
  check('5 retry: exe landed again', existsSync(EXE_PATH) === true, EXE_PATH);
}
{
  // manual retry bypasses a disabled switch (the「立即下载」button semantics)
  await srv2.call('POST', '/config', { body: JSON.stringify({ card: { bootstrapDownload: false } }), headers: { 'content-type': 'application/json' } });
  rmSync(EXE_PATH, { force: true });
  const retry = await srv2.call('POST', '/config', { body: JSON.stringify({ bootstrapRetry: true }), headers: { 'content-type': 'application/json' } });
  const s = await waitFor(async () => {
    const r = await srv2.call('GET', '/status');
    return r.json?.card?.bootstrap?.state === 'ready' ? r.json : null;
  });
  check('5 retry: bypasses disabled switch to ready', s?.card?.bootstrap?.state === 'ready', JSON.stringify(s?.card?.bootstrap));
  check('5 retry: downloaded once more (zip=3)', calls.zip === 3, String(calls.zip));
  const s2 = (await srv2.call('GET', '/status')).json;
  const cfgAfter = (await srv2.call('GET', '/config')).json;
  check('5 retry: switch stays off after manual run', s2?.card?.bootstrap?.state === 'ready' && cfgAfter?.config?.card?.bootstrapDownload === false, JSON.stringify({ state: s2?.card?.bootstrap?.state, cfg: cfgAfter?.config?.card?.bootstrapDownload }));
}
{
  // shape stability: existing keys untouched, bootstrap purely additive
  const s = (await srv2.call('GET', '/status')).json;
  check('6 status: card keeps its six documented keys', ['available', 'electronPath', 'electronError', 'lastCard', 'lastClick', 'lastError'].every((k) => k in (s?.card ?? {})), JSON.stringify(Object.keys(s?.card ?? {})));
  check('6 status: card.bootstrap has every published key', ['state', 'attempt', 'error', 'startedAt', 'finishedAt', 'source', 'progressPct', 'target', 'lastResult', 'running'].every((k) => k in (s?.card?.bootstrap ?? {})), JSON.stringify(Object.keys(s?.card?.bootstrap ?? {})));
  check('6 status: security section untouched', s?.security && typeof s.security.rejected === 'number' && Array.isArray(s.security.recent), JSON.stringify(s?.security && { rejected: s.security.rejected }));
  const cfg = await srv2.call('GET', '/config');
  check('6 config: GET /config carries bootstrap snapshot', typeof cfg.json?.bootstrap?.state === 'string', String(cfg.json?.bootstrap?.state));
  check('6 config: GET /config keeps config/catalog/custom/probe keys', ['config', 'catalog', 'custom', 'configPath', 'configDir', 'probe'].every((k) => k in (cfg.json ?? {})), JSON.stringify(Object.keys(cfg.json ?? {})));
}
{
  // dispose both instances: no error logs from the bootstrap disposer
  for (const logs of [logs1, logs2]) {
    check('7 dispose: no bootstrap dispose error', !logs.some((l) => String(l).includes('bootstrap dispose')), JSON.stringify(logs.filter((l) => String(l).includes('bootstrap'))));
  }
}

// --- cleanup -----------------------------------------------------------------
globalThis.fetch = realFetch;
inst1.disposeAll();
inst2.disposeAll();
srv1.server.close();
srv2.server.close();
await new Promise((resolve) => setImmediate(resolve));
rmSync(ROOT, { recursive: true, force: true });

// --- report ------------------------------------------------------------------
let pass = 0;
const lines = [];
for (const r of results) {
  const line = `${r.ok ? 'PASS' : 'FAIL'}  ${r.name}  [${r.detail}]`;
  lines.push(line);
  if (r.ok) pass += 1;
  else process.exitCode = 1;
}
lines.push(`${pass}/${results.length} checks passed`);
appendFileSync(LOG_PATH, `${new Date().toISOString()} bootstrap-wiring-sim\n${lines.join('\n')}\n`);
console.log(lines.join('\n'));
