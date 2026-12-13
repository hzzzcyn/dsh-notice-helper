/**
 * dsh-notice-helper - host half (route layer).
 *
 * Registers one same-origin prefix route (`/dsh-notice-helper`) on the DSH web
 * server and hands validated events to the presenter:
 *
 *   POST   /dsh-notice-helper/event    { event: "attention" | "clear" | "page-report", ... }
 *   GET    /dsh-notice-helper/status   read-only runtime self-check
 *   GET    /dsh-notice-helper/config   persisted config + sound catalog
 *   POST   /dsh-notice-helper/config   patch enabled / sounds / card
 *   POST   /dsh-notice-helper/preview  play one configured sound, nothing else
 *   POST   /dsh-notice-helper/sound    upload a custom WAV (base64, <= 4 MiB body)
 *   DELETE /dsh-notice-helper/sound?id=<uuid>
 *
 * Config is stored outside the package (see lib/config.js and DECISIONS D11).
 *
 * The presenter degrades electron -> native (koffi/user32) -> none, so /event
 * stays useful even when the host runs as ELECTRON_RUN_AS_NODE; `/status`
 * reports which backends are loadable right now (`electron`, `native`) plus the
 * raw runtime facts (`runtime`) so a failure can be diagnosed without a debugger.
 *
 * Hard rules:
 *   - nothing may escape into DSH: apply(), the route handler and every
 *     presenter call are individually guarded;
 *   - the handler answers JSON with an explicit `ok`, even for bad input;
 *   - the route is registered inside `ctx.effect()` so unloading disposes it;
 *   - no disk writes, no extra port, no tray, no exe (see docs/DECISIONS.md).
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { createPresenter } from './presenter.js';
import { buildInteractiveField, createCard, normalizeShowSnapshot } from './card.js';
import { createElectronBootstrap } from './bootstrap.js';
import { createConfigStore, DEFAULTS, SCENARIOS, scenarioForKind, validateSound, clampApprovalTtl, APPROVAL_TTL_DEFAULT_MS } from './config.js';
import { addCustom, listBuiltins, listCustom, removeCustom } from './sounds.js';
import { checkRequestTrust } from './request-trust.js';

export const name = 'dsh-notice-helper';
export const inject = ['webServer'];

const PREFIX = '/dsh-notice-helper';
const MAX_BODY_BYTES = 1024 * 1024;
// Base64 inflates by 4/3, so a 2 MiB WAV arrives as ~2.7 MiB of JSON. 4 MiB is
// the dedicated ceiling for POST /sound; /event keeps the 1 MiB limit above.
const MAX_UPLOAD_BODY_BYTES = 4 * 1024 * 1024;
const MAX_TITLE_CHARS = 120;
const MAX_BODY_CHARS = 200;
const KINDS = new Set(['approval', 'question', 'plan-review', 'other']);
const EVENTS = new Set(['attention', 'clear', 'page-report', 'complete']);
// 'system' means "no opinion": the card then follows the Windows setting, which
// is what 0.6.0 always did.
const THEMES = new Set(['dark', 'light', 'system']);
// User card-theme override stored in config.card.theme. 'follow' keeps the
// page-half probe; 'dark'/'light' force the card regardless of the DSH theme.
const CARD_THEME_OVERRIDES = new Set(['dark', 'light']);
// 0.11.0 D4: where the page-half theme probe got its answer. 'attr' means it
// read the DSH body attribute, 'cache' means it fell back to the last theme it
// did read, 'system' means it had nothing at all and the card follows Windows.
const THEME_SOURCES = new Set(['attr', 'cache', 'system']);
const MAX_PAGE_LOG = 10;
// 0.11.0 D3: one real approval flow can make the pending set bounce (1 -> 0 ->
// 1 -> 0) several times; every rising edge used to pop a fresh card. A second
// attention for the same session inside this window updates the card in place
// instead of showing another one.
const MERGE_WINDOW_MS = 30_000;
// 0.11.0 D2/D4: the page half reports window.screen so the card can land on the
// display DSH is actually on when the native window probe is unavailable; the
// ring below keeps the last 10 notifications with every decision attached, so a
// wrong screen / wrong theme can be explained after the fact.
const MAX_EVENTS = 10;
const FALLBACK_VERSION = '0.13.0';
// 0.12.0 request trust fence: ring-buffer cap for rejected requests and the
// escape-hatch env var (comma-separated extra host[:port] authorities).
const MAX_TRUST_REJECTS = 10;
const TRUST_HOSTS_ENV = 'DSH_NOTICE_TRUST_HOSTS';

/** Default body text when the page half sends no preview. */
const KIND_BODY = {
  approval: '有一项审批等待确认',
  question: '有一个问题等待回答',
  'plan-review': '有一份计划等待审阅',
  other: '有新的待确认事项',
};

// 0.9.0: turn/end reasons are carried by the host-side `session/event` stream,
// never by completionUnread. Only `completed` is a success; every other known
// reason (including `forked`) is a failure. An absent/unknown reason is NOT
// guessed: it is recorded as `unknown` and produces no notification.
const COMPLETION_REASONS = Object.freeze(['completed', 'aborted', 'blocked', 'error', 'max-tokens', 'interrupted', 'forked']);

/** Map one turn/end reason kind to success / failed / unknown. */
function outcomeForReason(reason) {
  if (reason === 'completed') return 'success';
  if (COMPLETION_REASONS.includes(reason)) return 'failed';
  return 'unknown';
}

// 0.10.0: main-task-only completion notifications. The authoritative signal is
// DSH's own `session.header.origin === 'subagent'` (see dsh-session SessionHeader;
// dsh-acp classifies subagents the same way). `delegationDepth > 0` corroborates;
// `parentSession` presence alone is NOT proof (ordinary forks may retain it).
// The mnemon helper IDs below are an AUXILIARY fallback, labelled as such:
// activation-owned mnemon tasks omit `origin` but keep the `mnemon-(task|run)-v1-`
// prefix (dsh-mnemon/index.js:8548,13786-13790). Never treat the prefix alone as
// authoritative for an arbitrary session — it only supplements the header path.
const SUBAGENT_ID_RE = /^mnemon-(?:task|run)-v1-[0-9a-f-]{36}$/i;

/**
 * Read main/sub identity off a session/event Session object.
 * Returns { isSubagent, origin, source, auxPrefix }.
 *   source: 'header.origin' | 'session.origin' | 'header.delegationDepth' |
 *           'session.parentSessionId' | 'id-prefix(aux)' | null
 * `parentSession` is recorded but never classifies on its own (see above).
 */
function readSessionIdentity(session) {
  const header = session?.header ?? null;
  const origin = header?.origin ?? session?.origin ?? null;
  const delegationDepth = header?.delegationDepth ?? session?.delegationDepth ?? null;
  const parentSessionId = header?.parentSession ?? session?.parentSessionId ?? null;
  const id = session?.id ?? session?.sessionId ?? null;

  if (origin === 'subagent') {
    return {
      isSubagent: true,
      origin,
      source: header?.origin === 'subagent' ? 'header.origin' : 'session.origin',
      auxPrefix: false,
      parentSessionId,
      delegationDepth,
    };
  }
  if (typeof delegationDepth === 'number' && delegationDepth > 0) {
    return { isSubagent: true, origin, source: 'delegationDepth', auxPrefix: false, parentSessionId, delegationDepth };
  }
  // Auxiliary only: mnemon helper-task id, clearly labelled for diagnostics.
  if (typeof id === 'string' && SUBAGENT_ID_RE.test(id)) {
    return { isSubagent: true, origin, source: 'id-prefix(aux)', auxPrefix: true, parentSessionId, delegationDepth };
  }
  return { isSubagent: false, origin, source: null, auxPrefix: false, parentSessionId, delegationDepth };
}

/** Exposed only for offline checks; runtime code lives in apply(ctx). */
export const __test = { outcomeForReason, COMPLETION_REASONS, readSessionIdentity, SUBAGENT_ID_RE };

function envBoolean(env, key) {
  const value = env?.[key];
  if (typeof value !== 'string') return null;
  const lower = value.trim().toLowerCase();
  if (lower === '0' || lower === 'false') return false;
  if (lower === '1' || lower === 'true') return true;
  return null;
}

/**
 * Effective switches: config is the source of truth, env vars are test-only
 * overrides (DECISIONS D11). Each value carries the source used, and /status
 * publishes the table so a surprising run can be traced without a debugger.
 */
function effectiveSettings(config, env = process.env) {
  const envCard = envBoolean(env, 'DSH_NOTICE_CARD');
  const envSuppress = envBoolean(env, 'DSH_NOTICE_SUPPRESS_FOCUSED');
  const rawTtl = Number(env?.DSH_NOTICE_CARD_TTL_MS);
  const envTtl = Number.isFinite(rawTtl) && rawTtl >= 1000 ? Math.min(Math.trunc(rawTtl), 60_000) : null;

  return {
    flash: { value: config.enabled.flash === true, source: 'config' },
    sound: { value: config.enabled.sound === true, source: 'config' },
    card: { value: envCard === null ? config.enabled.card === true : envCard, source: envCard === null ? 'config' : 'env' },
    ttlMs: { value: envTtl === null ? config.card.ttlMs : envTtl, source: envTtl === null ? 'config' : 'env' },
    // 0.13.1: approval / plan-review cards keep the screen much longer than
    // plain notifications. Tolerant read: an older config file without the
    // field gets the 5-minute default, and only 0 has the special "never"
    // meaning (approvalTtlMinMs covers everything else).
    approvalTtlMs: {
      value: clampApprovalTtl(config.card.approvalTtlMs ?? APPROVAL_TTL_DEFAULT_MS),
      source: 'config',
    },
    suppressWhenFocused: {
      value: envSuppress === null ? config.card.suppressWhenFocused === true : envSuppress,
      source: envSuppress === null ? 'config' : 'env',
    },
    // `!== false` on purpose: an older config file has no card.prewarm at all,
    // and a missing field must mean "on" (the default), not "off".
    prewarm: { value: config.card.prewarm !== false, source: 'config' },
    // 0.12.0: same tolerance — an older config file has no bootstrapDownload
    // field and the default is on (fetch electron once when it is missing).
    bootstrapDownload: { value: config.card.bootstrapDownload !== false, source: 'config' },
    // 0.8.3: the configured override (not the per-event resolved value). A
    // missing/legacy field reads as 'follow', i.e. keep the page-half probe.
    cardTheme: {
      value: CARD_THEME_OVERRIDES.has(config.card?.theme) ? config.card.theme : 'follow',
      source: 'config',
    },
  };
}

function readVersion() {
  try {
    const path = fileURLToPath(new URL('../package.json', import.meta.url));
    const parsed = JSON.parse(readFileSync(path, 'utf8'));
    return typeof parsed?.version === 'string' ? parsed.version : FALLBACK_VERSION;
  } catch {
    return FALLBACK_VERSION;
  }
}

/** Host-side logger; never throws, never uses console. */
function makeLog(ctx) {
  return (line) => {
    try {
      const logger = ctx?.logger;
      if (typeof logger?.warn === 'function') logger.warn(line);
      else if (typeof logger?.info === 'function') logger.info(line);
    } catch {
      // a broken logger must not break the request
    }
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

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
  });
  res.end(body);
}

/** Same as sendJson, but adds headers first (used to close after a 413). */
function sendJsonWith(res, status, obj, extraHeaders) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
    ...extraHeaders,
  });
  res.end(body);
}

/** Accumulate the request body (default 1 MiB) and reject with code `body-too-large`. */
function readBody(req, limit = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let settled = false;

    const settle = (finish) => {
      if (settled) return;
      settled = true;
      finish();
    };

    const onData = (chunk) => {
      if (settled) return; // already answered: stop buffering, let the caller close
      size += chunk.length;
      if (size > limit) {
        // Do not destroy the socket here: the caller still has to write the 413,
        // and destroying first turns it into a reset the client never reads.
        settle(() => reject(Object.assign(new Error(`request body exceeds ${limit} bytes`), { code: 'body-too-large' })));
        try {
          req.pause();
        } catch {
          // ignore
        }
        return;
      }
      chunks.push(chunk);
    };
    const onEnd = () => settle(() => resolve(Buffer.concat(chunks).toString('utf8')));
    const onError = (error) => settle(() => reject(error));
    const onClosed = () => settle(() => reject(Object.assign(new Error('client aborted'), { code: 'client-aborted' })));

    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
    req.on('close', onClosed);
    req.on('aborted', onClosed);
  });
}

function textField(value, maxChars) {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0) return undefined;
  return trimmed.length > maxChars ? trimmed.slice(0, maxChars) : trimmed;
}

function finiteNumber(value, fallback = null) {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

/**
 * 0.11.0 D2: the page half's `window.screen` snapshot. Every geometry field must
 * be a finite number and the work area must be non-empty, otherwise the whole
 * view is discarded - a half-filled rectangle would anchor the card to (0,0).
 */
function parseView(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const availLeft = finiteNumber(value.availLeft);
  const availTop = finiteNumber(value.availTop);
  const availWidth = finiteNumber(value.availWidth);
  const availHeight = finiteNumber(value.availHeight);
  if (availLeft === null || availTop === null) return null;
  if (availWidth === null || availHeight === null || availWidth <= 0 || availHeight <= 0) return null;
  return {
    availLeft,
    availTop,
    availWidth,
    availHeight,
    screenX: finiteNumber(value.screenX),
    screenY: finiteNumber(value.screenY),
    devicePixelRatio: finiteNumber(value.devicePixelRatio),
  };
}

/**
 * 0.11.0 D2: fold a page view into the anchor rectangle the card consumes. The
 * page reports CSS pixels of the screen DSH lives on, so the work area is
 * exactly what the card should treat as "right screen, bottom-right corner".
 */
function pageViewRect(view) {
  if (!view) return null;
  return { x: view.availLeft, y: view.availTop, width: view.availWidth, height: view.availHeight };
}

/** Validate the POST body; returns { payload } or { error }. */
function parseEvent(raw) {
  const text = typeof raw === 'string' ? raw.trim() : '';
  if (text.length === 0) return { error: 'empty body: expected JSON' };

  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    return { error: `invalid JSON: ${errText(err)}` };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { error: 'body must be a JSON object' };
  }

  const event = typeof parsed.event === 'string' && EVENTS.has(parsed.event) ? parsed.event : null;
  if (!event) return { error: 'event must be "attention", "clear", "page-report" or "complete"' };

  const ts = typeof parsed.ts === 'number' && Number.isFinite(parsed.ts) ? parsed.ts : Date.now();

  if (event === 'page-report') {
    const data = parsed.data;
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      return { error: 'page-report.data must be a JSON object' };
    }
    return { payload: { event, data, ts } };
  }

  const rawCount = typeof parsed.count === 'number' && Number.isFinite(parsed.count) ? parsed.count : null;
  const count = rawCount === null ? (event === 'clear' ? 0 : 1) : Math.max(0, Math.trunc(rawCount));
  const kind = typeof parsed.kind === 'string' && KINDS.has(parsed.kind) ? parsed.kind : undefined;

  // 0.9.0: the completion edge carries a session id (handled below with every
  // other event since 0.11.0); the reason stays host-side (it comes from
  // turn/end, which the page half cannot observe).
  const completionFields = event === 'complete' ? { reason: textField(parsed.reason, 64) } : {};

  return {
    payload: {
      event,
      count,
      kind,
      title: textField(parsed.title, MAX_TITLE_CHARS),
      body: textField(parsed.body, MAX_BODY_CHARS),
      theme: normalizeTheme(parsed.theme),
      // 0.11.0 D4: only the three documented provenances survive; an older
      // client that sends no themeSource simply gets null.
      themeSource:
        typeof parsed.themeSource === 'string' && THEME_SOURCES.has(parsed.themeSource) ? parsed.themeSource : null,
      // 0.11.0 D2/D3: screen snapshot for the fallback anchor and the session id
      // the merge window is keyed by. Both are optional and old clients omit them.
      view: parseView(parsed.view),
      sessionId: textField(parsed.sessionId, MAX_TITLE_CHARS),
      ts,
      ...completionFields,
    },
  };
}

/**
 * Theme sent by the page half: 'dark' | 'light' from the DSH body attribute, or
 * 'system' when it has no opinion. Anything that is not one of the three -
 * including a missing field from an older client - becomes 'system', so the card
 * keeps following Windows exactly like 0.6.0.
 */
function normalizeTheme(value) {
  return typeof value === 'string' && THEMES.has(value) ? value : 'system';
}

/**
 * 0.8.3: the user's card-theme override wins over the page-half probe. A
 * config.card.theme of 'dark'/'light' forces that theme for the next card;
 * 'follow' (the default) keeps whatever the page reported. config.js already
 * whitelists the stored value, so anything else is treated as 'follow'.
 */
function resolveCardTheme(payloadTheme, configTheme) {
  return CARD_THEME_OVERRIDES.has(configTheme) ? configTheme : normalizeTheme(payloadTheme);
}

export function apply(ctx) {
  try {
    install(ctx);
  } catch (err) {
    // Last line of defence: a plugin bug must never take DSH down.
    try {
      ctx?.logger?.warn?.(`[dsh-notice-helper] apply failed: ${errText(err)}`);
    } catch {
      // nothing left to do
    }
  }
}

function install(ctx) {
  const log = makeLog(ctx);
  const startedAt = Date.now();
  const version = readVersion();

  // Config comes first: the presenter needs the config dir to resolve custom
  // sounds, and the card controller mirrors enabled/suppressWhenFocused.
  const config = createConfigStore({ logger: log });
  let configLoadError = null;
  try {
    const loaded = config.load();
    if (!loaded.ok) configLoadError = loaded.error ?? 'config-load-failed';
  } catch (err) {
    configLoadError = `config load failed: ${errText(err)}`;
    log(`[dsh-notice-helper] ${configLoadError}`);
  }

  let settings = effectiveSettings(config.get());
  const presenter = createPresenter({ log, soundDir: config.dir });

  function makeCard(current) {
    return createCard({
      log,
      enabled: current.card.value,
      ttlMs: current.ttlMs.value,
      suppressWhenFocused: current.suppressWhenFocused.value,
      prewarm: current.prewarm.value,
      onClick: ({ hwnd }) => {
        let focus;
        try {
          focus = presenter.focusWindow(hwnd);
        } catch (err) {
          focus = { ok: false, backend: 'none', via: 'none', returned: false, steps: [], error: presenter.noteError('focusWindow', err) };
        }
        // A failed focus stays silent on purpose: no extra window, no sound. The
        // card closes itself either way, and /status.card.lastClick.focus explains
        // which step was refused (0.7.0: `via` is 'none' only when every step failed).
        if (focus?.ok !== true) card.noteError(`focusWindow: ${focus?.error || 'failed'}`);
        return focus;
      },
      // 0.14.1 click fallback: the card's outbound hwnd can be null even though
      // a DSH window exists (the show-time snapshot was stale). The card guard
      // hands such clicks here via onNoTargetHwnd; re-reading the presenter's
      // CURRENT target is the second chance that saves the click. `via` names
      // the fallback in diagnostics; lastClick.hwnd keeps echoing the raw value.
      onNoTargetHwnd: ({ pid } = {}) => {
        const currentTarget = presenter.getState().target;
        const fallbackHwnd =
          typeof currentTarget?.hwnd === 'number' && Number.isFinite(currentTarget.hwnd) && currentTarget.hwnd > 0
            ? Math.trunc(currentTarget.hwnd)
            : null;
        if (fallbackHwnd === null) {
          return { ok: false, backend: 'none', via: 'none', returned: false, steps: [], error: 'no-target-hwnd' };
        }
        let focus;
        try {
          focus = presenter.focusWindow(fallbackHwnd);
        } catch (err) {
          focus = { ok: false, backend: 'none', via: 'none', returned: false, steps: [], error: presenter.noteError('focusWindow', err) };
        }
        const via = focus?.ok === true ? 'fallback-current-target' : focus?.via ?? 'none';
        if (focus?.ok === true) {
          focus = { ...focus, via };
        } else {
          focus = { ...focus, via };
          card.noteError(`focusWindow: ${focus?.error || 'failed'}`);
        }
        return focus;
      },
      // 0.14.0: graceful close on click - post WM_CLOSE to the card window so
      // the Electron main destroys it immediately (no corpse window while the
      // killed process unwinds). card.js falls back to kill() after 200ms.
      onCloseGraceful: ({ hwnd }) => {
        try {
          return presenter.closeWindowGracefully(hwnd);
        } catch (err) {
          return { ok: false, sent: false, error: presenter.noteError('closeWindowGracefully', err) };
        }
      },
    });
  }

  let card = makeCard(settings);

  /**
   * Start the resident card when the switch says so. Never fatal: no Electron,
   * a taken pipe name or a crashed child only means the next event takes the
   * cold path, which is exactly what 0.7.1 did.
   */
  function warmCard(target = card, current = settings) {
    if (!current.card?.value) return null;
    if (!current.prewarm?.value) return null;
    try {
      return target.warm();
    } catch (err) {
      const message = presenter.noteError('card warm', err);
      log(`[dsh-notice-helper] prewarm failed: ${message}`);
      return { ok: false, reason: 'warm-threw', error: message };
    }
  }

  /**
   * card.js reads enabled/suppressWhenFocused at construction time, so a
   * config change rebuilds the controller. A live card is closed, which is the
   * honest behaviour: the switch just changed under it.
   */
  function refreshCard() {
    const previous = card;
    try {
      if (typeof previous?.dispose === 'function') previous.dispose();
    } catch (err) {
      log(`[dsh-notice-helper] card dispose before reload: ${errText(err)}`);
    }
    settings = effectiveSettings(config.get());
    card = makeCard(settings);
    warmCard();
  }

  // --- 0.12.0 electron bootstrap -------------------------------------------
  // One controller for the plugin's whole lifetime. It never throws and never
  // touches the notification chain: a failed download only shows up in
  // /status.card.bootstrap and on the settings page.
  const bootstrap = createElectronBootstrap({ log });

  function isPlainObjectLocal(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
  }

  /**
   * Trigger a download when it makes sense. Fire-and-forget on purpose: the
   * caller (a card.show() that just answered no-electron) must not wait for a
   * 100 MB download. Gate order = cheap first: switch off > already running >
   * exe already present.
   */
  function maybeBootstrap(source = 'auto') {
    try {
      if (settings.bootstrapDownload?.value !== true) return { started: false, reason: 'disabled' };
      const started = bootstrap.maybeStart(source);
      if (started.started) log(`[dsh-notice-helper] bootstrap started (${source}), attempt ${started.status.attempt}`);
      return started;
    } catch (err) {
      history.lastError = presenter.noteError('bootstrap.start', err);
      return { started: false, reason: 'bootstrap-threw', error: errText(err) };
    }
  }

  /** Settings-page 「立即下载/重试」: bypasses the disabled state explicitly. */
  function manualBootstrapRetry() {
    try {
      const started = bootstrap.manualStart();
      if (started.started) log(`[dsh-notice-helper] bootstrap started (manual), attempt ${started.status.attempt}`);
      return started;
    } catch (err) {
      history.lastError = presenter.noteError('bootstrap.manual', err);
      return { started: false, reason: 'bootstrap-threw', error: errText(err) };
    }
  }

  // Plugin load: get the resident card up while nothing is happening, so the
  // first real event is already on the fast path.
  warmCard();

  const history = {
    lastEvent: null,
    lastError: null,
  };

  // Page-half self-diagnosis: latest report plus a small ring buffer. These are
  // diagnostics only and never drive the presenter.
  const page = {
    latest: null,
    log: [],
  };

  // 0.11.0 D3: when a card was last really shown, per session. A second
  // attention inside MERGE_WINDOW_MS updates that card instead of popping one.
  const sessionCardAt = new Map();
  // 0.13.0 stacking: which session the currently visible card was shown for,
  // and how many other sessions piled on (feeds the design §6 "+N" badge).
  let cardOwnerSession = null;
  let stackCount = 0;
  const merges = { windowMs: MERGE_WINDOW_MS, count: 0, last: null };

  // 0.11.0 D2/D4: last 10 notifications with every decision attached, so a
  // wrong screen / wrong theme can be explained after the fact.
  const events = [];
  const noteEvent = (entry) => {
    events.push({ at: Date.now(), display: null, displayIndex: null, ...entry });
    if (events.length > MAX_EVENTS) events.splice(0, events.length - MAX_EVENTS);
    return events[events.length - 1];
  };

  // 0.12.0 request trust fence: rejected-request diagnostics (ring buffer,
  // in-memory only, resets when the plugin reloads) plus the per-request read
  // of the DSH_NOTICE_TRUST_HOSTS escape hatch.
  const trust = { rejected: 0, recent: [] };
  const noteTrustReject = (fence, host, origin) => {
    trust.rejected += 1;
    trust.recent.push({ time: Date.now(), fence, host, origin });
    if (trust.recent.length > MAX_TRUST_REJECTS) trust.recent.splice(0, trust.recent.length - MAX_TRUST_REJECTS);
  };
  const trustEnvHosts = () => {
    try {
      const raw = process.env?.[TRUST_HOSTS_ENV];
      return typeof raw === 'string' ? raw : '';
    } catch {
      return '';
    }
  };

  /**
   * 0.11.0 D2: anchor priority is native window rect -> page view -> none.
   * The page view is only a work area (the screen DSH is on), never window
   * bounds, but it is enough to keep the card on the right monitor when the
   * native probe is unavailable. checkAnchor stays in the card process.
   *
   * 0.14.0 diagnostics: every stage's verdict rides along in `anchorTrace`
   * (old contract fields unchanged), so a wrong-screen / no-anchor card can be
   * explained from /status.card.lastCard.showSnapshot alone - real machine
   * 0.14.0 showed only the final 'none', which cannot separate "no target" from
   * "stale hwnd" from "koffi down".
   */
  const resolveAnchor = (payload, target) => {
    let anchorRect = null;
    let anchorSource = 'none';
    const anchorTrace = [];
    if (target?.hwnd) {
      let bounds = null;
      try {
        bounds = presenter.windowBounds(target.hwnd);
      } catch (err) {
        anchorTrace.push({ stage: 'native-hwnd', source: null, error: presenter.noteError('windowBounds', err) });
      }
      if (bounds) {
        const source = typeof bounds?.source === 'string' ? bounds.source : 'none';
        anchorTrace.push({ stage: 'native-hwnd', source, error: bounds.ok === true ? null : bounds.error ?? 'window-bounds-unavailable' });
        if (bounds.ok === true && bounds.rect) {
          anchorRect = bounds.rect;
          anchorSource = source;
        } else {
          anchorSource = 'none';
        }
      } else {
        anchorSource = 'none';
      }
    } else {
      anchorTrace.push({ stage: 'native-hwnd', source: null, error: 'no-target' });
    }
    if (!anchorRect) {
      const viewRect = pageViewRect(payload.view);
      if (viewRect) {
        anchorRect = viewRect;
        anchorSource = 'page-view';
        anchorTrace.push({ stage: 'page-view', source: 'page-view', error: null });
      } else {
        anchorTrace.push({ stage: 'page-view', source: null, error: 'no-view-rect' });
      }
    }
    return { anchorRect, anchorSource, anchorTrace };
  };

  const recordPageReport = (payload) => {
    try {
      const entry = { ...payload.data, at: Date.now() };
      page.latest = entry;
      page.log.push(entry);
      if (page.log.length > MAX_PAGE_LOG) page.log.splice(0, page.log.length - MAX_PAGE_LOG);
    } catch (err) {
      history.lastError = presenter.noteError('page-report', err);
    }
  };

  // 0.9.0 completion notifications. The green dot (completionUnread) only says
  // "a run ended while you were elsewhere"; the ending reason lives in the host
  // event stream as `turn/end`. We remember the latest reason per session and
  // consume it once when the page half reports the green-dot edge.
  const lastTurnReasons = new Map();
  let lastCompletion = null;

  const noteTurnEnd = (session, event) => {
    try {
      if (!event || event.type !== 'turn/end') return;
      const sessionId = session?.id ?? session?.sessionId ?? null;
      const reason = event.data?.reason?.kind;
      if (typeof sessionId !== 'string' || typeof reason !== 'string') return;
      // 0.10.0: the session/event first arg is the full Session (header included),
      // so main/sub identity is captured here and consumed by handleCompletion.
      const identity = readSessionIdentity(session);
      lastTurnReasons.set(sessionId, {
        reason,
        turn: event.data?.turn ?? null,
        at: Date.now(),
        identity,
      });
      // Bound memory: these are short-lived pending notifications, not history.
      if (lastTurnReasons.size > 256) {
        const oldest = lastTurnReasons.keys().next().value;
        if (oldest !== undefined) lastTurnReasons.delete(oldest);
      }
    } catch (err) {
      history.lastError = presenter.noteError('session/event', err);
    }
  };

  // Cordis plugins receive session events through ctx.on; `{global:true}` keeps
  // this true even when the emitting session was entered from another scope.
  // A hostile/offline ctx simply has no listener and the route still works.
  const offSessionEventRaw =
    typeof ctx?.on === 'function' ? ctx.on('session/event', noteTurnEnd, { global: true }) : null;
  const disposeSessionEvent = () => {
    try {
      if (typeof offSessionEventRaw === 'function') offSessionEventRaw();
      else if (Array.isArray(offSessionEventRaw)) {
        for (const off of offSessionEventRaw) if (typeof off === 'function') off();
      }
    } catch (err) {
      log(`[dsh-notice-helper] session/event dispose: ${errText(err)}`);
    }
  };

  const buildStatus = () => {
    const session = presenter.getState();
    let windows = [];
    let windowsError = null;
    // Electron is unavailable under ELECTRON_RUN_AS_NODE, so fall back to the
    // native EnumWindows snapshot instead of reporting a misleading empty list.
    let windowsSource = 'electron';
    try {
      if (presenter.electronStatus()?.available === true) {
        const listed = presenter.listWindows();
        windows = listed.windows ?? [];
        windowsError = listed.error;
      } else {
        const listed = presenter.listNativeWindows();
        windows = listed.windows ?? [];
        windowsError = listed.error;
        windowsSource = 'native';
      }
    } catch (err) {
      windowsError = presenter.noteError('listWindows', err);
    }

    // Backend probes are cached inside the presenter, so polling /status is cheap.
    let native = { available: false, koffiPath: null, error: 'probe-failed' };
    try {
      native = presenter.nativeStatus();
    } catch (err) {
      native = { available: false, koffiPath: null, error: presenter.noteError('nativeStatus', err) };
    }

    let runtime = {
      electron: null,
      node: '',
      electronRunAsNode: false,
      execPath: null,
      resourcesPath: null,
      platform: null,
      arch: null,
    };
    try {
      runtime = presenter.runtimeStatus();
    } catch (err) {
      runtime.error = presenter.noteError('runtimeStatus', err);
    }

    let cardStatus = {
      available: false,
      electronPath: null,
      electronError: 'probe-failed',
      lastCard: null,
      lastClick: null,
      lastError: null,
      // Same shape as card.status().prewarm, so a reader (and the settings page)
      // never has to branch on whether the controller could answer.
      prewarm: {
        enabled: false,
        alive: false,
        pid: null,
        pipe: null,
        rssMb: null,
        startedAt: null,
        idleExitAt: null,
        warmShows: 0,
        coldSpawns: 0,
        lastError: null,
        lastExitReason: null,
      },
    };
    try {
      cardStatus = card.status();
    } catch (err) {
      cardStatus.electronError = presenter.noteError('cardStatus', err);
    }
    // 0.13.1: an idle-exited resident must not look like a mystery. The prewarm
    // controller records why the previous process is gone ('idle' | 'exited' |
    // 'disabled' | ...); surface it one level up so /status answers "why was
    // my card cold?" without reading prewarm internals.
    if (cardStatus?.prewarm && typeof cardStatus.prewarm === 'object') {
      cardStatus.prewarm.lastExitReason = cardStatus.prewarm.lastExitReason ?? null;
    }

    // 0.11.0 D2: once the card process reports where it actually landed, backfill
    // the matching event so a wrong-screen card names the display it used.
    const placed = cardStatus?.lastCard?.placed ?? null;
    const placedPid = cardStatus?.lastCard?.pid ?? null;
    if (placed && placedPid !== null) {
      for (let i = events.length - 1; i >= 0; i -= 1) {
        if (events[i].cardPid === placedPid) {
          events[i].display = placed.display ?? null;
          events[i].displayIndex = placed.displayIndex ?? null;
          events[i].displayCount = placed.displayCount ?? null;
          events[i].workArea = placed.workArea ?? null;
          events[i].anchor = placed.anchor ?? null;
          break;
        }
      }
    }

    // 0.11.0 D5: "do not show while DSH is focused" needs both hwnds. Say out
    // loud when it cannot work instead of letting a silent failure look like a
    // config problem: this is a probe, not a config value.
    const suppression = (() => {
      const current = effectiveSettings(config.get());
      if (current.suppressWhenFocused?.value !== true) {
        return { available: false, enabled: false, reason: 'card.suppressWhenFocused=false', foregroundHwnd: null, targetHwnd: null };
      }
      const targetHwnd = session.target?.hwnd ?? null;
      let foregroundHwnd = null;
      if (native.available === true) {
        try {
          foregroundHwnd = presenter.foregroundWindow()?.hwnd ?? null;
        } catch (err) {
          return {
            available: false,
            enabled: true,
            reason: `foregroundWindow threw: ${presenter.noteError('foregroundWindow', err)}`,
            foregroundHwnd: null,
            targetHwnd,
          };
        }
      }
      if (native.available !== true) {
        return {
          available: false,
          enabled: true,
          reason: `native backend unavailable: ${native.error ?? 'unknown'}`,
          foregroundHwnd: null,
          targetHwnd,
        };
      }
      if (foregroundHwnd === null) {
        return { available: false, enabled: true, reason: 'foreground window not resolved', foregroundHwnd: null, targetHwnd };
      }
      if (targetHwnd === null) {
        return { available: false, enabled: true, reason: 'DSH window not resolved (no target hwnd)', foregroundHwnd, targetHwnd };
      }
      return { available: true, enabled: true, reason: null, foregroundHwnd, targetHwnd };
    })();

    // Config provenance: path/dir/probe prove where values came from; effective
    // publishes the env-vs-config decision for every switch. The full catalog is
    // deliberately left to GET /config (it is long and changes rarely).
    let configStatus = {
      path: null,
      dir: null,
      error: configLoadError,
      probe: [],
      enabled: { ...DEFAULTS.enabled },
      card: { theme: DEFAULTS.card.theme },
      scenarios: { ...DEFAULTS.sounds },
      effective: null,
    };
    try {
      const stored = config.get();
      configStatus = {
        path: config.path,
        dir: config.dir,
        error: config.lastError ?? configLoadError,
        probe: config.probe,
        enabled: { ...stored.enabled },
        card: { theme: stored.card.theme },
        scenarios: {
          approval: { ...stored.sounds.approval },
          question: { ...stored.sounds.question },
          error: { ...stored.sounds.error },
          success: { ...stored.sounds.success },
        },
        effective: effectiveSettings(stored),
      };
    } catch (err) {
      configStatus.error = presenter.noteError('configStatus', err);
    }

    const status = {
      ok: true,
      name,
      version,
      uptimeSeconds: Math.max(0, Math.round((Date.now() - startedAt) / 1000)),
      route: PREFIX,
      origin: readOrigin(ctx),
      electron: presenter.electronStatus(),
      native,
      runtime,
      windows,
      windowsSource,
      target: session.target,
      page: page.latest,
      pageLog: page.log,
      card: { ...cardStatus, suppression, bootstrap: bootstrap.status() },
      merges,
      events,
      // 0.12.0 request trust fence diagnostics: how many requests were
      // rejected so far and the last 10 with time/fence/host/origin.
      security: {
        rejected: trust.rejected,
        recent: trust.recent.map((entry) => ({ ...entry })),
      },
      config: configStatus,
      lastEvent: history.lastEvent,
      lastFlash: session.lastFlash,
      lastSound: session.lastSound,
      // last completion notification. `reason` is the raw turn/end kind;
      // `outcome` is success|failed|unknown and `notified` is false for unknown
      // or a suppressed subagent (then `isSubagent`/`skipReason` say why).
      completion: {
        last: lastCompletion,
        reasonsTracked: lastTurnReasons.size,
        watchingSessionEvents: typeof ctx?.on === 'function',
      },
      lastError: history.lastError ?? session.lastError,
    };
    if (windowsError) status.windowsError = windowsError;
    if (windows.length === 0 && !windowsError) {
      status.windowsError =
        windowsSource === 'native'
          ? 'EnumWindows returned no usable top-level window'
          : 'no BrowserWindow returned by the host process';
    }
    return status;
  };

  const handleAttention = async (res, payload) => {
    // Order is fixed: flash -> sound -> card. The card spawn is synchronous;
    // its `ready` line arrives later and only updates diagnostics.
    const stored = config.get();
    const current = effectiveSettings(stored);
    const scenario = scenarioForKind(payload.kind);
    const soundSpec = stored.sounds[scenario] ?? null;
    // A configured 'dark'/'light' overrides the page probe for this card only;
    // the resident card already on screen keeps the theme it launched with.
    const cardTheme = resolveCardTheme(payload.theme, stored.card.theme);
    const sessionId = payload.sessionId ?? null;
    // 0.14.1: pre-flash snapshot - the merge-window early exit below must NOT
    // flash, so it judges with the stale value. If we get past that gate, this
    // target is re-read after presenter.flash (the flash is what populates
    // state.target via pickNativeWindow) and every show-time use below runs on
    // the refreshed value. anchor* stay re-assignable: the post-flash refresh
    // recomputes them for the same target that card.show will aim at.
    let target = presenter.getState().target;
    let { anchorRect, anchorSource, anchorTrace } = resolveAnchor(payload, target);
    const title = payload.title ?? target?.title ?? 'DeepSeek Harness';
    const bodyText = payload.body ?? KIND_BODY[payload.kind] ?? KIND_BODY.other;
    // 0.13.0 interactive card (design §9.3): the host decides which kinds are
    // answerable and whitelists the actions; the card never infers semantics.
    // `sessionId` rides along so the browser half can match the answer back to
    // the DSH pending interaction it came from.
    const interactive = buildInteractiveField(payload.kind, sessionId);
    // 0.13.0 stacking (design §6): a different session's attention while a card
    // is already showing bumps the "+N" counter instead of spawning a card.
    if (card.isShowing() === true && sessionId && cardOwnerSession && sessionId !== cardOwnerSession) {
      stackCount += 1;
    } else {
      stackCount = 0;
    }
    const cardFields = {
      title,
      body: bodyText,
      kind: payload.kind ?? 'other',
      count: payload.count,
      hwnd: target?.hwnd ?? null,
      anchorRect,
      anchorSource,
      // 0.13.1: approval / plan-review cards outlive plain notifications - an
      // approval you did not answer within 8 s must not vanish. Everything
      // else keeps card.ttlMs.
      ttlMs:
        payload.kind === 'approval' || payload.kind === 'plan-review'
          ? current.approvalTtlMs.value
          : current.ttlMs.value,
      // 0.14.0: the raw sessionId rides along so a click can navigate DSH to
      // this session. The renderer never sees it (no payload schema change).
      sessionId: sessionId ?? null,
      theme: cardTheme,
      themeSource: payload.themeSource ?? null,
      // 0.14.0 diagnostics: freeze the show-time facts (raw payload hwnd,
      // presenter target snapshot, per-stage anchor verdict) into the card so a
      // later bad click / wrong screen can be explained from /status alone.
      // 0.14.1: built through normalizeShowSnapshot so the frozen snapshot is
      // byte-identical to what card.js stores for /status (hints.target /
      // hints.anchorTrace arrive refreshed after the post-flash re-read below).
      showSnapshot: normalizeShowSnapshot(payload, { target, anchorTrace }),
      ...(interactive ? { interactive } : {}),
      ...(stackCount >= 2 ? { stackCount } : {}),
    };

    // 0.11.0 D3: one approval flow makes DSH's pending set bounce, so every
    // rising edge used to pop another card. Inside the merge window the card on
    // screen is updated in place (title/body/count, TTL restarts), and a card
    // that already closed is NOT re-shown - both are recorded for /status.
    if (sessionId) {
      const shownAt = sessionCardAt.get(sessionId) ?? null;
      const ageMs = shownAt === null ? null : Date.now() - shownAt;
      if (ageMs !== null && ageMs < MERGE_WINDOW_MS) {
        const at = Date.now();
        const showing = typeof card.isShowing === 'function' ? card.isShowing() === true : false;
        let update = { updated: false, reason: 'not-showing' };
        if (showing) {
          try {
            update = card.update(cardFields);
          } catch (err) {
            history.lastError = presenter.noteError('card.update', err);
            update = { updated: false, reason: 'update-threw' };
          }
        }
        const reason = update.updated === true ? 'updated' : showing ? update.reason ?? 'update-failed' : 'card-closed';
        merges.count += 1;
        merges.last = { at, sessionId, reason, ageMs };
        noteEvent({
          event: 'attention',
          theme: cardTheme,
          themeSource: payload.themeSource ?? null,
          anchorSource,
          mode: update.mode ?? null,
          merged: true,
          reason,
          sessionId,
          cardPid: update.pid ?? null,
        });
        sendJson(res, 200, {
          ok: true,
          event: 'attention',
          backend: 'none',
          flash: false,
          flashAction: 'skip',
          flashSkipped: 'merged',
          sound: 'silent',
          soundOk: false,
          soundSkipped: 'merged',
          scenario,
          target: presenter.getState().target,
          card: {
            spawned: false,
            merged: true,
            updated: update.updated === true,
            reason,
            anchorSource,
            theme: cardTheme,
            mode: update.mode ?? null,
          },
          returned: null,
          warning: null,
          merged: { windowMs: MERGE_WINDOW_MS, ageMs, reason },
          at,
        });
        return;
      }
      if (shownAt !== null && ageMs !== null && ageMs >= MERGE_WINDOW_MS) sessionCardAt.delete(sessionId);
    }

    let flash;
    const flashDisabled = current.flash.value !== true;
    if (flashDisabled) {
      flash = { ok: false, backend: 'none', flashSkipped: 'disabled', returned: null, warning: null, error: null };
    } else {
      flash = await presenter.flash(true);
    }
    // 0.14.1 target refresh: presenter.flash -> pickNativeWindow is what
    // WRITES state.target, so the snapshot taken before the flash was stale
    // (null on the first event after a host restart -> payload hwnd null ->
    // clicks answered 'no-target-hwnd'). Re-read here; flashDisabled keeps the
    // pre-flash value on purpose - no flash means no new pick, and the merge
    // early-exit above must never flash just to refresh a snapshot.
    if (!flashDisabled) {
      target = presenter.getState().target;
      // The anchor belongs to the target: recompute so anchorRect/anchorSource
      // and the frozen anchorTrace describe the same window that card.show aims at.
      const refreshed = resolveAnchor(payload, target);
      anchorRect = refreshed.anchorRect;
      anchorSource = refreshed.anchorSource;
      anchorTrace.splice(0, anchorTrace.length, ...refreshed.anchorTrace);
      // cardFields was assembled from the pre-flash snapshot (the merge-window
      // early exit above needs it before any flash); re-point the target-derived
      // fields so the payload actually sent to card.show carries the refreshed
      // window, not the stale one.
      cardFields.hwnd = target?.hwnd ?? null;
      cardFields.anchorRect = anchorRect;
      cardFields.anchorSource = anchorSource;
      cardFields.showSnapshot = normalizeShowSnapshot(payload, { target, anchorTrace });
    }
    // Sound is fired and forgotten on purpose: a slow renderer must not block.
    let sound;
    if (current.sound.value !== true) {
      sound = { ok: false, mode: 'silent', skipped: 'disabled', error: null };
    } else {
      try {
        sound = presenter.playSound(soundSpec);
      } catch (err) {
        sound = { ok: false, mode: 'silent', error: presenter.noteError('playSound', err) };
      }
    }
    let foregroundHwnd = null;
    try {
      const foreground = presenter.foregroundWindow();
      foregroundHwnd = foreground?.hwnd ?? null;
    } catch (err) {
      history.lastError = presenter.noteError('foregroundWindow', err);
    }

    let cardResult = { spawned: false, reason: 'card-error' };
    try {
      // 0.14.1: hints carry `target` + `anchorTrace` so card.js freezes the SAME
      // snapshot into lastCard.showSnapshot that the payload already holds
      // ("snapshot = what was sent" holds for /status too, not just the wire).
      cardResult = card.show(cardFields, { targetHwnd: target?.hwnd ?? null, foregroundHwnd, target, anchorTrace });
    } catch (err) {
      history.lastError = presenter.noteError('card', err);
    }

    // 0.11.0 D3: only a card that really appeared opens the merge window.
    const shown = cardResult?.spawned === true || cardResult?.warm === true;
    if (sessionId && shown) {
      sessionCardAt.set(sessionId, Date.now());
      // 0.13.0: the session this on-screen card belongs to (for the +N counter).
      cardOwnerSession = sessionId;
    }
    // 0.12.0 bootstrap: a no-electron miss is the trigger to fetch electron in
    // the background. Fire-and-forget — this response must not wait for a
    // download, and the body below stays byte-identical to 0.11.0.
    if (cardResult?.reason === 'no-electron') maybeBootstrap('auto');
    noteEvent({
      event: 'attention',
      theme: cardTheme,
      themeSource: payload.themeSource ?? null,
      anchorSource,
      mode: cardResult?.warm === true ? 'warm' : cardResult?.spawned === true ? 'cold' : null,
      merged: false,
      reason: cardResult?.reason ?? null,
      sessionId,
      cardPid: cardResult?.pid ?? null,
    });

    const ok = flash.ok === true;
    const body = {
      ok,
      event: 'attention',
      backend: flash.backend ?? 'none',
      flash: ok,
      flashAction: 'start',
      sound: sound.mode,
      soundOk: sound.ok === true,
      soundSkipped: sound.skipped ?? null,
      scenario,
      target: presenter.getState().target,
      card: {
        spawned: cardResult?.spawned === true,
        merged: false,
        reason: cardResult?.reason ?? null,
        anchorSource,
        theme: cardTheme,
        mode: cardResult?.warm === true ? 'warm' : cardResult?.spawned === true ? 'cold' : null,
      },
      returned: flash.returned ?? null,
      warning: flash.warning ?? null,
      // 'target-hidden' when the flash went to a window that is not on screen:
      // Windows accepted the call (so `ok` stays true, D6) but nobody saw it.
      // `clear` does not need it - stopping a flash is not about being seen.
      flashSkipped: flash.flashSkipped ?? null,
      at: Date.now(),
    };
    // A disabled flash is not a failure: no `reason`, just flashSkipped.
    if (!ok && !flashDisabled) body.reason = flash.error || 'flash-failed';
    sendJson(res, 200, body);
  };

  /**
   * 0.9.0: one green-dot edge -> one completion notification. The page half
   * supplies the session id and title; the reason comes from the host's cached
   * `turn/end` stream. Copy is NOT written here: the card renderer owns the
   * `complete`/`failed` body + badge text, exactly like the existing kinds.
   */
  const handleCompletion = async (res, payload) => {
    const sessionId = typeof payload.sessionId === 'string' ? payload.sessionId : null;
    const cached = sessionId ? lastTurnReasons.get(sessionId) : null;
    const reason = cached?.reason ?? payload.reason ?? null;
    const outcome = outcomeForReason(reason);
    const at = Date.now();

    // 0.10.0: main-task-only notification. Identity is captured at turn/end
    // from the full Session; when no turn/end was cached we still apply the
    // labelled auxiliary id-prefix check on the reported sessionId. Subagent
    // completions are silent: no flash, no sound, no card. The attention chain
    // (handleAttention) is completely untouched by this branch.
    const identity = cached?.identity ?? readSessionIdentity({ id: sessionId });
    if (identity.isSubagent === true) {
      if (sessionId) lastTurnReasons.delete(sessionId);
      lastCompletion = {
        sessionId,
        reason,
        outcome,
        at,
        kind: null,
        scenario: null,
        notified: false,
        isSubagent: true,
        skipReason: 'subagent',
        identitySource: identity.source,
        auxPrefix: identity.auxPrefix,
        title: payload.title ?? null,
      };
      sendJson(res, 200, {
        ok: true,
        event: 'complete',
        sessionId,
        reason,
        outcome,
        kind: null,
        scenario: null,
        notified: false,
        isSubagent: true,
        skipReason: 'subagent',
        identitySource: identity.source,
        auxPrefix: identity.auxPrefix,
        at,
      });
      return;
    }

    if (outcome === 'unknown') {
      // Never guess "completed" just because the green dot appeared. Record the
      // diagnostic and stay silent; /status.completion.last says why.
      lastCompletion = { sessionId, reason, outcome, at, kind: null, scenario: null, notified: false, isSubagent: false, title: payload.title ?? null };
      sendJson(res, 200, {
        ok: true,
        event: 'complete',
        sessionId,
        reason,
        outcome,
        kind: null,
        scenario: null,
        notified: false,
        isSubagent: false,
        warning: 'turn/end reason unavailable',
        at,
      });
      return;
    }

    // Consume the reason once: a second green-dot edge needs a fresh turn/end.
    if (sessionId) lastTurnReasons.delete(sessionId);

    const kind = outcome === 'success' ? 'complete' : 'failed';
    const scenario = scenarioForKind(kind);
    const stored = config.get();
    const current = effectiveSettings(stored);
    const soundSpec = stored.sounds[scenario] ?? null;
    const cardTheme = resolveCardTheme(payload.theme, stored.card.theme);

    let flash;
    const flashDisabled = current.flash.value !== true;
    if (flashDisabled) {
      flash = { ok: false, backend: 'none', flashSkipped: 'disabled', returned: null, warning: null, error: null };
    } else {
      flash = await presenter.flash(true);
    }

    let sound;
    if (current.sound.value !== true) {
      sound = { ok: false, mode: 'silent', skipped: 'disabled', error: null };
    } else {
      try {
        sound = presenter.playSound(soundSpec);
      } catch (err) {
        sound = { ok: false, mode: 'silent', error: presenter.noteError('playSound', err) };
      }
    }

    const target = presenter.getState().target;
    let foregroundHwnd = null;
    try {
      foregroundHwnd = presenter.foregroundWindow()?.hwnd ?? null;
    } catch (err) {
      history.lastError = presenter.noteError('foregroundWindow', err);
    }

    const { anchorRect, anchorSource, anchorTrace } = resolveAnchor(payload, target);

    let cardResult = { spawned: false, reason: 'card-error' };
    try {
      cardResult = card.show(
        {
          title: payload.title ?? target?.title ?? null,
          // No body copy in the host: the card renderer fills it from `kind`.
          body: payload.body ?? null,
          kind,
          count: 1,
          hwnd: target?.hwnd ?? null,
          anchorRect,
          anchorSource,
          ttlMs: current.ttlMs.value,
          // 0.14.0: click-to-session needs the id even for completion cards.
          sessionId,
          theme: cardTheme,
          themeSource: payload.themeSource ?? null,
          // 0.14.0 diagnostics, same contract as handleAttention.
          // 0.14.1: built through normalizeShowSnapshot so the frozen snapshot is
          // byte-identical to what card.js stores for /status (hints.target /
          // hints.anchorTrace arrive here; this path already snapshots AFTER the
          // flash, so only the hints contract needed fixing).
          showSnapshot: normalizeShowSnapshot(payload, { target, anchorTrace }),
        },
        { targetHwnd: target?.hwnd ?? null, foregroundHwnd, target, anchorTrace },
      );
    } catch (err) {
      history.lastError = presenter.noteError('card', err);
    }

    noteEvent({
      event: 'complete',
      theme: cardTheme,
      themeSource: payload.themeSource ?? null,
      anchorSource,
      mode: cardResult?.warm === true ? 'warm' : cardResult?.spawned === true ? 'cold' : null,
      merged: false,
      reason: cardResult?.reason ?? null,
      sessionId,
      cardPid: cardResult?.pid ?? null,
    });

    const ok = flash.ok === true;
    lastCompletion = {
      sessionId,
      reason,
      outcome,
      at,
      kind,
      scenario,
      notified: true,
      isSubagent: false,
      title: payload.title ?? null,
    };
    const body = {
      ok,
      event: 'complete',
      sessionId,
      reason,
      outcome,
      kind,
      scenario,
      notified: true,
      isSubagent: false,
      backend: flash.backend ?? 'none',
      flash: ok,
      flashAction: 'start',
      sound: sound.mode,
      soundOk: sound.ok === true,
      soundSkipped: sound.skipped ?? null,
      target: presenter.getState().target,
      card: {
        spawned: cardResult?.spawned === true,
        merged: false,
        reason: cardResult?.reason ?? null,
        anchorSource,
        theme: cardTheme,
        mode: cardResult?.warm === true ? 'warm' : cardResult?.spawned === true ? 'cold' : null,
      },
      returned: flash.returned ?? null,
      warning: flash.warning ?? null,
      flashSkipped: flash.flashSkipped ?? null,
      at,
    };
    if (!ok && !flashDisabled) body.reason = flash.error || 'flash-failed';
    sendJson(res, 200, body);
  };

  const handleClear = async (res) => {
    const flash = await presenter.flash(false);
    try {
      card.close('clear');
    } catch (err) {
      history.lastError = presenter.noteError('card.close', err);
    }
    // 0.13.0: the card the +N counter belonged to is gone - reset the stack.
    cardOwnerSession = null;
    stackCount = 0;
    // 0.11.0 D3: a clear does NOT reset the merge window. The bounce the user
    // hit is exactly 1 -> 0 (clear) -> 1; wiping the timestamps here would let
    // every bounce pop another card, which is the bug being fixed.
    noteEvent({ event: 'clear', theme: null, themeSource: null, anchorSource: null, mode: null, merged: false, reason: 'clear', sessionId: null, cardPid: null });
    const ok = flash.ok === true;
    const body = {
      ok,
      event: 'clear',
      backend: flash.backend ?? 'none',
      flash: ok,
      flashAction: 'stop',
      sound: 'silent',
      target: presenter.getState().target,
      returned: flash.returned ?? null,
      warning: flash.warning ?? null,
      at: Date.now(),
    };
    if (!ok) body.reason = flash.error || 'flash-failed';
    sendJson(res, 200, body);
  };

  const handleEvent = async (req, res) => {
    let raw;
    try {
      raw = await readBody(req);
    } catch (err) {
      const code = err?.code;
      if (code === 'body-too-large') {
        sendJsonWith(
          res,
          413,
          { ok: false, reason: 'payload-too-large', message: `body exceeds ${MAX_BODY_BYTES} bytes` },
          { connection: 'close' },
        );
        return;
      }
      if (code === 'client-aborted') {
        // Nobody is listening any more; do not write to a dead socket.
        return;
      }
      history.lastError = presenter.noteError('readBody', err);
      sendJson(res, 200, { ok: false, reason: 'bad-request', message: history.lastError });
      return;
    }

    const parsed = parseEvent(raw);
    if (parsed.error) {
      history.lastError = `bad-request: ${parsed.error}`;
      try {
        log(`[dsh-notice-helper] bad-request: ${parsed.error}`);
      } catch {
        // ignore
      }
      sendJson(res, 200, { ok: false, reason: 'bad-request', message: parsed.error });
      return;
    }

    const payload = parsed.payload;

    // Diagnostics never flash, beep, or touch lastEvent/lastFlash/lastSound.
    if (payload.event === 'page-report') {
      recordPageReport(payload);
      sendJson(res, 200, { ok: true, event: 'page-report' });
      return;
    }

    history.lastEvent = {
      at: Date.now(),
      event: payload.event,
      count: payload.count,
      kind: payload.kind ?? null,
      title: payload.title ?? null,
      ts: payload.ts,
    };

    try {
      if (payload.event === 'attention') await handleAttention(res, payload);
      else if (payload.event === 'complete') await handleCompletion(res, payload);
      else await handleClear(res);
    } catch (err) {
      // handleAttention/handleClear already try to answer; this is the rare
      // case where even that failed (e.g. socket closed mid-write).
      history.lastError = presenter.noteError('handleEvent', err);
      if (!res.writableEnded && !res.destroyed) {
        sendJson(res, 200, { ok: false, reason: errText(err) });
      }
    }
  };

  /** Shared JSON body reader for the config/preview/upload routes. */
  const readJsonBody = async (req, res, limit, label) => {
    let raw;
    try {
      raw = await readBody(req, limit);
    } catch (err) {
      const code = err?.code;
      if (code === 'body-too-large') {
        sendJsonWith(
          res,
          413,
          { ok: false, reason: 'payload-too-large', message: `body exceeds ${limit} bytes` },
          { connection: 'close' },
        );
        return { answered: true };
      }
      if (code === 'client-aborted') return { answered: true };
      history.lastError = presenter.noteError(`readBody(${label})`, err);
      sendJson(res, 200, { ok: false, reason: 'bad-request', message: history.lastError });
      return { answered: true };
    }

    const text = typeof raw === 'string' ? raw.trim() : '';
    if (text.length === 0) {
      sendJson(res, 200, { ok: false, reason: 'invalid', detail: 'empty body: expected JSON' });
      return { answered: true };
    }
    let value;
    try {
      value = JSON.parse(text);
    } catch (err) {
      sendJson(res, 200, { ok: false, reason: 'invalid', detail: `invalid JSON: ${errText(err)}` });
      return { answered: true };
    }
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      sendJson(res, 200, { ok: false, reason: 'invalid', detail: 'body must be a JSON object' });
      return { answered: true };
    }
    return { value };
  };

  const catalogPayload = () => listBuiltins({ onlyExisting: true }).map(({ id, label, exists }) => ({ id, label, exists }));

  const handleConfigGet = (res) => {
    sendJson(res, 200, {
      ok: true,
      config: config.get(),
      catalog: catalogPayload(),
      custom: listCustom(config.dir),
      configPath: config.path,
      configDir: config.dir,
      probe: config.probe,
      configError: config.lastError ?? configLoadError,
      // 0.12.0: bootstrap state for the settings page (idle/downloading x%/
      // ready/failed reason). Diagnostics only.
      bootstrap: bootstrap.status(),
    });
  };

  const handleConfigPost = async (req, res) => {
    const body = await readJsonBody(req, res, MAX_BODY_BYTES, 'config');
    if (body.answered) return;

    const result = config.update(body.value);
    if (!result.ok) {
      if (result.reason === 'invalid') {
        sendJson(res, 200, { ok: false, reason: 'invalid', detail: result.detail });
        return;
      }
      history.lastError = presenter.noteError('config.update', result.error ?? 'write failed');
      sendJson(res, 200, { ok: false, reason: result.reason ?? 'write-failed', detail: result.error ?? null });
      return;
    }

    // card.js captures enabled/suppressWhenFocused at construction; rebuild it
    // when either changed so the next event obeys the new config immediately.
    const touchedCard = result.changed.some((field) => field === 'enabled.card' || field === 'card.suppressWhenFocused');
    if (touchedCard) refreshCard();
    // 0.8.3: card.theme is deliberately NOT in touchedCard. It only affects the
    // next event's payload (read fresh via config.get() in handleAttention);
    // rebuilding here would dispose a resident card that is on screen now.

    // Prewarm is different: it only adds or removes the idle process. Rebuilding
    // the controller here would dispose a card that is on screen right now, so
    // toggle the resident in place instead. refreshCard() above already applied
    // the new value when it ran, hence the skip.
    if (!touchedCard && result.changed.includes('card.prewarm')) {
      settings = effectiveSettings(config.get());
      try {
        card.setPrewarm(settings.prewarm.value);
      } catch (err) {
        history.lastError = presenter.noteError('card.setPrewarm', err);
      }
      warmCard();
    }

    // 0.12.0 bootstrap switch: off stops future auto-triggers (a running
    // download finishes, it is not killed mid-flight); on arms the gate and,
    // when the exe is still missing, starts a fetch right away.
    if (result.changed.includes('card.bootstrapDownload')) {
      settings = effectiveSettings(config.get());
      bootstrap.setEnabled(settings.bootstrapDownload.value);
      if (settings.bootstrapDownload.value) maybeBootstrap('config');
    }

    // 0.12.0 manual「立即下载/重试」: POST /config with { bootstrapRetry: true }
    // runs the same single-flight pipeline tagged 'manual'.
    if (body.value && body.value.bootstrapRetry === true) {
      manualBootstrapRetry();
    }

    // Always carry a fresh snapshot: toggling the switch can start a download,
    // and the settings page renders the new state without a second GET.
    sendJson(res, 200, {
      ok: true,
      config: result.config,
      changed: result.changed,
      bootstrap: bootstrap.status(),
    });
  };

  const handlePreview = async (req, res) => {
    const body = await readJsonBody(req, res, MAX_BODY_BYTES, 'preview');
    if (body.answered) return;

    let scenario = null;
    let spec;
    if (typeof body.value.scenario === 'string') {
      if (!SCENARIOS.includes(body.value.scenario)) {
        sendJson(res, 200, { ok: false, reason: 'invalid', detail: `unknown scenario: ${body.value.scenario}` });
        return;
      }
      scenario = body.value.scenario;
      spec = config.get().sounds[scenario];
    } else if (body.value.sound !== undefined) {
      const customs = listCustom(config.dir);
      const checked = validateSound(body.value.sound, { customIds: customs.map((item) => item.id) });
      if (!checked.ok) {
        sendJson(res, 200, { ok: false, reason: 'invalid', detail: checked.detail });
        return;
      }
      spec = checked.value;
    } else {
      sendJson(res, 200, { ok: false, reason: 'invalid', detail: 'scenario or sound is required' });
      return;
    }

    let played;
    try {
      // record:false keeps /preview out of lastSound (it is a lookup, not an event).
      played = presenter.playSound(spec, { record: false });
    } catch (err) {
      played = { ok: false, mode: 'silent', error: presenter.noteError('preview', err) };
    }

    const payload = { ok: played.ok === true, mode: played.mode ?? 'silent', scenario, path: played.path ?? null };
    if (played.fallback) payload.fallback = played.fallback;
    if (played.error) payload.error = played.error;
    sendJson(res, 200, payload);
  };

  const handleSoundUpload = async (req, res) => {
    const body = await readJsonBody(req, res, MAX_UPLOAD_BODY_BYTES, 'sound');
    if (body.answered) return;

    const { name, dataBase64 } = body.value;
    if (typeof dataBase64 !== 'string' || dataBase64.trim().length === 0) {
      sendJson(res, 200, { ok: false, reason: 'empty' });
      return;
    }
    const cleaned = dataBase64.replace(/\s+/gu, '');
    if (!/^[A-Za-z0-9+/]*={0,2}$/u.test(cleaned) || cleaned.length % 4 !== 0) {
      sendJson(res, 200, { ok: false, reason: 'invalid', detail: 'dataBase64 must be base64' });
      return;
    }

    const added = addCustom({ configDir: config.dir, name, bytes: Buffer.from(cleaned, 'base64') });
    if (!added.ok) {
      const payload = { ok: false, reason: added.reason };
      if (added.error) payload.detail = added.error;
      sendJson(res, 200, payload);
      return;
    }
    sendJson(res, 200, { ok: true, sound: { id: added.sound.id, name: added.sound.name, bytes: added.sound.bytes } });
  };

  const handleSoundDelete = (res, url) => {
    const id = url.searchParams.get('id');
    if (typeof id !== 'string' || id.length === 0) {
      sendJson(res, 400, { ok: false, reason: 'invalid', detail: 'id query parameter is required' });
      return;
    }

    const removed = removeCustom(config.dir, id);
    if (!removed.ok) {
      if (removed.reason === 'not-found') {
        sendJson(res, 404, { ok: false, reason: 'not-found' });
        return;
      }
      sendJson(res, 200, { ok: false, reason: removed.reason ?? 'delete-failed', detail: removed.error ?? null });
      return;
    }

    // Any scenario still pointing at the deleted sound falls back to its
    // default builtin, and the response names those scenarios.
    const stored = config.get();
    const patch = { sounds: {} };
    const resetScenarios = [];
    for (const scenario of SCENARIOS) {
      const spec = stored.sounds[scenario];
      if (spec?.type === 'custom' && spec.id === id) {
        patch.sounds[scenario] = { ...DEFAULTS.sounds[scenario] };
        resetScenarios.push(scenario);
      }
    }

    const payload = { ok: true, removed: removed.removed, resetScenarios };
    if (resetScenarios.length > 0) {
      const updated = config.update(patch);
      if (!updated.ok) {
        history.lastError = presenter.noteError('config.reset', updated.error ?? updated.detail ?? 'reset failed');
        payload.warning = history.lastError;
      }
    }
    sendJson(res, 200, payload);
  };

  const handler = async (req, res) => {
    try {
      // 0.12.0 request trust fence: DNS-rebinding / drive-by defense, checked
      // before any URL or body parsing. Untrusted -> bare 403, never CORS.
      const verdict = checkRequestTrust(req, { origin: readOrigin(ctx), extraHosts: trustEnvHosts() });
      if (!verdict.trusted) {
        const reqHeaders = (req && typeof req === 'object' && req.headers) || {};
        noteTrustReject(
          verdict.fence,
          typeof reqHeaders.host === 'string' ? reqHeaders.host : null,
          typeof reqHeaders.origin === 'string' ? reqHeaders.origin : null,
        );
        sendJson(res, 403, { ok: false, reason: 'untrusted-request', fence: verdict.fence });
        return;
      }
      const url = new URL(req.url ?? '/', 'http://localhost');
      const rest = normalizeRest(url.pathname);

      if (rest === '/event') {
        if (req.method !== 'POST') {
          sendJson(res, 405, { ok: false, reason: 'method-not-allowed', allow: 'POST' });
          return;
        }
        await handleEvent(req, res);
        return;
      }

      if (rest === '/status') {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          sendJson(res, 405, { ok: false, reason: 'method-not-allowed', allow: 'GET' });
          return;
        }
        const status = buildStatus();
        if (req.method === 'HEAD') {
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
          res.end();
          return;
        }
        sendJson(res, 200, status);
        return;
      }

      if (rest === '/config') {
        if (req.method === 'GET') {
          handleConfigGet(res);
          return;
        }
        if (req.method === 'POST') {
          await handleConfigPost(req, res);
          return;
        }
        sendJson(res, 405, { ok: false, reason: 'method-not-allowed', allow: 'GET, POST' });
        return;
      }

      if (rest === '/preview') {
        if (req.method !== 'POST') {
          sendJson(res, 405, { ok: false, reason: 'method-not-allowed', allow: 'POST' });
          return;
        }
        await handlePreview(req, res);
        return;
      }

      if (rest === '/sound') {
        if (req.method === 'POST') {
          await handleSoundUpload(req, res);
          return;
        }
        if (req.method === 'DELETE') {
          handleSoundDelete(res, url);
          return;
        }
        sendJson(res, 405, { ok: false, reason: 'method-not-allowed', allow: 'POST, DELETE' });
        return;
      }

      sendJson(res, 404, {
        ok: false,
        reason: 'not-found',
        path: url.pathname,
        routes: [`${PREFIX}/event`, `${PREFIX}/status`, `${PREFIX}/config`, `${PREFIX}/preview`, `${PREFIX}/sound`],
      });
    } catch (err) {
      history.lastError = presenter.noteError('route', err);
      if (!res.writableEnded && !res.destroyed) {
        sendJson(res, 200, { ok: false, reason: errText(err) });
      }
    }
  };

  // 0.12.0: if electron.exe is missing at load time, start fetching it now so
  // the first event does not have to be the trigger. All gates apply (switch,
  // single-flight, reuse check); a failure only shows in /status. Placed at
  // the end of install() so every binding above already exists.
  maybeBootstrap('auto');

  // One effect, two cleanups: the route and any live card child. Keeping it to
  // a single ctx.effect() also keeps the offline loader self-check simple.
  ctx.effect(() => {
    const disposeRoute = ctx.webServer.register({
      kind: 'prefix',
      path: PREFIX,
      handler,
    });
    return () => {
      try {
        if (typeof disposeRoute === 'function') disposeRoute();
      } catch (err) {
        log(`[dsh-notice-helper] route dispose: ${errText(err)}`);
      }
      try {
        card.dispose();
      } catch (err) {
        log(`[dsh-notice-helper] card dispose: ${errText(err)}`);
      }
      try {
        bootstrap.dispose();
      } catch (err) {
        log(`[dsh-notice-helper] bootstrap dispose: ${errText(err)}`);
      }
      disposeSessionEvent();
    };
  }, `${name}: ${PREFIX} route + card`);

  log(`[dsh-notice-helper] route ready at ${PREFIX} (v${version})`);
}

/** Strip the registered prefix; tolerate trailing slash and query strings. */
function normalizeRest(pathname) {
  let rest = pathname.startsWith(PREFIX) ? pathname.slice(PREFIX.length) : pathname;
  if (rest.length === 0) rest = '/';
  if (rest.length > 1 && rest.endsWith('/')) rest = rest.slice(0, -1);
  return rest;
}

function readOrigin(ctx) {
  try {
    if (typeof ctx?.webServer?.getOrigin === 'function') return ctx.webServer.getOrigin();
    if (typeof ctx?.webServer?.port === 'number') return `http://127.0.0.1:${ctx.webServer.port}`;
  } catch {
    // not fatal for /status
  }
  return null;
}
