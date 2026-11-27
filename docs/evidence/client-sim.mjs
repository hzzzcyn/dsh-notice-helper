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
const { apply, inject } = captured.factory(() => {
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
const realCalls = () => posted.filter((entry) => eventOf(entry) !== 'page-report');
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
let threw = false;
const reportsBeforeHostile = reportBodies().length;
try {
  apply(undefined);
  apply({ get uiSession() { throw new Error('boom'); } });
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

// --- case 4: theme detection (0.7.0) ---------------------------------------
{
  const { detectTheme, THEME_ATTR } = captured.factory(() => {
    throw new Error('client half must not require() anything');
  }).__test;

  check('theme: attribute name is the DSH dark-theme token', THEME_ATTR === 'data-ds-dark-theme', String(THEME_ATTR));
  check('theme: no document -> system', detectTheme() === 'system', String(detectTheme()));

  const withBody = (body) => {
    globalThis.document = { body };
    return detectTheme();
  };
  const darkBody = { hasAttribute: (name) => name === 'data-ds-dark-theme' };
  const lightBody = { hasAttribute: () => false };
  check('theme: body carrying the token -> dark', withBody(darkBody) === 'dark', String(withBody(darkBody)));
  check('theme: body without the token -> light', withBody(lightBody) === 'light', String(withBody(lightBody)));
  check('theme: document without body -> system', withBody(null) === 'system', String(withBody(null)));
  check(
    'theme: getAttribute fallback when hasAttribute is missing',
    withBody({ getAttribute: (name) => (name === 'data-ds-dark-theme' ? '' : null) }) === 'dark',
    String(withBody({ getAttribute: () => '' })),
  );
  check(
    'theme: a throwing DOM read degrades to system',
    withBody({
      hasAttribute() {
        throw new Error('detached');
      },
    }) === 'system',
    'threw',
  );
  delete globalThis.document;

  // The attention payload must carry whatever detectTheme() reports.
  const store = makeStore(() => [
    { id: 's1', title: 'A', pendingInteraction: { type: 'approval' } },
  ]);
  const dispose = apply({
    sessions: { list: () => store.getSnapshot() },
    on: () => () => {},
    log: () => {},
  });
  await sleep(60);
  dispose();
  const attention = realCalls().find((entry) => eventOf(entry) === 'attention');
  const body = attention ? JSON.parse(attention.options.body) : {};
  check('theme: attention payload carries a whitelisted theme', ['dark', 'light', 'system'].includes(body.theme), JSON.stringify(body.theme));
  check('theme: without document the payload says system', body.theme === 'system', JSON.stringify(body.theme));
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

const failed = results.filter((r) => !r.ok);
const lines = results.map((r) => `${r.ok ? 'PASS' : 'FAIL'}  ${r.name}  [${r.detail}]`);
const summary = `${results.length - failed.length}/${results.length} checks passed`;
for (const line of lines) console.log(line);
console.log(`\n${summary}`);
writeFileSync(LOG_PATH, [...lines, '', summary, ''].join('\n'), 'utf8');
console.log(`log: ${LOG_PATH}`);
process.exit(failed.length === 0 ? 0 : 1);
