/**
 * dsh-notice-helper - card launcher (host half).
 *
 * The DSH desktop host runs as ELECTRON_RUN_AS_NODE (plain Node), so it cannot
 * create a BrowserWindow itself. This module owns the other process:
 *
 *   host (plain Node) --argv: base64url JSON--> electron.exe assets/card/main.cjs
 *                     <-stdout: ready|click|close---      (one non-activating window)
 *
 * Hard rules:
 *   - never throw at import time; every failure is a `{ spawned:false, reason }`
 *     answer plus a diagnostic in /status.card;
 *   - single card: the previous child is killed before a new one is spawned;
 *   - the child must NOT inherit ELECTRON_RUN_AS_NODE, or electron.exe would
 *     start as a Node runtime and never open a window;
 *   - the payload travels as one base64url argument, never as raw JSON and
 *     never on stdin: an Electron main process on Windows does not receive a
 *     piped stdin (Windows piped-stdin limitation; answers over
 *     HTTP instead), while stdout *is* readable. Raw JSON on the command line
 *     would be mangled by cmd.exe escaping and by Chinese code pages.
 *   - dispose() kills a live child so DSH unload leaves nothing behind.
 *
 * 0.8.0 adds an optional *resident* card (see lib/prewarm.js): a hidden process
 * that is already past `did-finish-load` when an event arrives, so `show()` only
 * has to hand it a payload over a Windows named pipe. The cold path above stays
 * the fallback for every way the resident can be unavailable.
 */

import { spawn as nodeSpawn } from 'node:child_process';
import { existsSync as nodeExistsSync } from 'node:fs';
import { homedir as nodeHomedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPrewarm, parseTokens } from './prewarm.js';

export const DEFAULT_TTL_MS = 8000;
export const MAX_STDERR_CHARS = 4096;
/** argv marker the card's main process looks for. */
export const PAYLOAD_FLAG = '--payload-b64';
/**
 * 0.14.0: after a graceful click close (WM_CLOSE), how long the host waits for
 * the Electron window to exit on its own (quitCard animates ~120ms) before
 * falling back to proc.kill(). Tests inject a small value; 0 = kill at once.
 */
export const GRACEFUL_CLOSE_MS = 200;

const CARD_MAIN = fileURLToPath(new URL('../assets/card/main.cjs', import.meta.url));
const KINDS = new Set(['approval', 'question', 'plan-review', 'other', 'complete', 'failed']);
/** Theme values the card process understands; 'system' follows the Windows setting. */
const THEMES = new Set(['dark', 'light', 'system']);
const THEME_SOURCES = new Set(['attr', 'cache', 'system']);
const MIN_TTL_MS = 1000;
/** 0.13.1: 30 min - the settings page now offers up to 1800 s (0 = never). */
const MAX_TTL_MS = 1_800_000;

/**
 * 0.13.0 interactive card. The host injects `interactive.actions` per kind
 * (design §9.3: the card never infers semantics on its own), and understands
 * the new `answered choice=<...>` stdout line (design §9.4).
 */
const INTERACTIVE_ACTIONS = new Set(['allow', 'reject', 'approve', 'decline']);
/** Which actions the host whitelists for which kind. */
const KIND_ACTION_WHITELIST = {
  approval: ['allow', 'reject'],
  'plan-review': ['approve', 'decline'],
};
/** Valid `answered choice=` values, mirroring the card process's own check. */
const ANSWER_CHOICES = new Set(['allowed-once', 'rejected', 'approve', 'decline']);
/** Design §4: the host hides a successfully answered card after this long. */
const ANSWER_HIDE_DELAY_MS = 1400;

/**
 * Parse the card process's `answered choice=<value>` line (0.13.0). Returns
 * null for any other line; `ok` stays false for a syntactically valid line
 * with an unknown choice value so /status can still expose the anomaly.
 */
export function parseAnsweredLine(line) {
  if (typeof line !== 'string') return null;
  const match = /^answered\s+choice=(\S*)$/.exec(line.trim());
  if (!match) return null;
  const choice = match[1];
  return { choice, ok: ANSWER_CHOICES.has(choice) };
}

/** Host-side whitelist for the interactive payload field (pure, testable). */
export function buildInteractiveField(kind, sessionId) {
  const actions = KIND_ACTION_WHITELIST[kind];
  if (!Array.isArray(actions) || actions.length === 0) return undefined;
  return {
    actions: [...actions],
    ...(typeof sessionId === 'string' && sessionId
      ? { sessionId: sessionId.length > 120 ? sessionId.slice(0, 120) : sessionId }
      : {}),
  };
}

/**
 * 0.14.0: the session a click should navigate to. The outbound payload only
 * carries sessionId for whitelisted interactive kinds, so the host keeps the
 * raw show() payload's value separately for lastClick. Pure, testable.
 */
export function normalizeSessionId(value) {
  if (typeof value !== 'string' || value.trim().length === 0) return null;
  return value.length > 120 ? value.slice(0, 120) : value;
}

/**
 * 0.7.1: a ready line may carry trailing diagnostics (`ready timing={...}`).
 * Only the `ready` prefix is contractual; anything after it is optional, and
 * unknown keys or unparsable JSON must never turn a successful reveal into a
 * failure. Returns null when the line is not a ready line at all.
 *
 * 0.8.0 adds two optional tokens for the resident card: `pipe=<\\.\pipe\...>`
 * (the channel the host should connect to) and `rssMb=<n>` (the child's own
 * resident set, since /proc does not exist on Windows). Both may be missing;
 * every token is parsed with `parseTokens` so a Windows path with spaces inside
 * `timing` cannot break the line.
 */
export function parseReadyLine(line) {
  if (typeof line !== 'string') return null;
  const match = /^ready(?:\s+(.*))?$/.exec(line);
  if (!match) return null;
  const rest = (match[1] || '').trim();
  const tokens = rest ? parseTokens(rest) : {};

  let timing = null;
  if (typeof tokens.timing === 'string') {
    try {
      const value = JSON.parse(tokens.timing);
      if (value && typeof value === 'object' && !Array.isArray(value)) timing = value;
    } catch {
      timing = null;
    }
  }

  const rss = Number(tokens.rssMb);
  return {
    timing,
    pipe: typeof tokens.pipe === 'string' && tokens.pipe ? tokens.pipe : null,
    mode: tokens.mode === 'prewarm' ? 'prewarm' : 'cold',
    rssMb: Number.isFinite(rss) && rss >= 0 ? Math.trunc(rss) : null,
  };
}

function errText(err) {
  if (typeof err === 'string') return err;
  if (err instanceof Error) return err.message || String(err);
  try {
    return String(err);
  } catch {
    return 'unknown error';
  }
}

function normalizeHwnd(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.trunc(value) : null;
}

function clampText(value, maxChars) {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  return trimmed.length > maxChars ? trimmed.slice(0, maxChars) : trimmed;
}

function normalizeRect(value) {
  if (!value || typeof value !== 'object') return null;
  const rect = {
    x: Number(value.x),
    y: Number(value.y),
    width: Number(value.width),
    height: Number(value.height),
  };
  if (![rect.x, rect.y, rect.width, rect.height].every((number) => Number.isFinite(number))) return null;
  if (rect.width <= 0 || rect.height <= 0) return null;
  return rect;
}

/**
 * 0.14.0 diagnostics: freeze what the host half knew AT SHOW TIME, so a later
 * bad-hwnd / wrong-screen click can be explained from /status alone. The click
 * handler only sees the normalized outbound value; this keeps the raw input
 * (`payload.hwnd` before normalizeHwnd), the presenter target snapshot and the
 * per-stage anchor verdict that resolveAnchor used to swallow. Pure: the sim
 * drives it directly.
 */
export function normalizeShowSnapshot(payload, hints = {}) {
  const rawHwnd = payload?.hwnd ?? null;
  const target = hints?.target && typeof hints.target === 'object' ? hints.target : null;
  return {
    // Exactly what arrived, before any normalization: a string, a negative or
    // an object must stay visible - "null after normalize" alone cannot tell
    // "host had no target" from "host had a target but it was garbage".
    payloadHwnd: rawHwnd ?? null,
    payloadHwndType: typeof rawHwnd,
    target: target
      ? {
          hwnd: typeof target.hwnd === 'number' && Number.isFinite(target.hwnd) ? target.hwnd : null,
          title: typeof target.title === 'string' ? target.title : null,
          at: typeof target.at === 'number' && Number.isFinite(target.at) ? target.at : null,
        }
      : null,
    anchorTrace: Array.isArray(hints?.anchorTrace)
      ? hints.anchorTrace.map((step) => ({
          stage: typeof step?.stage === 'string' ? step.stage : 'unknown',
          source: typeof step?.source === 'string' ? step.source : null,
          error: typeof step?.error === 'string' ? step.error : null,
        }))
      : [],
  };
}

function normalizeTtl(value, fallback = DEFAULT_TTL_MS) {
  const number = Number(value);
  // 0.13.1: ttlMs=0 is a deliberate "never auto-hide" (approval cards), not a
  // missing value - keep it instead of folding it into the fallback.
  if (number === 0) return 0;
  if (!Number.isFinite(number) || number <= 0) return fallback;
  return Math.min(Math.max(MIN_TTL_MS, Math.trunc(number)), MAX_TTL_MS);
}

/**
 * Electron candidate paths, in the required order. Pure so the self-check can
 * drive it with a fake filesystem.
 */
export function electronCandidates({ env = process.env, homedirImpl = nodeHomedir, resourcesPath } = {}) {
  const out = [];

  const fromEnv = env?.DSH_NOTICE_ELECTRON;
  if (typeof fromEnv === 'string' && fromEnv.trim().length > 0) {
    out.push({ source: 'DSH_NOTICE_ELECTRON', path: fromEnv.trim() });
  }

  try {
    const home = homedirImpl();
    if (typeof home === 'string' && home.length > 0) {
      out.push({ source: 'homedir', path: path.join(home, '.dsh', 'electron', 'electron.exe') });
    }
  } catch {
    // no home directory: skip this candidate
  }

  try {
    const resources = resourcesPath !== undefined ? resourcesPath : process.resourcesPath;
    if (typeof resources === 'string' && resources.length > 0) {
      out.push({ source: 'resourcesPath', path: path.join(resources, 'electron.exe') });
    }
  } catch {
    // process.resourcesPath is absent in plain Node: skip
  }

  return out;
}

/** Resolve the Electron binary: first existing candidate wins. Never throws. */
export function resolveElectronPath({
  env = process.env,
  homedirImpl = nodeHomedir,
  resourcesPath,
  existsSyncImpl = nodeExistsSync,
} = {}) {
  const tried = electronCandidates({ env, homedirImpl, resourcesPath });
  for (const candidate of tried) {
    try {
      if (existsSyncImpl(candidate.path) === true) {
        return { ok: true, path: candidate.path, source: candidate.source, tried, error: null };
      }
    } catch {
      // a broken path probe must not abort the remaining candidates
    }
  }
  const detail = tried.length > 0 ? tried.map((item) => `${item.source}=${item.path}`).join(' | ') : 'no candidate path';
  return { ok: false, path: null, source: null, tried, error: `no-electron: ${detail}` };
}

/**
 * Decide whether a card may appear. Kept pure so the self-check can assert the
 * foreground suppression rule without spawning anything.
 *
 * @returns {null | 'disabled' | 'dsh-focused'}
 */
export function shouldSuppressCard({
  enabled = true,
  suppressWhenFocused = true,
  foregroundHwnd,
  targetHwnd,
} = {}) {
  if (enabled !== true) return 'disabled';
  if (suppressWhenFocused !== true) return null;
  const foreground = normalizeHwnd(foregroundHwnd);
  const target = normalizeHwnd(targetHwnd);
  if (foreground !== null && target !== null && foreground === target) return 'dsh-focused';
  return null;
}

/**
 * 0.11.0 D2: parse the card process's `placed ...` line into the diagnostics
 * /status shows. The line is what the Electron side actually measured
 * (`screen.getDisplayMatching`), not what the host asked for, so a wrong-screen
 * card can be explained after the fact. Returns null for any other line.
 */
export function parsePlacementLine(line) {
  if (typeof line !== 'string' || !/^placed(?:\s|$)/.test(line)) return null;
  const tokens = parseTokens(line.slice('placed'.length));
  const num = (value) => {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  };
  return {
    anchor: typeof tokens.anchor === 'string' ? tokens.anchor : null,
    display: num(tokens.display),
    displayIndex: num(tokens.index),
    displayCount: num(tokens.count),
    // 0.14.0: the card window's native handle (main.cjs getNativeWindowHandle,
    // emitted as `hwnd=<n>`). Absent on old card builds => null; the host only
    // uses it for the graceful WM_CLOSE click close.
    hwnd: num(tokens.hwnd),
    workArea: {
      x: num(tokens.x),
      y: num(tokens.y),
      width: num(tokens.w),
      height: num(tokens.h),
    },
  };
}

/** 0.11.0 D3: `hidden reason=<ttl|clear|click>` from a warm card. */
export function parseHiddenLine(line) {
  if (typeof line !== 'string' || !/^hidden(?:\s|$)/.test(line)) return null;
  const tokens = parseTokens(line.slice('hidden'.length));
  return { reason: typeof tokens.reason === 'string' ? tokens.reason : 'unknown', at: null };
}

/**
 * Create the card controller.
 *
 * @param {{
 *   log?: (line: string) => void,
 *   spawnImpl?: Function,
 *   existsSyncImpl?: (path: string) => boolean,
 *   env?: NodeJS.ProcessEnv,
 *   homedirImpl?: () => string,
 *   resourcesPath?: string,
 *   mainPath?: string,
 *   now?: () => number,
 *   enabled?: boolean,
 *   ttlMs?: number,
 *   suppressWhenFocused?: boolean,
 *   onClick?: (info: { hwnd: number|null, pid: number|null }) => unknown,
 * }} [options]
 */
export function createCard(options = {}) {
  const {
    log = () => {},
    spawnImpl = nodeSpawn,
    existsSyncImpl = nodeExistsSync,
    env = process.env,
    homedirImpl = nodeHomedir,
    resourcesPath,
    mainPath = CARD_MAIN,
    now = () => Date.now(),
    enabled = true,
    ttlMs = DEFAULT_TTL_MS,
    suppressWhenFocused = true,
    onClick = null,
    // 0.8.0: keep a hidden card process ready (`card.prewarm`). The resident is
    // only *created* here; lib/index.js calls warm() so a disabled plugin never
    // spawns one. `prewarmOptions` exists for tests (fake spawn/pipe/clock).
    prewarm = true,
    prewarmIdleMs,
    prewarmOptions = {},
    // 0.13.0: how long the host waits before hiding a successfully answered
    // card (design §4). Tests shrink it; production keeps the 1.4s default.
    answerHideDelayMs = ANSWER_HIDE_DELAY_MS,
    // 0.14.0: graceful click close - ({hwnd,pid}) => {sent:true} asks the card
    // window to close itself (WM_CLOSE via presenter). Absent => kill() at once
    // (the 0.13.x behavior, still the fallback).
    onCloseGraceful = null,
    gracefulCloseMs = GRACEFUL_CLOSE_MS,
    onNoTargetHwnd = null,
  } = options;

  let current = null;
  let disposed = false;
  let lastCard = null;
  let lastClick = null;
  let lastError = null;
  /** 0.13.0: last `answered choice=` line the card emitted (design §9.5). */
  let lastAnswer = null;
  let answerHideTimer = null;
  /** 0.14.0: sessionId from the raw show() payload, echoed on every lastClick. */
  let lastSessionId = null;

  /**
   * The resident card. A soft dependency by design: `show()` tries it first and
   * silently falls back to a cold spawn whenever it answers `{ ok:false }`.
   */
  const resident = createPrewarm({
    log,
    resolveElectron: () => resolve(),
    mainPath,
    env,
    now,
    spawnImpl,
    enabled: prewarm !== false,
    ...(Number.isFinite(prewarmIdleMs) && prewarmIdleMs > 0 ? { idleMs: prewarmIdleMs } : {}),
    ...prewarmOptions,
    onLine: (line, record) => handleWarmLine(line, record),
    // 0.14.2: every natural death of the resident (idle reclaim, crash,
    // switch-off) is reported here so /status.card.lastCard stops claiming
    // alive:true/visible:true for a window that no longer exists.
    onResidentExit: (info) => noteResidentExit(info),
  });

  function warn(line) {
    try {
      log(`[dsh-notice-helper] ${line}`);
    } catch {
      // logging must never break the caller
    }
  }

  function noteError(text) {
    lastError = String(text);
    warn(lastError);
    return lastError;
  }

  /**
   * 0.13.0: the card answered an interactive prompt. Record it for
   * /status.card.lastAnswer (design §9.5: { choice, latencyMs, ok }) and start
   * the design §4 hide window - success feedback stays visible ~1.4s, then the
   * host closes the card (warm: pipe `close` op; cold: kill the child). The
   * card process also runs its own fallback timer; whichever fires first wins
   * and the other becomes a harmless no-op.
   */
  function recordAnswered(record, parsed) {
    const at = now();
    const shownAt = lastCard && lastCard.pid === record.pid ? lastCard.shownAt ?? lastCard.spawnedAt : null;
    lastAnswer = {
      choice: parsed.choice,
      at,
      latencyMs: shownAt !== null && Number.isFinite(shownAt) ? Math.max(0, at - shownAt) : null,
      ok: parsed.ok === true,
    };
    // 0.13.1: mirror the answer state onto the card echo so /status readers do
    // not have to join lastAnswer against lastCard.
    if (lastCard && lastCard.pid === record.pid && 'answerState' in lastCard) {
      lastCard.answerState = parsed.ok === true ? 'success' : 'failed';
    }
    if (parsed.ok !== true) return;
    if (answerHideTimer) clearTimeout(answerHideTimer);
    const delay = Number.isFinite(answerHideDelayMs) && answerHideDelayMs >= 0 ? answerHideDelayMs : ANSWER_HIDE_DELAY_MS;
    answerHideTimer = setTimeout(() => {
      answerHideTimer = null;
      close('answered');
    }, delay);
    answerHideTimer.unref?.();
  }

  function resolve() {
    return resolveElectronPath({ env, homedirImpl, resourcesPath, existsSyncImpl });
  }

  function failure(reason, spawnedAt = now()) {
    lastCard = { spawnedAt, readyAt: null, coldMs: null, alive: false, pid: null, reason, visible: false };
    return { spawned: false, reason };
  }

  /**
   * 0.14.2: the resident process died (any natural reason). The pid guard keeps
   * a later cold card - or a revived resident - from being marked dead by the
   * exit of an older prewarm process.
   */
  function noteResidentExit(info) {
    if (!lastCard || lastCard.pid !== info.pid) return;
    lastCard = {
      ...lastCard,
      alive: false,
      visible: false,
      reason: 'resident-exit',
      residentExitReason: info.reason ?? null,
    };
  }

  /** True while a card the user can see is on screen (0.11.0 D3 merge gate). */
  function isShowing() {
    return Boolean(lastCard && lastCard.visible === true);
  }

  /**
   * 0.14.0: one guarded click -> focus path for the cold and warm handlers.
   *
   * Real-machine 0.14.0 forensics: a click landed with focus.error='bad-hwnd'
   * because the outbound hwnd was already null - focusWindow just restated
   * that. The guard keeps bad parameters away from onClick and records WHY,
   * with the raw value echoed for the next run.
   *
   * @param {number|null} rawHwnd the outbound/payload hwnd, as received.
   * @param {number|null} pid card process id.
   * @param {number} at click timestamp.
   * @param {string|null} sessionId shown-card session id.
   * @returns {{ handled: boolean }} handled=true when lastClick was written.
   */
  function runCardClick(rawHwnd, pid, at, sessionId) {
    if (normalizeHwnd(rawHwnd) === null) {
      // 0.14.1 click fallback: a null/invalid outbound hwnd used to dead-end
      // here ('no-target-hwnd') even though a DSH window was focused at show
      // time - the stale-snapshot bug in index.js (fixed there too). The host
      // may inject onNoTargetHwnd to re-read the presenter's CURRENT target and
      // focus that instead; the guard below still fires when no fallback saves
      // the click, so diagnostics keep naming the real cause. lastClick.hwnd
      // keeps echoing the RAW payload value (payload hwnd, never the fallback).
      if (typeof onNoTargetHwnd === 'function') {
        let fallbackFocus = null;
        try {
          fallbackFocus = onNoTargetHwnd({ rawHwnd: rawHwnd ?? null, pid: pid ?? null });
        } catch (err) {
          fallbackFocus = { ok: false, error: noteError(`card click fallback: ${errText(err)}`) };
        }
        if (fallbackFocus && typeof fallbackFocus.then === 'function') {
          lastClick = { at, action: 'click', focus: null, sessionId, hwnd: rawHwnd };
          Promise.resolve(fallbackFocus).then(
            (value) => {
              lastClick = { at, action: 'click', focus: value ?? null, sessionId, hwnd: rawHwnd };
            },
            (err) => {
              lastClick = { at, action: 'click', focus: { ok: false, error: noteError(`card focus: ${errText(err)}`) }, sessionId, hwnd: rawHwnd };
            },
          );
          return { handled: true };
        }
        lastClick = { at, action: 'click', focus: fallbackFocus ?? null, sessionId, hwnd: rawHwnd };
        return { handled: true };
      }
      // No usable target and no fallback: never call onClick with a null hwnd
      // (it used to answer the useless 'bad-hwnd'); the echo names the cause.
      lastClick = { at, action: 'click', focus: { ok: false, error: 'no-target-hwnd', hwnd: rawHwnd ?? null }, sessionId, hwnd: rawHwnd };
      return { handled: true };
    }
    let focus = null;
    try {
      if (typeof onClick === 'function') {
        focus = onClick({ hwnd: rawHwnd, pid });
      }
    } catch (err) {
      focus = { ok: false, error: noteError(`card click: ${errText(err)}`) };
    }
    if (focus && typeof focus.then === 'function') {
      // focusWindow is synchronous today; keep a promise harmless if that changes.
      lastClick = { at, action: 'click', focus: null, sessionId, hwnd: rawHwnd };
      Promise.resolve(focus).then(
        (value) => {
          lastClick = { at, action: 'click', focus: value ?? null, sessionId, hwnd: rawHwnd };
        },
        (err) => {
          lastClick = { at, action: 'click', focus: { ok: false, error: noteError(`card focus: ${errText(err)}`) }, sessionId, hwnd: rawHwnd };
        },
      );
      return { handled: true };
    }
    lastClick = { at, action: 'click', focus: focus ?? null, sessionId, hwnd: rawHwnd };
    return { handled: true };
  }

  function handleLine(line, record, payload) {
    if (!line) return;

    const readyLine = parseReadyLine(line);
    if (readyLine) {
      if (record.ready) return;
      record.ready = true;
      if (current === record && lastCard && lastCard.pid === record.pid) {
        const at = now();
        lastCard = {
          ...lastCard,
          readyAt: at,
          coldMs: Math.max(0, at - lastCard.spawnedAt),
          alive: record.alive,
          // Exposed as /status.card.lastCard.timing; absent when the card is old.
          ...(readyLine.timing ? { timing: readyLine.timing } : {}),
        };
      }
      return;
    }

    // 0.11.0 D2: what the card process measured for this show.
    const placed = parsePlacementLine(line);
    if (placed) {
      // 0.14.0: the card's own native window handle (main.cjs
      // getNativeWindowHandle). The graceful WM_CLOSE path needs it; absent on
      // old card builds, which just keeps the immediate kill.
      if (placed.hwnd > 0) record.hwnd = placed.hwnd;
      if (lastCard && lastCard.pid === record.pid) {
        lastCard = { ...lastCard, placed, ...(placed.hwnd > 0 ? { cardHwnd: placed.hwnd } : {}) };
      }
      return;
    }

    if (line === 'click') {
      if (record !== current) return;
      // 0.14.0: guarded path - a null/invalid outbound hwnd records
      // 'no-target-hwnd' (with the raw value echoed) instead of feeding
      // focusWindow a parameter it can only answer with 'bad-hwnd'.
      runCardClick(payload.hwnd ?? null, record.pid, now(), lastSessionId);
      close('click');
      return;
    }

    if (line === 'close') {
      if (record !== current) return;
      lastClick = { at: now(), action: 'close', sessionId: lastSessionId };
      close('close');
      return;
    }

    // 0.13.0: interactive answer echo (design §9.4). Handled for both the cold
    // and the warm path below; here it only needs the record identity.
    const answered = parseAnsweredLine(line);
    if (answered) {
      recordAnswered(record, answered);
      return;
    }

    if (line.startsWith('error')) {
      noteError(`card: ${line.slice(0, 500)}`);
      return;
    }

    if (line.startsWith('closed:')) {
      // Normal shutdown echo: the window is gone, so a later attention for the
      // same session must not be merged into it (D3 'card-closed').
      if (lastCard && lastCard.pid === record.pid) lastCard = { ...lastCard, visible: false };
      return;
    }
  }

  /**
   * stdout lines of the resident card (`lib/prewarm.js` owns that process).
   *
   * Same protocol as the cold child, minus the lifetime: a click must not kill
   * the resident (it hides, stays warm and is reused), and `shown` is the
   * "became visible" signal the host needs to compute event->paint latency.
   */
  function handleWarmLine(line, record) {
    if (!line) return;

    if (/^ready(?:\s|$)/.test(line)) {
      record.ready = true;
      return;
    }

    const placed = parsePlacementLine(line);
    if (placed) {
      // 0.14.0: resident card window handle, same as the cold path (graceful
      // WM_CLOSE close-on-click needs it).
      if (placed.hwnd > 0) record.hwnd = placed.hwnd;
      if (lastCard && lastCard.pid === record.pid) {
        lastCard = { ...lastCard, placed, ...(placed.hwnd > 0 ? { cardHwnd: placed.hwnd } : {}) };
      }
      return;
    }

    const hidden = parseHiddenLine(line);
    if (hidden) {
      if (lastCard && lastCard.pid === record.pid) {
        lastCard = { ...lastCard, visible: false, hidden: { at: now(), reason: hidden.reason } };
      }
      return;
    }

    if (/^shown(?:\s|$)/.test(line)) {
      const tokens = parseTokens(line.slice('shown'.length));
      const asInt = (value) => {
        const parsed = Number(value);
        return Number.isFinite(parsed) ? Math.trunc(parsed) : null;
      };
      const at = now();
      if (lastCard && lastCard.mode === 'warm' && lastCard.pid === record.pid) {
        lastCard = {
          ...lastCard,
          readyAt: at,
          shownAt: at,
          // coldMs keeps one meaning on both paths: event -> card visible.
          coldMs: Math.max(0, at - lastCard.spawnedAt),
          alive: true,
          visible: true,
          hidden: null,
          warm: {
            mode: 'warm',
            shownMs: asInt(tokens.shownMs),
            sendMs: asInt(tokens.sendMs),
            pipeConnectMs: asInt(tokens.pipeConnectMs),
            rssMb: asInt(tokens.rssMb),
          },
        };
      }
      return;
    }

    if (line === 'click') {
      // 0.14.0: same guarded path as the cold card; the resident hides, it is
      // not killed. record.payload is the outbound sent over the pipe.
      runCardClick(record.payload?.hwnd ?? null, record.pid, now(), lastSessionId);
      // The warm card hides after a click; it is no longer mergeable.
      if (lastCard) lastCard = { ...lastCard, visible: false, hidden: { at: now(), reason: 'click' } };
      return;
    }

    if (line === 'close') {
      lastClick = { at: now(), action: 'close', sessionId: lastSessionId };
      if (lastCard) lastCard = { ...lastCard, visible: false, hidden: { at: now(), reason: 'close' } };
      return;
    }

    // 0.13.0: interactive answer echo from the resident card.
    const answered = parseAnsweredLine(line);
    if (answered) {
      recordAnswered(record, answered);
      return;
    }

    if (line.startsWith('error')) {
      noteError(`card: ${line.slice(0, 500)}`);
    }
  }

  function attach(record, payload) {
    const proc = record.proc;

    try {
      proc.stdout?.setEncoding?.('utf8');
      proc.stdout?.on('data', (chunk) => {
        record.stdoutBuffer += String(chunk);
        if (record.stdoutBuffer.length > 16_384) {
          record.stdoutBuffer = record.stdoutBuffer.slice(-8192);
        }
        let newline = record.stdoutBuffer.indexOf('\n');
        while (newline !== -1) {
          const line = record.stdoutBuffer.slice(0, newline).trim();
          record.stdoutBuffer = record.stdoutBuffer.slice(newline + 1);
          handleLine(line, record, payload);
          newline = record.stdoutBuffer.indexOf('\n');
        }
      });
    } catch (err) {
      noteError(`card stdout: ${errText(err)}`);
    }

    try {
      proc.stderr?.setEncoding?.('utf8');
      proc.stderr?.on('data', (chunk) => {
        record.stderrBuffer = (record.stderrBuffer + String(chunk)).slice(-MAX_STDERR_CHARS);
        if (lastCard && lastCard.pid === record.pid) {
          lastCard = { ...lastCard, stderr: record.stderrBuffer };
        }
      });
    } catch (err) {
      noteError(`card stderr: ${errText(err)}`);
    }

    try {
      proc.stdin?.on('error', (err) => {
        noteError(`card stdin: ${errText(err)}`);
      });
    } catch {
      // fake or already-closed stdin
    }

    proc.on('error', (err) => {
      record.alive = false;
      if (current === record) current = null;
      if (lastCard && lastCard.pid === record.pid) {
        lastCard = { ...lastCard, alive: false, visible: false, reason: 'spawn-error', stderr: record.stderrBuffer };
      }
      noteError(`card process error: ${errText(err)}`);
    });

    proc.on('exit', (code, signal) => {
      record.alive = false;
      if (current === record) current = null;
      const wasReady = record.ready === true;
      if (lastCard && lastCard.pid === record.pid) {
        lastCard = {
          ...lastCard,
          alive: false,
          visible: false,
          exitCode: typeof code === 'number' ? code : null,
          signal: signal ?? null,
          reason: record.closedReason ? 'closed' : wasReady ? 'exited' : 'exited-early',
          stderr: record.stderrBuffer || lastCard.stderr || '',
        };
      }
      if (!record.closedReason && !wasReady) {
        const tail = record.stderrBuffer ? `: ${record.stderrBuffer.slice(-300)}` : '';
        noteError(`card exited before ready (code ${code ?? 'null'}${signal ? `, signal ${signal}` : ''})${tail}`);
      }
      // 0.14.0: the card exited on its own after a graceful WM_CLOSE - the
      // pending kill fallback is no longer needed.
      if (record.gracefulTimer) {
        clearTimeout(record.gracefulTimer);
        record.gracefulTimer = null;
      }
    });
  }

  /**
   * 0.14.0: ask the card window to close itself before falling back to kill().
   * `onCloseGraceful({ hwnd })` (injected by index.js -> presenter) posts
   * WM_CLOSE to the card window; the Electron main then runs its own quitCard
   * animation and exits, destroying the window at once instead of leaving a
   * corpse window hovering while the killed process unwinds. Any failure falls
   * straight back to kill() - behavior is never worse than 0.13.x.
   * Requires the placed line to have carried `hwnd=` (0.14.0 main.cjs).
   */
  function closeGracefully(record, finish) {
    if (typeof onCloseGraceful !== 'function' || !(record.hwnd > 0)) return false;
    let sent = false;
    try {
      const outcome = onCloseGraceful({ hwnd: record.hwnd, pid: record.pid });
      sent = outcome === true || (outcome && typeof outcome === 'object' && outcome.sent === true);
    } catch (err) {
      noteError(`card graceful close: ${errText(err)}`);
      return false;
    }
    if (!sent) return false;
    if (gracefulCloseMs > 0) {
      const timer = setTimeout(() => {
        record.gracefulTimer = null;
        finish();
      }, gracefulCloseMs);
      if (typeof timer?.unref === 'function') timer.unref();
      record.gracefulTimer = timer;
    } else {
      finish();
    }
    return true;
  }

  function close(reason) {
    // A showing resident hides and stays warm (clearing notifications must not
    // cost the next event a 3 s cold start); a cold child is killed as before.
    const warmHidden = resident.control('close');
    const record = current;
    current = null;
    if (!record) {
      if (warmHidden.ok && lastCard) {
        lastCard = { ...lastCard, visible: false, hidden: { at: now(), reason } };
      }
      return warmHidden.ok ? { closed: true, reason: 'warm-hidden' } : { closed: false, reason: 'not-running' };
    }
    record.closedReason = reason;
    record.alive = false;
    const finish = () => {
      if (record.killed) return;
      record.killed = true;
      if (record.gracefulTimer) {
        clearTimeout(record.gracefulTimer);
        record.gracefulTimer = null;
      }
      try {
        record.proc.kill();
      } catch (err) {
        noteError(`card kill: ${errText(err)}`);
      }
    };
    // 0.14.0: a click on a cold card first asks the window to close itself
    // (WM_CLOSE through the presenter); kill remains the fallback after
    // gracefulCloseMs. Every other reason keeps the old immediate kill.
    const gracefulSent = reason === 'click' && closeGracefully(record, finish);
    if (!gracefulSent) finish();
    if (lastCard && lastCard.pid === record.pid) {
      lastCard = {
        ...lastCard,
        alive: false,
        visible: false,
        reason: 'closed',
        closedReason: reason,
        ...(gracefulSent ? { gracefulClose: true } : {}),
      };
    }
    return { closed: true, reason: 'closed', graceful: gracefulSent };
  }

  /**
   * The one object both paths send. Field order and clamping are the 0.7.1
   * argv payload unchanged, so the card process parses either source the same
   * way (`--payload-b64` on the cold path, `{"op":"show", ...}` on the pipe).
   *
   * 0.13.0 adds two optional interactive-card fields. `interactive` is the
   * host-computed whitelist (lib/index.js built it via buildInteractiveField);
   * this last stop only re-validates the shape so garbage can never reach the
   * renderer. `stackCount` feeds the design §6 "+N" badge (only meaningful >=2).
   */
  function buildOutbound(payload, theme) {
    const interactive =
      payload.interactive && typeof payload.interactive === 'object' && !Array.isArray(payload.interactive) && Array.isArray(payload.interactive.actions)
        ? {
            actions: payload.interactive.actions.filter((action) => INTERACTIVE_ACTIONS.has(action)),
            ...(typeof payload.interactive.sessionId === 'string' && payload.interactive.sessionId
              ? { sessionId: payload.interactive.sessionId.slice(0, 120) }
              : {}),
          }
        : undefined;
    const rawStack = Number(payload.stackCount);
    const stackCount = typeof payload.stackCount === 'number' && Number.isFinite(rawStack)
      ? Math.max(0, Math.min(99, Math.trunc(rawStack)))
      : 0;
    return {
      title: clampText(payload.title, 120) || 'DeepSeek Harness',
      body: clampText(payload.body, 200),
      kind: KINDS.has(payload.kind) ? payload.kind : 'other',
      count: Number.isFinite(Number(payload.count)) ? Math.max(0, Math.min(9999, Math.trunc(Number(payload.count)))) : 1,
      hwnd: normalizeHwnd(payload.hwnd),
      anchorRect: normalizeRect(payload.anchorRect),
      ttlMs: normalizeTtl(payload.ttlMs, ttlMs),
      theme,
      // 0.11.0 D4: where the page-half theme probe got its answer, carried all
      // the way into /status so a wrong-theme card can be explained.
      themeSource: THEME_SOURCES.has(payload.themeSource) ? payload.themeSource : null,
      // Omitted entirely when the host did not whitelist this kind, so old
      // cards keep byte-identical payloads. The kind gate here mirrors
      // buildInteractiveField: only approval / plan-review may carry actions,
      // so a page half bug can never light up buttons on a guide card.
      ...(interactive && interactive.actions.length > 0 && KIND_ACTION_WHITELIST[payload.kind] ? { interactive } : {}),
      ...(stackCount >= 2 ? { stackCount } : {}),
    };
  }

  /**
   * 0.13.1: /status used to expose only process data about the last card - a
   * reader could not tell WHAT was shown. This echo rides on every lastCard
   * write so /status.card.lastCard answers "which card, what state".
   */
  function cardEcho(outbound) {
    return {
      kind: outbound?.kind ?? null,
      titlePreview: typeof outbound?.title === 'string' ? outbound.title.slice(0, 40) : null,
      interactiveActions:
        outbound?.interactive && Array.isArray(outbound.interactive.actions)
          ? outbound.interactive.actions.slice()
          : null,
      ttlMs: Number.isFinite(Number(outbound?.ttlMs)) ? Number(outbound.ttlMs) : null,
      // 0.14.0: the hwnd the CLICK will actually use (post-normalize). When a
      // click still answers bad-hwnd/no-target-hwnd, this is the value that
      // was on the card - no more guessing what the click handler saw.
      hwnd: outbound?.hwnd ?? null,
      answerState: 'idle',
    };
  }

  /**
   * Spawn (or replace) the card window. Synchronous: `ready` arrives later on
   * stdout and only updates diagnostics.
   *
   * @returns {{ spawned: boolean, warm?: boolean, mode?: string, reason: string|null }}
   */
  function show(payload = {}, hints = {}) {
    const spawnedAt = now();

    const suppressed = shouldSuppressCard({
      enabled,
      suppressWhenFocused,
      foregroundHwnd: hints.foregroundHwnd,
      targetHwnd: hints.targetHwnd,
    });
    if (suppressed) return failure(suppressed, spawnedAt);
    if (disposed) return failure('disposed', spawnedAt);

    // Single card: whatever is still running goes first.
    if (current) close('replaced');

    // 0.14.0: keep the raw payload's sessionId for click -> openSession. The
    // outbound/whitelisted payload may not carry it (attention cards included),
    // and the resident renderer must not need to know about it.
    lastSessionId = normalizeSessionId(payload?.sessionId);

    // Re-validated here as well: the router already whitelisted `theme`, but this
    // is the last stop before the bytes leave the host, and `system` is the safe
    // answer for anything unexpected ('system' = follow Windows, like 0.6.0).
    const theme = THEMES.has(payload.theme) ? payload.theme : 'system';
    const anchorSource = typeof payload.anchorSource === 'string' ? payload.anchorSource : 'none';

    const outbound = buildOutbound(payload, theme);

    // 0.8.0 warm path: the resident card is already past did-finish-load, so a
    // show is one pipe write instead of an Electron boot. `{ ok:false }` means
    // "not usable right now" (still loading, pipe gone, ...) and the cold path
    // below runs exactly as it did in 0.7.1.
    let warm = resident.show(outbound);
    // 0.13.1: an idle-exited resident used to stay dead until the next event
    // fell to the cold path and paid the full Electron boot again (real
    // machine: prewarm.mode='off' with coldSpawns climbing). One restart
    // attempt - only when the resident actually died of idle - keeps that show
    // warm without surprising any other failure mode.
    if (!warm.ok && resident.status().lastExitReason === 'idle') {
      const revived = resident.warm();
      if (revived.ok) warm = resident.show(outbound);
    }
    if (warm.ok) {
      lastCard = {
        spawnedAt,
        readyAt: null,
        coldMs: null,
        alive: true,
        pid: warm.pid ?? null,
        reason: null,
        mode: 'warm',
        ...cardEcho(outbound),
        theme,
        themeSource: outbound.themeSource,
        anchorSource,
        anchorRect: outbound.anchorRect,
        // 0.14.0 diagnostics: what the host knew at show time (raw payload
        // hwnd, presenter target, per-stage anchor verdict).
        showSnapshot: normalizeShowSnapshot(payload, hints),
        visible: true,
      };
      return { spawned: false, warm: true, mode: 'warm', reason: null, pid: warm.pid ?? null };
    }

    // Cold path needs the binary; the warm path above does not, so this check
    // only matters when the resident was unavailable.
    const resolved = resolve();
    if (!resolved.ok) {
      lastError = resolved.error;
      warn(resolved.error);
      return failure('no-electron', spawnedAt);
    }

    const childEnv = { ...env };
    // Critical: the host inherited this flag; forwarding it would make the
    // "Electron" binary run as a plain Node process (no window, no ready line).
    delete childEnv.ELECTRON_RUN_AS_NODE;

    const encoded = Buffer.from(JSON.stringify(outbound), 'utf8').toString('base64url');

    let proc;
    try {
      proc = spawnImpl(resolved.path, [mainPath, PAYLOAD_FLAG, encoded], {
        detached: false,
        windowsHide: false,
        stdio: ['pipe', 'pipe', 'pipe'],
        env: childEnv,
      });
    } catch (err) {
      noteError(`card spawn: ${errText(err)}`);
      return failure('spawn-failed', spawnedAt);
    }

    if (!proc || typeof proc.on !== 'function') {
      noteError('card spawn: spawnImpl returned no process handle');
      return failure('spawn-failed', spawnedAt);
    }

    const record = {
      proc,
      pid: typeof proc.pid === 'number' ? proc.pid : null,
      alive: true,
      ready: false,
      closedReason: null,
      stdoutBuffer: '',
      stderrBuffer: '',
      // 0.14.0: the card's native window handle, learned from the placed line
      // (graceful click close). Null until the card reports it.
      hwnd: null,
      killed: false,
      gracefulTimer: null,
    };
    current = record;
    resident.noteColdSpawn();
    lastCard = {
      spawnedAt,
      readyAt: null,
      coldMs: null,
      alive: true,
      pid: record.pid,
      reason: null,
      mode: 'cold',
      // Why the resident was not used this time ('not-warm' is the normal case
      // when prewarm is off): see /status.card.lastCard.warmSkipped.
      warmSkipped: warm.reason ?? null,
      // Diagnostics that answer "why did the card show up there / look like that"
      // without a debugger: see /status.card.lastCard.
      ...cardEcho(outbound),
      theme,
      themeSource: outbound.themeSource,
      anchorSource,
      anchorRect: outbound.anchorRect,
      // 0.14.0 diagnostics: what the host knew at show time (raw payload hwnd,
      // presenter target, per-stage anchor verdict).
      showSnapshot: normalizeShowSnapshot(payload, hints),
      visible: true,
    };
    attach(record, outbound);

    // stdin carries nothing: close it so a future reader sees EOF immediately.
    try {
      proc.stdin?.end();
    } catch (err) {
      noteError(`card stdin close: ${errText(err)}`);
    }

    return { spawned: true, reason: null };
  }

  /**
   * 0.11.0 D3: refresh the card that is already on screen instead of showing a
   * new one (same session, inside the merge window). The warm path reuses the
   * loaded window - one pipe write, TTL restarts. A cold child has no update
   * channel, so it is replaced in place (still one card, no new flash/sound).
   *
   * Suppression is deliberately NOT re-checked: a card the user can already see
   * keeps showing until its TTL or a `clear`; only show() asks "may I appear?".
   */
  function update(patch = {}, hints = {}) {
    if (disposed) return { updated: false, reason: 'disposed' };
    if (!isShowing()) return { updated: false, reason: 'not-showing' };

    // A merge update may omit sessionId; keep the one from the original show.
    if (Object.prototype.hasOwnProperty.call(patch, 'sessionId')) {
      lastSessionId = normalizeSessionId(patch.sessionId);
    }

    const theme = THEMES.has(patch.theme) ? patch.theme : lastCard?.theme ?? 'system';
    const themeSource = THEME_SOURCES.has(patch.themeSource)
      ? patch.themeSource
      : lastCard?.themeSource ?? null;
    const anchorSource =
      typeof patch.anchorSource === 'string' ? patch.anchorSource : lastCard?.anchorSource ?? 'none';
    const outbound = buildOutbound(
      {
        ...patch,
        hwnd: patch.hwnd ?? lastCard?.hwnd ?? null,
        anchorRect: patch.anchorRect ?? lastCard?.anchorRect ?? null,
        themeSource,
      },
      theme,
    );

    const warm = resident.show(outbound);
    if (warm.ok) {
      const at = now();
      lastCard = {
        ...(lastCard ?? {}),
        spawnedAt: at,
        readyAt: null,
        coldMs: null,
        alive: true,
        visible: true,
        hidden: null,
        pid: warm.pid ?? lastCard?.pid ?? null,
        reason: null,
        mode: 'warm',
        ...cardEcho(outbound),
        theme,
        themeSource,
        anchorSource,
        anchorRect: outbound.anchorRect,
        // 0.14.0: merge changes the click target - keep the snapshot current.
        showSnapshot: normalizeShowSnapshot(patch, hints),
        updatedAt: at,
        updates: (lastCard?.updates ?? 0) + 1,
      };
      return { updated: true, mode: 'warm', reason: null, pid: warm.pid ?? null };
    }

    const result = show(
      {
        ...patch,
        sessionId: lastSessionId,
        anchorRect: outbound.anchorRect,
        theme,
        themeSource,
        anchorSource,
      },
      hints,
    );
    const replaced = result.spawned === true || result.warm === true;
    return {
      updated: replaced,
      mode: result.warm ? 'warm' : result.spawned ? 'cold' : null,
      reason: replaced ? null : result.reason ?? 'replace-failed',
      pid: result.pid ?? null,
      replaced: true,
    };
  }

  /** Read-only diagnostics for GET /status. Never throws. */
  function status() {
    const resolved = resolve();
    return {
      available: resolved.ok === true,
      electronPath: resolved.ok ? resolved.path : null,
      electronError: resolved.ok ? null : resolved.error,
      lastCard: lastCard ? { ...lastCard } : null,
      lastClick: lastClick ? { ...lastClick } : null,
      // 0.13.0 design §9.5: last interactive answer the card reported, so the
      // browser half can act on it and /status.card carries the evidence.
      lastAnswer: lastAnswer ? { ...lastAnswer } : null,
      lastError,
      // 0.8.0: everything about the resident card, including why it is not
      // being used (lastError) and how often it actually saved a cold start.
      prewarm: resident.status(),
    };
  }

  /**
   * Start (or reuse) the resident card. Called at plugin load and when the
   * `card.prewarm` toggle flips on. Never throws and never affects a card that
   * is currently on screen.
   */
  function warm() {
    if (disposed) return { ok: false, reason: 'disposed' };
    return resident.warm();
  }

  /** Turn the resident on/off without touching the controller or a live card. */
  function setPrewarm(value) {
    if (disposed) return { enabled: false };
    return resident.setEnabled(value !== false);
  }

  /** Kill a live card and the resident (plugin unload). */
  function dispose() {
    disposed = true;
    if (answerHideTimer) {
      clearTimeout(answerHideTimer);
      answerHideTimer = null;
    }
    const result = close('dispose');
    resident.dispose();
    current = null;
    return result;
  }

  return {
    show,
    update,
    isShowing,
    close,
    status,
    noteError,
    warm,
    setPrewarm,
    dispose,
    resolveElectron: resolve,
  };
}
