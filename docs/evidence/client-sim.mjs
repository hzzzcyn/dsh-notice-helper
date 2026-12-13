// Client-half simulation: feed fake DSH snapshots and record what would be posted.
//
// The page half is NOT an ES module (see `client-loader-sim.mjs`): it registers
// itself on `window.__ModuleLoader__`, so load it exactly like the DSH host does.
import { readFileSync, writeFileSync } from 'node:fs';
import { runInThisContext } from 'node:vm';
import { fileURLToPath } from 'node:url';

const LOG_PATH = fileURLToPath(new URL('./client-sim.log', import.meta.url));

const CLIENT_PATH = fileURLToPath(
  new URL('../../packages/dsh-notice-helper/lib/client.js', import.meta.url),
);
let captured = null;
globalThis.window = {
  __ModuleLoader__: {
    load: (cfg) => {
      captured = cfg;
    },
  },
};
runInThisContext(readFileSync(CLIENT_PATH, 'utf8'), { filename: CLIENT_PATH });
const { apply, inject, __test: topTest } = captured.factory(() => {
  throw new Error('client half must not require() anything');
});

const posted = [];
globalThis.fetch = (url, options) => {
  posted.push({ url, options });
  return Promise.resolve({ ok: true, status: 204 });
};

const eventOf = (entry) => {
  try {
    return JSON.parse(entry.options.body).event;
  } catch {
    return null;
  }
};
// 0.13.0: the card answer bridge polls GET /status once a second; those
// calls carry no body, so eventOf() already returns null for them. Exclude
// them explicitly the same way page-report is excluded.
const isStatusPoll = (entry) => entry.url === '/dsh-notice-helper/status' && entry.options.method !== 'POST';
const realCalls = () => posted.filter((entry) => eventOf(entry) !== 'page-report' && !isStatusPoll(entry));
const reportBodies = () =>
  posted
    .filter((entry) => eventOf(entry) === 'page-report')
    .map((entry) => JSON.parse(entry.options.body));

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function makeStore(read) {
  const listeners = new Set();
  return {
    getSnapshot: read,
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    emit() {
      for (const fn of listeners) fn();
    },
    listenerCount: () => listeners.size,
  };
}

const results = [];
function check(name, condition, detail) {
  results.push({ name, ok: Boolean(condition), detail });
}

// --- case 1: real 0.2.x shape (ctx.sessions.list) ---------------------------
let listState = {
  ids: ['s1'],
  byId: { s1: { id: 's1', title: '整理文档', pendingInteraction: undefined } },
};
const sessionsStore = makeStore(() => listState);
const ctx = { sessions: { list: sessionsStore } };

const dispose = apply(ctx);
check('inject declares sessions', Array.isArray(inject) && inject.includes('sessions'), String(inject));

sessionsStore.emit();
await sleep(400);
check('no event while nothing pending', realCalls().length === 0, `real=${realCalls().length}`);
check(
  'diagnostics reported even with nothing pending',
  reportBodies().some((entry) => entry.data?.stage === 'apply') &&
    reportBodies().some((entry) => entry.data?.stage === 'installed') &&
    reportBodies().some((entry) => entry.data?.stage === 'flush'),
  reportBodies().map((entry) => entry.data?.stage).join(','),
);

listState = {
  ids: ['s1'],
  byId: { s1: { id: 's1', title: '整理文档', pendingInteraction: 'approval' } },
};
sessionsStore.emit();
await sleep(400);
check('attention on new pending key', realCalls().length === 1, `real=${realCalls().length}`);
const attentionCall = realCalls()[0];
if (attentionCall) {
  const body = JSON.parse(attentionCall.options.body);
  check('attention url is same-origin path', attentionCall.url === '/dsh-notice-helper/event', attentionCall.url);
  check('attention has no no-cors mode', attentionCall.options.mode === undefined, String(attentionCall.options.mode));
  check('attention content-type json', attentionCall.options.headers?.['content-type'] === 'application/json', JSON.stringify(attentionCall.options.headers));
  check('attention method POST', attentionCall.options.method === 'POST', attentionCall.options.method);
  check('attention event=attention', body.event === 'attention', body.event);
  check('attention kind=approval', body.kind === 'approval', String(body.kind));
  check('attention title from session', body.title === '整理文档', String(body.title));
  check('attention count=1', body.count === 1, String(body.count));
  check('attention ts is a number', typeof body.ts === 'number', typeof body.ts);
}

const reports1 = reportBodies();
const lastStage = (stage) => reports1.filter((entry) => entry.data?.stage === stage).at(-1);
const allFlushes = reports1.filter((entry) => entry.data?.stage === 'flush');
const heavyFlushes = allFlushes.filter((entry) => entry.data?.probe);
const firstFlush = heavyFlushes[0];
const probes1 = firstFlush?.data.probe ?? [];
const probeOf = (name) => probes1.find((entry) => entry.name === name);
check(
  'diagnostics: 4 probes, sessions.list readable',
  probes1.length === 4 &&
    probeOf('sessions.list')?.hasGetSnapshot === true &&
    probeOf('sessions.list')?.snapshotType === 'object' &&
    probeOf('sessions.list')?.itemCount === 1 &&
    probeOf('uiSession.pendingInteractions')?.exists === false,
  JSON.stringify(probes1),
);
check(
  'diagnostics: ctxFlags reflect the real ctx',
  lastStage('installed')?.data.ctxFlags?.sessions === true &&
    lastStage('installed')?.data.ctxFlags?.sessionsList === true &&
    lastStage('installed')?.data.ctxFlags?.uiSession === false &&
    lastStage('installed')?.data.ctxFlags?.uiSessionPendingInteractions === false,
  JSON.stringify(lastStage('installed')?.data.ctxFlags),
);
check(
  'diagnostics: flush reports the pending key',
  lastStage('flush')?.data.items === 1 && lastStage('flush')?.data.keys?.includes('s1'),
  JSON.stringify(lastStage('flush')?.data),
);
check(
  'diagnostics: sample shows the pending string',
  firstFlush?.data.sample?.pendingInteraction?.type === 'string' &&
    firstFlush?.data.sample?.pendingInteraction?.preview === '"approval"',
  JSON.stringify(firstFlush?.data.sample),
);
check(
  'diagnostics: only one flush carries the heavy payload',
  heavyFlushes.length === 1 && allFlushes.length > heavyFlushes.length,
  `heavy=${heavyFlushes.length} light=${allFlushes.length - heavyFlushes.length}`,
);
check(
  'diagnostics: reports are keepalive and never awaited',
  reports1.length >= 3 && reports1.every((entry) => entry.ts > 0) && posted
    .filter((entry) => eventOf(entry) === 'page-report')
    .every((entry) => entry.options.keepalive === true && entry.options.method === 'POST'),
  `reports=${reports1.length}`,
);

listState = {
  ids: ['s1'],
  byId: { s1: { id: 's1', title: '整理文档', pendingInteraction: undefined } },
};
sessionsStore.emit();
await sleep(400);
check('clear when count returns to zero', realCalls().length === 2, `real=${realCalls().length}`);
const clearCall = realCalls()[1];
if (clearCall) {
  const body = JSON.parse(clearCall.options.body);
  check('clear event', body.event === 'clear' && body.count === 0, JSON.stringify(body));
}

// second emit of the same state must not post again
sessionsStore.emit();
await sleep(400);
check('no duplicate after unchanged snapshot', realCalls().length === 2, `real=${realCalls().length}`);

dispose();
check('dispose unsubscribes', sessionsStore.listenerCount() === 0, `listeners=${sessionsStore.listenerCount()}`);

// --- case 2: documented probe 1 (uiSession.pendingInteractions, Map) --------
posted.length = 0;
let pendingMap = new Map();
const pendingStore = makeStore(() => pendingMap);
const ctx2 = {
  uiSession: { pendingInteractions: pendingStore },
  sessions: {
    list: makeStore(() => ({ ids: ['s2'], byId: { s2: { id: 's2', title: '线上审批' } } })),
  },
};
const dispose2 = apply(ctx2);
pendingMap = new Map([['s2', new Map([['approval:42', { key: 'approval:42', kind: 'approval' }]])]]);
pendingStore.emit();
await sleep(400);
check('probe1 map produces attention', realCalls().length === 1, `real=${realCalls().length}`);
const probe1Call = realCalls()[0];
if (probe1Call) {
  const body = JSON.parse(probe1Call.options.body);
  check('probe1 title lookup', body.title === '线上审批', String(body.title));
  check('probe1 count', body.count === 1, String(body.count));
}
const installed2 = reportBodies().filter((entry) => entry.data?.stage === 'installed').at(-1);
check(
  'diagnostics: probe1 wins when uiSession exposes it',
  installed2?.data.source === 'uiSession.pendingInteractions' &&
    installed2?.data.probe?.find((entry) => entry.name === 'uiSession.pendingInteractions')?.hasGetSnapshot === true,
  JSON.stringify(installed2?.data.source),
);
dispose2();

// --- case 3: never throws with a hostile context ----------------------------
// apply() must not throw on hostile contexts; the returned disposers are
// captured so the bridges these calls install do not leak poll chains into
// later timing-sensitive cases (pre-existing fixture gap, see 0.14.0).
let threw = false;
const reportsBeforeHostile = reportBodies().length;
try {
  const d1 = apply(undefined);
  if (typeof d1 === 'function') d1();
  const d2 = apply({ get uiSession() { throw new Error('boom'); } });
  if (typeof d2 === 'function') d2();
} catch (err) {
  threw = true;
}
check('apply never throws', threw === false, String(threw));
const hostileReports = reportBodies().slice(reportsBeforeHostile);
check(
  'diagnostics: hostile ctx still reports apply safely',
  hostileReports.filter((entry) => entry.data?.stage === 'apply').length === 2 &&
    hostileReports.every((entry) => Array.isArray(entry.data?.probe) && entry.data.probe.length === 4),
  JSON.stringify(hostileReports.map((entry) => entry.data?.stage)),
);

// --- case 4: theme source chain + view geometry (0.11.0 D4/D2) -------------
{
  const test = captured.factory(() => {
    throw new Error('client half must not require() anything');
  }).__test;
  const { detectTheme, detectThemeInfo, resetThemeCache, viewInfo, THEME_ATTR } = test;

  check('theme: attribute name is the DSH dark-theme token', THEME_ATTR === 'data-ds-dark-theme', String(THEME_ATTR));

  // 0.11.0 D4: {theme, source} is the contract. `attr` = read from the DOM now,
  // `cache` = the last successful read (a re-rendered/blank body keeps it),
  // `system` = nothing to go on, so let the card follow the OS.
  resetThemeCache();
  delete globalThis.document;
  const firstMiss = detectThemeInfo();
  check(
    'theme: first miss (no document) -> system/system',
    firstMiss.theme === 'system' && firstMiss.source === 'system',
    JSON.stringify(firstMiss),
  );

  const withBody = (body) => {
    globalThis.document = { body };
    return detectThemeInfo();
  };
  const darkBody = { hasAttribute: (name) => name === 'data-ds-dark-theme' };
  const lightBody = { hasAttribute: () => false };
  const throwingBody = {
    hasAttribute() {
      throw new Error('detached');
    },
  };
  const dark = withBody(darkBody);
  check('theme: body carrying the token -> dark/attr', dark.theme === 'dark' && dark.source === 'attr', JSON.stringify(dark));
  const light = withBody(lightBody);
  check('theme: body without the token -> light/attr', light.theme === 'light' && light.source === 'attr', JSON.stringify(light));
  const cachedMiss = withBody(null);
  check(
    'theme: after a successful read, a miss -> light/cache',
    cachedMiss.theme === 'light' && cachedMiss.source === 'cache',
    JSON.stringify(cachedMiss),
  );
  const cachedThrow = withBody(throwingBody);
  check(
    'theme: a throwing DOM read after a hit -> light/cache',
    cachedThrow.theme === 'light' && cachedThrow.source === 'cache',
    JSON.stringify(cachedThrow),
  );
  resetThemeCache();
  const freshThrow = withBody(throwingBody);
  check(
    'theme: a throwing DOM read with no cache -> system/system',
    freshThrow.theme === 'system' && freshThrow.source === 'system',
    JSON.stringify(freshThrow),
  );
  const fallback = withBody({ getAttribute: (name) => (name === 'data-ds-dark-theme' ? '' : null) });
  check(
    'theme: getAttribute fallback when hasAttribute is missing',
    fallback.theme === 'dark' && fallback.source === 'attr',
    JSON.stringify(fallback),
  );
  resetThemeCache();
  const resetMiss = withBody(null);
  check(
    'theme: resetThemeCache() drops the cached theme (body-less document -> system/system)',
    resetMiss.theme === 'system' && resetMiss.source === 'system',
    JSON.stringify(resetMiss),
  );
  check('theme: detectTheme still returns just the theme name', detectTheme() === 'system', String(detectTheme()));

  // 0.11.0 D2/D4: the client describes the renderer's screen work area so the
  // router can anchor a page card without native window bounds. Anything it
  // cannot state honestly stays null instead of a guessed rectangle.
  const viewNone = viewInfo();
  check('view: no window.screen -> null', viewNone === null, JSON.stringify(viewNone));
  globalThis.window.screen = { availLeft: -1920, availTop: 0, availWidth: 1920, availHeight: 1040 };
  globalThis.window.screenX = -1600;
  globalThis.window.screenY = 40;
  globalThis.window.devicePixelRatio = 1.5;
  const view = viewInfo();
  check(
    'view: work-area rect is reported',
    view?.availLeft === -1920 && view?.availTop === 0 && view?.availWidth === 1920 && view?.availHeight === 1040,
    JSON.stringify(view),
  );
  check(
    'view: window offset and dpr come along',
    view?.screenX === -1600 && view?.screenY === 40 && view?.devicePixelRatio === 1.5,
    JSON.stringify(view),
  );
  globalThis.window.screen = { availLeft: 0, availTop: 0, availWidth: 0, availHeight: 1080 };
  check('view: zero width is rejected, not repaired', viewInfo() === null, JSON.stringify(viewInfo()));
  globalThis.window.screen = { availLeft: 0, availTop: 0, availWidth: 1920 };
  check('view: missing height is rejected', viewInfo() === null, JSON.stringify(viewInfo()));
  globalThis.window.screen = { availLeft: 0, availTop: 0, availWidth: 1920, availHeight: 1080 };
  delete globalThis.window.screenX;
  delete globalThis.window.screenY;
  delete globalThis.window.devicePixelRatio;
  const bare = viewInfo();
  check(
    'view: unknown screenX/dpr stay null (never 0)',
    bare?.screenX === null && bare?.screenY === null && bare?.devicePixelRatio === null,
    JSON.stringify(bare),
  );

  // Attention only fires on a *newly added* pending item (the snapshot at
  // install time is the baseline), so start idle and add one, then wait out
  // DEBOUNCE_MS. The payload must carry both the resolved theme source and the
  // view the router can anchor to.
  // Older cases already posted attention events; pick this session's own one.
  const attentionBody = (sessionId) =>
    realCalls()
      .filter((entry) => eventOf(entry) === 'attention')
      .map((entry) => JSON.parse(entry.options.body))
      .filter((parsed) => parsed.sessionId === sessionId)
      .pop() ?? {};

  resetThemeCache();
  globalThis.document = { body: lightBody };
  globalThis.window.screen = { availLeft: 0, availTop: 0, availWidth: 2560, availHeight: 1400 };
  let s1State = { byId: { base: { id: 'base', title: 'idle' } } };
  const store = makeStore(() => s1State);
  const dispose = apply({
    sessions: { list: store },
    on: () => () => {},
    log: () => {},
  });
  s1State = { byId: { ...s1State.byId, s1: { id: 's1', title: 'A', pendingInteraction: 'approval' } } };
  store.emit();
  await sleep(420);
  dispose();
  const body = attentionBody('s1');
  check(
    'theme: attention payload carries theme + themeSource=attr',
    body.theme === 'light' && body.themeSource === 'attr',
    JSON.stringify({ theme: body.theme, themeSource: body.themeSource }),
  );
  check(
    'view: attention payload carries the work-area view',
    body.view?.availWidth === 2560 && body.view?.availHeight === 1400,
    JSON.stringify(body.view),
  );

  // A fresh page load (new module instance, empty theme cache) with no DOM at
  // all: that client must say system/system rather than the other instance's
  // cached light. `resetThemeCache` only clears its own module instance, so a
  // second factory call is the honest way to model a new renderer.
  const cold = captured.factory(() => {
    throw new Error('client half must not require() anything');
  });
  cold.__test.resetThemeCache();
  delete globalThis.document;
  delete globalThis.window.screen;
  let s2State = { byId: { base: { id: 'base', title: 'idle' } } };
  const store2 = makeStore(() => s2State);
  const dispose2 = cold.apply({
    sessions: { list: store2 },
    on: () => () => {},
    log: () => {},
  });
  s2State = { byId: { ...s2State.byId, s2: { id: 's2', title: 'B', pendingInteraction: 'approval' } } };
  store2.emit();
  await sleep(420);
  dispose2();
  const body2 = attentionBody('s2');
  check(
    'theme: no document at all -> payload system/system',
    body2.theme === 'system' && body2.themeSource === 'system',
    JSON.stringify({ theme: body2.theme, themeSource: body2.themeSource }),
  );
  check('view: no window.screen at all -> payload view null', body2.view === null, JSON.stringify(body2.view));
}

// --- case 5: card.prewarm switch helpers (0.8.0) ----------------------------
{
  const test = captured.factory(() => {
    throw new Error('client half must not require() anything');
  }).__test;

  const off = test.toggleCardPrewarm({ card: { ttlMs: 8000, suppressWhenFocused: true, prewarm: true } });
  check(
    'prewarm: toggleCardPrewarm turns it off',
    off.card.prewarm === false && off.card.suppressWhenFocused === true && off.card.ttlMs === 8000,
    JSON.stringify(off.card),
  );
  const on = test.toggleCardPrewarm(off);
  check('prewarm: toggleCardPrewarm turns it back on', on.card.prewarm === true, JSON.stringify(on.card));

  const patchOn = test.buildPatch(
    { enabled: { flash: true, sound: true, card: true }, sounds: {}, card: { ttlMs: 8000, suppressWhenFocused: true, prewarm: false } },
    { enabled: { flash: true, sound: true, card: true }, sounds: {}, card: { ttlMs: 8000, suppressWhenFocused: true, prewarm: true } },
  );
  check('prewarm: buildPatch carries a prewarm flip', patchOn?.card?.prewarm === false, JSON.stringify(patchOn));

  const patchQuiet = test.buildPatch(
    { enabled: { flash: true, sound: true, card: true }, sounds: {}, card: { ttlMs: 8000, suppressWhenFocused: true, prewarm: true } },
    { enabled: { flash: true, sound: true, card: true }, sounds: {}, card: { ttlMs: 8000, suppressWhenFocused: true, prewarm: true } },
  );
  check('prewarm: an unchanged switch sends no patch', patchQuiet === null || patchQuiet.card === undefined, JSON.stringify(patchQuiet));

  const missing = test.normalizeConfig({ card: { ttlMs: 5000 } });
  check('prewarm: a config without the key reads as on', missing.card.prewarm === true, JSON.stringify(missing.card));
  const explicitOff = test.normalizeConfig({ card: { ttlMs: 5000, prewarm: false } });
  check('prewarm: an explicit false survives normalize', explicitOff.card.prewarm === false, JSON.stringify(explicitOff.card));
}

// --- case 6: green-dot completion edge + coexistence with pending (0.9.0) ---
{
  posted.length = 0;
  const test = captured.factory(() => {
    throw new Error('client half must not require() anything');
  }).__test;

  check(
    'completionIds reads Map green dots only',
    test.completionIds(
      new Map([
        ['a', { completionUnread: true }],
        ['b', { completionUnread: false }],
        ['c', {}],
      ]),
    ).size === 1,
    String(test.completionIds(new Map([['a', { completionUnread: true }]])).size),
  );
  check(
    'completionIds reads object snapshots too',
    test.completionIds({ x: { completionUnread: true }, y: { completionUnread: 1 } }).size === 1,
    'object snapshot',
  );
  check(
    'completion sound kinds reuse existing scenarios',
    test.COMPLETION_SOUND_KIND.success === 'complete' && test.COMPLETION_SOUND_KIND.failed === 'failed',
    JSON.stringify(test.COMPLETION_SOUND_KIND),
  );

  let statusMap = new Map([
    ['s-pre', { running: false, completionUnread: true }],
    ['s-live', { running: true, completionUnread: false }],
  ]);
  const statusStore = makeStore(() => statusMap);
  let pendingMap = new Map([
    ['s-pending', new Map([['approval:1', { key: 'approval:1', kind: 'approval' }]])],
  ]);
  const pendingStore = makeStore(() => pendingMap);
  const ctx3 = {
    uiSession: { sessionStatus: statusStore, pendingInteractions: pendingStore },
    sessions: {
      list: makeStore(() => ({
        byId: {
          's-pre': { id: 's-pre', title: '既有绿点' },
          's2': { id: 's2', title: '写完的代码' },
          's-pending': { id: 's-pending', title: '待授权会话' },
        },
      })),
    },
    on: () => () => {},
  };
  const dispose3 = apply(ctx3);
  check('inject still declares uiSession', inject.includes('uiSession'), String(inject));
  check('inject still declares slots', inject.includes('slots'), String(inject));
  check(
    'completion watcher does not notify pre-existing green dots',
    realCalls().filter((entry) => eventOf(entry) === 'complete').length === 0,
    `real=${realCalls().length}`,
  );

  statusMap = new Map(statusMap);
  statusMap.set('s2', { running: false, completionUnread: true });
  statusStore.emit();
  const completes = () => realCalls().filter((entry) => eventOf(entry) === 'complete');
  check('completion on no-green -> green edge', completes().length === 1, `complete=${completes().length}`);
  const completeBody = completes()[0] ? JSON.parse(completes()[0].options.body) : {};
  check(
    'completion payload carries sessionId/title/theme/ts, no reason',
    completeBody.event === 'complete' &&
      completeBody.sessionId === 's2' &&
      completeBody.title === '写完的代码' &&
      ['dark', 'light', 'system'].includes(completeBody.theme) &&
      typeof completeBody.ts === 'number' &&
      !('reason' in completeBody),
    JSON.stringify(completeBody),
  );

  statusStore.emit();
  check('unchanged green dot does not re-notify', completes().length === 1, `complete=${completes().length}`);

  pendingMap = new Map([['s-pending', new Map([['approval:2', { key: 'approval:2', kind: 'approval' }]])]]);
  pendingStore.emit();
  await sleep(400);
  check(
    'pendingInteraction still produces its own attention',
    realCalls().some((entry) => eventOf(entry) === 'attention'),
    realCalls().map(eventOf).join(','),
  );
  check('attention did not duplicate completion', completes().length === 1, `complete=${completes().length}`);

  statusMap = new Map(statusMap);
  statusMap.set('s2', { running: false, completionUnread: false });
  statusStore.emit();
  check('green-dot clear does not notify', completes().length === 1, `complete=${completes().length}`);
  statusMap = new Map(statusMap);
  statusMap.set('s2', { running: false, completionUnread: true });
  statusStore.emit();
  check('re-armed green dot notifies again exactly once', completes().length === 2, `complete=${completes().length}`);

  // 0.10.0 non-regression: the page half still cannot see main/sub identity in
  // the green-dot value, so per-session edge dedup remains the ONLY gate here —
  // a fresh second session gets exactly one notification, and an unrelated
  // identity-shaped field never leaks into the completion payload.
  const beforeNewSession = completes().length;
  statusMap = new Map(statusMap);
  statusMap.set('s3', { running: false, completionUnread: true, origin: 'subagent', delegationDepth: 2 });
  statusStore.emit();
  check(
    '0.10.0: a second session green-dot edge notifies exactly once',
    completes().length === beforeNewSession + 1,
    `complete=${completes().length} before=${beforeNewSession}`,
  );
  const s3Body = JSON.parse(completes().at(-1).options.body);
  check(
    '0.10.0: completion payload carries no identity field (host decides silence)',
    !('isSubagent' in s3Body) && !('origin' in s3Body) && s3Body.sessionId === 's3',
    JSON.stringify(s3Body),
  );
  statusStore.emit();
  check(
    '0.10.0: unchanged second green dot does not re-notify',
    completes().length === beforeNewSession + 1,
    `complete=${completes().length}`,
  );

  dispose3();
  check(
    'completion dispose unsubscribes sessionStatus',
    statusStore.listenerCount() === 0,
    `listeners=${statusStore.listenerCount()}`,
  );
}

// --- case 7: card answer bridge (0.13.0) -------------------------------------
// The bridge polls GET /status for card.lastAnswer and hands each fresh answer
// to the matching pending interaction. Drive it with a scripted fetch + a real
// pending store, all timings on the live event loop (poll = 1000ms).
{
  const test = captured.factory(() => {
    throw new Error('client half must not require() anything');
  }).__test;
  const answers = [];
  const answerLog = (choice) => answers.push(choice);
  let pendingMap7 = new Map([
    ['s9', new Map([['approval:9', { key: 'approval:9', kind: 'approval', answer: answerLog }]])],
  ]);
  const store7 = makeStore(() => pendingMap7);
  const opened = [];
  const openLog = [];
  let wsBoom = false;
  const wsSpy = { openSession: (sessionId) => { openLog.push({ sessionId, boom: wsBoom, t: Date.now() }); if (wsBoom) throw new Error('ws boom'); opened.push(sessionId); } };
  const ctx7 = {
    uiSession: { pendingInteractions: store7 },
    sessions: {
      list: makeStore(() => ({ ids: ['s9'], byId: { s9: { id: 's9', title: '卡答桥' } } })),
    },
    get: (name) => (name === 'uiWorkspace' ? wsSpy : undefined),
  };
  const postedBefore = posted.length;
  const originalFetch = globalThis.fetch;  let lastAnswer = { choice: 'allowed-once', at: 7000, latencyMs: 5, ok: true };
  let lastClick = null;
  globalThis.fetch = (url, options) => {
    if (String(url).endsWith('/status')) {
      // Record it like the shared recorder would, then serve the scripted body.
      posted.push({ url, options });
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ card: { lastAnswer: { ...lastAnswer }, lastClick: lastClick ? { ...lastClick } : null } }) });
    }
    return originalFetch(url, options);
  };
  const dispose7 = apply(ctx7);
  await sleep(2400);
  check('bridge delivers allowed-once to the approval pending', answers[0] === 'allowed-once', JSON.stringify(answers));
  const bridgeReport = reportBodies().filter((entry) => entry.data?.stage === 'card-answer').at(-1);
  check('bridge reports the delivered answer', bridgeReport?.data?.ok === true && bridgeReport?.data?.choice === 'allowed-once', JSON.stringify(bridgeReport?.data));
  const pollsBefore = posted.slice(postedBefore).filter(isStatusPoll).length;
  check('bridge polls /status at least twice', pollsBefore >= 2, String(pollsBefore));

  // Same answer again (same at) must be deduped; a new at re-delivers.
  await sleep(1400);
  const dupCount = answers.length;
  await sleep(1400);
  check('same-at answers are deduped', answers.length === dupCount, `${answers.length}/${dupCount}`);
  lastAnswer = { choice: 'rejected', at: 7100, latencyMs: 5, ok: true };
  await sleep(2400);
  check('a fresh at re-delivers the new choice', answers[1] === 'rejected', JSON.stringify(answers));

  // plan-review carries the asker's own label verbatim.
  pendingMap7 = new Map([
    ['s9', new Map([[
      'plan:1',
      {
        key: 'plan:1',
        kind: 'plan-review',
        review: { id: 'r1', question: 'q', plan: 'p', approve: { label: '同意执行' }, decline: { label: '需要修改' } },
        answer: answerLog,
      },
    ]])],
  ]);
  store7.emit();
  lastAnswer = { choice: 'approve', at: 7200, latencyMs: 5, ok: true };
  await sleep(2400);
  check(
    'bridge answers plan-review with the verbatim approve label',
    JSON.stringify(answers[2]) === JSON.stringify({ answers: [{ id: 'r1', selected: ['同意执行'] }] }),
    JSON.stringify(answers[2]),
  );

  // 0.14.3 regression: real DSH 0.2.2 uses uiSession.sessionStatus as
  // Map<sessionId, { running, pendingInteraction }>. itemOf must take raw from
  // the INNER pending object (that is where answer() lives), not the wrapper.
  delete ctx7.uiSession.pendingInteractions;
  ctx7.uiSession.sessionStatus = store7;
  const statusAnswers = [];
  pendingMap7 = new Map([['s9', {
    running: true,
    pendingInteraction: { key: 'approval:10', kind: 'approval', answer: (choice) => statusAnswers.push(choice) },
  }]]);
  store7.emit();
  lastAnswer = { choice: 'rejected', at: 7300, latencyMs: 5, ok: true };
  await sleep(2400);
  check(
    'bridge answers approval through real sessionStatus wrapper shape',
    statusAnswers[0] === 'rejected',
    JSON.stringify(statusAnswers),
  );

  // --- 0.14.0: click bridge -> uiWorkspace.openSession -------------------------
  // Same poll loop style as the answer bridge: a fresh lastClick.at navigates
  // once; a click with no sessionId is ignored; failures stay silent (one
  // warn) and leave lastClickError for /status-style inspection. Both bridges
  // from apply(ctx7) are still live here — dispose happens after this block.
  lastClick = { at: 8100, action: 'click', focus: { ok: true }, sessionId: 'sess-bridge-a' };
  await sleep(2400);
  check('click bridge: openSession called with the recorded sessionId', opened.length === 1 && opened[0] === 'sess-bridge-a', JSON.stringify(opened));
  check('click bridge: lastClickError cleared on success', topTest.getLastClickError() === null, String(topTest.getLastClickError()));
  const clickReport = reportBodies().filter((entry) => entry.data?.stage === 'card-click').at(-1);
  check('click bridge: reports ok per delivered click', clickReport?.data?.ok === true && clickReport?.data?.sessionId === 'sess-bridge-a', JSON.stringify(clickReport?.data));

  // 0.14.0 diagnostics: page.latest=null on the real machine could not separate
  // "bridge never installed" from "installed but silent". The installer now
  // emits two one-shot markers through the normal report channel. Earlier
  // apply() calls in this sim also installed bridges, so scope the markers to
  // the reports made by THIS instance (posts since postedBefore).
  const reportsSince = () =>
    posted
      .slice(postedBefore)
      .filter((entry) => eventOf(entry) === 'page-report')
      .map((entry) => JSON.parse(entry.options.body));
  const bridgeMarkers = reportsSince().filter((entry) => entry.data?.stage === 'click-bridge');
  const installedMarker = bridgeMarkers.find((entry) => entry.data?.event === 'installed');
  const firstPollMarker = bridgeMarkers.find((entry) => entry.data?.event === 'first-poll');
  check('click bridge: emits an installed marker once', Boolean(installedMarker) && bridgeMarkers.filter((entry) => entry.data?.event === 'installed').length === 1, JSON.stringify(bridgeMarkers.map((entry) => entry.data?.event)));
  check('click bridge: emits a first-poll marker once (fetch succeeded)', Boolean(firstPollMarker) && bridgeMarkers.filter((entry) => entry.data?.event === 'first-poll').length === 1, JSON.stringify(bridgeMarkers.map((entry) => entry.data?.event)));
  check('click bridge: installed marker carries the poll interval', typeof installedMarker?.data?.pollMs === 'number' && installedMarker.data.pollMs > 0, JSON.stringify(installedMarker?.data));
  check('click bridge: first-poll marker carries the HTTP outcome', firstPollMarker?.data?.ok === true && firstPollMarker?.data?.status === 200, JSON.stringify(firstPollMarker?.data));

  // Same at again -> deduped, no second openSession.
  await sleep(1400);
  check('click bridge: same-at clicks are deduped', opened.length === 1, JSON.stringify(opened));

  // A click without a sessionId never touches the workspace.
  lastClick = { at: 8200, action: 'click', focus: { ok: true }, sessionId: null };
  await sleep(2400);
  check('click bridge: null sessionId is ignored', opened.length === 1, JSON.stringify(opened));

  // A throwing openSession is swallowed: no throw escapes the poll, error is
  // recorded, and the next fresh click still tries again.
  wsBoom = true;
  lastClick = { at: 8300, action: 'click', focus: { ok: true }, sessionId: 'sess-bridge-b' };
  await sleep(2400);
  // getLastClickError comes from the SAME factory instance apply(ctx7) used
  // (each captured.factory() call builds a fresh closure). 'sess-bridge-b'
  // threw inside openSession, so `opened` still holds only the successes.
  check('click bridge: throwing openSession is captured, not propagated', topTest.getLastClickError() === 'ws boom' && opened.length === 1 && openLog.length === 2, `${String(topTest.getLastClickError())}/${JSON.stringify(opened)}/openLog=${JSON.stringify(openLog.map((e) => e.sessionId))}`);
  wsBoom = false;
  lastClick = { at: 8400, action: 'click', focus: { ok: true }, sessionId: 'sess-bridge-c' };
  await sleep(2400);
  check('click bridge: recovers after a failed openSession', opened.length === 2 && opened[1] === 'sess-bridge-c', JSON.stringify(opened));

  dispose7();
  const pollsAtDispose = posted.slice(postedBefore).filter(isStatusPoll).length;
  await sleep(1400);
  const pollsAfter = posted.slice(postedBefore).filter(isStatusPoll).length;
  check('bridge dispose stops the poll loop', pollsAfter - pollsAtDispose <= 1, `${pollsAtDispose} -> ${pollsAfter}`);

  // Pure helpers.
  check(
    'click bridge pure: isClickPayload accepts at+sessionId, rejects the rest',
    test.isClickPayload({ at: 1, sessionId: 's' }) === true &&
      test.isClickPayload({ at: 1, sessionId: null }) === false &&
      test.isClickPayload({ sessionId: 's' }) === false &&
      test.isClickPayload({ at: '1', sessionId: 's' }) === false &&
      test.isClickPayload(null) === false &&
      test.isClickPayload('click') === false,
    JSON.stringify([test.isClickPayload({ at: 1, sessionId: 's' }), test.isClickPayload(null)]),
  );
  check(
    'click bridge pure: openSessionForClick without uiWorkspace reports no-uiWorkspace',
    test.openSessionForClick({ get: () => undefined }, { at: 1, sessionId: 's1' }).ok === false &&
      test.openSessionForClick({ get: () => undefined }, { at: 1, sessionId: 's1' }).error === 'no-uiWorkspace' &&
      test.openSessionForClick({}, { at: 1, sessionId: 's1' }).ok === false,
    JSON.stringify(test.openSessionForClick({ get: () => undefined }, { at: 1, sessionId: 's1' })),
  );
  check(
    'click bridge pure: openSessionForClick with a non-function openSession reports unsupported',
    test.openSessionForClick({ get: () => ({ openSession: 42 }) }, { at: 1, sessionId: 's1' }).ok === false,
    JSON.stringify(test.openSessionForClick({ get: () => ({ openSession: 42 }) }, { at: 1, sessionId: 's1' })),
  );
  const boomCtx = { get: () => ({ openSession: () => { throw new Error('pure-boom'); } }) };
  check(
    'click bridge pure: openSessionForClick captures workspace throws',
    test.openSessionForClick(boomCtx, { at: 1, sessionId: 's1' }).ok === false && /pure-boom/.test(String(test.openSessionForClick(boomCtx, { at: 1, sessionId: 's1' }).error)),
    JSON.stringify(test.openSessionForClick(boomCtx, { at: 1, sessionId: 's1' })),
  );

  // Pure helpers: kind whitelist + hostile payloads.
  check('bridge pure: question choices never match', test.matchAnswer({ kind: 'question', raw: {} }, { choice: 'approve', at: 1 }) .ok === false, 'question');
  check(
    'bridge pure: plan-review with a missing decline option refuses decline',
    test.planReviewAnswerFor({ review: { id: 'r2', approve: { label: '同意执行' } } }, 'decline') === null,
    'no-decline-option',
  );
  globalThis.fetch = originalFetch;
}

const failed = results.filter((r) => !r.ok);
const lines = results.map((r) => `${r.ok ? 'PASS' : 'FAIL'}  ${r.name}  [${r.detail}]`);
const summary = `${results.length - failed.length}/${results.length} checks passed`;
for (const line of lines) console.log(line);
console.log(`\n${summary}`);
writeFileSync(LOG_PATH, [...lines, '', summary, ''].join('\n'), 'utf8');
console.log(`log: ${LOG_PATH}`);
process.exit(failed.length === 0 ? 0 : 1);
