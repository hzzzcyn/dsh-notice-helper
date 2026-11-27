// Route layer with the REAL presenter in plain Node (no Electron API available).
// Honest branch: `electron` cannot be required, so the chain falls to koffi/win32
// or to none — whichever this process can actually do. Nothing here is sandboxed
// proof of the flash capability; it only proves the plugin reports the truth.
import http from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const LOG_PATH = fileURLToPath(new URL('./router-real-node.log', import.meta.url));

// Keep the real host from ever launching electron.exe in a self-check run.
process.env.DSH_NOTICE_CARD = '0';

// The 0.4.0 config store must not write into the operator's real %APPDATA% here.
// Point the config probe and the electron-path probe at fixtures so this honest
// run against the real process never embeds this machine's home directory.
const CONFIG_ROOT = mkdtempSync(join(os.tmpdir(), 'dsh-notice-helper-real-node-'));
process.env.APPDATA = CONFIG_ROOT;
process.env.DSH_HOME = join(CONFIG_ROOT, 'dsh-home');
const FIXTURE_ELECTRON = join(CONFIG_ROOT, 'electron.exe');
writeFileSync(FIXTURE_ELECTRON, 'fixture');
process.env.DSH_NOTICE_ELECTRON = FIXTURE_ELECTRON;
// Keep the real node.exe path out of the koffi candidate chain and the runtime
// report: the DSH host resolves koffi via process.resourcesPath, not execPath.
process.execPath = 'C:\\fake\\node.exe';

const results = [];
function check(name, condition, detail) {
  results.push({ name, ok: Boolean(condition), detail });
}

const mod = await import('../../packages/dsh-notice-helper/lib/index.js');

const logs = [];
let registered = null;
const ctx = {
  logger: { warn: (line) => logs.push(line) },
  webServer: {
    register(options) {
      registered = options;
      return () => {};
    },
    getOrigin: () => 'http://127.0.0.1:0',
  },
  effect(fn) {
    fn();
  },
};

mod.apply(ctx);
const server = http.createServer((req, res) => registered.handler(req, res));
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${server.address().port}/dsh-notice-helper`;

async function call(method, path, body) {
  const response = await fetch(`${base}${path}`, {
    method,
    body,
    headers: body ? { 'content-type': 'application/json' } : undefined,
  });
  const text = await response.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: response.status, json, text };
}

{
  const r = await call('GET', '/status');
  const s = r.json ?? {};
  check('status 200', r.status === 200, String(r.status));
  check('electron.available is explicit false', s.electron?.available === false, JSON.stringify(s.electron));
  check('electron.error explains why', typeof s.electron?.error === 'string' && /electron/i.test(s.electron.error), String(s.electron?.error));
  // Without Electron the list must come from the native EnumWindows snapshot
  // instead of the misleading empty BrowserWindow list (0.2.4).
  check('windows is an array', Array.isArray(s.windows), typeof s.windows);
  check('windowsSource names the producer', s.windowsSource === 'native' || s.windowsSource === 'electron', String(s.windowsSource));
  check(
    'windowsError only when the list is empty',
    s.windows.length > 0 ? s.windowsError === undefined : typeof s.windowsError === 'string',
    `len=${s.windows.length} err=${String(s.windowsError)}`,
  );
  check('target null (no window)', s.target === null, JSON.stringify(s.target));

  // 0.2.2 fields: native probe + runtime facts, both honest either way.
  check('native.available is a boolean', typeof s.native?.available === 'boolean', JSON.stringify(s.native));
  check('native available => koffiPath, unavailable => error', s.native?.available === true ? typeof s.native?.koffiPath === 'string' && s.native.koffiPath.length > 0 && s.native?.error === null : typeof s.native?.error === 'string' && s.native.error.length > 0 && s.native?.koffiPath === null, JSON.stringify(s.native));
  check('runtime.electron null outside Electron', s.runtime?.electron === null, String(s.runtime?.electron));
  // Reports the env flag verbatim: a plain node child of the DSH host inherits
  // ELECTRON_RUN_AS_NODE=1, so the flag alone never proves "is Electron".
  check('runtime.electronRunAsNode mirrors the env flag', s.runtime?.electronRunAsNode === Boolean(process.env.ELECTRON_RUN_AS_NODE), String(s.runtime?.electronRunAsNode));
  check('runtime identifies this process', s.runtime?.node === process.version.slice(1) && s.runtime?.execPath === process.execPath && s.runtime?.platform === process.platform && s.runtime?.arch === process.arch, JSON.stringify(s.runtime));
  check('runtime.resourcesPath null without Electron', s.runtime?.resourcesPath === null, String(s.runtime?.resourcesPath));

  // 0.3.0: card diagnostics are honest; the card itself is disabled in tests.
  check('card.available is a boolean', typeof s.card?.available === 'boolean', JSON.stringify(s.card));
  check(
    'card path/error are mutually exclusive',
    s.card?.available === true
      ? typeof s.card?.electronPath === 'string' && s.card?.electronError === null
      : s.card?.electronPath === null && typeof s.card?.electronError === 'string',
    JSON.stringify({ path: s.card?.electronPath, error: s.card?.electronError }),
  );
}

// --- 0.2.5: a fresh host accepts a page-report before any real event --------
{
  const r = await call(
    'POST',
    '/event',
    JSON.stringify({
      event: 'page-report',
      data: {
        stage: 'apply',
        source: null,
        probe: [{ name: 'sessions.list', exists: true, hasGetSnapshot: true, snapshotType: 'object', itemCount: 0 }],
        ctxFlags: { sessions: true, sessionsList: true, uiSession: false },
        sample: null,
      },
    }),
  );
  check(
    'page-report accepted on a fresh host',
    r.status === 200 && r.json?.ok === true && r.json?.event === 'page-report',
    r.text,
  );
  const s = (await call('GET', '/status')).json;
  check('page-report stores /status.page.stage', s.page?.stage === 'apply' && typeof s.page?.at === 'number', JSON.stringify(s.page));
  check('page-report stores one pageLog entry', Array.isArray(s.pageLog) && s.pageLog.length === 1, JSON.stringify(s.pageLog));
  check('page-report leaves lastEvent null', s.lastEvent === null, JSON.stringify(s.lastEvent));
  check(
    'page-report does not invent flash/sound history',
    s.lastFlash === null && s.lastSound === null,
    JSON.stringify({ lastFlash: s.lastFlash, lastSound: s.lastSound }),
  );
}

let attentionMode = null;
{
  const r = await call('POST', '/event', JSON.stringify({ event: 'attention', count: 1, title: '测试' }));
  const b = r.json ?? {};
  check('attention answered with 200', r.status === 200, String(r.status));
  check('attention reports a backend enum', ['electron', 'native', 'none'].includes(b.backend), String(b.backend));
  // Whatever this process can do, the verdict must be internally consistent —
  // and when the flash fails it must carry a reason instead of a silent false.
  check('flash verdict is consistent', b.flash === true ? !b.reason : typeof b.reason === 'string' && b.reason.length > 0, JSON.stringify({ flash: b.flash, reason: b.reason }));
  check('flash flips only with a real backend', b.flash !== true || b.backend !== 'none', `${b.flash}/${b.backend}`);
  // 0.4.0 adds the `file` mode (PlaySoundW); all three mean "a call happened".
  check('sound mode consistent with soundOk', (b.soundOk === true) === (b.sound === 'native' || b.sound === 'webaudio' || b.sound === 'file'), `${b.sound}/${b.soundOk}`);
  check('sound never claims more than it did', b.soundOk !== true || b.sound !== 'silent', String(b.sound));
  check('card answer is {spawned:false, reason:disabled} in self-check', b.card?.spawned === false && b.card?.reason === 'disabled', JSON.stringify(b.card));
  attentionMode = { sound: b.sound, backend: b.backend };
}

{
  const r = await call('GET', '/status');
  const s = r.json ?? {};
  check('status.lastEvent recorded after the attempt', s.lastEvent?.event === 'attention', JSON.stringify(s.lastEvent));
  check('status.lastFlash mirrors the attempt', typeof s.lastFlash === 'object' && s.lastFlash !== null && typeof s.lastFlash.ok === 'boolean', JSON.stringify(s.lastFlash));
  check('status.lastSound.mode mirrors the attempt', s.lastSound?.mode === attentionMode.sound, `${s.lastSound?.mode} vs ${attentionMode.sound}`);
  check('status.lastError only explains an unsuccessful run', Boolean(s.lastError) === (s.lastFlash?.ok !== true), `${s.lastError} / flash=${s.lastFlash?.ok}`);
}

{
  const r = await call('POST', '/event', JSON.stringify({ event: 'clear' }));
  check('clear still answers 200', r.status === 200, String(r.status));
  check('clear returns a boolean ok + backend', typeof r.json?.ok === 'boolean' && ['electron', 'native', 'none'].includes(r.json?.backend), r.text);
}

// --- 0.2.5: page-half self-report is stored, never presented ---------------
{
  const before = (await call('GET', '/status')).json;
  const r = await call(
    'POST',
    '/event',
    JSON.stringify({
      event: 'page-report',
      data: {
        stage: 'apply',
        source: null,
        probe: [{ name: 'sessions.list', exists: true, hasGetSnapshot: true, snapshotType: 'object', itemCount: 0 }],
        ctxFlags: { sessions: true, sessionsList: true, uiSession: false },
        sample: null,
      },
    }),
  );
  check(
    'page-report answers 200 + ok + event',
    r.status === 200 && r.json?.ok === true && r.json?.event === 'page-report',
    r.text,
  );

  const s = (await call('GET', '/status')).json;
  check(
    'status.page stores the latest report with an at stamp',
    s.page?.stage === 'apply' && typeof s.page?.at === 'number' && s.page?.ctxFlags?.sessionsList === true,
    JSON.stringify(s.page),
  );
  check(
    'status.pageLog keeps the earlier report and appends the new one',
    Array.isArray(s.pageLog) && s.pageLog.length === 2 && s.pageLog[0]?.stage === 'apply' && s.pageLog[1]?.stage === 'apply',
    JSON.stringify(s.pageLog.map((entry) => entry.stage)),
  );
  check(
    'page-report never touches lastEvent/lastFlash/lastSound',
    JSON.stringify(s.lastEvent) === JSON.stringify(before.lastEvent) &&
      JSON.stringify(s.lastFlash) === JSON.stringify(before.lastFlash) &&
      JSON.stringify(s.lastSound) === JSON.stringify(before.lastSound),
    JSON.stringify({ lastEvent: s.lastEvent, lastFlash: s.lastFlash, lastSound: s.lastSound }),
  );

  for (let index = 0; index < 12; index += 1) {
    await call(
      'POST',
      '/event',
      JSON.stringify({ event: 'page-report', data: { stage: 'flush', source: 'sessions.list', items: index, keys: [`s${index}`] } }),
    );
  }
  const after = (await call('GET', '/status')).json;
  check(
    'pageLog is a ring buffer capped at 10',
    Array.isArray(after.pageLog) &&
      after.pageLog.length === 10 &&
      after.pageLog[0]?.items === 2 &&
      after.pageLog[9]?.items === 11,
    JSON.stringify(after.pageLog.map((entry) => entry.items)),
  );
  check(
    'status.page mirrors the newest report',
    after.page?.stage === 'flush' && after.page?.items === 11,
    JSON.stringify(after.page),
  );
  check(
    'page-report leaves lastEvent alone after many reports',
    JSON.stringify(after.lastEvent) === JSON.stringify(before.lastEvent),
    JSON.stringify(after.lastEvent),
  );

  const badArray = await call('POST', '/event', JSON.stringify({ event: 'page-report', data: [] }));
  check(
    'page-report rejects non-object data',
    badArray.status === 200 && badArray.json?.ok === false && badArray.json?.reason === 'bad-request',
    badArray.text,
  );
  const missing = await call('POST', '/event', JSON.stringify({ event: 'page-report' }));
  check(
    'page-report requires a data object',
    missing.status === 200 && missing.json?.ok === false && missing.json?.reason === 'bad-request',
    missing.text,
  );
}

check('logs go through ctx.logger, not console', logs.length > 0 && logs.every((line) => line.startsWith('[dsh-notice-helper]')), JSON.stringify(logs.slice(0, 3)));

const finalStatus = (await call('GET', '/status')).json;
await new Promise((resolve) => server.close(resolve));

try {
  rmSync(CONFIG_ROOT, { recursive: true, force: true });
} catch {
  // best effort
}

const failed = results.filter((r) => !r.ok);
const lines = results.map((r) => `${r.ok ? 'PASS' : 'FAIL'}  ${r.name}  [${r.detail}]`);
const summary = `${results.length - failed.length}/${results.length} checks passed`;
for (const line of lines) console.log(line);
console.log(`\n${summary}`);
const sample = `\nsample /status (real presenter, plain node, no electron):\n${JSON.stringify(finalStatus, null, 2)}`;
console.log(sample);
writeFileSync(LOG_PATH, [...lines, '', summary, sample, ''].join('\n'), 'utf8');
console.log(`log: ${LOG_PATH}`);
process.exit(failed.length === 0 ? 0 : 1);
