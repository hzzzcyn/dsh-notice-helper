// Offline check of the 0.6.0 settings page (pure half).
//
// The page half is a classic script (see `client-loader-sim.mjs`), so it is
// loaded exactly like the DSH host does: fake `window.__ModuleLoader__`, then
// `runInThisContext` on the REAL `lib/client.js`. Nothing here renders React —
// the sandbox cannot render a page, so only the testable surface is covered:
//
//   1. `buildPatch` sends just the fields that moved (and `{}` when nothing did);
//   1b. the 0.6.0 grouping model: `groupPlan` renders a group's detail block
//      exactly when its own switch is on (all eight combinations checked), the
//      three switches and the new `suppressWhenFocused` toggle go through
//      `buildPatch` as single-field patches, and the render half really branches
//      on that plan;
//   2. `clampTtlInput` clamps to [3000, 30000], floors to 500, defaults to 8000;
//   3. `soundOptions` drops missing builtins, adds "我的音频" only when non-empty;
//   4. `uploadErrorMessage` has five distinct Chinese sentences;
//   5. `formatBytes` renders B / KB / MB the way the list shows it;
//   6. `exports.inject` declares sessions, uiSession AND slots;
//   7. loading the file and running `apply()` never throws, with or without
//      `ctx.slots`, and `settings.section` is registered when slots + react
//      are present (generator yields the registration);
//   8. every inline colour is a `--dsw-alias-*` / `--dsw-static-*` design token
//      with no single-theme fallback, so the panel follows the DSH theme.
//
// Usage: node docs/evidence/settings-sim.mjs   (log -> settings-sim.log)
import { readFileSync, writeFileSync } from 'node:fs';
import { runInThisContext } from 'node:vm';
import { fileURLToPath } from 'node:url';

const CLIENT_PATH = fileURLToPath(
  new URL('../../packages/dsh-notice-helper/lib/client.js', import.meta.url),
);
const LOG_PATH = fileURLToPath(new URL('./settings-sim.log', import.meta.url));

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail: String(detail) });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  [${detail}]` : ''}`);
}

const clone = (value) => JSON.parse(JSON.stringify(value));
const hasChinese = (text) => typeof text === 'string' && /[\u4e00-\u9fa5]/.test(text);

// The plugin logs through console.warn; collect instead of printing.
const realFetch = globalThis.fetch;
const realWarn = console.warn;
const warnings = [];
console.warn = (...args) => {
  warnings.push(args.map((a) => (a instanceof Error ? `${a.name}: ${a.message}` : String(a))).join(' '));
};

const source = readFileSync(CLIENT_PATH, 'utf8');

// --- 0. classic script, factory ABI, __test surface ------------------------
let captured = null;
let loadCalls = 0;
globalThis.window = {
  __ModuleLoader__: {
    load: (cfg) => {
      loadCalls += 1;
      captured = cfg;
    },
  },
};

let runError = null;
try {
  runInThisContext(source, { filename: CLIENT_PATH });
} catch (err) {
  runError = err;
}
check(
  'lib/client.js loads as a classic script (no ESM syntax)',
  runError === null,
  runError ? `${runError.name}: ${runError.message}` : 'no SyntaxError',
);
check('__ModuleLoader__.load called exactly once', loadCalls === 1, `calls=${loadCalls}`);
check('loader id is dsh-notice-helper', captured?.id === 'dsh-notice-helper', String(captured?.id));

const factoryRequires = [];
let mod = null;
let factoryError = null;
try {
  mod = captured.factory((name) => {
    factoryRequires.push(name);
    return {};
  });
} catch (err) {
  factoryError = err;
}
check('factory runs without throwing', factoryError === null && mod !== null && typeof mod === 'object',
  factoryError ? `${factoryError.name}: ${factoryError.message}` : typeof mod);
check(
  'factory does not require() anything at load time',
  factoryRequires.length === 0,
  JSON.stringify(factoryRequires),
);

const test = mod && mod.__test;
check('exports.__test exists', Boolean(test) && typeof test === 'object', typeof test);
for (const name of ['buildPatch', 'clampTtlInput', 'soundOptions', 'uploadErrorMessage', 'formatBytes']) {
  check(`exports.__test.${name} is a function`, typeof test?.[name] === 'function', typeof test?.[name]);
}
for (const name of ['cardThemeValue', 'setCardTheme']) {
  check(`exports.__test.${name} is a function (0.8.3)`, typeof test?.[name] === 'function', typeof test?.[name]);
}

// --- 1. buildPatch ---------------------------------------------------------
const base = {
  schemaVersion: 1,
  enabled: { flash: true, sound: true, card: true },
  sounds: {
    approval: { type: 'builtin', id: 'windows-notify' },
    question: { type: 'builtin', id: 'windows-notify-generic' },
    error: { type: 'builtin', id: 'windows-exclamation' },
  },
  card: { ttlMs: 8000, suppressWhenFocused: true },
};

const identical = clone(base);
check(
  'buildPatch: identical configs -> {}',
  JSON.stringify(test.buildPatch(identical, base)) === '{}',
  JSON.stringify(test.buildPatch(identical, base)),
);

const flashOff = clone(base);
flashOff.enabled.flash = false;
check(
  'buildPatch: one switch flipped -> only that switch',
  JSON.stringify(test.buildPatch(flashOff, base)) === '{"enabled":{"flash":false}}',
  JSON.stringify(test.buildPatch(flashOff, base)),
);

const soundChanged = clone(base);
soundChanged.sounds.error = { type: 'custom', id: 'uuid-1' };
check(
  'buildPatch: one scenario sound -> only that scenario',
  JSON.stringify(test.buildPatch(soundChanged, base)) === '{"sounds":{"error":{"type":"custom","id":"uuid-1"}}}',
  JSON.stringify(test.buildPatch(soundChanged, base)),
);

const ttlChanged = clone(base);
ttlChanged.card.ttlMs = 12000;
check(
  'buildPatch: ttl only -> {card:{ttlMs}}',
  JSON.stringify(test.buildPatch(ttlChanged, base)) === '{"card":{"ttlMs":12000}}',
  JSON.stringify(test.buildPatch(ttlChanged, base)),
);

const bothChanged = clone(base);
bothChanged.enabled.card = false;
bothChanged.sounds.approval = { type: 'custom', id: 'uuid-2' };
bothChanged.card.ttlMs = 5000;
check(
  'buildPatch: several groups at once -> three groups, no extras',
  JSON.stringify(test.buildPatch(bothChanged, base))
    === '{"enabled":{"card":false},"sounds":{"approval":{"type":"custom","id":"uuid-2"}},"card":{"ttlMs":5000}}',
  JSON.stringify(test.buildPatch(bothChanged, base)),
);

check(
  'buildPatch: no previous config -> every known group is sent',
  JSON.stringify(test.buildPatch(clone(base), null))
    === '{"enabled":{"flash":true,"sound":true,"card":true},"sounds":{"approval":{"type":"builtin","id":"windows-notify"},'
      + '"question":{"type":"builtin","id":"windows-notify-generic"},"error":{"type":"builtin","id":"windows-exclamation"}},'
      + '"card":{"ttlMs":8000,"suppressWhenFocused":true}}',
  JSON.stringify(test.buildPatch(clone(base), null)),
);

// --- 1b. grouping model (0.6.0): the switch decides whether details render ---
for (const name of ['groupPlan', 'toggleEnabled', 'toggleCardSuppress']) {
  check(`exports.__test.${name} is a function`, typeof test?.[name] === 'function', typeof test?.[name]);
}

const planAll = test.groupPlan(base);
check(
  'groupPlan: three channels in order flash / sound / card',
  JSON.stringify(planAll.map((g) => g.key)) === '["flash","sound","card"]',
  JSON.stringify(planAll.map((g) => g.key)),
);
check(
  'groupPlan: group labels follow the switch names',
  JSON.stringify(planAll.map((g) => g.label)) === JSON.stringify(['闪任务栏', '提示音', '桌面卡片']),
  JSON.stringify(planAll.map((g) => g.label)),
);
check(
  'groupPlan: 闪任务栏 hint is the 0.6.0 copy',
  planAll[0]?.hint === 'DSH 窗口在任务栏时就闪图标；被收进托盘时闪不到，只记一笔',
  String(planAll[0]?.hint),
);
check(
  'groupPlan: every group carries an off-text with 已关闭',
  planAll.every((g) => hasChinese(g.offText) && g.offText.includes('已关闭')),
  JSON.stringify(planAll.map((g) => g.offText)),
);

// The core rule: for all eight on/off combinations the detail block exists
// exactly when that group's own switch is on, whatever the other two say.
for (const [flash, sound, card] of [
  [false, false, false], [true, false, false], [false, true, false], [false, false, true],
  [true, true, false], [true, false, true], [false, true, true], [true, true, true],
]) {
  const cfg = clone(base);
  cfg.enabled = { flash, sound, card };
  const plan = test.groupPlan(cfg);
  const shown = plan.map((g) => g.showDetails);
  const on = plan.map((g) => g.on);
  check(
    `groupPlan: details rendered only for on channels [flash=${flash} sound=${sound} card=${card}]`,
    JSON.stringify(shown) === JSON.stringify([flash, sound, card])
      && JSON.stringify(on) === JSON.stringify([flash, sound, card])
      && plan.every((g) => g.showDetails === g.on),
    JSON.stringify(shown),
  );
}

const planEmpty = test.groupPlan({});
check(
  'groupPlan: missing enabled -> all three closed (details not rendered)',
  planEmpty.every((g) => g.on === false && g.showDetails === false),
  JSON.stringify(planEmpty.map((g) => g.showDetails)),
);
check(
  'groupPlan: null / undefined config does not throw and stays closed',
  test.groupPlan(null).every((g) => g.showDetails === false)
    && test.groupPlan(undefined).every((g) => g.showDetails === false),
  'both closed',
);
const planSource = clone(base);
test.groupPlan(planSource);
check(
  'groupPlan: does not mutate the config it is given',
  JSON.stringify(planSource) === JSON.stringify(base),
  JSON.stringify(planSource),
);

// Group switches go through buildPatch like every other edit.
for (const key of ['flash', 'sound', 'card']) {
  const flipped = test.toggleEnabled(base, key);
  check(
    `toggleEnabled: ${key} flipped -> patch {"enabled":{"${key}":false}}`,
    JSON.stringify(test.buildPatch(flipped, base)) === `{"enabled":{"${key}":false}}`
      && flipped.enabled[key] === false,
    JSON.stringify(test.buildPatch(flipped, base)),
  );
  check(
    `toggleEnabled: ${key} flipped twice -> no patch`,
    JSON.stringify(test.buildPatch(test.toggleEnabled(flipped, key), base)) === '{}',
    JSON.stringify(test.buildPatch(test.toggleEnabled(flipped, key), base)),
  );
}
check(
  'toggleEnabled: does not mutate the config it is given',
  JSON.stringify(test.toggleEnabled(base, 'flash')) !== JSON.stringify(base) && base.enabled.flash === true,
  JSON.stringify(base.enabled),
);
check(
  'toggleEnabled: config without enabled -> defaults on, then flips to off',
  JSON.stringify(test.toggleEnabled({}, 'flash').enabled) === '{"flash":false,"sound":true,"card":true}',
  JSON.stringify(test.toggleEnabled({}, 'flash').enabled),
);

// 「DSH 在前台就不弹卡片」 -> card.suppressWhenFocused only.
const suppressOff = test.toggleCardSuppress(base);
check(
  'suppress toggle: patch is exactly {"card":{"suppressWhenFocused":false}}',
  JSON.stringify(test.buildPatch(suppressOff, base)) === '{"card":{"suppressWhenFocused":false}}',
  JSON.stringify(test.buildPatch(suppressOff, base)),
);
check(
  'suppress toggle: flips only suppressWhenFocused, ttl and enabled untouched',
  suppressOff.card.suppressWhenFocused === false
    && suppressOff.card.ttlMs === base.card.ttlMs
    && JSON.stringify(suppressOff.enabled) === JSON.stringify(base.enabled),
  JSON.stringify(suppressOff.card),
);
check(
  'suppress toggle: flipped back -> true again and no patch against base',
  test.toggleCardSuppress(suppressOff).card.suppressWhenFocused === true
    && JSON.stringify(test.buildPatch(test.toggleCardSuppress(suppressOff), base)) === '{}',
  JSON.stringify(test.buildPatch(test.toggleCardSuppress(suppressOff), base)),
);
const suppressDefaultOn = clone(base);
delete suppressDefaultOn.card.suppressWhenFocused;
check(
  'suppress toggle: default (absent) counts as on -> turning it off is a real change',
  JSON.stringify(test.buildPatch(test.toggleCardSuppress(suppressDefaultOn), suppressDefaultOn))
    === '{"card":{"suppressWhenFocused":false}}',
  JSON.stringify(test.buildPatch(test.toggleCardSuppress(suppressDefaultOn), suppressDefaultOn)),
);

// 「预热常驻（弹得更快）」 -> card.prewarm only (0.8.0).
const prewarmOff = test.toggleCardPrewarm(base);
check(
  'prewarm toggle: patch is exactly {"card":{"prewarm":false}}',
  JSON.stringify(test.buildPatch(prewarmOff, base)) === '{"card":{"prewarm":false}}',
  JSON.stringify(test.buildPatch(prewarmOff, base)),
);
check(
  'prewarm toggle: flips only prewarm, ttl and the other switches untouched',
  prewarmOff.card.prewarm === false
    && prewarmOff.card.ttlMs === base.card.ttlMs
    && prewarmOff.card.suppressWhenFocused === base.card.suppressWhenFocused
    && JSON.stringify(prewarmOff.enabled) === JSON.stringify(base.enabled),
  JSON.stringify(prewarmOff.card),
);
check(
  'prewarm toggle: flipped back against its own state re-sends prewarm:true',
  test.toggleCardPrewarm(prewarmOff).card.prewarm === true
    && JSON.stringify(test.buildPatch(test.toggleCardPrewarm(prewarmOff), prewarmOff)) === '{"card":{"prewarm":true}}',
  JSON.stringify(test.buildPatch(test.toggleCardPrewarm(prewarmOff), prewarmOff)),
);
const prewarmDefaultOn = clone(base);
delete prewarmDefaultOn.card.prewarm;
check(
  'prewarm toggle: default (absent) counts as on -> turning it off is a real change',
  JSON.stringify(test.buildPatch(test.toggleCardPrewarm(prewarmDefaultOn), prewarmDefaultOn))
    === '{"card":{"prewarm":false}}',
  JSON.stringify(test.buildPatch(test.toggleCardPrewarm(prewarmDefaultOn), prewarmDefaultOn)),
);
check(
  'prewarm toggle: an explicit true is a switch that reads as on',
  test.normalizeConfig({ card: { prewarm: true } }).card.prewarm === true,
  JSON.stringify(test.normalizeConfig({ card: { prewarm: true } }).card),
);

// --- 1c. card theme three-way (0.8.3) --------------------------------------
check('card theme: exactly three options in order light/dark/follow',
  JSON.stringify(test.CARD_THEME_OPTIONS?.map((option) => option.value)) === '["light","dark","follow"]'
    && JSON.stringify(test.CARD_THEME_OPTIONS?.map((option) => option.label)) === '["白色","黑色","跟随主题"]',
  JSON.stringify(test.CARD_THEME_OPTIONS));
check('card theme: default is follow', test.CARD_THEME_DEFAULT === 'follow', String(test.CARD_THEME_DEFAULT));
check('card theme: absent/legacy value reads as follow',
  test.cardThemeValue({ card: {} }) === 'follow' && test.cardThemeValue({}) === 'follow' && test.cardThemeValue(null) === 'follow',
  `${test.cardThemeValue({ card: {} })} ${test.cardThemeValue({})} ${test.cardThemeValue(null)}`);
for (const value of ['light', 'dark', 'follow']) {
  check(`card theme: cardThemeValue reads ${value}`, test.cardThemeValue({ card: { theme: value } }) === value, value);
}
check('card theme: a junk value reads as follow', test.cardThemeValue({ card: { theme: 'purple' } }) === 'follow', 'purple');

const themedDark = test.setCardTheme(base, 'dark');
check('card theme: setCardTheme copies and changes only card.theme',
  themedDark.card.theme === 'dark' && themedDark.card.ttlMs === base.card.ttlMs
    && themedDark.card.suppressWhenFocused === base.card.suppressWhenFocused
    && JSON.stringify(themedDark.enabled) === JSON.stringify(base.enabled)
    && base.card.theme === undefined,
  JSON.stringify({ base: base.card, next: themedDark.card }));
check('card theme: buildPatch sends exactly {"card":{"theme":"dark"}}',
  JSON.stringify(test.buildPatch(themedDark, base)) === '{"card":{"theme":"dark"}}',
  JSON.stringify(test.buildPatch(themedDark, base)));
check('card theme: an illegal setCardTheme value falls back to follow',
  test.setCardTheme(base, 'purple').card.theme === 'follow', 'purple');
check('card theme: switching back to follow sends theme:follow',
  JSON.stringify(test.buildPatch(test.setCardTheme(themedDark, 'follow'), themedDark)) === '{"card":{"theme":"follow"}}',
  JSON.stringify(test.buildPatch(test.setCardTheme(themedDark, 'follow'), themedDark)));
check('card theme: normalizeConfig defaults a missing theme to follow and keeps a valid one',
  test.normalizeConfig({ card: {} }).card.theme === 'follow'
    && test.normalizeConfig({ card: { theme: 'light' } }).card.theme === 'light',
  JSON.stringify({ missing: test.normalizeConfig({ card: {} }).card, light: test.normalizeConfig({ card: { theme: 'light' } }).card }));

// The render half must branch on that plan — checked on the code, since the
// sandbox cannot mount a DOM.
const code = source
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .replace(/^\s*\/\/.*$/gm, '');
check(
  'render: sectionGroups branches on group.showDetails (details vs 已关闭 line)',
  /group\.showDetails\s*\?\s*GROUP_DETAILS\[group\.key\]\(group\)\s*:\s*groupClosed\(group\)/.test(code),
  'ternary found in source',
);
check(
  'render: GROUP_DETAILS has one builder per group key',
  /GROUP_DETAILS\s*=\s*\{\s*flash:\s*flashDetails,\s*sound:\s*soundDetails,\s*card:\s*cardDetails\s*\}/.test(code),
  'map found in source',
);
check(
  'render: details keys are rendered with the group key (one block per channel)',
  code.includes("group.key + '-details'") && code.includes("group.key + '-off'"),
  'both key suffixes present',
);
check(
  'render: the panel renders the three groups and nothing else',
  /\.\.\.sectionGroups\(\)/.test(code) && !/sectionSwitches\(|sectionTtl\(|sectionSounds\(|sectionUpload\(/.test(code),
  'old flat sections gone',
);
check(
  'render: sectionGroups is built from groupPlan(config)',
  /groupPlan\(config\)\.map\(/.test(code),
  'plan-driven',
);
check(
  'render: card group exposes the suppress switch bound to card.suppressWhenFocused',
  /onToggle:\s*toggleSuppress/.test(code) && /config\.card\.suppressWhenFocused !== false/.test(code),
  'switch wired',
);
check(
  'render: card group exposes the prewarm switch bound to card.prewarm',
  /onToggle:\s*togglePrewarm/.test(code) && /config\.card\.prewarm !== false/.test(code),
  'prewarm switch wired',
);
check(
  'render: the prewarm row is labelled and states its cost',
  code.includes('预热常驻（弹得更快）')
    && code.includes('常驻一个隐藏的小进程，约几十 MB 内存；关掉后卡片要等 3 秒左右才弹出'),
  'label + hint present',
);
check(
  // 0.13.0 S3: the theme control is now a segmented control (three buttons).
  'render: card group exposes a three-way theme segmented control bound to card.theme (0.13.0)',
  /function cardThemeSelect\(\)/.test(code)
    && /cardThemeValue\(config\)/.test(code)
    && /role:\s*'group'/.test(code)
    && /'aria-pressed':\s*active \? 'true' : 'false'/.test(code)
    && /onClick:\s*\(\) => changeCardTheme\(option\.value\)/.test(code)
    && /CARD_THEME_OPTIONS\.map\(\(option\)/.test(code),
  'theme segmented control wired',
);
check(
  'render: the theme row is labelled and the three options are present',
  code.includes("'卡片主题'")
    && code.includes("'白色 / 黑色固定外观；跟随主题跟 DSH 当前主题一致（默认）'")
    && code.includes("{ value: 'light', label: '白色'")
    && code.includes("{ value: 'dark', label: '黑色'")
    && code.includes("{ value: 'follow', label: '跟随主题'"),
  'label + hint + three options present',
);

// --- 2. clampTtlInput ------------------------------------------------------
// 0.13.1: the settings page offers 3-1800 s (0 = never auto-hide); the
// approval card keeps its own, much longer clamp.
check('clampTtlInput: 1000 -> 3000', test.clampTtlInput(1000) === 3000, String(test.clampTtlInput(1000)));
check('clampTtlInput: 40000 stays (new ceiling 1800s)', test.clampTtlInput(40000) === 40000, String(test.clampTtlInput(40000)));
check('clampTtlInput: 8499 -> 8000', test.clampTtlInput(8499) === 8000, String(test.clampTtlInput(8499)));
check("clampTtlInput: 'abc' -> 8000", test.clampTtlInput('abc') === 8000, String(test.clampTtlInput('abc')));
check("clampTtlInput: '' -> 8000", test.clampTtlInput('') === 8000, String(test.clampTtlInput('')));
check('clampTtlInput: 3000 stays 3000', test.clampTtlInput(3000) === 3000, String(test.clampTtlInput(3000)));
check('clampTtlInput: 30000 stays 30000', test.clampTtlInput(30000) === 30000, String(test.clampTtlInput(30000)));
check("clampTtlInput: '9500' string works", test.clampTtlInput('9500') === 9500, String(test.clampTtlInput('9500')));
check('clampTtlInput: 0 passes through (never auto-hide)', test.clampTtlInput(0) === 0, String(test.clampTtlInput(0)));
check('clampTtlInput: ceiling 1_800_000', test.clampTtlInput(9_999_999) === 1_800_000, String(test.clampTtlInput(9_999_999)));
check('clampApprovalTtlInput: default 300000', test.clampApprovalTtlInput(undefined) === 300000, String(test.clampApprovalTtlInput(undefined)));
check('clampApprovalTtlInput: 0 = never', test.clampApprovalTtlInput(0) === 0, String(test.clampApprovalTtlInput(0)));
check('clampApprovalTtlInput: low 1000 -> 5000', test.clampApprovalTtlInput(1000) === 5000, String(test.clampApprovalTtlInput(1000)));
check('clampApprovalTtlInput: high -> 3_600_000', test.clampApprovalTtlInput(99_999_999) === 3_600_000, String(test.clampApprovalTtlInput(99_999_999)));
check('clampApprovalTtlInput: in-range stays', test.clampApprovalTtlInput(600000) === 600000, String(test.clampApprovalTtlInput(600000)));

// --- 3. soundOptions -------------------------------------------------------
const catalog = [
  { id: 'windows-notify', label: '系统通知', exists: true },
  { id: 'windows-exclamation', label: '系统感叹', exists: false },
  { id: 'windows-ding', label: '系统叮', exists: true },
];

const builtinOnly = test.soundOptions(catalog, []);
check('soundOptions: one group when there is no custom sound', builtinOnly.length === 1, JSON.stringify(builtinOnly));
check(
  'soundOptions: first group is 内置系统音',
  builtinOnly[0]?.group === '内置系统音',
  String(builtinOnly[0]?.group),
);
check(
  'soundOptions: drops exists:false builtins, keeps host order',
  JSON.stringify(builtinOnly[0]?.items) === JSON.stringify([
    { id: 'windows-notify', label: '系统通知' },
    { id: 'windows-ding', label: '系统叮' },
  ]),
  JSON.stringify(builtinOnly[0]?.items),
);

const withCustom = test.soundOptions(catalog, [{ id: 'u1', name: '我的铃声.wav', bytes: 1024 }]);
check('soundOptions: second group appears when custom is non-empty', withCustom.length === 2, JSON.stringify(withCustom));
check('soundOptions: second group is 我的音频', withCustom[1]?.group === '我的音频', String(withCustom[1]?.group));
check(
  'soundOptions: custom label is the file name',
  JSON.stringify(withCustom[1]?.items) === JSON.stringify([{ id: 'u1', label: '我的铃声.wav' }]),
  JSON.stringify(withCustom[1]?.items),
);
check(
  'soundOptions: stable order across calls',
  JSON.stringify(test.soundOptions(catalog, [{ id: 'u1', name: '我的铃声.wav' }]))
    === JSON.stringify(test.soundOptions(catalog, [{ id: 'u1', name: '我的铃声.wav' }])),
  '两个结果 JSON 完全一致',
);
check(
  'soundOptions: only missing builtins -> no builtin group',
  test.soundOptions([{ id: 'gone', label: '缺失', exists: false }], []).length === 0,
  JSON.stringify(test.soundOptions([{ id: 'gone', label: '缺失', exists: false }], [])),
);
check(
  'soundOptions: undefined inputs -> []',
  Array.isArray(test.soundOptions(undefined, undefined)) && test.soundOptions(undefined, undefined).length === 0,
  JSON.stringify(test.soundOptions(undefined, undefined)),
);

// --- 4. uploadErrorMessage -------------------------------------------------
const reasons = ['not-wav', 'too-large', 'too-small', 'empty', 'invalid'];
const messages = reasons.map((reason) => test.uploadErrorMessage(reason, ''));
check(
  'uploadErrorMessage: all five reasons answered in Chinese',
  messages.every(hasChinese),
  JSON.stringify(messages),
);
check(
  'uploadErrorMessage: five sentences are mutually distinct',
  new Set(messages).size === reasons.length,
  JSON.stringify(messages),
);
check(
  'uploadErrorMessage: unknown reason echoes the server detail',
  test.uploadErrorMessage('boom', '写入失败：磁盘满').includes('磁盘满'),
  test.uploadErrorMessage('boom', '写入失败：磁盘满'),
);

// --- 5. formatBytes --------------------------------------------------------
check("formatBytes: 0 -> '0 B'", test.formatBytes(0) === '0 B', String(test.formatBytes(0)));
check("formatBytes: 1024 -> '1 KB'", test.formatBytes(1024) === '1 KB', String(test.formatBytes(1024)));
check("formatBytes: 1536000 -> '1.5 MB'", test.formatBytes(1536000) === '1.5 MB', String(test.formatBytes(1536000)));
check("formatBytes: 512 -> '512 B'", test.formatBytes(512) === '512 B', String(test.formatBytes(512)));
check("formatBytes: 2048 -> '2 KB'", test.formatBytes(2048) === '2 KB', String(test.formatBytes(2048)));

// --- 6. exports.inject -----------------------------------------------------
const inject = Array.isArray(mod?.inject) ? mod.inject : [];
check("inject contains 'sessions'", inject.includes('sessions'), JSON.stringify(inject));
check("inject contains 'uiSession'", inject.includes('uiSession'), JSON.stringify(inject));
check("inject contains 'slots'", inject.includes('slots'), JSON.stringify(inject));
check('inject has no duplicates', new Set(inject).size === inject.length, JSON.stringify(inject));

// --- 7. apply never throws (with and without ctx.slots) --------------------
globalThis.fetch = () => Promise.resolve({ ok: true, status: 202 });

function makeStore(state) {
  const listeners = new Set();
  return {
    getSnapshot: () => state,
    subscribe: (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
  };
}

let applyError = null;
try {
  mod.apply({ sessions: { list: makeStore({ ids: [], byId: {} }) } });
} catch (err) {
  applyError = err;
}
check(
  'apply on a ctx without slots does not throw',
  applyError === null,
  applyError ? `${applyError.name}: ${applyError.message}` : 'no throw',
);

let hostileError = null;
try {
  mod.apply(undefined);
  mod.apply({ get uiSession() { throw new Error('boom'); } });
} catch (err) {
  hostileError = err;
}
check(
  'apply on undefined / hostile ctx does not throw',
  hostileError === null,
  hostileError ? `${hostileError.name}: ${hostileError.message}` : 'no throw',
);

// A fresh copy whose `require` really answers for react: the section must
// register through ctx.slots.inject and its generator must yield the dispose.
let capturedSlots = null;
globalThis.window = {
  __ModuleLoader__: {
    load: (cfg) => {
      capturedSlots = cfg;
    },
  },
};
runInThisContext(source, { filename: `${CLIENT_PATH}#settings-registration` });
const registrationRequires = [];
const reactStub = {
  createElement: (type, props, ...children) => ({ type, props, children }),
  useState: () => [],
  useEffect: () => {},
  useRef: () => ({ current: null }),
  useCallback: (fn) => fn,
};
const modWithSlots = capturedSlots.factory((name) => {
  registrationRequires.push(name);
  return name === 'react' ? reactStub : {};
});
const injected = [];
const registrations = [];
const slots = {
  inject: (name, generator) => {
    injected.push({ name, generator });
  },
  register: (meta, component) => {
    const registration = { meta, component };
    registrations.push(registration);
    return registration;
  },
};
let slotsError = null;
try {
  modWithSlots.apply({
    slots,
    sessions: { list: makeStore({ ids: [], byId: {} }) },
    on: () => {},
  });
} catch (err) {
  slotsError = err;
}
check('apply with ctx.slots does not throw', slotsError === null,
  slotsError ? `${slotsError.name}: ${slotsError.message}` : 'no throw');
const sectionInjects = injected.filter((entry) => entry.name === 'settings.section');
check('settings.section injected once', sectionInjects.length === 1,
  JSON.stringify(injected.map((entry) => entry.name)));
check('settings.section generator is a generator function',
  sectionInjects[0]?.generator?.constructor?.name === 'GeneratorFunction',
  sectionInjects[0]?.generator?.constructor?.name);

let registration = null;
try {
  const iterator = sectionInjects[0].generator();
  const step = iterator.next();
  registration = step.value;
} catch (err) {
  console.warn('generator failed: ' + err.message);
}
check('registration meta id is notice-helper', registration?.meta?.id === 'notice-helper',
  JSON.stringify(registration?.meta));
check('registration meta name is settings.section', registration?.meta?.name === 'settings.section',
  String(registration?.meta?.name));
check('registration order is 60', registration?.meta?.order === 60, String(registration?.meta?.order));
check("registration label() is 通知助手", registration?.meta?.label?.() === '通知助手',
  String(registration?.meta?.label?.()));
check('registration component is a function', typeof registration?.component === 'function',
  typeof registration?.component);
check('only react is required for the settings page',
  registrationRequires.length === 1 && registrationRequires[0] === 'react',
  JSON.stringify(registrationRequires));

// --- 7b. 0.8.2: official `settings.section.icon` slot ----------------------
// DSH 0.2.2+ paints a default gear unless a plugin registers this slot. The
// registration id must equal the section id; the icon's colour must come only
// from `currentColor` so the host's active/normal theme colour flows through.
const iconInjects = injected.filter((entry) => entry.name === 'settings.section.icon');
check('settings.section.icon injected once', iconInjects.length === 1,
  JSON.stringify(injected.map((entry) => entry.name)));
check('settings.section.icon callback is a function', typeof iconInjects[0]?.generator === 'function',
  typeof iconInjects[0]?.generator);

let iconOff = null;
let iconCallbackError = null;
try {
  iconOff = iconInjects[0].generator();
} catch (err) {
  iconCallbackError = err;
}
check('icon inject callback does not throw', iconCallbackError === null,
  iconCallbackError ? `${iconCallbackError.name}: ${iconCallbackError.message}` : 'no throw');
check('icon inject callback returns a cancellable function', typeof iconOff === 'function', typeof iconOff);

const iconRegistration = registrations.find((entry) => entry.meta?.name === 'settings.section.icon');
check('icon registration happened exactly once',
  registrations.filter((entry) => entry.meta?.name === 'settings.section.icon').length === 1,
  JSON.stringify(registrations.map((entry) => entry.meta?.name)));
check('icon registration id is notice-helper', iconRegistration?.meta?.id === 'notice-helper',
  JSON.stringify(iconRegistration?.meta));
check('icon registration carries no label option',
  !('label' in (iconRegistration?.meta || {})), JSON.stringify(iconRegistration?.meta));
check('icon registration component is a function', typeof iconRegistration?.component === 'function',
  typeof iconRegistration?.component);

const iconEl = iconRegistration?.component?.({ size: 24 });
check('icon width/height follow owner.size', iconEl?.props?.width === 24 && iconEl?.props?.height === 24,
  JSON.stringify(iconEl?.props));
const iconDefault = iconRegistration?.component?.();
check('icon falls back to 16 without owner', iconDefault?.props?.width === 16 && iconDefault?.props?.height === 16,
  JSON.stringify(iconDefault?.props));
const iconNull = iconRegistration?.component?.({ size: null });
check('icon falls back to 16 on null size', iconNull?.props?.width === 16 && iconNull?.props?.height === 16,
  JSON.stringify(iconNull?.props));
check('icon draws body + two sound waves',
  JSON.stringify(iconEl?.children?.map((child) => child.props?.d))
    === JSON.stringify([
      'M11 5 6 9H3v6h3l5 4V5z',
      'M15.5 8.5a5 5 0 0 1 0 7',
      'M18 5.5a9 9 0 0 1 0 13',
    ]),
  JSON.stringify(iconEl?.children?.map((child) => child.props?.d)));
check('icon uses currentColor stroke and no fill colour',
  iconEl?.props?.stroke === 'currentColor' && iconEl?.props?.fill === 'none'
    && !('color' in (iconEl?.props || {})),
  JSON.stringify(iconEl?.props));

for (const name of ['noticeIconSvg', 'makeNoticeIcon']) {
  check(`exports.__test.${name} is a function`, typeof test?.[name] === 'function', typeof test?.[name]);
}
const svgSpec = test?.noticeIconSvg?.({ size: 28 });
check('noticeIconSvg: pure spec size follows owner', svgSpec?.props?.width === 28 && svgSpec?.props?.height === 28,
  JSON.stringify(svgSpec?.props));
check('noticeIconSvg: only currentColor/none, no hard-coded colour',
  svgSpec?.props?.stroke === 'currentColor' && svgSpec?.props?.fill === 'none'
    && !Object.values(svgSpec?.props || {}).some((value) => typeof value === 'string' && /^#|rgb\(|var\(/.test(value)),
  JSON.stringify(svgSpec?.props));
check('noticeIconSvg: exact outline body path', svgSpec?.paths?.[0] === 'M11 5 6 9H3v6h3l5 4V5z',
  String(svgSpec?.paths?.[0]));
check('noticeIconSvg: exactly two wave paths', svgSpec?.paths?.length === 3,
  JSON.stringify(svgSpec?.paths));
const pureIcon = test?.makeNoticeIcon?.(reactStub);
check('makeNoticeIcon returns a callable component', typeof pureIcon === 'function', typeof pureIcon);
check('makeNoticeIcon component honours owner.size', pureIcon?.({ size: 32 })?.props?.width === 32,
  JSON.stringify(pureIcon?.({ size: 32 })?.props));

// The inject callback's disposer must be the one register() returned, and the
// plugin's dispose must call both inject cleanups (no slot leak on unload).
let cleanupCfg = null;
globalThis.window = {
  __ModuleLoader__: { load: (cfg) => { cleanupCfg = cfg; } },
};
runInThisContext(source, { filename: `${CLIENT_PATH}#settings-cleanup` });
const cleanupMod = cleanupCfg.factory((name) => (name === 'react' ? reactStub : {}));
const cleanupInjects = [];
const cleanupCalls = [];
let lastRegisterOff = null;
const cleanupSlots = {
  inject: (name, callback) => {
    cleanupInjects.push({ name, callback });
    return () => cleanupCalls.push(`inject:${name}`);
  },
  register: (meta) => {
    lastRegisterOff = () => cleanupCalls.push(`register:${meta.id}`);
    return lastRegisterOff;
  },
};
const cleanupDispose = cleanupMod.apply({
  slots: cleanupSlots,
  sessions: { list: makeStore({ ids: [], byId: {} }) },
  on: () => {},
});
const cleanupIcon = cleanupInjects.find((entry) => entry.name === 'settings.section.icon');
let returnedRegisterOff = null;
try {
  returnedRegisterOff = cleanupIcon?.callback?.();
} catch (err) {
  console.warn('cleanup icon callback failed: ' + err.message);
}
check('icon callback returns register() disposer verbatim',
  typeof lastRegisterOff === 'function' && returnedRegisterOff === lastRegisterOff,
  `same=${returnedRegisterOff === lastRegisterOff}`);
check('plugin dispose is a function', typeof cleanupDispose === 'function', typeof cleanupDispose);
cleanupDispose();
check('plugin dispose runs both inject cleanups',
  JSON.stringify(cleanupCalls.filter((entry) => entry.startsWith('inject:')).sort())
    === JSON.stringify(['inject:settings.section', 'inject:settings.section.icon']),
  JSON.stringify(cleanupCalls));

// Without a usable react the page is skipped, but apply still succeeds.
let noReactError = null;
try {
  mod.apply({ slots: { inject: () => {}, register: () => ({}) } });
} catch (err) {
  noReactError = err;
}
check('apply with slots but no usable react does not throw', noReactError === null,
  noReactError ? `${noReactError.name}: ${noReactError.message}` : 'no throw');

// --- 8. colour tokens (0.5.1 theme fix) ------------------------------------
// The panel used `var(--dsh-*, lightFallback)` before 0.5.1. No `--dsh-*`
// variable exists in DSH, so the light-only fallbacks won and the text was
// unreadable on the dark theme. Every colour must now be a real DSH token.
const colours = mod?.__test?.UI_COLORS || {};
const ui = mod?.__test?.UI || {};
const switchStyle = mod?.__test?.switchStyle;
const knobStyle = mod?.__test?.knobStyle;

check('no var(--dsh-*) anywhere in client.js', !source.includes('var(--dsh-'),
  `${(source.match(/var\(--dsh-/g) || []).length} hit(s)`);
const allVarRefs = [...source.matchAll(/var\((--[a-z0-9-]+)/g)].map((m) => m[1]);
const nonDswRefs = allVarRefs.filter((name) => !name.startsWith('--dsw-'));
check('every var() in client.js is a --dsw-* token', allVarRefs.length > 0 && nonDswRefs.length === 0,
  `${allVarRefs.length} var() ref(s), foreign=${JSON.stringify(nonDswRefs)}`);
check('client.js references at least 11 dsw tokens', (source.match(/var\(--dsw-/g) || []).length >= 11,
  `${(source.match(/var\(--dsw-/g) || []).length} ref(s)`);

const expectedColours = {
  text: 'var(--dsw-alias-label-primary)',
  muted: 'var(--dsw-alias-label-secondary)',
  faint: 'var(--dsw-alias-label-tertiary)',
  border: 'var(--dsw-alias-border-l2)',
  surface: 'var(--dsw-alias-bg-layer-1)',
  field: 'var(--dsw-alias-bg-layer-2)',
  accent: 'var(--dsw-alias-state-business-primary)',
  switchOff: 'var(--dsw-alias-interactive-bg-active)',
  knob: 'var(--dsw-static-neutral-00)',
  error: 'var(--dsw-alias-state-error-primary)',
  success: 'var(--dsw-alias-state-success-primary)',
};
const colourKeys = Object.keys(colours).sort().join(',');
check('UI_COLORS has the 11 semantic keys', colourKeys === Object.keys(expectedColours).sort().join(','),
  colourKeys);
for (const [key, token] of Object.entries(expectedColours)) {
  check(`UI_COLORS.${key} is ${token}`, colours[key] === token, String(colours[key]));
}
const fallbackColours = Object.entries(colours).filter(([, v]) => v.includes(','));
check('UI_COLORS has no fallback value (no comma inside var())', fallbackColours.length === 0,
  JSON.stringify(fallbackColours));

// Every string reachable from UI / switchStyle / knobStyle must be token-based:
// no hex literal, no rgba() hardcode, no bare colour keyword.
const swapped = {
  on: switchStyle ? switchStyle(true) : {},
  off: switchStyle ? switchStyle(false) : {},
  knobOn: knobStyle ? knobStyle(true) : {},
  knobOff: knobStyle ? knobStyle(false) : {},
};
const colourish = /^(color|background|backgroundColor|border|borderColor|accentColor|boxShadow|outline|fill|stroke)$/;
const colourStrings = [];
const collect = (label, style) => {
  for (const [prop, value] of Object.entries(style || {})) {
    if (typeof value === 'string' && colourish.test(prop)) colourStrings.push(`${label}.${prop}=${value}`);
  }
};
for (const [key, style] of Object.entries(ui)) collect(`UI.${key}`, style);
for (const [key, style] of Object.entries(swapped)) collect(`switch.${key}`, style);
const hexLike = colourStrings.filter((entry) => /#[0-9a-f]{3,8}\b/i.test(entry));
check('no hex colour literal in any inline style', hexLike.length === 0, JSON.stringify(hexLike));
// Comments may quote the old literals; only executable code must be clean.
const codeOnly = source
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .replace(/(^|[^:])\/\/[^\n]*/g, '$1');
const legacyFallbacks = ['#1f2328', '#6b7280', '#ffffff', 'rgba(128,128,128,0.35)']
  .filter((needle) => codeOnly.toLowerCase().includes(needle));
check('none of the 0.5.0 light-only colour literals survive in code', legacyFallbacks.length === 0,
  JSON.stringify(legacyFallbacks));

check('UI.root text colour is label-primary', ui.root?.color === colours.text, String(ui.root?.color));
check('UI.card background is bg-layer-1', ui.card?.background === colours.surface, String(ui.card?.background));
check('UI.card border is border-l2', ui.card?.border === `1px solid ${colours.border}`, String(ui.card?.border));
check('UI.cardTitle colour is label-primary', ui.cardTitle?.color === colours.text, String(ui.cardTitle?.color));
check('UI.hint colour is label-secondary', ui.hint?.color === colours.muted, String(ui.hint?.color));
check('UI.rowLabel colour is label-primary', ui.rowLabel?.color === colours.text, String(ui.rowLabel?.color));
check('UI.rowHint colour is label-secondary', ui.rowHint?.color === colours.muted, String(ui.rowHint?.color));
check('UI.select colour/background/border are tokens',
  ui.select?.color === colours.text && ui.select?.background === colours.field
  && ui.select?.border === `1px solid ${colours.border}`,
  JSON.stringify({ c: ui.select?.color, b: ui.select?.background, bd: ui.select?.border }));
check('UI.select sets colorScheme:inherit for the native dropdown',
  ui.select?.colorScheme === 'inherit', String(ui.select?.colorScheme));
check('UI.button colour/border are tokens',
  ui.button?.color === colours.text && ui.button?.border === `1px solid ${colours.border}`,
  JSON.stringify({ c: ui.button?.color, bd: ui.button?.border }));
check('UI.slider accentColor is state-business-primary',
  ui.slider?.accentColor === colours.accent, String(ui.slider?.accentColor));
check('UI.value colour is label-secondary', ui.value?.color === colours.muted, String(ui.value?.color));
check('UI.mono colour is label-secondary', ui.mono?.color === colours.muted, String(ui.mono?.color));
check('UI.error colour is state-error-primary', ui.error?.color === colours.error, String(ui.error?.color));
check('UI.success colour is state-success-primary', ui.success?.color === colours.success,
  String(ui.success?.color));
check('UI.diagToggle colour is label-tertiary', ui.diagToggle?.color === colours.faint,
  String(ui.diagToggle?.color));
check('switch on track is state-business-primary', swapped.on?.background === colours.accent,
  String(swapped.on?.background));
check('switch off track is interactive-bg-active', swapped.off?.background === colours.switchOff,
  String(swapped.off?.background));
check('knob stays static-neutral-00 in both states',
  swapped.knobOn?.background === colours.knob && swapped.knobOff?.background === colours.knob,
  JSON.stringify({ on: swapped.knobOn?.background, off: swapped.knobOff?.background }));
check('knob keeps its boxShadow', typeof swapped.knobOn?.boxShadow === 'string'
  && swapped.knobOn.boxShadow.includes('rgba(0,0,0,0.25)'), String(swapped.knobOn?.boxShadow));

// --- 8a-bis. 0.13.0 settings UI polish (M1-M4 + S1-S4) ----------------------
{
  // M2: the injected interaction-state stylesheet.
  const styleId = test.SETTINGS_STYLE_ID;
  check('0.13.0 M2: SETTINGS_STYLE_ID is nh-settings-style', styleId === 'nh-settings-style', String(styleId));
  const css = typeof test.buildSettingsStyleCss === 'function' ? test.buildSettingsStyleCss() : '';
  check('0.13.0 M2: style css is scoped under [data-plugin="dsh-notice-helper"]',
    css.includes('[data-plugin="dsh-notice-helper"]'), css.slice(0, 60));
  check('0.13.0 M2: style css has button hover/active/focus-visible rules',
    css.includes('.nh-btn:hover') && css.includes('.nh-btn:active') && css.includes('.nh-btn:focus-visible'),
    'btn rules');
  check('0.13.0 M2: style css has select hover/focus rules',
    css.includes('.nh-select:hover') && css.includes('.nh-select:focus-visible'), 'select rules');
  check('0.13.0 M2: style css has switch hover rules for both track states',
    css.includes('.nh-switch:hover .nh-track-on') && css.includes('.nh-switch:hover .nh-track-off')
      && css.includes('.nh-knob'),
    'switch rules');
  check('0.13.0 M2: focus-visible outline is state-business-primary',
    (css.match(/focus-visible \{ outline: 2px solid var\(--dsw-alias-state-business-primary\); outline-offset: 1px; \}/g) || []).length >= 3,
    'outline rules');
  check('0.13.0 M2: row hover never fakes affordance (no .nh-row hover rule)',
    !css.includes('.nh-row:hover'), 'no row hover');
  // Colour guard extends to the injected stylesheet: no #hex, tokens only
  // (rgba shadows + color-mix over tokens are the allowed exceptions).
  const cssHex = css.match(/#[0-9a-f]{3,8}\b/gi) || [];
  check('0.13.0 M2: injected style has no #hex colour literal', cssHex.length === 0,
    JSON.stringify(cssHex));
  check('0.13.0 M2: injected style uses only --dsw-* tokens',
    (css.match(/var\((--[a-z0-9-]+)/g) || []).length > 0
      && (css.match(/var\((--[a-z0-9-]+)/g) || []).every((m) => m.includes('--dsw-')),
    'tokens only');
  check('0.13.0 M2: reduced-motion keeps the skeleton static (no animation, 0.7 opacity)',
    /prefers-reduced-motion: reduce/.test(css) && css.includes('animation: none') && css.includes('opacity: 0.7'),
    'reduced-motion block');
  const injector = typeof test.injectSettingsStyle === 'function' ? test.injectSettingsStyle : null;
  check('0.13.0 M2: injectSettingsStyle/removeSettingsStyle are functions',
    injector !== null && typeof test.removeSettingsStyle === 'function',
    `${typeof test.injectSettingsStyle}/${typeof test.removeSettingsStyle}`);
  // M1: page header block.
  check('0.13.0 M1: UI.pageHeader has hairline bottom border + padding',
    ui.pageHeader?.borderBottom === `1px solid ${colours.border}` && ui.pageHeader?.paddingBottom === '12px',
    JSON.stringify(ui.pageHeader));
  check('0.13.0 M1: header badge mixes 14% business-primary over transparent',
    ui.headerBadge?.background === 'color-mix(in srgb, var(--dsw-alias-state-business-primary) 14%, transparent)',
    String(ui.headerBadge?.background));
  check('0.13.0 M1: header title 15px/600, subtitle 12px label-secondary',
    ui.headerTitle?.fontSize === '15px' && ui.headerTitle?.fontWeight === 600
      && ui.headerSubtitle?.fontSize === '12px' && ui.headerSubtitle?.color === colours.muted,
    JSON.stringify({ t: ui.headerTitle, s: ui.headerSubtitle }));
  check('0.13.0 M1: page header text present in source',
    code.includes("'通知助手'") && code.includes("'任务栏闪烁 · 提示音 · 桌面卡片'"), 'strings');
  // M3: density + group icons.
  check('0.13.0 M3: UI.root gap widened 12 -> 16px', ui.root?.gap === '16px', String(ui.root?.gap));
  check('0.13.0 M3: card padding 14 -> 16px 16px 14px', ui.card?.padding === '16px 16px 14px',
    String(ui.card?.padding));
  check('0.13.0 M3: group title keeps 32px line height, off state uses label-secondary',
    ui.groupTitle?.lineHeight === '32px' && ui.groupTitleOff?.color === colours.muted,
    JSON.stringify({ on: ui.groupTitle?.color, off: ui.groupTitleOff?.color }));
  const gi = test.GROUP_ICON_DESCRIPTORS || {};
  check('0.13.0 M3: GROUP_ICON_DESCRIPTORS has flash/sound/card', !!(gi.flash && gi.sound && gi.card),
    JSON.stringify(Object.keys(gi)));
  check('0.13.0 M3: group icons are stroke-only descriptors',
    [gi.flash, gi.sound, gi.card].every((d) => Array.isArray(d?.paths) && d.paths.length > 0
      && (d.circles === undefined || Array.isArray(d.circles))),
    JSON.stringify(gi));
  check('0.13.0 M3: groupIconSvg carries no hard-coded colour',
    typeof test.groupIconSvg === 'function'
      && (() => {
        const spec = test.groupIconSvg('flash', true);
        return spec?.props?.stroke === 'currentColor' && spec?.props?.fill === 'none';
      })(),
    'currentColor only');
  check('0.13.0 M3: closed group line has the 6px dot',
    ui.offDot?.width === '6px' && ui.offDot?.height === '6px', JSON.stringify(ui.offDot));
  // 0.13.1 item 10: the label column grew (min-width 200 + flex) so the hint
  // wraps inside the row instead of a three-line strip beside a wide gap.
  check('0.13.1: sound rows give the label+hint column room',
    ui.soundRowText?.minWidth === '200px' && ui.soundRowText?.flex === '1 1 auto',
    JSON.stringify(ui.soundRowText));
  check('0.13.0 M3: 我的音频 subsection has the divider', code.includes('UI.subTitleDivided'),
    'subTitleDivided used');
  // M4: loading skeleton + error view.
  check('0.13.0 M4: skeleton cards use bg-layer-2 field token',
    ui.skeletonCard?.background === colours.field, String(ui.skeletonCard?.background));
  check('0.13.0 M4: three skeleton cards at heights 64/96/96',
    /64px/.test(code) && (code.match(/'96px'/g) || []).length >= 2, 'heights');
  check('0.13.0 M4: error view has warning triangle + retry button',
    /M12 3 2 21h20L12 3z/.test(code) && /'重试'/.test(code) && /UI\.buttonPrimary/.test(code),
    'error head');
  check('0.13.0 M4: retry is the primary affordance (buttonPrimary uses accent text)',
    ui.buttonPrimary?.color === colours.accent && ui.buttonPrimary?.fontWeight === 600,
    JSON.stringify(ui.buttonPrimary));
  // S1: notice pill.
  check('0.13.0 S1: notice pill mixes 10% success/error over transparent',
    ui.noticePillOk?.background === 'color-mix(in srgb, var(--dsw-alias-state-success-primary) 10%, transparent)'
      && ui.noticePillErr?.background === 'color-mix(in srgb, var(--dsw-alias-state-error-primary) 10%, transparent)',
    JSON.stringify({ ok: ui.noticePillOk?.background, err: ui.noticePillErr?.background }));
  check('0.13.0 S1: success notice auto-fades after 2.4s',
    /2400/.test(code) && /noticeTimerRef/.test(code), 'timer');
  // 0.13.1 item 9: the slider + tick row is gone; two number inputs (seconds)
  // carry the TTL, 0 = never auto-hide.
  check('0.13.1: TTL slider and tick row are gone',
    !code.includes("'8s（默认）'") && !/type: 'range'/.test(code),
    'slider/ticks removed');
  check('0.13.1: number inputs carry both TTL rows',
    /卡片停留时间（秒）/.test(code) && /授权卡停留时间（秒）/.test(code) && (code.match(/type: 'number'/g) || []).length >= 1 && (code.match(/ttlNumberRow\(/g) || []).length >= 3,
    'two number rows via one helper');
  check('0.13.0 S2: dragging value uses accent colour',
    ui.valueActive?.color === colours.accent && ui.valueActive?.fontWeight === 600,
    JSON.stringify(ui.valueActive));
  // S3: segmented control.
  check('0.13.0 S3: seg control 28px cells, active cell bg-layer-2 + inset ring',
    ui.segBtn?.height === '28px' && ui.segBtnActive?.height === '28px'
      && ui.segBtnActive?.background === colours.field
      && String(ui.segBtnActive?.boxShadow || '').includes('inset'),
    JSON.stringify(ui.segBtnActive));
  check('0.13.0 S3: unselected cells use label-secondary', ui.segBtn?.color === colours.muted,
    String(ui.segBtn?.color));
  // S4: diagnostics.
  check('0.13.0 S4: diag caret rotates via transition, no text arrows left',
    ui.diagCaret?.transition === 'transform 160ms ease' && ui.diagCaretOpen?.transform === 'rotate(90deg)'
      && !/▸|▾/.test(code),
    JSON.stringify({ c: ui.diagCaret?.transition, o: ui.diagCaretOpen?.transform }));
  check('0.13.0 S4: config paths render as code blocks',
    ui.codeBlock?.background === colours.field && ui.codeBlock?.padding === '8px 10px',
    JSON.stringify(ui.codeBlock));
  check('0.13.0 S4: probe verdict uses 6px status dot',
    ui.statusDot?.width === '6px' && /statusDot/.test(code) && /'可写'/.test(code) && /'不可写'/.test(code),
    'status dot');
}

// --- 8a-2. 0.13.1 follow-up: per-row highlight, forever toggle, ready button
{
  // (1) The debounce timer must be keyed BY FIELD, and the row highlight must
  // read only its own slot - editing ttlMs must not light up the approval row.
  check('0.13.1 follow-up: debounce timers are keyed per field',
    /ttlTimerRef\.current = pending;/.test(code) && /pending\[field\]\s*=\s*setTimeout/.test(code),
    'timer bucketed by field');
  check('0.13.1 follow-up: row highlight reads its own field slot only',
    /dragging = !!\(pending && pending\[field\]\)/.test(code) && !/ttlTimerRef\.current !== null/.test(code),
    'dragging is per-field');
  // Editing one row must not cancel the other row's pending submit (the old
  // clearTimeout killed the shared timer -> the first edit was silently lost).
  check('0.13.1 follow-up: clearing one field keeps the other field timer alive',
    /if \(pending\[field\]\) clearTimeout\(pending\[field\]\);/.test(code),
    'clearTimeout scoped to field');
  // (2) The approval row clamps through its own range (up to 3600 s), not the
  // shared 1800 s clamp.
  check('0.13.1 follow-up: approvalTtlMs clamps through clampApprovalTtlInput inside changeTtlField',
    /field === 'approvalTtlMs'\s*\?\s*clampApprovalTtlInput/.test(code),
    'per-field clamp');
  // (2b) Every TTL row carries a 永久停留 switch wired through changeTtlField:
  // ON stores 0, OFF restores the default; the input goes disabled while ON.
  check('0.13.1 follow-up: both TTL rows carry a 永久停留 toggle driving 0/default',
    /ttlNumberRow\('ttlMs-row', '卡片停留时间（秒）', '[^']*', ttl, changeTtl, 'ttlMs', TTL_DEFAULT\)/.test(code)
      && /ttlNumberRow\('approvalTtlMs-row', '授权卡停留时间（秒）', '[^']*', approvalTtl, changeApprovalTtl, 'approvalTtlMs', APPROVAL_TTL_DEFAULT\)/.test(code)
      && /onChange\(forever \? null : '0'\)/.test(code),
    'toggle writes 0 / restores default');
  check('0.13.1 follow-up: forever mode disables the number input and shows 永久',
    /disabled: forever,/.test(code) && /placeholder: forever \? '—' : null,/.test(code)
      && /forever \? '永久' : seconds \+ ' 秒'/.test(code),
    'disabled input + 永久 label');
  check('0.13.1 follow-up: the switch is the real Switch component with aria',
    /h\(Switch, \{/.test(code) && /checked: forever,/.test(code) && /永久停留开关/.test(code),
    'Switch + aria-label');
  // The number input max must match the field's real ceiling (the old code
  // compared against a key that carries a '-row' suffix, so it always fell to
  // 3600).
  check('0.13.1 follow-up: number input max derives from the field, not the row key',
    /maxSeconds = Math\.round\(\(field === 'approvalTtlMs' \? APPROVAL_TTL_MAX : TTL_MAX\) \/ 1000\)/.test(code),
    'max from field constants');
  // (3) The bootstrap button: ready renders NO button at all (the status line
  // already says 就绪; any download-flavored button - live or disabled
  // placeholder - reads as "something is happening" when nothing is).
  // Busy keeps the disabled 后台进行中… placeholder; failed/idle/disabled keep
  // 立即下载.
  check('0.13.1 follow-up: ready state renders no button element',
    /: snapshot\.state === 'ready'\s*\?\s*null\s*: h\('button'/.test(code)
      && !/snapshot\.state === 'ready'[\s\S]{0,80}'立即下载'/.test(code)
      && !/snapshot\.state === 'ready'[\s\S]{0,80}'后台进行中…'/.test(code),
    'ready -> null (no button)');
  check('0.13.1 follow-up: busy keeps the disabled 后台进行中… placeholder',
    /running\s*\n\s*\?\s*h\('button', \{[\s\S]{0,220}disabled: true,[\s\S]{0,80}\}, '后台进行中…'\)/.test(code),
    'busy -> disabled placeholder');
  check('0.13.1 follow-up: the fetch branch is only 立即下载',
    /onClick: retryBootstrap,\s*\}, '立即下载'\)\)\)/.test(code)
      && !/view\.failed \|\| snapshot\.state === 'disabled' \|\| snapshot\.state === 'idle'/.test(code),
    'fetch branch simplified to 立即下载 only');
}

// --- 8b. 0.10.0 independent success sound row ------------------------------
{
  check('exports.__test.SCENARIOS is an array of 4 (0.10.0 adds success)',
    Array.isArray(test.SCENARIOS) && test.SCENARIOS.length === 4,
    JSON.stringify(test.SCENARIOS?.map((s) => s.id)));
  check('SCENARIOS order stays approval/question/error then success',
    JSON.stringify(test.SCENARIOS?.map((s) => s.id)) === '["approval","question","error","success"]',
    JSON.stringify(test.SCENARIOS?.map((s) => s.id)));
  const successRow = test.SCENARIOS?.find((s) => s.id === 'success');
  check('success row has Chinese label + hint, reuses existing UI',
    successRow?.label === '任务成功' && hasChinese(successRow?.hint),
    JSON.stringify(successRow));

  // buildPatch must carry a success-sound change on its own, exactly like the
  // three legacy scenarios (no new patch shape / no style system).
  const successChanged = clone(base);
  successChanged.sounds.success = { type: 'builtin', id: 'windows-notify' };
  check('buildPatch: success sound -> only that scenario',
    JSON.stringify(test.buildPatch(successChanged, base))
      === '{"sounds":{"success":{"type":"builtin","id":"windows-notify"}}}',
    JSON.stringify(test.buildPatch(successChanged, base)));

  // Page-half normalizeConfig must surface a success row for a legacy config
  // (missing key -> builtin with empty id; the real default id is backfilled by
  // host config.js, covered by config-sim section 13), without touching the
  // user's other scenario choices.
  const legacyCfg = clone(base);
  delete legacyCfg.sounds.success;
  const normalized = test.normalizeConfig(legacyCfg);
  check('normalizeConfig surfaces success row for legacy config, keeps other sounds',
    normalized?.sounds?.success?.type === 'builtin' &&
      typeof normalized?.sounds?.success?.id === 'string' &&
      normalized?.sounds?.error?.id === 'windows-exclamation' &&
      normalized?.sounds?.approval?.id === 'windows-notify' &&
      normalized?.sounds?.question?.id === 'windows-notify-generic',
    JSON.stringify(normalized?.sounds));

  // The render half must generate the success row from SCENARIOS (select +
  // 试听 button), not hard-code three rows — proving no new style system.
  check('soundDetails generates rows from SCENARIOS with preview button',
    /function\s+soundDetails\s*\([^)]*\)\s*\{[\s\S]{0,400}SCENARIOS\.map\(/.test(source) &&
      /previewing\s*===\s*scenario\.id/.test(source) &&
      /试听中|'试听'|"试听"/.test(source),
    'source regex: SCENARIOS.map + preview button inside soundDetails');
}

// --- 9. log ---------------------------------------------------------------
console.warn = realWarn;
globalThis.fetch = realFetch;
delete globalThis.window;

const failed = results.filter((r) => !r.ok);
const log = [
  '# dsh-notice-helper · settings page (pure half) simulation',
  `# at     : ${new Date().toISOString()}`,
  `# node   : ${process.version}`,
  `# file   : packages/dsh-notice-helper/lib/client.js (${Buffer.byteLength(source, 'utf8')} bytes)`,
  `# loader : window.__ModuleLoader__.load -> loadCalls=${loadCalls}, id=${captured?.id}`,
  `# checks : ${results.length - failed.length}/${results.length} passed`,
  '',
  ...results.map((r) => `${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.detail ? `  [${r.detail}]` : ''}`),
  '',
  `## console.warn captured (${warnings.length})`,
  ...(warnings.length ? warnings.map((w) => `  - ${w}`) : ['  (none)']),
  '',
];
writeFileSync(LOG_PATH, log.join('\n'), 'utf8');

console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
console.log(`log: ${LOG_PATH}`);
process.exit(failed.length === 0 ? 0 : 1);
