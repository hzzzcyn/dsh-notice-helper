// Offline checks for lib/config.js + lib/sounds.js (0.4.0).
// Everything runs against throwaway directories: the real %APPDATA% is never touched.
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

import {
  CARD_THEMES,
  DEFAULTS,
  SCENARIOS,
  clampTtl,
  createConfigStore,
  scenarioForKind,
  validate,
} from '../../packages/dsh-notice-helper/lib/config.js';
import {
  MAX_CUSTOM_BYTES,
  addCustom,
  checkWav,
  listBuiltins,
  listCustom,
  removeCustom,
} from '../../packages/dsh-notice-helper/lib/sounds.js';

const LOG_PATH = fileURLToPath(new URL('./config-sim.log', import.meta.url));
const ROOT = mkdtempSync(join(os.tmpdir(), 'dsh-notice-helper-config-sim-'));
const DSH_HOME = join(ROOT, 'dsh-home');

const results = [];
function check(name, condition, detail) {
  results.push({ name, ok: Boolean(condition), detail });
}

function tempDir(label) {
  const dir = join(ROOT, label);
  mkdirSync(dir, { recursive: true });
  return dir;
}

function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8'));
}

function wavFixture(bytes = 64) {
  const buffer = Buffer.alloc(bytes);
  buffer.write('RIFF', 0, 'ascii');
  buffer.writeUInt32LE(Math.max(bytes - 8, 0), 4);
  buffer.write('WAVE', 8, 'ascii');
  buffer.write('fmt ', 12, 'ascii');
  return buffer;
}

const DEFAULTS_JSON = JSON.stringify(DEFAULTS);

// --- 1. defaults ------------------------------------------------------------
{
  const appdata = tempDir('defaults-appdata');
  const store = createConfigStore({ env: { APPDATA: appdata, DSH_HOME }, tmpdir: tempDir('defaults-tmp') });
  const loaded = store.load();
  check('1 load returns ok + defaults', loaded.ok === true && JSON.stringify(store.get()) === DEFAULTS_JSON, JSON.stringify(store.get()));
  check(
    '1 schema has exactly the four top-level keys',
    JSON.stringify(Object.keys(store.get()).sort()) === JSON.stringify(['card', 'enabled', 'schemaVersion', 'sounds']),
    JSON.stringify(Object.keys(store.get())),
  );
  check('1 SCENARIOS contract', JSON.stringify(SCENARIOS) === '["approval","question","error","success"]', JSON.stringify(SCENARIOS));
  check('1 path lives under APPDATA', store.path === join(appdata, 'dsh-notice-helper', 'config.json'), String(store.path));
  check('1 probe records all three candidates', store.probe.length === 3 && store.probe[0].ok === true, JSON.stringify(store.probe));
  check('1 no config file written by load', existsSync(store.path) === false, String(store.path));
}

// --- 2. partial patch merge -------------------------------------------------
{
  const appdata = tempDir('patch-appdata');
  const store = createConfigStore({ env: { APPDATA: appdata, DSH_HOME }, tmpdir: tempDir('patch-tmp') });
  store.load();
  const updated = store.update({ enabled: { sound: false } });
  const config = store.get();
  check('2 partial patch ok + changed', updated.ok === true && JSON.stringify(updated.changed) === '["enabled.sound"]', JSON.stringify(updated));
  check(
    '2 only enabled.sound changed',
    config.enabled.sound === false && config.enabled.flash === true && config.enabled.card === true && config.card.ttlMs === 8000 && config.sounds.approval.id === 'windows-notify',
    JSON.stringify(config),
  );
  const card = store.update({ card: { suppressWhenFocused: false } });
  check('2 nested card patch keeps ttlMs', card.ok === true && store.get().card.suppressWhenFocused === false && store.get().card.ttlMs === 8000, JSON.stringify(store.get().card));
  check('2 patch persisted to disk', JSON.stringify(readJson(store.path)) === JSON.stringify(store.get()), readFileSync(store.path, 'utf8'));
}

// --- 3. invalid input -------------------------------------------------------
{
  const cases = [
    [{ card: { ttlMs: 'abc' } }, 'ttlMs string'],
    [{ enabled: { flash: 'yes' } }, 'enabled non-boolean'],
    [{ sounds: { bogus: { type: 'builtin', id: 'windows-ding' } } }, 'unknown scenario'],
    [{ sounds: { approval: { type: 'builtin', id: 'no-such-sound' } } }, 'unknown builtin'],
    [{ sounds: { approval: { type: 'custom', id: 'no-such-custom' } } }, 'unknown custom'],
    [{ extra: 1 }, 'unknown top-level'],
    [{ card: { ttlMs: Number.NaN } }, 'NaN ttl'],
    [null, 'null patch'],
  ];
  for (const [patch, label] of cases) {
    const checked = validate(patch, { customIds: [] });
    check(`3 validate rejects ${label}`, checked.ok === false && typeof checked.detail === 'string', JSON.stringify(checked));
  }
  const store = createConfigStore({ env: { APPDATA: tempDir('invalid-appdata'), DSH_HOME }, tmpdir: tempDir('invalid-tmp') });
  store.load();
  const before = JSON.stringify(store.get());
  const rejected = store.update({ enabled: { flash: 'yes' } });
  check('3 store.update rejects without touching config', rejected.ok === false && rejected.reason === 'invalid' && JSON.stringify(store.get()) === before, JSON.stringify(rejected));
}

// --- 4. ttlMs clamping ------------------------------------------------------
{
  check('4 clamp low', clampTtl(1000) === 3000, String(clampTtl(1000)));
  // 0.13.1: the ceiling follows the settings page (3 - 1800 s).
  check('4 clamp high', clampTtl(99999) === 99999, String(clampTtl(99999)));
  check('4 clamp ceiling', clampTtl(9_999_999) === 1_800_000, String(clampTtl(9_999_999)));
  // 0.13.1: 0 is a deliberate "never auto-hide", kept as-is.
  check('4 clamp keeps zero', clampTtl(0) === 0, String(clampTtl(0)));
  check('4 clamp keeps in-range', clampTtl(8000) === 8000 && clampTtl(3000) === 3000 && clampTtl(30000) === 30000, `${clampTtl(8000)} ${clampTtl(3000)} ${clampTtl(30000)}`);
  check('4 clamp truncates fractions', clampTtl(6000.9) === 6000, String(clampTtl(6000.9)));
  const low = validate({ card: { ttlMs: 1000 } });
  const high = validate({ card: { ttlMs: 9_999_999 } });
  check('4 validate clamps the patch', low.ok === true && low.patch.card.ttlMs === 3000 && high.ok === true && high.patch.card.ttlMs === 1_800_000, JSON.stringify({ low: low.patch, high: high.patch }));
  // 0.13.1: the approval card keeps its own, much longer ttl (5 s - 60 min,
  // default 5 min, 0 = never).
  const approval = validate({ card: { approvalTtlMs: 300_000 } });
  const approvalLow = validate({ card: { approvalTtlMs: 1000 } });
  const approvalHigh = validate({ card: { approvalTtlMs: 99_999_999 } });
  const approvalZero = validate({ card: { approvalTtlMs: 0 } });
  const approvalBad = validate({ card: { approvalTtlMs: 'soon' } });
  check('4 validate accepts approvalTtlMs', approval.ok === true && approval.patch.card.approvalTtlMs === 300_000, JSON.stringify(approval.patch));
  check('4 validate clamps approvalTtlMs low', approvalLow.ok === true && approvalLow.patch.card.approvalTtlMs === 5000, JSON.stringify(approvalLow.patch));
  check('4 validate clamps approvalTtlMs high', approvalHigh.ok === true && approvalHigh.patch.card.approvalTtlMs === 3_600_000, JSON.stringify(approvalHigh.patch));
  check('4 validate keeps approvalTtlMs zero', approvalZero.ok === true && approvalZero.patch.card.approvalTtlMs === 0, JSON.stringify(approvalZero.patch));
  check('4 validate rejects non-numeric approvalTtlMs', approvalBad.ok === false, JSON.stringify(approvalBad));
  // normalize: an old config file without the field gets the 5-min default.
  const legacyAppdata = tempDir('approval-default');
  const legacy = createConfigStore({ env: { APPDATA: legacyAppdata, DSH_HOME }, tmpdir: tempDir('approval-tmp') });
  legacy.load();
  check('4 normalize defaults approvalTtlMs', legacy.get().card.approvalTtlMs === 300_000, JSON.stringify(legacy.get().card));
}

// --- 5. corrupt JSON -> backup + defaults -----------------------------------
{
  const appdata = tempDir('corrupt-appdata');
  const store = createConfigStore({ env: { APPDATA: appdata, DSH_HOME }, tmpdir: tempDir('corrupt-tmp') });
  store.load();
  mkdirSync(join(appdata, 'dsh-notice-helper'), { recursive: true });
  writeFileSync(store.path, '{ this is not json', 'utf8');

  const second = createConfigStore({ env: { APPDATA: appdata, DSH_HOME }, tmpdir: tempDir('corrupt-tmp2') });
  const loaded = second.load();
  check('5 corrupt file does not throw', loaded.ok === false && typeof second.lastError === 'string' && second.lastError.includes('invalid JSON'), JSON.stringify({ ok: loaded.ok, error: second.lastError }));
  check('5 corrupt file falls back to defaults', JSON.stringify(second.get()) === DEFAULTS_JSON, JSON.stringify(second.get()));
  const backups = readdirSync(join(appdata, 'dsh-notice-helper')).filter((name) => name.startsWith('config.bad-') && name.endsWith('.json'));
  check('5 corrupt file renamed to config.bad-*.json', backups.length === 1, JSON.stringify(backups));
  check('5 original path is free again', existsSync(second.path) === false, String(second.path));
}

{
  // A non-object root (array) is corrupt too.
  const appdata = tempDir('array-appdata');
  const store = createConfigStore({ env: { APPDATA: appdata, DSH_HOME }, tmpdir: tempDir('array-tmp') });
  store.load();
  mkdirSync(join(appdata, 'dsh-notice-helper'), { recursive: true });
  writeFileSync(store.path, '[1,2,3]', 'utf8');
  const second = createConfigStore({ env: { APPDATA: appdata, DSH_HOME }, tmpdir: tempDir('array-tmp2') });
  const loaded = second.load();
  const backups = readdirSync(join(appdata, 'dsh-notice-helper')).filter((name) => name.startsWith('config.bad-'));
  check('5 array root backed up + defaults', loaded.ok === false && backups.length === 1 && JSON.stringify(second.get()) === DEFAULTS_JSON, JSON.stringify({ ok: loaded.ok, backups, error: second.lastError }));
}

// --- 6. atomic write --------------------------------------------------------
{
  const appdata = tempDir('atomic-appdata');
  const calls = [];
  const fsImpl = {
    existsSync,
    mkdirSync,
    readFileSync,
    renameSync(from, to) {
      calls.push({ op: 'rename', from, to });
      return renameSync(from, to);
    },
    unlinkSync,
    writeFileSync(path, data, encoding) {
      calls.push({ op: 'write', path, bytes: Buffer.byteLength(String(data)) });
      return writeFileSync(path, data, encoding);
    },
  };
  const store = createConfigStore({ env: { APPDATA: appdata, DSH_HOME }, tmpdir: tempDir('atomic-tmp'), fsImpl });
  store.load();
  const updated = store.update({ enabled: { flash: false } });
  const writes = calls.filter((call) => call.op === 'write' && call.path === `${store.path}.tmp`);
  const renames = calls.filter((call) => call.op === 'rename');
  check('6 update writes config.json.tmp first', updated.ok === true && writes.length === 1, JSON.stringify(calls));
  check('6 tmp renamed onto the final path', renames.length === 1 && renames[0].from === `${store.path}.tmp` && renames[0].to === store.path, JSON.stringify(renames));
  check('6 no tmp file left behind', existsSync(`${store.path}.tmp`) === false, String(existsSync(`${store.path}.tmp`)));
  check('6 final file parses and holds the patch', readJson(store.path).enabled.flash === false, readFileSync(store.path, 'utf8'));
}

// --- 7. WAV validation ------------------------------------------------------
{
  const good = checkWav(wavFixture(64));
  check('7 valid RIFF/WAVE accepted', good.ok === true && good.bytes === 64, JSON.stringify(good));

  const wrongMagic = wavFixture(64);
  wrongMagic.write('AVI ', 8, 'ascii');
  check('7 RIFF but not WAVE rejected', checkWav(wrongMagic).ok === false && checkWav(wrongMagic).reason === 'not-wav', JSON.stringify(checkWav(wrongMagic)));

  const tooLarge = wavFixture(MAX_CUSTOM_BYTES + 1);
  check('7 > 2 MiB rejected', checkWav(tooLarge).ok === false && checkWav(tooLarge).reason === 'too-large', JSON.stringify(checkWav(tooLarge)));

  check('7 empty rejected', checkWav(Buffer.alloc(0)).reason === 'empty', JSON.stringify(checkWav(Buffer.alloc(0))));
  check('7 <= 44 bytes rejected', checkWav(wavFixture(44)).reason === 'too-small' && checkWav(Buffer.from('hello')).reason === 'too-small', JSON.stringify(checkWav(Buffer.from('hello'))));
  check('7 non-buffer rejected', checkWav('not bytes').ok === false, JSON.stringify(checkWav('not bytes')));
}

// --- 8. custom sounds add/list/remove --------------------------------------
{
  const configDir = tempDir('custom-config');
  const added = addCustom({ configDir, name: '..\\evil/name.wav', bytes: wavFixture(128) });
  check('8 addCustom ok + uuid id', added.ok === true && /^[0-9a-f-]{36}$/u.test(added.sound.id), JSON.stringify(added));
  check('8 name sanitized for display', !/[\\/:*?"<>|]/u.test(added.sound.name), added.sound.name);
  check('8 file stored as <uuid>.wav', existsSync(join(configDir, 'sounds', `${added.sound.id}.wav`)) === true, added.sound.id);

  const listed = listCustom(configDir);
  check('8 listCustom reports name + bytes', listed.length === 1 && listed[0].id === added.sound.id && listed[0].bytes === 128 && typeof listed[0].addedAt === 'number', JSON.stringify(listed));

  const rejected = addCustom({ configDir, name: 'bad.wav', bytes: Buffer.alloc(64) });
  check('8 addCustom rejects non-WAV', rejected.ok === false && rejected.reason === 'not-wav', JSON.stringify(rejected));
  const tiny = addCustom({ configDir, name: 'tiny.wav', bytes: Buffer.from('nope') });
  check('8 addCustom rejects undersized input', tiny.ok === false && tiny.reason === 'too-small', JSON.stringify(tiny));

  // A stored reference passes validation while the sound exists...
  const bound = validate({ sounds: { approval: { type: 'custom', id: added.sound.id } } }, { customIds: listed.map((item) => item.id) });
  check('8 validate accepts an existing custom id', bound.ok === true, JSON.stringify(bound));

  // ...and stops being valid once it is removed, so the route resets that slot.
  const removed = removeCustom(configDir, added.sound.id);
  check('8 removeCustom ok', removed.ok === true && removed.removed.id === added.sound.id && existsSync(join(configDir, 'sounds', `${added.sound.id}.wav`)) === false, JSON.stringify(removed));
  const after = validate({ sounds: { approval: { type: 'custom', id: added.sound.id } } }, { customIds: listCustom(configDir).map((item) => item.id) });
  check('8 removed id no longer validates', after.ok === false, JSON.stringify(after));
  check('8 default fallback stays a builtin', DEFAULTS.sounds.approval.type === 'builtin' && DEFAULTS.sounds.approval.id === 'windows-notify', JSON.stringify(DEFAULTS.sounds.approval));
  check('8 removeCustom unknown -> not-found', removeCustom(configDir, added.sound.id).reason === 'not-found', JSON.stringify(removeCustom(configDir, added.sound.id)));
}

// --- 9. scenario mapping ----------------------------------------------------
{
  check('9 approval -> approval', scenarioForKind('approval') === 'approval', scenarioForKind('approval'));
  check('9 question -> question', scenarioForKind('question') === 'question', scenarioForKind('question'));
  check('9 plan-review -> question', scenarioForKind('plan-review') === 'question', scenarioForKind('plan-review'));
  check('9 other/unknown -> error', scenarioForKind('other') === 'error' && scenarioForKind('weird') === 'error' && scenarioForKind(undefined) === 'error', `${scenarioForKind('other')} ${scenarioForKind('weird')} ${scenarioForKind(undefined)}`);
  // 0.10.0: main-task success has its own slot (default = old approval sound);
  // failed still reuses error; the attention mappings stay unchanged.
  check('9 complete -> own success slot', scenarioForKind('complete') === 'success', scenarioForKind('complete'));
  check('9 failed -> existing error slot', scenarioForKind('failed') === 'error', scenarioForKind('failed'));
  check(
    '9 success scenario exists; no complete/failed key',
    SCENARIOS.length === 4 && SCENARIOS.includes('success') && !SCENARIOS.includes('complete') && !SCENARIOS.includes('failed'),
    JSON.stringify(SCENARIOS),
  );
  check(
    '9 sound ids stay windows-notify / windows-exclamation + success',
    DEFAULTS.sounds.approval.id === 'windows-notify' && DEFAULTS.sounds.error.id === 'windows-exclamation' && DEFAULTS.sounds.success.id === 'windows-notify',
    JSON.stringify(DEFAULTS.sounds),
  );
  check(
    '9 success default equals 0.9.0 complete sound (approval)',
    DEFAULTS.sounds.success.type === DEFAULTS.sounds.approval.type && DEFAULTS.sounds.success.id === DEFAULTS.sounds.approval.id,
    JSON.stringify({ success: DEFAULTS.sounds.success, approval: DEFAULTS.sounds.approval }),
  );
  const builtins = listBuiltins({ onlyExisting: false });
  check('9 builtin catalog has 15 entries with labels', builtins.length === 15 && builtins.every((item) => typeof item.label === 'string' && item.label.length > 0), JSON.stringify(builtins.map((item) => item.id)));
  check('9 system-beep has no file', builtins.find((item) => item.id === 'system-beep')?.file === null, JSON.stringify(builtins.find((item) => item.id === 'system-beep')));
}

// --- 10. probe chain --------------------------------------------------------
{
  const blockedParent = join(ROOT, 'blocked');
  writeFileSync(blockedParent, 'a file where a directory should be', 'utf8');
  const dshHome = tempDir('probe-dsh-home');
  const tmp = tempDir('probe-tmp');
  const store = createConfigStore({
    env: { APPDATA: blockedParent, DSH_HOME: dshHome },
    tmpdir: tmp,
  });
  const loaded = store.load();
  check('10 first candidate unwritable falls to the second', loaded.ok === true && store.path === join(dshHome, 'dsh-notice-helper', 'config.json'), String(store.path));
  check('10 probe[0] records the failure', store.probe[0].ok === false && typeof store.probe[0].error === 'string' && store.probe[0].error.length > 0, JSON.stringify(store.probe[0]));
  check('10 probe[1] records the winner', store.probe[1].ok === true && store.probe[1].path === store.path, JSON.stringify(store.probe[1]));
  check('10 probe[2] still probed', store.probe.length === 3 && typeof store.probe[2].ok === 'boolean', JSON.stringify(store.probe[2]));
  const updated = store.update({ enabled: { card: false } });
  check('10 update goes to the chosen directory', updated.ok === true && readJson(store.path).enabled.card === false, readFileSync(store.path, 'utf8'));
}

// --- 11. card.prewarm -------------------------------------------------------
{
  const defaults = createConfigStore({ env: { APPDATA: tempDir('prewarm-appdata'), DSH_HOME }, tmpdir: tempDir('prewarm-tmp') });
  defaults.load();
  check('11 prewarm defaults to true', defaults.get().card.prewarm === true, JSON.stringify(defaults.get().card));

  const accepted = validate({ card: { prewarm: true } });
  check(
    '11 validate accepts card.prewarm',
    accepted.ok === true && accepted.patch.card.prewarm === true && JSON.stringify(accepted.changed) === '["card.prewarm"]',
    JSON.stringify(accepted),
  );
  const rejected = validate({ card: { prewarm: 'yes' } });
  check('11 validate rejects a non-boolean card.prewarm', rejected.ok === false && rejected.detail.includes('card.prewarm'), JSON.stringify(rejected));

  const store = createConfigStore({ env: { APPDATA: tempDir('prewarm-update-appdata'), DSH_HOME }, tmpdir: tempDir('prewarm-update-tmp') });
  store.load();
  const off = store.update({ card: { prewarm: false } });
  check(
    '11 update stores prewarm:false without touching the neighbours',
    off.ok === true && store.get().card.prewarm === false && store.get().card.ttlMs === 8000 && store.get().card.suppressWhenFocused === true,
    JSON.stringify(store.get().card),
  );
  check('11 prewarm change is reported in changed', JSON.stringify(off.changed) === '["card.prewarm"]', JSON.stringify(off.changed));

  // A config written before 0.8.0 has no prewarm key: it must read as "on".
  const seed = (label, body) => {
    const appdata = tempDir(label);
    const dir = join(appdata, 'dsh-notice-helper');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'config.json'), JSON.stringify(body), 'utf8');
    const legacy = createConfigStore({ env: { APPDATA: appdata, DSH_HOME }, tmpdir: tempDir(`${label}-tmp`) });
    legacy.load();
    return legacy;
  };

  const legacy = seed('prewarm-legacy', {
    schemaVersion: 1,
    enabled: { flash: true, sound: true, card: true },
    card: { ttlMs: 6000, suppressWhenFocused: false },
  });
  check(
    '11 a pre-0.8.0 config reads prewarm as true',
    legacy.get().card.prewarm === true && legacy.get().card.ttlMs === 6000 && legacy.get().card.suppressWhenFocused === false,
    JSON.stringify(legacy.get().card),
  );

  const junk = seed('prewarm-junk', { card: { prewarm: 'off' } });
  check('11 a junk prewarm value falls back to true', junk.get().card.prewarm === true, JSON.stringify(junk.get().card));
}

// --- 12. card.theme (0.8.3) --------------------------------------------------
{
  check('12 theme whitelist is exactly follow/dark/light', JSON.stringify(CARD_THEMES) === '["follow","dark","light"]', JSON.stringify(CARD_THEMES));

  const defaults = createConfigStore({ env: { APPDATA: tempDir('theme-appdata'), DSH_HOME }, tmpdir: tempDir('theme-tmp') });
  defaults.load();
  check('12 theme defaults to follow', defaults.get().card.theme === 'follow', JSON.stringify(defaults.get().card));

  for (const value of ['follow', 'dark', 'light']) {
    const accepted = validate({ card: { theme: value } });
    check(`12 validate accepts card.theme:${value}`, accepted.ok === true && accepted.patch.card.theme === value && JSON.stringify(accepted.changed) === '["card.theme"]', JSON.stringify(accepted));
  }
  for (const bad of ['system', 'DARK', '', 42, null]) {
    const rejected = validate({ card: { theme: bad } });
    check(`12 validate rejects card.theme:${JSON.stringify(bad)}`, rejected.ok === false && typeof rejected.detail === 'string' && rejected.detail.includes('card.theme'), JSON.stringify(rejected));
  }

  const store = createConfigStore({ env: { APPDATA: tempDir('theme-update-appdata'), DSH_HOME }, tmpdir: tempDir('theme-update-tmp') });
  store.load();
  const dark = store.update({ card: { theme: 'dark' } });
  check('12 update stores theme:dark without touching neighbours', dark.ok === true && store.get().card.theme === 'dark' && store.get().card.ttlMs === 8000 && store.get().card.prewarm === true, JSON.stringify(store.get().card));
  check('12 theme change is reported in changed', JSON.stringify(dark.changed) === '["card.theme"]', JSON.stringify(dark.changed));

  const seed = (label, body) => {
    const appdata = tempDir(label);
    const dir = join(appdata, 'dsh-notice-helper');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'config.json'), JSON.stringify(body), 'utf8');
    const legacy = createConfigStore({ env: { APPDATA: appdata, DSH_HOME }, tmpdir: tempDir(`${label}-tmp`) });
    legacy.load();
    return legacy;
  };
  const old = seed('theme-legacy', {
    schemaVersion: 1,
    enabled: { flash: true, sound: true, card: true },
    card: { ttlMs: 6000, suppressWhenFocused: false, prewarm: false },
  });
  check('12 a pre-0.8.3 config reads theme as follow', old.get().card.theme === 'follow', JSON.stringify(old.get().card));
  const junk = seed('theme-junk', { card: { theme: 'purple' } });
  check('12 a junk theme value falls back to follow', junk.get().card.theme === 'follow', JSON.stringify(junk.get().card));
}

// --- 13. 0.10.0 success slot is backfilled into pre-0.10.0 config ------------
{
  const seed = (label, body) => {
    const appdata = tempDir(label);
    const dir = join(appdata, 'dsh-notice-helper');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'config.json'), JSON.stringify(body), 'utf8');
    const store = createConfigStore({ env: { APPDATA: appdata, DSH_HOME }, tmpdir: tempDir(`${label}-tmp`) });
    store.load();
    return store;
  };

  // A real 0.9.0 config.json has approval/question/error but no success key.
  const old = seed('success-legacy', {
    schemaVersion: 1,
    enabled: { flash: true, sound: true, card: true },
    sounds: {
      approval: { type: 'builtin', id: 'windows-ding' },
      question: { type: 'builtin', id: 'windows-notify-generic' },
      error: { type: 'builtin', id: 'system-beep' },
    },
    card: { ttlMs: 6000, suppressWhenFocused: false, prewarm: false, theme: 'dark' },
  });
  const cfg = old.get();
  check(
    '13 pre-0.10.0 config gains success default without error',
    cfg.sounds.success?.type === 'builtin' && cfg.sounds.success?.id === 'windows-notify',
    JSON.stringify(cfg.sounds),
  );
  check(
    '13 success backfill keeps every user sound untouched',
    cfg.sounds.approval.id === 'windows-ding' && cfg.sounds.question.id === 'windows-notify-generic' && cfg.sounds.error.id === 'system-beep',
    JSON.stringify(cfg.sounds),
  );
  check(
    '13 success backfill keeps all other settings',
    cfg.card.ttlMs === 6000 && cfg.card.suppressWhenFocused === false && cfg.card.prewarm === false && cfg.card.theme === 'dark' && cfg.enabled.sound === true,
    JSON.stringify(cfg),
  );
  check(
    '13 validate accepts a success sound patch',
    validate({ sounds: { success: { type: 'builtin', id: 'windows-ding' } } }, { customIds: [] }).ok === true,
    JSON.stringify(validate({ sounds: { success: { type: 'builtin', id: 'windows-ding' } } }, { customIds: [] })),
  );
  check(
    '13 validate rejects an invalid success sound',
    validate({ sounds: { success: { type: 'builtin', id: 'no-such' } } }, { customIds: [] }).ok === false,
    JSON.stringify(validate({ sounds: { success: { type: 'builtin', id: 'no-such' } } }, { customIds: [] })),
  );
}

// --- report -----------------------------------------------------------------
const failed = results.filter((entry) => !entry.ok);
const lines = results.map((entry) => `${entry.ok ? 'PASS' : 'FAIL'}  ${entry.name}  [${entry.detail}]`);
const summary = `${results.length - failed.length}/${results.length} checks passed`;
for (const line of lines) console.log(line);
console.log(`\n${summary}`);
writeFileSync(LOG_PATH, [...lines, '', summary, ''].join('\n'), 'utf8');
console.log(`log: ${LOG_PATH}`);

try {
  rmSync(ROOT, { recursive: true, force: true });
} catch {
  // best effort
}

process.exit(failed.length === 0 ? 0 : 1);
