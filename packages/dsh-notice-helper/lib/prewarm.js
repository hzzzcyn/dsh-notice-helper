/**
 * dsh-notice-helper - resident card process (0.8.0 "prewarm").
 *
 * Cold start is dominated by Electron's own boot (spawn -> main -> whenReady ->
 * window -> did-finish-load, measured 3.0 s on the machine this was built for).
 * None of that is our code, so the only way to make a card appear in well under
 * a second is to pay that cost *before* the event arrives: keep one hidden card
 * process alive and ready, then feed it the next payload.
 *
 *   host (plain Node) --pipe: {"op":"show", ...}--> card process (resident)
 *                     <-stdout: ready pipe=... | shown ... | click | close---
 *
 * Why a Windows named pipe instead of the obvious channels:
 *   - stdin does not work: an Electron main process on Windows does not receive
 *     a piped stdin (0.7.1 already sends the payload as an argv argument and
 *     says so in lib/card.js);
 *   - a TCP port would work but costs a firewall prompt on first use, a port to
 *     pick/defend, and an open socket every other local process could reach;
 *   - `\\.\pipe\<name>` is per-user, needs no administrator and no port, and
 *     Node's `net` speaks it natively (`server.listen(path)`).
 *
 * Hard rules (same spirit as lib/card.js):
 *   - a resident process is an optimisation, never a dependency: every failure
 *     returns `{ ok:false, reason }` so the caller can fall back to a cold spawn;
 *   - never throw at import time and never leave an orphan behind;
 *   - one resident at a time, killed on dispose(), on disable and when idle.
 */

import { spawn as nodeSpawn } from 'node:child_process';
import { connect as nodeConnect } from 'node:net';

/** A resident card is retired after this much inactivity. 0.13.1: 10 min -
 * the 5 min default let the resident die between two events and the next show
 * paid a full cold start again (real-machine /status: prewarm.mode='off'). */
export const PREWARM_IDLE_MS = 10 * 60 * 1000;
/** argv marker: start in standby mode instead of showing a payload. */
export const PREWARM_FLAG = '--prewarm';
/** argv marker: `--pipe-name=<\\.\pipe\...>` the child must listen on. */
export const PIPE_NAME_FLAG = '--pipe-name';
/** Prefix of the per-host pipe name; the pid (and a sequence) make it unique. */
export const PIPE_NAME_PREFIX = 'dsh-notice-helper-card';
/** How long the host waits for the child's pipe to accept a connection. */
export const CONNECT_TIMEOUT_MS = 4000;
/** How long a child gets to exit on its own after a shutdown request. */
export const KILL_GRACE_MS = 1500;
const MAX_BUFFER_CHARS = 16_384;
const MAX_STDERR_CHARS = 2048;

/**
 * Per-host-process pipe name. Two DSH instances (or a test next to a real host)
 * must never collide, so the host pid is always part of it; `seq` separates
 * successive residents inside the same host (after an idle exit).
 */
export function pipeNameFor(hostPid, seq = 0) {
  const pid = Number.isFinite(Number(hostPid)) && Number(hostPid) > 0 ? Math.trunc(Number(hostPid)) : 0;
  const step = Number.isFinite(Number(seq)) && Number(seq) > 0 ? Math.trunc(Number(seq)) : 0;
  return `\\\\.\\pipe\\${PIPE_NAME_PREFIX}-${pid}${step > 0 ? `-${step}` : ''}`;
}

/**
 * Split `kind key=value key2={"a":1}` into tokens.
 *
 * Plain `split(/\s+/)` is not enough: a timing blob is JSON and a Windows path
 * inside it can contain spaces. The scanner tracks braces (and quotes/escapes
 * inside them) so `timing={...}` survives as one token; a malformed tail is
 * ignored instead of throwing. Pure function: unit-tested in card-sim.
 */
export function parseTokens(text) {
  const out = {};
  const input = typeof text === 'string' ? text : '';
  let i = 0;
  while (i < input.length) {
    while (i < input.length && /\s/.test(input[i])) i += 1;
    if (i >= input.length) break;

    const eq = input.indexOf('=', i);
    if (eq === -1) break; // bare word: nothing parseable left
    const key = input.slice(i, eq).trim();
    if (!/^[A-Za-z][\w-]*$/.test(key)) {
      i = eq + 1;
      continue;
    }
    i = eq + 1;

    if (input[i] === '{') {
      const start = i;
      let depth = 0;
      let inString = false;
      let escaped = false;
      for (; i < input.length; i += 1) {
        const ch = input[i];
        if (inString) {
          if (escaped) escaped = false;
          else if (ch === '\\') escaped = true;
          else if (ch === '"') inString = false;
          continue;
        }
        if (ch === '"') {
          inString = true;
          continue;
        }
        if (ch === '{') depth += 1;
        else if (ch === '}') {
          depth -= 1;
          if (depth === 0) {
            i += 1;
            break;
          }
        }
      }
      out[key] = input.slice(start, i);
      continue;
    }

    let end = i;
    while (end < input.length && !/\s/.test(input[end])) end += 1;
    out[key] = input.slice(i, end);
    i = end;
  }
  return out;
}

function errText(err) {
  if (typeof err === 'string') return err;
  if (err instanceof Error) return err.message || String(err);
  try {
    return String(err);
  } catch {
    return 'unknown-error';
  }
}

function finiteInt(value) {
  const number = Number(value);
  return Number.isFinite(number) ? Math.trunc(number) : null;
}

const defaultTimers = {
  set(fn, ms) {
    const handle = setTimeout(fn, ms);
    handle?.unref?.();
    return handle;
  },
  clear(handle) {
    if (handle) clearTimeout(handle);
  },
};

/**
 * @param {object} options
 * @param {(line: string) => void} [options.log]
 * @param {Function} [options.spawnImpl] child_process.spawn look-alike
 * @param {Function} [options.connectImpl] node:net.connect look-alike
 * @param {() => {ok: boolean, path?: string, error?: string}} options.resolveElectron
 * @param {string} options.mainPath assets/card/main.cjs
 * @param {object} [options.env]
 * @param {() => number} [options.now]
 * @param {number} [options.idleMs]
 * @param {number} [options.hostPid]
 * @param {boolean} [options.enabled]
 * @param {{set: Function, clear: Function}} [options.timers] injectable clock
 * @param {(line: string, record: object) => void} [options.onLine] stdout lines
 */
export function createPrewarm(options = {}) {
  const {
    log = () => {},
    spawnImpl = nodeSpawn,
    connectImpl = nodeConnect,
    resolveElectron = null,
    mainPath = null,
    env = process.env,
    now = () => Date.now(),
    idleMs = PREWARM_IDLE_MS,
    connectTimeoutMs = CONNECT_TIMEOUT_MS,
    killGraceMs = KILL_GRACE_MS,
    hostPid = process.pid,
    enabled = true,
    timers = defaultTimers,
    onLine = null,
    // 0.14.2: (info) => void - the resident process died (any reason). card.js
    // uses it to keep /status.card.lastCard honest while the record itself is
    // already gone.
    onResidentExit = null,
  } = options;

  let enabledFlag = enabled !== false;
  let disposed = false;
  let resident = null;
  let idleTimer = null;
  let idleExitAt = null;
  let seq = 0;
  let warmShows = 0;
  let shownCount = 0;
  let coldSpawns = 0;
  let lastError = null;
  /** 0.13.1: why the last resident died ('idle'|'exited'|'disabled'|...). */
  let lastExitReason = null;

  function warn(line) {
    try {
      log(`[dsh-notice-helper] ${line}`);
    } catch {
      // logging must never break the card path
    }
  }

  function noteError(text) {
    lastError = String(text);
    warn(lastError);
    return lastError;
  }

  function clearIdle() {
    if (idleTimer) {
      timers.clear(idleTimer);
      idleTimer = null;
    }
    idleExitAt = null;
  }

  /**
   * Restart the idle clock. Called on spawn, on connect and on every show, so a
   * card in active use never retires, while an unused one dies after `idleMs`.
   */
  function bumpIdle(record) {
    clearIdle();
    if (!record || record !== resident || !record.alive) return;
    idleExitAt = now() + idleMs;
    idleTimer = timers.set(() => {
      idleTimer = null;
      // 0.14.2: a card the user can still SEE must never be reclaimed by the
      // idle clock (real machine 2026-12-09: an approval card with ttlMs=0 —
      // which by contract never auto-hides — was killed mid-read when the
      // idle timer elapsed). Defer instead: re-arm from now; the moment the
      // card reports `hidden` the countdown resumes for real.
      if (record.visible === true) {
        bumpIdle(record);
        return;
      }
      kill('idle');
    }, Math.max(1, idleMs));
  }

  function emit(line, record) {
    if (typeof onLine !== 'function') return;
    try {
      onLine(line, record);
    } catch (err) {
      noteError(`prewarm line handler: ${errText(err)}`);
    }
  }

  /**
   * 0.14.2: one hook for "the resident process is gone". Fired from the exit
   * handler (and the spawn-error handler) with a plain snapshot so card.js can
   * mark its own diagnostics without reaching into this record later.
   */
  function emitResidentExit(record) {
    if (typeof onResidentExit !== 'function') return;
    try {
      onResidentExit({
        pid: record.pid ?? null,
        pipe: record.pipe ?? null,
        seq: record.seq ?? null,
        wasReady: record.ready === true,
        visible: record.visible === true,
        reason: record.closedReason ?? null,
      });
    } catch (err) {
      noteError(`prewarm resident exit handler: ${errText(err)}`);
    }
  }

  function closeSocket(record) {
    const socket = record.socket;
    record.socket = null;
    record.connected = false;
    if (!socket) return;
    try {
      socket.removeAllListeners?.();
    } catch {
      // fake socket
    }
    try {
      socket.destroy?.();
    } catch {
      // already gone
    }
  }

  function clearRecordTimers(record) {
    if (record.connectTimer) {
      timers.clear(record.connectTimer);
      record.connectTimer = null;
    }
    if (record.killTimer) {
      timers.clear(record.killTimer);
      record.killTimer = null;
    }
  }

  function pump(record, chunk) {
    record.stdoutBuffer += String(chunk);
    if (record.stdoutBuffer.length > MAX_BUFFER_CHARS) {
      record.stdoutBuffer = record.stdoutBuffer.slice(-MAX_BUFFER_CHARS / 2);
    }
    let newline = record.stdoutBuffer.indexOf('\n');
    while (newline !== -1) {
      const line = record.stdoutBuffer.slice(0, newline).trim();
      record.stdoutBuffer = record.stdoutBuffer.slice(newline + 1);
      handleLine(record, line);
      newline = record.stdoutBuffer.indexOf('\n');
    }
  }

  function handleLine(record, line) {
    if (!line) return;

    if (!record.ready && /^ready(?:\s|$)/.test(line)) {
      const tokens = parseTokens(line.slice('ready'.length));
      record.ready = true;
      record.readyAt = now();
      if (typeof tokens.pipe === 'string' && tokens.pipe) record.pipe = tokens.pipe;
      const rss = finiteInt(tokens.rssMb);
      if (rss !== null && rss >= 0) record.rssMb = rss;
      connect(record);
      emit(line, record);
      return;
    }

    if (line.startsWith('error')) {
      noteError(`prewarm: ${line.slice(0, 500)}`);
      if (!record.ready) kill('child-error');
      return;
    }

    if (line.startsWith('shown')) {
      shownCount += 1;
      record.shown = { at: now(), ...parseTokens(line.slice('shown'.length)) };
      // 0.14.2: the card is on screen - the idle reclaimer must wait.
      record.visible = true;
    }

    if (line.startsWith('hidden')) {
      // 0.14.2 `hidden reason=<ttl|clear|click|close|...>`: the window is gone
      // (0.11.0 D3 protocol line, now really emitted by main.cjs). The card is
      // no longer visible, so the idle countdown runs again from this point.
      record.visible = false;
      if (resident === record) {
        bumpIdle(record);
      }
    }

    emit(line, record);
  }

  function attach(record) {
    const proc = record.proc;

    try {
      proc.stdout?.setEncoding?.('utf8');
      proc.stdout?.on('data', (chunk) => pump(record, chunk));
    } catch (err) {
      noteError(`prewarm stdout: ${errText(err)}`);
    }

    try {
      proc.stderr?.setEncoding?.('utf8');
      proc.stderr?.on('data', (chunk) => {
        record.stderr = (record.stderr + String(chunk)).slice(-MAX_STDERR_CHARS);
      });
    } catch {
      // no stderr pipe
    }

    proc.on?.('error', (err) => {
      record.alive = false;
      record.closedReason = record.closedReason || 'spawn-error';
      if (resident === record) resident = null;
      clearIdle();
      clearRecordTimers(record);
      closeSocket(record);
      emitResidentExit(record);
      noteError(`prewarm process error: ${errText(err)}`);
    });

    proc.on?.('exit', (code, signal) => {
      const wasReady = record.ready === true;
      // Deliberate shutdown (idle, switch off, unmount) is not a fault.
      const deliberate = Boolean(record.closedReason);
      record.alive = false;
      if (resident === record) resident = null;
      clearIdle();
      clearRecordTimers(record);
      closeSocket(record);
      if (!record.closedReason) {
        record.closedReason = wasReady ? 'exited' : 'exited-early';
      }
      // 0.13.1: keep the reason after the record itself is gone - /status must
      // be able to explain a prewarm.mode='off' (real-machine item 5).
      lastExitReason = record.closedReason;
      emitResidentExit(record);
      if (!wasReady && !deliberate) {
        const tail = record.stderr ? `: ${record.stderr.slice(-300)}` : '';
        noteError(`prewarm exited before ready (code ${code ?? 'null'}${signal ? `, signal ${signal}` : ''})${tail}`);
      }
    });
  }

  function connect(record) {
    if (disposed || record !== resident || !record.alive || record.socket || record.closing) return;
    if (!record.pipe) {
      noteError('prewarm: ready line carried no pipe name');
      kill('no-pipe');
      return;
    }

    let socket;
    try {
      socket = connectImpl(record.pipe);
    } catch (err) {
      noteError(`prewarm pipe connect: ${errText(err)}`);
      kill('pipe-connect-failed');
      return;
    }
    if (!socket || typeof socket.on !== 'function') {
      noteError('prewarm pipe connect: no socket handle');
      kill('pipe-connect-failed');
      return;
    }

    record.socket = socket;
    try {
      socket.setEncoding?.('utf8');
    } catch {
      // fake socket
    }
    // The card answers over stdout; the pipe stays host -> card. Drain anything
    // the child does write so a full buffer can never stall it.
    socket.on('data', () => {});

    socket.on('connect', () => {
      record.connected = true;
      record.connectedAt = now();
      if (record.connectTimer) {
        timers.clear(record.connectTimer);
        record.connectTimer = null;
      }
      bumpIdle(record);
    });

    socket.on('error', (err) => {
      if (record.closing) return;
      record.pipeBroken = true;
      noteError(`prewarm pipe: ${errText(err)}`);
      kill('pipe-error');
    });

    socket.on('close', () => {
      record.connected = false;
    });

    record.connectTimer = timers.set(() => {
      record.connectTimer = null;
      if (!record.connected) {
        record.pipeBroken = true;
        noteError('prewarm pipe: connect timeout');
        kill('pipe-timeout');
      }
    }, Math.max(1, connectTimeoutMs));
  }

  /**
   * Start the resident card, or refresh its idle clock when one is already up.
   * Never throws; `{ ok:false }` always means "use the cold path".
   */
  function warm() {
    if (disposed) return { ok: false, reason: 'disposed' };
    if (!enabledFlag) return { ok: false, reason: 'disabled' };
    if (resident && resident.alive) {
      bumpIdle(resident);
      return { ok: true, reason: null, alive: true, pid: resident.pid, pipe: resident.pipe };
    }
    if (!mainPath) {
      noteError('prewarm: no main script path');
      return { ok: false, reason: 'no-main' };
    }

    let resolved;
    try {
      resolved = typeof resolveElectron === 'function' ? resolveElectron() : null;
    } catch (err) {
      resolved = { ok: false, error: `prewarm resolve: ${errText(err)}` };
    }
    if (!resolved || !resolved.ok) {
      noteError((resolved && resolved.error) || 'prewarm: electron not found');
      return { ok: false, reason: 'no-electron' };
    }

    seq += 1;
    const pipe = pipeNameFor(hostPid, seq);
    const childEnv = { ...env };
    // Same trap as lib/card.js: inheriting this would run electron.exe as Node.
    delete childEnv.ELECTRON_RUN_AS_NODE;

    const startedAt = now();
    let proc;
    try {
      proc = spawnImpl(resolved.path, [mainPath, PREWARM_FLAG, `${PIPE_NAME_FLAG}=${pipe}`], {
        detached: false,
        // A resident card has no user-visible console: keep it hidden.
        windowsHide: true,
        // stdin is useless to an Electron main process on Windows (see above).
        stdio: ['ignore', 'pipe', 'pipe'],
        env: childEnv,
      });
    } catch (err) {
      noteError(`prewarm spawn: ${errText(err)}`);
      return { ok: false, reason: 'spawn-failed' };
    }
    if (!proc || typeof proc.on !== 'function') {
      noteError('prewarm spawn: spawnImpl returned no process handle');
      return { ok: false, reason: 'spawn-failed' };
    }

    const record = {
      proc,
      pid: typeof proc.pid === 'number' ? proc.pid : null,
      pipe,
      seq,
      alive: true,
      ready: false,
      readyAt: null,
      connected: false,
      connectedAt: null,
      socket: null,
      startedAt,
      rssMb: null,
      stderr: '',
      stdoutBuffer: '',
      shown: null,
      payload: null,
      lastSentAt: null,
      // 0.14.2: whether the card window is on screen right now ('shown' sets
      // it, 'hidden' clears it, and the idle reclaimer reads it).
      visible: false,
      closing: false,
      closedReason: null,
      pipeBroken: false,
      connectTimer: null,
      killTimer: null,
    };
    resident = record;
    attach(record);
    // The clock starts at spawn: a child that never finishes loading must not
    // sit there forever.
    bumpIdle(record);
    return { ok: true, reason: null, alive: true, pid: record.pid, pipe };
  }

  /**
   * Hand one payload to the resident card. `outbound` is exactly the object the
   * cold path would have encoded into argv, plus `op`.
   */
  function show(outbound = {}) {
    const record = resident;
    // A closing resident cannot show anything; reporting it as "not-warm" keeps
    // the caller's only decision (fall back to a cold card) unambiguous.
    if (!record || !record.alive || record.closing) return { ok: false, reason: 'not-warm' };
    if (!record.connected || !record.socket) return { ok: false, reason: 'not-connected' };

    let line;
    try {
      line = `${JSON.stringify({ op: 'show', ...outbound })}\n`;
    } catch (err) {
      noteError(`prewarm encode: ${errText(err)}`);
      return { ok: false, reason: 'encode-failed' };
    }

    try {
      record.socket.write(line);
    } catch (err) {
      noteError(`prewarm send: ${errText(err)}`);
      return { ok: false, reason: 'send-failed' };
    }

    const sentAt = now();
    warmShows += 1;
    record.payload = outbound;
    record.lastSentAt = sentAt;
    bumpIdle(record);
    return { ok: true, reason: null, mode: 'warm', pid: record.pid, pipe: record.pipe, sentAt };
  }

  /**
   * One control message (`{"op":"close"}` / `{"op":"shutdown"}`) to the resident.
   * Used by "clear the notifications" so a warm card hides without dying.
   */
  function control(op) {
    const record = resident;
    if (!record || !record.alive) return { ok: false, reason: 'not-warm' };
    if (!record.connected || !record.socket) return { ok: false, reason: 'not-connected' };
    try {
      record.socket.write(`${JSON.stringify({ op })}\n`);
    } catch (err) {
      noteError(`prewarm control(${op}): ${errText(err)}`);
      return { ok: false, reason: 'send-failed' };
    }
    bumpIdle(record);
    return { ok: true, reason: null };
  }

  function killProcess(record) {
    try {
      record.proc.kill();
    } catch (err) {
      noteError(`prewarm kill: ${errText(err)}`);
    }
  }

  /**
   * Ask the resident to exit; the kill is a backstop, not the primary path.
   * A resident that cannot be asked (no usable pipe) or one that must not
   * linger (switch off, plugin unmount) is killed right away instead of
   * waiting out the grace window.
   */
  function kill(reason, options = {}) {
    const record = resident;
    if (!record) return { killed: false, reason: 'not-running' };
    if (record.closing) return { killed: false, reason: 'closing' };

    record.closing = true;
    record.closedReason = reason;
    clearIdle();
    if (record.connectTimer) {
      timers.clear(record.connectTimer);
      record.connectTimer = null;
    }

    const canAsk = Boolean(record.connected && record.socket && !record.pipeBroken);
    if (canAsk) {
      try {
        record.socket.write('{"op":"shutdown"}\n');
      } catch {
        // the kill below covers it
      }
    }
    closeSocket(record);

    if (options.immediate === true || !canAsk) {
      killProcess(record);
      return { killed: true, reason, immediate: true };
    }

    record.killTimer = timers.set(() => {
      record.killTimer = null;
      if (!record.alive) return;
      killProcess(record);
    }, Math.max(1, killGraceMs));

    return { killed: true, reason };
  }

  function setEnabled(value) {
    const next = value !== false;
    if (next === enabledFlag) {
      if (next) warm();
      return { enabled: enabledFlag };
    }
    enabledFlag = next;
    if (!next) {
      // Switching the feature off must leave nothing behind right away.
      kill('disabled', { immediate: true });
      return { enabled: false };
    }
    warm();
    return { enabled: true };
  }

  /** The cold path spawns a normal card process: keep that count visible. */
  function noteColdSpawn() {
    coldSpawns += 1;
    return coldSpawns;
  }

  function status() {
    const live = resident && resident.alive ? resident : null;
    return {
      enabled: enabledFlag,
      alive: Boolean(live),
      pid: live ? live.pid : null,
      pipe: resident ? resident.pipe : null,
      // Reported by the card process itself (process.memoryUsage().rss); null
      // until the first ready line, and null forever if the report was lost.
      rssMb: resident && Number.isFinite(resident.rssMb) ? resident.rssMb : null,
      startedAt: resident ? resident.startedAt : null,
      idleExitAt: live ? idleExitAt : null,
      warmShows,
      coldSpawns,
      lastError,
      // 0.13.1: 'idle' | 'exited' | 'exited-early' | 'disabled' | 'dispose' |
      // 'shutdown' | 'pipe-error' | ... - why the previous resident is gone.
      lastExitReason,
      // Extra diagnostics; harmless for the /status contract above.
      mode: !resident ? 'off' : resident.closing ? 'exiting' : live ? (resident.connected ? 'warm' : 'starting') : 'exiting',
      shownCount,
      connectedAt: resident ? resident.connectedAt : null,
      lastShownMs: resident && resident.shown ? finiteInt(resident.shown.shownMs) : null,
      lastPipeConnectMs: resident && resident.shown ? finiteInt(resident.shown.pipeConnectMs) : null,
      lastSendMs: resident && resident.shown ? finiteInt(resident.shown.sendMs) : null,
      seq,
      disposed,
    };
  }

  function dispose() {
    disposed = true;
    const result = kill('dispose', { immediate: true });
    clearIdle();
    return result;
  }

  return {
    warm,
    show,
    control,
    kill,
    setEnabled,
    noteColdSpawn,
    status,
    dispose,
  };
}
