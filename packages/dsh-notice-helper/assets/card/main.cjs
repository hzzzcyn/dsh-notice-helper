'use strict';

/**
 * dsh-notice-helper card window (Electron main process).
 *
 * Spawned by the host half (lib/card.js) with the payload as one base64url
 * argument (`--payload-b64`). The payload never travels on stdin: an Electron
 * main process on Windows does not receive a piped stdin (the same pitfall any
 * same limitation. stdout, in the other direction, does work, so this process
 * talks back over stdout (`ready` / `click` / `close` / `error`) and lets the
 * host decide what a click means (bring DSH to the front, then kill us).
 *
 * Never call show()/focus(): showInactive() keeps the user's current window
 * focused. Never touch the taskbar (skipTaskbar + focusable:false).
 *
 * 0.8.0 adds a second mode. With `--prewarm --pipe-name=<\\.\pipe\...>` the
 * process starts hidden, loads the page, and then *waits*: the host sends
 * `{"op":"show", ...payload}` over that named pipe and we update the existing
 * window instead of paying an Electron cold start. A named pipe (not stdin, not
 * TCP) is the only channel that is both readable by an Electron main process on
 * Windows and free of ports/firewall prompts - see lib/prewarm.js.
 *
 * Both modes share one contract: stdout lines `ready` / `shown` / `click` /
 * `close` / `closed:<reason>` / `error:<text>`.
 */

const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
// `nativeTheme` still drives the `prefers-color-scheme` fallback for
// theme=system; explicit dark/light now travels as `data-theme` (0.8.0), so the
// two card paths render identically instead of relying on media-query timing.
const { app, BrowserWindow, ipcMain, nativeTheme, screen, session } = require('electron');

const {
  CARD_HEIGHT_ANSWER,
  CARD_HEIGHT_NOTIFY,
  CARD_MARGIN,
  CARD_WIDTH,
  DEFAULT_TTL_MS,
  FALLBACK_HEIGHT,
  FALLBACK_WIDTH,
  HOVER_LEAVE_GRACE_MS,
  NARROW_WORKAREA_WIDTH,
} = require('./constants.cjs');
const { checkAnchor, pickDisplayIndex, placeCard } = require('./geometry.cjs');

/** Kinds the design contract marks answerable (taller window, button row). */
const ANSWERABLE_KINDS = new Set(['approval', 'plan-review']);
/** Choices main.cjs will echo to stdout; anything else is dropped. */
const ANSWER_CHOICES = new Set(['allowed-once', 'rejected', 'approve', 'decline']);
/** Design §4: after a successful answer the host hides the card this soon. */
const ANSWER_HIDE_DELAY_MS = 1400;

/** Window height follows the kind: answerable cards reserve a button row. */
function heightFor(kind) {
  return ANSWERABLE_KINDS.has(kind) ? CARD_HEIGHT_ANSWER : CARD_HEIGHT_NOTIFY;
}

/** Narrow work areas fall back to the old 0.12.0 footprint (design §7). */
function sizeForWorkArea(workArea) {
  const area = workArea && typeof workArea === 'object' ? workArea : {};
  const width = Number(area.width);
  if (Number.isFinite(width) && width > 0 && width < NARROW_WORKAREA_WIDTH) {
    return { width: FALLBACK_WIDTH, height: FALLBACK_HEIGHT };
  }
  return { width: CARD_WIDTH, height: null };
}

const INDEX_HTML = path.join(__dirname, 'index.html');
const PRELOAD = path.join(__dirname, 'preload.cjs');
/** 0.13.1: the ceiling follows the host's new 30-minute maximum. */
const MAX_TTL_MS = 1_800_000;
const STDIN_TIMEOUT_MS = 5_000;
/** 0.13.1: ttlMs=0 = "never auto-hide"; anything else clamps to [1000, MAX]. */
const MIN_TTL_MS = 1_000;
/** argv marker for standby mode (resident card) and its pipe name. */
const PREWARM_FLAG = '--prewarm';
const PIPE_NAME_FLAG = '--pipe-name';
/** One pipe message is one JSON line; anything bigger is a bug, so drop it. */
const MAX_MSG_CHARS = 64 * 1024;
/** Exit transition: the renderer fades out for this long before we destroy. */
const LEAVE_ANIM_MS = 120;
/** Extra wall-clock slack, so a dead renderer can never keep the card alive. */
const LEAVE_CAP_MS = 300;
/** Runs in the renderer: only a class name, no data, no innerHTML. */
const LEAVE_SCRIPT = "(() => { const card = document.getElementById('card'); if (card) card.classList.add('is-leaving'); return true; })()";

/** `--flag=value` or `--flag value`; null when absent or empty. */
function readArgvValue(flag, argv = process.argv) {
  try {
    const prefixed = argv.find((item) => typeof item === 'string' && item.startsWith(`${flag}=`));
    if (prefixed) return prefixed.slice(flag.length + 1) || null;
    const index = argv.indexOf(flag);
    if (index === -1) return null;
    const next = argv[index + 1];
    return typeof next === 'string' && next.length > 0 && !next.startsWith('--') ? next : null;
  } catch {
    return null;
  }
}

/**
 * Which mode we were started in. Read once, before anything else: a resident
 * card must never try to reveal itself, because nobody is waiting for it yet.
 */
const PREWARM = Object.freeze({
  enabled: Array.isArray(process.argv) && process.argv.includes(PREWARM_FLAG),
  pipeName: readArgvValue(PIPE_NAME_FLAG),
});

/**
 * 0.8.1: paint as soon as the DOM is ready instead of waiting for
 * `did-finish-load` (which on the real machine trails `loadFile` by 1.4 s).
 * `dom-ready` means "DOMContentLoaded", i.e. `renderer.js` has run; `card.css` is
 * a local file linked before the script, and a classic script cannot execute
 * before its stylesheets are done, so the first frame is already styled.
 * `DSH_NOTICE_CARD_EARLY_PAINT=0` puts the old trigger back without a code edit.
 */
const EARLY_PAINT = process.env.DSH_NOTICE_CARD_EARLY_PAINT !== '0';

/** Two animation frames: the first asks for a paint, the second proves it landed. */
const RAF_TWO_FRAMES = 'new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))';

/* -------------------------------------------------------------------------- *
 * 0.7.1 cold-start work. Everything in this block runs before app.whenReady(),
 * because Chromium has already started by the time that promise resolves.
 * -------------------------------------------------------------------------- */

const TIMING_FILE = 'card-timing.jsonl';
const TIMING_OLD_FILE = 'card-timing.old.jsonl';
const TIMING_MAX_BYTES = 1024 * 1024;

/**
 * Spawn-to-ready instrumentation. `entryUptimeMs` is the part of the host's
 * coldMs that happened before this line ran (process creation, crashpad, AV
 * scan); every other field is a delta from T0 in milliseconds.
 */
const T0 = Date.now();
const TIMING = {
  t0: T0,
  // 'cold' = spawned for one card, 'prewarm' = resident standby (0.8.0).
  mode: PREWARM.enabled ? 'prewarm' : 'cold',
  /** Absolute `Date.now()` per mark; the sibling `<name>Ms` fields are deltas. */
  atMs: {},
  entryUptimeMs: (() => {
    try {
      return Math.round(process.uptime() * 1000);
    } catch {
      return null;
    }
  })(),
  electron: (() => {
    try {
      return process.versions.electron || null;
    } catch {
      return null;
    }
  })(),
};

function mark(name) {
  const at = Date.now();
  TIMING.atMs[name] = at;
  TIMING[name] = Math.round(at - T0);
  computeGaps();
}

/**
 * Zero-effort answers to the two questions 0.8.1 exists for, so the real-machine
 * reader does not have to subtract timestamps by hand:
 * - `domReadyGapMs`: how long `did-finish-load` trails `dom-ready`. If this is
 *   small, early paint buys nothing and the reveal trigger should go back.
 * - `earlyPaintGapMs`: what the double-rAF wait costs before `showInactive()`.
 * - `revealLeadMs`: how much earlier the card became visible than the old
 *   `did-finish-load` trigger would have shown it.
 */
function computeGaps() {
  const { atMs } = TIMING;
  if (atMs.domReadyMs && atMs.didFinishLoadMs) {
    TIMING.domReadyGapMs = Math.round(atMs.didFinishLoadMs - atMs.domReadyMs);
  }
  if (atMs.domReadyMs && atMs.paintDoneMs) {
    TIMING.earlyPaintGapMs = Math.round(atMs.paintDoneMs - atMs.domReadyMs);
  }
  if (atMs.didFinishLoadMs && atMs.showInactiveCallMs) {
    TIMING.revealLeadMs = Math.round(atMs.didFinishLoadMs - atMs.showInactiveCallMs);
  }
}

function errorText(err) {
  try {
    if (err && typeof err === 'object' && 'message' in err) {
      return `${err.name || 'Error'}: ${err.message}`;
    }
    return String(err);
  } catch {
    return 'unknown-error';
  }
}

/** Write + delete a probe file: read-only or AV-locked directories fail here. */
function probeWritable(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const probe = path.join(dir, `.write-probe-${process.pid}`);
  fs.writeFileSync(probe, 'ok', 'utf8');
  fs.unlinkSync(probe);
}

/**
 * (1) Dedicated userData. Every card used to share Electron's default
 * `%APPDATA%\Electron` profile with anything else on the machine; profile locks
 * and cache repair there are a plausible multi-second cost. Falls back to
 * tmpdir when LOCALAPPDATA is missing or unwritable, and to Electron's default
 * when neither works.
 */
function pickUserDataDir() {
  const failures = [];
  try {
    const base = process.env.LOCALAPPDATA;
    const dir = base && base.trim()
      ? path.join(base.trim(), 'dsh-notice-helper', 'card-profile')
      : path.join(os.homedir(), 'AppData', 'Local', 'dsh-notice-helper', 'card-profile');
    try {
      probeWritable(dir);
      return { ok: true, dir, source: 'localappdata', error: null };
    } catch (err) {
      failures.push(`localappdata=${errorText(err)}`);
    }
  } catch (err) {
    failures.push(`localappdata-root=${errorText(err)}`);
  }
  try {
    const dir = path.join(os.tmpdir(), 'dsh-notice-card-profile');
    try {
      probeWritable(dir);
      return { ok: true, dir, source: 'tmpdir', error: null };
    } catch (err) {
      failures.push(`tmpdir=${errorText(err)}`);
    }
  } catch (err) {
    failures.push(`tmpdir-root=${errorText(err)}`);
  }
  return { ok: false, dir: null, source: 'default', error: failures.join('; ') || 'no-writable-dir' };
}

const USER_DATA = pickUserDataDir();
if (USER_DATA.ok) {
  try {
    app.setPath('userData', USER_DATA.dir);
  } catch (err) {
    USER_DATA.ok = false;
    USER_DATA.source = 'default';
    USER_DATA.error = `setPath=${errorText(err)}`;
    logError('setPath(userData)', err);
  }
}
TIMING.userData = USER_DATA.ok ? USER_DATA.dir : null;
TIMING.userDataSource = USER_DATA.source;
if (USER_DATA.error) TIMING.userDataError = USER_DATA.error;

/**
 * (2) No GPU. The card is a 380x120 CSS-only surface: no WebGL, no video, no
 * compositor-heavy animation beyond one 120ms fade. Skipping the GPU process
 * and its Dawn/GPUCache init removes work from every cold start; software
 * compositing still draws the radius and shadow. Delete this call alone to
 * revert, then re-measure on real hardware.
 */
try {
  app.disableHardwareAcceleration();
  TIMING.gpuDisabled = true;
} catch (err) {
  TIMING.gpuDisabled = false;
  TIMING.gpuError = errorText(err);
  logError('disableHardwareAcceleration', err);
}

/**
 * (3) Spellcheck. The card has no editable field, so this saves no dictionary
 * load in practice, but it keeps session init from even considering it. The
 * `spellcheck:false` webPreference in buildWindow covers the renderer half.
 */
function disableSpellcheck() {
  try {
    session.defaultSession.setSpellCheckerEnabled(false);
    TIMING.spellcheckDisabled = true;
  } catch (err) {
    TIMING.spellcheckDisabled = false;
    TIMING.spellcheckError = errorText(err);
    logError('spellcheck', err);
  }
}

/**
 * One JSONL line per process, appended to the profile picked above. Never
 * throws: a card that cannot log must still pop. `outcome` is written once
 * (ready, load-failed, ...) so a failure after `ready` never appends twice.
 */
function appendRecord(record) {
  const dir = USER_DATA.ok ? USER_DATA.dir : null;
  if (!dir) {
    TIMING.timingSink = `error:${USER_DATA.error || 'no-user-data-dir'}`;
    return;
  }
  const file = path.join(dir, TIMING_FILE);
  try {
    try {
      const stat = fs.statSync(file);
      if (stat.size > TIMING_MAX_BYTES) {
        try {
          fs.unlinkSync(path.join(dir, TIMING_OLD_FILE));
        } catch {
          // no previous roll to delete
        }
        fs.renameSync(file, path.join(dir, TIMING_OLD_FILE));
      }
    } catch {
      // first line for this profile
    }
    TIMING.timingSink = file;
    fs.appendFileSync(file, `${JSON.stringify(record)}\n`, 'utf8');
  } catch (err) {
    TIMING.timingSink = `error:${errorText(err)}`;
  }
}

function appendTiming(outcome) {
  if (TIMING.outcome) return;
  TIMING.outcome = outcome;
  appendRecord(TIMING);
}

/**
 * One extra line per warm show, so `card-timing.jsonl` answers "how long did the
 * event take to become visible" for the resident path too. `mode:"warm"` marks
 * it; it never consumes the single-shot `outcome` slot above.
 */
function appendWarmTiming(sample) {
  appendRecord({
    mode: 'warm',
    t0: T0,
    at: Date.now(),
    electron: TIMING.electron,
    userData: TIMING.userData ?? null,
    ...sample,
  });
}

/** Serialize for the `ready timing=` stdout field; never throws. */
function timingJson() {
  try {
    return JSON.stringify(TIMING);
  } catch (err) {
    return JSON.stringify({ t0: T0, timingError: errorText(err) });
  }
}

let payload = null;
let mainWindow = null;
let hideTimer = null;
let hovering = false;
let closing = false;
let revealed = false;
/** 0.8.1: visible before `did-finish-load`; the timing row is deferred until it. */
let revealedEarly = false;
let ttlMs = DEFAULT_TTL_MS;

/** Resident-card state (0.8.0). All of it is unused in cold mode. */
let pipeServer = null;
let pipeSocket = null;
let pipeConnectedAt = null;
let pipeLastReceiveAt = null;
let currentTheme = 'system';
/** 0.13.1: currentTheme='system' resolved through nativeTheme.shouldUseDarkColors. */
let resolvedSystemTheme = 'dark';
let standby = PREWARM.enabled;
/** Bumped on every show, so a hide animation cannot hide a newer card. */
let showSeq = 0;
let warmShows = 0;
/** 0.13.0: fallback close after a successful answer (host owns the real one). */
let answerHideTimer = null;

function writeLine(line) {
  try {
    process.stdout.write(`${line}\n`);
  } catch {
    // stdout may be gone if the host died; nothing useful left to do
  }
}

function logError(label, err) {
  try {
    process.stderr.write(`[card] ${label}: ${err && err.stack ? err.stack : String(err)}\n`);
  } catch {
    // stderr is best effort
  }
}

/**
 * Own resident set, in MiB. There is no /proc on Windows and the host half runs
 * in a different process, so the card reports on itself: in the `ready` line for
 * /status.card.prewarm.rssMb, and in every `shown` line.
 */
function rssMb() {
  try {
    const rss = Number(process.memoryUsage().rss);
    return Number.isFinite(rss) ? Math.round(rss / (1024 * 1024)) : null;
  } catch {
    return null;
  }
}

function parsePayload(text) {
  try {
    const value = JSON.parse(text);
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    return value;
  } catch {
    return null;
  }
}

/**
 * Read the payload from argv: `--payload-b64 <base64url JSON>`.
 * Returns null when the flag is absent or the text does not decode.
 */
function readPayloadArgv(argv = process.argv) {
  try {
    const index = argv.indexOf('--payload-b64');
    if (index === -1) return null;
    const encoded = argv[index + 1];
    if (typeof encoded !== 'string' || encoded.length === 0) return null;
    const text = Buffer.from(encoded, 'base64url').toString('utf8');
    return parsePayload(text);
  } catch (err) {
    logError('argv-payload', err);
    return null;
  }
}

/** Fallback: read exactly one JSON line from stdin. A broken host must not hang us. */
function readPayload() {
  return new Promise((resolve) => {
    let buffer = '';
    let settled = false;
    let timer = null;

    const finish = (value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(value);
    };

    timer = setTimeout(() => finish(null), STDIN_TIMEOUT_MS);
    timer.unref?.();

    try {
      process.stdin.setEncoding('utf8');
      process.stdin.on('data', (chunk) => {
        buffer += chunk;
        const newline = buffer.indexOf('\n');
        if (newline !== -1) finish(parsePayload(buffer.slice(0, newline)));
      });
      process.stdin.on('end', () => {
        if (!settled) finish(parsePayload(buffer));
      });
      process.stdin.on('error', (err) => {
        logError('stdin', err);
        finish(null);
      });
    } catch (err) {
      logError('stdin-setup', err);
      finish(null);
    }
  });
}

function normalizeTtl(value) {
  const number = Number(value);
  // 0.13.1: 0 is a deliberate "never auto-hide" (approval cards), not garbage -
  // keep it instead of folding it into the 8s default.
  if (number === 0) return 0;
  if (!Number.isFinite(number) || number <= 0) return DEFAULT_TTL_MS;
  return Math.min(Math.max(MIN_TTL_MS, Math.trunc(number)), MAX_TTL_MS);
}

function normalizeRect(value) {
  if (!value || typeof value !== 'object') return null;
  const x = Number(value.x);
  const y = Number(value.y);
  const width = Number(value.width);
  const height = Number(value.height);
  if (![x, y, width, height].every((number) => Number.isFinite(number))) return null;
  if (width <= 0 || height <= 0) return null;
  return { x, y, width, height };
}

/**
 * Every display as a plain rectangle, for the "is this anchor on a screen" test.
 * An empty list (no display API) makes checkAnchor fall back to the size rule.
 */
function screenRects() {
  try {
    const displays = screen.getAllDisplays();
    return (Array.isArray(displays) ? displays : [])
      .map((display) => display.bounds ?? display.workArea)
      .filter((bounds) => bounds && Number.isFinite(Number(bounds.width)));
  } catch (err) {
    logError('getAllDisplays', err);
    return [];
  }
}

/** Work area of the primary display, or a harmless guess when even that fails. */
function primaryWorkArea() {
  try {
    return screen.getPrimaryDisplay().workArea;
  } catch (err) {
    logError('getPrimaryDisplay', err);
    return { x: 0, y: 0, width: CARD_WIDTH, height: CARD_HEIGHT_NOTIFY + CARD_MARGIN };
  }
}

/**
 * A minimized window answers GetWindowRect with a sentinel rectangle that is on
 * no monitor, and an anchor that touches no display falls back to the primary
 * (logged as `anchor-offscreen`); the display itself is picked by containment
 * (see placementFor), so a mixed-resolution desktop can no longer send the card
 * to the wrong screen.
 */
function workAreaFor(anchorRect) {
  return placementFor(anchorRect).workArea;
}

/**
 * 0.11.0 D2: same decision as workAreaFor, but it also answers "which display
 * did the card actually land on". The host cannot see Electron's display list
 * (it runs under ELECTRON_RUN_AS_NODE), so this is the only honest source for
 * /status: a card on the wrong monitor must name the monitor it used.
 *
 * 0.13.1: the display itself is chosen by 0.13.1's containment rule
 * (pickDisplayIndex - the display sharing the most anchor pixels), not by
 * `screen.getDisplayMatching`: its centre-based pick put an anchor on the
 * secondary monitor onto the primary (real-machine 0.13.0 bug). checkAnchor
 * still gates the anchor first, unchanged.
 */
function placementFor(anchorRect) {
  let workArea = null;
  let anchor = 'fallback';

  if (anchorRect) {
    const verdict = checkAnchor(anchorRect, screenRects());
    if (!verdict.ok) {
      logError('anchor-offscreen', verdict.reason || 'rejected');
    } else {
      try {
        const displays = screen.getAllDisplays();
        const list = Array.isArray(displays) ? displays : [];
        const index = pickDisplayIndex(anchorRect, list);
        const display = index >= 0 ? list[index] : null;
        workArea = display?.workArea ?? null;
        anchor = workArea ? 'ok' : 'fallback';
        if (index < 0) logError('display-pick', 'no display overlaps the anchor');
      } catch (err) {
        logError('display-pick', err);
      }
    }
  }
  if (!workArea) workArea = primaryWorkArea();

  let displayId = null;
  let displayIndex = null;
  let displayCount = null;
  try {
    // Reuse the display list the pick above already fetched when it can: one
    // getAllDisplays() per placement is enough.
    const displays = screen.getAllDisplays();
    const list = Array.isArray(displays) ? displays : [];
    displayCount = list.length;
    const pickIndex = anchorRect ? pickDisplayIndex(anchorRect, list) : -1;
    const match = pickIndex >= 0 ? list[pickIndex] : null;
    const chosen = match ?? screen.getPrimaryDisplay();
    displayId = Number.isFinite(Number(chosen?.id)) ? Number(chosen.id) : null;
    const index = list.findIndex((display) => display === chosen || (chosen?.id != null && display?.id === chosen.id));
    displayIndex = index >= 0 ? index : null;
  } catch (err) {
    logError('displayInfo', err);
  }

  return {
    workArea,
    anchor,
    displayId,
    displayIndex,
    displayCount,
  };
}

/** 0.11.0 D2: one line the host folds into /status.card.lastCard.placed. */
function writePlaced(placement) {
  const area = placement.workArea;
  // 0.14.0: the card window's native handle, so the host can post WM_CLOSE for
  // a graceful close-on-click (instead of killing the process and leaving a
  // corpse window until the OS reaps it). getNativeWindowHandle() is an 8-byte
  // Buffer on Windows; absent/empty => the host keeps the immediate kill.
  let hwndToken = 'null';
  try {
    const raw = typeof mainWindow?.getNativeWindowHandle === 'function' && mainWindow && !mainWindow.isDestroyed()
      ? mainWindow.getNativeWindowHandle()
      : null;
    const value = raw && raw.length >= 8 ? Number(raw.readBigUInt64LE(0)) : null;
    if (Number.isFinite(value) && value > 0) hwndToken = String(value);
  } catch (err) {
    logError('getNativeWindowHandle', err);
  }
  writeLine(
    `placed anchor=${placement.anchor} display=${placement.displayId ?? 'null'} index=${placement.displayIndex ?? 'null'} count=${placement.displayCount ?? 'null'} hwnd=${hwndToken} x=${area.x} y=${area.y} w=${area.width} h=${area.height}`,
  );
}

/**
 * Keep `nativeTheme` in sync with the reported theme.
 *
 * 0.8.0 renders the theme deterministically: the renderer puts
 * `data-theme="dark|light"` on `<html>` and card.css has explicit selectors for
 * both, so a warm re-show cannot be one frame late the way a media query can.
 * `nativeTheme.themeSource` remains as the `theme=system` fallback (the media
 * query in card.css still exists for that case) and to keep Electron's own
 * widgets consistent.
 *
 * 0.13.1: the media query is not a working fallback inside this sandboxed,
 * transparent, showInactive window - the 0.13.0 real machine rendered white
 * cards on a dark desktop. `theme=system` is now resolved here through
 * `nativeTheme.shouldUseDarkColors` and travels to the renderer as a concrete
 * `data-theme`, and `nativeTheme.on('updated')` re-resolves and pushes a fresh
 * payload so an already-visible card follows the OS switch live.
 */
function systemDark() {
  try {
    return nativeTheme?.shouldUseDarkColors === true ? 'dark' : 'light';
  } catch {
    return resolvedSystemTheme;
  }
}

function resolveTheme(value) {
  const theme = value === 'dark' || value === 'light' || value === 'system' ? value : 'system';
  if (theme === 'system') resolvedSystemTheme = systemDark();
  return theme;
}

function effectiveTheme() {
  return currentTheme === 'system' ? resolvedSystemTheme : currentTheme;
}

function applyTheme(value) {
  const theme = resolveTheme(value);
  currentTheme = theme;
  try {
    nativeTheme.themeSource = theme;
  } catch (err) {
    logError(`nativeTheme(${theme})`, err);
  }
  return theme;
}

/**
 * 0.13.1: the OS theme flipped while a card is on screen. Only the resident
 * window is long-lived, so only it needs the push; cold cards die with their
 * own (already resolved) theme. The payload is rebuilt so the renderer runs
 * its normal apply() path - no new IPC channel, no preload change.
 */
function watchSystemTheme() {
  if (typeof nativeTheme?.on !== 'function') return;
  try {
    nativeTheme.on('updated', () => {
      if (currentTheme !== 'system') return;
      resolvedSystemTheme = systemDark();
      if (revealed && mainWindow && !mainWindow.isDestroyed()) {
        sendPayload(rendererPayload(payload, resolvedSystemTheme));
      }
    });
  } catch (err) {
    logError('nativeTheme(updated)', err);
  }
}

function clearHideTimer() {
  if (hideTimer) {
    clearTimeout(hideTimer);
    hideTimer = null;
  }
  // A fresh show cancels any pending answer-fallback close as well.
  if (answerHideTimer) {
    clearTimeout(answerHideTimer);
    answerHideTimer = null;
  }
}

function scheduleClose(delayMs) {
  clearHideTimer();
  // 0.13.1: ttlMs=0 means the card never auto-hides (approval cards); only an
  // explicit answer / click / clear / replacement closes it.
  if (delayMs === 0) return;
  hideTimer = setTimeout(() => closeCard('ttl'), Math.max(0, delayMs));
}

/**
 * 0.13.1: the stdin JSON-line channel - a cold host may stream several payloads
 * over one process, and previously only the FIRST line (readPayload) was ever
 * consumed, so follow-up events were silently dropped. Every line now reuses
 * the warm-show pipeline; an empty/invalid line is ignored.
 */
function startStdinReader() {
  let buffer = '';
  try {
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => {
      buffer += chunk;
      let newline = buffer.indexOf('\n');
      while (newline !== -1) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (line) {
          const parsed = parsePayload(line);
          if (parsed) showWarm(parsed);
        }
        newline = buffer.indexOf('\n');
      }
    });
    process.stdin.on('error', (err) => {
      logError('stdin-reader', err);
    });
  } catch (err) {
    logError('stdin-reader', err);
  }
}

/**
 * Run the renderer's 120 ms exit transition, then call `done`.
 *
 * Two guards make this safe: a rejected executeJavaScript finishes immediately,
 * and a wall-clock cap finishes even if the renderer never answers.
 */
function animateOut(done) {
  let finished = false;
  const finish = () => {
    if (finished) return;
    finished = true;
    done();
  };

  let asked = false;
  try {
    if (mainWindow && !mainWindow.isDestroyed()) {
      asked = true;
      mainWindow.webContents.executeJavaScript(LEAVE_SCRIPT, true).then(() => setTimeout(finish, LEAVE_ANIM_MS), finish);
      const cap = setTimeout(finish, LEAVE_ANIM_MS + LEAVE_CAP_MS);
      cap.unref?.();
    }
  } catch (err) {
    logError('leave-animation', err);
  }
  if (!asked) finish();
}

/** Destroy the window and exit the process (cold mode, or a dead resident). */
function quitCard(reason) {
  if (closing) return;
  closing = true;
  clearHideTimer();
  // Early paint defers its timing row to `did-finish-load`; a card that dies
  // before that still owes one row (whatever it managed to measure).
  if (revealedEarly) appendTiming('ready');

  animateOut(() => {
    try {
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.destroy();
    } catch (err) {
      logError('destroy', err);
    }
    mainWindow = null;
    // Let Electron unwind the destroy event, then exit for real.
    setImmediate(() => app.quit());
    if (reason !== 'ttl') writeLine(`closed:${reason}`);
  });
}

/** Reasons that leave the resident process useless: it must not stay alive. */
const FATAL_CLOSE_REASONS = new Set(['load-failed', 'renderer-gone', 'uncaught', 'show-failed', 'no-payload', 'no-window']);

/**
 * Hide the card. In prewarm mode this is a *pause*: the window, its renderer and
 * the loaded page stay alive so the next event is one pipe write away. Anything
 * fatal still quits, and a cold card (which has no future) quits as before.
 */
function hideCard(reason) {
  if (closing) return;
  closing = true;
  const mySeq = showSeq;
  clearHideTimer();
  hovering = false;

  animateOut(() => {
    // A show arrived while the fade-out was running: it owns the window now.
    if (mySeq !== showSeq) {
      closing = false;
      return;
    }
    try {
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.hide();
    } catch (err) {
      logError('hide', err);
    }
    revealed = false;
    standby = true;
    closing = false;
    // 0.14.2: the host has parsed `hidden reason=<...>` since 0.11.0 D3 (it
    // drives lastCard.visible and, since the idle-reclaim fix, the prewarm
    // idle countdown), but no emit site ever existed - a ttl-hidden warm card
    // left the host believing the window was still on screen. Emit it here,
    // where the pause is actually final (a show that won the race returns
    // above without touching the window).
    writeLine(`hidden reason=${reason}`);
    if (reason !== 'ttl') writeLine(`closed:${reason}`);
  });
}

function closeCard(reason) {
  if (PREWARM.enabled && !FATAL_CLOSE_REASONS.has(reason)) {
    hideCard(reason);
    return;
  }
  quitCard(reason);
}

/**
 * `source` records which of the two reveal triggers won the race. Both timestamps
 * are logged even when only one of them reveals, so the losing event's latency
 * stays visible in card-timing.jsonl.
 */
function reveal(source) {
  if (revealed || closing || !mainWindow || mainWindow.isDestroyed()) return;
  revealed = true;
  // 0.8.1: revealing before the load finishes means the timing row must wait for
  // `did-finish-load`; otherwise the file would be written without its last
  // mark and the very comparison this feature exists for would be impossible.
  if (source === 'dom-ready') revealedEarly = true;
  TIMING.revealedBy = source;
  mark('showInactiveCallMs');
  try {
    mainWindow.showInactive();
  } catch (err) {
    logError('showInactive', err);
    TIMING.showInactiveError = errorText(err);
    appendTiming('show-failed');
    closeCard('show-failed');
    return;
  }
  mark('showInactiveDoneMs');
  mark('readyMs');
  // Early paint: `did-finish-load` writes the row instead, a few hundred ms later
  // real time, because only then is the comparison complete.
  if (!revealedEarly) appendTiming('ready');
  writeLine(`ready timing=${timingJson()}`);
  // 0.14.0: cold cards never went through showWarm, so the host never learned
  // the card's native window handle and graceful click-close had nothing to
  // aim at. Emit the same `placed` line that cold cards always skipped.
  try {
    writePlaced(placementFor(normalizeRect(payload?.anchorRect)));
  } catch (err) {
    logError('writePlaced', err);
  }
  if (!hovering) scheduleClose(ttlMs);
}

/** Push one payload into the already-loaded page (contextBridge -> renderer). */
function sendPayload(data) {
  try {
    if (!mainWindow || mainWindow.isDestroyed()) return false;
    mainWindow.webContents.send('card:payload', data);
    return true;
  } catch (err) {
    logError('send-payload', err);
    return false;
  }
}

/** The renderer's shape. Identical keys for the cold and the warm path. */
function rendererPayload(source, theme) {
  const count = Number(source?.count);
  const interactive =
    source?.interactive && typeof source?.interactive === 'object' && !Array.isArray(source?.interactive)
      ? source.interactive
      : null;
  const stack = Number(source?.stackCount);
  return {
    title: typeof source?.title === 'string' ? source.title : '',
    body: typeof source?.body === 'string' ? source.body : '',
    kind: typeof source?.kind === 'string' ? source.kind : 'other',
    count: Number.isFinite(count) ? Math.max(0, Math.trunc(count)) : 1,
    ttlMs: normalizeTtl(source?.ttlMs),
    theme,
    // 0.13.0 interactive passthrough: the host whitelist travels verbatim; the
    // renderer re-checks kind+actions before showing any button.
    interactive,
    stackCount: Number.isFinite(stack) ? Math.max(0, Math.trunc(stack)) : 0,
  };
}

/**
 * Warm show: reuse the loaded window for a new event.
 *
 * Order matters and is the whole point of the resident: reposition -> reset
 * interaction state -> push the payload -> showInactive. `shownMs` measures
 * "pipe line received -> window asked to paint", which is the part 0.8.0 is
 * about; the host adds its own write time on top.
 */
function showWarm(message) {
  const at = Date.now();
  showSeq += 1;
  warmShows += 1;

  const theme = applyTheme(message.theme);
  const anchorRect = normalizeRect(message.anchorRect);
  ttlMs = normalizeTtl(message.ttlMs);
  payload = { ...message, ttlMs, theme };

  if (!mainWindow || mainWindow.isDestroyed()) {
    appendWarmTiming({ ok: false, error: 'no-window', warmShows });
    writeLine('error:no-window');
    quitCard('no-window');
    return;
  }

  // 0.13.0: the two heights split by answerability; resize before the reveal so
  // the first frame is already the right shape (one setSize, never animated).
  const placement = placementFor(anchorRect);
  try {
    const size = sizeForWorkArea(placement.workArea ?? null);
    mainWindow.setSize(size.width, size.height ?? heightFor(payload.kind), false);
  } catch (err) {
    logError('setSize', err);
  }

  // Before the reveal: the first frame the user sees is already in place.
  try {
    const point = placeCard(placement.workArea);
    mainWindow.setPosition(point.x, point.y, false);
  } catch (err) {
    logError('setPosition', err);
  }
  writePlaced(placement);

  // A previous hover must not keep the new card open forever.
  hovering = false;
  clearHideTimer();
  closing = false;

  // 0.13.1: the renderer gets the RESOLVED theme (system -> dark/light), not
  // 'system' - the media-query fallback is unreliable in this window shape.
  const sent = sendPayload(rendererPayload(payload, effectiveTheme()));

  revealed = false;
  mark('warmShowCallMs');
  try {
    mainWindow.showInactive();
  } catch (err) {
    logError('showInactive', err);
    TIMING.showInactiveError = errorText(err);
    appendWarmTiming({ ok: false, error: 'show-inactive', warmShows });
    quitCard('show-failed');
    return;
  }
  revealed = true;
  standby = false;
  mark('warmShownMs');

  const shownMs = Math.max(0, Date.now() - at);
  const sendMs = pipeLastReceiveAt === null ? null : Math.max(0, at - pipeLastReceiveAt);
  const pipeConnectMs = pipeConnectedAt === null ? null : Math.max(0, at - pipeConnectedAt);
  const rss = rssMb();
  writeLine(
    `shown mode=warm shownMs=${shownMs} sendMs=${sendMs ?? 'null'} pipeConnectMs=${pipeConnectMs ?? 'null'} rssMb=${rss ?? 'null'} sent=${sent ? 1 : 0}`,
  );
  appendWarmTiming({ ok: true, shownMs, sendMs, pipeConnectMs, rssMb: rss, sent, ttlMs, theme, warmShows });

  if (!hovering) scheduleClose(ttlMs);
}

/** Abort the resident: tell the host why, then exit. Never throws. */
function failPipe(label, err) {
  const text = `${label}: ${errorText(err)}`;
  TIMING.pipeError = text;
  logError('pipe', err);
  appendTiming('pipe-failed');
  writeLine(`error:pipe ${text}`);
  quitCard('pipe-failed');
}

function handlePipeMessage(line) {
  pipeLastReceiveAt = Date.now();
  let message;
  try {
    message = JSON.parse(line);
  } catch (err) {
    logError('pipe-json', err);
    return;
  }
  if (!message || typeof message !== 'object' || Array.isArray(message)) return;

  if (message.op === 'show') {
    showWarm(message);
    return;
  }
  if (message.op === 'close') {
    closeCard('clear');
    return;
  }
  if (message.op === 'shutdown') {
    // quitCard() writes the `closed:shutdown` line itself; don't emit it twice.
    quitCard('shutdown');
  }
}

function onPipeConnection(socket) {
  pipeConnectedAt = Date.now();
  pipeSocket = socket;
  mark('pipeConnectedMs');
  try {
    socket.setEncoding('utf8');
  } catch {
    // fake socket
  }

  let buffer = '';
  socket.on('data', (chunk) => {
    buffer += String(chunk);
    if (buffer.length > MAX_MSG_CHARS) {
      // A message this large is a bug; keep the tail so the next line still parses.
      logError('pipe-overflow', buffer.length);
      buffer = buffer.slice(-1024);
    }
    let newline = buffer.indexOf('\n');
    while (newline !== -1) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (line) handlePipeMessage(line);
      newline = buffer.indexOf('\n');
    }
  });

  socket.on('error', (err) => logError('pipe-socket', err));
  socket.on('close', () => {
    pipeSocket = null;
    // The host is gone (DSH exited or unloaded the plugin): never linger.
    if (!closing) quitCard('host-gone');
  });
}

/**
 * Listen on the per-host pipe and tell the host we are ready. The host creates
 * the name (it knows its own pid); we only bind it. A name that is already in
 * use is fatal for the resident (the host falls back to a cold card), so it is
 * reported as `error:pipe ...` before exiting.
 */
function startPipeServer() {
  const pipeName = PREWARM.pipeName;
  if (!pipeName) {
    appendTiming('no-pipe-name');
    writeLine('error:no-pipe-name');
    quitCard('no-pipe-name');
    return;
  }

  let server;
  try {
    server = net.createServer((socket) => onPipeConnection(socket));
  } catch (err) {
    failPipe('create-server', err);
    return;
  }
  pipeServer = server;
  server.on('error', (err) => failPipe('listen', err));

  try {
    server.listen(pipeName, () => {
      mark('pipeListenMs');
      standby = true;
      // Contract: `ready` in prewarm mode means "loaded and listening".
      writeLine(`ready mode=prewarm pipe=${pipeName} rssMb=${rssMb() ?? 'null'} timing=${timingJson()}`);
      // Not appendTiming: the single-shot `outcome` slot stays free for a later
      // failure (renderer-gone, pipe-failed), which is what we want to read.
      appendRecord({ ...TIMING, outcome: 'prewarm-standby' });
    });
  } catch (err) {
    failPipe('listen-sync', err);
  }
}

function buildWindow() {
  const anchorRect = normalizeRect(payload?.anchorRect);
  const point = placeCard(workAreaFor(anchorRect));
  // 0.13.0: window height follows the kind; a narrow work area also downgrades
  // the width back to the 0.12.0 footprint.
  const coldSize = sizeForWorkArea(workAreaFor(anchorRect));
  const coldHeight = coldSize.height ?? heightFor(payload?.kind);

  const win = new BrowserWindow({
    width: coldSize.width,
    height: coldHeight,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    alwaysOnTop: true,
    focusable: false,
    skipTaskbar: true,
    resizable: false,
    movable: true,
    hasShadow: false,
    show: false,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      preload: PRELOAD,
      backgroundThrottling: false,
      // (3) renderer half of "no spellcheck": there is no editable field here.
      spellcheck: false,
    },
  });
  mainWindow = win;
  mark('windowCreatedMs');

  try {
    win.setAlwaysOnTop(true, 'screen-saver');
  } catch (err) {
    logError('setAlwaysOnTop', err);
  }
  try {
    win.setMenuBarVisibility(false);
  } catch {
    // not fatal
  }
  try {
    win.setPosition(point.x, point.y, false);
  } catch (err) {
    logError('setPosition', err);
  }

  win.once('ready-to-show', () => {
    mark('readyToShowMs');
    // Resident mode: never paint on load. The first paint belongs to the first
    // event that arrives through the pipe.
    if (PREWARM.enabled) return;
    reveal('ready-to-show');
  });
  win.webContents.once('did-start-loading', () => {
    mark('didStartLoadingMs');
  });
  win.webContents.once('dom-ready', () => {
    mark('domReadyMs');
    // Resident mode paints nothing until an event arrives.
    if (PREWARM.enabled || !EARLY_PAINT) return;
    // Re-apply the payload so the TTL bar and the text are fresh at the moment
    // the window becomes visible, then wait for two frames before showing. The
    // trade-off: if the renderer is slow this shows a card whose stylesheet is
    // loaded (local <link>, already applied when renderer.js ran) but whose
    // first paint may land one frame later. A styled-but-empty frame beats a
    // 1.4 s wait, and `did-finish-load` below still reveals when this fails.
    sendPayload(rendererPayload(payload, effectiveTheme()));
    Promise.resolve(win.webContents.executeJavaScript(RAF_TWO_FRAMES, true))
      .then(() => {
        mark('paintDoneMs');
        reveal('dom-ready');
      })
      .catch((err) => {
        logError('early-paint', err);
        TIMING.earlyPaintError = errorText(err);
      });
  });
  win.webContents.once('did-finish-load', () => {
    mark('didFinishLoadMs');
    // Resident mode: the page is loaded, so open the command pipe and stand by.
    if (PREWARM.enabled) {
      startPipeServer();
      return;
    }
    // Early paint already showed the card; this is where its timing row closes.
    if (revealedEarly) {
      appendTiming('ready');
      return;
    }
    reveal('did-finish-load');
  });

  win.webContents.on('did-fail-load', (_event, code, description) => {
    logError('did-fail-load', `${code} ${description}`);
    appendTiming('load-failed');
    closeCard('load-failed');
  });
  win.webContents.on('render-process-gone', (_event, details) => {
    logError('render-process-gone', JSON.stringify(details));
    appendTiming('renderer-gone');
    closeCard('renderer-gone');
  });

  const query = {
    title: typeof payload?.title === 'string' ? payload.title : '',
    body: typeof payload?.body === 'string' ? payload.body : '',
    kind: typeof payload?.kind === 'string' ? payload.kind : 'other',
    count: String(Number.isFinite(Number(payload?.count)) ? Math.max(0, Math.trunc(Number(payload.count))) : 1),
    // The TTL bar is CSS: the renderer sets --ttl-ms from this value.
    ttlMs: String(ttlMs),
    // Deterministic theme, same attribute the warm path writes over IPC.
    // 0.13.1: 'system' is resolved to a concrete value for the same reason.
    theme: effectiveTheme(),
    // 0.13.0 interactive passthrough (cold path): JSON-encoded, the renderer
    // parses it back. `null` = guide/pure-notification card.
    interactive: JSON.stringify(payload?.interactive ?? null),
    stackCount: String(Number.isFinite(Number(payload?.stackCount)) ? Math.max(0, Math.trunc(Number(payload.stackCount))) : 0),
  };
  mark('loadFileCallMs');
  win.loadFile(INDEX_HTML, { query }).catch((err) => {
    logError('loadFile', err);
    appendTiming('load-failed');
    closeCard('load-failed');
  });
  mark('loadFileReturnMs');
  mark('windowMs');
}

function isOurSender(event) {
  return Boolean(mainWindow && !mainWindow.isDestroyed() && event.sender === mainWindow.webContents);
}

ipcMain.on('card:click', (event) => {
  if (!isOurSender(event) || closing) return;
  writeLine('click');
});

ipcMain.on('card:close', (event) => {
  if (!isOurSender(event) || closing) return;
  writeLine('close');
  closeCard('user');
});

ipcMain.on('card:hover-in', (event) => {
  if (!isOurSender(event) || closing) return;
  hovering = true;
  clearHideTimer();
});

ipcMain.on('card:hover-out', (event) => {
  if (!isOurSender(event) || closing) return;
  hovering = false;
  if (revealed) scheduleClose(HOVER_LEAVE_GRACE_MS);
});

// 0.13.0: the renderer sent an answer. Echo it to the host as the new stdout
// event (design §9.4), ack the renderer, and start the 1.4s host-hide window.
// main.cjs itself never hides first: the host owns the close decision, this
// timer is only the fallback that guarantees the card does not linger if the
// host misses the line.
ipcMain.on('card:answer', (event, choice) => {
  if (!isOurSender(event) || closing) return;
  if (typeof choice !== 'string' || !ANSWER_CHOICES.has(choice)) return;
  writeLine(`answered choice=${choice}`);
  try {
    event.sender.send('card:answer-ack', { ok: true, choice });
  } catch (err) {
    logError('answer-ack', err);
  }
  if (!answerHideTimer) {
    answerHideTimer = setTimeout(() => {
      answerHideTimer = null;
      closeCard('answered');
    }, ANSWER_HIDE_DELAY_MS);
    answerHideTimer.unref?.();
  }
});

app.on('window-all-closed', () => app.quit());

process.on('uncaughtException', (err) => {
  logError('uncaughtException', err);
  appendTiming('uncaught');
  closeCard('uncaught');
});
process.on('unhandledRejection', (err) => {
  logError('unhandledRejection', err);
});

app.whenReady().then(async () => {
  mark('whenReadyMs');
  // (3) needs a session, so it cannot run earlier than this.
  disableSpellcheck();

  if (PREWARM.enabled) {
    // Resident: no payload on the command line, no stdin. The window is built
    // empty, loaded once, and every later event arrives over the pipe.
    if (!PREWARM.pipeName) {
      appendTiming('no-pipe-name');
      writeLine('error:no-pipe-name');
      app.quit();
      return;
    }
    ttlMs = normalizeTtl(payload?.ttlMs);
    applyTheme(payload?.theme ?? 'system');
    watchSystemTheme();
    mark('themeMs');
    buildWindow();
    return;
  }

  payload = readPayloadArgv() ?? (await readPayload());
  mark('payloadMs');
  if (!payload) {
    appendTiming('no-payload');
    writeLine('error:no-payload');
    app.quit();
    return;
  }
  ttlMs = normalizeTtl(payload.ttlMs);
  // Before buildWindow: the window's preferred-color-scheme is fixed when it is
  // created, so setting the theme after the fact would leave one wrong frame.
  applyTheme(payload.theme);
  watchSystemTheme();
  mark('themeMs');
  // 0.13.1: keep consuming stdin JSON lines after the first payload - a host
  // may stream follow-up events into the same process instead of respawning.
  startStdinReader();
  buildWindow();
}).catch((err) => {
  logError('whenReady', err);
  appendTiming('when-ready-error');
  writeLine('error:when-ready');
  app.quit();
});
