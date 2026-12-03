/**
 * dsh-notice-helper - persisted configuration.
 *
 * The config lives in a per-user directory, never inside the package or the
 * repo (see docs/DECISIONS.md D11): package upgrades must not wipe it, the
 * package directory may be read-only, and several DSH instances share it.
 *
 * Storage probing order (first writable wins):
 *   1. %APPDATA%\dsh-notice-helper\config.json
 *   2. $DSH_HOME\dsh-notice-helper\config.json   (default ~/.dsh)
 *   3. os.tmpdir()\dsh-notice-helper\config.json
 *
 * Every candidate is probed with a real write + delete and reported, so
 * `/status` can explain where the effective config came from.
 *
 * Loading is tolerant (bad fields fall back to defaults, a corrupt file is
 * renamed aside), the HTTP write path is strict (validate() rejects bad input),
 * and writes are atomic (config.json.tmp -> renameSync).
 */

import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir as osTmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { CUSTOM_ID_PATTERN, isKnownBuiltin, listCustom } from './sounds.js';

export const SCHEMA_VERSION = 1;
export const SCENARIOS = Object.freeze(['approval', 'question', 'error', 'success']);
export const DEFAULT_TTL_MS = 8000;
export const TTL_MIN_MS = 3000;
/** 0.13.1: the settings page offers 3 s - 1800 s; 0 means "never auto-hide". */
export const TTL_MAX_MS = 1_800_000;
/** 0.13.1: approval / plan-review cards keep their own, much longer ttl. */
export const APPROVAL_TTL_DEFAULT_MS = 300_000;
export const APPROVAL_TTL_MIN_MS = 5000;
export const APPROVAL_TTL_MAX_MS = 3_600_000;
/** User override for the card theme; `follow` keeps the page-half probe. */
export const CARD_THEMES = Object.freeze(['follow', 'dark', 'light']);

export const DEFAULTS = Object.freeze({
  schemaVersion: SCHEMA_VERSION,
  enabled: Object.freeze({ flash: true, sound: true, card: true }),
  sounds: Object.freeze({
    approval: Object.freeze({ type: 'builtin', id: 'windows-notify' }),
    question: Object.freeze({ type: 'builtin', id: 'windows-notify-generic' }),
    error: Object.freeze({ type: 'builtin', id: 'windows-exclamation' }),
    // 0.10.0: main-task success gets its own slot, defaulting to the exact
    // sound complete used in 0.9.0 so behaviour is unchanged out of the box.
    success: Object.freeze({ type: 'builtin', id: 'windows-notify' }),
  }),
  // `prewarm` defaults to true: keeping one hidden card process alive is what
  // makes later events feel instant, so "off" is the deliberate choice.
  // `theme` defaults to follow: the card keeps tracking the DSH theme probe;
  // 'dark'/'light' are the deliberate user overrides.
  // 0.12.0 `bootstrapDownload` defaults to true: when no electron.exe exists,
  // the plugin fetches its own copy to ~/.dsh/electron. Off restores the
  // 0.11.0 behaviour: no download, diagnostics only.
  // 0.13.1 `approvalTtlMs` defaults to 5 min: an approval you did not answer in
  // 8 s is one you want to find again, not one that vanished. 0 = never hides.
  card: Object.freeze({
    ttlMs: DEFAULT_TTL_MS,
    approvalTtlMs: APPROVAL_TTL_DEFAULT_MS,
    suppressWhenFocused: true,
    prewarm: true,
    theme: 'follow',
    bootstrapDownload: true,
  }),
});

/**
 * Event kind -> sound scenario. Approval gets its own tone; questions and plan
 * reviews share one; everything else (including `other`) is the error tone.
 * 0.10.0: main-task success maps to its own `success` slot (defaults to the
 * old approval sound); failed still maps to `error`. The attention/approval
 * mapping is deliberately unchanged.
 */
export function scenarioForKind(kind) {
  if (kind === 'approval') return 'approval';
  if (kind === 'complete') return 'success';
  if (kind === 'question' || kind === 'plan-review') return 'question';
  return 'error';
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

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function clone(value) {
  return typeof structuredClone === 'function' ? structuredClone(value) : JSON.parse(JSON.stringify(value));
}

export function clampTtl(value, fallback = DEFAULT_TTL_MS) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  // 0.13.1: 0 = "never auto-hide" is a legal stored value, not a mistake.
  if (value === 0) return 0;
  return Math.min(TTL_MAX_MS, Math.max(TTL_MIN_MS, Math.trunc(value)));
}

/** 0.13.1: separate clamp for card.approvalTtlMs (5 s - 60 min, 0 = never). */
export function clampApprovalTtl(value, fallback = APPROVAL_TTL_DEFAULT_MS) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  if (value === 0) return 0;
  return Math.min(APPROVAL_TTL_MAX_MS, Math.max(APPROVAL_TTL_MIN_MS, Math.trunc(value)));
}

function hasOwn(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key);
}

/**
 * Strict validation for the HTTP write path. Unknown keys are rejected here on
 * purpose: a typo in a client should surface, not be silently dropped.
 */
export function validateSound(spec, { customIds = [] } = {}) {
  if (!isPlainObject(spec)) return { ok: false, detail: 'sound must be an object' };
  for (const key of Object.keys(spec)) {
    if (key !== 'type' && key !== 'id') return { ok: false, detail: `unknown sound field: ${key}` };
  }
  if (spec.type !== 'builtin' && spec.type !== 'custom') return { ok: false, detail: 'sound.type must be "builtin" or "custom"' };
  if (typeof spec.id !== 'string' || spec.id.length === 0) return { ok: false, detail: 'sound.id must be a non-empty string' };
  if (spec.type === 'builtin') {
    if (!isKnownBuiltin(spec.id)) return { ok: false, detail: `unknown sound id: ${spec.id}` };
    return { ok: true, value: { type: 'builtin', id: spec.id } };
  }
  if (!CUSTOM_ID_PATTERN.test(spec.id)) return { ok: false, detail: `bad custom sound id: ${spec.id}` };
  if (!customIds.includes(spec.id)) return { ok: false, detail: `unknown custom sound: ${spec.id}` };
  return { ok: true, value: { type: 'custom', id: spec.id } };
}

/** Validate a partial config patch; returns { ok, patch, changed } or { ok:false, detail }. */
export function validate(patch, { customIds = [] } = {}) {
  if (!isPlainObject(patch)) return { ok: false, detail: 'body must be a JSON object' };
  const out = {};
  const changed = [];

  for (const key of Object.keys(patch)) {
    // 0.12.0: `bootstrapRetry` is a one-shot action flag (settings page
    // 「立即下载/重试」), never persisted: validate() simply never copies it
    // into `out`, so the stored config stays clean.
    if (key !== 'enabled' && key !== 'sounds' && key !== 'card' && key !== 'bootstrapRetry') {
      return { ok: false, detail: `unknown field: ${key}` };
    }
  }

  if (hasOwn(patch, 'enabled')) {
    if (!isPlainObject(patch.enabled)) return { ok: false, detail: 'enabled must be an object' };
    const enabled = {};
    for (const key of Object.keys(patch.enabled)) {
      if (key !== 'flash' && key !== 'sound' && key !== 'card') return { ok: false, detail: `unknown field: enabled.${key}` };
      if (typeof patch.enabled[key] !== 'boolean') return { ok: false, detail: `enabled.${key} must be a boolean` };
      enabled[key] = patch.enabled[key];
      changed.push(`enabled.${key}`);
    }
    out.enabled = enabled;
  }

  if (hasOwn(patch, 'sounds')) {
    if (!isPlainObject(patch.sounds)) return { ok: false, detail: 'sounds must be an object' };
    const sounds = {};
    for (const key of Object.keys(patch.sounds)) {
      if (!SCENARIOS.includes(key)) return { ok: false, detail: `unknown scenario: ${key}` };
      const checked = validateSound(patch.sounds[key], { customIds });
      if (!checked.ok) return { ok: false, detail: checked.detail };
      sounds[key] = checked.value;
      changed.push(`sounds.${key}`);
    }
    out.sounds = sounds;
  }

  if (hasOwn(patch, 'card')) {
    if (!isPlainObject(patch.card)) return { ok: false, detail: 'card must be an object' };
    const card = {};
    for (const key of Object.keys(patch.card)) {
      if (key !== 'ttlMs' && key !== 'approvalTtlMs' && key !== 'suppressWhenFocused' && key !== 'prewarm' && key !== 'theme' && key !== 'bootstrapDownload') {
        return { ok: false, detail: `unknown field: card.${key}` };
      }
      if (key === 'ttlMs') {
        if (typeof patch.card.ttlMs !== 'number' || !Number.isFinite(patch.card.ttlMs)) {
          return { ok: false, detail: 'card.ttlMs must be a number' };
        }
        card.ttlMs = clampTtl(patch.card.ttlMs);
      } else if (key === 'approvalTtlMs') {
        if (typeof patch.card.approvalTtlMs !== 'number' || !Number.isFinite(patch.card.approvalTtlMs)) {
          return { ok: false, detail: 'card.approvalTtlMs must be a number' };
        }
        card.approvalTtlMs = clampApprovalTtl(patch.card.approvalTtlMs);
      } else if (key === 'theme') {
        if (typeof patch.card.theme !== 'string' || !CARD_THEMES.includes(patch.card.theme)) {
          return { ok: false, detail: `card.theme must be one of ${CARD_THEMES.join('/')}` };
        }
        card.theme = patch.card.theme;
      } else {
        if (typeof patch.card[key] !== 'boolean') {
          return { ok: false, detail: `card.${key} must be a boolean` };
        }
        card[key] = patch.card[key];
      }
      changed.push(`card.${key}`);
    }
    out.card = card;
  }

  return { ok: true, patch: out, changed };
}

/**
 * Tolerant normalization for whatever is on disk. Bad fields revert to their
 * default and the reason is collected in `notes`; unknown fields are dropped.
 */
function normalize(raw, { customIds = [], hasCustoms = false } = {}) {
  const notes = [];
  const config = clone(DEFAULTS);

  if (!isPlainObject(raw)) {
    return { config, notes: ['config root must be a JSON object'] };
  }

  if (raw.schemaVersion !== SCHEMA_VERSION) notes.push(`schemaVersion ${String(raw.schemaVersion)} replaced with ${SCHEMA_VERSION}`);

  if (hasOwn(raw, 'enabled')) {
    if (!isPlainObject(raw.enabled)) notes.push('enabled is not an object; defaults kept');
    else {
      for (const key of ['flash', 'sound', 'card']) {
        if (!hasOwn(raw.enabled, key)) continue;
        if (typeof raw.enabled[key] === 'boolean') config.enabled[key] = raw.enabled[key];
        else notes.push(`enabled.${key} is not a boolean; default kept`);
      }
    }
  }

  if (hasOwn(raw, 'sounds')) {
    if (!isPlainObject(raw.sounds)) notes.push('sounds is not an object; defaults kept');
    else {
      for (const scenario of SCENARIOS) {
        const spec = raw.sounds[scenario];
        if (spec === undefined) continue;
        const checked = validateSound(spec, { customIds });
        if (checked.ok) {
          config.sounds[scenario] = checked.value;
        } else if (isPlainObject(spec) && spec.type === 'custom' && CUSTOM_ID_PATTERN.test(String(spec.id)) && hasCustoms) {
          // A custom sound may be removed while its config entry survives; keep
          // the reference and let playback fall back to MessageBeep.
          config.sounds[scenario] = { type: 'custom', id: spec.id };
          notes.push(`sounds.${scenario} points at a missing custom sound; playback will fall back`);
        } else {
          notes.push(`sounds.${scenario} invalid (${checked.detail}); default kept`);
        }
      }
    }
  }

  if (hasOwn(raw, 'card')) {
    if (!isPlainObject(raw.card)) notes.push('card is not an object; defaults kept');
    else {
      if (hasOwn(raw.card, 'ttlMs')) {
        if (typeof raw.card.ttlMs === 'number' && Number.isFinite(raw.card.ttlMs)) {
          const clamped = clampTtl(raw.card.ttlMs);
          if (clamped !== Math.trunc(raw.card.ttlMs)) notes.push(`card.ttlMs clamped to ${clamped}`);
          config.card.ttlMs = clamped;
        } else {
          notes.push('card.ttlMs is not a number; default kept');
        }
      }
      // 0.13.1: approval cards keep their own ttl (5 min default, 0 = never).
      if (hasOwn(raw.card, 'approvalTtlMs')) {
        if (typeof raw.card.approvalTtlMs === 'number' && Number.isFinite(raw.card.approvalTtlMs)) {
          const clamped = clampApprovalTtl(raw.card.approvalTtlMs);
          if (clamped !== Math.trunc(raw.card.approvalTtlMs)) notes.push(`card.approvalTtlMs clamped to ${clamped}`);
          config.card.approvalTtlMs = clamped;
        } else {
          notes.push('card.approvalTtlMs is not a number; default kept');
        }
      }
      if (hasOwn(raw.card, 'suppressWhenFocused')) {
        if (typeof raw.card.suppressWhenFocused === 'boolean') config.card.suppressWhenFocused = raw.card.suppressWhenFocused;
        else notes.push('card.suppressWhenFocused is not a boolean; default kept');
      }
      if (hasOwn(raw.card, 'prewarm')) {
        if (typeof raw.card.prewarm === 'boolean') config.card.prewarm = raw.card.prewarm;
        else notes.push('card.prewarm is not a boolean; default kept');
      }
      if (hasOwn(raw.card, 'bootstrapDownload')) {
        if (typeof raw.card.bootstrapDownload === 'boolean') config.card.bootstrapDownload = raw.card.bootstrapDownload;
        else notes.push('card.bootstrapDownload is not a boolean; default kept');
      }
      if (hasOwn(raw.card, 'theme')) {
        if (typeof raw.card.theme === 'string' && CARD_THEMES.includes(raw.card.theme)) config.card.theme = raw.card.theme;
        else notes.push(`card.theme is not one of ${CARD_THEMES.join('/')}; default kept`);
      }
    }
  }

  return { config, notes };
}

function stamp() {
  return new Date().toISOString().replace(/[:.]/gu, '-');
}

/**
 * Create the config store.
 *
 * `env`, `tmpdir` and `fsImpl` exist for the offline self-checks: they let the
 * probe chain, atomic writes and corrupt-file recovery run against a throwaway
 * directory instead of the real %APPDATA%.
 */
export function createConfigStore({ logger, env = process.env, tmpdir, fsImpl } = {}) {
  const fs = fsImpl ?? { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync };

  let current = clone(DEFAULTS);
  let loaded = false;
  let chosenPath = null;
  let chosenDir = null;
  let probe = [];
  let lastError = null;

  function warn(line) {
    try {
      if (typeof logger === 'function') logger(`[dsh-notice-helper] ${line}`);
    } catch {
      // logging must never break config handling
    }
  }

  function candidates() {
    const home = typeof env?.DSH_HOME === 'string' && env.DSH_HOME.length > 0 ? env.DSH_HOME : join(homedir(), '.dsh');
    const appdata = typeof env?.APPDATA === 'string' && env.APPDATA.length > 0 ? env.APPDATA : null;
    const tmp = typeof tmpdir === 'string' && tmpdir.length > 0 ? tmpdir : osTmpdir();
    return [
      { source: 'APPDATA', path: appdata === null ? null : join(appdata, 'dsh-notice-helper', 'config.json') },
      { source: 'DSH_HOME', path: join(home, 'dsh-notice-helper', 'config.json') },
      { source: 'tmpdir', path: join(tmp, 'dsh-notice-helper', 'config.json') },
    ];
  }

  /** Probe every candidate with a real write + delete; the first writable wins. */
  function probeCandidates() {
    probe = [];
    chosenPath = null;
    chosenDir = null;
    for (const candidate of candidates()) {
      if (candidate.path === null) {
        probe.push({ path: null, ok: false, error: 'APPDATA is not set' });
        continue;
      }
      const dir = dirname(candidate.path);
      try {
        fs.mkdirSync(dir, { recursive: true });
        const probeFile = join(dir, '.write-probe');
        fs.writeFileSync(probeFile, 'dsh-notice-helper write probe', 'utf8');
        try {
          fs.unlinkSync(probeFile);
        } catch {
          // the probe file is harmless; do not fail the candidate for it
        }
        probe.push({ path: candidate.path, ok: true, error: null });
        if (chosenPath === null) {
          chosenPath = candidate.path;
          chosenDir = dir;
        }
      } catch (err) {
        probe.push({ path: candidate.path, ok: false, error: errText(err) });
      }
    }
    return probe;
  }

  function backupBadFile(reason) {
    const bad = join(chosenDir, `config.bad-${stamp()}.json`);
    try {
      fs.renameSync(chosenPath, bad);
      lastError = `${reason}; backed up to ${bad}`;
    } catch (err) {
      lastError = `${reason}; backup failed: ${errText(err)}`;
    }
    warn(lastError);
  }

  function load() {
    if (!loaded) {
      probeCandidates();
      loaded = true;
    }
    if (chosenPath === null) {
      lastError = 'no writable config directory';
      return { ok: false, config: clone(current), error: lastError };
    }
    if (!fs.existsSync(chosenPath)) {
      current = clone(DEFAULTS);
      return { ok: true, config: clone(current), created: false };
    }

    let text;
    try {
      text = fs.readFileSync(chosenPath, 'utf8');
    } catch (err) {
      lastError = `cannot read config: ${errText(err)}`;
      return { ok: false, config: clone(current), error: lastError };
    }

    let raw;
    try {
      raw = JSON.parse(text);
    } catch (err) {
      backupBadFile(`invalid JSON: ${errText(err)}`);
      current = clone(DEFAULTS);
      return { ok: false, config: clone(current), error: lastError };
    }

    if (!isPlainObject(raw)) {
      backupBadFile('config root must be a JSON object');
      current = clone(DEFAULTS);
      return { ok: false, config: clone(current), error: lastError };
    }

    const customs = listCustom(chosenDir);
    const normalized = normalize(raw, { customIds: customs.map((item) => item.id), hasCustoms: customs.length > 0 });
    current = normalized.config;
    if (normalized.notes.length > 0) {
      lastError = normalized.notes.join('; ');
      warn(lastError);
    } else {
      lastError = null;
    }
    return { ok: true, config: clone(current) };
  }

  function writeAtomic(value) {
    const tmp = `${chosenPath}.tmp`;
    try {
      fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
      fs.renameSync(tmp, chosenPath);
      return { ok: true };
    } catch (err) {
      try {
        fs.unlinkSync(tmp);
      } catch {
        // nothing to clean up
      }
      return { ok: false, error: errText(err) };
    }
  }

  function update(patch) {
    const customs = chosenDir ? listCustom(chosenDir) : [];
    const checked = validate(patch, { customIds: customs.map((item) => item.id) });
    if (!checked.ok) return { ok: false, reason: 'invalid', detail: checked.detail };

    const next = clone(current);
    if (checked.patch.enabled) Object.assign(next.enabled, checked.patch.enabled);
    if (checked.patch.sounds) {
      for (const [scenario, spec] of Object.entries(checked.patch.sounds)) next.sounds[scenario] = spec;
    }
    if (checked.patch.card) Object.assign(next.card, checked.patch.card);
    next.schemaVersion = SCHEMA_VERSION;

    if (chosenPath === null) return { ok: false, reason: 'no-config-dir', error: lastError || 'no writable config directory' };
    const written = writeAtomic(next);
    if (!written.ok) {
      lastError = `cannot write config: ${written.error}`;
      warn(lastError);
      return { ok: false, reason: 'write-failed', error: written.error };
    }

    current = next;
    lastError = null;
    return { ok: true, config: clone(current), changed: checked.changed };
  }

  return {
    load,
    get: () => clone(current),
    update,
    get path() {
      return chosenPath;
    },
    get dir() {
      return chosenDir;
    },
    get probe() {
      return probe.map((entry) => ({ ...entry }));
    },
    get lastError() {
      return lastError;
    },
  };
}
