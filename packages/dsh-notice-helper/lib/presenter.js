/**
 * dsh-notice-helper - presenter (host half).
 *
 * Turns one validated event into something a human notices. Two backends,
 * tried in this order (see docs/ARCHITECTURE.md, docs/DECISIONS.md D5):
 *
 *   1. electron - `BrowserWindow.flashFrame` + WebAudio inside the DSH renderer,
 *      with `shell.beep()` as its own fallback. Only exists when the host really
 *      is an Electron main process.
 *   2. native   - koffi (shipped with DSH) -> user32: `FlashWindowEx` on the DSH
 *      HWND plus `MessageBeep`. Needed because the DSH desktop host runs as
 *      `ELECTRON_RUN_AS_NODE` (plain Node): `require('electron')` there fails
 *      with MODULE_NOT_FOUND even though the process is an Electron binary.
 *   3. none     - every action answers `{ ok:false, reason }`; the page half
 *      falls back to a browser `Notification`.
 *
 * Hard rules:
 *   - both backends are resolved lazily; a failure only flips
 *     `available:false` + records the reason, never throws at import time;
 *   - every action has its own try/catch; nothing may escape into DSH;
 *   - never show / focus / resize a window; no window means
 *     `{ ok:false, reason:'no-window' }` (do not force it visible);
 *   - no disk writes, no extra process, no tray, no third-party dependency
 *     (koffi comes from the DSH installation and is never listed in
 *     package.json).
 */

import { createRequire } from 'node:module';
import { existsSync } from 'node:fs';
import path from 'node:path';

import { soundFilePath } from './sounds.js';
// Shared with the card process and main.cjs: one "is this a real window
// rectangle?" rule for both halves (assets/card/geometry.cjs is CommonJS, so it
// arrives as the default export).
import cardGeometry from '../assets/card/geometry.cjs';

/** Short 60 ms blip: low volume, quick decay, never startles. */
const BEEP_SCRIPT = `(async () => {
  try {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return 'no-audiocontext';
    const ac = new Ctx();
    try { await ac.resume(); } catch (e) {}
    if (ac.state !== 'running') {
      try { ac.close(); } catch (e) {}
      return 'suspended';
    }
    const t0 = ac.currentTime;
    const osc = ac.createOscillator();
    const gain = ac.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(880, t0);
    gain.gain.setValueAtTime(0.0001, t0);
    gain.gain.exponentialRampToValueAtTime(0.15, t0 + 0.01);
    gain.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.06);
    osc.connect(gain);
    gain.connect(ac.destination);
    osc.start(t0);
    osc.stop(t0 + 0.08);
    osc.onended = () => { try { ac.close(); } catch (e) {} };
    return 'ok';
  } catch (err) {
    return 'error:' + (err && err.message ? err.message : String(err));
  }
})()`;

const KOFFI_RELATIVE = ['app.asar.unpacked', 'dsh', 'node_modules', 'koffi', 'index.cjs'];

/** FLASHW_ALL (0x03) | FLASHW_TIMER (0x04). TIMER keeps flashing until STOP. */
const FLASHW_ALL_TIMER = 0x07;
const FLASHW_STOP = 0;
const FLASHW_COUNT = 3;
const TITLE_HINT = 'deepseek harness';
// There used to be `WINDOW_CLASS = 'Chrome_WidgetWin_1'` here for a class-name
// fallback in pickNativeWindow(). It is gone on purpose: that class matches any
// Chrome/Edge top-level window. Measured 2026-11-26 on the owner's machine - the
// hidden DSH window (pid 5124 = the host itself) was skipped by the old
// visible-only rules, so the class fallback flashed
// "任务 - 效能平台 - Google Chrome" (hwnd 67630, area 9243) and the user saw no
// flash at all. See docs/DECISIONS.md D10.
const BEEP_ICONASTERISK = 0x40;
const BEEP_FALLBACK = 0xffffffff;

// winmm!PlaySoundW flags: read a file, return immediately, and stay silent when
// the file cannot be played (SND_NODEFAULT stops the generic system sound).
const SND_FILENAME = 0x20000;
const SND_ASYNC = 0x1;
const SND_NODEFAULT = 0x2;
const SOUND_FLAGS = SND_FILENAME | SND_ASYNC | SND_NODEFAULT;

// user32!ShowWindow command: restore a minimized window to its normal size and
// position without maximizing it.
const SW_RESTORE = 9;
// user32!ShowWindow command: make a hidden (tray-minimized) window visible.
// SW_RESTORE is a no-op for a window Electron hid with hide(); SW_SHOW is not.
const SW_SHOW = 5;
// user32!GetSystemMetrics indices for the virtual screen (the bounding box of
// every monitor). Used to tell "somewhere on some screen" from "off-screen
// sentinel" without pulling in the display enumeration API.
const SM_XVIRTUALSCREEN = 76;
const SM_YVIRTUALSCREEN = 77;
const SM_CXVIRTUALSCREEN = 78;
const SM_CYVIRTUALSCREEN = 79;

// WINDOWPLACEMENT (winuser.h) on Win64. Every member is 4 bytes wide, so there is
// no padding and the total is 44:
//   offset  0  UINT  length            <- must be preset to sizeof()
//   offset  4  UINT  flags
//   offset  8  UINT  showCmd
//   offset 12  POINT ptMinPosition    (2 x LONG)
//   offset 20  POINT ptMaxPosition    (2 x LONG)
//   offset 28  RECT  rcNormalPosition (4 x LONG)  <- what we came for
// A plain Buffer avoids registering a second koffi struct type and keeps the
// binding readable; `length` is the only field we have to write beforehand.
const WINDOWPLACEMENT_SIZE = 44;
const WP_RC_NORMAL_OFFSET = 28;

function errText(err) {
  if (err === null || err === undefined) return 'unknown error';
  if (typeof err === 'string') return err;
  if (err instanceof Error) return err.message || String(err);
  try {
    return String(err);
  } catch {
    return 'unknown error';
  }
}

function safeNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

// --- 0.11.0 D1: koffi type handles are process-global -----------------------
// This plugin is installed through a junction, so saving a source file makes the
// DSH desktop host reload it inside the SAME process. koffi's type registry is
// process-global and never reset, so a second build used to throw
// "Duplicate type name 'DshNoticeFlashInfo'" and disabled the whole native
// backend (flash, beep, sound, window picking). koffi itself is cached by
// require(), therefore caching the registered handles on the koffi module
// object survives a plugin reload while keeping one real handle per process.
const KOFFI_TYPES = Symbol.for('dsh-notice-helper.koffi.types');
const FLASH_STRUCT_NAME = 'DshNoticeFlashInfo';
const ENUM_PROC_NAME = 'EnumWindowsProc';
const ENUM_PROC_SIGNATURE = `bool ${ENUM_PROC_NAME}(intptr_t hwnd, intptr_t lParam)`;

function isDuplicateTypeName(err) {
  return /duplicate type name/i.test(errText(err));
}

/** Per-koffi-module handle cache; created once, reused by every later build. */
function koffiTypeCache(koffi) {
  let cache = null;
  try {
    cache = koffi[KOFFI_TYPES] ?? null;
  } catch {
    cache = null;
  }
  if (!cache || typeof cache !== 'object') {
    cache = { flashStruct: null, flashSize: 0, enumProc: null, builds: 0, source: 'fresh' };
    try {
      Object.defineProperty(koffi, KOFFI_TYPES, {
        value: cache,
        enumerable: false,
        configurable: true,
        writable: true,
      });
    } catch {
      // Frozen module: the name is already taken, so every build recovers the
      // real handle through koffi.type() below instead of re-registering.
    }
  }
  if (typeof cache.builds !== 'number') cache.builds = 0;
  return cache;
}

/**
 * Recover an already-registered type by name. Never guess a pointer type: the
 * FlashWindowEx argument must be the exact struct instance koffi knows, so a
 * failure here is raised (createPresenter reports it) rather than swallowed.
 */
function recoverKoffiType(koffi, name, signature, cause) {
  for (const spec of [name, signature]) {
    if (typeof spec !== 'string' || spec.length === 0) continue;
    try {
      if (typeof koffi.type === 'function') {
        const found = koffi.type(spec);
        if (found) return found;
      }
    } catch {
      // try the next spelling; the real failure is reported below
    }
  }
  throw new Error(`${errText(cause)} (reuse failed: koffi.type('${name}') did not return the registered type)`);
}

function decodeUtf16(buffer) {
  try {
    return buffer.toString('utf16le').replace(/\u0000+$/u, '');
  } catch {
    return '';
  }
}

/**
 * koffi candidate paths, in the order required by the spec. Every entry is
 * tried; a miss is recorded so /status can explain what was attempted.
 */
function koffiCandidatePaths() {
  const out = [];
  const fromEnv = process.env?.DSH_KOFFI_PATH;
  if (typeof fromEnv === 'string' && fromEnv.trim().length > 0) {
    out.push({ source: 'DSH_KOFFI_PATH', path: fromEnv.trim() });
  }
  try {
    if (typeof process.resourcesPath === 'string' && process.resourcesPath.length > 0) {
      out.push({ source: 'process.resourcesPath', path: path.join(process.resourcesPath, ...KOFFI_RELATIVE) });
    }
  } catch {
    // process.resourcesPath is missing outside Electron: just skip it
  }
  try {
    if (typeof process.execPath === 'string' && process.execPath.length > 0) {
      out.push({ source: 'process.execPath', path: path.join(path.dirname(process.execPath), 'resources', ...KOFFI_RELATIVE) });
    }
  } catch {
    // no further candidates
  }
  return out;
}

/**
 * Build the user32 binding set on top of a koffi module. Throws only to the
 * caller (createPresenter catches it); no call here touches a window.
 *
 * HWNDs are declared as `intptr_t` so koffi hands us plain numbers (no external
 * objects to unwrap). That is ABI-identical to `HWND`/`void *` on Win64.
 */
function buildNativeBackend(koffi, koffiPath) {
  if (!koffi || typeof koffi.load !== 'function') {
    throw new Error('koffi module has no load() function');
  }

  const user32 = koffi.load('user32.dll');
  const EnumWindows = user32.func('bool __stdcall EnumWindows(intptr_t lpEnumFunc, intptr_t lParam)');
  const GetWindowTextW = user32.func('int __stdcall GetWindowTextW(intptr_t hWnd, void *lpString, int nMaxCount)');
  const GetClassNameW = user32.func('int __stdcall GetClassNameW(intptr_t hWnd, void *lpClassName, int nMaxCount)');
  const IsWindowVisible = user32.func('bool __stdcall IsWindowVisible(intptr_t hWnd)');
  const IsWindow = user32.func('bool __stdcall IsWindow(intptr_t hWnd)');
  const GetWindowThreadProcessId = user32.func('uint32 __stdcall GetWindowThreadProcessId(intptr_t hWnd, void *lpdwProcessId)');
  const GetWindowRect = user32.func('bool __stdcall GetWindowRect(intptr_t hWnd, void *lpRect)');
  const MessageBeep = user32.func('bool __stdcall MessageBeep(uint32 uType)');
  // Stage 2 card: bring the DSH window back and read its screen rectangle.
  const SetForegroundWindow = user32.func('bool __stdcall SetForegroundWindow(intptr_t hWnd)');
  const GetForegroundWindow = user32.func('intptr_t __stdcall GetForegroundWindow()');

  // --- 0.7.0: minimized windows and the foreground lock ---------------------
  // Measured on the owner's machine 2026-11-27 (v0.6.0, two monitors, DSH
  // minimized): GetWindowRect() answered the sentinel (-32000,-32000,160x28),
  // which is on no monitor at all, so the card matched the nearest display and
  // appeared on the primary screen instead of screen 2. GetWindowPlacement()'s
  // rcNormalPosition is the rect the window gets back on SW_RESTORE - the screen
  // the user actually works on. See docs/DECISIONS.md D14.
  //
  // Measured the same day: SetForegroundWindow() answered FALSE while another
  // process owned the foreground, and the click on the card did nothing even
  // though DSH was only minimized. Hence the escalation in focus() below.
  const IsIconic = user32.func('bool __stdcall IsIconic(intptr_t hWnd)');
  const GetWindowPlacement = user32.func('bool __stdcall GetWindowPlacement(intptr_t hWnd, void *lpwndpl)');
  const ShowWindow = user32.func('bool __stdcall ShowWindow(intptr_t hWnd, int nCmdShow)');
  const BringWindowToTop = user32.func('bool __stdcall BringWindowToTop(intptr_t hWnd)');
  const AttachThreadInput = user32.func('bool __stdcall AttachThreadInput(uint32 idAttach, uint32 idAttachTo, int fAttach)');
  const SwitchToThisWindow = user32.func('void __stdcall SwitchToThisWindow(intptr_t hWnd, int fAltTab)');
  const GetSystemMetrics = user32.func('int __stdcall GetSystemMetrics(int nIndex)');
  // 0.14.0: graceful click close - ask the card window to close itself
  // (WM_CLOSE = 0x0010) instead of killing the process and leaving a corpse
  // window hovering until the OS reaps it. Posted, never waits.
  const PostMessageW = user32.func('bool __stdcall PostMessageW(intptr_t hWnd, uint32 Msg, intptr_t wParam, intptr_t lParam)');

  // Unique type name: koffi type names are process-global and other plugins may
  // already have registered their own types.
  //
  // D1: reuse the handles cached on the koffi module when a previous build in
  // this process already registered them; recover them by name when the cache
  // is gone but the registry still holds the name.
  const types = koffiTypeCache(koffi);
  types.builds += 1;
  let typeSource = 'reused';

  let FlashInfo = types.flashStruct;
  if (!FlashInfo) {
    try {
      FlashInfo = koffi.struct(FLASH_STRUCT_NAME, {
        cbSize: 'uint32',
        hwnd: 'intptr_t',
        dwFlags: 'uint32',
        uCount: 'uint32',
        dwTimeout: 'uint32',
      });
      typeSource = 'fresh';
    } catch (err) {
      if (!isDuplicateTypeName(err)) throw err;
      FlashInfo = recoverKoffiType(koffi, FLASH_STRUCT_NAME, FLASH_STRUCT_NAME, err);
      typeSource = 'recovered';
    }
    types.flashStruct = FlashInfo;
  }

  const FlashWindowEx = user32.func('bool __stdcall FlashWindowEx(DshNoticeFlashInfo *pfwi)');

  let EnumProc = types.enumProc;
  if (!EnumProc) {
    try {
      EnumProc = koffi.proto(ENUM_PROC_SIGNATURE);
      if (typeSource === 'reused') typeSource = 'fresh';
    } catch (err) {
      if (!isDuplicateTypeName(err)) throw err;
      EnumProc = recoverKoffiType(koffi, ENUM_PROC_NAME, ENUM_PROC_SIGNATURE, err);
      typeSource = 'recovered';
    }
    types.enumProc = EnumProc;
  }

  const flashInfoSize = types.flashSize > 0 ? types.flashSize : koffi.sizeof(FlashInfo);
  types.flashSize = flashInfoSize;
  types.source = typeSource;

  function lastErrno() {
    try {
      return typeof koffi.errno === 'function' ? koffi.errno() : null;
    } catch {
      return null;
    }
  }

  function enumWindows() {
    const windows = [];
    const callback = koffi.register((hwnd) => {
      try {
        const titleBuffer = Buffer.alloc(2 * 512);
        const classBuffer = Buffer.alloc(2 * 512);
        const pidBuffer = Buffer.alloc(4);
        const rectBuffer = Buffer.alloc(16);
        GetWindowTextW(hwnd, titleBuffer, 512);
        GetClassNameW(hwnd, classBuffer, 512);
        GetWindowThreadProcessId(hwnd, pidBuffer);
        GetWindowRect(hwnd, rectBuffer);
        const left = rectBuffer.readInt32LE(0);
        const top = rectBuffer.readInt32LE(4);
        const right = rectBuffer.readInt32LE(8);
        const bottom = rectBuffer.readInt32LE(12);
        windows.push({
          hwnd: safeNumber(hwnd),
          pid: pidBuffer.readUInt32LE(0),
          title: decodeUtf16(titleBuffer),
          className: decodeUtf16(classBuffer),
          visible: IsWindowVisible(hwnd) === true,
          area: Math.max(0, right - left) * Math.max(0, bottom - top),
        });
      } catch {
        // one unreadable window must not abort the enumeration
      }
      return true;
    }, koffi.pointer(EnumProc));

    try {
      EnumWindows(callback, 0);
    } finally {
      try {
        koffi.unregister(callback);
      } catch {
        // unregister is best effort
      }
    }
    return windows;
  }

  function flash(hwnd, on) {
    const info = {
      cbSize: flashInfoSize,
      hwnd,
      dwFlags: on ? FLASHW_ALL_TIMER : FLASHW_STOP,
      uCount: on ? FLASHW_COUNT : 0,
      dwTimeout: 0,
    };
    let ok;
    try {
      ok = FlashWindowEx(info);
    } catch (err) {
      return { ok: false, threw: true, error: `FlashWindowEx threw: ${errText(err)}` };
    }
    if (ok === true) return { ok: true, threw: false, error: null };
    // Windows 11 answers FALSE for a window that does flash (measured on the
    // owner's machine 2026-11-19: taskbar blinked, return value 0), so the raw
    // return is advisory only; `threw` is what actually means "did not happen".
    return { ok: false, threw: false, error: `FlashWindowEx returned false (errno ${lastErrno()})` };
  }

  function beep(code) {
    try {
      return MessageBeep(code) === true;
    } catch {
      return false;
    }
  }

  function isWindow(hwnd) {
    try {
      return IsWindow(hwnd) === true;
    } catch {
      return false;
    }
  }

  /** Screen rectangle in physical pixels; null when the handle is stale. */
  function windowRect(hwnd) {
    try {
      const buffer = Buffer.alloc(16);
      if (GetWindowRect(hwnd, buffer) !== true) return null;
      const left = buffer.readInt32LE(0);
      const top = buffer.readInt32LE(4);
      const right = buffer.readInt32LE(8);
      const bottom = buffer.readInt32LE(12);
      return { x: left, y: top, width: Math.max(0, right - left), height: Math.max(0, bottom - top) };
    } catch {
      return null;
    }
  }

  /** null = "could not ask" (the call threw), which is different from "not minimized". */
  function isIconic(hwnd) {
    try {
      return IsIconic(hwnd) === true;
    } catch {
      return null;
    }
  }

  /**
   * The rectangle a minimized window gets back on SW_RESTORE, read out of
   * WINDOWPLACEMENT.rcNormalPosition. Null when Windows refuses or the buffer
   * cannot be read; the caller decides what to do with that.
   */
  function normalPosition(hwnd) {
    try {
      const buffer = Buffer.alloc(WINDOWPLACEMENT_SIZE);
      // MSDN: `length` must be filled in before the call, or Windows rejects it.
      buffer.writeUInt32LE(WINDOWPLACEMENT_SIZE, 0);
      if (GetWindowPlacement(hwnd, buffer) !== true) return null;
      const left = buffer.readInt32LE(WP_RC_NORMAL_OFFSET);
      const top = buffer.readInt32LE(WP_RC_NORMAL_OFFSET + 4);
      const right = buffer.readInt32LE(WP_RC_NORMAL_OFFSET + 8);
      const bottom = buffer.readInt32LE(WP_RC_NORMAL_OFFSET + 12);
      return { x: left, y: top, width: Math.max(0, right - left), height: Math.max(0, bottom - top) };
    } catch {
      return null;
    }
  }

  /**
   * Bounding rect of every monitor, in physical pixels. Null when the metrics
   * cannot be read: the caller then skips the "is it on a screen" test instead
   * of rejecting a rectangle it cannot judge.
   */
  function virtualScreen() {
    try {
      const x = GetSystemMetrics(SM_XVIRTUALSCREEN);
      const y = GetSystemMetrics(SM_YVIRTUALSCREEN);
      const width = GetSystemMetrics(SM_CXVIRTUALSCREEN);
      const height = GetSystemMetrics(SM_CYVIRTUALSCREEN);
      const values = [x, y, width, height];
      if (!values.every((value) => typeof value === 'number' && Number.isFinite(value))) return null;
      if (width <= 0 || height <= 0) return null;
      return { x, y, width, height };
    } catch {
      return null;
    }
  }

  // kernel32!GetCurrentThreadId is only needed by the attach-input step, so it
  // is loaded lazily: a broken kernel32 must not cost us flash or sound (same
  // rule as winmm below).
  let currentThreadIdFn = null;
  let kernel32Tried = false;

  function loadCurrentThreadId() {
    if (kernel32Tried) return currentThreadIdFn;
    kernel32Tried = true;
    try {
      const kernel32 = koffi.load('kernel32.dll');
      currentThreadIdFn = kernel32.func('uint32 __stdcall GetCurrentThreadId()');
    } catch {
      currentThreadIdFn = null;
    }
    return currentThreadIdFn;
  }

  /**
   * Bring `hwnd` to the foreground, escalating until one step works.
   *
   * 1. IsIconic -> ShowWindow(SW_RESTORE): a minimized window cannot become the
   *    foreground window, and this is exactly the 0.6.0 real-machine failure.
   * 2. SetForegroundWindow: the normal request.
   * 3. AttachThreadInput(foreground thread, this thread) -> BringWindowToTop +
   *    SetForegroundWindow -> AttachThreadInput(false). While attached, Windows
   *    lets us do what a background thread is normally refused. The detach runs
   *    in a `finally` block even when the middle calls throw: a dangling attach
   *    would leave our input queue tied to another thread for good.
   * 4. SwitchToThisWindow: the last resort Windows documents for exactly this.
   * 5. Judge by `GetForegroundWindow()`, never by a BOOL return alone (D6).
   *
   * `via` names the step that worked ('restore+setforeground' | 'setforeground'
   * | 'attach-input' | 'switch-to-this' | 'none'; a hidden window also gets a
   * 'show+' prefix, e.g. 'show+setforeground'). `steps` is forensic detail for
   * /status.card.lastClick.focus; nothing here throws.
   */
  function focus(hwnd) {
    const steps = [];
    const succeeded = (via, extra) => ({ ok: true, via, returned: true, steps: [...steps, via], error: null, ...extra });
    // A total failure never claims a working step: `via` is the vocabulary the
    // /status reader relies on, so it stays 'none' unless something really worked.
    const refused = (error, extra) => ({ ok: false, via: 'none', returned: false, steps: [...steps], error, ...extra });

    let iconic = null;
    try {
      iconic = IsIconic(hwnd) === true;
    } catch (err) {
      return refused(`IsIconic threw: ${errText(err)}`);
    }

    // Step 1: restore first, so step 2 has something it is allowed to activate.
    if (iconic) {
      try {
        ShowWindow(hwnd, SW_RESTORE);
        steps.push('restore');
      } catch (err) {
        steps.push(`restore-threw(${errText(err)})`);
      }
    }

    // Step 1.5: a tray-minimized DSH is hidden (IsWindowVisible=false), not
    // iconic. SW_RESTORE does nothing for it; SW_SHOW makes it a real window
    // before the activation steps below try to foreground it.
    let shown = false;
    try {
      if (IsWindowVisible(hwnd) === false) {
        ShowWindow(hwnd, SW_SHOW);
        shown = true;
        steps.push('show');
      }
    } catch (err) {
      steps.push(`show-threw(${errText(err)})`);
    }
    const withShow = (via) => (shown ? `show+${via}` : via);

    // Step 2: plain activation. Its BOOL is advisory (D6), but a TRUE is a
    // reliable enough success signal to stop here.
    let returned = null;
    try {
      returned = SetForegroundWindow(hwnd) === true;
      steps.push(returned ? 'setforeground' : 'setforeground-false');
    } catch (err) {
      steps.push(`setforeground-threw(${errText(err)})`);
    }
    if (returned === true) return succeeded(withShow(iconic ? 'restore+setforeground' : 'setforeground'));

    // Step 3: borrow the foreground thread's input queue.
    const attach = { attached: false, error: null };
    let attachReturned = null;
    let fgThread = null;
    let selfThread = null;
    try {
      const threadIdFn = loadCurrentThreadId();
      if (typeof threadIdFn !== 'function') {
        attach.error = 'kernel32!GetCurrentThreadId unavailable';
      } else {
        const foregroundHwnd = safeNumber(GetForegroundWindow()) ?? 0;
        fgThread = safeNumber(GetWindowThreadProcessId(foregroundHwnd, null));
        selfThread = safeNumber(threadIdFn());
        if (fgThread === null || fgThread <= 0) attach.error = 'no-foreground-thread';
        else if (selfThread === null || selfThread <= 0) attach.error = 'no-current-thread';
        else if (fgThread === selfThread) attach.error = 'foreground-window-owned-by-this-thread';
        else {
          attach.attached = AttachThreadInput(fgThread, selfThread, 1) === true;
          if (!attach.attached) attach.error = 'AttachThreadInput returned false';
        }
        if (attach.attached) {
          try {
            try {
              BringWindowToTop(hwnd);
            } catch (err) {
              attach.error = `BringWindowToTop threw: ${errText(err)}`;
            }
            attachReturned = SetForegroundWindow(hwnd) === true;
          } finally {
            try {
              AttachThreadInput(fgThread, selfThread, 0);
            } catch (err) {
              attach.detachError = `AttachThreadInput(detach) threw: ${errText(err)}`;
            }
          }
        }
      }
    } catch (err) {
      attach.error = `attach-input threw: ${errText(err)}`;
    }
    if (attachReturned === true) return succeeded(withShow('attach-input'), { attach });
    steps.push(`attach-input-failed(${attach.error || 'no-confirmation'})`);

    // Step 4: last resort. SwitchToThisWindow returns void, so step 5 decides.
    let switchError = null;
    try {
      SwitchToThisWindow(hwnd, 1);
    } catch (err) {
      switchError = `SwitchToThisWindow threw: ${errText(err)}`;
      steps.push(`switch-to-this-threw(${errText(err)})`);
    }

    // Step 5: verify with the foreground handle (D6: never trust a BOOL alone).
    let verifiedHwnd = null;
    try {
      verifiedHwnd = foreground();
    } catch {
      verifiedHwnd = null;
    }
    if (switchError === null && safeNumber(verifiedHwnd) === hwnd) {
      return succeeded(withShow('switch-to-this'), { attach, verified: 'foreground-hwnd' });
    }
    return refused(
      switchError ?? `no step confirmed focus (foreground hwnd ${verifiedHwnd === null ? 'null' : verifiedHwnd}, foreground lock)`,
      { attach, verified: safeNumber(verifiedHwnd) === hwnd ? 'foreground-hwnd' : 'not-confirmed' },
    );
  }

  /** 0 means "no foreground window" (e.g. the desktop owns it). */
  function foreground() {
    try {
      return safeNumber(GetForegroundWindow());
    } catch {
      return null;
    }
  }

  // --- winmm (lazy) ---------------------------------------------------------
  // winmm.dll is loaded on the first playSound() call, not while probing the
  // backend: a machine with a broken winmm must not lose flash/window support.
  //
  // Measured 2026-11-26 with the koffi bundled in this DSH build (3.1.1):
  //   `PlaySoundW(str16 ...)` works as-is and receives a JS string.
  // The manual route does NOT work here: `koffi.alloc('char16_t', n)` returns a
  // BigInt pointer, not an indexable array ("Cannot create property '0' on
  // bigint"), so there is nothing to fill character by character. Hence str16.
  let winmmAvailable = false;
  let winmmTried = false;
  let winmmError = null;
  let playSoundW = null;

  function loadWinmm() {
    if (winmmTried) return playSoundW;
    winmmTried = true;
    try {
      const winmm = koffi.load('winmm.dll');
      playSoundW = winmm.func('bool __stdcall PlaySoundW(str16 pszSound, intptr_t hmod, uint32 fdwSound)');
      winmmAvailable = true;
      winmmError = null;
    } catch (err) {
      playSoundW = null;
      winmmAvailable = false;
      winmmError = `winmm unavailable: ${errText(err)}`;
    }
    return playSoundW;
  }

  /**
   * Play a WAV file through winmm. Returns `threw` as the only failure signal:
   * PlaySoundW's BOOL is advisory on this host (D6), exactly like FlashWindowEx.
   */
  function sound(file) {
    const fn = loadWinmm();
    if (!fn) return { ok: false, threw: true, returned: null, error: winmmError || 'winmm-unavailable' };
    try {
      const returned = fn(file, 0, SOUND_FLAGS);
      return { ok: true, threw: false, returned: returned === true, error: null };
    } catch (err) {
      return { ok: false, threw: true, returned: null, error: `PlaySoundW threw: ${errText(err)}` };
    }
  }

  function soundStatus() {
    if (!winmmTried) return { available: null, error: null };
    return { available: winmmAvailable, error: winmmError };
  }

  return {
    koffiPath,
    structSize: flashInfoSize,
    // D1 diagnostics: how the koffi handles came to exist, and how many builds
    // this process has done (a hot reload increments `builds` without breaking).
    typeSource,
    builds: types.builds,
    enumWindows,
    flash,
    beep,
    sound,
    soundStatus,
    isWindow,
    windowRect,
    isIconic,
    normalPosition,
    virtualScreen,
    focus,
    foreground,
  };
}

/**
 * Create the presenter. Returns plain functions; nothing here touches Electron
 * or user32 until an action is actually requested.
 *
 * @param {{
 *   log?: (line: string) => void,
 *   electronLoader?: () => unknown,
 *   koffiLoader?: (candidatePath: string) => unknown,
 *   soundDir?: string | null,
 * }} [options] `electronLoader` / `koffiLoader` exist for offline self-checks
 *   only; the host always uses the lazy loaders below. `soundDir` is the config
 *   directory (custom sounds live under <soundDir>\sounds).
 */
export function createPresenter({ log = () => {}, electronLoader, koffiLoader, soundDir = null } = {}) {
  const createdAt = Date.now();

  /** `undefined` = not probed yet, `null` = probed and unavailable. */
  let electronModule;
  let electronError = null;

  /** Same convention for the native backend. */
  let nativeBackend;
  let nativeError = null;
  let nativeKoffiPath = null;
  let nativeTried = [];

  const state = {
    target: null, // { id, hwnd, title, visible, reason, backend, at }
    lastFlash: null, // { ok, action, backend, error, at, returned, warning, flashSkipped }
    lastSound: null, // { ok, mode, error, at, confirmed }
    lastError: null,
  };

  function warn(line) {
    try {
      log(`[dsh-notice-helper] ${line}`);
    } catch {
      // logging must never break the caller
    }
  }

  function noteError(where, err) {
    const text = `${where}: ${errText(err)}`;
    state.lastError = text;
    warn(text);
    return text;
  }

  /**
   * Lazily resolve Electron. In a real Electron main process this returns the
   * API object; in `ELECTRON_RUN_AS_NODE` (the DSH desktop host) it throws
   * MODULE_NOT_FOUND; in a process that can resolve the npm package but not use
   * it, `BrowserWindow` is missing.
   */
  function getElectron() {
    if (electronModule !== undefined) return electronModule;
    electronModule = null;
    try {
      const mod = typeof electronLoader === 'function' ? electronLoader() : createRequire(import.meta.url)('electron');
      if (!mod || typeof mod !== 'object') {
        electronError = `electron module resolved to ${typeof mod}, expected an API object`;
        return null;
      }
      if (!mod.BrowserWindow || typeof mod.BrowserWindow.getAllWindows !== 'function') {
        electronError = 'electron module resolved but BrowserWindow is unavailable (host is not an Electron main process)';
        state.lastError = electronError;
        return null;
      }
      electronModule = mod;
      electronError = null;
      return mod;
    } catch (err) {
      electronError = `electron unavailable: ${errText(err)}`;
      // Silent (no log per /status poll) but visible in /status.lastError.
      state.lastError = electronError;
      return null;
    }
  }

  /** Lazily load koffi + user32. Any failure is cached and reported, never thrown. */
  function getNative() {
    if (nativeBackend !== undefined) return nativeBackend;
    nativeBackend = null;
    nativeTried = [];

    const req = createRequire(import.meta.url);
    const candidates = koffiCandidatePaths();

    for (const candidate of candidates) {
      try {
        let mod;
        if (typeof koffiLoader === 'function') {
          mod = koffiLoader(candidate.path);
        } else {
          if (!existsSync(candidate.path)) {
            nativeTried.push(`${candidate.source}: not found (${candidate.path})`);
            continue;
          }
          mod = req(candidate.path);
        }
        const backend = buildNativeBackend(mod, candidate.path);
        nativeBackend = backend;
        nativeKoffiPath = candidate.path;
        nativeError = null;
        return backend;
      } catch (err) {
        nativeTried.push(`${candidate.source}: ${errText(err)}`);
      }
    }

    nativeError = `koffi unavailable: ${nativeTried.length > 0 ? nativeTried.join(' | ') : 'no candidate path'}`;
    state.lastError = state.lastError ?? nativeError;
    return null;
  }

  function electronStatus() {
    const electron = getElectron();
    return {
      available: electron !== null,
      error: electron === null ? electronError || 'electron-unavailable' : null,
    };
  }

  function nativeStatus() {
    const backend = getNative();
    return {
      available: backend !== null,
      koffiPath: backend !== null ? nativeKoffiPath : null,
      error: backend === null ? nativeError || 'koffi-unavailable' : null,
      // D1: `fresh` = registered now, `reused` = cached on the koffi module,
      // `recovered` = registry already held the name and koffi.type() found it.
      typeSource: backend !== null ? backend.typeSource : null,
      builds: backend !== null ? backend.builds : null,
    };
  }

  /** Honest runtime facts; anything unknown is null, never invented. */
  function runtimeStatus() {
    const versions = process.versions || {};
    let execPath = null;
    let resourcesPath = null;
    try {
      execPath = typeof process.execPath === 'string' ? process.execPath : null;
    } catch {
      // keep null
    }
    try {
      resourcesPath = typeof process.resourcesPath === 'string' ? process.resourcesPath : null;
    } catch {
      // keep null
    }
    return {
      electron: typeof versions.electron === 'string' ? versions.electron : null,
      node: typeof versions.node === 'string' ? versions.node : '',
      electronRunAsNode: Boolean(process.env && process.env.ELECTRON_RUN_AS_NODE),
      execPath,
      resourcesPath,
      platform: process.platform,
      arch: process.arch,
    };
  }

  /** Read-only snapshot of every BrowserWindow; each field guarded separately. */
  function listWindows() {
    const electron = getElectron();
    if (!electron) return { windows: [], error: electronError || 'electron-unavailable' };

    let all;
    try {
      all = electron.BrowserWindow.getAllWindows();
    } catch (err) {
      return { windows: [], error: noteError('BrowserWindow.getAllWindows', err) };
    }

    const windows = [];
    for (const win of all || []) {
      const entry = { id: null, title: null, visible: false, bounds: null };
      try {
        entry.id = safeNumber(win.id);
      } catch {
        // keep null
      }
      try {
        entry.title = typeof win.getTitle === 'function' ? win.getTitle() : null;
      } catch {
        // keep null
      }
      try {
        entry.visible = typeof win.isVisible === 'function' ? win.isVisible() === true : false;
      } catch {
        // keep false
      }
      try {
        const bounds = win.getBounds();
        entry.bounds = {
          x: safeNumber(bounds?.x),
          y: safeNumber(bounds?.y),
          width: safeNumber(bounds?.width),
          height: safeNumber(bounds?.height),
        };
      } catch {
        // keep null
      }
      windows.push(entry);
    }
    return { windows, error: null };
  }

  /** Read-only snapshot of the user32 window list (diagnostics / self-check). */
  function listNativeWindows() {
    const backend = getNative();
    if (!backend) return { windows: [], error: nativeError || 'koffi-unavailable' };
    try {
      return { windows: backend.enumWindows(), error: null };
    } catch (err) {
      return { windows: [], error: noteError('EnumWindows', err) };
    }
  }

  /**
   * Pick the Electron window to flash: visible and alive, focused one first,
   * otherwise the largest one. Never touches visibility or focus.
   */
  function pickWindow() {
    const electron = getElectron();
    if (!electron) return { win: null, reason: 'electron-unavailable', error: electronError };

    let all;
    try {
      all = electron.BrowserWindow.getAllWindows();
    } catch (err) {
      return { win: null, reason: 'no-window', error: noteError('BrowserWindow.getAllWindows', err) };
    }

    const candidates = [];
    for (const win of all || []) {
      try {
        if (win.isDestroyed()) continue;
        if (!win.isVisible()) continue;
      } catch {
        continue;
      }
      let area = 0;
      try {
        const bounds = win.getBounds();
        const width = safeNumber(bounds?.width) ?? 0;
        const height = safeNumber(bounds?.height) ?? 0;
        area = Math.max(0, width) * Math.max(0, height);
      } catch {
        // a window without bounds still counts, area 0
      }
      let focused = false;
      try {
        focused = typeof win.isFocused === 'function' ? win.isFocused() === true : false;
      } catch {
        // keep false
      }
      candidates.push({ win, area, focused });
    }

    if (candidates.length === 0) return { win: null, reason: 'no-window', error: null };

    const focused = candidates.find((candidate) => candidate.focused);
    if (focused) return { win: focused.win, reason: 'focused', error: null };

    candidates.sort((a, b) => b.area - a.area);
    return { win: candidates[0].win, reason: 'largest-visible', error: null };
  }

  function descriptorOf(win, reason) {
    // pickWindow() only ever returns a visible BrowserWindow, so `visible` is
    // true here; it stays in the descriptor to keep one target shape.
    const target = { id: null, hwnd: null, title: null, visible: true, reason, backend: 'electron', at: Date.now() };
    try {
      target.id = safeNumber(win.id);
    } catch {
      // keep null
    }
    try {
      target.title = typeof win.getTitle === 'function' ? win.getTitle() : null;
    } catch {
      // keep null
    }
    return target;
  }

  /**
   * Pick the DSH window through user32, in this order (each rule is "visible
   * first, then the largest window of that group" - see pickVisibleFirst):
   *
   *   1. a top-level window owned by this very process (the host *is* the DSH
   *      GUI process, so its own windows are the only ones we can prove we own);
   *   2. the largest window whose title contains "DeepSeek Harness";
   *   3. none -> reason 'no-window'.
   *
   * Visibility is a tie-breaker, never a filter. The host window can be
   * IsWindowVisible=false (DSH sitting in the tray) and must still receive the
   * flash: skipping hidden windows is exactly what used to fall through to an
   * unrelated browser window on 2026-11-26.
   */
  function pickNativeWindow(backend) {
    let windows;
    try {
      windows = backend.enumWindows();
    } catch (err) {
      return { window: null, reason: 'no-window', error: noteError('EnumWindows', err) };
    }
    if (!Array.isArray(windows) || windows.length === 0) {
      return { window: null, reason: 'no-window', error: null };
    }

    // 1. Process identity. `process.pid` is the Electron main process, i.e. the
    //    process that owns the DSH window, so pid is a hard owner proof that a
    //    title or a class name can never give.
    const own = windows.filter((entry) => entry.pid === process.pid);
    const ownPick = pickVisibleFirst(own);
    if (ownPick) return { window: ownPick, reason: 'self-process', error: null };

    // 2. Title hint, same tie-breaker: covers a DSH window whose pid we cannot
    //    attribute (helper process) and stays safe because the hint is specific.
    const titled = windows.filter((entry) => String(entry.title ?? '').toLowerCase().includes(TITLE_HINT));
    const titlePick = pickVisibleFirst(titled);
    if (titlePick) return { window: titlePick, reason: 'title-match', error: null };

    // 3. No class-name fallback here on purpose. `Chrome_WidgetWin_1` fits every
    //    Chrome/Edge window; on 2026-11-26 it flashed an unrelated browser
    //    window (hwnd 67630, area 9243) while the real DSH window was hidden, and
    //    the user saw nothing. DECISIONS D10 keeps it deleted.
    return { window: null, reason: 'no-window', error: null };
  }

  /**
   * Visible windows win; when the whole group is hidden the largest one is still
   * returned, because "hidden" means "not on screen right now", not "not ours".
   */
  function pickVisibleFirst(list) {
    if (!Array.isArray(list) || list.length === 0) return null;
    const visible = list.filter((entry) => entry.visible === true);
    return largestByArea(visible.length > 0 ? visible : list);
  }

  function largestByArea(list) {
    const sorted = [...list].sort((a, b) => (b.area ?? 0) - (a.area ?? 0));
    return sorted[0];
  }

  /** Flash (or stop flashing) through user32. Never throws. */
  function nativeFlash(backend, on) {
    let picked;
    if (on === false) {
      const stored = state.target;
      if (stored?.backend === 'native' && safeNumber(stored.hwnd) !== null && backend.isWindow(stored.hwnd)) {
        // Keep the recorded visibility: a STOP flash says nothing about whether
        // the user can see the window, and re-deriving it here would erase what
        // the original start call measured.
        picked = {
          window: { hwnd: stored.hwnd, title: stored.title, visible: stored.visible === true },
          reason: stored.reason,
          error: null,
        };
      } else {
        picked = pickNativeWindow(backend);
      }
    } else {
      picked = pickNativeWindow(backend);
    }

    if (!picked.window) {
      if (picked.reason === 'no-window') state.target = null;
      return { ok: false, error: picked.error || picked.reason || 'no-window', availability: false };
    }

    const result = backend.flash(picked.window.hwnd, on === true);
    // `visible` is the IsWindowVisible answer for the picked window. A hidden
    // target is flashed anyway (the taskbar still blinks once it is shown), but
    // the caller is told the user could not have seen it. Only the START call
    // reports `flashSkipped`: stopping a flash is not about being seen.
    const targetVisible = picked.window.visible === true;
    const flashSkipped = on === false || targetVisible ? null : 'target-hidden';
    if (result.threw === true) {
      return { ok: false, error: result.error || 'flash-failed', availability: false, flashSkipped };
    }

    // The call reached a live window. Remember it either way so `clear` can send
    // FLASHW_STOP to the very same hwnd instead of guessing again.
    state.target = {
      id: picked.window.hwnd,
      hwnd: picked.window.hwnd,
      title: picked.window.title ?? null,
      visible: targetVisible,
      reason: picked.reason,
      backend: 'native',
      at: Date.now(),
    };

    if (result.ok) return { ok: true, returned: true, warning: null, error: null, availability: false, flashSkipped };
    return {
      ok: true,
      returned: false,
      warning: result.error || null,
      error: null,
      availability: false,
      flashSkipped,
    };
  }

  /** Electron attempt for one flash call; returns { ok, error, availability }. */
  function electronFlash(electron, on) {
    if (!electron) return { ok: false, error: electronError || 'electron-unavailable', availability: true };
    try {
      const picked = pickWindow();
      if (!picked.win) {
        if (picked.reason === 'no-window') state.target = null;
        return { ok: false, error: picked.error || picked.reason || 'no-window', availability: false };
      }
      picked.win.flashFrame(on === true);
      state.target = descriptorOf(picked.win, picked.reason);
      return { ok: true, error: null, availability: false };
    } catch (err) {
      return { ok: false, error: noteError('flashFrame', err), availability: false };
    }
  }

  /**
   * A specific failure ("no-window", "FlashWindowEx returned false") is more
   * useful than "backend missing", so it wins when the chain ends in failure.
   */
  function summarizeFailure(attempts) {
    const windowless = attempts.find((attempt) => attempt.error === 'no-window');
    if (windowless) return 'no-window';
    const concrete = attempts.find((attempt) => attempt.error && !attempt.availability);
    if (concrete) return concrete.error;
    const any = attempts.find((attempt) => attempt.error);
    return any ? any.error : 'flash-failed';
  }

  /** Start or stop the taskbar flash: electron -> native -> none. */
  async function flash(on) {
    const at = Date.now();
    const action = on ? 'start' : 'stop';
    const attempts = [];

    const electron = getElectron();
    const viaElectron = electronFlash(electron, on);
    if (viaElectron.ok) {
      const result = { ok: true, backend: 'electron', action, error: null, flashSkipped: null, at };
      state.lastFlash = result;
      // A successful action clears the stale diagnostic: the missing Electron
      // half is still visible in /status.electron, but this run did not fail.
      state.lastError = null;
      return result;
    }
    attempts.push(viaElectron);

    const native = getNative();
    if (native) {
      const viaNative = nativeFlash(native, on);
      if (viaNative.ok) {
        const result = {
          ok: true,
          backend: 'native',
          action,
          error: null,
          returned: viaNative.returned === true,
          warning: viaNative.warning ?? null,
          // 'target-hidden' means: the flash was handed to Windows and did not
          // throw (so ok stays true), but the window is not on screen, so the
          // user cannot see the blink. Callers can surface that distinction.
          flashSkipped: viaNative.flashSkipped ?? null,
          at,
        };
        state.lastFlash = result;
        state.lastError = null;
        return result;
      }
      attempts.push(viaNative);
    } else {
      attempts.push({ ok: false, error: nativeError || 'koffi-unavailable', availability: true });
    }

    // On failure `backend` names the backend that actually tried (native wins
    // because it is the last link of the chain); 'none' means nothing could try.
    const attempted = native ? 'native' : electron ? 'electron' : 'none';
    const result = { ok: false, backend: attempted, action, error: summarizeFailure(attempts), at };
    state.lastFlash = result;
    return result;
  }

  /** Native tone; the OS decides whether it is audible. */
  function nativeBeep(cause) {
    const at = Date.now();
    const backend = getNative();
    if (!backend) {
      state.lastSound = { ok: false, mode: 'silent', error: cause || nativeError || 'koffi-unavailable', at, confirmed: false };
      return state.lastSound;
    }
    for (const code of [BEEP_ICONASTERISK, BEEP_FALLBACK]) {
      if (backend.beep(code) === true) {
        state.lastSound = { ok: true, mode: 'native', error: null, at, confirmed: false };
        return state.lastSound;
      }
    }
    state.lastSound = { ok: false, mode: 'silent', error: cause || 'MessageBeep returned false', at, confirmed: false };
    return state.lastSound;
  }

  /** `shell.beep()` fallback, then native MessageBeep; the OS decides audibility. */
  function fallbackBeep(at, cause) {
    const electron = getElectron();
    let shell;
    try {
      shell = electron?.shell ?? null;
    } catch {
      shell = null;
    }
    if (!shell || typeof shell.beep !== 'function') {
      return nativeBeep(cause || 'shell.beep unavailable');
    }
    try {
      shell.beep();
      state.lastSound = { ok: true, mode: 'beep', error: cause || null, at, confirmed: false };
    } catch (err) {
      state.lastSound = { ok: false, mode: 'silent', error: noteError('shell.beep', err), at, confirmed: false };
      return nativeBeep(cause);
    }
    return state.lastSound;
  }

  /**
   * Play the short tone. Electron first (renderer WebAudio, then shell.beep),
   * then native MessageBeep. The WebAudio promise is deliberately not awaited:
   * a slow or broken page must not hold the HTTP request open.
   */
  function playBeep() {
    const at = Date.now();
    const electron = getElectron();
    if (!electron) {
      return nativeBeep(electronError || 'electron-unavailable');
    }

    const picked = pickWindow();
    const win = picked.win;
    if (!win || !win.webContents || typeof win.webContents.executeJavaScript !== 'function') {
      return fallbackBeep(at, picked.reason === 'no-window' ? 'no-window: falling back to shell.beep' : null);
    }

    let pending;
    try {
      pending = win.webContents.executeJavaScript(BEEP_SCRIPT, true);
    } catch (err) {
      return fallbackBeep(at, noteError('executeJavaScript', err));
    }

    state.lastSound = { ok: true, mode: 'webaudio', error: null, at, confirmed: false };

    Promise.resolve(pending).then(
      (reply) => {
        if (reply === 'ok') {
          state.lastSound = { ...state.lastSound, confirmed: true };
          return;
        }
        const why = reply === 'suspended' ? 'renderer audio is suspended (no user gesture yet)' : `renderer audio replied ${errText(reply)}`;
        noteError('webaudio', why);
        fallbackBeep(at, why);
      },
      (err) => {
        fallbackBeep(at, noteError('webaudio', err));
      },
    );

    return state.lastSound;
  }

  /**
   * Play one configured sound: `{ type: 'builtin'|'custom', id }` or null.
   *
   * `system-beep`, a missing file and a throwing PlaySoundW all fall back to
   * MessageBeep, and `fallback` says why. Per D6 the BOOL returned by
   * PlaySoundW is advisory: `ok` means "a readable file was handed to Windows
   * and the call did not throw"; `returned` carries Windows' own answer.
   *
   * `record: false` keeps /preview from touching /status.lastSound.
   */
  function playSound(spec, { record = true } = {}) {
    const at = Date.now();
    const finish = (result) => {
      const out = { at, ...result };
      if (record) state.lastSound = out;
      return out;
    };

    let resolved;
    try {
      resolved = soundFilePath(spec, { configDir: soundDir });
    } catch (err) {
      return finish({ ok: false, mode: 'silent', path: null, returned: null, error: `${errText(err)}` });
    }
    if (!resolved.ok) {
      return finish({ ok: false, mode: 'silent', path: null, returned: null, error: resolved.error });
    }

    const backend = getNative();
    if (!backend) {
      return finish({ ok: false, mode: 'silent', path: resolved.path ?? null, returned: null, error: nativeError || 'koffi-unavailable' });
    }

    const beep = () => {
      try {
        return backend.beep(BEEP_ICONASTERISK) === true || backend.beep(BEEP_FALLBACK) === true;
      } catch {
        return false;
      }
    };

    if (resolved.kind === 'beep') {
      const beeped = beep();
      return finish({
        ok: beeped,
        mode: 'beep',
        path: null,
        returned: beeped,
        error: beeped ? null : 'MessageBeep returned false',
      });
    }

    if (resolved.exists !== true) {
      const beeped = beep();
      return finish({
        ok: beeped,
        mode: 'beep',
        path: resolved.path,
        returned: beeped,
        fallback: 'file-missing',
        error: `sound file not found: ${resolved.path}`,
      });
    }

    const played = backend.sound(resolved.path);
    if (played.threw === true) {
      const beeped = beep();
      return finish({
        ok: beeped,
        mode: 'beep',
        path: resolved.path,
        returned: null,
        fallback: 'play-sound-failed',
        error: played.error || 'PlaySoundW failed',
      });
    }
    return finish({
      ok: true,
      mode: 'file',
      path: resolved.path,
      returned: played.returned === true,
      error: null,
    });
  }

  /**
   * Current foreground HWND, for the "DSH is already focused" suppression rule.
   * `hwnd` is null when Windows reports none (desktop) or koffi is unavailable.
   */
  function foregroundWindow() {
    const backend = getNative();
    if (!backend) return { ok: false, hwnd: null, error: nativeError || 'koffi-unavailable' };
    const hwnd = backend.foreground();
    if (safeNumber(hwnd) === null || hwnd <= 0) {
      return { ok: false, hwnd: null, error: 'no-foreground-window' };
    }
    return { ok: true, hwnd, error: null };
  }

  /**
   * Last rectangle per HWND that passed the usability test. A minimized window
   * can lose both its rect and its placement rect (a window hidden before it was
   * ever placed), and the card still has to land on the screen the user was last
   * working on instead of the primary one. Bounded so a long-lived host cannot
   * accumulate dead handles.
   */
  const boundsCache = new Map();
  const BOUNDS_CACHE_LIMIT = 16;

  function remember(id, rect) {
    if (boundsCache.size >= BOUNDS_CACHE_LIMIT && !boundsCache.has(id)) {
      const oldest = boundsCache.keys().next();
      if (oldest.done !== true) boundsCache.delete(oldest.value);
    }
    boundsCache.set(id, rect);
  }

  /** The cached rect, but only while it still lands on a monitor we know about. */
  function cachedBounds(id, screens) {
    const rect = boundsCache.get(id);
    if (!rect) return null;
    const verdict = cardGeometry.checkAnchor(rect, screens);
    if (!verdict.ok) {
      boundsCache.delete(id);
      return null;
    }
    return rect;
  }

  /**
   * Screen rectangle of a live HWND, used to place the card on the right monitor.
   *
   * `source` says where the rectangle came from, because the three cases need
   * different explanations when a card still shows up on the wrong screen:
   *   'rect'            GetWindowRect while the window is visible - the truth;
   *   'normal-position' WINDOWPLACEMENT.rcNormalPosition - a minimized window;
   *   'cached'          the last usable rectangle seen for this HWND;
   *   'none'            nothing usable, let the card fall back to the primary
   *                     display (it logs `anchor-offscreen` when that happens).
   *
   * The usability test is `cardGeometry.checkAnchor`, the same function the card
   * process runs, so the host never hands over an anchor the card will reject.
   */
  function windowBounds(hwnd) {
    const id = safeNumber(hwnd);
    if (id === null || id <= 0) return { ok: false, rect: null, source: 'none', error: 'bad-hwnd' };
    const backend = getNative();
    if (!backend) return { ok: false, rect: null, source: 'none', error: nativeError || 'koffi-unavailable' };
    if (!backend.isWindow(id)) return { ok: false, rect: null, source: 'none', error: 'stale-hwnd' };

    // "On a screen at all?" needs one rectangle: the virtual screen is the
    // bounding box of every monitor, and it needs no display enumeration.
    const virtual = backend.virtualScreen();
    const screens = virtual ? [virtual] : [];

    const iconic = backend.isIconic(id);

    // A minimized window answers GetWindowRect with (-32000,-32000,160x28) - a
    // sentinel that sits on no monitor. That is precisely why 0.6.0 placed the
    // card on the primary screen; ask for the restore rectangle instead.
    if (iconic === true) {
      const normal = backend.normalPosition(id);
      const verdict = cardGeometry.checkAnchor(normal, screens);
      if (normal && verdict.ok) {
        remember(id, normal);
        return { ok: true, rect: normal, source: 'normal-position', iconic: true, error: null };
      }
      const cached = cachedBounds(id, screens);
      return {
        ok: cached !== null,
        rect: cached,
        source: cached ? 'cached' : 'none',
        iconic: true,
        error: cached ? null : `no usable anchor for a minimized window (${normal ? verdict.reason : 'GetWindowPlacement refused'})`,
      };
    }

    const rect = backend.windowRect(id);
    const verdict = cardGeometry.checkAnchor(rect, screens);
    if (rect && verdict.ok) {
      remember(id, rect);
      return { ok: true, rect, source: 'rect', iconic: iconic === true, error: null };
    }
    const cached = cachedBounds(id, screens);
    if (cached) {
      return { ok: true, rect: cached, source: 'cached', iconic: iconic === true, error: null };
    }
    return {
      ok: false,
      rect: null,
      source: 'none',
      iconic: iconic === true,
      error: rect ? verdict.reason : 'GetWindowRect returned false',
    };
  }

  /**
   * Bring a window to the front (card click). Electron has no backend here: the
   * host is plain Node, so only native can act.
   *
   * `via` names the step that actually worked, and `ok:false` with `via:'none'`
   * means every step was refused - the 0.6.0 real-machine case, where a bare
   * SetForegroundWindow hit the foreground lock and the click did nothing.
   * `steps`, `attach` and `verified` are forensics for /status.card.lastClick.
   */
  function focusWindow(hwnd) {
    const id = safeNumber(hwnd);
    if (id === null || id <= 0) {
      return { ok: false, backend: 'none', via: 'none', returned: false, steps: [], error: 'bad-hwnd' };
    }
    const backend = getNative();
    if (!backend) {
      return { ok: false, backend: 'none', via: 'none', returned: false, steps: [], error: nativeError || 'koffi-unavailable' };
    }
    if (!backend.isWindow(id)) {
      return { ok: false, backend: 'native', via: 'none', returned: false, steps: [], error: 'stale-hwnd' };
    }
    let result;
    try {
      result = backend.focus(id);
    } catch (err) {
      return { ok: false, backend: 'native', via: 'none', returned: false, steps: [], error: `focus threw: ${errText(err)}` };
    }
    return {
      ok: result.ok === true,
      backend: 'native',
      via: result.ok === true ? result.via ?? 'none' : 'none',
      returned: result.returned === true,
      steps: result.steps ?? [],
      attach: result.attach ?? null,
      verified: result.verified ?? null,
      error: result.ok === true ? null : result.error || 'focus-failed',
    };
  }

  /**
   * 0.14.0: ask a window to close itself (WM_CLOSE). Used for the graceful
   * click close of a cold card: the Electron main owns its own quit animation
   * and exits, destroying the window immediately - proc.kill() alone leaves a
   * corpse window on screen until the process unwinds. Best effort: a FALSE
   * return or a missing backend is a `{ ok:false }` answer, never a throw; the
   * card falls back to kill() either way.
   */
  function closeWindowGracefully(hwnd) {
    const id = safeNumber(hwnd);
    if (id === null || id <= 0) {
      return { ok: false, sent: false, error: 'bad-hwnd' };
    }
    const backend = getNative();
    if (!backend) {
      return { ok: false, sent: false, error: nativeError || 'koffi-unavailable' };
    }
    try {
      // WM_CLOSE = 0x0010; wParam/lParam unused.
      const sent = backend.postClose(id, 0x0010) === true;
      return sent
        ? { ok: true, sent: true, error: null }
        : { ok: false, sent: false, error: `PostMessageW returned false (errno ${lastErrno()})` };
    } catch (err) {
      return { ok: false, sent: false, error: `PostMessageW threw: ${errText(err)}` };
    }
  }

  return {
    /** Milliseconds since the presenter was created (used for /status.uptimeSeconds). */
    uptimeSeconds: () => Math.max(0, Math.round((Date.now() - createdAt) / 1000)),
    electronStatus,
    nativeStatus,
    runtimeStatus,
    listWindows,
    listNativeWindows,
    flash,
    playBeep,
    playSound,
    foregroundWindow,
    windowBounds,
    focusWindow,
    closeWindowGracefully,
    getState: () => ({ ...state }),
    noteError,
  };
}
