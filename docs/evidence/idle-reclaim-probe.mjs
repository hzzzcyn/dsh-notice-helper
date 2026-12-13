// 0.14.2 idle-reclaim probe: pin down the real-machine timeline mystery.
// Question: show at T bumps the idle clock (bump-on-show), so a ttlMs=0
// resident card shown at 11:02:56 should die at 11:12:56 (not 11:07:02).
// This probe runs the CURRENT code and reports red/green with a fake clock.
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';

const results = [];
function check(name, condition, detail) {
  results.push({ name, ok: Boolean(condition), detail });
}
const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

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
      child.emit('exit', null, 'SIGTERM');
    };
    children.push(child);
    return child;
  }
  return { spawnImpl, children, events };
}

/** Fake clock: every timer goes through this (prewarm uses injected timers). */function makeFakeClock() {
  let nowMs = 1_000_000;
  const timersList = [];
  let seq = 0;
  return {
    now: () => nowMs,
    set: (fn, ms) => {
      const id = ++seq;
      timersList.push({ id, fn, at: nowMs + ms, cancelled: false });
      return id;
    },
    clear: (id) => {
      const t = timersList.find((x) => x.id === id && !x.cancelled);
      if (t) t.cancelled = true;
    },
    advance(ms) {
      const target = nowMs + ms;
      for (;;) {
        const pending = timersList
          .filter((t) => !t.cancelled && t.at <= target)
          .sort((a, b) => a.at - b.at)[0];
        if (!pending) break;
        nowMs = pending.at;
        pending.cancelled = true;
        pending.fn();
      }
      nowMs = target;
    },
  };
}

function makePrewarm(clock, { idleMs } = {}) {
  const fake = makeFakeSpawn();
  const prewarm = createPrewarm({
    log: () => {},
    spawnImpl: fake.spawnImpl,
    resolveElectron: () => ({ ok: true, path: 'C:\\fake\\electron.exe' }),
    mainPath: 'C:\\fake\\main.cjs',
    connectImpl: () => {
      const s = new PassThrough();
      s.socketPath = 'fake';
      queueMicrotask(() => {
        s.emit('connect');
        s.write('ready pipe=\\\\.\\pipe\\test-warm pid=2000\n');
      });
      return s;
    },
    now: clock.now,
    timers: clock,
    idleMs,
  });
  return { prewarm, fake };
}

// prewarm.js is ESM; default = the real lib. Optional argv[2] lets the probe
// run against a pre-fix snapshot for the red/green comparison.
const prewarmModuleUrl = process.argv[2]
  ? new URL(`file:///${process.argv[2].replace(/\\/g, '/')}`).href
  : '../../packages/dsh-notice-helper/lib/prewarm.js';
const { createPrewarm } = await import(prewarmModuleUrl);

const IDLE_MS = 10 * 60 * 1000; // 10 minutes, the real PREWARM_IDLE_MS

// --- Probe 1: current code, warm show at T, advance past idleMs ------------
{
  const clock = makeFakeClock();
  const { prewarm, fake } = makePrewarm(clock);
  const warm = prewarm.warm();
  await tick(5);
  const child = fake.children[0];
  child.stdout.write('shown session=s1\n'); // warm show at T
  await tick(5);
  const killEvents = () => fake.events.filter((e) => e.type === 'kill');
  const killsAtShow = killEvents().length;
  clock.advance(IDLE_MS + 1);
  await tick(5);
  const killsAfterIdle = killEvents().length;
  check('P1: bump-on-show keeps resident alive past idleMs (GREEN = mystery (b) disproven)', killsAfterIdle === killsAtShow, `kills=${killsAfterIdle}, lastExitReason=${prewarm.status().lastExitReason}`);
  // then hidden at T+X, countdown restarts -> dies one idleMs after hidden
  child.stdout.write('hidden reason=click\n');
  await tick(5);
  clock.advance(IDLE_MS - 2000);
  await tick(5);
  check('P2: still alive just before full idleMs after hidden', fake.events.filter((e) => e.type === 'kill').length === killsAfterIdle, '');
  clock.advance(2000);
  await tick(5);
  const st = prewarm.status();
  check('P3: resident reclaimed exactly idleMs after hidden, reason=idle', fake.events.filter((e) => e.type === 'kill').length === killsAfterIdle + 1 && st.lastExitReason === 'idle', `lastExitReason=${st.lastExitReason}`);
}

// --- Probe 2: visible card is exempt (post-fix expectation) ----------------
{
  const clock = makeFakeClock();
  const { prewarm, fake } = makePrewarm(clock);
  const warm = prewarm.warm();
  await tick(5);
  const child = fake.children[0];
  child.stdout.write('shown session=s2\n');
  await tick(5);
  clock.advance(IDLE_MS * 3);
  await tick(5);
  check('P4 (post-fix): shown (visible) card survives 3x idleMs', !fake.children[0].killed, '');
  child.stdout.write('hidden reason=ttl\n');
  await tick(5);
  clock.advance(IDLE_MS + 1);
  await tick(5);
  check('P5 (post-fix): after hidden the idle clock reclaims once more', fake.children[0].killed, `lastExitReason=${prewarm.status().lastExitReason}`);
}

const passed = results.filter((r) => r.ok).length;
for (const r of results) console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.detail ? ` :: ${r.detail}` : ''}`);
console.log(`${passed}/${results.length} checks passed`);
process.exitCode = passed === results.length ? 0 : 1;
