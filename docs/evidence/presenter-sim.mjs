// Presenter simulation: fake Electron API + fake koffi, no real window is touched.
// Verifies window picking, flashFrame calls, beep fallbacks, the electron ->
// native -> none chain, the user32 flash parameters and /status-facing state.
// Run: node docs/evidence/presenter-sim.mjs
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createPresenter } from '../../packages/dsh-notice-helper/lib/presenter.js';

const LOG_PATH = fileURLToPath(new URL('./presenter-sim.log', import.meta.url));

const results = [];
function check(name, condition, detail) {
  results.push({ name, ok: Boolean(condition), detail });
}

function makeWin(opts = {}) {
  const {
    id = 1,
    title = 'win',
    visible = true,
    focused = false,
    width = 800,
    height = 600,
    destroyed = false,
    flashError = null,
    beepReply = 'ok',
    beepError = null,
    beepSyncThrow = null,
  } = opts;
  const calls = { flash: [], js: 0, userGesture: null };
  return {
    calls,
    id,
    getTitle: () => title,
    isVisible: () => visible,
    isDestroyed: () => destroyed,
    isFocused: () => focused,
    getBounds: () => ({ x: 0, y: 0, width, height }),
    flashFrame(value) {
      if (flashError) throw new Error(flashError);
      calls.flash.push(value);
    },
    webContents: {
      executeJavaScript(code, userGesture) {
        calls.js += 1;
        calls.userGesture = userGesture;
        if (beepSyncThrow) throw new Error(beepSyncThrow);
        if (beepError) return Promise.reject(new Error(beepError));
        return Promise.resolve(beepReply);
      },
    },
  };
}

function makeElectron(windows, { shellBeep = () => {} } = {}) {
  return {
    BrowserWindow: { getAllWindows: () => windows },
    shell: shellBeep ? { beep: shellBeep } : {},
  };
}

const tick = () => new Promise((resolve) => setImmediate(resolve));
const electronMissing = () => {
  throw Object.assign(new Error("Cannot find module 'electron'"), { code: 'MODULE_NOT_FOUND' });
};
const failKoffi = () => {
  throw new Error('koffi not available in this simulation');
};
/** Presenter with a hermetic native loader: no real user32 call can escape. */
const presenter = (electronLoader) => createPresenter({ electronLoader, koffiLoader: failKoffi });

// --- fake koffi -------------------------------------------------------------
// Mirrors the shape buildNativeBackend() consumes: load/struct/sizeof/proto/
// pointer/register/unregister/errno, and a user32 whose func() dispatches on the
// declaration string. Nothing here touches the OS.
function makeKoffiLoader(opts = {}) {
  const windows = opts.windows ?? [];
  const calls = {
    beeps: [],
    flashes: [],
    focuses: [],
    loads: 0,
    enumCalls: 0,
    unregistered: 0,
    paths: [],
    signatures: [],
    // 0.7.0: the focus escalation and the minimized-window path.
    showWindow: [],
    bringTop: [],
    attaches: [],
    switches: [],
    metrics: [],
    kernel32Loads: 0,
    placementCalls: 0,
    foreground: [],
    // 0.11.0 D1: koffi's type registry lives for the whole process, so the stub
    // has to keep registrations across presenters and refuse a second one.
    registrations: 0,
    duplicateThrows: 0,
  };
  // Shared across every presenter built from this loader, like the real module.
  const registry = opts.registry ?? { types: new Map() };
  const byHwnd = (hwnd) => windows.find((win) => win.hwnd === hwnd) ?? {};
  const VIRTUAL = opts.virtualScreen ?? { x: 0, y: 0, width: 3840, height: 1080 };
  // Mutable: SetForegroundWindow/SwitchToThisWindow succeed or fail *and* move
  // the foreground window, which is what step 5 verifies.
  let foregroundHwnd = opts.foregroundHwnd ?? 0;
  // Per-call answers for SetForegroundWindow, so one test can fail the first
  // attempt and succeed on the one made while attached.
  let focusAttempt = 0;

  const user32 = {
    func(signature) {
      calls.signatures.push(signature);
      if (/EnumWindows\(intptr_t/.test(signature)) {
        return (callback) => {
          calls.enumCalls += 1;
          for (const win of windows) {
            if (callback(win.hwnd, 0) === false) break;
          }
          return true;
        };
      }
      if (signature.includes('GetWindowTextW')) {
        return (hwnd, buffer) => {
          const title = byHwnd(hwnd).title ?? '';
          buffer.write(title, 0, 'utf16le');
          return title.length;
        };
      }
      if (signature.includes('GetClassNameW')) {
        return (hwnd, buffer) => {
          const name = byHwnd(hwnd).className ?? '';
          buffer.write(name, 0, 'utf16le');
          return name.length;
        };
      }
      if (signature.includes('IsWindowVisible')) return (hwnd) => byHwnd(hwnd).visible === true;
      if (signature.includes('IsWindow(')) return (hwnd) => windows.some((win) => win.hwnd === hwnd);
      // 0.7.0: minimized windows. `null` buffer is legal for the real API, so the
      // stub must accept it too - focus() asks with NULL to get just the thread.
      if (signature.includes('GetWindowThreadProcessId')) {
        return (hwnd, buffer) => {
          if (buffer) buffer.writeUInt32LE(byHwnd(hwnd).pid ?? 0);
          return opts.windowThreadId ?? 7788;
        };
      }
      if (signature.includes('IsIconic')) {
        if (opts.isIconicThrows) return () => { throw new Error(opts.isIconicThrows); };
        return (hwnd) => byHwnd(hwnd).iconic === true;
      }
      if (signature.includes('GetWindowPlacement')) {
        return (hwnd, buffer) => {
          calls.placementCalls += 1;
          // MSDN contract: `length` must already hold sizeof(WINDOWPLACEMENT).
          calls.placementLength = buffer ? buffer.readUInt32LE(0) : null;
          if (opts.placementThrows) throw new Error(opts.placementThrows);
          if (opts.placementResult === false) return false;
          const win = byHwnd(hwnd);
          const normal = win.normalRect ?? win.rect;
          if (!buffer || !normal) return false;
          buffer.writeInt32LE(normal[0], 28);
          buffer.writeInt32LE(normal[1], 32);
          buffer.writeInt32LE(normal[2], 36);
          buffer.writeInt32LE(normal[3], 40);
          if (win.iconic === true) win.iconic = !opts.stayIconic;
          return true;
        };
      }
      if (signature.includes('ShowWindow')) {
        return (hwnd, command) => {
          calls.showWindow.push([hwnd, command]);
          if (opts.showWindowThrows) throw new Error(opts.showWindowThrows);
          const win = byHwnd(hwnd);
          if (win && command === 9) win.iconic = false;
          // 0.14.0: SW_SHOW makes a tray-hidden window visible again.
          if (win && command === 5) win.visible = true;
          return opts.showWindowResult !== false;
        };
      }
      if (signature.includes('BringWindowToTop')) {
        return (hwnd) => {
          calls.bringTop.push(hwnd);
          if (opts.bringTopThrows) throw new Error(opts.bringTopThrows);
          return opts.bringTopResult !== false;
        };
      }
      if (signature.includes('AttachThreadInput')) {
        return (attachTo, attachFrom, attach) => {
          calls.attaches.push([attachTo, attachFrom, attach]);
          if (attach === 1) {
            if (opts.attachThrows) throw new Error(opts.attachThrows);
            return opts.attachResult !== false;
          }
          if (opts.detachThrows) throw new Error(opts.detachThrows);
          return true;
        };
      }
      if (signature.includes('SwitchToThisWindow')) {
        return (hwnd) => {
          calls.switches.push(hwnd);
          if (opts.switchThrows) throw new Error(opts.switchThrows);
          if (opts.switchForeground !== undefined) foregroundHwnd = opts.switchForeground;
          return undefined;
        };
      }
      if (signature.includes('GetSystemMetrics')) {
        return (index) => {
          calls.metrics.push(index);
          if (opts.metricsThrow) throw new Error(opts.metricsThrow);
          if (index === 76) return VIRTUAL.x;
          if (index === 77) return VIRTUAL.y;
          if (index === 78) return VIRTUAL.width;
          if (index === 79) return VIRTUAL.height;
          return 0;
        };
      }
      if (signature.includes('GetWindowRect')) {
        return (hwnd, buffer) => {
          const rect = byHwnd(hwnd).rect ?? [0, 0, 800, 600];
          buffer.writeInt32LE(rect[0], 0);
          buffer.writeInt32LE(rect[1], 4);
          buffer.writeInt32LE(rect[2], 8);
          buffer.writeInt32LE(rect[3], 12);
          return true;
        };
      }
      if (signature.includes('FlashWindowEx')) {
        return (info) => {
          calls.flashes.push({ hwnd: info.hwnd, dwFlags: info.dwFlags, uCount: info.uCount, cbSize: info.cbSize });
          return opts.flashResult !== false;
        };
      }
      if (signature.includes('MessageBeep')) {
        return (code) => {
          calls.beeps.push(code);
          if (typeof opts.beepResult === 'function') return opts.beepResult(code);
          return opts.beepResult !== false;
        };
      }
      // 0.3.0 card: foreground query + activation.
      if (signature.includes('SetForegroundWindow')) {
        return (hwnd) => {
          calls.focuses.push(hwnd);
          const answer = Array.isArray(opts.focusSequence)
            ? opts.focusSequence[focusAttempt++] !== false
            : opts.focusResult !== false;
          if (answer) foregroundHwnd = hwnd;
          return answer;
        };
      }
      if (signature.includes('GetForegroundWindow')) {
        return () => {
          calls.foreground.push(foregroundHwnd);
          return foregroundHwnd;
        };
      }
      throw new Error(`unexpected user32 signature: ${signature}`);
    },
  };

  // kernel32 is loaded lazily and only for GetCurrentThreadId (attach step).
  const kernel32 = {
    func(signature) {
      calls.signatures.push(signature);
      if (signature.includes('GetCurrentThreadId')) {
        if (opts.threadIdThrows) return () => { throw new Error(opts.threadIdThrows); };
        return () => opts.currentThreadId ?? 4242;
      }
      throw new Error(`unexpected kernel32 signature: ${signature}`);
    },
  };

  const registerType = (name, value, alias) => {
    if (registry.types.has(name)) {
      calls.duplicateThrows += 1;
      throw new Error(`Duplicate type name '${name}'`);
    }
    registry.types.set(name, value);
    if (alias) registry.types.set(alias, value);
    return value;
  };

  const koffi = {
    load(target) {
      calls.loads += 1;
      calls.loadTarget = target;
      calls.loadTargets = [...(calls.loadTargets ?? []), target];
      if (/kernel32/i.test(String(target))) {
        calls.kernel32Loads += 1;
        if (opts.kernel32LoadError) throw new Error(opts.kernel32LoadError);
        return kernel32;
      }
      return user32;
    },
    struct(name, fields) {
      calls.struct = { name, fields };
      calls.registrations += 1;
      return registerType(name, { kind: 'struct', name, fields });
    },
    sizeof() {
      return 32;
    },
    proto(signature) {
      calls.proto = signature;
      calls.registrations += 1;
      const name = /(\w+)\s*\(/.exec(String(signature))?.[1] ?? String(signature);
      return registerType(name, { kind: 'proto', name, signature }, String(signature));
    },
    // koffi.type() looks a name (or a full signature) back up in the registry.
    type(spec) {
      return registry.types.get(String(spec)) ?? null;
    },
    pointer(type) {
      return { type };
    },
    register(fn) {
      return fn;
    },
    unregister() {
      calls.unregistered += 1;
    },
    errno() {
      return 0;
    },
  };

  const loader = (candidatePath) => {
    calls.paths.push(candidatePath);
    if (opts.loadError) throw new Error(opts.loadError);
    return koffi;
  };
  return { loader, calls, koffi, registry };
}

const DSH_WINDOW = (hwnd = 987086) => ({
  hwnd,
  pid: 13480,
  title: '回顾dsh消息提醒插件进度 — DeepSeek Harness',
  className: 'Chrome_WidgetWin_1',
  visible: true,
  rect: [0, 0, 1200, 800],
});

// --- 0: both backends unavailable -------------------------------------------
{
  const p = presenter(electronMissing);
  const status = p.electronStatus();
  check('unavailable: available=false', status.available === false, JSON.stringify(status));
  check('unavailable: error recorded', typeof status.error === 'string' && status.error.length > 0, status.error);
  const flash = await p.flash(true);
  check('unavailable: flash not ok', flash.ok === false && Boolean(flash.error), JSON.stringify(flash));
  check('unavailable: backend none', flash.backend === 'none', String(flash.backend));
  const sound = p.playBeep();
  check('unavailable: sound silent', sound.mode === 'silent' && sound.ok === false, JSON.stringify(sound));
  const listed = p.listWindows();
  check('unavailable: windows empty + error', listed.windows.length === 0 && Boolean(listed.error), JSON.stringify(listed.error));
  const native = p.nativeStatus();
  check('unavailable: native status false + koffiPath null', native.available === false && native.koffiPath === null, JSON.stringify(native));
  check('unavailable: native error keeps koffi evidence', /koffi unavailable/.test(String(native.error)), String(native.error));
  check('unavailable: no throw on getState', typeof p.getState() === 'object', 'state ok');
}

// --- 1: focused window wins over a bigger visible one ------------------------
{
  const hiddenBig = makeWin({ id: 1, title: 'hidden-big', visible: false, width: 1600, height: 1200 });
  const visibleBig = makeWin({ id: 2, title: 'DSH', width: 1200, height: 800 });
  const focusedSmall = makeWin({ id: 3, title: 'focused-small', focused: true, width: 400, height: 300 });
  const p = presenter(() => makeElectron([hiddenBig, visibleBig, focusedSmall]));

  const status = p.electronStatus();
  check('available: available=true', status.available === true && status.error === null, JSON.stringify(status));

  const listed = p.listWindows();
  check('listWindows: three windows', listed.windows.length === 3, JSON.stringify(listed.windows.map((w) => w.id)));
  check(
    'listWindows: bounds + visibility reported',
    listed.windows[0].visible === false &&
      listed.windows[1].visible === true &&
      listed.windows[1].bounds.width === 1200 &&
      listed.windows[1].bounds.height === 800,
    JSON.stringify(listed.windows[1]),
  );

  const flash = await p.flash(true);
  check('flash(on): ok', flash.ok === true, JSON.stringify(flash));
  check('flash(on): backend electron', flash.backend === 'electron', String(flash.backend));
  check('flash(on): targeted focused window', focusedSmall.calls.flash.join(',') === 'true', JSON.stringify(focusedSmall.calls.flash));
  check('flash(on): big visible window untouched', visibleBig.calls.flash.length === 0, JSON.stringify(visibleBig.calls.flash));
  check('flash(on): hidden window untouched', hiddenBig.calls.flash.length === 0, JSON.stringify(hiddenBig.calls.flash));
  const target = p.getState().target;
  check('state.target: id + reason', target?.id === 3 && target?.reason === 'focused', JSON.stringify(target));

  const stop = await p.flash(false);
  check('flash(off): ok and stops same window', stop.ok === true && focusedSmall.calls.flash.join(',') === 'true,false', JSON.stringify(focusedSmall.calls.flash));

  // --- beep: webaudio happy path ---
  const sound = p.playBeep();
  check('beep: mode webaudio', sound.mode === 'webaudio', JSON.stringify(sound));
  check('beep: executeJavaScript with userGesture', focusedSmall.calls.js === 1 && focusedSmall.calls.userGesture === true, JSON.stringify(focusedSmall.calls));
  await tick();
  check('beep: confirmed after renderer replied ok', p.getState().lastSound.confirmed === true, JSON.stringify(p.getState().lastSound));
  check('beep: no shell fallback used', p.getState().lastSound.mode === 'webaudio', JSON.stringify(p.getState().lastSound));
}

// --- 2: no focused window -> largest visible window --------------------------
{
  const hiddenBig = makeWin({ id: 1, visible: false, width: 1600, height: 1200 });
  const visibleSmall = makeWin({ id: 2, width: 800, height: 600 });
  const visibleBig = makeWin({ id: 3, width: 1200, height: 900 });
  const p = presenter(() => makeElectron([hiddenBig, visibleSmall, visibleBig]));
  const flash = await p.flash(true);
  check('fallback: largest visible chosen', flash.ok === true && visibleBig.calls.flash.join(',') === 'true', JSON.stringify(visibleBig.calls.flash));
  check('fallback: reason largest-visible', p.getState().target?.reason === 'largest-visible', JSON.stringify(p.getState().target));
  check('fallback: hidden bigger window untouched', hiddenBig.calls.flash.length === 0, JSON.stringify(hiddenBig.calls.flash));
}

// --- 3: no visible window -> no-window, never forced visible ----------------
{
  const hidden = makeWin({ id: 1, visible: false, width: 1200, height: 900 });
  const p = presenter(() => makeElectron([hidden]));
  const flash = await p.flash(true);
  check('no-window: ok=false', flash.ok === false, JSON.stringify(flash));
  check('no-window: error says no-window', flash.error === 'no-window', String(flash.error));
  check('no-window: flashFrame not called', hidden.calls.flash.length === 0, JSON.stringify(hidden.calls.flash));
  check('no-window: window still hidden', hidden.isVisible() === false, String(hidden.isVisible()));
  check('no-window: target cleared', p.getState().target === null, JSON.stringify(p.getState().target));
  // beep still tries the shell fallback
  const sound = p.playBeep();
  check('no-window: sound falls back to beep', sound.mode === 'beep', JSON.stringify(sound));
}

// --- 4: flashFrame throws -> recorded, not propagated -----------------------
{
  const win = makeWin({ id: 7, flashError: 'Object has been destroyed' });
  const p = presenter(() => makeElectron([win]));
  const flash = await p.flash(true);
  check('flash throws: ok=false', flash.ok === false, JSON.stringify(flash));
  check('flash throws: error message kept', /Object has been destroyed/.test(String(flash.error)), String(flash.error));
  check('flash throws: lastFlash in state', p.getState().lastFlash?.ok === false, JSON.stringify(p.getState().lastFlash));
}

// --- 5: webaudio rejects -> shell.beep --------------------------------------
{
  let beeped = 0;
  const win = makeWin({ id: 8, beepError: 'renderer gone' });
  const p = presenter(() => makeElectron([win], { shellBeep: () => { beeped += 1; } }));
  p.playBeep();
  await tick();
  await tick();
  check('beep rejects: falls back to shell.beep', beeped === 1, `beeped=${beeped}`);
  check('beep rejects: mode beep recorded', p.getState().lastSound?.mode === 'beep', JSON.stringify(p.getState().lastSound));
}

// --- 6: webaudio suspended -> shell.beep ------------------------------------
{
  let beeped = 0;
  const win = makeWin({ id: 9, beepReply: 'suspended' });
  const p = presenter(() => makeElectron([win], { shellBeep: () => { beeped += 1; } }));
  p.playBeep();
  await tick();
  await tick();
  check('beep suspended: shell.beep used', beeped === 1 && p.getState().lastSound?.mode === 'beep', JSON.stringify(p.getState().lastSound));
}

// --- 7: webaudio fails and no shell -> silent -------------------------------
{
  const win = makeWin({ id: 10, beepError: 'no renderer audio' });
  const p = presenter(() => makeElectron([win], { shellBeep: null }));
  p.playBeep();
  await tick();
  await tick();
  const sound = p.getState().lastSound;
  check('beep fails: mode silent', sound?.mode === 'silent' && sound?.ok === false, JSON.stringify(sound));
  check('beep fails: error recorded', Boolean(sound?.error), String(sound?.error));
}

// --- 8: executeJavaScript throws synchronously -> shell.beep ---------------
{
  let beeped = 0;
  const win = makeWin({ id: 11, beepSyncThrow: 'webContents is destroyed' });
  const p = presenter(() => makeElectron([win], { shellBeep: () => { beeped += 1; } }));
  const sound = p.playBeep();
  check('beep sync throw: switched to beep', sound.mode === 'beep' && beeped === 1, JSON.stringify(sound));
}

// --- 9: native backend flashes + beeps (electron missing, koffi present) ----
{
  const { loader, calls } = makeKoffiLoader({ windows: [DSH_WINDOW(4242)], foregroundHwnd: 4242 });
  const p = createPresenter({ electronLoader: electronMissing, koffiLoader: loader });

  const status = p.nativeStatus();
  check('native: available', status.available === true && typeof status.koffiPath === 'string', JSON.stringify(status));
  check('native: reports the koffi candidate used', calls.paths.length >= 1 && calls.paths[0] === status.koffiPath, JSON.stringify(calls.paths));

  const flash = await p.flash(true);
  check('native: flash ok', flash.ok === true && flash.backend === 'native', JSON.stringify(flash));
  const started = calls.flashes[0] ?? {};
  check(
    'native: FLASHWINFO cbSize=32, flags=ALL|TIMER(0x07), uCount=3, hwnd',
    started.cbSize === 32 && started.dwFlags === 0x07 && started.uCount === 3 && started.hwnd === 4242,
    JSON.stringify(started),
  );
  check(
    'native: target window + reason',
    p.getState().target?.hwnd === 4242 && p.getState().target?.backend === 'native' && p.getState().target?.reason === 'title-match',
    JSON.stringify(p.getState().target),
  );

  const stop = await p.flash(false);
  const stopped = calls.flashes[1] ?? {};
  check('native: stop sends FLASHW_STOP on same hwnd', stop.ok === true && stopped.dwFlags === 0 && stopped.hwnd === 4242, JSON.stringify(stopped));

  const sound = p.playBeep();
  check('native: beep = MessageBeep(0x40)', sound.mode === 'native' && sound.ok === true && calls.beeps[0] === 0x40, JSON.stringify(sound));
  check('native: enum callback unregistered', calls.unregistered === calls.enumCalls && calls.enumCalls >= 1, JSON.stringify(calls));

  p.nativeStatus();
  p.nativeStatus();
  check('native: koffi loaded once (result cached)', calls.loads === 1, `loads=${calls.loads}`);
  check('native: declared struct + proto', calls.struct?.name === 'DshNoticeFlashInfo' && /EnumWindowsProc/.test(String(calls.proto)), JSON.stringify(calls.struct));

  // 0.3.0: card helpers on the same backend.
  const fg = p.foregroundWindow();
  check('native: foregroundWindow reports the HWND', fg.ok === true && fg.hwnd === 4242, JSON.stringify(fg));
  const bounds = p.windowBounds(4242);
  check('native: windowBounds returns a width/height rect', bounds.ok === true && bounds.rect?.width === 1200 && bounds.rect?.height === 800, JSON.stringify(bounds));
  check('native: windowBounds rejects a stale handle', p.windowBounds(999).ok === false && p.windowBounds(999).error === 'stale-hwnd', JSON.stringify(p.windowBounds(999)));
  const focus = p.focusWindow(4242);
  check('native: focusWindow calls SetForegroundWindow', focus.ok === true && calls.focuses[0] === 4242, JSON.stringify(focus));
  check('native: focusWindow rejects a bad handle', p.focusWindow(null).ok === false, JSON.stringify(p.focusWindow(null)));
}

// --- 10: koffi candidate path order ----------------------------------------
{
  const previousEnv = process.env.DSH_KOFFI_PATH;
  const previousExecPath = process.execPath;
  const hadResourcesPath = Object.prototype.hasOwnProperty.call(process, 'resourcesPath');
  const previousResourcesPath = process.resourcesPath;
  process.env.DSH_KOFFI_PATH = 'C:/custom/koffi/index.cjs';
  // Point the process-global seams at fixtures so the candidate list below is
  // deterministic and carries no real install paths from this machine.
  process.resourcesPath = 'C:\\res';
  process.execPath = 'C:\\fake\\node.exe';
  // A loader that always fails walks the whole candidate list (a successful
  // load would stop at the first hit, which is the point of the order).
  const tried = [];
  const p = createPresenter({
    koffiLoader: (candidatePath) => {
      tried.push(candidatePath);
      throw new Error('absent');
    },
  });
  p.nativeStatus();
  const first = tried[0];
  const last = tried[tried.length - 1];
  check('paths: DSH_KOFFI_PATH honoured first', first === 'C:/custom/koffi/index.cjs', String(first));
  check(
    'paths: process.resourcesPath candidate sits second',
    tried[1] === 'C:\\res\\app.asar.unpacked\\dsh\\node_modules\\koffi\\index.cjs',
    String(tried[1]),
  );
  check(
    'paths: process.execPath candidate is the last resort',
    last === 'C:\\fake\\resources\\app.asar.unpacked\\dsh\\node_modules\\koffi\\index.cjs',
    String(last),
  );
  check('paths: exactly three candidates, no fallback', tried.length === 3, JSON.stringify(tried));
  if (previousEnv === undefined) delete process.env.DSH_KOFFI_PATH;
  else process.env.DSH_KOFFI_PATH = previousEnv;
  process.execPath = previousExecPath;
  if (hadResourcesPath) process.resourcesPath = previousResourcesPath;
  else delete process.resourcesPath;
}

// --- 11: runtime facts are truthful ----------------------------------------
{
  const p = presenter(electronMissing);
  const runtime = p.runtimeStatus();
  check('runtime: node string', typeof runtime.node === 'string' && runtime.node.length > 0, JSON.stringify(runtime));
  check('runtime: platform + arch match this process', runtime.platform === process.platform && runtime.arch === process.arch, JSON.stringify(runtime));
  check('runtime: electron is null in plain node', runtime.electron === null, String(runtime.electron));
  check('runtime: electronRunAsNode boolean', typeof runtime.electronRunAsNode === 'boolean', String(runtime.electronRunAsNode));
  check('runtime: execPath string', typeof runtime.execPath === 'string' && runtime.execPath.length > 0, String(runtime.execPath));
}

// --- 12: koffi loads but no DSH window -> no-window ------------------------
{
  const { loader, calls } = makeKoffiLoader({
    windows: [{ hwnd: 11, pid: 22, title: 'Notepad', className: 'Notepad', visible: true, rect: [0, 0, 400, 300] }],
  });
  const p = createPresenter({ electronLoader: electronMissing, koffiLoader: loader });
  const flash = await p.flash(true);
  check('native no-window: ok=false, backend names native (it did try)', flash.ok === false && flash.backend === 'native', JSON.stringify(flash));
  check('native no-window: reason exactly no-window', flash.error === 'no-window', String(flash.error));
  check('native no-window: nothing flashed', calls.flashes.length === 0, JSON.stringify(calls.flashes));
  check('native no-window: target cleared', p.getState().target === null, JSON.stringify(p.getState().target));
}

// --- 13: koffi cannot load -> backend none --------------------------------
{
  const p = createPresenter({ electronLoader: electronMissing, koffiLoader: failKoffi });
  const status = p.nativeStatus();
  check('koffi fail: available=false, koffiPath=null', status.available === false && status.koffiPath === null, JSON.stringify(status));
  check(
    'koffi fail: error keeps candidate evidence',
    /koffi unavailable/.test(String(status.error)) &&
      /process\.execPath: koffi not available in this simulation/.test(String(status.error)),
    String(status.error),
  );
  const flash = await p.flash(true);
  check('koffi fail: backend none, reason names electron first', flash.backend === 'none' && /electron unavailable/.test(String(flash.error)), String(flash.error));
  const sound = p.playBeep();
  check('koffi fail: sound silent', sound.mode === 'silent' && sound.ok === false, JSON.stringify(sound));
}

// --- 14: native window priority + beep fallback code ----------------------
{
  const { loader, calls } = makeKoffiLoader({
    windows: [
      { hwnd: 100, pid: process.pid, title: 'host', className: 'Chrome_WidgetWin_1', visible: true, rect: [0, 0, 300, 200] },
      DSH_WINDOW(200),
    ],
    beepResult: (code) => code !== 0x40, // first code fails, second succeeds
  });
  const p = createPresenter({ electronLoader: electronMissing, koffiLoader: loader });
  const flash = await p.flash(true);
  check(
    'native pick: own-process window wins',
    flash.ok === true && p.getState().target?.hwnd === 100 && p.getState().target?.reason === 'self-process',
    JSON.stringify(p.getState().target),
  );
  const sound = p.playBeep();
  check(
    'native beep: falls back to 0xFFFFFFFF',
    sound.ok === true && sound.mode === 'native' && calls.beeps.join(',') === '64,4294967295',
    JSON.stringify(calls.beeps),
  );
}

// --- 15: no class-name fallback: a Chrome window is never DSH --------------
// 0.3.2 / DECISIONS D10: `className === 'Chrome_WidgetWin_1'` fits every Chrome
// and Edge window, so the old third rule is deleted. A foreign Chrome window
// must leave us with no window at all instead of flashing the wrong one.
{
  const { loader, calls } = makeKoffiLoader({
    windows: [{ hwnd: 300, pid: 5, title: 'no hint here', className: 'Chrome_WidgetWin_1', visible: true, rect: [0, 0, 900, 700] }],
  });
  const p = createPresenter({ electronLoader: electronMissing, koffiLoader: loader });
  const flash = await p.flash(true);
  check('native pick: foreign Chrome window is not a fallback', flash.ok === false && flash.error === 'no-window', JSON.stringify(flash));
  check('native pick: foreign Chrome window never flashed', calls.flashes.length === 0, JSON.stringify(calls.flashes));
  check('native pick: no target recorded for a foreign window', p.getState().target === null, JSON.stringify(p.getState().target));
}

// --- 15a: a hidden own-process window is still ours (2026-11-26 regression) --
// Real machine: DSH main window hwnd 132798, pid 5124 (= host process), title
// "... — DeepSeek Harness", IsWindowVisible=false (tray). The old rule skipped
// every hidden window, then flashed "任务 - 效能平台 - Google Chrome" instead.
{
  const hiddenHost = {
    hwnd: 132798,
    pid: process.pid,
    title: '每日定时更新知识库任务 — DeepSeek Harness',
    className: 'Chrome_WidgetWin_1',
    visible: false,
    rect: [0, 0, 1600, 1000],
  };
  const chrome = { hwnd: 67630, pid: 424242, title: '任务 - 效能平台 - Google Chrome', className: 'Chrome_WidgetWin_1', visible: true, rect: [0, 0, 99, 93] };
  const { loader, calls } = makeKoffiLoader({ windows: [chrome, hiddenHost] });
  const p = createPresenter({ electronLoader: electronMissing, koffiLoader: loader });
  const flash = await p.flash(true);
  const target = p.getState().target;
  check('hidden self-process: still picks the host window', target?.hwnd === 132798 && target?.reason === 'self-process', JSON.stringify(target));
  check('hidden self-process: target.visible is false', target?.visible === false, JSON.stringify(target));
  check('hidden self-process: flash is still ok (no throw)', flash.ok === true && flash.backend === 'native', JSON.stringify(flash));
  check('hidden self-process: flashSkipped names the reason', flash.flashSkipped === 'target-hidden', String(flash.flashSkipped));
  check('hidden self-process: lastFlash carries flashSkipped', p.getState().lastFlash?.flashSkipped === 'target-hidden', JSON.stringify(p.getState().lastFlash));
  check('hidden self-process: flashed the host, never Chrome', calls.flashes.length === 1 && calls.flashes[0].hwnd === 132798, JSON.stringify(calls.flashes));

  // A STOP must not re-derive visibility (the window is still hidden) and must
  // go to the same hwnd, without inventing a second flashSkipped.
  const stop = await p.flash(false);
  const stopped = calls.flashes[1] ?? {};
  check('hidden self-process: stop reuses the hidden hwnd', stop.ok === true && stopped.dwFlags === 0 && stopped.hwnd === 132798, JSON.stringify(stopped));
  check('hidden self-process: stop keeps visible=false', p.getState().target?.visible === false, JSON.stringify(p.getState().target));
  check('hidden self-process: stop has no flashSkipped', stop.flashSkipped === null, String(stop.flashSkipped));
}

// --- 15b: inside one group, visible beats bigger ----------------------------
{
  const hiddenBig = {
    hwnd: 700,
    pid: process.pid,
    title: 'host-hidden-big',
    className: 'Chrome_WidgetWin_1',
    visible: false,
    rect: [0, 0, 2000, 1500],
  };
  const visibleSmall = {
    hwnd: 701,
    pid: process.pid,
    title: 'host-visible-small',
    className: 'Chrome_WidgetWin_1',
    visible: true,
    rect: [0, 0, 800, 600],
  };
  const { loader } = makeKoffiLoader({ windows: [hiddenBig, visibleSmall] });
  const p = createPresenter({ electronLoader: electronMissing, koffiLoader: loader });
  const flash = await p.flash(true);
  check('own group: visible window wins over a bigger hidden one', p.getState().target?.hwnd === 701, JSON.stringify(p.getState().target));
  check('own group: visible target reports visible=true', p.getState().target?.visible === true && flash.flashSkipped === null, JSON.stringify({ target: p.getState().target, skipped: flash.flashSkipped }));
}

// --- 15c: title hint also accepts a hidden window --------------------------
{
  const hiddenDsh = {
    hwnd: 710,
    pid: 9001,
    title: '别的进程 — DeepSeek Harness',
    className: 'Chrome_WidgetWin_1',
    visible: false,
    rect: [0, 0, 1200, 800],
  };
  const { loader, calls } = makeKoffiLoader({ windows: [hiddenDsh] });
  const p = createPresenter({ electronLoader: electronMissing, koffiLoader: loader });
  const flash = await p.flash(true);
  check('title hint: hidden DSH window is still a title match', p.getState().target?.reason === 'title-match' && p.getState().target?.hwnd === 710, JSON.stringify(p.getState().target));
  check('title hint: hidden title match reports flashSkipped', flash.ok === true && flash.flashSkipped === 'target-hidden' && calls.flashes[0]?.hwnd === 710, JSON.stringify({ flash, flashes: calls.flashes }));
}

// --- 16: all MessageBeep codes fail -> silent ----------------------------
{
  const { loader, calls } = makeKoffiLoader({ windows: [DSH_WINDOW(500)], beepResult: () => false });
  const p = createPresenter({ electronLoader: electronMissing, koffiLoader: loader });
  const sound = p.playBeep();
  check('native beep: silent when every code fails', sound.mode === 'silent' && sound.ok === false && calls.beeps.length === 2, JSON.stringify(sound));
}

// --- 17: chain falls through electron -> native --------------------------
{
  const { loader } = makeKoffiLoader({ windows: [DSH_WINDOW(600)] });
  const hidden = makeWin({ id: 1, visible: false });
  const p = createPresenter({ electronLoader: () => makeElectron([hidden]), koffiLoader: loader });
  const flash = await p.flash(true);
  check('chain: electron has no window -> native flashes', flash.ok === true && flash.backend === 'native', JSON.stringify(flash));
  check('chain: hidden electron window untouched', hidden.calls.flash.length === 0, JSON.stringify(hidden.calls.flash));
}

// --- 18: minimized window -> rcNormalPosition (2026-11-27 real machine) ----
// The owner's DSH lives on screen 2 (1920,81 1920x1080). Minimized, GetWindowRect
// answered (-32000,-32000,160x28), which is on no monitor, so getDisplayMatching
// picked the primary screen. rcNormalPosition is the screen the window returns to.
{
  const win = DSH_WINDOW(700);
  win.iconic = true;
  win.rect = [-32000, -32000, -31840, -31972]; // the sentinel
  win.normalRect = [1920, 81, 3840, 1161]; // screen 2
  const { loader, calls } = makeKoffiLoader({
    windows: [win],
    virtualScreen: { x: 0, y: 0, width: 3840, height: 1161 },
  });
  const p = createPresenter({ electronLoader: electronMissing, koffiLoader: loader });

  const bounds = p.windowBounds(700);
  check('minimized: rcNormalPosition used, sentinel bypassed', bounds.ok === true && bounds.source === 'normal-position', JSON.stringify(bounds));
  check(
    'minimized: anchor is the restore rect on screen 2',
    bounds.rect?.x === 1920 && bounds.rect?.y === 81 && bounds.rect?.width === 1920 && bounds.rect?.height === 1080,
    JSON.stringify(bounds.rect),
  );
  check('minimized: window flagged iconic', bounds.iconic === true, JSON.stringify(bounds));
  check('minimized: GetWindowPlacement length preset to sizeof', calls.placementLength === 44, String(calls.placementLength));
  check('minimized: GetWindowRect not consulted for the anchor', calls.placementCalls === 1, `placement=${calls.placementCalls}`);
}

// --- 19: placement refused -> last usable rectangle from the cache ----------
{
  const win = DSH_WINDOW(701);
  win.rect = [1920, 81, 3840, 1161]; // what the window reports while visible
  win.normalRect = [1920, 81, 3840, 1161];
  const { loader } = makeKoffiLoader({
    windows: [win],
    placementResult: false,
    virtualScreen: { x: 0, y: 0, width: 3840, height: 1161 },
  });
  const p = createPresenter({ electronLoader: electronMissing, koffiLoader: loader });

  const visible = p.windowBounds(701);
  check('cache: visible window seeds source=rect', visible.ok === true && visible.source === 'rect', JSON.stringify(visible));

  win.iconic = true;
  win.rect = [-32000, -32000, -31840, -31972];
  const minimized = p.windowBounds(701);
  check('cache: minimized + no placement falls back to cached', minimized.ok === true && minimized.source === 'cached', JSON.stringify(minimized));
  check(
    'cache: cached anchor keeps the screen 2 rectangle',
    minimized.rect?.x === 1920 && minimized.rect?.width === 1920,
    JSON.stringify(minimized.rect),
  );
}

// --- 20: no usable anchor at all -> source none, card decides --------------
{
  const win = DSH_WINDOW(702);
  win.rect = [-32000, -32000, -31840, -31972]; // sentinel, not minimal per Windows
  const { loader } = makeKoffiLoader({ windows: [win], placementResult: false });
  const p = createPresenter({ electronLoader: electronMissing, koffiLoader: loader });
  const bounds = p.windowBounds(702);
  check('offscreen: sentinel yields ok=false + source none', bounds.ok === false && bounds.source === 'none', JSON.stringify(bounds));
  check('offscreen: reason names the size rule', /rect-too-small/.test(String(bounds.error)), String(bounds.error));

  const big = DSH_WINDOW(703);
  big.rect = [9000, 9000, 10000, 10300]; // big, but on no monitor
  const second = makeKoffiLoader({ windows: [big], virtualScreen: { x: 0, y: 0, width: 3840, height: 1161 } });
  const q = createPresenter({ electronLoader: electronMissing, koffiLoader: second.loader });
  const far = q.windowBounds(703);
  check('offscreen: off-monitor rect rejected', far.ok === false && far.source === 'none', JSON.stringify(far));
  check('offscreen: reason names the offscreen rule', /rect-offscreen/.test(String(far.error)), String(far.error));
}

// --- 21: focus escalation chain (2026-11-27 foreground lock) --------------
{
  // (a) SetForegroundWindow refused, succeeds while attached to the foreground
  //     thread -> via 'attach-input', and the detach must always happen.
  const { loader, calls } = makeKoffiLoader({
    windows: [DSH_WINDOW(710)],
    foregroundHwnd: 555,
    focusSequence: [false, true],
    windowThreadId: 7788,
    currentThreadId: 4242,
  });
  const p = createPresenter({ electronLoader: electronMissing, koffiLoader: loader });
  const attached = p.focusWindow(710);
  check('focus: attach-input wins after a refused first try', attached.ok === true && attached.via === 'attach-input', JSON.stringify(attached));
  check('focus: kernel32 loaded once for GetCurrentThreadId', calls.kernel32Loads === 1, `kernel32Loads=${calls.kernel32Loads}`);
  check(
    'focus: attach uses foreground thread + this thread',
    JSON.stringify(calls.attaches) === JSON.stringify([[7788, 4242, 1], [7788, 4242, 0]]),
    JSON.stringify(calls.attaches),
  );
  check('focus: BringWindowToTop on the target', calls.bringTop.join(',') === '710', JSON.stringify(calls.bringTop));
  check('focus: steps recorded', Array.isArray(attached.steps) && attached.steps.includes('setforeground-false'), JSON.stringify(attached.steps));
}

{
  // (b) A throwing middle call still detaches (dangling attach would tie input queues).
  const { loader, calls } = makeKoffiLoader({
    windows: [DSH_WINDOW(711)],
    foregroundHwnd: 555,
    focusSequence: [false, false],
    bringTopThrows: 'boom',
  });
  const p = createPresenter({ electronLoader: electronMissing, koffiLoader: loader });
  const result = p.focusWindow(711);
  const detaches = calls.attaches.filter((call) => call[2] === 0).length;
  check('focus: throwing BringWindowToTop does not swallow the error', result.ok === false, JSON.stringify(result));
  check('focus: detach ran on the exception path', calls.attaches.length === 2 && detaches === 1, JSON.stringify(calls.attaches));
  check('focus: attach error recorded', /BringWindowToTop threw/.test(String(result.attach?.error)), JSON.stringify(result.attach));
}

{
  // (c) AttachThreadInput refused -> SwitchToThisWindow, verified by foreground hwnd.
  const { loader, calls } = makeKoffiLoader({
    windows: [DSH_WINDOW(712)],
    foregroundHwnd: 555,
    focusSequence: [false, false],
    attachResult: false,
    switchForeground: 712,
  });
  const p = createPresenter({ electronLoader: electronMissing, koffiLoader: loader });
  const result = p.focusWindow(712);
  check('focus: switch-to-this is the last resort', result.ok === true && result.via === 'switch-to-this', JSON.stringify(result));
  check('focus: SwitchToThisWindow called once', calls.switches.join(',') === '712', JSON.stringify(calls.switches));
  check('focus: success verified via GetForegroundWindow', result.verified === 'foreground-hwnd', JSON.stringify(result.verified));
  check('focus: no attach when AttachThreadInput refuses', calls.attaches.length === 1, JSON.stringify(calls.attaches));
}

{
  // (d) Everything refused -> ok:false, via 'none', no UI and no sound here.
  const { loader, calls } = makeKoffiLoader({
    windows: [DSH_WINDOW(713)],
    foregroundHwnd: 555,
    focusSequence: [false, false],
    attachResult: false,
  });
  const p = createPresenter({ electronLoader: electronMissing, koffiLoader: loader });
  const result = p.focusWindow(713);
  check('focus: total failure reports via none', result.ok === false && result.via === 'none', JSON.stringify(result));
  check('focus: failure explains the foreground lock', /foreground lock/.test(String(result.error)), String(result.error));
  check('focus: nothing played a sound', calls.beeps.length === 0, JSON.stringify(calls.beeps));

  const stale = p.focusWindow(999);
  check('focus: stale handle keeps via none', stale.ok === false && stale.via === 'none' && stale.error === 'stale-hwnd', JSON.stringify(stale));
}

{
  // (e) A minimized target is restored before activation.
  const win = DSH_WINDOW(714);
  win.iconic = true;
  win.normalRect = [100, 100, 900, 700];
  const { loader, calls } = makeKoffiLoader({ windows: [win], foregroundHwnd: 555, focusSequence: [true] });
  const p = createPresenter({ electronLoader: electronMissing, koffiLoader: loader });
  const result = p.focusWindow(714);
  check('focus: minimized -> restore + setforeground', result.ok === true && result.via === 'restore+setforeground', JSON.stringify(result));
  check('focus: ShowWindow(SW_RESTORE=9) called first', JSON.stringify(calls.showWindow) === JSON.stringify([[714, 9]]), JSON.stringify(calls.showWindow));
}

{
  // 0.14.0: a tray-minimized DSH is hidden (Electron hide()), not iconic.
  // SW_RESTORE does nothing there; Step 1.5 must SW_SHOW it first and the
  // success via gains the 'show+' prefix.
  const win = DSH_WINDOW(716);
  win.visible = false;
  const { loader, calls } = makeKoffiLoader({ windows: [win], foregroundHwnd: 555, focusSequence: [true] });
  const p = createPresenter({ electronLoader: electronMissing, koffiLoader: loader });
  const result = p.focusWindow(716);
  check('focus: hidden window -> show + setforeground', result.ok === true && result.via === 'show+setforeground', JSON.stringify(result));
  check('focus: hidden window got SW_SHOW(5), no restore', JSON.stringify(calls.showWindow) === JSON.stringify([[716, 5]]), JSON.stringify(calls.showWindow));
  check('focus: show step recorded', result.steps[0] === 'show' && result.steps[1] === 'setforeground', JSON.stringify(result.steps));
  check('focus: SW_SHOW made the stub window visible again', win.visible === true, String(win.visible));
}

{
  // 0.14.0: a throwing SW_SHOW must not break the chain and must not claim
  // the 'show+' prefix (the window was not actually shown).
  const win = DSH_WINDOW(717);
  win.visible = false;
  const { loader } = makeKoffiLoader({ windows: [win], foregroundHwnd: 555, focusSequence: [true], showWindowThrows: 'boom' });
  const p = createPresenter({ electronLoader: electronMissing, koffiLoader: loader });
  const result = p.focusWindow(717);
  check('focus: throwing SW_SHOW stays in steps without show+ prefix', result.ok === true && result.via === 'setforeground' && result.steps.includes('show-threw(boom)'), JSON.stringify(result));
}

{
  // (f) IsIconic throwing must not break the visible path.
  const { loader } = makeKoffiLoader({ windows: [DSH_WINDOW(715)], isIconicThrows: 'boom' });
  const p = createPresenter({ electronLoader: electronMissing, koffiLoader: loader });
  const bounds = p.windowBounds(715);
  check('minimized: IsIconic throwing falls back to the plain rect', bounds.ok === true && bounds.source === 'rect', JSON.stringify(bounds));
}

// --- D1: koffi type registration is idempotent inside one process -----------
{
  // Saving lib/presenter.js behind the junction reloads the plugin inside the
  // same DSH process, but koffi keeps the type names it already declared.
  // Re-registering them throws "Duplicate type name" and used to kill
  // flash/beep/window-picking until DSH restarted.
  const shared = makeKoffiLoader({ windows: [DSH_WINDOW(4242)], foregroundHwnd: 4242 });

  const first = createPresenter({ electronLoader: electronMissing, koffiLoader: shared.loader });
  const firstNative = first.nativeStatus();
  const firstFlash = await first.flash(true);
  const firstSound = first.playBeep();
  check(
    'D1: first presenter registers the types fresh and flashes/beeps',
    firstNative.available === true && firstNative.typeSource === 'fresh' && firstNative.builds === 1 &&
      firstFlash.ok === true && firstFlash.backend === 'native' &&
      firstSound.mode === 'native' && firstSound.ok === true,
    JSON.stringify({ native: firstNative, flash: firstFlash, sound: firstSound }),
  );

  // Second presenter on the same koffi module: the Symbol.for() cache hands
  // back the handles, so no second struct()/proto() call reaches koffi at all.
  const second = createPresenter({ electronLoader: electronMissing, koffiLoader: shared.loader });
  const secondNative = second.nativeStatus();
  const secondFlash = await second.flash(true);
  const secondSound = second.playBeep();
  check(
    'D1: second presenter reuses the cached handles (no duplicate type name)',
    secondNative.available === true && secondNative.typeSource === 'reused' && secondNative.builds === 2 &&
      shared.calls.registrations === 2 && shared.calls.duplicateThrows === 0,
    JSON.stringify({
      native: secondNative,
      registrations: shared.calls.registrations,
      duplicateThrows: shared.calls.duplicateThrows,
    }),
  );
  check(
    'D1: flash and sound still work on the second native backend',
    secondFlash.ok === true && secondFlash.backend === 'native' &&
      secondSound.mode === 'native' && secondSound.ok === true &&
      shared.calls.flashes.length === 2 && shared.calls.beeps.length === 2,
    JSON.stringify({ flashes: shared.calls.flashes.length, beeps: shared.calls.beeps.length }),
  );

  // Hard case: the registry still holds both names (a 0.10.x build already ran,
  // or this copy was reloaded from another URL) while the handle cache is gone.
  // Both registrations throw duplicate and both must recover via koffi.type().
  delete shared.koffi[Symbol.for('dsh-notice-helper.koffi.types')];
  const third = createPresenter({ electronLoader: electronMissing, koffiLoader: shared.loader });
  const thirdNative = third.nativeStatus();
  const thirdFlash = await third.flash(true);
  const thirdSound = third.playBeep();
  check(
    'D1: duplicate registrations recover through koffi.type()',
    thirdNative.available === true && thirdNative.typeSource === 'recovered' &&
      shared.calls.duplicateThrows === 2,
    JSON.stringify({ native: thirdNative, duplicateThrows: shared.calls.duplicateThrows }),
  );
  check(
    'D1: the recovered backend still flashes and beeps',
    thirdFlash.ok === true && thirdFlash.backend === 'native' &&
      thirdSound.mode === 'native' && thirdSound.ok === true,
    JSON.stringify({ flash: thirdFlash, sound: thirdSound }),
  );

  // Worst case: duplicate and no way to look the type back up. This must
  // degrade to "native unavailable" with the real reason, never throw out of
  // createPresenter (flash then reports the miss instead of crashing).
  const stale = makeKoffiLoader({ windows: [DSH_WINDOW(4242)] });
  stale.registry.types.set('DshNoticeFlashInfo', { kind: 'struct' });
  stale.registry.types.set('EnumWindowsProc', { kind: 'proto' });
  stale.koffi.type = () => null;
  let fourthThrew = false;
  let fourth = null;
  try {
    fourth = createPresenter({ electronLoader: electronMissing, koffiLoader: stale.loader });
  } catch {
    fourthThrew = true;
  }
  const fourthNative = fourth ? fourth.nativeStatus() : null;
  check(
    'D1: an unrecoverable duplicate degrades to unavailable instead of throwing',
    fourthThrew === false && fourthNative?.available === false &&
      /Duplicate type name/.test(String(fourthNative?.error)) &&
      /reuse failed/.test(String(fourthNative?.error)),
    JSON.stringify({ threw: fourthThrew, native: fourthNative }),
  );
  const fourthFlash = fourth ? await fourth.flash(true) : { ok: null };
  check(
    'D1: no native backend -> flash reports a failure, no throw',
    fourthFlash.ok === false,
    JSON.stringify(fourthFlash),
  );
}

const failed = results.filter((r) => !r.ok);
const lines = results.map((r) => `${r.ok ? 'PASS' : 'FAIL'}  ${r.name}  [${r.detail}]`);
const summary = `${results.length - failed.length}/${results.length} checks passed`;
for (const line of lines) console.log(line);
console.log(`\n${summary}`);
writeFileSync(LOG_PATH, [...lines, '', summary, ''].join('\n'), 'utf8');
console.log(`log: ${LOG_PATH}`);
process.exit(failed.length === 0 ? 0 : 1);
