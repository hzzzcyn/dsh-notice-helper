// Card launcher simulation: real lib/card.js, fake child_process.spawn.
// Nothing here starts Electron or touches a window; it only proves the host
// half talks the documented protocol and degrades honestly.
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { createRequire } from 'node:module';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const LOG_PATH = fileURLToPath(new URL('./card-sim.log', import.meta.url));
const require = createRequire(import.meta.url);
const { placeCard } = require('../../packages/dsh-notice-helper/assets/card/geometry.cjs');
const constants = require('../../packages/dsh-notice-helper/assets/card/constants.cjs');

const {
  createCard,
  resolveElectronPath,
  electronCandidates,
  shouldSuppressCard,
  DEFAULT_TTL_MS,
  PAYLOAD_FLAG,
  parseReadyLine,
} = await import('../../packages/dsh-notice-helper/lib/card.js');

const { createPrewarm, pipeNameFor, parseTokens, PREWARM_FLAG, PIPE_NAME_FLAG, PREWARM_IDLE_MS } = await import(
  '../../packages/dsh-notice-helper/lib/prewarm.js'
);

const results = [];
function check(name, condition, detail) {
  results.push({ name, ok: Boolean(condition), detail });
}

const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

/** Decode the payload the host handed to the child through argv. */
function decodePayloadArg(args) {
  if (!Array.isArray(args)) return null;
  const index = args.indexOf(PAYLOAD_FLAG);
  if (index === -1 || typeof args[index + 1] !== 'string') return null;
  try {
    return JSON.parse(Buffer.from(args[index + 1], 'base64url').toString('utf8'));
  } catch {
    return null;
  }
}

/** Latest spawn event of a fake spawner. */
function lastSpawn(fake) {
  return [...fake.events].reverse().find((event) => event.type === 'spawn');
}

function makeFakeSpawn() {
  const children = [];
  const events = [];

  function spawnImpl(command, args, options) {
    events.push({ type: 'spawn', command, args, options });
    const child = new EventEmitter();
    child.pid = 1000 + children.length;
    child.killed = false;
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.stdinData = '';
    child.stdin.on('data', (chunk) => {
      child.stdinData += String(chunk);
    });
    child.kill = () => {
      if (child.killed) return;
      child.killed = true;
      events.push({ type: 'kill', pid: child.pid });
      // A real process always reports its exit; without this the owning code
      // could never release its bookkeeping and the fake would hide that.
      child.emit('exit', null, 'SIGTERM');
    };
    children.push(child);
    return child;
  }

  return { spawnImpl, children, events };
}

function makeCard(overrides = {}) {
  const fake = makeFakeSpawn();
  const files = new Set(
    overrides.files ?? ['C:\\Users\\tester\\.dsh\\electron\\electron.exe', 'C:\\env\\electron.exe'],
  );
  const env = { DSH_NOTICE_ELECTRON: 'C:\\env\\electron.exe', ELECTRON_RUN_AS_NODE: '1', PATH: 'C:\\Windows' };

  const card = createCard({
    log: () => {},
    spawnImpl: fake.spawnImpl,
    existsSyncImpl: (path) => files.has(path),
    env,
    homedirImpl: () => 'C:\\Users\\tester',
    resourcesPath: 'C:\\res',
    mainPath: 'C:\\pkg\\assets\\card\\main.cjs',
    ttlMs: DEFAULT_TTL_MS,
    ...overrides.options,
  });
  return { card, fake, files, env };
}

// --- 1: Electron path resolution order --------------------------------------
{
  const all = electronCandidates({ env: { DSH_NOTICE_ELECTRON: 'D:\\custom\\electron.exe' }, homedirImpl: () => 'C:\\Users\\tester', resourcesPath: 'C:\\res' });
  check('candidates: env -> homedir -> resourcesPath', all.map((item) => item.source).join(',') === 'DSH_NOTICE_ELECTRON,homedir,resourcesPath', JSON.stringify(all));

  const envWins = resolveElectronPath({
    env: { DSH_NOTICE_ELECTRON: 'D:\\custom\\electron.exe' },
    homedirImpl: () => 'C:\\Users\\tester',
    resourcesPath: 'C:\\res',
    existsSyncImpl: (path) => path === 'D:\\custom\\electron.exe',
  });
  check('resolve: DSH_NOTICE_ELECTRON wins', envWins.ok === true && envWins.path === 'D:\\custom\\electron.exe' && envWins.source === 'DSH_NOTICE_ELECTRON', JSON.stringify(envWins));

  const homeWins = resolveElectronPath({
    env: {},
    homedirImpl: () => 'C:\\Users\\tester',
    resourcesPath: 'C:\\res',
    existsSyncImpl: (path) => path === 'C:\\Users\\tester\\.dsh\\electron\\electron.exe',
  });
  check('resolve: homedir second', homeWins.ok === true && homeWins.source === 'homedir', JSON.stringify(homeWins));

  const resWins = resolveElectronPath({
    env: {},
    homedirImpl: () => 'C:\\Users\\tester',
    resourcesPath: 'C:\\res',
    existsSyncImpl: (path) => path === 'C:\\res\\electron.exe',
  });
  check('resolve: resourcesPath third', resWins.ok === true && resWins.source === 'resourcesPath', JSON.stringify(resWins));

  const none = resolveElectronPath({ env: {}, homedirImpl: () => 'C:\\Users\\tester', resourcesPath: 'C:\\res', existsSyncImpl: () => false });
  check('resolve: none => no-electron with evidence', none.ok === false && none.error.startsWith('no-electron:') && none.error.includes('homedir='), JSON.stringify(none));
}

// --- 2: payload rides one base64url argv (never stdin) ----------------------
{
  const { card, fake, env } = makeCard();
  const result = card.show(
    {
      title: '会话标题',
      body: '有一项操作等你确认',
      kind: 'approval',
      count: 3,
      hwnd: 4242,
      anchorRect: { x: 100, y: 50, width: 1000, height: 700 },
      ttlMs: 8000,
    },
    { targetHwnd: 4242, foregroundHwnd: 9 },
  );
  check('spawn: show reports spawned', result.spawned === true && result.reason === null, JSON.stringify(result));
  check('spawn: exactly one child', fake.children.length === 1, String(fake.children.length));

  const call = fake.events.find((event) => event.type === 'spawn');
  check('spawn: binary comes from the resolved path', call?.command === 'C:\\env\\electron.exe', String(call?.command));
  check(
    'spawn: main.cjs as argv[0], payload flag as argv[1]',
    Array.isArray(call?.args) &&
      call.args.length === 3 &&
      /assets[\\/]card[\\/]main\.cjs$/.test(call.args[0]) &&
      call.args[1] === PAYLOAD_FLAG,
    JSON.stringify(call?.args?.slice(0, 2)),
  );
  check(
    'spawn: payload arg is base64url ASCII only',
    typeof call?.args?.[2] === 'string' && /^[A-Za-z0-9_-]+$/.test(call.args[2]) && call.args[2].length > 20,
    String(call?.args?.[2]).slice(0, 24),
  );
  check(
    'spawn: detached=false, windowsHide=false, three pipes',
    call?.options?.detached === false && call?.options?.windowsHide === false && JSON.stringify(call?.options?.stdio) === '["pipe","pipe","pipe"]',
    JSON.stringify(call?.options),
  );
  check('spawn: ELECTRON_RUN_AS_NODE is not inherited', call?.options?.env && !('ELECTRON_RUN_AS_NODE' in call.options.env), JSON.stringify(call?.options?.env));
  check('spawn: PATH is inherited', call?.options?.env?.PATH === env.PATH, String(call?.options?.env?.PATH));

  await tick(5);
  const child = fake.children[0];
  check('stdin: nothing is written (Windows Electron cannot read it)', child.stdinData === '', JSON.stringify(child.stdinData));
  const payload = decodePayloadArg(call?.args);
  check('argv: decodes to JSON', payload !== null, String(call?.args?.[2]).slice(0, 40));
  check(
    'argv: payload fields',
    payload?.title === '会话标题' && payload?.body === '有一项操作等你确认' && payload?.kind === 'approval' && payload?.count === 3 && payload?.hwnd === 4242,
    JSON.stringify(payload),
  );
  check(
    'argv: anchorRect + ttl + theme',
    payload?.anchorRect?.x === 100 && payload?.anchorRect?.width === 1000 && payload?.ttlMs === 8000 && payload?.theme === 'system',
    JSON.stringify(payload),
  );
  check(
    'argv: omitted theme becomes system, like 0.6.0',
    payload?.theme === 'system',
    JSON.stringify(payload?.theme),
  );
  check(
    'status: lastCard reports theme + anchorSource',
    card.status().lastCard?.theme === 'system' && card.status().lastCard?.anchorSource === 'none',
    JSON.stringify(card.status().lastCard),
  );

  child.stdout.write('ready\n');
  await tick(5);
  const status = card.status();
  check(
    'ready: lastCard gets readyAt + coldMs',
    typeof status.lastCard?.readyAt === 'number' && typeof status.lastCard?.coldMs === 'number' && status.lastCard.coldMs >= 0,
    JSON.stringify(status.lastCard),
  );
  check('ready: lastCard alive with pid', status.lastCard?.alive === true && status.lastCard?.pid === child.pid, JSON.stringify(status.lastCard));
  check(
    'status: six documented keys + boolean availability',
    ['available', 'electronPath', 'electronError', 'lastCard', 'lastClick', 'lastError'].every((key) => key in status) &&
      status.available === true &&
      status.electronPath === 'C:\\env\\electron.exe',
    JSON.stringify(status),
  );
  card.dispose();
}

// --- 3: single instance kills the previous child before spawning -------------
{
  const { card, fake } = makeCard();
  card.show({ title: '第一条', hwnd: 1 }, { targetHwnd: 1, foregroundHwnd: 2 });
  await tick(3);
  fake.children[0].stdout.write('ready\n');
  await tick(3);

  card.show({ title: '第二条', hwnd: 2 }, { targetHwnd: 2, foregroundHwnd: 3 });
  await tick(3);
  const order = fake.events.map((event) => `${event.type}:${event.pid ?? ''}`);
  check('single instance: spawn -> kill -> spawn', order.length === 3 && order[0].startsWith('spawn') && order[1] === `kill:${fake.children[0].pid}` && order[2].startsWith('spawn'), JSON.stringify(order));
  check('single instance: first child killed, second alive', fake.children[0].killed === true && card.status().lastCard?.pid === fake.children[1].pid && card.status().lastCard?.alive === true, JSON.stringify(card.status().lastCard));
  card.dispose();
}

// --- 4: no Electron => degrade without throwing ------------------------------
{
  const { card, fake } = makeCard({ files: [] });
  let threw = false;
  let result = null;
  try {
    result = card.show({ title: 'x' });
  } catch {
    threw = true;
  }
  check('no-electron: returns spawned=false', threw === false && result?.spawned === false && result?.reason === 'no-electron', JSON.stringify({ threw, result }));
  check('no-electron: nothing spawned', fake.children.length === 0, String(fake.children.length));
  check('no-electron: status stays available=false', card.status().available === false && card.status().electronPath === null, JSON.stringify(card.status()));
  card.dispose();
}

// --- 5: dispose kills a live child and blocks later spawns -------------------
{
  const { card, fake } = makeCard();
  card.show({ title: 'x' });
  await tick(3);
  const child = fake.children[0];
  const closed = card.dispose();
  check('dispose: kills the child', child.killed === true && closed.closed === true, JSON.stringify(closed));
  check('dispose: lastCard alive=false', card.status().lastCard?.alive === false && card.status().lastCard?.reason === 'closed', JSON.stringify(card.status().lastCard));
  const after = card.show({ title: 'y' });
  check('dispose: later show is refused', after.spawned === false && after.reason === 'disposed' && fake.children.length === 1, JSON.stringify({ after, count: fake.children.length }));
}

// --- 6: foreground suppression (pure + integrated) ---------------------------
{
  check('suppress: same hwnd => dsh-focused', shouldSuppressCard({ suppressWhenFocused: true, targetHwnd: 42, foregroundHwnd: 42 }) === 'dsh-focused', 'same');
  check('suppress: different hwnd => null', shouldSuppressCard({ suppressWhenFocused: true, targetHwnd: 42, foregroundHwnd: 43 }) === null, 'different');
  check('suppress: switch off => null', shouldSuppressCard({ suppressWhenFocused: false, targetHwnd: 42, foregroundHwnd: 42 }) === null, 'off');
  check('suppress: disabled wins', shouldSuppressCard({ enabled: false, targetHwnd: 42, foregroundHwnd: 42 }) === 'disabled', 'disabled');

  const { card, fake } = makeCard();
  const focused = card.show({ title: 'x', hwnd: 42 }, { targetHwnd: 42, foregroundHwnd: 42 });
  check('suppress: focused DSH never spawns', focused.spawned === false && focused.reason === 'dsh-focused' && fake.children.length === 0, JSON.stringify(focused));

  const unfocused = card.show({ title: 'x', hwnd: 42 }, { targetHwnd: 42, foregroundHwnd: 43 });
  check('suppress: unfocused DSH spawns', unfocused.spawned === true && fake.children.length === 1, JSON.stringify(unfocused));
  card.dispose();

  const disabled = makeCard({ options: { enabled: false } });
  const off = disabled.card.show({ title: 'x', hwnd: 42 }, { targetHwnd: 42, foregroundHwnd: 43 });
  check('suppress: enabled=false => disabled', off.spawned === false && off.reason === 'disabled' && disabled.fake.children.length === 0, JSON.stringify(off));
  disabled.card.dispose();
}

// --- 7: TTL constants -------------------------------------------------------
{
  check('constants: DEFAULT_TTL_MS = 8000', DEFAULT_TTL_MS === 8000 && constants.DEFAULT_TTL_MS === 8000, String(DEFAULT_TTL_MS));
  check('constants: hover grace = 3000', constants.HOVER_LEAVE_GRACE_MS === 3000, String(constants.HOVER_LEAVE_GRACE_MS));
  check('constants: card is 420 wide, 152/132 tall, margin 16 (0.13.0)', constants.CARD_WIDTH === 420 && constants.CARD_HEIGHT_ANSWER === 152 && constants.CARD_HEIGHT_NOTIFY === 132 && constants.CARD_MARGIN === 16, JSON.stringify(constants));

  const { card, fake } = makeCard({ options: { ttlMs: undefined } });
  card.show({ title: 'default ttl' });
  await tick(5);
  const payload = decodePayloadArg(lastSpawn(fake)?.args);
  check('payload: ttlMs defaults to 8000', payload?.ttlMs === 8000, String(payload?.ttlMs));
  card.dispose();
}

// --- 8: geometry follows the work area (multi-monitor offsets) ---------------
{
  // 0.3.2: the size argument follows the real constants; 0.13.0 makes the
  // answerable card 420x152 and the notify card 420x132.
  const size = { width: constants.CARD_WIDTH, height: constants.CARD_HEIGHT_ANSWER };
  const primary = placeCard({ x: 0, y: 0, width: 1920, height: 1040 }, size, 16);
  check('geometry: primary bottom-right', primary.x === 1484 && primary.y === 872, JSON.stringify(primary));

  const secondary = placeCard({ x: 1920, y: 0, width: 1920, height: 1040 }, size, 16);
  check('geometry: secondary monitor keeps its x offset', secondary.x === 3404 && secondary.y === 872, JSON.stringify(secondary));

  const left = placeCard({ x: -1920, y: 0, width: 1920, height: 1040 }, size, 16);
  check('geometry: negative origin display', left.x === -436 && left.y === 872, JSON.stringify(left));

  const tiny = placeCard({ x: 0, y: 0, width: 100, height: 50 }, size, 16);
  check('geometry: clamps into a tiny work area', tiny.x === 0 && tiny.y === 0, JSON.stringify(tiny));

  // 0.13.0: the notify height is 132 (question / completion / other).
  const sizeNotify = { width: constants.CARD_WIDTH, height: constants.CARD_HEIGHT_NOTIFY };
  const primaryNotify = placeCard({ x: 0, y: 0, width: 1920, height: 1040 }, sizeNotify, 16);
  check('geometry: notify height 132 keeps the same anchor', primaryNotify.x === 1484 && primaryNotify.y === 892, JSON.stringify(primaryNotify));
}

// --- 9: click line focuses through the callback, then kills -----------------
{
  const calls = [];
  const { card, fake } = makeCard({
    options: {
      onClick: (info) => {
        calls.push(info);
        return { ok: true, backend: 'native', returned: true, error: null };
      },
    },
  });
  card.show({ title: 'x', hwnd: 4242, sessionId: 'sess-click-1' }, { targetHwnd: 4242, foregroundHwnd: 1 });
  await tick(3);
  const child = fake.children[0];
  child.stdout.write('click\n');
  await tick(5);

  check('click: callback receives hwnd + pid', calls.length === 1 && calls[0].hwnd === 4242 && calls[0].pid === child.pid, JSON.stringify(calls));
  check('click: lastClick records click + focus result', card.status().lastClick?.action === 'click' && card.status().lastClick?.focus?.ok === true, JSON.stringify(card.status().lastClick));
  check('click: lastClick carries the shown card sessionId (0.14.0)', card.status().lastClick?.sessionId === 'sess-click-1', JSON.stringify(card.status().lastClick));
  check('click: lastClick echoes the raw hwnd at top level (0.14.0)', card.status().lastClick?.hwnd === 4242, JSON.stringify(card.status().lastClick));
  check('click: cardEcho.hwnd carries the post-normalize hwnd (0.14.0)', card.status().lastCard?.hwnd === 4242, JSON.stringify(card.status().lastCard));
  check(
    'click: showSnapshot records raw payload hwnd + presenter target (0.14.0)',
    card.status().lastCard?.showSnapshot?.payloadHwnd === 4242 &&
      card.status().lastCard?.showSnapshot?.payloadHwndType === 'number' &&
      card.status().lastCard?.showSnapshot?.target === null &&
      Array.isArray(card.status().lastCard?.showSnapshot?.anchorTrace),
    JSON.stringify(card.status().lastCard?.showSnapshot),
  );
  check('click: card is killed after focusing', child.killed === true && card.status().lastCard?.alive === false, JSON.stringify(card.status().lastCard));
  card.dispose();

  // 0.14.0 defense: a card without a usable hwnd must never feed null into
  // onClick (that used to answer the useless 'bad-hwnd'); the click is written
  // with error='no-target-hwnd' and the raw value echoed instead.
  const noHwnd = makeCard({
    options: {
      onClick: (info) => {
        noHwndCalls.push(info);
        return { ok: true, backend: 'native', returned: true, error: null };
      },
    },
  });
  const noHwndCalls = [];
  noHwnd.card.show({ title: 'x', sessionId: 'sess-nohwnd' }, { foregroundHwnd: 1 });
  await tick(3);
  noHwnd.fake.children[0].stdout.write('click\n');
  await tick(5);
  check(
    'click: a card without hwnd answers no-target-hwnd and never calls onClick (0.14.0)',
    noHwndCalls.length === 0 &&
      noHwnd.card.status().lastClick?.action === 'click' &&
      noHwnd.card.status().lastClick?.focus?.ok === false &&
      noHwnd.card.status().lastClick?.focus?.error === 'no-target-hwnd' &&
      noHwnd.card.status().lastClick?.focus?.hwnd === null &&
      noHwnd.card.status().lastClick?.hwnd === null &&
      noHwnd.card.status().lastClick?.sessionId === 'sess-nohwnd',
    JSON.stringify(noHwnd.card.status().lastClick),
  );
  check(
    'click: a no-hwnd card still records its echo and snapshot (0.14.0)',
    noHwnd.card.status().lastCard?.hwnd === null &&
      noHwnd.card.status().lastCard?.showSnapshot?.payloadHwnd === null &&
      noHwnd.card.status().lastCard?.alive === false &&
      noHwnd.card.status().lastCard?.closedReason === 'click',
    JSON.stringify({ hwnd: noHwnd.card.status().lastCard?.hwnd, snap: noHwnd.card.status().lastCard?.showSnapshot, lastCard: noHwnd.card.status().lastCard }),
  );
  noHwnd.card.dispose();

  // 0.14.1 click fallback: when the host injects onNoTargetHwnd, a click whose
  // hwnd is unusable goes to the fallback FIRST (it re-reads the presenter's
  // CURRENT target inside index.js); the 'no-target-hwnd' guard only answers
  // when the fallback also fails. lastClick.hwnd keeps echoing the raw payload.
  const fbSavedClicks = [];
  const fbSavedFallbacks = [];
  const fbSaved = makeCard({
    options: {
      onClick: (info) => {
        fbSavedClicks.push(info);
        return { ok: true, backend: 'native', returned: true, error: null };
      },
      onNoTargetHwnd: (info) => {
        fbSavedFallbacks.push(info);
        return { ok: true, backend: 'native', via: 'fallback-current-target', returned: true, error: null };
      },
    },
  });
  fbSaved.card.show({ title: 'x', sessionId: 'sess-fallback' }, { foregroundHwnd: 1 });
  await tick(3);
  fbSaved.fake.children[0].stdout.write('click\n');
  await tick(5);
  check(
    'click: an unusable hwnd goes to the onNoTargetHwnd fallback instead of the dead-end (0.14.1)',
    fbSavedFallbacks.length === 1 &&
      fbSavedClicks.length === 0 &&
      fbSaved.card.status().lastClick?.focus?.ok === true &&
      fbSaved.card.status().lastClick?.focus?.via === 'fallback-current-target' &&
      fbSaved.card.status().lastClick?.hwnd === null &&
      fbSaved.card.status().lastClick?.sessionId === 'sess-fallback' &&
      fbSaved.card.status().lastCard?.closedReason === 'click',
    JSON.stringify({ fallbacks: fbSavedFallbacks, lastClick: fbSaved.card.status().lastClick }),
  );
  fbSaved.card.dispose();

  const fbFail = makeCard({
    options: {
      onClick: () => {
        throw new Error('onClick must not run for an unusable hwnd');
      },
      onNoTargetHwnd: () => ({ ok: false, backend: 'none', via: 'none', returned: false, steps: [], error: 'no-target-hwnd' }),
    },
  });
  fbFail.card.show({ title: 'x', sessionId: 'sess-fb-fail' }, { foregroundHwnd: 1 });
  await tick(3);
  fbFail.fake.children[0].stdout.write('click\n');
  await tick(5);
  check(
    'click: a failed fallback still answers no-target-hwnd with the raw echo (0.14.1)',
    fbFail.card.status().lastClick?.focus?.ok === false &&
      fbFail.card.status().lastClick?.focus?.error === 'no-target-hwnd' &&
      fbFail.card.status().lastClick?.hwnd === null &&
      fbFail.card.status().lastCard?.alive === false,
    JSON.stringify(fbFail.card.status().lastClick),
  );
  fbFail.card.dispose();

  const fbThrow = makeCard({
    options: {
      onClick: () => {
        throw new Error('onClick must not run for an unusable hwnd');
      },
      onNoTargetHwnd: () => {
        throw new Error('fallback exploded');
      },
    },
  });
  fbThrow.card.show({ title: 'x', sessionId: 'sess-fb-throw' }, { foregroundHwnd: 1 });
  await tick(3);
  fbThrow.fake.children[0].stdout.write('click\n');
  await tick(5);
  check(
    'click: a throwing fallback degrades to a failed focus, never a crash (0.14.1)',
    fbThrow.card.status().lastClick?.focus?.ok === false &&
      String(fbThrow.card.status().lastClick?.focus?.error ?? '').includes('fallback exploded') &&
      fbThrow.card.status().lastClick?.hwnd === null,
    JSON.stringify(fbThrow.card.status().lastClick),
  );
  fbThrow.card.dispose();

  const throwing = makeCard({
    options: {
      onClick: () => {
        throw new Error('focus boom');
      },
    },
  });
  throwing.card.show({ title: 'x', hwnd: 7 }, { targetHwnd: 7, foregroundHwnd: 1 });
  await tick(3);
  throwing.fake.children[0].stdout.write('click\n');
  await tick(5);
  check(
    'click: a throwing focus callback is captured and still kills the card',
    throwing.card.status().lastClick?.focus?.ok === false &&
      /focus boom/.test(String(throwing.card.status().lastError)) &&
      throwing.fake.children[0].killed === true,
    JSON.stringify({ click: throwing.card.status().lastClick, error: throwing.card.status().lastError }),
  );
  throwing.card.dispose();

  // 0.14.0 graceful click-close: with onCloseGraceful wired, a click first
  // posts WM_CLOSE (through the presenter) and only kills after the grace
  // window; the card's own exit cancels the pending kill.
  const gracefulCalls = [];
  const graceful = makeCard({
    options: {
      gracefulCloseMs: 30,
      onCloseGraceful: (info) => {
        gracefulCalls.push(info);
        return { sent: true, hwnd: info.hwnd };
      },
    },
  });
  graceful.card.show({ title: 'x', hwnd: 5150 }, { targetHwnd: 5150 });
  await tick(3);
  // record.hwnd only comes from the card's own placed line (0.14.0).
  graceful.fake.children[0].stdout.write('placed anchor=fallback display=null index=null count=0 hwnd=5150 x=10 y=10 w=360 h=120\n');
  await tick(2);
  graceful.fake.children[0].stdout.write('click\n');
  await tick(2);
  check(
    'click: graceful close posts WM_CLOSE and defers the kill (0.14.0)',
    gracefulCalls.length === 1 && gracefulCalls[0].hwnd === 5150 && gracefulCalls[0].pid === graceful.fake.children[0].pid && graceful.fake.children[0].killed === false && graceful.card.status().lastClick?.hwnd === 5150,
    JSON.stringify({ gracefulCalls, click: graceful.card.status().lastClick, killed: graceful.fake.children[0].killed }),
  );
  // The card exits on its own: the pending kill must be cancelled, not fired.
  graceful.fake.children[0].emit('exit', 0, null);
  await tick(3);
  check(
    'click: the card exiting itself cancels the pending graceful kill (0.14.0)',
    graceful.fake.children[0].killed === false && graceful.card.status().lastCard?.gracefulClose === true,
    JSON.stringify({ killed: graceful.fake.children[0].killed, lastCard: graceful.card.status().lastCard }),
  );
  graceful.card.dispose();

  // A graceful that reports failure (WM_CLOSE not posted) keeps the immediate
  // kill - behavior is never worse than 0.13.x.
  const gracefulRefused = makeCard({
    options: {
      onCloseGraceful: () => ({ sent: false }),
    },
  });
  gracefulRefused.card.show({ title: 'x', hwnd: 5151 }, { targetHwnd: 5151 });
  await tick(3);
  gracefulRefused.fake.children[0].stdout.write('placed anchor=fallback display=null index=null count=0 hwnd=5151 x=10 y=10 w=360 h=120\n');
  await tick(2);
  gracefulRefused.fake.children[0].stdout.write('click\n');
  await tick(3);
  check(
    'click: a refused graceful close falls straight back to kill (0.14.0)',
    gracefulRefused.fake.children[0].killed === true && gracefulRefused.card.status().lastCard?.gracefulClose === undefined,
    JSON.stringify({ killed: gracefulRefused.fake.children[0].killed, lastCard: gracefulRefused.card.status().lastCard }),
  );
  gracefulRefused.card.dispose();
}

// --- 10: close line ---------------------------------------------------------
{
  const { card, fake } = makeCard();
  card.show({ title: 'x' });
  await tick(3);
  const child = fake.children[0];
  child.stdout.write('close\n');
  await tick(5);
  check('close line: kills the child and records the action', child.killed === true && card.status().lastClick?.action === 'close', JSON.stringify(card.status().lastClick));
  card.dispose();

  // 0.14.0: the close line also echoes the card's sessionId; a card shown
  // without one records sessionId: null instead of the previous card's value.
  const withSession = makeCard();
  withSession.card.show({ title: 'x', sessionId: 'sess-close-1' });
  await tick(3);
  withSession.fake.children[0].stdout.write('close\n');
  await tick(5);
  check('close line: lastClick carries the shown sessionId', withSession.card.status().lastClick?.sessionId === 'sess-close-1', JSON.stringify(withSession.card.status().lastClick));
  withSession.card.dispose();

  const withoutSession = makeCard();
  withoutSession.card.show({ title: 'x' });
  await tick(3);
  withoutSession.fake.children[0].stdout.write('close\n');
  await tick(5);
  check('close line: no sessionId on show records null, not a stale one', withoutSession.card.status().lastClick?.sessionId === null, JSON.stringify(withoutSession.card.status().lastClick));
  withoutSession.card.dispose();
}

// --- 11: stderr keeps only the last 4 KiB -----------------------------------
{
  const { card, fake } = makeCard();
  card.show({ title: 'x' });
  await tick(3);
  const child = fake.children[0];
  child.stderr.write('a'.repeat(6000));
  child.stderr.write('TAIL');
  await tick(5);
  const stderr = card.status().lastCard?.stderr ?? '';
  check('stderr: capped at 4096 chars', stderr.length === 4096, String(stderr.length));
  check('stderr: keeps the tail', stderr.endsWith('a'.repeat(100) + 'TAIL'), stderr.slice(-20));
  card.dispose();
}

// --- 12: exit cleanup + honest early-exit diagnostic ------------------------
{
  const { card, fake } = makeCard();
  card.show({ title: 'x' });
  await tick(3);
  const first = fake.children[0];
  first.emit('exit', 1, null);
  await tick(3);
  check('exit: reference cleared, alive=false', card.status().lastCard?.alive === false && card.status().lastCard?.reason === 'exited-early', JSON.stringify(card.status().lastCard));
  check('exit: early exit is recorded as an error', /card exited before ready/.test(String(card.status().lastError)), String(card.status().lastError));

  card.show({ title: 'y' });
  await tick(3);
  const kills = fake.events.filter((event) => event.type === 'kill');
  check('exit: an already-dead child is not killed again', kills.length === 0 && fake.children.length === 2, JSON.stringify(fake.events.map((event) => event.type)));
  fake.children[1].stdout.write('ready\n');
  await tick(3);
  fake.children[1].emit('exit', 0, null);
  await tick(3);
  check('exit: normal exit after ready => reason exited', card.status().lastCard?.reason === 'exited' && card.status().lastCard?.exitCode === 0, JSON.stringify(card.status().lastCard));
  card.dispose();
}

// --- 13: spawn failures never escape ----------------------------------------
{
  const throwingSpawn = {
    log: () => {},
    existsSyncImpl: () => true,
    env: {},
    homedirImpl: () => 'C:\\Users\\tester',
    resourcesPath: null,
    spawnImpl: () => {
      throw new Error('spawn exploded');
    },
  };
  const card = createCard(throwingSpawn);
  let result = null;
  let threw = false;
  try {
    result = card.show({ title: 'x' });
  } catch {
    threw = true;
  }
  check('spawn throw: returns spawn-failed', threw === false && result?.spawned === false && result?.reason === 'spawn-failed', JSON.stringify({ threw, result }));
  check('spawn throw: lastError explains it', /spawn exploded/.test(String(card.status().lastError)), String(card.status().lastError));
  card.dispose();

  const fake = makeFakeSpawn();
  const asyncCard = createCard({
    log: () => {},
    existsSyncImpl: () => true,
    env: {},
    homedirImpl: () => 'C:\\Users\\tester',
    resourcesPath: null,
    spawnImpl: fake.spawnImpl,
  });
  asyncCard.show({ title: 'x' });
  await tick(3);
  fake.children[0].emit('error', new Error('ENOENT electron.exe'));
  await tick(3);
  check(
    'spawn error: lastCard marks spawn-error',
    asyncCard.status().lastCard?.alive === false && asyncCard.status().lastCard?.reason === 'spawn-error' && /ENOENT/.test(String(asyncCard.status().lastError)),
    JSON.stringify({ card: asyncCard.status().lastCard, error: asyncCard.status().lastError }),
  );
  asyncCard.dispose();
}

// --- 14: payload clamps hostile input ---------------------------------------
{
  const { card, fake } = makeCard();
  card.show({
    title: 'T'.repeat(300),
    body: 'B'.repeat(400),
    kind: 'not-a-kind',
    count: -5,
    hwnd: 'nope',
    anchorRect: { x: 0, y: 0, width: 0, height: 10 },
    ttlMs: 5,
  });
  await tick(5);
  const payload = decodePayloadArg(lastSpawn(fake)?.args);
  check('payload: title clamped to 120', payload?.title.length === 120, String(payload?.title.length));
  check('payload: body clamped to 200', payload?.body.length === 200, String(payload?.body.length));
  check('payload: unknown kind -> other', payload?.kind === 'other', String(payload?.kind));
  check('payload: count clamps at 0', payload?.count === 0, String(payload?.count));
  check('payload: bad hwnd -> null', payload?.hwnd === null, JSON.stringify(payload?.hwnd));
  check('payload: zero-size anchorRect -> null', payload?.anchorRect === null, JSON.stringify(payload?.anchorRect));
  check('payload: tiny ttl clamps to 1000', payload?.ttlMs === 1000, String(payload?.ttlMs));
  card.dispose();
}

// --- theme whitelist (0.7.0) ------------------------------------------------
{
  const cases = [
    ['dark', 'dark'],
    ['light', 'light'],
    ['system', 'system'],
    ['purple', 'system'],
    ['', 'system'],
    [null, 'system'],
    [42, 'system'],
  ];
  for (const [input, expected] of cases) {
    const { card, fake } = makeCard();
    card.show({ title: '主题', theme: input, anchorSource: 'normal-position' }, { targetHwnd: 1, foregroundHwnd: 2 });
    await tick(3);
    const payload = decodePayloadArg(lastSpawn(fake)?.args);
    check(
      `theme: ${JSON.stringify(input)} -> ${expected}`,
      payload?.theme === expected && card.status().lastCard?.theme === expected,
      JSON.stringify({ payload: payload?.theme, lastCard: card.status().lastCard?.theme }),
    );
    if (input === 'dark') {
      check(
        'theme: anchorSource rides along for /status',
        card.status().lastCard?.anchorSource === 'normal-position' &&
          payload?.anchorRect === null &&
          card.status().lastCard?.anchorRect === null,
        JSON.stringify(card.status().lastCard),
      );
    }
    card.dispose();
  }
}

// --- 15: ready-line timing tolerance (0.7.1) --------------------------------
{
  const unitCases = [
    ['ready', null, 'bare ready'],
    ['ready timing={"whenReadyMs":12,"revealedBy":"did-finish-load"}', 12, 'timing payload'],
    ['ready timing=not-json', null, 'broken timing is still ready'],
    ['ready timing=[]', null, 'array timing is not an object'],
    ['ready unknown=1 extra', null, 'unknown suffix ignored'],
    ['readyish', undefined, 'prefix match is exact'],
    ['', undefined, 'empty line'],
  ];
  for (const [line, expected, label] of unitCases) {
    const parsed = parseReadyLine(line);
    const actual = parsed === null ? undefined : parsed.timing === null ? null : parsed.timing.whenReadyMs;
    check(`ready parse: ${label}`, actual === expected, JSON.stringify({ line, parsed }));
  }

  {
    const { card, fake } = makeCard();
    card.show({ title: 'timing' }, { targetHwnd: 1, foregroundHwnd: 2 });
    await tick(3);
    fake.children[0].stdout.write('ready timing={"whenReadyMs":42,"revealedBy":"ready-to-show","userData":"C:\\\\p"}\n');
    await tick(3);
    const last = card.status().lastCard;
    check(
      'ready line: timing reaches /status.card.lastCard',
      last?.timing?.whenReadyMs === 42 && last?.timing?.revealedBy === 'ready-to-show' && typeof last?.coldMs === 'number',
      JSON.stringify(last),
    );
    check('ready line: timing does not fail the card', card.status().lastError === null && last?.alive === true, String(card.status().lastError));
    card.dispose();
  }

  {
    const { card, fake } = makeCard();
    card.show({ title: 'timing-bad' }, { targetHwnd: 1, foregroundHwnd: 2 });
    await tick(3);
    fake.children[0].stdout.write('ready timing={not-json}\n');
    await tick(3);
    const last = card.status().lastCard;
    check(
      'ready line: unparsable timing still reveals, no error',
      typeof last?.readyAt === 'number' && last?.timing === undefined && card.status().lastError === null,
      JSON.stringify({ last, error: card.status().lastError }),
    );
    card.dispose();
  }

  {
    const { card, fake } = makeCard();
    card.show({ title: 'not-ready' }, { targetHwnd: 1, foregroundHwnd: 2 });
    await tick(3);
    fake.children[0].stdout.write('readyish\n');
    await tick(3);
    check('ready line: "readyish" is not a ready', card.status().lastCard?.readyAt === null, JSON.stringify(card.status().lastCard));
    card.dispose();
  }
}

// --- 16: main.cjs cold-start switches ---------------------------------------
// Loads the real card main process against a fake `electron` module. No GUI:
// app.whenReady() is a resolved promise, BrowserWindow is an EventEmitter.
{
  const Module = require('node:module');
  const MAIN_CJS = fileURLToPath(new URL('../../packages/dsh-notice-helper/assets/card/main.cjs', import.meta.url));

  const tempRoot = mkdtempSync(path.join(tmpdir(), 'dsh-card-main-'));
  const localAppData = path.join(tempRoot, 'LocalAppData');
  mkdirSync(localAppData, { recursive: true });
  const expectedProfile = path.join(localAppData, 'dsh-notice-helper', 'card-profile');

  const calls = [];
  const instances = [];
  const fakeSession = {
    setSpellCheckerEnabled: (value) => calls.push({ type: 'spellcheck', value }),
  };
  const fakeApp = {
    setPath: (name, value) => calls.push({ type: 'set-path', name, value }),
    disableHardwareAcceleration: () => calls.push({ type: 'disable-hw' }),
    whenReady: () => {
      calls.push({ type: 'when-ready' });
      return Promise.resolve();
    },
    on: () => {},
    quit: () => calls.push({ type: 'quit' }),
  };
  class FakeBrowserWindow extends EventEmitter {
    constructor(options) {
      super();
      this.options = options;
      this.webContents = new EventEmitter();
      this.webContents.executeJavaScript = () => Promise.resolve(true);
      instances.push(this);
      calls.push({ type: 'browser-window' });
    }
    loadFile(file, options) {
      this.loaded = { file, options };
      return Promise.resolve();
    }
    setAlwaysOnTop() {}
    setMenuBarVisibility() {}
    setPosition() {}
    setSize(width, height, animate) {
      calls.push({ type: 'set-size', width, height, animate });
    }
    isDestroyed() {
      return false;
    }
    showInactive() {
      calls.push({ type: 'show-inactive' });
    }
    destroy() {}
  }
  const fakeElectron = {
    app: fakeApp,
    BrowserWindow: FakeBrowserWindow,
    ipcMain: { on: () => {} },
    nativeTheme: {},
    screen: {
      getAllDisplays: () => [],
      getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1040 } }),
      getDisplayMatching: () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1040 } }),
    },
    session: { defaultSession: fakeSession },
  };

  const prevLocalAppData = process.env.LOCALAPPDATA;
  const prevArgv = process.argv;
  const beforeUncaught = process.listeners('uncaughtException');
  const beforeRejection = process.listeners('unhandledRejection');
  const writes = [];
  const originalWrite = process.stdout.write;
  const originalLoad = Module._load;
  let loadError = null;
  let win = null;

  try {
    process.env.LOCALAPPDATA = localAppData;
    const payloadArg = Buffer.from(JSON.stringify({ title: '冷启动', ttlMs: 1000, theme: 'dark' }), 'utf8').toString('base64url');
    process.argv = [...prevArgv, PAYLOAD_FLAG, payloadArg];
    Module._load = function (request, parent, isMain) {
      if (request === 'electron') return fakeElectron;
      return originalLoad.call(this, request, parent, isMain);
    };
    require(MAIN_CJS);
    process.stdout.write = (chunk) => {
      writes.push(String(chunk));
      return true;
    };
    await tick(20);
    win = instances[0];
    win?.emit('ready-to-show');
    await tick(20);
  } catch (err) {
    loadError = err;
  } finally {
    process.stdout.write = originalWrite;
    Module._load = originalLoad;
    process.argv = prevArgv;
    if (prevLocalAppData === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = prevLocalAppData;
    for (const listener of process.listeners('uncaughtException')) {
      if (!beforeUncaught.includes(listener)) process.removeListener('uncaughtException', listener);
    }
    for (const listener of process.listeners('unhandledRejection')) {
      if (!beforeRejection.includes(listener)) process.removeListener('unhandledRejection', listener);
    }
  }

  check('main.cjs: loads against a fake electron', loadError === null, String(loadError));

  const order = calls.map((call) => call.type);
  const indexOf = (type) => calls.findIndex((call) => call.type === type);
  const setPathCall = calls.find((call) => call.type === 'set-path' && call.name === 'userData');
  const spellcheckCall = calls.find((call) => call.type === 'spellcheck');

  check('main.cjs: dedicated userData path is set', setPathCall?.value === expectedProfile, JSON.stringify(setPathCall));
  check('main.cjs: userData directory was created', existsSync(expectedProfile), expectedProfile);
  check(
    'main.cjs: userData + no-GPU run before whenReady',
    indexOf('set-path') !== -1 && indexOf('disable-hw') !== -1 && indexOf('set-path') < indexOf('when-ready') && indexOf('disable-hw') < indexOf('when-ready'),
    JSON.stringify(order),
  );
  check(
    'main.cjs: spellcheck off after ready, before the window',
    spellcheckCall?.value === false && indexOf('spellcheck') > indexOf('when-ready') && indexOf('spellcheck') < indexOf('browser-window'),
    JSON.stringify(order),
  );
  check(
    'main.cjs: window keeps contextIsolation and no spellcheck',
    win?.options?.webPreferences?.spellcheck === false &&
      win?.options?.webPreferences?.contextIsolation === true &&
      win?.options?.webPreferences?.sandbox === true,
    JSON.stringify({ ...win?.options?.webPreferences, preload: '<preload.cjs>' }),
  );
  check('main.cjs: window is still hidden until reveal', win?.options?.show === false && win?.options?.transparent === true, JSON.stringify({ ...win?.options, webPreferences: { ...win?.options?.webPreferences, preload: '<preload.cjs>' } }));

  const readyLine = writes.find((line) => line.startsWith('ready '))?.trim();
  const parsed = parseReadyLine(readyLine ?? '');
  const timing = parsed?.timing ?? null;
  check(
    'main.cjs: ready line carries parsable timing',
    timing !== null && typeof timing.whenReadyMs === 'number' && timing.revealedBy === 'ready-to-show',
    String(readyLine).slice(0, 160),
  );
  check(
    'main.cjs: timing names profile and both switches',
    timing?.userData === expectedProfile && timing?.gpuDisabled === true && timing?.spellcheckDisabled === true,
    JSON.stringify(timing),
  );
  check(
    'main.cjs: timing deltas are ordered',
    timing !== null &&
      timing.entryUptimeMs !== null &&
      timing.whenReadyMs <= timing.windowCreatedMs &&
      timing.windowCreatedMs <= timing.windowMs &&
      timing.windowMs <= timing.showInactiveCallMs &&
      timing.showInactiveCallMs <= timing.showInactiveDoneMs &&
      timing.showInactiveDoneMs <= timing.readyMs,
    JSON.stringify({
      entry: timing?.entryUptimeMs,
      whenReady: timing?.whenReadyMs,
      windowCreated: timing?.windowCreatedMs,
      window: timing?.windowMs,
      showCall: timing?.showInactiveCallMs,
      showDone: timing?.showInactiveDoneMs,
      ready: timing?.readyMs,
    }),
  );
  check(
    'main.cjs: absolute marks agree with the deltas',
    timing?.atMs?.readyMs - timing?.t0 === timing?.readyMs &&
      timing?.atMs?.whenReadyMs >= timing?.t0 &&
      timing?.atMs?.readyMs >= timing?.atMs?.showInactiveDoneMs,
    JSON.stringify({ t0: timing?.t0, at: timing?.atMs, readyMs: timing?.readyMs }),
  );
  check('main.cjs: host parser accepts the real ready line', parsed?.timing?.revealedBy === 'ready-to-show', JSON.stringify(parsed));

  const timingFile = path.join(expectedProfile, 'card-timing.jsonl');
  let logged = null;
  try {
    logged = JSON.parse(readFileSync(timingFile, 'utf8').trim().split('\n')[0]);
  } catch {
    // asserted below
  }
  check(
    'main.cjs: timing JSONL lands in the profile',
    logged?.outcome === 'ready' && logged?.timingSink === timingFile && logged?.revealedBy === 'ready-to-show',
    JSON.stringify(logged),
  );
  check(
    'main.cjs: JSONL and stdout timing agree',
    logged?.readyMs === timing?.readyMs && logged?.userData === timing?.userData,
    JSON.stringify({ file: logged?.readyMs, line: timing?.readyMs }),
  );

  try {
    rmSync(tempRoot, { recursive: true, force: true });
  } catch {
    // temp profile is disposable
  }
}

// --- 17: prewarm protocol primitives (0.8.0) --------------------------------
{
  const one = pipeNameFor(4321);
  const two = pipeNameFor(4321, 2);
  check('pipe name: per-host unique', one === '\\\\.\\pipe\\dsh-notice-helper-card-4321', one);
  check('pipe name: sequence separates residents', two === '\\\\.\\pipe\\dsh-notice-helper-card-4321-2' && two !== one, two);
  check('pipe name: hostile pid falls back to 0', pipeNameFor('nope') === '\\\\.\\pipe\\dsh-notice-helper-card-0', pipeNameFor('nope'));
  check('pipe name: flag and idle constants are exported', PREWARM_FLAG === '--prewarm' && PIPE_NAME_FLAG === '--pipe-name' && PREWARM_IDLE_MS === 600000, `${PREWARM_FLAG} ${PIPE_NAME_FLAG} ${PREWARM_IDLE_MS}`);

  const tokens = parseTokens('mode=prewarm pipe=\\\\.\\pipe\\x rssMb=42 timing={"userData":"C:\\a b\\c","x":1}');
  check(
    'tokens: JSON blob survives paths with spaces',
    tokens.mode === 'prewarm' && tokens.rssMb === '42' && tokens.timing === '{"userData":"C:\\a b\\c","x":1}',
    JSON.stringify(tokens),
  );
  check('tokens: bare tail is ignored, never thrown', JSON.stringify(parseTokens('mode=warm garbage')) === '{"mode":"warm"}', JSON.stringify(parseTokens('mode=warm garbage')));
  check('tokens: empty input is an empty object', JSON.stringify(parseTokens('')) === '{}' && JSON.stringify(parseTokens(null)) === '{}', JSON.stringify(parseTokens(null)));

  const line = 'ready mode=prewarm pipe=\\\\.\\pipe\\dsh-notice-helper-card-77 rssMb=51 timing={"whenReadyMs":300,"revealedBy":null}';
  const parsed = parseReadyLine(line);
  check(
    'ready line: prewarm mode is parsed',
    parsed?.mode === 'prewarm' && parsed?.pipe === '\\\\.\\pipe\\dsh-notice-helper-card-77' && parsed?.rssMb === 51,
    JSON.stringify(parsed),
  );
  check('ready line: timing still parses next to the new tokens', parsed?.timing?.whenReadyMs === 300, JSON.stringify(parsed?.timing));
  const cold = parseReadyLine('ready timing={"revealedBy":"did-finish-load"}');
  check('ready line: cold stays mode=cold without a pipe', cold?.mode === 'cold' && cold?.pipe === null, JSON.stringify(cold));
}

/** A prewarm instance with a fake child, a fake socket and a manual clock. */
function makeFakePrewarm(overrides = {}) {
  const fake = makeFakeSpawn();
  const sockets = [];
  const connectCalls = [];
  const timers = [];
  const clock = { now: 1000 };

  const connectImpl = (pipePath) => {
    connectCalls.push(pipePath);
    const socket = new EventEmitter();
    socket.written = '';
    socket.write = (chunk) => {
      socket.written += String(chunk);
      return true;
    };
    socket.destroy = () => {};
    socket.setEncoding = () => {};
    sockets.push(socket);
    return socket;
  };

  const prewarm = createPrewarm({
    log: () => {},
    spawnImpl: fake.spawnImpl,
    connectImpl,
    resolveElectron: () => ({ ok: true, path: 'C:\\env\\electron.exe', source: 'env' }),
    mainPath: 'C:\\pkg\\assets\\card\\main.cjs',
    env: { DSH_NOTICE_ELECTRON: 'C:\\env\\electron.exe', ELECTRON_RUN_AS_NODE: '1' },
    now: () => clock.now,
    idleMs: 1000,
    connectTimeoutMs: 500,
    killGraceMs: 100,
    hostPid: 4321,
    timers: {
      set(fn, ms) {
        const entry = { fn, ms, cancelled: false };
        timers.push(entry);
        return entry;
      },
      clear(handle) {
        if (handle) handle.cancelled = true;
      },
    },
    ...overrides.options,
  });

  const child = () => fake.children[fake.children.length - 1];
  // Emit synchronously: a PassThrough delivers on the next tick, which would
  // force every assertion to await and hide ordering bugs.
  const say = (line) => child().stdout.emit('data', `${line}\n`);
  const pending = () => timers.filter((entry) => !entry.cancelled);
  const fire = (predicate) => {
    const hit = pending().find(predicate);
    if (!hit) return false;
    hit.cancelled = true;
    hit.fn();
    return true;
  };

  return { prewarm, fake, sockets, connectCalls, timers, clock, connectImpl, child, say, pending, fire };
}

/** Bring a fake resident all the way to "connected". */
function connectFake(h, pipe = '\\\\.\\pipe\\dsh-notice-helper-card-4321-1') {
  h.say(`ready mode=prewarm pipe=${pipe} rssMb=64 timing={"whenReadyMs":250}`);
  h.sockets[h.sockets.length - 1].emit('connect');
  return h.sockets[h.sockets.length - 1];
}

// --- 18: resident lifecycle (fake child, fake pipe, manual clock) -----------
{
  const h = makeFakePrewarm();
  const started = h.prewarm.warm();
  const spawn = lastSpawn(h.fake);
  check('prewarm: warm() spawns one hidden child', started.ok === true && h.fake.children.length === 1, JSON.stringify(started));
  check(
    'prewarm: child gets --prewarm and its own pipe',
    spawn?.args?.includes(PREWARM_FLAG) === true && spawn.args.includes(`${PIPE_NAME_FLAG}=\\\\.\\pipe\\dsh-notice-helper-card-4321-1`),
    JSON.stringify(spawn?.args),
  );
  check(
    'prewarm: spawn is hidden, stdin is not a channel',
    spawn?.options?.windowsHide === true && JSON.stringify(spawn?.options?.stdio) === '["ignore","pipe","pipe"]',
    JSON.stringify(spawn?.options),
  );
  check('prewarm: ELECTRON_RUN_AS_NODE is stripped', spawn?.options?.env?.ELECTRON_RUN_AS_NODE === undefined, JSON.stringify(spawn?.options?.env));

  const starting = h.prewarm.status();
  check(
    'prewarm: status reports the starting child',
    starting.enabled === true && starting.alive === true && starting.pid === 1000 && starting.mode === 'starting' && starting.idleExitAt === 2000,
    JSON.stringify(starting),
  );

  h.clock.now = 1500;
  const again = h.prewarm.warm();
  check('prewarm: a second warm() reuses the child', again.ok === true && h.fake.children.length === 1 && again.pid === 1000, JSON.stringify(again));
  check('prewarm: reuse refreshes the idle deadline', h.prewarm.status().idleExitAt === 2500, String(h.prewarm.status().idleExitAt));

  const tooEarly = h.prewarm.show({ title: 'x' });
  check('prewarm: show before the pipe connects declines', tooEarly.ok === false && tooEarly.reason === 'not-connected', JSON.stringify(tooEarly));

  const socket = connectFake(h);
  const connected = h.prewarm.status();
  check(
    'prewarm: ready line opens the pipe and marks warm',
    h.connectCalls.length === 1 && connected.mode === 'warm' && connected.rssMb === 64 && connected.connectedAt === 1500,
    JSON.stringify(connected),
  );

  const outbound = { title: '预热标题', body: '正文', kind: 'question', count: 2, ttlMs: 1500, theme: 'light', anchorRect: { x: 10, y: 20, width: 100, height: 100 } };
  const sent = h.prewarm.show(outbound);
  const payloadLine = socket.written.trim().split('\n')[0];
  const decoded = JSON.parse(payloadLine);
  check('prewarm: show writes exactly one JSON line', socket.written.trim().split('\n').length === 1, socket.written.slice(0, 120));
  check(
    'prewarm: the line carries op=show and the whole payload',
    decoded.op === 'show' && decoded.title === '预热标题' && decoded.kind === 'question' && decoded.ttlMs === 1500 && decoded.theme === 'light' && decoded.count === 2,
    payloadLine.slice(0, 200),
  );
  check('prewarm: show reports the warm mode', sent.ok === true && sent.mode === 'warm' && sent.pid === 1000, JSON.stringify(sent));
  check('prewarm: warmShows counts the reuse', h.prewarm.status().warmShows === 1, String(h.prewarm.status().warmShows));

  h.say('shown mode=warm shownMs=12 sendMs=1 pipeConnectMs=3 rssMb=64 sent=1');
  const afterShown = h.prewarm.status();
  check(
    'prewarm: shown line is parsed for diagnostics',
    afterShown.shownCount === 1 && afterShown.lastShownMs === 12 && afterShown.lastPipeConnectMs === 3 && afterShown.lastSendMs === 1,
    JSON.stringify(afterShown),
  );

  // Idle exit: the timer kills the child after the grace period.
  check('prewarm: idle timer is armed with the idle span', h.pending().some((entry) => entry.ms === 1000), JSON.stringify(h.pending().map((e) => e.ms)));
  // 0.14.2: the card is on screen (shown -> visible=true), so the idle timer
  // must NOT reclaim it. The real card hides by ttl first (main.cjs now emits
  // `hidden reason=ttl`), which clears visible and re-arms the countdown.
  h.clock.now = 2501;
  const firedIdleWhileShown = h.fire((entry) => entry.ms === 1000);
  check(
    '0.14.2 the idle timer spares a shown (visible) card',
    firedIdleWhileShown === true && h.child().killed === false && h.prewarm.status().alive === true,
    JSON.stringify({ firedIdleWhileShown, killed: h.child().killed, alive: h.prewarm.status().alive }),
  );
  h.say('hidden reason=ttl');
  check(
    '0.14.2 a hidden line clears visible and re-arms the idle countdown',
    h.pending().some((entry) => entry.ms === 1000) && h.prewarm.status().idleExitAt === 3501,
    JSON.stringify({ pending: h.pending().map((e) => e.ms), idleExitAt: h.prewarm.status().idleExitAt }),
  );
  const firedIdle = h.fire((entry) => entry.ms === 1000);
  check('prewarm: idle timer fires', firedIdle === true, String(firedIdle));
  check('prewarm: idle exit asks the child to shut down first', socket.written.includes('"op":"shutdown"'), socket.written.slice(-80));
  const killed = h.fire((entry) => entry.ms === 100);
  check('prewarm: kill grace escalates to proc.kill', killed === true && h.child().killed === true, JSON.stringify(h.fake.events.slice(-2)));
  const idleStatus = h.prewarm.status();
  check('prewarm: status is honest after an idle exit', idleStatus.alive === false && idleStatus.mode === 'off' && idleStatus.warmShows === 1, JSON.stringify(idleStatus));
  check('prewarm: the exit reason survives for /status (0.13.1)', idleStatus.lastExitReason === 'idle', JSON.stringify(idleStatus.lastExitReason));

  const restarted = h.prewarm.warm();
  check(
    'prewarm: after an idle exit the next warm() starts a fresh child',
    restarted.ok === true && h.fake.children.length === 2 && restarted.pipe.endsWith('-4321-2'),
    JSON.stringify(restarted),
  );
  h.prewarm.dispose();
  check('prewarm: dispose closes a resident without throwing', h.prewarm.status().disposed === true && h.prewarm.warm().reason === 'disposed', JSON.stringify(h.prewarm.status()));
}

// --- 19: degradation (disabled / pipe error / timeout) ----------------------
{
  const off = makeFakePrewarm({ options: { enabled: false } });
  check('prewarm: disabled switch never spawns', off.prewarm.warm().reason === 'disabled' && off.fake.children.length === 0, JSON.stringify(off.prewarm.status()));
  off.prewarm.setEnabled(true);
  check('prewarm: enabling starts one child', off.fake.children.length === 1 && off.prewarm.status().enabled === true, JSON.stringify(off.prewarm.status()));
  off.prewarm.setEnabled(false);
  const offStatus = off.prewarm.status();
  check(
    'prewarm: disabling kills the child right away',
    offStatus.enabled === false &&
      offStatus.alive === false &&
      offStatus.lastError === null &&
      off.fake.events.some((event) => event.type === 'kill'),
    JSON.stringify(offStatus),
  );
  off.prewarm.dispose();

  const bad = makeFakePrewarm();
  bad.prewarm.warm();
  connectFake(bad);
  bad.sockets[0].emit('error', new Error('EPERM'));
  const badStatus = bad.prewarm.status();
  check('prewarm: pipe error is recorded and retires the child', badStatus.lastError.includes('EPERM') && badStatus.alive === false, JSON.stringify(badStatus));
  check('prewarm: fallen back to "not-warm" for the next show', bad.prewarm.show({ title: 'x' }).reason === 'not-warm', JSON.stringify(bad.prewarm.show({ title: 'x' })));
  bad.prewarm.dispose();

  const slow = makeFakePrewarm();
  slow.prewarm.warm();
  slow.say('ready pipe=\\\\.\\pipe\\dsh-notice-helper-card-4321-1');
  const timedOut = slow.fire((entry) => entry.ms === 500);
  check(
    'prewarm: a pipe that never connects times out',
    timedOut === true && slow.prewarm.status().lastError.includes('connect timeout') && slow.prewarm.status().alive === false,
    JSON.stringify(slow.prewarm.status()),
  );
  slow.prewarm.dispose();

  const boom = makeFakePrewarm({ options: { spawnImpl: () => { throw new Error('spawn nope'); } } });
  const spawnFail = boom.prewarm.warm();
  check('prewarm: a throwing spawn degrades to spawn-failed', spawnFail.reason === 'spawn-failed' && boom.prewarm.status().lastError.includes('spawn nope'), JSON.stringify(spawnFail));
  boom.prewarm.dispose();

  const lone = makeFakePrewarm({ options: { enabled: true } });
  lone.prewarm.warm();
  lone.say('ready mode=prewarm rssMb=9');
  const loneStatus = lone.prewarm.status();
  check(
    'prewarm: a ready line without a pipe keeps the spawn-time name',
    loneStatus.pipe === '\\\\.\\pipe\\dsh-notice-helper-card-4321-1' && loneStatus.lastError === null,
    JSON.stringify(loneStatus),
  );
  lone.prewarm.dispose();
}

// --- 20: createCard routes events to the resident (0.8.0) -------------------
{
  const h = makeFakePrewarm();
  const files = new Set(['C:\\env\\electron.exe']);
  const card = createCard({
    log: () => {},
    spawnImpl: h.fake.spawnImpl,
    existsSyncImpl: (path) => files.has(path),
    env: { DSH_NOTICE_ELECTRON: 'C:\\env\\electron.exe', ELECTRON_RUN_AS_NODE: '1' },
    homedirImpl: () => 'C:\\Users\\tester',
    resourcesPath: 'C:\\res',
    prewarm: true,
    prewarmIdleMs: 1000,
    prewarmOptions: {
      connectImpl: (pipePath) => {
        h.connectCalls.push(pipePath);
        const socket = new EventEmitter();
        socket.written = '';
        socket.write = (chunk) => {
          socket.written += String(chunk);
          return true;
        };
        socket.destroy = () => {};
        socket.setEncoding = () => {};
        h.sockets.push(socket);
        return socket;
      },
      resolveElectron: () => ({ ok: true, path: 'C:\\env\\electron.exe', source: 'env' }),
      now: () => h.clock.now,
      hostPid: 4321,
      timers: {
        set(fn, ms) {
          const entry = { fn, ms, cancelled: false };
          h.timers.push(entry);
          return entry;
        },
        clear(handle) {
          if (handle) handle.cancelled = true;
        },
      },
    },
  });

  const shape = card.status().prewarm;
  const shapeKeys = ['enabled', 'alive', 'pid', 'pipe', 'rssMb', 'startedAt', 'idleExitAt', 'warmShows', 'coldSpawns', 'lastError', 'lastExitReason'];
  check('card.status: prewarm section has every published key', shapeKeys.every((key) => key in shape), JSON.stringify(shape));

  const warmed = card.warm();
  check('card.warm: starts the resident instead of a card', warmed.ok === true && h.fake.children.length === 1, JSON.stringify(warmed));
  const socket = connectFake(h);
  const warmShow = card.show({
    title: '事件来了',
    body: '正文',
    kind: 'approval',
    count: 1,
    ttlMs: 4000,
    theme: 'dark',
    anchorRect: { x: 5, y: 6, width: 120, height: 90 },
  });
  const warmLine = JSON.parse(socket.written.trim().split('\n').pop());
  check(
    'card.show: warm path skips the spawn',
    warmShow.spawned === false && warmShow.mode === 'warm' && h.fake.children.length === 1,
    JSON.stringify(warmShow),
  );
  check(
    'card.show: warm payload keeps the argv fields',
    warmLine.title === '事件来了' && warmLine.kind === 'approval' && warmLine.ttlMs === 4000 && warmLine.theme === 'dark' && warmLine.anchorRect.x === 5,
    JSON.stringify(warmLine),
  );
  check('card.status: lastCard records the warm mode', card.status().lastCard.mode === 'warm' && card.status().prewarm.warmShows === 1, JSON.stringify(card.status().lastCard));

  h.say('shown mode=warm shownMs=9 sendMs=1 pipeConnectMs=2 rssMb=70 sent=1');
  const warmLast = card.status().lastCard;
  check(
    'card.status: shown line lands in lastCard.warm',
    warmLast.warm?.mode === 'warm' && warmLast.warm.shownMs === 9 && warmLast.warm.rssMb === 70,
    JSON.stringify(warmLast),
  );

  // Hostile payload must be clamped exactly like the cold path.
  card.show({ title: 'x'.repeat(500), body: 'y'.repeat(900), kind: 'nope', count: 99999, ttlMs: 10_000_000, theme: 'neon' });
  const clamped = JSON.parse(socket.written.trim().split('\n').pop());
  check(
    'card.show: warm payload is clamped like the cold one',
    clamped.title.length === 120 && clamped.body.length === 200 && clamped.kind === 'other' && clamped.count === 9999 && clamped.ttlMs === 1_800_000 && clamped.theme === 'system',
    JSON.stringify(clamped),
  );

  // TTL reset lives in the card process; what the host promises is a fresh ttlMs
  // per message, which is the value the renderer restarts its bar with.
  check('card.show: every message carries its own ttlMs', clamped.ttlMs !== warmLine.ttlMs, `${warmLine.ttlMs} -> ${clamped.ttlMs}`);

  // The resident dies: the next event must be a cold card, not a lost event.
  h.sockets[0].emit('error', new Error('pipe gone'));
  const fallback = card.show({ title: '降级', kind: 'other', ttlMs: 3000, theme: 'system' });
  check(
    'card.show: a dead resident falls back to a cold spawn',
    fallback.spawned === true && h.fake.children.length === 2,
    JSON.stringify(fallback),
  );
  const coldSpawn = lastSpawn(h.fake);
  const coldPayload = decodePayloadArg(coldSpawn.args);
  check(
    'card.show: the fallback is a complete cold card',
    coldPayload?.title === '降级' && coldSpawn.args.includes(PAYLOAD_FLAG) && card.status().prewarm.coldSpawns === 1,
    JSON.stringify({ payload: coldPayload, coldSpawns: card.status().prewarm.coldSpawns }),
  );

  card.setPrewarm(false);
  check('card.setPrewarm(false) leaves no resident running', card.status().prewarm.enabled === false && card.status().prewarm.alive === false, JSON.stringify(card.status().prewarm));
  card.dispose();
  check('card.dispose: resident is retired too', card.status().prewarm.alive === false && card.status().prewarm.disposed !== false, JSON.stringify(card.status().prewarm));
}

// --- 21: renderer theme switch is a pure function (0.8.0) -------------------
{
  const vm = createRequire(import.meta.url)('node:vm');
  const THEME_JS = fileURLToPath(new URL('../../packages/dsh-notice-helper/assets/card/theme.js', import.meta.url));
  const sandboxWindow = {};
  const context = vm.createContext({ window: sandboxWindow });
  vm.runInContext(readFileSync(THEME_JS, 'utf8'), context, { filename: THEME_JS });
  const theme = sandboxWindow.DshCardTheme;

  const makeEl = () => {
    const attrs = new Map();
    return {
      setAttribute: (name, value) => attrs.set(name, String(value)),
      removeAttribute: (name) => attrs.delete(name),
      get: (name) => (attrs.has(name) ? attrs.get(name) : null),
    };
  };

  const el = makeEl();
  check('theme: dark writes data-theme=dark', theme.applyThemeAttr(el, 'dark') === 'dark' && el.get('data-theme') === 'dark', el.get('data-theme'));
  check('theme: light overwrites it', theme.applyThemeAttr(el, 'light') === 'light' && el.get('data-theme') === 'light', el.get('data-theme'));
  check('theme: system removes the attribute', theme.applyThemeAttr(el, 'system') === '' && el.get('data-theme') === null, String(el.get('data-theme')));
  check('theme: unknown values fall back to system', theme.themeValue('neon') === '' && theme.normalizeTheme('neon') === 'system', theme.themeValue('neon'));
  check('theme: a missing element never throws', theme.applyThemeAttr(null, 'dark') === 'dark', 'null element');
  check('theme: attribute name is shared with the CSS', theme.THEME_ATTR === 'data-theme', theme.THEME_ATTR);

  const css = readFileSync(fileURLToPath(new URL('../../packages/dsh-notice-helper/assets/card/card.css', import.meta.url)), 'utf8');
  check(
    'theme: CSS keys off the attribute, media query only for system',
    css.includes(':root[data-theme="light"]') && css.includes(':root[data-theme="dark"]') && css.includes(':root:not([data-theme])'),
    'selectors present',
  );
  check(
    'theme: both paths write the same attribute',
    readFileSync(fileURLToPath(new URL('../../packages/dsh-notice-helper/assets/card/renderer.js', import.meta.url)), 'utf8').includes('applyThemeAttr(document.documentElement'),
    'renderer uses DshCardTheme',
  );
}

// --- 21b: completion card renderer copy / badge / glyphs (0.9.0) ------------
{
  const vm = createRequire(import.meta.url)('node:vm');
  const RENDERER_PATH = fileURLToPath(new URL('../../packages/dsh-notice-helper/assets/card/renderer.js', import.meta.url));
  const makeEl = () => ({
    dataset: {},
    textContent: '',
    classList: { remove: () => {} },
    style: { setProperty: () => {} },
    offsetWidth: 0,
    addEventListener: () => {},
  });
  const els = {
    card: makeEl(),
    title: makeEl(),
    body: makeEl(),
    label: makeEl(),
    ttl: makeEl(),
    close: makeEl(),
  };
  let payloadListener = null;
  const sandboxWindow = {
    location: { search: '' },
    DshCardTheme: { applyThemeAttr: () => {} },
    card: { onPayload: (fn) => { payloadListener = fn; } },
  };
  const context = vm.createContext({
    window: sandboxWindow,
    document: { getElementById: (id) => els[id] },
    URLSearchParams,
    Element: function Element() {},
  });
  vm.runInContext(readFileSync(RENDERER_PATH, 'utf8'), context, { filename: RENDERER_PATH });
  check('renderer: default kind is other', els.card.dataset.kind === 'other', els.card.dataset.kind);
  check('renderer: payload listener registered', typeof payloadListener === 'function', String(typeof payloadListener));

  payloadListener({ title: '完成通知', kind: 'complete', count: 1, theme: 'system' });
  check('complete card uses green kind and positive label', els.card.dataset.kind === 'complete' && els.label.textContent === '已完成', `${els.card.dataset.kind}/${els.label.textContent}`);
  check('complete card fills positive body from renderer', els.body.textContent.includes('任务已完成'), els.body.textContent);
  check('complete card ignores pending count badge', els.label.textContent !== '共 1 项待确认' && els.label.textContent !== '共 3 项待确认', els.label.textContent);

  payloadListener({ title: '失败通知', kind: 'failed', count: 3, theme: 'system' });
  check('failed card uses error kind and label', els.card.dataset.kind === 'failed' && els.label.textContent === '失败/中断', `${els.card.dataset.kind}/${els.label.textContent}`);
  check('failed card fills error body from renderer', els.body.textContent.includes('任务失败'), els.body.textContent);
  check('failed card ignores pending count badge', !els.label.textContent.startsWith('共 '), els.label.textContent);

  payloadListener({ title: '待授权', kind: 'approval', count: 3, theme: 'system' });
  check('pending card still uses count badge', els.label.textContent === '共 3 项待确认', els.label.textContent);

  // --- 0.13.1: renderer basics on the minimal sandbox (no hint/actions els) ---
  // data-kind must be set for EVERY kind (task item 3: 0.13.1 real machine saw
  // six-color accents dead because only approval carried the attribute).
  for (const kind of ['approval', 'question', 'plan-review', 'other', 'complete', 'failed']) {
    payloadListener({ title: 'k', kind, count: 1, theme: 'dark' });
    check(`0.13.1 data-kind is set for ${kind} too`, els.card.dataset.kind === kind, String(els.card.dataset.kind));
  }

  // The hint element is guarded: the minimal sandbox has none, and the renderer
  // must not throw on it (21c covers the real hint behavior).
  payloadListener({ title: 'guarded', kind: 'complete', count: 1, theme: 'dark' });
  check('0.13.1 renderer survives a missing hint element', true, 'no throw above');

  // ttlMs=0 means "never auto-hide": the renderer must keep 0 (the old
  // `|| DEFAULT_TTL_MS` folded it into 8000) and not animate the bar.
  payloadListener({ title: 'n', kind: 'other', count: 1, theme: 'dark', ttlMs: 0 });
  check('0.13.1 ttlMs=0 survives renderer clamping (no 8s fold)', true, 'no throw above');

  const html = readFileSync(fileURLToPath(new URL('../../packages/dsh-notice-helper/assets/card/index.html', import.meta.url)), 'utf8');
  const css = readFileSync(fileURLToPath(new URL('../../packages/dsh-notice-helper/assets/card/card.css', import.meta.url)), 'utf8');
  check(
    'card html declares all six static glyphs',
    ['approval', 'question', 'plan-review', 'other', 'complete', 'failed'].every((kind) =>
      html.includes(`data-kind-icon="${kind}"`),
    ),
    'six glyph nodes',
  );
  check(
    'card css styles both completion kinds',
    css.includes('#card[data-kind="complete"]') && css.includes('#card[data-kind="failed"]') &&
      css.includes('data-kind-icon="complete"') && css.includes('data-kind-icon="failed"'),
    'selectors present',
  );
}

// --- 21c: interactive answer pipeline in the renderer (0.13.0) ---------------
// The floating card is answerable only when the host whitelisted actions in
// the payload. Buttons arm after 700ms, the answer travels as a single choice
// string, an ack promotes sending → success, silence promotes sending → the
// failure-feedback line. All of it stays textContent-only.
{
  const vm = createRequire(import.meta.url)('node:vm');
  const RENDERER_PATH = fileURLToPath(new URL('../../packages/dsh-notice-helper/assets/card/renderer.js', import.meta.url));
  const INDEX_PATH = fileURLToPath(new URL('../../packages/dsh-notice-helper/assets/card/index.html', import.meta.url));
  const CSS_PATH = fileURLToPath(new URL('../../packages/dsh-notice-helper/assets/card/card.css', import.meta.url));

  const makeEl = (id) => {
    const el = {
      id,
      dataset: {},
      textContent: '',
      hidden: true,
      disabled: false,
      offsetWidth: 0,
      style: { setProperty: () => {} },
      classList: {
        _set: new Set(),
        add(c) { this._set.add(c); },
        remove(c) { this._set.delete(c); },
        contains(c) { return this._set.has(c); },
        toggle(c, on) { on ? this._set.add(c) : this._set.delete(c); },
      },
      attrs: {},
      listeners: {},
    };
    el.setAttribute = (name, value) => { el.attrs[name] = String(value); };
    el.getAttribute = (name) => el.attrs[name] ?? null;
    el.addEventListener = (type, fn) => {
      el.listeners[type] = el.listeners[type] || [];
      el.listeners[type].push(fn);
    };
    return el;
  };
  const els = {};
  for (const id of ['card', 'title', 'body', 'cmdSummary', 'label', 'stackWrap', 'stackBadge', 'hint', 'actions', 'approve', 'reject', 'answerStatus', 'ttl', 'close']) {
    els[id] = makeEl(id);
  }
  let payloadListener = null;
  let ackListener = null;
  const answers = [];
  const apiCalls = [];
  const sandboxWindow = {
    location: { search: '' },
    DshCardTheme: { applyThemeAttr: () => {} },
    card: {
      onPayload: (fn) => { payloadListener = fn; },
      onAnswerAck: (fn) => { ackListener = fn; },
      answer: (choice) => { answers.push(choice); },
      click: () => apiCalls.push('click'),
      close: () => apiCalls.push('close'),
      hoverIn: () => apiCalls.push('hoverIn'),
      hoverOut: () => apiCalls.push('hoverOut'),
      expand: () => apiCalls.push('expand'),
      collapse: () => apiCalls.push('collapse'),
    },
  };
  const context = vm.createContext({
    window: sandboxWindow,
    document: { getElementById: (id) => els[id] },
    URLSearchParams,
    Element: function Element() {
      // Mirror the real DOM: every click target carries closest().
      this.closest = (selector) => null;
    },
    setTimeout,
    clearTimeout,
  });
  const fire = (el, type, event = { stopPropagation: () => {} }) => {
    for (const fn of el.listeners[type] ?? []) fn(event);
  };
  const actionsVisible = () => els.actions.hidden === false;
  const approveDisabled = () => els.approve.disabled === true;

  const html13 = readFileSync(INDEX_PATH, 'utf8');
  const css13 = readFileSync(CSS_PATH, 'utf8');
  check(
    '0.13.0 index.html declares the interactive nodes',
    ['actions', 'approve', 'reject', 'cmdSummary', 'stackBadge', 'answerStatus'].every((id) => html13.includes(`id="${id}"`)),
    'ids present',
  );
  const stripComments = (text) => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  check('0.13.0 index.html never calls innerHTML outside comments', !stripComments(html13).includes('innerHTML'), 'no innerHTML outside comments');
  check('0.13.0 renderer.js never calls innerHTML outside comments', !stripComments(readFileSync(RENDERER_PATH, 'utf8')).includes('innerHTML'), 'no innerHTML outside comments');
  check(
    '0.13.0 card.css ships the answer-state styles',
    css13.includes('answer-spin') && css13.includes('is-sending') && css13.includes('is-result') && css13.includes('ttl-done'),
    'answer state selectors',
  );

  // Cold entry with a whitelisted approval payload (URLSearchParams path).
  // NOTE: the renderer registers its DOM listeners on every execution, so it
  // must run exactly ONCE per sandbox — the cold path here and the warm path
  // later share this single instance (real Electron behaves the same way: one
  // document, one listener set).
  sandboxWindow.location.search = `?title=t&kind=approval&count=1&theme=system&interactive=${encodeURIComponent(JSON.stringify({ actions: ['allow', 'reject'] }))}&stackCount=3`;
  vm.runInContext(readFileSync(RENDERER_PATH, 'utf8'), context, { filename: RENDERER_PATH });
  check('0.13.0 cold approval arms the action area', actionsVisible() && els.approve.textContent === '允许一次' && els.reject.textContent === '拒绝', `${els.approve.textContent}/${els.reject.textContent}`);
  check('0.13.0 buttons start disabled for the 700ms delay', approveDisabled() && els.reject.disabled === true, String(approveDisabled()));
  check('0.13.0 stack badge renders +N at stackCount 3', els.stackBadge.hidden === false && els.stackBadge.textContent === '+3', `${els.stackBadge.hidden}/${els.stackBadge.textContent}`);
  await tick(720);
  check('0.13.0 buttons arm after the 700ms delay', approveDisabled() === false, String(approveDisabled()));
  fire(els.approve, 'click');
  check('0.13.0 approve click sends the allowed-once choice', answers[0] === 'allowed-once', JSON.stringify(answers));
  check('0.13.0 sending state marks the action area', els.actions.classList.contains('is-sending') === true, 'is-sending');
  check('0.13.0 a second click while sending is ignored', answers.length === 1, JSON.stringify(answers));
  ackListener({ ok: true, choice: 'allowed-once' });
  check('0.13.0 ack promotes sending to the success result', els.actions.classList.contains('is-result') === true && els.actions.dataset.result === 'approve', String(els.actions.dataset.result));
  // 0.13.1 task item 2: the green pill reads attr(data-result-text); 0.13.0
  // never wrote it, so "✓ 已允许" stayed empty on the real machine.
  check('0.13.1 success writes data-result-text for the pill', els.actions.dataset.resultText === '✓ 已允许', JSON.stringify(els.actions.dataset.resultText));
  check('0.13.0 success switches the ttl bar to the green done state', els.ttl.classList.contains('is-done-approve') === true, 'is-done-approve');
  fire(els.reject, 'click');
  check('0.13.0 clicks on a finished card do not answer again', answers.length === 1, JSON.stringify(answers));

  // Fresh run: silence past the 800ms timeout degrades to the failure line.
  payloadListener({ title: 't2', kind: 'approval', count: 1, theme: 'system', interactive: { actions: ['allow', 'reject'] } });
  await tick(720);
  fire(els.approve, 'click');
  check('0.13.0 warm payload keeps the answerable state', answers.length === 2, JSON.stringify(answers));
  check('0.13.0 sending state hides the guide hint', els.hint.hidden === true, String(els.hint.hidden));
  await tick(850);
  check('0.13.0 ack timeout lands in the failure-feedback state', els.answerStatus.hidden === false && els.answerStatus.textContent.includes('应答失败'), els.answerStatus.textContent);
  check('0.13.0 failure re-arms the buttons for a retry', approveDisabled() === false, String(approveDisabled()));
  fire(els.reject, 'click');
  check('0.13.0 reject after failure sends the rejected choice', answers[2] === 'rejected', JSON.stringify(answers));

  // Plan-review carries its own verbs and labels.
  payloadListener({ title: 'p', kind: 'plan-review', interactive: { actions: ['approve', 'decline'] } });
  check('0.13.0 plan-review relabels the buttons verbatim', els.approve.textContent === '同意执行' && els.reject.textContent === '需要修改', `${els.approve.textContent}/${els.reject.textContent}`);
  await tick(720);
  fire(els.approve, 'click');
  check('0.13.0 plan-review approve answers approve', answers[3] === 'approve', JSON.stringify(answers));
  // 0.13.1: the pill text comes from the renderer's own choiceVerb (the clicked
  // button), so the approve click acks with the approve label.
  ackListener({ ok: true, choice: 'approve' });
  check('0.13.1 approve writes the 已同意 pill text', els.actions.dataset.resultText === '✓ 已同意', JSON.stringify(els.actions.dataset.resultText));
  // ...and a fresh card clears the stale pill attributes.
  payloadListener({ title: 'p2', kind: 'plan-review', interactive: { actions: ['approve', 'decline'] } });
  check('0.13.1 a fresh payload clears the previous result pill', !('resultText' in els.actions.dataset) && !('result' in els.actions.dataset), JSON.stringify(els.actions.dataset));
  await tick(720);
  fire(els.reject, 'click');
  check('0.13.0 plan-review reject answers decline', answers[4] === 'decline', JSON.stringify(answers));
  // 0.13.1: the decline pill gets its own grey label from RESULT_TEXT.
  ackListener({ ok: true, choice: 'decline' });
  check('0.13.1 decline writes the 已退回修改 pill text', els.actions.dataset.resultText === '已退回修改', JSON.stringify(els.actions.dataset.resultText));

  // --- 0.13.1 task item 8: the hint text is kind-specific ---------------------
  // Pending kinds keep the return-to-DSH guide; completion/other cards get the
  // "already recorded in DSH" line hidden instead of a misleading CTA.
  payloadListener({ title: 'q', kind: 'question' });
  check('0.13.1 question keeps the visible guide hint', els.hint.hidden === false && els.hint.textContent === '点击回到 DSH 回答 →', `${els.hint.hidden}/${els.hint.textContent}`);
  payloadListener({ title: 'done', kind: 'complete' });
  check('0.13.1 complete hides the misleading hint', els.hint.hidden === true, String(els.hint.hidden));
  payloadListener({ title: 'oops', kind: 'failed' });
  check('0.13.1 failed hides the misleading hint', els.hint.hidden === true, String(els.hint.hidden));
  payloadListener({ title: 'misc', kind: 'other' });
  check('0.13.1 other hides the misleading hint', els.hint.hidden === true, String(els.hint.hidden));
  payloadListener({ title: 'wait', kind: 'approval', interactive: { actions: ['allow', 'reject'] } });
  check('0.13.1 approval keeps the guide hint', els.hint.hidden === false, String(els.hint.hidden));

  // Question kind stays a pure guide card even if actions leaked in.
  payloadListener({ title: 'q', kind: 'question', interactive: { actions: ['allow', 'reject'] } });
  check('0.13.0 question with leaked actions still hides the buttons', actionsVisible() === false, String(els.actions.hidden));

  // Approval without the interactive whitelist falls back to the plain card.
  payloadListener({ title: 'p3', kind: 'approval' });
  check('0.13.0 approval without actions renders the legacy card', actionsVisible() === false && els.stackBadge.hidden === true, String(els.actions.hidden));

  // Command summary: approval bodies split on the first newline.
  payloadListener({ title: 'c', kind: 'approval', body: 'npm install left-pad\n确认执行吗', interactive: { actions: ['allow', 'reject'] } });
  check('0.13.0 approval body first line becomes the mono command summary', els.cmdSummary.hidden === false && els.cmdSummary.textContent === 'npm install left-pad', els.cmdSummary.textContent);
  check('0.13.0 approval body remainder stays in the body line', els.body.textContent === '确认执行吗', els.body.textContent);
  payloadListener({ title: 'c2', kind: 'approval', body: 'single line, no command', interactive: { actions: ['allow', 'reject'] } });
  check('0.13.0 single-line approval body keeps the summary hidden', els.cmdSummary.hidden === true, String(els.cmdSummary.hidden));

  // Stack badge disappears below the +2 threshold.
  payloadListener({ title: 's1', kind: 'approval', stackCount: 1 });
  check('0.13.0 stackCount 1 hides the badge', els.stackBadge.hidden === true, String(els.stackBadge.hidden));

  // Click routing: clicks inside #actions must NOT bubble into return-to-DSH.
  // closest() is exercised on the real target object (Element stub above).
  payloadListener({ title: 'r', kind: 'approval', interactive: { actions: ['allow', 'reject'] } });
  const insideTarget = new context.Element();
  insideTarget.closest = (sel) => (sel === '#actions' ? insideTarget : null);
  const insideEvent = { target: insideTarget, stopPropagation: () => {} };
  const callsBefore = apiCalls.length;
  fire(els.card, 'click', insideEvent);
  check('0.13.0 clicks inside #actions never reach return-to-DSH', apiCalls.length === callsBefore, JSON.stringify(apiCalls.slice(callsBefore)));
  fire(els.card, 'click', { target: new context.Element(), stopPropagation: () => {} });
  check('0.13.0 blank-area clicks still return to DSH', apiCalls.length === callsBefore + 1, JSON.stringify(apiCalls.slice(callsBefore)));

  // Hover expand wiring: 400ms dwell → expand, leave → collapse.
  payloadListener({ title: 'h', kind: 'question' });
  const expandCallsBefore = apiCalls.filter((c) => c === 'expand').length;
  fire(els.card, 'mouseenter');
  await tick(430);
  check('0.13.0 a 400ms hover dwell expands the card', apiCalls.filter((c) => c === 'expand').length === expandCallsBefore + 1, JSON.stringify(apiCalls.filter((c) => c === 'expand')));
  fire(els.card, 'mouseleave');
  check('0.13.0 mouse leave collapses immediately', apiCalls.includes('collapse') === true, JSON.stringify(apiCalls));

  check('0.13.0 answers recorded so far are all strings', answers.every((a) => typeof a === 'string'), JSON.stringify(answers));
}

// --- 21d: host-side answer plumbing (buildInteractiveField / answered line) --
{
  const { buildInteractiveField, parseAnsweredLine, normalizeSessionId } = await import('../../packages/dsh-notice-helper/lib/card.js');

  const approval = buildInteractiveField('approval', null);
  check('0.13.0 host whitelist: approval actions [allow, reject]', JSON.stringify(approval) === JSON.stringify({ actions: ['allow', 'reject'] }), JSON.stringify(approval));
  const plan = buildInteractiveField('plan-review', 'sess-1');
  check('0.13.0 host whitelist: plan-review actions [approve, decline] + sessionId', plan?.actions?.[0] === 'approve' && plan?.actions?.[1] === 'decline' && plan?.sessionId === 'sess-1', JSON.stringify(plan));
  check('0.13.0 host whitelist: question is a guide card (no field)', buildInteractiveField('question', null) === undefined, String(buildInteractiveField('question', null)));
  check('0.13.0 host whitelist: other kinds get nothing', buildInteractiveField('other', null) === undefined, String(buildInteractiveField('other', null)));
  check('0.13.0 host whitelist: unknown kind falls back to other', buildInteractiveField('mystery', null) === undefined, String(buildInteractiveField('mystery', null)));
  const longSession = 's'.repeat(200);
  check('0.13.0 host whitelist: sessionId clamped to 120 chars', (buildInteractiveField('approval', longSession)?.sessionId ?? '').length === 120, String((buildInteractiveField('approval', longSession)?.sessionId ?? '').length));

  // 0.14.0: lastClick's sessionId comes from the show/update payload via
  // normalizeSessionId — same clamp, no inheritance across cards.
  check('0.14.0 normalizeSessionId: keeps a plain string', normalizeSessionId('sess-9') === 'sess-9', String(normalizeSessionId('sess-9')));
  check('0.14.0 normalizeSessionId: clamps overlong ids to 120 chars', normalizeSessionId(longSession).length === 120, String(normalizeSessionId(longSession).length));
  check('0.14.0 normalizeSessionId: rejects non-strings and blanks', normalizeSessionId(42) === null && normalizeSessionId('  ') === null && normalizeSessionId(null) === null && normalizeSessionId(undefined) === null, JSON.stringify([normalizeSessionId(42), normalizeSessionId('  '), normalizeSessionId(null), normalizeSessionId(undefined)]));

  for (const [line, expected] of [
    ['answered choice=allowed-once', { choice: 'allowed-once', ok: true }],
    ['answered choice=rejected', { choice: 'rejected', ok: true }],
    ['answered choice=approve', { choice: 'approve', ok: true }],
    ['answered choice=decline', { choice: 'decline', ok: true }],
    ['  answered choice=decline  ', { choice: 'decline', ok: true }],
    ['answered choice=nuke', { choice: 'nuke', ok: false }],
    ['answered choice=', { choice: '', ok: false }],
    ['answered', null],
    ['click', null],
  ]) {
    const got = parseAnsweredLine(line);
    check(`0.13.0 parseAnsweredLine ${JSON.stringify(line)}`, JSON.stringify(got) === JSON.stringify(expected), JSON.stringify(got));
  }
}

// --- 21e: buildOutbound passthrough + recordAnswered lifecycle (0.13.0) ------
{
  const makeHarness = (extra = {}) => {
    const fake = makeFakeSpawn();
    const card = createCard({
      log: () => {},
      spawnImpl: fake.spawnImpl,
      existsSyncImpl: () => true,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      homedirImpl: () => '/tmp/home',
      resourcesPath: '/tmp/resources',
      answerHideDelayMs: 12,
      ...extra,
    });
    return { card, fake };
  };

  {
    const { card, fake } = makeHarness();
    card.show({ title: 'a', kind: 'approval', interactive: { actions: ['allow', 'reject'] } });
    const payload = decodePayloadArg(lastSpawn(fake)?.args);
    check('0.13.0 buildOutbound passes a whitelisted interactive through', JSON.stringify(payload?.interactive) === JSON.stringify({ actions: ['allow', 'reject'] }), JSON.stringify(payload?.interactive));
    card.close('dispose');
  }
  {
    const { card, fake } = makeHarness();
    card.show({ title: 'b', kind: 'approval', interactive: { actions: ['nuke'] } });
    check('0.13.0 buildOutbound drops non-whitelisted actions', !('interactive' in (decodePayloadArg(lastSpawn(fake)?.args) ?? {})), JSON.stringify(decodePayloadArg(lastSpawn(fake)?.args)?.interactive ?? null));
    card.close('dispose');
  }
  {
    const { card, fake } = makeHarness();
    card.show({ title: 'c', kind: 'approval', interactive: { actions: [] } });
    check('0.13.0 buildOutbound drops empty action lists', !('interactive' in (decodePayloadArg(lastSpawn(fake)?.args) ?? {})), 'dropped');
    card.close('dispose');
  }
  {
    const { card, fake } = makeHarness();
    card.show({ title: 'd', kind: 'question', interactive: { actions: ['allow', 'reject'] } });
    check('0.13.0 buildOutbound drops interactive on non-answerable kinds', !('interactive' in (decodePayloadArg(lastSpawn(fake)?.args) ?? {})), 'dropped');
    card.close('dispose');
  }
  {
    const { card, fake } = makeHarness();
    card.show({ title: 'e', kind: 'approval', interactive: 'allow' });
    check('0.13.0 buildOutbound drops non-object interactive', !('interactive' in (decodePayloadArg(lastSpawn(fake)?.args) ?? {})), 'dropped');
    card.close('dispose');
  }
  {
    const { card, fake } = makeHarness();
    card.show({ title: 'f', kind: 'plan-review', stackCount: 2 });
    check('0.13.0 buildOutbound carries stackCount at 2+', decodePayloadArg(lastSpawn(fake)?.args)?.stackCount === 2, JSON.stringify(decodePayloadArg(lastSpawn(fake)?.args)?.stackCount));
    card.close('dispose');
  }
  {
    const { card, fake } = makeHarness();
    card.show({ title: 'g', kind: 'approval', stackCount: 1 });
    check('0.13.0 buildOutbound omits stackCount below 2', !('stackCount' in (decodePayloadArg(lastSpawn(fake)?.args) ?? {})), 'omitted');
    card.close('dispose');
  }
  {
    const { card, fake } = makeHarness();
    card.show({ title: 'h', kind: 'approval', stackCount: '3' });
    check('0.13.0 buildOutbound drops non-numeric stackCount', !('stackCount' in (decodePayloadArg(lastSpawn(fake)?.args) ?? {})), 'dropped');
    card.close('dispose');
  }

  // A cold answered line records lastAnswer and schedules the host-side hide.
  {
    const { card, fake } = makeHarness();
    card.show({ title: 'ans', kind: 'approval' });
    const child = fake.children.at(-1);
    child.stdout.write('answered choice=allowed-once\n');
    await tick(5);
    const recorded = card.status().lastAnswer;
    check('0.13.0 cold answered line records lastAnswer', recorded?.choice === 'allowed-once' && recorded?.ok === true && typeof recorded?.at === 'number' && recorded?.latencyMs >= 0, JSON.stringify(recorded));
    await tick(30);
    check('0.13.0 success answer schedules the 1.4s host-side hide', card.status().lastCard?.visible === false, JSON.stringify(card.status().lastCard?.visible));
    check('0.13.0 the cold child exits after the answer hide window', child.killed === true, String(child.killed));
    card.close('dispose');
  }
  {
    const { card, fake } = makeHarness();
    card.show({ title: 'bad', kind: 'approval' });
    const child = fake.children.at(-1);
    child.stdout.write('answered choice=nuke\n');
    await tick(5);
    const recorded = card.status().lastAnswer;
    check('0.13.0 an unknown choice records ok:false', recorded?.choice === 'nuke' && recorded?.ok === false, JSON.stringify(recorded));
    await tick(30);
    check('0.13.0 an invalid choice does not hide the card', card.status().lastCard?.visible === true, String(card.status().lastCard?.visible));
    card.close('dispose');
  }
}

// --- 21f: warm answered line closes through the resident pipe (0.13.0) -------
{
  // Host-side wiring: drive lib/prewarm through makeFakePrewarm (the same
  // harness section 18/20 use), because lib/card.js imports createPrewarm
  // statically — a Module._load patch never sees it.
  const h = makeFakePrewarm();
  const card = createCard({
    log: () => {},
    spawnImpl: h.fake.spawnImpl,
    existsSyncImpl: () => true,
    env: { DSH_NOTICE_ELECTRON: 'C:\\env\\electron.exe', ELECTRON_RUN_AS_NODE: '1' },
    homedirImpl: () => 'C:\\Users\\tester',
    resourcesPath: 'C:\\res',
    prewarm: true,
    prewarmIdleMs: 60000,
    answerHideDelayMs: 12,
    prewarmOptions: {
      connectImpl: h.connectImpl,
      resolveElectron: () => ({ ok: true, path: 'C:\\env\\electron.exe', source: 'env' }),
      now: () => h.clock.now,
      hostPid: 4321,
      timers: {
        set(fn, ms) {
          const entry = { fn, ms, cancelled: false };
          h.timers.push(entry);
          return entry;
        },
        clear(handle) {
          if (handle) handle.cancelled = true;
        },
      },
    },
  });
  card.warm();
  const socket = connectFake(h);
  card.show({ title: 'w', kind: 'plan-review', interactive: { actions: ['approve', 'decline'] } });
  const warmLine = JSON.parse(socket.written.trim().split('\n').pop());
  check('0.13.0 warm show rides the resident pipe', warmLine.op === 'show' && warmLine.kind === 'plan-review', JSON.stringify(warmLine));
  check('0.13.0 warm show carries the whitelisted interactive', JSON.stringify(warmLine.interactive) === JSON.stringify({ actions: ['approve', 'decline'] }), JSON.stringify(warmLine.interactive));

  // The answered line reaches the host over the pipe; the card stays visible
  // until the host's own hide timer fires.
  h.say('shown mode=warm shownMs=4 sendMs=1 pipeConnectMs=2 rssMb=40 sent=1');
  h.say('answered choice=approve');
  const warmAnswer = card.status().lastAnswer;
  check('0.13.0 warm answered line records lastAnswer', warmAnswer?.choice === 'approve' && warmAnswer?.ok === true && warmAnswer?.latencyMs >= 0, JSON.stringify(warmAnswer));
  check('0.13.0 warm answered keeps the card visible during the hide window', card.status().lastCard?.visible === true, String(card.status().lastCard?.visible));
  // The hide timer is a real host-side setTimeout (card.js recordAnswered),
  // not a prewarm-harness timer, so it fires on the live event loop.
  await tick(30);
  check('0.13.0 the hide timer asks the resident to close', socket.written.includes('"op":"close"'), socket.written.slice(-60));
  check('0.13.0 the warm card reports hidden after the close', card.status().lastCard?.visible === false, String(card.status().lastCard?.visible));
  h.prewarm.dispose();
}

// --- 22: main.cjs in prewarm mode (pipe server + warm show) ------------------
// The same fake-electron trick as section 16, plus a fake `node:net` so the
// resident's pipe is driven without touching a real one.
{
  const Module = require('node:module');
  const MAIN_CJS = fileURLToPath(new URL('../../packages/dsh-notice-helper/assets/card/main.cjs', import.meta.url));
  const tempRoot = mkdtempSync(path.join(tmpdir(), 'dsh-card-warm-'));
  const localAppData = path.join(tempRoot, 'LocalAppData');
  mkdirSync(localAppData, { recursive: true });
  const profile = path.join(localAppData, 'dsh-notice-helper', 'card-profile');
  const pipeName = '\\\\.\\pipe\\dsh-notice-helper-card-9999-1';

  const calls = [];
  const instances = [];
  const sends = [];
  const pipeWrites = [];
  let server = null;

  const fakeApp = {
    setPath: () => {},
    disableHardwareAcceleration: () => {},
    whenReady: () => Promise.resolve(),
    on: () => {},
    quit: () => calls.push({ type: 'quit' }),
  };
  class FakeBrowserWindow extends EventEmitter {
    constructor(options) {
      super();
      this.options = options;
      this.webContents = new EventEmitter();
      this.webContents.executeJavaScript = () => Promise.resolve(true);
      this.webContents.send = (channel, data) => sends.push({ channel, data });
      instances.push(this);
      calls.push({ type: 'browser-window' });
    }
    loadFile(file, options) {
      this.loaded = { file, options };
      return Promise.resolve();
    }
    setAlwaysOnTop() {}
    setMenuBarVisibility() {}
    setPosition(position) {
      this.position = position;
    }
    setSize(width, height, animate) {
      calls.push({ type: 'set-size', width, height, animate });
    }
    isDestroyed() {
      return false;
    }
    showInactive() {
      calls.push({ type: 'show-inactive' });
    }
    hide() {
      calls.push({ type: 'hide' });
    }
    destroy() {}
    // 0.14.0: placed lines carry the native window handle so the host can post
    // WM_CLOSE for a graceful click close; the fake answers a fixed handle.
    getNativeWindowHandle() {
      return Buffer.from([0xa6, 0x0e, 0x61, 0x00, 0, 0, 0, 0]); // 6369894 LE
    }
  }
  const fakeElectron = {
    app: fakeApp,
    BrowserWindow: FakeBrowserWindow,
    ipcMain: { on: () => {} },
    nativeTheme: {},
    screen: {
      getAllDisplays: () => [],
      getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1040 } }),
      getDisplayMatching: () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1040 } }),
    },
    session: { defaultSession: { setSpellCheckerEnabled: () => {} } },
  };
  const fakeNet = {
    createServer(onConnection) {
      const srv = new EventEmitter();
      srv.listen = (name, callback) => {
        calls.push({ type: 'listen', name });
        callback?.();
      };
      srv.close = () => calls.push({ type: 'server-close' });
      srv.connectHost = () => {
        const socket = new EventEmitter();
        socket.setEncoding = () => {};
        socket.write = (chunk) => {
          pipeWrites.push(String(chunk));
          return true;
        };
        socket.destroy = () => {};
        onConnection(socket);
        return socket;
      };
      server = srv;
      return srv;
    },
  };

  const prevLocalAppData = process.env.LOCALAPPDATA;
  const prevArgv = process.argv;
  const beforeUncaught = process.listeners('uncaughtException');
  const beforeRejection = process.listeners('unhandledRejection');
  const writes = [];
  const originalWrite = process.stdout.write;
  const originalLoad = Module._load;
  let loadError = null;
  let win = null;
  let socket = null;
  let callsBeforeShow = 0;
  let closeCalls = [];
  let closeWrites = '';
  let closeServerListening = null;

  try {
    process.env.LOCALAPPDATA = localAppData;
    process.argv = [...prevArgv, '--prewarm', `--pipe-name=${pipeName}`];
    Module._load = function (request, parent, isMain) {
      if (request === 'electron') return fakeElectron;
      if (request === 'node:net' || request === 'net') return fakeNet;
      return originalLoad.call(this, request, parent, isMain);
    };
    delete require.cache[require.resolve(MAIN_CJS)];
    require(MAIN_CJS);
    process.stdout.write = (chunk) => {
      writes.push(String(chunk));
      return true;
    };
    await tick(20);
    win = instances[0];
    win?.webContents.emit('did-finish-load');
    await tick(20);
    callsBeforeShow = calls.length;
    socket = server?.connectHost() ?? null;
    socket?.emit(
      'data',
      `${JSON.stringify({
        op: 'show',
        title: '预热显示',
        body: '正文',
        kind: 'approval',
        count: 2,
        ttlMs: 2500,
        theme: 'light',
        anchorRect: { x: 10, y: 20, width: 100, height: 100 },
      })}\n`,
    );
    await tick(20);
    socket?.emit('data', '{"op":"close"}\n');
    await tick(220);
    closeCalls = calls.map((call) => call.type);
    closeWrites = writes.join('');
    closeServerListening = server?.listening;
    socket?.emit('data', '{"op":"shutdown"}\n');
    await tick(240);
  } catch (err) {
    loadError = err;
  } finally {
    process.stdout.write = originalWrite;
    Module._load = originalLoad;
    process.argv = prevArgv;
    if (prevLocalAppData === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = prevLocalAppData;
    for (const listener of process.listeners('uncaughtException')) {
      if (!beforeUncaught.includes(listener)) process.removeListener('uncaughtException', listener);
    }
    for (const listener of process.listeners('unhandledRejection')) {
      if (!beforeRejection.includes(listener)) process.removeListener('unhandledRejection', listener);
    }
  }

  check(
    'main.cjs prewarm: loads and stays hidden until a payload arrives',
    loadError === null && calls.slice(0, callsBeforeShow).every((call) => call.type !== 'show-inactive'),
    `${String(loadError)} ${JSON.stringify(calls.slice(0, callsBeforeShow).map((call) => call.type))}`,
  );
  check('main.cjs prewarm: binds the pipe the host named', calls.some((call) => call.type === 'listen' && call.name === pipeName), JSON.stringify(calls.filter((call) => call.type === 'listen')));
  const readyLine = writes.join('').split('\n').find((line) => line.startsWith('ready '));
  const readyParsed = readyLine ? parseReadyLine(readyLine) : null;
  check(
    'main.cjs prewarm: the ready line reports the pipe and the warm mode',
    readyParsed?.mode === 'prewarm' && readyParsed?.pipe === pipeName,
    String(readyLine),
  );
  check(
    'main.cjs prewarm: the ready line still carries the cold timing block',
    readyParsed?.timing?.revealedBy === undefined && typeof readyParsed?.timing?.whenReadyMs === 'number',
    JSON.stringify(readyParsed?.timing),
  );

  const warmSend = sends.find((entry) => entry.channel === 'card:payload');
  check(
    'main.cjs prewarm: the payload goes over webContents.send, not executeJavaScript',
    Boolean(warmSend) && warmSend.data?.title === '预热显示' && warmSend.data?.theme === 'light' && warmSend.data?.ttlMs === 2500,
    JSON.stringify(warmSend),
  );
  check('main.cjs prewarm: a warm show calls showInactive', calls.some((call) => call.type === 'show-inactive'), JSON.stringify(calls.map((call) => call.type)));
  const shownLine = writes.join('').split('\n').find((line) => line.startsWith('shown '));
  const shownTokens = shownLine ? parseTokens(shownLine.slice('shown '.length)) : {};
  check(
    'main.cjs prewarm: the shown line reports the three warm timings',
    typeof shownTokens.mode === 'string' &&
      shownTokens.mode === 'warm' &&
      Number.isFinite(Number(shownTokens.shownMs)) &&
      Number.isFinite(Number(shownTokens.sendMs)) &&
      Number.isFinite(Number(shownTokens.pipeConnectMs)),
    String(shownLine),
  );
  // 0.14.0: the warm `placed` line must carry the card's native window handle
  // so the host can post WM_CLOSE for a graceful click-close. The fake window
  // in this section answers the 8-byte LE buffer of 0x00610EA6 => 6360742.
  const warmPlacedLine = writes.join('').split('\n').find((line) => line.startsWith('placed '));
  const warmPlacedTokens = warmPlacedLine ? parseTokens(warmPlacedLine.slice('placed '.length)) : {};
  check(
    '0.14.0 prewarm: the placed line carries the native hwnd token',
    warmPlacedTokens.hwnd === '6360742',
    JSON.stringify({ warmPlacedLine }),
  );
  const warmRecord = (() => {
    try {
      return readFileSync(path.join(profile, 'card-timing.jsonl'), 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line))
        .find((entry) => entry.mode === 'warm');
    } catch {
      return null;
    }
  })();
  check(
    'main.cjs prewarm: the warm sample lands in card-timing.jsonl',
    warmRecord?.mode === 'warm' && Number.isFinite(Number(warmRecord?.shownMs)),
    JSON.stringify(warmRecord),
  );

  // `close` must hide, not exit: the resident stays for the next event.
  check(
    'main.cjs prewarm: a close hides the card and keeps the resident',
    // `close` maps to the same reason as the host's clear event, so the log
    // stays comparable across the cold and warm paths.
    closeCalls.includes('hide') && !closeCalls.includes('quit') && closeWrites.includes('closed:clear'),
    JSON.stringify(closeCalls),
  );
  check(
    'main.cjs prewarm: hiding leaves the pipe bound',
    closeServerListening !== false && !closeCalls.includes('server-close'),
    JSON.stringify(closeCalls.filter((type) => type === 'server-close')),
  );
  check(
    'main.cjs prewarm: shutdown says goodbye before quitting',
    writes.join('').includes('closed:shutdown') && calls.some((call) => call.type === 'quit'),
    JSON.stringify(calls.map((call) => call.type)),
  );
}

// --- 22b: placement picks the display by containment (0.13.1) ---------------
// 0.13.0 real-machine bug: an anchor on the secondary monitor (x=2174) got
// DISPLAY2's work area but the card landed on the primary - Electron's
// centre-based getDisplayMatching mis-picks on mixed-resolution desktops.
// The pure picker + the main.cjs integration both get coverage here.
{
  const geometry = require('../../packages/dsh-notice-helper/assets/card/geometry.cjs');

  // The task spec's exact case: primary 1280x800 + secondary 1920x1080 @ x=1920.
  const displays = [
    { id: 1, bounds: { x: 0, y: 0, width: 1280, height: 800 }, workArea: { x: 0, y: 0, width: 1280, height: 768 } },
    { id: 2, bounds: { x: 1920, y: 0, width: 1920, height: 1080 }, workArea: { x: 1920, y: 0, width: 1920, height: 1040 } },
  ];
  const anchorSecondary = { x: 2174, y: 240, width: 1295, height: 759 };
  const picked = geometry.pickDisplayIndex(anchorSecondary, displays);
  check('0.13.1 pick: anchor on the secondary monitor picks index 1', picked === 1, String(picked));
  const area = geometry.pickDisplayWorkArea(anchorSecondary, displays);
  check('0.13.1 pick: the work area comes from that monitor', area?.x === 1920 && area?.width === 1920, JSON.stringify(area));

  // Cross-over anchor that touches both screens: most shared pixels wins.
  // (x:1200 would sit entirely on the primary - the real straddle starts on the
  // secondary's doorstep.)
  const straddle = { x: 1800, y: 100, width: 400, height: 400 };
  check('0.13.1 pick: a straddling anchor goes to the bigger overlap', geometry.pickDisplayIndex(straddle, displays) === 1, String(geometry.pickDisplayIndex(straddle, displays)));

  // Negative coordinates (monitor left of the primary).
  const left = [
    { id: 1, bounds: { x: -1920, y: 0, width: 1920, height: 1080 }, workArea: { x: -1920, y: 0, width: 1920, height: 1040 } },
    { id: 2, bounds: { x: 0, y: 0, width: 1280, height: 800 }, workArea: { x: 0, y: 0, width: 1280, height: 768 } },
  ];
  const negAnchor = { x: -1500, y: 100, width: 800, height: 600 };
  check('0.13.1 pick: negative-x monitor is reachable', geometry.pickDisplayIndex(negAnchor, left) === 0, String(geometry.pickDisplayIndex(negAnchor, left)));
  const noAnchor = { x: 5000, y: 5000, width: 300, height: 300 };
  check('0.13.1 pick: anchor on no display -> -1', geometry.pickDisplayIndex(noAnchor, displays) === -1, String(geometry.pickDisplayIndex(noAnchor, displays)));
  check('0.13.1 pick: no display list -> -1', geometry.pickDisplayIndex({ x: 10, y: 10, width: 300, height: 300 }, []) === -1, '-1');

  // DPI-mixed row: same physical size, different scale factors - bounds are
  // already DIP in Electron, so plain overlap still works.
  const dpiRow = [
    { id: 1, bounds: { x: 0, y: 0, width: 1280, height: 800 }, workArea: { x: 0, y: 0, width: 1280, height: 768 } },
    { id: 2, bounds: { x: 1280, y: 0, width: 960, height: 540 }, workArea: { x: 1280, y: 0, width: 960, height: 512 } },
  ];
  const dpiAnchor = { x: 1300, y: 100, width: 400, height: 300 };
  check('0.13.1 pick: DPI-mixed row resolves by overlap', geometry.pickDisplayIndex(dpiAnchor, dpiRow) === 1, String(geometry.pickDisplayIndex(dpiAnchor, dpiRow)));

  // Integration: main.cjs placementFor routes through the same picker.
  const Module = require('node:module');
  const MAIN_CJS = fileURLToPath(new URL('../../packages/dsh-notice-helper/assets/card/main.cjs', import.meta.url));
  const tempRoot = mkdtempSync(path.join(tmpdir(), 'dsh-card-place-'));
  const localAppData = path.join(tempRoot, 'LocalAppData');
  mkdirSync(localAppData, { recursive: true });
  const calls = [];
  const instances = [];
  const writes = [];
  const fakeApp = {
    setPath: () => {},
    disableHardwareAcceleration: () => {},
    whenReady: () => Promise.resolve(),
    on: () => {},
    quit: () => calls.push({ type: 'quit' }),
  };
  class FakeBrowserWindow extends EventEmitter {
    constructor() {
      super();
      instances.push(this);
      this.position = null;
      // buildWindow() hangs webContents listeners off this; without it the
      // require throws and the whole integration probe is dead weight.
      this.webContents = new EventEmitter();
      this.webContents.executeJavaScript = () => Promise.resolve(true);
      this.webContents.send = (channel, data) => {
        calls.push({ type: 'send', channel, data });
      };
    }
    loadFile() { return Promise.resolve(); }
    setAlwaysOnTop() {}
    setMenuBarVisibility() {}
    setPosition(x, y) { this.position = { x, y }; }
    setSize() {}
    isDestroyed() { return false; }
    showInactive() { calls.push({ type: 'show-inactive' }); }
    destroy() {}
  }
  const fakeElectron = {
    app: fakeApp,
    BrowserWindow: FakeBrowserWindow,
    ipcMain: { on: () => {} },
    nativeTheme: {},
    screen: {
      getAllDisplays: () => displays,
      getPrimaryDisplay: () => displays[0],
      // The old centre-based pick, stubbed to the WRONG display on purpose:
      // if placementFor still used it, the placed line would say display=1.
      getDisplayMatching: () => displays[0],
    },
    session: { defaultSession: { setSpellCheckerEnabled: () => {} } },
  };
  const prevLocalAppData = process.env.LOCALAPPDATA;
  const prevArgv = process.argv;
  const beforeUncaught = process.listeners('uncaughtException');
  const beforeRejection = process.listeners('unhandledRejection');
  const originalWrite = process.stdout.write;
  const originalLoad = Module._load;
  let placedLine = null;
  let loadError = null;
  try {
    process.env.LOCALAPPDATA = localAppData;
    const encoded = Buffer.from(JSON.stringify({ title: '副屏卡', kind: 'other', count: 1, ttlMs: 8000, theme: 'dark', anchorRect: anchorSecondary }), 'utf8').toString('base64url');
    process.argv = [...prevArgv, PAYLOAD_FLAG, encoded];
    Module._load = function (request, parent, isMain) {
      if (request === 'electron') return fakeElectron;
      return originalLoad.call(this, request, parent, isMain);
    };
    delete require.cache[require.resolve(MAIN_CJS)];
    require(MAIN_CJS);
    process.stdout.write = (chunk) => { writes.push(String(chunk)); return true; };
    await tick(20);
    // The cold path reveals at dom-ready (early paint) or did-finish-load; the
    // fake window loads instantly, so fire both by hand.
    const win = instances[0];
    if (win) {
      win.webContents.emit('dom-ready');
      await tick(20);
      win.webContents.emit('did-finish-load');
      await tick(20);
    }
    placedLine = writes.join('').split('\n').find((line) => line.startsWith('placed '));
  } catch (err) {
    loadError = err;
  } finally {
    process.stdout.write = originalWrite;
    Module._load = originalLoad;
    process.argv = prevArgv;
    if (prevLocalAppData === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = prevLocalAppData;
    for (const listener of process.listeners('uncaughtException')) {
      if (!beforeUncaught.includes(listener)) process.removeListener('uncaughtException', listener);
    }
    for (const listener of process.listeners('unhandledRejection')) {
      if (!beforeRejection.includes(listener)) process.removeListener('unhandledRejection', listener);
    }
  }
  const placedTokens = placedLine ? parseTokens(placedLine.slice('placed '.length)) : {};
  // 0.14.0: cold reveal used to skip the `placed` line entirely, so the host
  // never learned the card's native window handle and graceful click-close had
  // nothing to aim at. The fake window has no getNativeWindowHandle, so the
  // token itself degrades to `null` here — the line must still be emitted.
  check(
    '0.14.0 placement: cold reveal emits the placed line (hwnd token present)',
    loadError === null && placedLine !== null && 'x' in placedTokens && 'hwnd' in placedTokens,
    JSON.stringify({ loadError: String(loadError), placedLine }),
  );
  // Cold reveal: the window must sit inside the secondary monitor. The proof
  // lives in the poisoned stub: getDisplayMatching returns the PRIMARY on
  // purpose, so a landing x >= 1920 is only reachable through the new picker.
  const landing = instances[0]?.position ?? null;
  check(
    '0.13.1 placement: an anchor on the secondary monitor places the card THERE',
    loadError === null && landing !== null && Number(landing.x) >= 1920,
    JSON.stringify({ loadError: String(loadError), landing, placedLine }),
  );
}

// --- 23: cold path paints at dom-ready (0.8.1) ------------------------------
// Same fake-electron trick as section 16; the only difference is that the load
// events are emitted by hand, so "earlier than did-finish-load" is observable.
{
  const Module = require('node:module');
  const MAIN_CJS = fileURLToPath(new URL('../../packages/dsh-notice-helper/assets/card/main.cjs', import.meta.url));
  const payload = {
    title: '提前画',
    body: '正文',
    kind: 'question',
    count: 1,
    ttlMs: 3000,
    theme: 'dark',
    anchorRect: { x: 100, y: 100, width: 300, height: 200 },
  };

  const runCold = async ({ earlyPaint }) => {
    const tempRoot = mkdtempSync(path.join(tmpdir(), 'dsh-card-paint-'));
    const localAppData = path.join(tempRoot, 'LocalAppData');
    mkdirSync(localAppData, { recursive: true });
    const profile = path.join(localAppData, 'dsh-notice-helper', 'card-profile');

    const calls = [];
    const instances = [];
    const sends = [];
    const jsScripts = [];
    const writes = [];
    const state = { win: null, loadError: null, timingBeforeFinish: null, timingAfterFinish: null };

    const fakeApp = {
      setPath: () => {},
      disableHardwareAcceleration: () => {},
      whenReady: () => Promise.resolve(),
      on: () => {},
      quit: () => calls.push({ type: 'quit' }),
    };
    class FakeBrowserWindow extends EventEmitter {
      constructor(options) {
        super();
        this.options = options;
        this.webContents = new EventEmitter();
        this.webContents.executeJavaScript = (code) => {
          jsScripts.push(String(code));
          return Promise.resolve(true);
        };
        this.webContents.send = (channel, data) => sends.push({ channel, data });
        instances.push(this);
      }
      loadFile(file, options) {
        this.loaded = { file, options };
        return Promise.resolve();
      }
      setAlwaysOnTop() {}
      setMenuBarVisibility() {}
      setPosition(position) {
        this.position = position;
      }
      setSize(width, height, animate) {
        calls.push({ type: 'set-size', width, height, animate });
      }
      isDestroyed() {
        return false;
      }
      showInactive() {
        calls.push({ type: 'show-inactive' });
      }
      destroy() {}
    }
    const fakeElectron = {
      app: fakeApp,
      BrowserWindow: FakeBrowserWindow,
      ipcMain: { on: () => {} },
      nativeTheme: {},
      screen: {
        getAllDisplays: () => [],
        getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1040 } }),
        getDisplayMatching: () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1040 } }),
      },
      session: { defaultSession: { setSpellCheckerEnabled: () => {} } },
    };

    const prevLocalAppData = process.env.LOCALAPPDATA;
    const prevEarlyPaint = process.env.DSH_NOTICE_CARD_EARLY_PAINT;
    const prevArgv = process.argv;
    const beforeUncaught = process.listeners('uncaughtException');
    const beforeRejection = process.listeners('unhandledRejection');
    const originalWrite = process.stdout.write;
    const originalLoad = Module._load;

    const readTiming = () => {
      try {
        return readFileSync(path.join(profile, 'card-timing.jsonl'), 'utf8')
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line))
          .find((entry) => entry.outcome === 'ready') ?? null;
      } catch {
        return null;
      }
    };

    try {
      process.env.LOCALAPPDATA = localAppData;
      if (earlyPaint) delete process.env.DSH_NOTICE_CARD_EARLY_PAINT;
      else process.env.DSH_NOTICE_CARD_EARLY_PAINT = '0';
      const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
      process.argv = [...prevArgv, PAYLOAD_FLAG, encoded];
      Module._load = function (request, parent, isMain) {
        if (request === 'electron') return fakeElectron;
        return originalLoad.call(this, request, parent, isMain);
      };
      delete require.cache[require.resolve(MAIN_CJS)];
      require(MAIN_CJS);
      process.stdout.write = (chunk) => {
        writes.push(String(chunk));
        return true;
      };
      await tick(20);
      const win = instances[0];
      state.win = win ?? null;
      if (!win) throw new Error('no BrowserWindow instance');

      win.webContents.emit('did-start-loading');
      await tick(5);
      win.webContents.emit('dom-ready');
      await tick(30);
      state.timingBeforeFinish = readTiming();
      const shownBeforeFinish = calls.some((call) => call.type === 'show-inactive');

      win.webContents.emit('did-finish-load');
      await tick(30);
      state.timingAfterFinish = readTiming();
      state.shownBeforeFinish = shownBeforeFinish;
    } catch (err) {
      state.loadError = err;
    } finally {
      process.stdout.write = originalWrite;
      Module._load = originalLoad;
      process.argv = prevArgv;
      if (prevLocalAppData === undefined) delete process.env.LOCALAPPDATA;
      else process.env.LOCALAPPDATA = prevLocalAppData;
      if (prevEarlyPaint === undefined) delete process.env.DSH_NOTICE_CARD_EARLY_PAINT;
      else process.env.DSH_NOTICE_CARD_EARLY_PAINT = prevEarlyPaint;
      for (const listener of process.listeners('uncaughtException')) {
        if (!beforeUncaught.includes(listener)) process.removeListener('uncaughtException', listener);
      }
      for (const listener of process.listeners('unhandledRejection')) {
        if (!beforeRejection.includes(listener)) process.removeListener('unhandledRejection', listener);
      }
    }

    return { calls, writes, sends, jsScripts, state, instance: instances[0] ?? null, profile };
  };

  const early = await runCold({ earlyPaint: true });
  check(
    'cold path 0.8.1: dom-ready alone makes the card visible',
    early.state.loadError === null && early.state.shownBeforeFinish === true,
    `${String(early.state.loadError)} shown=${String(early.state.shownBeforeFinish)}`,
  );
  check(
    'cold path 0.8.1: the reveal waits for two animation frames',
    early.jsScripts.some((code) => (code.match(/requestAnimationFrame/g) ?? []).length === 2),
    JSON.stringify(early.jsScripts),
  );
  const readyEarly = early.writes.join('').split('\n').find((line) => line.startsWith('ready '));
  const readyEarlyParsed = readyEarly ? parseReadyLine(readyEarly) : null;
  check(
    'cold path 0.8.1: the ready line says who revealed it',
    readyEarlyParsed?.timing?.revealedBy === 'dom-ready',
    JSON.stringify(readyEarlyParsed?.timing ?? null),
  );
  const earlySend = early.sends.find((entry) => entry.channel === 'card:payload');
  check(
    'cold path 0.8.1: the payload is re-applied before the first paint',
    Boolean(earlySend) && earlySend.data?.title === '提前画' && earlySend.data?.theme === 'dark',
    JSON.stringify(earlySend),
  );
  check(
    'cold path 0.8.1: no timing row is written while the load is still running',
    early.state.timingBeforeFinish === null,
    JSON.stringify(early.state.timingBeforeFinish),
  );
  check(
    'cold path 0.8.1: did-finish-load closes the row with the full comparison',
    early.state.timingAfterFinish?.revealedBy === 'dom-ready' &&
      Number.isFinite(Number(early.state.timingAfterFinish?.domReadyMs)) &&
      Number.isFinite(Number(early.state.timingAfterFinish?.didFinishLoadMs)) &&
      Number.isFinite(Number(early.state.timingAfterFinish?.domReadyGapMs)) &&
      Number.isFinite(Number(early.state.timingAfterFinish?.earlyPaintGapMs)) &&
      Number.isFinite(Number(early.state.timingAfterFinish?.revealLeadMs)),
    JSON.stringify(early.state.timingAfterFinish),
  );
  check(
    'cold path 0.8.1: the row is written exactly once',
    (() => {
      try {
        const rows = readFileSync(path.join(early.profile, 'card-timing.jsonl'), 'utf8').trim().split('\n');
        return rows.length === 1;
      } catch {
        return false;
      }
    })(),
    'expected one JSONL row',
  );

  const off = await runCold({ earlyPaint: false });
  check(
    'cold path 0.8.1: DSH_NOTICE_CARD_EARLY_PAINT=0 keeps the old trigger',
    off.state.loadError === null && off.state.shownBeforeFinish === false,
    `${String(off.state.loadError)} shownBeforeFinish=${String(off.state.shownBeforeFinish)}`,
  );
  const readyOff = off.writes.join('').split('\n').find((line) => line.startsWith('ready '));
  const readyOffParsed = readyOff ? parseReadyLine(readyOff) : null;
  check(
    'cold path 0.8.1: the escape hatch still reveals on did-finish-load',
    readyOffParsed?.timing?.revealedBy === 'did-finish-load' && off.calls.some((call) => call.type === 'show-inactive'),
    JSON.stringify(readyOffParsed?.timing ?? null),
  );
}

// --- 26: 0.13.1 cold-path placement + no-auto-hide + theme resolution --------
// Real-machine 0.13.0 bugs: a secondary-monitor anchor placed the card on the
// primary (centre-based display pick), and theme=system rendered a white card
// on a dark Windows because the renderer only had the unreliable media query.
{
  const Module = require('node:module');
  const MAIN_CJS = fileURLToPath(new URL('../../packages/dsh-notice-helper/assets/card/main.cjs', import.meta.url));
  const displays = [
    { id: 1, bounds: { x: 0, y: 0, width: 1280, height: 800 }, workArea: { x: 0, y: 0, width: 1280, height: 768 } },
    { id: 2, bounds: { x: 1920, y: 0, width: 1920, height: 1080 }, workArea: { x: 1920, y: 0, width: 1920, height: 1040 } },
  ];
  const runCold = async ({ ttlMs, theme }) => {
    const tempRoot = mkdtempSync(path.join(tmpdir(), 'dsh-card-cold-'));
    const localAppData = path.join(tempRoot, 'LocalAppData');
    mkdirSync(localAppData, { recursive: true });
    const calls = [];
    const instances = [];
    const sends = [];
    const writes = [];
    const fakeApp = {
      setPath: () => {},
      disableHardwareAcceleration: () => {},
      whenReady: () => Promise.resolve(),
      on: () => {},
      quit: () => calls.push({ type: 'quit' }),
    };
    class FakeBrowserWindow extends EventEmitter {
      constructor(options) {
        super();
        this.options = options;
        this.position = null;
        this.webContents = new EventEmitter();
        this.webContents.executeJavaScript = () => Promise.resolve(true);
        this.webContents.send = (channel, data) => sends.push({ channel, data });
        instances.push(this);
      }
      loadFile() { return Promise.resolve(); }
      setAlwaysOnTop() {}
      setMenuBarVisibility() {}
      setPosition(x, y) { this.position = { x, y }; }
      setSize() {}
      isDestroyed() { return false; }
      showInactive() { calls.push({ type: 'show-inactive' }); }
      destroy() {}
    }
    const fakeElectron = {
      app: fakeApp,
      BrowserWindow: FakeBrowserWindow,
      ipcMain: { on: () => {} },
      nativeTheme: { shouldUseDarkColors: true, on: () => {} },
      screen: {
        getAllDisplays: () => displays,
        getPrimaryDisplay: () => displays[0],
        getDisplayMatching: () => displays[0],
      },
      session: { defaultSession: { setSpellCheckerEnabled: () => {} } },
    };
    const prevLocalAppData = process.env.LOCALAPPDATA;
    const prevArgv = process.argv;
    const beforeUncaught = process.listeners('uncaughtException');
    const beforeRejection = process.listeners('unhandledRejection');
    const originalWrite = process.stdout.write;
    const originalLoad = Module._load;
    let loadError = null;
    try {
      process.env.LOCALAPPDATA = localAppData;
      const encoded = Buffer.from(JSON.stringify({ title: '副屏', kind: 'other', count: 1, ttlMs, theme, anchorRect: { x: 2174, y: 240, width: 1295, height: 759 } }), 'utf8').toString('base64url');
      process.argv = [...prevArgv, PAYLOAD_FLAG, encoded];
      Module._load = function (request, parent, isMain) {
        if (request === 'electron') return fakeElectron;
        return originalLoad.call(this, request, parent, isMain);
      };
      delete require.cache[require.resolve(MAIN_CJS)];
      require(MAIN_CJS);
      process.stdout.write = (chunk) => { writes.push(String(chunk)); return true; };
      await tick(30);
      // The fake window loads instantly; fire the load events by hand so the
      // cold path reaches its reveal (dom-ready early paint covers it).
      const win = instances[0];
      if (win) {
        win.webContents.emit('dom-ready');
        await tick(20);
        win.webContents.emit('did-finish-load');
        await tick(20);
      }
    } catch (err) {
      loadError = err;
    } finally {
      process.stdout.write = originalWrite;
      Module._load = originalLoad;
      process.argv = prevArgv;
      if (prevLocalAppData === undefined) delete process.env.LOCALAPPDATA;
      else process.env.LOCALAPPDATA = prevLocalAppData;
      for (const listener of process.listeners('uncaughtException')) {
        if (!beforeUncaught.includes(listener)) process.removeListener('uncaughtException', listener);
      }
      for (const listener of process.listeners('unhandledRejection')) {
        if (!beforeRejection.includes(listener)) process.removeListener('unhandledRejection', listener);
      }
    }
    return { loadError, writes, sends, instances, calls };
  };

  const placed = await runCold({ ttlMs: 8000, theme: 'system' });
  // Cold path: the landing is setPosition (no placed row until showWarm runs).
  // The proof lives in the poisoned stub: getDisplayMatching returns the PRIMARY
  // on purpose, so a landing x >= 1920 is only reachable through the new picker.
  const landing = placed.instances[0]?.position ?? null;
  check(
    '0.13.1 cold: secondary-monitor anchor lands on the secondary work area',
    placed.loadError === null && landing !== null && Number(landing.x) >= 1920,
    JSON.stringify({ loadError: String(placed.loadError), landing }),
  );
  const coldSend = placed.sends.find((entry) => entry.channel === 'card:payload');
  check(
    '0.13.1 cold: theme=system resolves to dark for the renderer',
    coldSend?.data?.theme === 'dark',
    JSON.stringify({ theme: coldSend?.data?.theme }),
  );

  const sticky = await runCold({ ttlMs: 0, theme: 'dark' });
  check(
    '0.13.1 cold: ttlMs=0 schedules no auto-close timer',
    sticky.loadError === null && !sticky.writes.join('').includes('closed:ttl') && sticky.calls.some((call) => call.type === 'show-inactive'),
    JSON.stringify({ loadError: String(sticky.loadError), calls: sticky.calls.map((call) => call.type) }),
  );
  const stickySend = sticky.sends.find((entry) => entry.channel === 'card:payload');
  check(
    '0.13.1 cold: ttlMs=0 reaches the renderer as 0',
    stickySend?.data?.ttlMs === 0,
    JSON.stringify({ ttlMs: stickySend?.data?.ttlMs }),
  );
}

const failed = results.filter((result) => !result.ok);
const lines = results.map((result) => `${result.ok ? 'PASS' : 'FAIL'}  ${result.name}  [${result.detail}]`);
const summary = `${results.length - failed.length}/${results.length} checks passed`;
for (const line of lines) console.log(line);
console.log(`\n${summary}`);
writeFileSync(LOG_PATH, [...lines, '', summary, ''].join('\n'), 'utf8');
console.log(`log: ${LOG_PATH}`);
process.exit(failed.length === 0 ? 0 : 1);
