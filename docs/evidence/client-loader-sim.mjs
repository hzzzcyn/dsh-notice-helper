// Offline check of the DSH page-half ABI for lib/client.js.
//
// The host does NOT import this file as an ES module: it loads it as a plain
// script, so the file must self-register on `window.__ModuleLoader__` and export
// through `module.exports`. This script proves that against the REAL file:
//
//   1. the text has no top-level `import` / `export`;
//   2. running it as a classic script (node:vm, no ESM wrapper) calls
//      `__ModuleLoader__.load()` exactly once with our id;
//   3. the factory takes `require`, returns `{ name, inject, apply }`;
//   4. a fake ctx (sessions.list.getSnapshot) drives one real-ish flush that
//      POSTs `/dsh-notice-helper/event` with a JSON body;
//   5. dispose() unsubscribes and stops posting;
//   6. the Notification fallback: a reply with `ok:false`, an unreachable
//      route, a `denied` permission, and the one-shot `requestPermission()`
//      prompt all behave (silent, one per attention batch, never on `clear`).
//
// Usage: node docs/evidence/client-loader-sim.mjs   (log -> client-loader-sim.log)
import { readFileSync, writeFileSync } from 'node:fs';
import { runInThisContext } from 'node:vm';
import { fileURLToPath } from 'node:url';

const CLIENT_PATH = fileURLToPath(
  new URL('../../packages/dsh-notice-helper/lib/client.js', import.meta.url),
);
const LOG_PATH = fileURLToPath(new URL('./client-loader-sim.log', import.meta.url));

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail: String(detail) });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  [${detail}]` : ''}`);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Console output of the plugin is evidence too: keep it for the log.
const realFetch = globalThis.fetch;
const warnings = [];
const originalWarn = console.warn;
console.warn = (...args) => {
  warnings.push(args.map((a) => (a instanceof Error ? `${a.name}: ${a.message}` : String(a))).join(' '));
};

const source = readFileSync(CLIENT_PATH, 'utf8');

// --- 0. the text itself must not be ESM ------------------------------------
check(
  'no top-level import/export in source text',
  !/^[ \t]*(?:import|export)[ \t]/m.test(source),
  'regex /^[ \\t]*(?:import|export)[ \\t]/m has no match',
);
check(
  'source ends with `return module.exports`',
  /return\s+module\.exports;\s*\}\s*,?\s*\}\s*\)\s*;\s*$/.test(source),
  source.trim().slice(-40).replace(/\s+/g, ' '),
);

// --- 1. fake global loader, then run the real file as a classic script -----
let captured = null;
let loadCalls = 0;
globalThis.window = {
  __ModuleLoader__: {
    load: (cfg) => {
      loadCalls += 1;
      captured = cfg;
    },
  },
};

let runError = null;
try {
  // runInThisContext = plain script scope: an `export`/`import` here would be a
  // SyntaxError, so a clean run is itself proof the file is not an ES module.
  runInThisContext(source, { filename: CLIENT_PATH });
} catch (err) {
  runError = err;
}
check('file executes as a classic script', runError === null, runError ? `${runError.name}: ${runError.message}` : 'no SyntaxError');
check('__ModuleLoader__.load called exactly once', loadCalls === 1, `calls=${loadCalls}`);
check('cfg.id === "dsh-notice-helper"', captured?.id === 'dsh-notice-helper', String(captured?.id));
check('cfg.factory is a function', typeof captured?.factory === 'function', typeof captured?.factory);
check('factory declares `require` (ModuleLoader ABI)', (captured?.factory?.length ?? 0) >= 1, `arity=${captured?.factory?.length}`);

// --- 2. factory -> module.exports -----------------------------------------
const requireCalls = [];
let mod = null;
try {
  mod = captured.factory((name) => {
    requireCalls.push(name);
    return {};
  });
} catch (err) {
  check('factory runs without throwing', false, `${err.name}: ${err.message}`);
}
check('factory returns an object', mod !== null && typeof mod === 'object', typeof mod);
check('exports.name === "dsh-notice-helper"', mod?.name === 'dsh-notice-helper', String(mod?.name));
// 0.5.0: the settings page needs the `slots` service, so the declared inject
// list grew by exactly one entry (order kept: the two observation services
// first, the new one appended). See docs/DECISIONS.md D12.
check(
  'exports.inject === ["sessions","uiSession","slots"]',
  JSON.stringify(mod?.inject) === '["sessions","uiSession","slots"]',
  JSON.stringify(mod?.inject),
);
check('exports.apply is a function', typeof mod?.apply === 'function', typeof mod?.apply);
check('factory does not require() anything (no UI deps)', requireCalls.length === 0, `calls=${JSON.stringify(requireCalls)}`);

// --- 3. drive one real flush with a fake ctx ------------------------------
const posted = [];
globalThis.fetch = (url, options) => {
  posted.push({ url, options });
  return Promise.resolve({ ok: true, status: 202 });
};

const listeners = new Set();
let listState = { ids: [], byId: {} };
const sessionsList = {
  getSnapshot: () => listState,
  subscribe: (fn) => {
    listeners.add(fn);
    return () => listeners.delete(fn);
  },
};
let disposeHook = null;
const ctx = {
  sessions: { list: sessionsList },
  on: (event, fn) => {
    if (event === 'dispose') disposeHook = fn;
  },
};

const dispose = mod.apply(ctx);
check('apply returns a dispose function', typeof dispose === 'function', typeof dispose);
check('apply subscribed to sessions.list', listeners.size === 1, `listeners=${listeners.size}`);
check('apply registered a dispose hook', typeof disposeHook === 'function', typeof disposeHook);

listState = {
  ids: ['s1'],
  byId: { s1: { id: 's1', title: '装载器自检', pendingInteraction: 'approval' } },
};
for (const fn of listeners) fn();
await sleep(450); // > 300 ms debounce

const eventOf = (entry) => {
  try {
    return JSON.parse(entry.options.body).event;
  } catch {
    return null;
  }
};
const realPosts = () => posted.filter((entry) => eventOf(entry) !== 'page-report');
const pageReports = () => posted.filter((entry) => eventOf(entry) === 'page-report');

check(
  'exactly one real fetch after the debounce window',
  realPosts().length === 1,
  `posted=${posted.length}, real=${realPosts().length}`,
);
const call = realPosts()[0];
check('fetch url is the same-origin endpoint', call?.url === '/dsh-notice-helper/event', String(call?.url));
check('fetch is a POST', call?.options?.method === 'POST', String(call?.options?.method));
check('fetch keeps the request alive', call?.options?.keepalive === true, String(call?.options?.keepalive));
check(
  'fetch sends JSON content-type',
  call?.options?.headers?.['content-type'] === 'application/json',
  JSON.stringify(call?.options?.headers),
);

let body = null;
let bodyError = null;
try {
  body = JSON.parse(call?.options?.body);
} catch (err) {
  bodyError = err;
}
check('body is valid JSON', body !== null, bodyError ? `${bodyError.name}: ${bodyError.message}` : typeof call?.options?.body);
check('body.event === "attention"', body?.event === 'attention', String(body?.event));
check('body.kind === "approval"', body?.kind === 'approval', String(body?.kind));
check('body.title comes from the session', body?.title === '装载器自检', String(body?.title));
check('body.count === 1', body?.count === 1, String(body?.count));
check('body.ts is a number', typeof body?.ts === 'number', typeof body?.ts);

// --- 3b. the page-half self-report (0.2.5) --------------------------------
const reports = pageReports().map((entry) => JSON.parse(entry.options.body));
const reportOf = (stage) => reports.find((entry) => entry.data?.stage === stage);
const stages = reports.map((entry) => entry.data?.stage);

check(
  'diagnostics: every report is a keepalive POST on the event route',
  reports.length >= 3 &&
    pageReports().every(
      (entry) =>
        entry.url === '/dsh-notice-helper/event' &&
        entry.options.method === 'POST' &&
        entry.options.keepalive === true,
    ),
  `reports=${reports.length}`,
);
check(
  'diagnostics: apply + installed + flush all reported',
  ['apply', 'installed', 'flush'].every((stage) => stages.includes(stage)),
  stages.join(','),
);
check(
  'diagnostics: apply report carries all 4 probes',
  Array.isArray(reportOf('apply')?.data.probe) && reportOf('apply').data.probe.length === 4,
  JSON.stringify(reportOf('apply')?.data.probe?.map((p) => p.name)),
);
check(
  'diagnostics: ctxFlags only claim the store that exists',
  reportOf('installed')?.data.ctxFlags?.sessions === true &&
    reportOf('installed')?.data.ctxFlags?.sessionsList === true &&
    reportOf('installed')?.data.ctxFlags?.uiSession === false,
  JSON.stringify(reportOf('installed')?.data.ctxFlags),
);
const flushReports = () => reports.filter((entry) => entry.data?.stage === 'flush');
const heavyReport = flushReports().find((entry) => entry.data?.probe);
check(
  'diagnostics: sample reduces the first summary safely',
  heavyReport?.data.sample?.pendingInteraction?.type === 'string' &&
    heavyReport?.data.sample?.keys?.includes('pendingInteraction'),
  JSON.stringify(heavyReport?.data.sample),
);
check(
  'diagnostics: exactly one flush carries the heavy payload',
  flushReports().filter((entry) => entry.data?.probe).length === 1,
  `heavy=${flushReports().filter((e) => e.data?.probe).length}`,
);
check(
  'diagnostics: flush counts one item and names its key',
  reportOf('flush')?.data.items === 1 && reportOf('flush')?.data.keys?.includes('s1'),
  JSON.stringify(reportOf('flush')?.data),
);

// --- 4. dispose stops the subscription ------------------------------------
const postsBeforeDispose = posted.length;
dispose();
check('dispose unsubscribes from the store', listeners.size === 0, `listeners=${listeners.size}`);
listState = {
  ids: ['s2'],
  byId: { s2: { id: 's2', title: '不该再发', pendingInteraction: 'question' } },
};
for (const fn of listeners) fn();
await sleep(450);
check(
  'no fetch after dispose',
  realPosts().length === 1 && posted.length === postsBeforeDispose,
  `posted=${posted.length}, real=${realPosts().length}`,
);

// --- 5. Notification fallback (host half degraded to `none`) --------------
// Each scenario boots a FRESH copy of the plugin, because the permission
// bookkeeping (asked once / granted / warned once) lives in the module scope.

function makeNotification(sink, permission = 'granted') {
  const stats = { requests: 0 };
  function FakeNotification(title, options) {
    sink.push({ title, options: options ?? {} });
    this.title = title;
    this.close = () => {};
  }
  FakeNotification.permission = permission;
  FakeNotification.requestPermission = () => {
    stats.requests += 1;
    return Promise.resolve(FakeNotification.permission === 'denied' ? 'denied' : 'granted');
  };
  return { API: FakeNotification, stats };
}

function freshExports() {
  captured = null;
  runInThisContext(source, { filename: CLIENT_PATH });
  return captured.factory(() => ({}));
}

/**
 * Boot one copy and drive debounced batches.
 * `reply` is the fetch Response stub; `clearAtEnd` appends one empty batch so the
 * plugin posts `clear`; `throwOnFetch` makes the route unreachable.
 */
async function drive({ reply = null, throwOnFetch = false, batches = 1, clearAtEnd = false } = {}) {
  const exportsObj = freshExports();
  let current = { ids: [], byId: {} };
  const listeners = new Set();
  const store = {
    getSnapshot: () => current,
    subscribe: (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
  };
  const fetches = [];
  globalThis.fetch = (url, options) => {
    fetches.push({ url, body: options?.body });
    if (throwOnFetch) throw new Error('host route unreachable (simulated)');
    return reply;
  };
  const dispose = exportsObj.apply({ sessions: { list: store }, on: () => {} });
  for (let index = 0; index < batches; index += 1) {
    current = {
      ids: [`s${index}`],
      byId: { [`s${index}`]: { id: `s${index}`, title: '通知自检', pendingInteraction: 'approval' } },
    };
    for (const fn of listeners) fn();
    await sleep(420); // > 300 ms debounce
  }
  if (clearAtEnd) {
    current = { ids: [], byId: {} };
    for (const fn of listeners) fn();
    await sleep(420);
  }
  dispose();
  return { fetches };
}

const realFetches = (fetches) =>
  fetches.filter((entry) => {
    try {
      return JSON.parse(entry.body).event !== 'page-report';
    } catch {
      return true;
    }
  });

const okFalse = { ok: true, status: 200, json: () => Promise.resolve({ ok: false, reason: 'electron unavailable: Cannot find module' }) };
const okTrue = { ok: true, status: 200, json: () => Promise.resolve({ ok: true, backend: 'native', flash: true }) };

{
  const sink = [];
  const { API, stats } = makeNotification(sink, 'granted');
  globalThis.Notification = API;
  const warnBefore = warnings.length;
  await drive({ reply: okFalse });
  check('notify: ok:false raises exactly one Notification', sink.length === 1, JSON.stringify(sink));
  check('notify: title comes from the session', sink[0]?.title === '通知自检', String(sink[0]?.title));
  check(
    'notify: body present, silent, tagged by kind',
    typeof sink[0]?.options?.body === 'string' &&
      sink[0].options.body.length > 0 &&
      sink[0].options.silent === true &&
      sink[0].options.tag === 'dsh-notice-helper:approval',
    JSON.stringify(sink[0]?.options),
  );
  check('notify: no prompt when permission is granted', stats.requests === 0, `requests=${stats.requests}`);
  check('notify: granted path warns nothing', warnings.length === warnBefore, JSON.stringify(warnings.slice(warnBefore)));
}

{
  const sink = [];
  const { API } = makeNotification(sink, 'granted');
  globalThis.Notification = API;
  await drive({ reply: okTrue });
  check('notify: ok:true stays quiet', sink.length === 0, JSON.stringify(sink));
}

{
  const sink = [];
  const { API } = makeNotification(sink, 'denied');
  globalThis.Notification = API;
  const warnBefore = warnings.length;
  const { fetches } = await drive({ reply: okFalse, batches: 2 });
  check('notify: denied permission skips the popup', sink.length === 0, JSON.stringify(sink));
  check('notify: denied warns exactly once', warnings.length - warnBefore === 1, JSON.stringify(warnings.slice(warnBefore)));
  check(
    'notify: both batches still posted',
    realFetches(fetches).length === 2,
    `fetches=${realFetches(fetches).length}`,
  );
}

{
  const sink = [];
  const { API, stats } = makeNotification(sink, 'default');
  globalThis.Notification = API;
  await drive({ reply: okFalse, batches: 2 });
  check('notify: default permission prompts once', stats.requests === 1, `requests=${stats.requests}`);
  check('notify: grant is reused for later batches', sink.length === 2, JSON.stringify(sink.map((s) => s.title)));
}

{
  const sink = [];
  const { API } = makeNotification(sink, 'granted');
  globalThis.Notification = API;
  await drive({ throwOnFetch: true });
  check('notify: unreachable host falls back to a Notification', sink.length === 1, JSON.stringify(sink));
}

{
  const sink = [];
  const { API } = makeNotification(sink, 'granted');
  globalThis.Notification = API;
  const { fetches } = await drive({ reply: okFalse, clearAtEnd: true });
  const real = realFetches(fetches);
  const clearPost = real[1] ? JSON.parse(real[1].body) : {};
  check(
    'notify: clear still posts to the host',
    real.length === 2 && clearPost.event === 'clear',
    JSON.stringify(real),
  );
  check('notify: clear never raises a Notification', sink.length === 1, JSON.stringify(sink));
}

{
  // No Notification API at all (old WebView): degrade silently, never throw.
  delete globalThis.Notification;
  const warnBefore = warnings.length;
  await drive({ reply: okFalse });
  check('notify: missing Notification API is not an error', warnings.length === warnBefore, JSON.stringify(warnings.slice(warnBefore)));
}

// --- 6. log ---------------------------------------------------------------
console.warn = originalWarn;
delete globalThis.window;
globalThis.fetch = realFetch;
delete globalThis.Notification;

const failed = results.filter((r) => !r.ok);
const log = [
  '# dsh-notice-helper · client loader (page-half ABI) simulation',
  `# at     : ${new Date().toISOString()}`,
  `# node   : ${process.version}`,
  `# file   : packages/dsh-notice-helper/lib/client.js (${Buffer.byteLength(source, 'utf8')} bytes)`,
  `# loader : window.__ModuleLoader__.load -> loadCalls=${loadCalls}, id=${captured?.id}`,
  `# checks : ${results.length - failed.length}/${results.length} passed`,
  '',
  ...results.map((r) => `${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.detail ? `  [${r.detail}]` : ''}`),
  '',
  `## console.warn captured (${warnings.length})`,
  ...(warnings.length ? warnings.map((w) => `  - ${w}`) : ['  (none)']),
  '',
];
writeFileSync(LOG_PATH, log.join('\n'), 'utf8');

console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
console.log(`log: ${LOG_PATH}`);
process.exit(failed.length === 0 ? 0 : 1);
