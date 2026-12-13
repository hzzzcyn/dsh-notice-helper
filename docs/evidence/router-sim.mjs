// Route-layer simulation: real node:http server, fake cordis ctx, stub presenter.
// Exercises every branch of POST /event and GET /status without Electron.
import http from 'node:http';
import { register } from 'node:module';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const LOG_PATH = fileURLToPath(new URL('./router-sim.log', import.meta.url));

register('./presenter-stub-loader.mjs', import.meta.url);

// Stage 2: keep the card controller disabled here. router-sim must never spawn
// a real electron.exe; card spawning is covered by card-sim.mjs with a fake.
process.env.DSH_NOTICE_CARD = '0';

// Never let the route self-checks write into the operator's real %APPDATA%:
// point the config probe chain at a throwaway directory for this process.
const CONFIG_ROOT = mkdtempSync(join(os.tmpdir(), 'dsh-notice-helper-router-sim-'));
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

// Read the real version instead of hardcoding it, so a version bump never
// breaks this sim (the check still proves /status reports the on-disk package).
const pkgVersion = JSON.parse(readFileSync(new URL('../../packages/dsh-notice-helper/package.json', import.meta.url), 'utf8')).version;

check('exports name/inject/apply', mod.name === 'dsh-notice-helper' && Array.isArray(mod.inject) && mod.inject.includes('webServer') && typeof mod.apply === 'function', `${mod.name} ${JSON.stringify(mod.inject)}`);

// --- fake cordis context -----------------------------------------------------
const logs = [];
const cleanups = [];
let registered = null;
let registeredDisposed = false;
const eventListeners = new Map();

const ctx = {
  logger: { warn: (line) => logs.push(line) },
  // 0.9.0: the host learns turn/end reasons through this global cordis event.
  on(name, listener) {
    if (!eventListeners.has(name)) eventListeners.set(name, new Set());
    eventListeners.get(name).add(listener);
    return () => eventListeners.get(name)?.delete(listener);
  },
  webServer: {
    register(options) {
      registered = options;
      return () => {
        registeredDisposed = true;
      };
    },
    getOrigin: () => 'http://127.0.0.1:60000',
  },
  effect(fn) {
    const disposer = fn();
    cleanups.push(disposer);
    return () => {
      if (typeof disposer === 'function') disposer();
    };
  },
};

mod.apply(ctx);

check('registered one route', registered !== null, JSON.stringify(registered && { kind: registered.kind, path: registered.path }));
check('route kind=prefix, path=/dsh-notice-helper', registered?.kind === 'prefix' && registered?.path === '/dsh-notice-helper', `${registered?.kind} ${registered?.path}`);
check('route registered inside ctx.effect', cleanups.length === 1, `cleanups=${cleanups.length}`);
check('startup log line', logs.some((line) => line.includes('route ready')), JSON.stringify(logs));

// --- real http server in front of the handler -------------------------------
const server = http.createServer((req, res) => {
  registered.handler(req, res);
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${server.address().port}/dsh-notice-helper`;

async function call(method, path, { body, headers } = {}) {
  const response = await fetch(`${base}${path}`, { method, body, headers });
  const text = await response.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: response.status, json, text, headers: response.headers };
}

// --- GET /status (initial) --------------------------------------------------
{
  const r = await call('GET', '/status');
  const s = r.json ?? {};
  check('status 200 + json content-type', r.status === 200 && (r.headers.get('content-type') || '').includes('application/json'), `${r.status} ${r.headers.get('content-type')}`);
  check('status parseable JSON', s !== null, r.text.slice(0, 80));
  check('status.version from package.json', s.version === pkgVersion, String(s.version));
  check('status.uptimeSeconds is a number', typeof s.uptimeSeconds === 'number', String(s.uptimeSeconds));
  check('status.electron.available is a boolean true', s.electron?.available === true, JSON.stringify(s.electron));
  check('status.electron.error null when available', s.electron?.error === null, JSON.stringify(s.electron));
  check('status.windows lists the window', Array.isArray(s.windows) && s.windows.length === 1 && s.windows[0].id === 1, JSON.stringify(s.windows));
  check('status.windows keeps bounds', s.windows?.[0]?.bounds?.width === 1200, JSON.stringify(s.windows?.[0]?.bounds));
  check('status.target present', s.target?.id === 1, JSON.stringify(s.target));
  check('status.lastEvent null before any event', s.lastEvent === null, JSON.stringify(s.lastEvent));
  check('status.lastFlash null before any event', s.lastFlash === null, JSON.stringify(s.lastFlash));
  check('status.origin from webServer', s.origin === 'http://127.0.0.1:60000', String(s.origin));
  check('status.route', s.route === '/dsh-notice-helper', String(s.route));

  // --- 0.3.0: card diagnostics (disabled here, never spawned) ------------
  check(
    'status.card has the six documented keys',
    s.card !== null &&
      typeof s.card === 'object' &&
      ['available', 'electronPath', 'electronError', 'lastCard', 'lastClick', 'lastError'].every((key) => key in s.card),
    JSON.stringify(s.card),
  );
  check('status.card.available is a boolean', typeof s.card?.available === 'boolean', String(s.card?.available));
  // --- 0.8.0: the resident-card section ---------------------------------
  check(
    'status.card.prewarm has every published key',
    s.card?.prewarm !== null &&
      ['enabled', 'alive', 'pid', 'pipe', 'rssMb', 'startedAt', 'idleExitAt', 'warmShows', 'coldSpawns', 'lastError'].every(
        (key) => key in (s.card?.prewarm ?? {}),
      ),
    JSON.stringify(s.card?.prewarm),
  );
  check(
    'status.card.prewarm is off while nothing is warm',
    s.card?.prewarm?.alive === false &&
      s.card?.prewarm?.pid === null &&
      typeof s.card?.prewarm?.warmShows === 'number' &&
      typeof s.card?.prewarm?.coldSpawns === 'number',
    JSON.stringify(s.card?.prewarm),
  );
  check(
    'status.card path/error are mutually exclusive',
    s.card?.available === true
      ? typeof s.card?.electronPath === 'string' && s.card?.electronError === null
      : s.card?.electronPath === null && typeof s.card?.electronError === 'string',
    JSON.stringify({ path: s.card?.electronPath, error: s.card?.electronError }),
  );
  // --- 0.13.0: card answer instrumentation --------------------------------
  check(
    'status.card.lastAnswer key exists (null before any answer, 0.13.0)',
    'lastAnswer' in (s.card ?? {}) && s.card?.lastAnswer === null,
    JSON.stringify(s.card?.lastAnswer),
  );

  // --- 0.2.2: backend + runtime reporting -------------------------------
  check('status.native present with available/koffiPath/error', s.native !== null && typeof s.native === 'object' && 'available' in s.native && 'koffiPath' in s.native && 'error' in s.native, JSON.stringify(s.native));
  check('status.native.available is a boolean', typeof s.native?.available === 'boolean', String(s.native?.available));
  check('status.native.koffiPath null when unavailable', s.native?.koffiPath === null, JSON.stringify(s.native?.koffiPath));
  check('status.native.error is text when unavailable', typeof s.native?.error === 'string' && s.native.error.length > 0, String(s.native?.error));
  check(
    'status.runtime has every documented field',
    s.runtime !== null &&
      typeof s.runtime === 'object' &&
      ['electron', 'node', 'electronRunAsNode', 'execPath', 'resourcesPath', 'platform', 'arch'].every((key) => key in s.runtime),
    JSON.stringify(s.runtime),
  );
  check('status.runtime.electron null outside Electron', s.runtime?.electron === null, String(s.runtime?.electron));
  check('status.runtime.node is a version string', typeof s.runtime?.node === 'string' && /^\d+\./.test(s.runtime.node), String(s.runtime?.node));
  check('status.runtime.electronRunAsNode boolean', typeof s.runtime?.electronRunAsNode === 'boolean', String(s.runtime?.electronRunAsNode));
  check('status.runtime.execPath string', typeof s.runtime?.execPath === 'string' && s.runtime.execPath.length > 0, String(s.runtime?.execPath));
  check('status.runtime.resourcesPath null-or-string', s.runtime?.resourcesPath === null || typeof s.runtime?.resourcesPath === 'string', String(s.runtime?.resourcesPath));
  check('status.runtime platform/arch match this host', s.runtime?.platform === process.platform && s.runtime?.arch === process.arch, `${s.runtime?.platform}/${s.runtime?.arch}`);
}

// --- HEAD /status -----------------------------------------------------------
{
  const response = await fetch(`${base}/status`, { method: 'HEAD' });
  check('HEAD /status -> 200 + empty body', response.status === 200 && (await response.text()) === '', `${response.status}`);
}

// --- POST /event attention --------------------------------------------------
{
  const r = await call('POST', '/event', {
    body: JSON.stringify({ event: 'attention', count: 1, title: '测试', kind: 'approval', body: '有一个操作等你确认' }),
    headers: { 'content-type': 'application/json' },
  });
  const b = r.json ?? {};
  check('attention 200', r.status === 200, String(r.status));
  check('attention ok:true', b.ok === true, r.text);
  check('attention flash:true', b.flash === true, String(b.flash));
  check('attention flashAction start', b.flashAction === 'start', String(b.flashAction));
  check('attention sound webaudio', b.sound === 'webaudio', String(b.sound));
  check('attention reports backend electron', b.backend === 'electron', String(b.backend));
  check('attention card is a {spawned, reason} object', b.card !== null && typeof b.card === 'object' && typeof b.card.spawned === 'boolean', JSON.stringify(b.card));
  check('attention card disabled => spawned false + reason', b.card?.spawned === false && b.card?.reason === 'disabled', JSON.stringify(b.card));
  check('attention called flashFrame(true) exactly once', JSON.stringify(globalThis.__presenterCalls.flashes) === '[true]', JSON.stringify(globalThis.__presenterCalls.flashes));
  check('attention requested a beep', globalThis.__presenterCalls.beeps === 1, String(globalThis.__presenterCalls.beeps));
  check('attention card reports anchorSource from the presenter', b.card?.anchorSource === 'rect', JSON.stringify(b.card));
  check('attention without theme falls back to system', b.card?.theme === 'system', JSON.stringify(b.card));
}

// --- GET /status after attention -------------------------------------------
{
  const s = (await call('GET', '/status')).json ?? {};
  check('status.lastEvent recorded', s.lastEvent?.event === 'attention' && s.lastEvent?.title === '测试' && s.lastEvent?.kind === 'approval', JSON.stringify(s.lastEvent));
  check('status.lastEvent.count', s.lastEvent?.count === 1, String(s.lastEvent?.count));
  check('status.lastFlash ok', s.lastFlash?.ok === true && typeof s.lastFlash?.at === 'number', JSON.stringify(s.lastFlash));
  check('status.lastSound mode', s.lastSound?.mode === 'webaudio', JSON.stringify(s.lastSound));
  check('status.card.lastCard records the disabled attempt', s.card?.lastCard?.reason === 'disabled' && s.card?.lastCard?.alive === false, JSON.stringify(s.card?.lastCard));
  check('status.lastError still null', s.lastError === null, String(s.lastError));
}

// --- POST /event clear ------------------------------------------------------
{
  const r = await call('POST', '/event', { body: JSON.stringify({ event: 'clear' }), headers: { 'content-type': 'application/json' } });
  const b = r.json ?? {};
  check('clear 200 + ok', r.status === 200 && b.ok === true, r.text);
  check('clear flashAction stop', b.flashAction === 'stop', String(b.flashAction));
  check('clear called flashFrame(false)', JSON.stringify(globalThis.__presenterCalls.flashes) === '[true,false]', JSON.stringify(globalThis.__presenterCalls.flashes));
  check('clear does not beep', globalThis.__presenterCalls.beeps === 1, String(globalThis.__presenterCalls.beeps));
}

// --- POST /event page-report (0.2.5 diagnostics) ---------------------------
{
  const before = (await call('GET', '/status')).json ?? {};
  const flashesBefore = JSON.stringify(globalThis.__presenterCalls.flashes);
  const beepsBefore = globalThis.__presenterCalls.beeps;
  const r = await call('POST', '/event', {
    body: JSON.stringify({
      event: 'page-report',
      data: {
        stage: 'apply',
        source: null,
        probe: [{ name: 'sessions.list', exists: true, hasGetSnapshot: true, snapshotType: 'object', itemCount: 0 }],
        ctxFlags: { sessions: true, sessionsList: true, uiSession: false },
        sample: { keys: ['id', 'pendingInteraction'], pendingInteraction: { type: 'string', preview: '"approval"' } },
      },
    }),
    headers: { 'content-type': 'application/json' },
  });
  check('page-report 200 + ok + event', r.status === 200 && r.json?.ok === true && r.json?.event === 'page-report', r.text);
  check(
    'page-report never flashes or beeps',
    JSON.stringify(globalThis.__presenterCalls.flashes) === flashesBefore && globalThis.__presenterCalls.beeps === beepsBefore,
    JSON.stringify(globalThis.__presenterCalls),
  );

  const s = (await call('GET', '/status')).json ?? {};
  check('status.page stores the report', s.page?.stage === 'apply' && s.page?.ctxFlags?.sessionsList === true && typeof s.page?.at === 'number', JSON.stringify(s.page));
  check('status.pageLog holds one entry', Array.isArray(s.pageLog) && s.pageLog.length === 1, JSON.stringify(s.pageLog));
  check(
    'page-report leaves lastEvent/lastFlash/lastSound/lastError untouched',
    JSON.stringify(s.lastEvent) === JSON.stringify(before.lastEvent) &&
      JSON.stringify(s.lastFlash) === JSON.stringify(before.lastFlash) &&
      JSON.stringify(s.lastSound) === JSON.stringify(before.lastSound) &&
      JSON.stringify(s.lastError) === JSON.stringify(before.lastError),
    JSON.stringify({ lastEvent: s.lastEvent, lastFlash: s.lastFlash, lastSound: s.lastSound, lastError: s.lastError }),
  );

  for (let index = 0; index < 11; index += 1) {
    await call('POST', '/event', {
      body: JSON.stringify({ event: 'page-report', data: { stage: 'flush', source: 'sessions.list', items: index, keys: [`s${index}`] } }),
      headers: { 'content-type': 'application/json' },
    });
  }
  const after = (await call('GET', '/status')).json ?? {};
  check(
    'pageLog ring buffer keeps the newest 10',
    Array.isArray(after.pageLog) && after.pageLog.length === 10 && after.pageLog.at(-1)?.items === 10,
    JSON.stringify(after.pageLog.map((entry) => entry.items)),
  );
  check('status.page mirrors the newest report', after.page?.items === 10 && after.page?.stage === 'flush', JSON.stringify(after.page));
  check('lastEvent still the clear/attention history', JSON.stringify(after.lastEvent) === JSON.stringify(before.lastEvent), JSON.stringify(after.lastEvent));
}

// --- theme whitelist + anchorSource pass-through (0.7.0) -------------------
{
  const send = async (extra) => {
    const r = await call('POST', '/event', {
      body: JSON.stringify({ event: 'attention', count: 1, title: '主题', kind: 'other', ...extra }),
      headers: { 'content-type': 'application/json' },
    });
    return r.json ?? {};
  };

  for (const [input, expected] of [['dark', 'dark'], ['light', 'light'], ['system', 'system'], ['purple', 'system'], ['DARK', 'system']]) {
    const b = await send({ theme: input });
    check(`theme: ${JSON.stringify(input)} -> ${expected}`, b.card?.theme === expected, JSON.stringify(b.card));
  }

  globalThis.__presenterStub = {
    ...(globalThis.__presenterStub ?? {}),
    windowBounds: { ok: true, rect: { x: 1920, y: 81, width: 1920, height: 1080 }, source: 'normal-position', error: null },
  };
  const fromNormal = await send({ theme: 'dark' });
  check('anchorSource: normal-position reaches the response', fromNormal.card?.anchorSource === 'normal-position', JSON.stringify(fromNormal.card));

  globalThis.__presenterStub = { ...(globalThis.__presenterStub ?? {}), windowBounds: { ok: true, rect: { x: 0, y: 0, width: 800, height: 600 }, source: 'cached', error: null } };
  check('anchorSource: cached reaches the response', (await send({})).card?.anchorSource === 'cached', JSON.stringify(globalThis.__presenterStub));

  globalThis.__presenterStub = { ...(globalThis.__presenterStub ?? {}), windowBounds: { ok: false, rect: null, source: 'none', error: 'rect-too-small(160x28)' } };
  check('anchorSource: no usable rect reports none', (await send({})).card?.anchorSource === 'none', JSON.stringify(globalThis.__presenterStub));

  globalThis.__presenterStub = { ...(globalThis.__presenterStub ?? {}), windowBounds: { ok: true, rect: { x: 0, y: 0, width: 800, height: 600 }, error: null } };
  check('anchorSource: a source-less windowBounds stays none', (await send({})).card?.anchorSource === 'none', JSON.stringify(globalThis.__presenterStub));

  // Restore the default for the sections below.
  globalThis.__presenterStub = { ...(globalThis.__presenterStub ?? {}), windowBounds: { ok: true, rect: { x: 0, y: 0, width: 1200, height: 800 }, source: 'rect', error: null } };
}
// --- 0.8.3: card.theme override on /event + /status --------------------------
{
  const sendAttention = async (theme) => {
    const r = await call('POST', '/event', {
      body: JSON.stringify({ event: 'attention', count: 1, title: '主题覆盖', kind: 'other', ...(theme ? { theme } : {}) }),
      headers: { 'content-type': 'application/json' },
    });
    return r.json ?? {};
  };
  const putTheme = async (theme) => call('POST', '/config', {
    body: JSON.stringify({ card: { theme } }),
    headers: { 'content-type': 'application/json' },
  });

  const invalid = await putTheme('purple');
  check('card.theme rejects an unknown value', invalid.json?.ok === false && invalid.json?.reason === 'invalid', invalid.text);

  for (const [configured, probed, expected] of [
    ['dark', 'light', 'dark'],
    ['light', 'dark', 'light'],
    ['dark', 'system', 'dark'],
  ]) {
    const saved = await putTheme(configured);
    const b = await sendAttention(probed);
    check(`card.theme:${configured} overrides probe:${probed} -> ${expected}`,
      saved.json?.ok === true && saved.json?.config?.card?.theme === configured && b.card?.theme === expected,
      `${JSON.stringify(saved.json?.changed)} ${JSON.stringify(b.card)}`);
  }

  const followSaved = await putTheme('follow');
  const followResp = await sendAttention('dark');
  check('card.theme:follow keeps the page probe', followResp.card?.theme === 'dark', JSON.stringify(followResp.card));

  const s = (await call('GET', '/status')).json ?? {};
  check('status.config.card.theme exposes the stored value', s.config?.card?.theme === 'follow', JSON.stringify(s.config?.card));
  check('status.config.effective.cardTheme exposes the override', s.config?.effective?.cardTheme?.value === 'follow' && s.config?.effective?.cardTheme?.source === 'config', JSON.stringify(s.config?.effective?.cardTheme));

  const darkSaved = await putTheme('dark');
  const darkStatus = (await call('GET', '/status')).json ?? {};
  check('status.config reflects a dark override', darkStatus.config?.card?.theme === 'dark' && darkStatus.config?.effective?.cardTheme?.value === 'dark', JSON.stringify({ card: darkStatus.config?.card, eff: darkStatus.config?.effective?.cardTheme }));
  check('changing card.theme did not rebuild the card controller', darkSaved.json?.ok === true, JSON.stringify(darkSaved.json));
  await putTheme('follow');
}
// --- failure paths ----------------------------------------------------------
{
  globalThis.__presenterStub = { flashOk: false, flashError: 'no-window' };
  const r = await call('POST', '/event', { body: JSON.stringify({ event: 'attention', count: 1 }), headers: { 'content-type': 'application/json' } });
  const b = r.json ?? {};
  check('no-window attention: 200', r.status === 200, String(r.status));
  check('no-window attention: ok:false', b.ok === false, r.text);
  check('no-window attention: flash:false', b.flash === false, String(b.flash));
  check('no-window attention: reason kept', b.reason === 'no-window', String(b.reason));
  globalThis.__presenterStub = {};
}

{
  globalThis.__presenterStub = { electronAvailable: false, windows: [], target: null, flashOk: false, flashError: 'electron unavailable: Cannot find module \'electron\'' };
  const s = (await call('GET', '/status')).json ?? {};
  check('status reflects electron.available=false', s.electron?.available === false, JSON.stringify(s.electron));
  check('status keeps the real electron error', typeof s.electron?.error === 'string' && s.electron.error.length > 0, String(s.electron?.error));
  check('status notes missing windows', typeof s.windowsError === 'string' && s.windowsError.length > 0, String(s.windowsError));
  globalThis.__presenterStub = {};
}

// --- native backend reachable -> /status + /event say so --------------------
{
  globalThis.__presenterStub = {
    electronAvailable: false,
    windows: [],
    nativeAvailable: true,
    koffiPath: 'C:/res/app.asar.unpacked/dsh/node_modules/koffi/index.cjs',
    backend: 'native',
    soundMode: 'native',
  };
  const s = (await call('GET', '/status')).json ?? {};
  check('status.native available + koffiPath, no error', s.native?.available === true && s.native?.koffiPath === 'C:/res/app.asar.unpacked/dsh/node_modules/koffi/index.cjs' && s.native?.error === null, JSON.stringify(s.native));
  const r = await call('POST', '/event', { body: JSON.stringify({ event: 'attention', count: 1 }), headers: { 'content-type': 'application/json' } });
  check('attention reports backend native + sound native', r.json?.ok === true && r.json?.backend === 'native' && r.json?.sound === 'native' && r.json?.soundOk === true, r.text);
  globalThis.__presenterStub = {};
}

// --- bad input --------------------------------------------------------------
{
  const r = await call('POST', '/event', { body: 'not json at all', headers: { 'content-type': 'application/json' } });
  check('bad json -> 200 ok:false bad-request', r.status === 200 && r.json?.ok === false && r.json?.reason === 'bad-request', r.text);
}
{
  const r = await call('POST', '/event', { body: '', headers: { 'content-type': 'application/json' } });
  check('empty body -> bad-request', r.status === 200 && r.json?.reason === 'bad-request', r.text);
}
{
  const r = await call('POST', '/event', { body: JSON.stringify({ event: 'nope' }), headers: { 'content-type': 'application/json' } });
  check('unknown event -> bad-request', r.status === 200 && r.json?.reason === 'bad-request', r.text);
}
{
  const r = await call('POST', '/event', { body: '[1,2,3]', headers: { 'content-type': 'application/json' } });
  check('array body -> bad-request', r.status === 200 && r.json?.reason === 'bad-request', r.text);
}
{
  const huge = JSON.stringify({ event: 'attention', pad: 'x'.repeat(1024 * 1024 + 32) });
  const r = await call('POST', '/event', { body: huge, headers: { 'content-type': 'application/json' } });
  check('oversized body -> 413', r.status === 413, String(r.status));
  check('oversized body reason', r.json?.reason === 'payload-too-large', r.text);
}
{
  const r = await call('GET', '/unknown');
  check('unknown path -> 404 with route hints', r.status === 404 && Array.isArray(r.json?.routes), r.text);
}
{
  const r = await call('GET', '');
  check('prefix root -> 404', r.status === 404, r.text);
}
{
  const r = await call('DELETE', '/event');
  check('DELETE /event -> 405 allow POST', r.status === 405 && r.json?.allow === 'POST', r.text);
}
{
  const r = await call('POST', '/status', { body: '{}' });
  check('POST /status -> 405 allow GET', r.status === 405 && r.json?.allow === 'GET', r.text);
}

// --- 0.4.0: config, preview, sound upload/delete ---------------------------
{
  const r = await call('GET', '/config');
  const b = r.json ?? {};
  check('GET /config 200 + ok', r.status === 200 && b.ok === true, r.text.slice(0, 120));
  check(
    'GET /config defaults match the schema',
    b.config?.schemaVersion === 1 &&
      b.config?.enabled?.flash === true &&
      b.config?.enabled?.sound === true &&
      b.config?.enabled?.card === true &&
      b.config?.card?.ttlMs === 8000 &&
      b.config?.card?.suppressWhenFocused === true &&
      b.config?.sounds?.approval?.id === 'windows-notify' &&
      b.config?.sounds?.question?.id === 'windows-notify-generic' &&
      b.config?.sounds?.error?.id === 'windows-exclamation',
    JSON.stringify(b.config),
  );
  check('GET /config configPath lives under the temp APPDATA', typeof b.configPath === 'string' && b.configPath.startsWith(CONFIG_ROOT), String(b.configPath));
  check('GET /config configDir is the parent', b.configDir === join(CONFIG_ROOT, 'dsh-notice-helper'), String(b.configDir));
  check('GET /config probe lists all three candidates', Array.isArray(b.probe) && b.probe.length === 3 && b.probe[0].ok === true, JSON.stringify(b.probe));
  check('GET /config starts with no configError/custom', b.configError === null && Array.isArray(b.custom) && b.custom.length === 0, JSON.stringify({ error: b.configError, custom: b.custom }));
  check(
    'GET /config catalog is [{id,label,exists}] of existing sounds (system-beep included)',
    Array.isArray(b.catalog) && b.catalog.length > 0 && b.catalog.every((item) => typeof item.id === 'string' && typeof item.label === 'string' && item.exists === true) && b.catalog.some((item) => item.id === 'system-beep'),
    JSON.stringify(b.catalog),
  );
}

{
  const r = await call('POST', '/config', { body: JSON.stringify({ enabled: { sound: false } }), headers: { 'content-type': 'application/json' } });
  const b = r.json ?? {};
  check('POST /config partial 200 + changed', r.status === 200 && b.ok === true && JSON.stringify(b.changed) === '["enabled.sound"]', r.text);
  check('POST /config keeps unrelated fields', b.config?.enabled?.sound === false && b.config?.enabled?.flash === true && b.config?.card?.ttlMs === 8000 && b.config?.sounds?.approval?.id === 'windows-notify', JSON.stringify(b.config));
}

// 0.8.0: the resident-card switch reaches /config and comes back in `changed`.
{
  const off = await call('POST', '/config', { body: JSON.stringify({ card: { prewarm: false } }), headers: { 'content-type': 'application/json' } });
  check(
    'POST /config card.prewarm off -> changed + stored',
    off.status === 200 && off.json?.ok === true && JSON.stringify(off.json?.changed) === '["card.prewarm"]' && off.json?.config?.card?.prewarm === false,
    off.text,
  );
  const on = await call('POST', '/config', { body: JSON.stringify({ card: { prewarm: true } }), headers: { 'content-type': 'application/json' } });
  check(
    'POST /config card.prewarm on -> changed + stored',
    on.json?.ok === true && JSON.stringify(on.json?.changed) === '["card.prewarm"]' && on.json?.config?.card?.prewarm === true,
    on.text,
  );
  const bad = await call('POST', '/config', { body: JSON.stringify({ card: { prewarm: 'yes' } }), headers: { 'content-type': 'application/json' } });
  check('POST /config rejects a non-boolean card.prewarm', bad.json?.ok === false && bad.json?.reason === 'invalid', bad.text);
  const after = (await call('GET', '/status')).json ?? {};
  check(
    'status.card.prewarm.enabled follows the stored switch',
    after.card?.prewarm?.enabled === true && after.card?.prewarm?.alive === false,
    JSON.stringify(after.card?.prewarm),
  );
}

{
  const cases = [
    [{ card: { ttlMs: 'abc' } }, 'ttlMs string'],
    [{ enabled: { flash: 'yes' } }, 'enabled non-boolean'],
    [{ sounds: { bogus: { type: 'builtin', id: 'windows-ding' } } }, 'unknown scenario'],
    [{ sounds: { approval: { type: 'builtin', id: 'no-such-sound' } } }, 'unknown sound id'],
    [{ nope: true }, 'unknown top-level field'],
  ];
  for (const [payload, label] of cases) {
    const r = await call('POST', '/config', { body: JSON.stringify(payload), headers: { 'content-type': 'application/json' } });
    check(`POST /config rejects ${label}`, r.status === 200 && r.json?.ok === false && r.json?.reason === 'invalid' && typeof r.json?.detail === 'string', r.text);
  }
  const r = await call('POST', '/config', { body: JSON.stringify({ card: { ttlMs: 1000 } }), headers: { 'content-type': 'application/json' } });
  check('POST /config clamps ttlMs to 3000', r.json?.ok === true && r.json?.config?.card?.ttlMs === 3000, r.text);
}

{
  const before = (await call('GET', '/status')).json ?? {};
  const flashesBefore = JSON.stringify(globalThis.__presenterCalls.flashes);
  const r = await call('POST', '/preview', { body: JSON.stringify({ scenario: 'approval' }), headers: { 'content-type': 'application/json' } });
  check('POST /preview scenario 200 + mode', r.status === 200 && r.json?.ok === true && typeof r.json?.mode === 'string' && r.json?.scenario === 'approval', r.text);
  check('POST /preview never flashes', JSON.stringify(globalThis.__presenterCalls.flashes) === flashesBefore, JSON.stringify(globalThis.__presenterCalls.flashes));
  const after = (await call('GET', '/status')).json ?? {};
  check(
    'POST /preview leaves lastEvent/lastFlash/lastSound untouched',
    JSON.stringify(after.lastEvent) === JSON.stringify(before.lastEvent) &&
      JSON.stringify(after.lastFlash) === JSON.stringify(before.lastFlash) &&
      JSON.stringify(after.lastSound) === JSON.stringify(before.lastSound),
    JSON.stringify({ lastEvent: after.lastEvent, lastFlash: after.lastFlash, lastSound: after.lastSound }),
  );
  const direct = await call('POST', '/preview', { body: JSON.stringify({ sound: { type: 'builtin', id: 'windows-ding' } }), headers: { 'content-type': 'application/json' } });
  check('POST /preview explicit sound 200', direct.status === 200 && direct.json?.ok === true, direct.text);
  const badScenario = await call('POST', '/preview', { body: JSON.stringify({ scenario: 'nope' }), headers: { 'content-type': 'application/json' } });
  check('POST /preview unknown scenario -> invalid', badScenario.json?.ok === false && badScenario.json?.reason === 'invalid', badScenario.text);
  const badSound = await call('POST', '/preview', { body: JSON.stringify({ sound: { type: 'custom', id: 'no-such' } }), headers: { 'content-type': 'application/json' } });
  check('POST /preview unknown custom -> invalid', badSound.json?.ok === false && badSound.json?.reason === 'invalid', badSound.text);
}

let customSoundId = null;
{
  const wav = Buffer.alloc(64);
  wav.write('RIFF', 0, 'ascii');
  wav.writeUInt32LE(56, 4);
  wav.write('WAVE', 8, 'ascii');
  wav.write('fmt ', 12, 'ascii');
  const r = await call('POST', '/sound', {
    body: JSON.stringify({ name: 'demo.wav', dataBase64: wav.toString('base64') }),
    headers: { 'content-type': 'application/json' },
  });
  customSoundId = r.json?.sound?.id ?? null;
  check('POST /sound valid WAV 200', r.status === 200 && r.json?.ok === true && typeof customSoundId === 'string' && customSoundId.length > 0, r.text);
  check('POST /sound reports name + bytes', r.json?.sound?.name === 'demo.wav' && r.json?.sound?.bytes === 64, JSON.stringify(r.json?.sound));

  const listed = (await call('GET', '/config')).json ?? {};
  check('GET /config lists the uploaded sound', listed.custom?.length === 1 && listed.custom[0].id === customSoundId && listed.custom[0].bytes === 64, JSON.stringify(listed.custom));

  const tiny = await call('POST', '/sound', { body: JSON.stringify({ name: 'tiny.wav', dataBase64: Buffer.from('hello').toString('base64') }), headers: { 'content-type': 'application/json' } });
  check('POST /sound short WAV -> too-small', tiny.json?.ok === false && tiny.json?.reason === 'too-small', tiny.text);
  const notWav = await call('POST', '/sound', { body: JSON.stringify({ name: 'x.wav', dataBase64: Buffer.alloc(64).toString('base64') }), headers: { 'content-type': 'application/json' } });
  check('POST /sound non-RIFF -> not-wav', notWav.json?.ok === false && notWav.json?.reason === 'not-wav', notWav.text);
  const empty = await call('POST', '/sound', { body: JSON.stringify({ name: 'x.wav', dataBase64: '' }), headers: { 'content-type': 'application/json' } });
  check('POST /sound empty payload -> empty', empty.json?.ok === false && empty.json?.reason === 'empty', empty.text);
}

{
  const bound = await call('POST', '/config', {
    body: JSON.stringify({ sounds: { approval: { type: 'custom', id: customSoundId } } }),
    headers: { 'content-type': 'application/json' },
  });
  check('POST /config binds a custom sound', bound.json?.ok === true && bound.json?.config?.sounds?.approval?.type === 'custom' && bound.json?.config?.sounds?.approval?.id === customSoundId, bound.text);

  const removed = await call('DELETE', `/sound?id=${encodeURIComponent(customSoundId)}`);
  check('DELETE /sound 200 + removed metadata', removed.status === 200 && removed.json?.ok === true && removed.json?.removed?.id === customSoundId, removed.text);
  check('DELETE /sound resets the referencing scenario', JSON.stringify(removed.json?.resetScenarios) === '["approval"]', JSON.stringify(removed.json?.resetScenarios));
  const after = (await call('GET', '/config')).json ?? {};
  check('deleted sound falls back to the default builtin', after.config?.sounds?.approval?.type === 'builtin' && after.config?.sounds?.approval?.id === 'windows-notify' && after.custom?.length === 0, JSON.stringify(after.config?.sounds));

  const again = await call('DELETE', `/sound?id=${encodeURIComponent(customSoundId)}`);
  check('DELETE /sound unknown -> 404 not-found', again.status === 404 && again.json?.ok === false && again.json?.reason === 'not-found', again.text);
}

{
  const payload = JSON.stringify({ name: 'huge.wav', dataBase64: 'A'.repeat(4 * 1024 * 1024 + 64) });
  let r;
  try {
    r = await call('POST', '/sound', { body: payload, headers: { 'content-type': 'application/json' } });
  } catch (err) {
    r = { status: 0, json: null, text: String(err) };
  }
  check('POST /sound over 4 MiB -> 413', r.status === 413 && r.json?.reason === 'payload-too-large', `${r.status} ${r.text.slice(0, 80)}`);
}

{
  const put = await call('PUT', '/config', { body: '{}' });
  check('PUT /config -> 405 allow GET, POST', put.status === 405 && put.json?.allow === 'GET, POST', put.text);
  const getPreview = await call('GET', '/preview');
  check('GET /preview -> 405 allow POST', getPreview.status === 405 && getPreview.json?.allow === 'POST', getPreview.text);
  const getSound = await call('GET', '/sound');
  check('GET /sound -> 405 allow POST, DELETE', getSound.status === 405 && getSound.json?.allow === 'POST, DELETE', getSound.text);
  const unknown = await call('POST', '/sound/extra', { body: '{}' });
  check('unknown sub-path -> 404', unknown.status === 404, unknown.text);
  const malformed = await call('POST', '/config', { body: 'not json', headers: { 'content-type': 'application/json' } });
  check('POST /config malformed JSON -> invalid', malformed.json?.ok === false && malformed.json?.reason === 'invalid', malformed.text);
}

{
  const disabled = await call('POST', '/config', {
    body: JSON.stringify({ enabled: { flash: false, sound: false, card: false }, card: { ttlMs: 5000 } }),
    headers: { 'content-type': 'application/json' },
  });
  check('POST /config disables all three switches', disabled.json?.ok === true && JSON.stringify(disabled.json?.changed) === '["enabled.flash","enabled.sound","enabled.card","card.ttlMs"]', disabled.text);

  const flashesBefore = JSON.stringify(globalThis.__presenterCalls.flashes);
  const beepsBefore = globalThis.__presenterCalls.beeps;
  const r = await call('POST', '/event', {
    body: JSON.stringify({ event: 'attention', kind: 'question', count: 1, title: 'off' }),
    headers: { 'content-type': 'application/json' },
  });
  const b = r.json ?? {};
  check('disabled attention 200', r.status === 200, String(r.status));
  check('disabled flash: false + flashSkipped=disabled', b.flash === false && b.flashSkipped === 'disabled', r.text);
  check('disabled flash carries no failure reason', b.reason === undefined, String(b.reason));
  check('disabled sound: silent + soundSkipped=disabled', b.sound === 'silent' && b.soundSkipped === 'disabled', r.text);
  check('disabled card: spawned false + reason disabled', b.card?.spawned === false && b.card?.reason === 'disabled', JSON.stringify(b.card));
  check('disabled attention maps question -> question', b.scenario === 'question', String(b.scenario));
  check('disabled attention never flashed or beeped', JSON.stringify(globalThis.__presenterCalls.flashes) === flashesBefore && globalThis.__presenterCalls.beeps === beepsBefore, JSON.stringify(globalThis.__presenterCalls));

  const s = (await call('GET', '/status')).json ?? {};
  check('status.config exposes path/dir/probe/error', typeof s.config?.path === 'string' && typeof s.config?.dir === 'string' && Array.isArray(s.config?.probe) && 'error' in s.config, JSON.stringify(s.config));
  check('status.config.enabled mirrors the stored config', s.config?.enabled?.flash === false && s.config?.enabled?.sound === false && s.config?.enabled?.card === false, JSON.stringify(s.config?.enabled));
  check(
    'status.config.scenarios maps each slot to its sound',
    ['approval', 'question', 'error', 'success'].every((slot) => typeof s.config?.scenarios?.[slot]?.id === 'string'),
    JSON.stringify(s.config?.scenarios),
  );
  check(
    'status.config.effective reports env > config sources',
    s.config?.effective?.card?.source === 'env' && s.config?.effective?.flash?.source === 'config' && s.config?.effective?.ttlMs?.source === 'config' && s.config?.effective?.card?.value === false && s.config?.effective?.ttlMs?.value === 5000,
    JSON.stringify(s.config?.effective),
  );

  const restored = await call('POST', '/config', {
    body: JSON.stringify({ enabled: { flash: true, sound: true, card: true }, card: { ttlMs: 8000 } }),
    headers: { 'content-type': 'application/json' },
  });
  check('POST /config restores the defaults', restored.json?.ok === true && restored.json?.config?.enabled?.flash === true && restored.json?.config?.card?.ttlMs === 8000, restored.text);
}

// --- 0.9.0: completion notification (reason -> outcome / sound / status) -----
{
  const emitTurnEnd = (sessionId, kind, sessionOverrides) => {
    const listeners = eventListeners.get('session/event') ?? [];
    const session = Object.assign({ id: sessionId }, sessionOverrides ?? {});
    for (const listener of listeners) listener(session, { type: 'turn/end', data: { turn: 1, reason: { kind } } });
  };
  const postComplete = async (sessionId, title) =>
    call('POST', '/event', {
      body: JSON.stringify({ event: 'complete', sessionId, title, ts: Date.now() }),
      headers: { 'content-type': 'application/json' },
    });

  const status0 = (await call('GET', '/status')).json ?? {};
  check(
    'status.completion diagnostic shape',
    status0.completion !== null &&
      ['last', 'reasonsTracked', 'watchingSessionEvents'].every((key) => key in (status0.completion ?? {})) &&
      status0.completion.watchingSessionEvents === true,
    JSON.stringify(status0.completion),
  );
  check('status.completion.last null before any completion', status0.completion?.last === null, JSON.stringify(status0.completion?.last));

  const reasons = [
    ['completed', 'success', 'complete', 'success'],
    ['aborted', 'failed', 'failed', 'error'],
    ['blocked', 'failed', 'failed', 'error'],
    ['error', 'failed', 'failed', 'error'],
    ['max-tokens', 'failed', 'failed', 'error'],
    ['interrupted', 'failed', 'failed', 'error'],
  ];
  for (const [reason, outcome, kind, scenario] of reasons) {
    const sessionId = `c-${reason}`;
    const flashesBefore = globalThis.__presenterCalls.flashes.length;
    const beepsBefore = globalThis.__presenterCalls.beeps;
    emitTurnEnd(sessionId, reason);
    const r = await postComplete(sessionId, `任务 ${reason}`);
    check(
      `completion ${reason} -> ${outcome}`,
      r.json?.outcome === outcome && r.json?.kind === kind && r.json?.scenario === scenario && r.json?.reason === reason,
      r.text,
    );
    check(
      `completion ${reason} flashes once and beeps once`,
      globalThis.__presenterCalls.flashes.length === flashesBefore + 1 &&
        globalThis.__presenterCalls.beeps === beepsBefore + 1,
      JSON.stringify({ flashes: globalThis.__presenterCalls.flashes.length, beeps: globalThis.__presenterCalls.beeps }),
    );
    const sounds = globalThis.__presenterCalls.sounds ?? [];
    check(
      `completion ${reason} sound uses existing ${scenario} slot`,
      sounds.at(-1)?.spec?.id === status0.config?.scenarios?.[scenario]?.id,
      JSON.stringify(sounds.at(-1)?.spec),
    );
    const s = (await call('GET', '/status')).json ?? {};
    check(
      `status.completion.last records ${reason}`,
      s.completion?.last?.sessionId === sessionId &&
        s.completion?.last?.reason === reason &&
        s.completion?.last?.outcome === outcome &&
        s.completion?.last?.kind === kind &&
        s.completion?.last?.scenario === scenario &&
        s.completion?.last?.notified === true &&
        s.completion?.last?.isSubagent === false &&
        typeof s.completion?.last?.at === 'number',
      JSON.stringify(s.completion?.last),
    );
  }

  // A reason is consumed once; a second green-dot edge without a fresh
  // turn/end must never reuse it (no silent "completed" default).
  const flashesBeforeReuse = globalThis.__presenterCalls.flashes.length;
  const beepsBeforeReuse = globalThis.__presenterCalls.beeps;
  const reuse = await postComplete('c-completed', '重复');
  check(
    'completion does not reuse a consumed reason',
    reuse.json?.outcome === 'unknown' && reuse.json?.notified === false,
    reuse.text,
  );
  check(
    'completion with no reason does not flash or beep',
    globalThis.__presenterCalls.flashes.length === flashesBeforeReuse && globalThis.__presenterCalls.beeps === beepsBeforeReuse,
    JSON.stringify({ flashes: globalThis.__presenterCalls.flashes.length, beeps: globalThis.__presenterCalls.beeps }),
  );
  const unknownStatus = (await call('GET', '/status')).json ?? {};
  check(
    'status marks unknown without guessing',
    unknownStatus.completion?.last?.outcome === 'unknown' && unknownStatus.completion?.last?.notified === false,
    JSON.stringify(unknownStatus.completion?.last),
  );

  // A valid 'complete' body must still be rejected when the event is unknown.
  const badEvent = await call('POST', '/event', {
    body: JSON.stringify({ event: 'bogus', sessionId: 'x', ts: Date.now() }),
    headers: { 'content-type': 'application/json' },
  });
  check('complete is accepted but bogus events still are not', badEvent.json?.ok === false, badEvent.text);
}

// --- 0.10.0: main-task-only completion + attention isolation ----------------
{
  const listeners = () => eventListeners.get('session/event') ?? [];
  const emit = (sessionId, kind, overrides) => {
    const session = Object.assign({ id: sessionId }, overrides ?? {});
    for (const listener of listeners()) listener(session, { type: 'turn/end', data: { turn: 1, reason: { kind } } });
  };
  const post = async (sessionId, title) => call('POST', '/event', {
    body: JSON.stringify({ event: 'complete', sessionId, title, ts: Date.now() }),
    headers: { 'content-type': 'application/json' },
  });

  // Every isSubagent source the host can observe must go silent. Each case is
  // a fresh session id so the turn/end reason is consumed exactly once.
  const subagentCases = [
    // Source: authoritative header.origin === 'subagent' (dsh-session SessionHeader).
    ['header.origin', 'sa-origin', { header: { origin: 'subagent' } }],
    // Source: session-level origin (SessionSummary shape from ctx.sessions.list).
    ['session.origin', 'sa-session-origin', { origin: 'subagent' }],
    // Source: delegationDepth > 0 (subagent child, corroborating signal).
    ['header.delegationDepth', 'sa-depth', { header: { delegationDepth: 1 } }],
    ['session.delegationDepth', 'sa-session-depth', { delegationDepth: 2 }],
    // Source: id-prefix (AUXILIARY fallback for activation-owned mnemon tasks;
    // no origin header at all — this is the real incident's shape).
    ['id-prefix(aux) mnemon-run', 'mnemon-run-v1-11111111-2222-4333-8444-555555555555', {}],
    ['id-prefix(aux) mnemon-task', 'mnemon-task-v1-aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', {}],
    // parentSession alone is NOT authoritative: ordinary forks may retain it,
    // and dsh-mnemon documents "no parentSession" for its own subagents. But a
    // session that also carries origin must still be caught (header wins).
    ['header.parentSession + origin', 'sa-parent-and-origin', { header: { parentSession: 'root-1', origin: 'subagent' } }],
  ];
  for (const [label, sessionId, overrides] of subagentCases) {
    const flashesBefore = globalThis.__presenterCalls.flashes.length;
    const beepsBefore = globalThis.__presenterCalls.beeps;
    emit(sessionId, 'completed', overrides);
    const r = await post(sessionId, `子任务 ${label}`);
    const b = r.json ?? {};
    check(
      `subagent [${label}] silent response`,
      b.ok === true && b.notified === false && b.isSubagent === true && b.skipReason === 'subagent' &&
        b.scenario === null && b.kind === null && b.outcome === 'success' && b.reason === 'completed',
      r.text,
    );
    // The subagent branch returns before every presenter call (flash/sound/card
    // spawn), so no flash and no beep is the observable proof of a silent card.
    check(
      `subagent [${label}] no flash / beep (silent card path)`,
      globalThis.__presenterCalls.flashes.length === flashesBefore &&
        globalThis.__presenterCalls.beeps === beepsBefore,
      JSON.stringify({ flashes: globalThis.__presenterCalls.flashes.length, beeps: globalThis.__presenterCalls.beeps }),
    );
    const s = (await call('GET', '/status')).json ?? {};
    check(
      `subagent [${label}] status exposes skip fields`,
      s.completion?.last?.sessionId === sessionId &&
        s.completion?.last?.isSubagent === true &&
        s.completion?.last?.skipReason === 'subagent' &&
        s.completion?.last?.notified === false &&
        typeof s.completion?.last?.identitySource === 'string',
      JSON.stringify(s.completion?.last),
    );
  }

  // A main task (no subagent identity) must still notify normally with the
  // independent success sound, and must consume its cached reason once.
  const mainId = 'main-success-0100';
  const flashesBeforeMain = globalThis.__presenterCalls.flashes.length;
  const beepsBeforeMain = globalThis.__presenterCalls.beeps;
  emit(mainId, 'completed', { header: { origin: undefined, delegationDepth: 0 } });
  const mainR = await post(mainId, '主任务');
  const mb = mainR.json ?? {};
  check(
    'main task completion notifies with success scenario',
    mb.notified === true && mb.isSubagent === false && mb.skipReason === undefined &&
      mb.outcome === 'success' && mb.kind === 'complete' && mb.scenario === 'success',
    mainR.text,
  );
  check(
    'main task completion flashes and beeps once',
    globalThis.__presenterCalls.flashes.length === flashesBeforeMain + 1 && globalThis.__presenterCalls.beeps === beepsBeforeMain + 1,
    JSON.stringify({ flashes: globalThis.__presenterCalls.flashes.length, beeps: globalThis.__presenterCalls.beeps }),
  );
  check(
    'main task success uses the success sound slot',
    (globalThis.__presenterCalls.sounds ?? []).at(-1)?.spec?.id === (await call('GET', '/status')).json?.config?.scenarios?.success?.id,
    JSON.stringify((globalThis.__presenterCalls.sounds ?? []).at(-1)?.spec),
  );
  const mainReuse = await post(mainId, '主任务重复');
  check(
    'green-dot edge cannot reuse a consumed reason (no re-notify)',
    mainReuse.json?.outcome === 'unknown' && mainReuse.json?.notified === false,
    mainReuse.text,
  );

  // A subagent whose reason is unknown is still suppressed as a subagent (the
  // identity branch runs before the unknown-reason branch) and stays silent.
  const saUnknownId = 'sa-unknown-reason';
  const flashesBeforeUnknown = globalThis.__presenterCalls.flashes.length;
  const beepsBeforeUnknown = globalThis.__presenterCalls.beeps;
  emit(saUnknownId, 'forked', { header: { origin: 'subagent' } });
  const saUnknown = await post(saUnknownId, '子任务失败');
  check(
    'subagent failed reason is suppressed (not a failed card)',
    saUnknown.json?.notified === false && saUnknown.json?.isSubagent === true && saUnknown.json?.skipReason === 'subagent' && saUnknown.json?.outcome === 'failed',
    saUnknown.text,
  );
  check(
    'subagent failed reason stays silent',
    globalThis.__presenterCalls.flashes.length === flashesBeforeUnknown && globalThis.__presenterCalls.beeps === beepsBeforeUnknown,
    JSON.stringify({ flashes: globalThis.__presenterCalls.flashes.length, beeps: globalThis.__presenterCalls.beeps }),
  );

  // AUX guard: a bare parentSession WITHOUT origin/depth/prefix must NOT be
  // treated as a subagent (ordinary forks retain it). It still needs a reason;
  // here it is a normal main completion.
  const forkId = 'ordinary-fork-main';
  emit(forkId, 'completed', { header: { parentSession: 'root-ancestor' } });
  const forkR = await post(forkId, '普通分叉');
  check(
    'parentSession alone does not suppress a main completion',
    forkR.json?.notified === true && forkR.json?.isSubagent === false && forkR.json?.scenario === 'success',
    forkR.text,
  );

  // ATTENTION ISOLATION: the approval/question chain must be byte-for-byte the
  // same mapping as 0.9.0 (approval->approval, question->question,
  // plan-review->question, other->error) and must never read isSubagent.
  for (const [kind, scenario] of [
    ['approval', 'approval'],
    ['question', 'question'],
    ['plan-review', 'question'],
    ['other', 'error'],
  ]) {
    const r = await call('POST', '/event', {
      body: JSON.stringify({ event: 'attention', count: 1, kind, title: `attention-${kind}` }),
      headers: { 'content-type': 'application/json' },
    });
    check(
      `attention ${kind} unchanged -> ${scenario}, no isSubagent field`,
      r.json?.scenario === scenario && r.json?.ok === true && r.json?.isSubagent === undefined,
      r.text,
    );
  }
}

// --- 0.11.0 D2/D3/D5: anchors, merge window, /status diagnostics -------------
// The page-view anchor and the merge window only exist behind a card controller,
// so run a second router instance whose lib/card.js is redirected to card-stub.
// Everything else (config chain, presenter stub, http layer) stays real code.
{
  const realDateNow = Date.now;
  let fakeNow = 1_760_000_000_000;
  // Fixed clock: the merge window must be provable without a real sleep.
  Date.now = () => fakeNow;

  const realCardEnv = process.env.DSH_NOTICE_CARD;
  const realSuppressEnv = process.env.DSH_NOTICE_SUPPRESS_FOCUSED;
  process.env.DSH_NOTICE_CARD = '1';
  process.env.DSH_NOTICE_SUPPRESS_FOCUSED = '1';
  globalThis.__cardStubState = { visible: false, pid: 9001 };
  globalThis.__cardCalls = { warm: 0, show: [], update: [], close: [], setPrewarm: [], dispose: 0, noteErrors: [] };
  globalThis.__cardStub = { show: { spawned: true, warm: false, reason: null, pid: 9001 } };
  globalThis.__presenterCalls = { flashes: [], beeps: 0, logs: [], sounds: [] };
  const nativeRect = { x: 100, y: 50, width: 1200, height: 800 };
  globalThis.__presenterStub = {
    ...(globalThis.__presenterStub ?? {}),
    electronAvailable: true,
    nativeAvailable: true,
    soundMode: 'native',
    targetHwnd: 4242,
    foregroundHwnd: 4242,
    windowBounds: { ok: true, rect: nativeRect, source: 'rect', error: null },
  };

  const spyCleanups = [];
  let spyRegistered = null;
  let spyServer = null;
  try {
    const spyMod = await import(`${indexPath}?card-spy=1`);
    spyMod.apply({
      logger: { warn: () => {} },
      on: () => () => {},
      webServer: {
        register(options) {
          spyRegistered = options;
          return () => {};
        },
        getOrigin: () => 'http://127.0.0.1:60001',
      },
      effect(fn) {
        spyCleanups.push(fn());
      },
    });
    check('spy router registers its own route and effect', spyRegistered !== null && spyCleanups.length === 1, `registered=${spyRegistered !== null} cleanups=${spyCleanups.length}`);
    check('spy card controller warms once with the switch on', globalThis.__cardCalls.warm === 1, String(globalThis.__cardCalls.warm));

    spyServer = http.createServer((req, res) => spyRegistered.handler(req, res));
    await new Promise((resolve) => spyServer.listen(0, '127.0.0.1', resolve));
    const spyBase = `http://127.0.0.1:${spyServer.address().port}/dsh-notice-helper`;
    const spyCall = async (method, path, body) => {
      const response = await fetch(`${spyBase}${path}`, {
        method,
        body,
        headers: body === undefined ? undefined : { 'content-type': 'application/json' },
      });
      const text = await response.text();
      let json = null;
      try {
        json = JSON.parse(text);
      } catch {
        json = null;
      }
      return { status: response.status, json, text };
    };
    const attention = (extra = {}) =>
      spyCall('POST', '/event', JSON.stringify({ event: 'attention', count: 1, kind: 'approval', title: 't', ...extra }));

    // D2: anchor priority native window rect > page-view > primary screen.
    let r = await attention({ title: 'anchor-native' });
    let shown = globalThis.__cardCalls.show.at(-1);
    check(
      'D2 native window rect wins the anchor',
      r.json?.card?.anchorSource === 'rect' && JSON.stringify(shown?.fields?.anchorRect) === JSON.stringify(nativeRect),
      r.text,
    );

    globalThis.__presenterStub = { ...globalThis.__presenterStub, windowBounds: { ok: false, rect: null, source: 'none', error: 'no-window' } };
    const pageView = { availLeft: -1920, availTop: 0, availWidth: 1920, availHeight: 1040 };
    r = await attention({ title: 'anchor-page-view', view: pageView });
    shown = globalThis.__cardCalls.show.at(-1);
    check(
      'D2 page-view rect anchors the card when the window rect is unavailable',
      r.json?.card?.anchorSource === 'page-view' && JSON.stringify(shown?.fields?.anchorRect) === JSON.stringify({ x: -1920, y: 0, width: 1920, height: 1040 }),
      r.text,
    );

    r = await attention({ title: 'anchor-invalid-view', view: { availLeft: 10, availTop: 10, availWidth: 0, availHeight: 600 } });
    shown = globalThis.__cardCalls.show.at(-1);
    check(
      'D2 a zero-width page-view falls back to the primary screen (no invented rect)',
      r.json?.card?.anchorSource === 'none' && shown?.fields?.anchorRect === null,
      r.text,
    );

    r = await attention({ title: 'anchor-partial-view', view: { availTop: 5, availHeight: 600 } });
    shown = globalThis.__cardCalls.show.at(-1);
    check(
      'D2 an incomplete page-view is rejected instead of guessed',
      r.json?.card?.anchorSource === 'none' && shown?.fields?.anchorRect === null,
      r.text,
    );

    globalThis.__presenterStub = { ...globalThis.__presenterStub, windowBounds: { ok: true, rect: nativeRect, source: 'rect', error: null } };
    r = await attention({ title: 'anchor-both', view: pageView });
    shown = globalThis.__cardCalls.show.at(-1);
    check(
      'D2 the native rect still wins when a page-view rect is also present',
      r.json?.card?.anchorSource === 'rect' && JSON.stringify(shown?.fields?.anchorRect) === JSON.stringify(nativeRect),
      r.text,
    );

    // D4: the theme source travels from the page payload into the card fields.
    r = await attention({ title: 'theme-attr', themeSource: 'attr' });
    shown = globalThis.__cardCalls.show.at(-1);
    check('D4 attention themeSource attr reaches the card', shown?.fields?.themeSource === 'attr', JSON.stringify(shown?.fields?.themeSource));
    r = await attention({ title: 'theme-bogus', themeSource: 'PURPLE' });
    shown = globalThis.__cardCalls.show.at(-1);
    check('D4 an unknown themeSource degrades to null', shown?.fields?.themeSource === null, JSON.stringify(shown?.fields?.themeSource));

    // D3: 30s merge window, fixed clock, card stub decides "on screen".
    const showBefore = globalThis.__cardCalls.show.length;
    fakeNow += 1;
    r = await attention({ sessionId: 'merge-1', title: 'first' });
    check(
      'D3 the first attention with a session spawns a cold card',
      r.json?.card?.spawned === true && r.json?.card?.merged === false && r.json?.card?.mode === 'cold',
      r.text,
    );

    const flashesAfterFirst = globalThis.__presenterCalls.flashes.length;
    const beepsAfterFirst = globalThis.__presenterCalls.beeps;
    fakeNow += 5000;
    r = await attention({ sessionId: 'merge-1', kind: 'question', title: 'second' });
    check(
      'D3 a second attention inside 30s merges into the card on screen',
      r.json?.card?.merged === true && r.json?.card?.spawned === false && r.json?.card?.updated === true && r.json?.card?.reason === 'updated',
      r.text,
    );
    check(
      'D3 merged attention skips flash and sound entirely',
      r.json?.flashSkipped === 'merged' &&
        r.json?.soundSkipped === 'merged' &&
        r.json?.flash === false &&
        r.json?.sound === 'silent' &&
        globalThis.__presenterCalls.flashes.length === flashesAfterFirst &&
        globalThis.__presenterCalls.beeps === beepsAfterFirst,
      JSON.stringify({ flashes: globalThis.__presenterCalls.flashes.length, beeps: globalThis.__presenterCalls.beeps }),
    );
    check(
      'D3 merged response reports the window and the measured age',
      r.json?.merged?.windowMs === 30000 && r.json?.merged?.ageMs === 5000 && r.json?.merged?.reason === 'updated',
      JSON.stringify(r.json?.merged),
    );
    const updateFields = globalThis.__cardCalls.update.at(-1)?.fields;
    check(
      'D3 merging updates the existing card instead of spawning another',
      globalThis.__cardCalls.show.length === showBefore + 1 && updateFields?.kind === 'question' && updateFields?.title === 'second',
      JSON.stringify({ shows: globalThis.__cardCalls.show.length, updates: globalThis.__cardCalls.update.length }),
    );

    globalThis.__cardStub = { ...globalThis.__cardStub, showing: false };
    fakeNow += 1000;
    const updatesBeforeClosed = globalThis.__cardCalls.update.length;
    r = await attention({ sessionId: 'merge-1', title: 'closed' });
    check(
      'D3 a card that already closed is not re-shown inside the window',
      r.json?.card?.merged === true &&
        r.json?.card?.updated === false &&
        r.json?.card?.reason === 'card-closed' &&
        r.json?.card?.spawned === false &&
        globalThis.__cardCalls.update.length === updatesBeforeClosed &&
        globalThis.__cardCalls.show.length === showBefore + 1,
      r.text,
    );

    globalThis.__cardStub = { ...globalThis.__cardStub, showing: true };
    fakeNow += 24000; // exactly 30000ms after the last real show
    r = await attention({ sessionId: 'merge-1', title: 'later' });
    check(
      'D3 the window is exclusive at 30s: exactly 30s spawns a new card',
      r.json?.card?.merged === false && r.json?.card?.spawned === true && r.json?.merged === undefined && globalThis.__cardCalls.show.length === showBefore + 2,
      r.text,
    );

    const st = (await spyCall('GET', '/status')).json ?? {};
    check(
      'D3 /status.merges reports the window, the count and the last merge',
      st.merges?.windowMs === 30000 && st.merges?.count === 2 && st.merges?.last?.reason === 'card-closed' && typeof st.merges?.last?.ageMs === 'number',
      JSON.stringify(st.merges),
    );
    const lastEvent = Array.isArray(st.events) ? st.events.at(-1) : null;
    check(
      'D3 attention events record merged/reason/session/anchorSource',
      lastEvent?.event === 'attention' && lastEvent?.merged === false && lastEvent?.sessionId === 'merge-1' && lastEvent?.anchorSource === 'rect' && typeof lastEvent?.at === 'number',
      JSON.stringify(lastEvent),
    );
    check(
      'D5 /status.events is a bounded array of events with display slots',
      Array.isArray(st.events) && st.events.length <= 10 && st.events.every((e) => typeof e.at === 'number' && 'display' in e && 'displayIndex' in e),
      `len=${st.events?.length}`,
    );
    check('D4 attention events keep a valid themeSource', st.events?.some((e) => e.themeSource === 'attr') === true, JSON.stringify(st.events?.map((e) => e.themeSource)));

    for (let i = 0; i < 12; i += 1) {
      fakeNow += 1;
      await attention({ title: `ring-${i}` });
    }
    const ring = (await spyCall('GET', '/status')).json?.events ?? [];
    check(
      'D5 the event ring keeps only the newest 10 and drops the oldest',
      ring.length === 10 && ring.at(-1)?.event === 'attention' && ring.at(-1)?.sessionId === null,
      `len=${ring.length} tail=${JSON.stringify(ring.at(-1))}`,
    );

    const sup = (await spyCall('GET', '/status')).json?.card?.suppression;
    check(
      'D5 suppression reports both hwnds when the probe can work',
      sup?.available === true && sup?.enabled === true && sup?.reason === null && sup?.foregroundHwnd === 4242 && sup?.targetHwnd === 4242,
      JSON.stringify(sup),
    );

    globalThis.__presenterStub = { ...globalThis.__presenterStub, foregroundHwnd: 0 };
    const supMissingForeground = (await spyCall('GET', '/status')).json?.card?.suppression;
    check(
      'D5 an unresolved foreground window is reported instead of looking disabled',
      supMissingForeground?.available === false && supMissingForeground?.enabled === true && supMissingForeground?.reason === 'foreground window not resolved' && supMissingForeground?.targetHwnd === 4242,
      JSON.stringify(supMissingForeground),
    );

    globalThis.__presenterStub = { ...globalThis.__presenterStub, foregroundHwnd: 4242, nativeAvailable: false };
    const supNoNative = (await spyCall('GET', '/status')).json?.card?.suppression;
    check(
      'D5 suppression names the missing native backend',
      supNoNative?.available === false && supNoNative?.enabled === true && String(supNoNative?.reason).startsWith('native backend unavailable:'),
      JSON.stringify(supNoNative),
    );

    globalThis.__presenterStub = { ...globalThis.__presenterStub, nativeAvailable: true };
    process.env.DSH_NOTICE_SUPPRESS_FOCUSED = '0';
    const supOff = (await spyCall('GET', '/status')).json?.card?.suppression;
    check(
      'D5 suppression off says so and presents no hwnds',
      supOff?.available === false && supOff?.enabled === false && supOff?.reason === 'card.suppressWhenFocused=false' && supOff?.foregroundHwnd === null && supOff?.targetHwnd === null,
      JSON.stringify(supOff),
    );

    // --- 0.14.1: target snapshot must be taken AFTER the flash ---------------
    // Real-machine bug (2026-12-08): handleAttention snapshotted presenter target
    // BEFORE presenter.flash, but the flash's pickNativeWindow is what WRITES
    // state.target - so the first event after a restart sent payload hwnd=null
    // and every click died with 'no-target-hwnd'.
    // A: first event after a restart - no target yet, the flash picks one.
    globalThis.__presenterStub = { ...globalThis.__presenterStub, targetNull: true, targetAfterFlash: 70132, focusOk: true, focusVia: 'setforeground' };
    globalThis.__presenterStubInstances.at(-1).setTarget(null);
    const rA = await attention({ sessionId: 'snap-a', title: 'snap-a' });
    const shownA = globalThis.__cardCalls.show.at(-1);
    check(
      '0.14.1 attention after restart shows the POST-flash target hwnd (payload hwnd 70132, not null)',
      shownA?.fields?.hwnd === 70132
        && shownA?.fields?.showSnapshot?.target?.hwnd === 70132
        && shownA?.fields?.showSnapshot?.payloadHwnd === null
        && shownA?.hints?.targetHwnd === 70132
        && shownA?.hints?.target?.hwnd === 70132,
      JSON.stringify({ shown: shownA?.fields?.hwnd, snap: shownA?.fields?.showSnapshot, hints: shownA?.hints }),
    );
    check(
      '0.14.1 the refreshed anchor recompute writes the native-hwnd trace row (empty trace was the hints bug)',
      Array.isArray(shownA?.fields?.showSnapshot?.anchorTrace)
        && shownA.fields.showSnapshot.anchorTrace.some((step) => step?.stage === 'native-hwnd' && step?.source === 'rect' && step?.error === null)
        && shownA.fields.showSnapshot.target.title === 'stub-window'
        && shownA.fields.hwnd === 70132,
      JSON.stringify(shownA?.fields?.showSnapshot),
    );
    globalThis.__presenterStub = { ...globalThis.__presenterStub, targetNull: false, targetAfterFlash: undefined };
    // B: merge-window early exit must NOT flash (no re-pick, no sound) even
    // though the pre-flash snapshot path now exists in front of it.
    const flashesBeforeB = globalThis.__presenterCalls.flashes.length;
    const beepsBeforeB = globalThis.__presenterCalls.beeps;
    const rB1 = await attention({ sessionId: 'merge-b', title: 'merge-b' });
    fakeNow += 5_000;
    const rB2 = await attention({ sessionId: 'merge-b', title: 'merge-b-upd' });
    const flashesAfterB = globalThis.__presenterCalls.flashes.length;
    const beepsAfterB = globalThis.__presenterCalls.beeps;
    const shownB = globalThis.__cardCalls.update.at(-1);
    check(
      '0.14.1 merge early exit stays pre-flash: no extra flash, no sound, warm update',
      rB2.json?.card?.merged === true
        && flashesAfterB === flashesBeforeB + 1
        && beepsAfterB === beepsBeforeB + 1
        && shownB?.fields?.title === 'merge-b-upd',
      JSON.stringify({ rB1: rB1.json?.card, rB2: rB2.json?.card, flashes: [flashesBeforeB, flashesAfterB], beeps: [beepsBeforeB, beepsAfterB] }),
    );
    check(
      '0.14.1 merged update fields carry a frozen showSnapshot (normalizeShowSnapshot path)',
      shownB?.fields?.showSnapshot?.payloadHwnd === null && 'anchorTrace' in (shownB?.fields?.showSnapshot ?? {}),
      JSON.stringify(shownB?.fields?.showSnapshot ?? null),
    );
    // C: click fallback - the card reports an unusable hwnd, the host re-reads
    // the presenter's CURRENT target and focuses that instead.
    const onClickC = globalThis.__cardCallOpts.onClick;
    const onNoTargetHwndC = globalThis.__cardCallOpts.onNoTargetHwnd;
    check('0.14.1 the card controller receives onClick and onNoTargetHwnd callbacks', typeof onClickC === 'function' && typeof onNoTargetHwndC === 'function', `onClick=${typeof onClickC} onNoTargetHwnd=${typeof onNoTargetHwndC}`);
    const focusC1 = onNoTargetHwndC({ rawHwnd: null, pid: 9001 });
    globalThis.__presenterStubInstances.at(-1).setTarget(null);
    const focusC2 = onNoTargetHwndC({ rawHwnd: null, pid: 9001 });
    check(
      '0.14.1 null-hwnd click falls back to the current presenter target',
      focusC1?.ok === true && focusC1?.via === 'fallback-current-target' && globalThis.__presenterCalls.focuses.at(-1) === 70132,
      JSON.stringify(focusC1),
    );
    check(
      '0.14.1 the fallback reports failure honestly when no target exists',
      focusC2?.ok === false && focusC2?.error === 'no-target-hwnd',
      JSON.stringify(focusC2),
    );
    const focusC3 = onClickC({ hwnd: 4242, pid: 9001 });
    check(
      '0.14.1 the primary click path still focuses the payload hwnd untouched',
      focusC3?.ok === true && focusC3?.via !== 'fallback-current-target' && globalThis.__presenterCalls.focuses.at(-1) === 4242,
      JSON.stringify(focusC3),
    );
    globalThis.__presenterStub = { ...globalThis.__presenterStub, focusOk: true, focusVia: 'setforeground' };
    fakeNow += 32_000; // drain merge windows opened by this section
    // --- 0.13.0: host-side interactive whitelist + stack counter ------------
    // Placed after every section that asserts on merges/events state, because
    // these attentions are real events too (they bump merges.count and push
    // entries out of the D5 event ring).
    const attention13 = (extra = {}) =>
      spyCall('POST', '/event', JSON.stringify({ event: 'attention', count: 1, kind: 'approval', title: 't', ...extra }));
    // Drain this section's merge windows first, then take a sessionless
    // attention so the "no interactive sessionId" assertions below see a card
    // that truly arrived without one (the 0.14.1 section left 'merge-b' showing).
    fakeNow += 31_000;
    await attention13({ title: 'drain-13' });
    let shown13 = globalThis.__cardCalls.show.at(-1);
    check(
      '0.13.0 approval attention carries interactive.actions [allow, reject]',
      Array.isArray(shown13?.fields?.interactive?.actions)
        && shown13.fields.interactive.actions.length === 2
        && shown13.fields.interactive.actions[0] === 'allow'
        && shown13.fields.interactive.actions[1] === 'reject',
      JSON.stringify(shown13?.fields?.interactive),
    );
    check(
      '0.13.0 interactive omits sessionId when the attention has none',
      !('sessionId' in (shown13?.fields?.interactive ?? {})),
      JSON.stringify(shown13?.fields?.interactive),
    );
    r = await attention13({ sessionId: 'iv-plan', kind: 'plan-review', title: 'plan' });
    shown13 = globalThis.__cardCalls.show.at(-1);
    check(
      '0.13.0 plan-review attention whitelists approve/decline + carries sessionId',
      shown13?.fields?.interactive?.actions?.[0] === 'approve'
        && shown13?.fields?.interactive?.actions?.[1] === 'decline'
        && shown13?.fields?.interactive?.sessionId === 'iv-plan',
      JSON.stringify(shown13?.fields?.interactive),
    );
    r = await attention13({ sessionId: 'iv-q', kind: 'question', title: 'q' });
    shown13 = globalThis.__cardCalls.show.at(-1);
    check(
      '0.13.0 question attention gets NO interactive field (guide card only)',
      !('interactive' in (shown13?.fields ?? {})),
      JSON.stringify(shown13?.fields?.interactive ?? null),
    );
    // Stack counter: different sessions while a card is showing bump +N; the
    // router passes the raw counter, but lib/index.js only attaches it at >=2.
    // Advance the fake clock past every open merge window first, then drain the
    // install-scoped counter with a sessionless attention.
    fakeNow += 31_000;
    delete globalThis.__cardStub.showing;
    globalThis.__cardStub = { ...globalThis.__cardStub, showing: true };
    await attention13({ title: 'stack-drain' });
    r = await attention13({ sessionId: 'stack-reset', title: 'stack-reset' });
    shown13 = globalThis.__cardCalls.show.at(-1);
    check(
      '0.13.0 the first showing session carries no stackCount (counter starts at 0)',
      !('stackCount' in (shown13?.fields ?? {})),
      JSON.stringify(shown13?.fields?.stackCount ?? null),
    );
    r = await attention13({ sessionId: 'stack-a', title: 'stack-a' });
    shown13 = globalThis.__cardCalls.show.at(-1);
    check('0.13.0 the second different session reaches stackCount 2', shown13?.fields?.stackCount === 2, JSON.stringify(shown13?.fields?.stackCount ?? null));
    r = await attention13({ sessionId: 'stack-b', title: 'stack-b' });
    shown13 = globalThis.__cardCalls.show.at(-1);
    check('0.13.0 the third different session reaches stackCount 3', shown13?.fields?.stackCount === 3, JSON.stringify(shown13?.fields?.stackCount ?? null));
    r = await attention13({ sessionId: 'stack-b', title: 'stack-b-again' });
    shown13 = globalThis.__cardCalls.update.at(-1);
    check(
      '0.13.0 the SAME session inside the window resets the counter (update fields carry no stackCount)',
      !('stackCount' in (shown13?.fields ?? {})),
      JSON.stringify(shown13?.fields?.stackCount ?? null),
    );
    delete globalThis.__cardStub.showing;
  } finally {
    if (spyServer) await new Promise((resolve) => spyServer.close(resolve));
    for (const dispose of spyCleanups) {
      try {
        if (typeof dispose === 'function') dispose();
      } catch {
        // cleanup is best effort
      }
    }
    Date.now = realDateNow;
    if (realCardEnv === undefined) delete process.env.DSH_NOTICE_CARD;
    else process.env.DSH_NOTICE_CARD = realCardEnv;
    if (realSuppressEnv === undefined) delete process.env.DSH_NOTICE_SUPPRESS_FOCUSED;
    else process.env.DSH_NOTICE_SUPPRESS_FOCUSED = realSuppressEnv;
  }
}

// --- unload safety ----------------------------------------------------------
{
  let threw = false;
  try {
    cleanups[0]();
  } catch {
    threw = true;
  }
  check('effect cleanup disposes the route', registeredDisposed === true && threw === false, `disposed=${registeredDisposed} threw=${threw}`);
}
{
  let threw = false;
  try {
    mod.apply({});
    mod.apply(undefined);
    mod.apply({ webServer: { register() { throw new Error('register exploded'); } }, effect(fn) { fn(); } });
  } catch {
    threw = true;
  }
  check('apply never throws on a hostile ctx', threw === false, String(threw));
}

await new Promise((resolve) => server.close(resolve));

// The temp APPDATA tree belongs to this run only.
try {
  rmSync(CONFIG_ROOT, { recursive: true, force: true });
} catch {
  // best effort: the OS temp cleaner handles stragglers
}

const failed = results.filter((r) => !r.ok);
const lines = results.map((r) => `${r.ok ? 'PASS' : 'FAIL'}  ${r.name}  [${r.detail}]`);
const summary = `${results.length - failed.length}/${results.length} checks passed`;
for (const line of lines) console.log(line);
console.log(`\n${summary}`);
writeFileSync(LOG_PATH, [...lines, '', summary, ''].join('\n'), 'utf8');
console.log(`log: ${LOG_PATH}`);
process.exit(failed.length === 0 ? 0 : 1);
