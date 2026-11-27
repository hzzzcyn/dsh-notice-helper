/**
 * dsh-notice-helper - sound catalog and custom-sound storage.
 *
 * Two kinds of sounds exist:
 *   - builtins: WAV files shipped by Windows under %SystemRoot%\Media, plus the
 *     file-less `system-beep` entry that maps to MessageBeep();
 *   - custom: user-uploaded WAV files stored as <configDir>\sounds\<uuid>.wav
 *     with metadata in <configDir>\sounds\index.json.
 *
 * Upload validation is deliberately strict: PlaySoundW only understands WAV, so
 * anything that is not a RIFF/WAVE file is rejected before it reaches disk. The
 * original file name is display-only and never becomes a path component.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

export const MAX_CUSTOM_BYTES = 2 * 1024 * 1024;
export const MIN_WAV_BYTES = 44;
export const MAX_NAME_CHARS = 80;
export const CUSTOM_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const BUILTIN_DEFS = Object.freeze([
  ['windows-notify', '系统通知', 'Windows Notify.wav'],
  ['windows-notify-generic', '通用通知', 'Windows Notify System Generic.wav'],
  ['windows-notify-calendar', '日历提醒', 'Windows Notify Calendar.wav'],
  ['windows-notify-email', '邮件提醒', 'Windows Notify Email.wav'],
  ['windows-notify-messaging', '消息提醒', 'Windows Notify Messaging.wav'],
  ['windows-balloon', '气泡提示', 'Windows Balloon.wav'],
  ['windows-exclamation', '感叹号', 'Windows Exclamation.wav'],
  ['windows-error', '错误', 'Windows Error.wav'],
  ['windows-ding', '叮', 'Windows Ding.wav'],
  ['windows-default', '系统默认', 'Windows Default.wav'],
  ['chimes', '风铃', 'chimes.wav'],
  ['tada', '完成', 'tada.wav'],
  ['notify', '轻提示', 'notify.wav'],
  ['windows-message-nudge', '轻推', 'Windows Message Nudge.wav'],
  ['system-beep', '系统蜂鸣', null],
]);

/** Media directory; never hard-code a drive letter (SystemRoot may be elsewhere). */
export function mediaDir(env = process.env) {
  const root = typeof env?.SystemRoot === 'string' && env.SystemRoot.length > 0
    ? env.SystemRoot
    : (typeof env?.windir === 'string' && env.windir.length > 0 ? env.windir : 'C:\\Windows');
  return join(root, 'Media');
}

function fileExists(file) {
  try {
    if (!existsSync(file)) return false;
    return statSync(file).isFile() && statSync(file).size > 0;
  } catch {
    return false;
  }
}

/**
 * The catalog. `onlyExisting` is what GET /config shows: a missing Windows WAV
 * must not be offered in the picker. Validation still accepts every id, because
 * an existing config may reference a file that disappeared; playback then falls
 * back to MessageBeep and reports `fallback`.
 */
export function listBuiltins({ env = process.env, onlyExisting = true } = {}) {
  const media = mediaDir(env);
  const out = [];
  for (const [id, label, name] of BUILTIN_DEFS) {
    const file = name === null ? null : join(media, name);
    const exists = file === null ? true : fileExists(file);
    if (onlyExisting && !exists) continue;
    out.push({ id, label, file, exists });
  }
  return out;
}

export function builtinIds({ env = process.env } = {}) {
  return listBuiltins({ env, onlyExisting: false }).map((entry) => entry.id);
}

export function isKnownBuiltin(id) {
  return typeof id === 'string' && BUILTIN_DEFS.some(([known]) => known === id);
}

/** Directory that holds custom WAVs + index.json, derived from the config dir. */
export function soundsDir(configDir) {
  return configDir === null || configDir === undefined ? null : join(configDir, 'sounds');
}

export function customFilePath(configDir, id) {
  const dir = soundsDir(configDir);
  if (!dir || !CUSTOM_ID_PATTERN.test(String(id ?? ''))) return null;
  return join(dir, `${id}.wav`);
}

/**
 * Resolve a `{type,id}` sound spec to something the presenter can play. Pure
 * path work; never throws. `kind: 'beep'` means MessageBeep, `'file'` means
 * PlaySoundW (check `exists` first).
 */
export function soundFilePath(spec, { configDir = null, env = process.env } = {}) {
  if (!spec || typeof spec !== 'object') return { ok: false, error: 'no-sound' };
  if (spec.type === 'builtin') {
    if (spec.id === 'system-beep') return { ok: true, kind: 'beep', id: spec.id, path: null, exists: true };
    const entry = listBuiltins({ env, onlyExisting: false }).find((item) => item.id === spec.id);
    if (!entry || entry.file === null) return { ok: false, error: `unknown builtin sound: ${String(spec.id)}` };
    return { ok: true, kind: 'file', id: entry.id, path: entry.file, exists: fileExists(entry.file) };
  }
  if (spec.type === 'custom') {
    const file = customFilePath(configDir, spec.id);
    if (!file) return { ok: false, error: `bad custom sound id: ${String(spec.id)}` };
    return { ok: true, kind: 'file', id: spec.id, path: file, exists: fileExists(file) };
  }
  return { ok: false, error: 'sound.type must be "builtin" or "custom"' };
}

// --- custom sound storage ---------------------------------------------------

/** Display-only name: strip path separators / control chars, cap at 80 chars. */
export function sanitizeName(name) {
  let text = typeof name === 'string' ? name : '';
  text = text.replace(/[\\/:*?"<>|]/gu, '_').replace(/[\u0000-\u001f\u007f]/gu, ' ').replace(/\s+/gu, ' ').trim();
  if (text.length === 0) text = 'sound.wav';
  return text.slice(0, MAX_NAME_CHARS);
}

/**
 * Validate WAV bytes. Order matters for a useful reason code: emptiness first
 * (a truncated upload is `empty`, not `too-small`), then the hard 2 MiB cap,
 * then the 44-byte minimum, then the header.
 */
export function checkWav(bytes) {
  if (!bytes || typeof bytes.length !== 'number' || bytes.length === 0) return { ok: false, reason: 'empty' };
  if (bytes.length > MAX_CUSTOM_BYTES) return { ok: false, reason: 'too-large' };
  if (bytes.length <= MIN_WAV_BYTES) return { ok: false, reason: 'too-small' };
  const riff = bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46; // RIFF
  const wave = bytes[8] === 0x57 && bytes[9] === 0x41 && bytes[10] === 0x56 && bytes[11] === 0x45; // WAVE
  if (!riff || !wave) return { ok: false, reason: 'not-wav' };
  return { ok: true, bytes: bytes.length };
}

function readIndex(dir) {
  const file = join(dir, 'index.json');
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    const items = Array.isArray(parsed?.items) ? parsed.items : [];
    return items.filter((item) => item && CUSTOM_ID_PATTERN.test(String(item.id ?? '')));
  } catch {
    return [];
  }
}

function writeIndex(dir, items) {
  const file = join(dir, 'index.json');
  const tmp = `${file}.tmp`;
  try {
    writeFileSync(tmp, `${JSON.stringify({ schemaVersion: 1, items }, null, 2)}\n`, 'utf8');
    renameSync(tmp, file);
    return { ok: true };
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {
      // nothing to clean up
    }
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export function listCustom(configDir) {
  const dir = soundsDir(configDir);
  if (!dir) return [];
  return readIndex(dir)
    .filter((item) => {
      const file = customFilePath(configDir, item.id);
      return file !== null && existsSync(file);
    })
    .map((item) => ({
      id: item.id,
      name: sanitizeName(item.name),
      bytes: Number.isFinite(item.bytes) ? item.bytes : 0,
      addedAt: Number.isFinite(item.addedAt) ? item.addedAt : null,
    }));
}

/**
 * Store one custom WAV. Bytes are validated before anything is written; the
 * uuid decides the path, so two uploads with the same display name coexist.
 */
export function addCustom({ configDir, name, bytes } = {}) {
  const dir = soundsDir(configDir);
  if (!dir) return { ok: false, reason: 'no-config-dir' };

  const checked = checkWav(bytes);
  if (!checked.ok) return checked;

  const id = randomUUID();
  const file = customFilePath(configDir, id);
  if (!file) return { ok: false, reason: 'empty' };
  const displayName = sanitizeName(name);
  const entry = { id, name: displayName, bytes: bytes.length, addedAt: Date.now() };

  try {
    mkdirSync(dir, { recursive: true });
    const tmp = `${file}.tmp`;
    writeFileSync(tmp, bytes);
    renameSync(tmp, file);
  } catch (err) {
    return { ok: false, reason: 'write-failed', error: err instanceof Error ? err.message : String(err) };
  }

  const items = readIndex(dir).concat(entry);
  const written = writeIndex(dir, items);
  if (!written.ok) {
    try {
      unlinkSync(file);
    } catch {
      // best effort rollback
    }
    return { ok: false, reason: 'write-failed', error: written.error };
  }

  return { ok: true, sound: { id, name: displayName, bytes: entry.bytes, addedAt: entry.addedAt } };
}

export function removeCustom(configDir, id) {
  const dir = soundsDir(configDir);
  if (!dir || !CUSTOM_ID_PATTERN.test(String(id ?? ''))) return { ok: false, reason: 'not-found' };
  const items = readIndex(dir);
  const entry = items.find((item) => item.id === id);
  const file = customFilePath(configDir, id);
  if (!entry && !(file && existsSync(file))) return { ok: false, reason: 'not-found' };

  try {
    if (file) unlinkSync(file);
  } catch (err) {
    if (err?.code !== 'ENOENT') return { ok: false, reason: 'delete-failed', error: err instanceof Error ? err.message : String(err) };
  }

  const written = writeIndex(dir, items.filter((item) => item.id !== id));
  if (!written.ok) return { ok: false, reason: 'write-failed', error: written.error };

  return {
    ok: true,
    removed: {
      id,
      name: sanitizeName(entry?.name),
      bytes: Number.isFinite(entry?.bytes) ? entry.bytes : 0,
      addedAt: Number.isFinite(entry?.addedAt) ? entry.addedAt : null,
    },
  };
}
