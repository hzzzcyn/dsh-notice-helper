// Stub presenter used by router-sim.mjs (injected through presenter-stub-loader.mjs).
// Behaviour is controlled by globalThis.__presenterStub; calls land in globalThis.__presenterCalls.
export function createPresenter({ log = () => {} } = {}) {
  const cfg = () => globalThis.__presenterStub ?? {};
  const calls = (globalThis.__presenterCalls = globalThis.__presenterCalls ?? { flashes: [], beeps: 0, logs: [] });

  const state = {
    // `hwnd` matters since 0.7.0: the router only asks for an anchor when the target has one.
    // 0.14.1: `targetNull` stages "no window focused yet" (first event after a restart).
    target:
      cfg().targetNull === true
        ? null
        : { id: 1, hwnd: cfg().targetHwnd ?? 4242, title: 'stub-window', reason: 'focused', at: Date.now() },
    lastFlash: null,
    lastSound: null,
    lastError: null,
  };

  const api = {
    uptimeSeconds: () => 1,
    electronStatus: () => ({
      available: cfg().electronAvailable !== false,
      error: cfg().electronAvailable === false ? 'stub: electron unavailable' : null,
    }),
    nativeStatus: () => ({
      available: cfg().nativeAvailable === true,
      koffiPath: cfg().nativeAvailable === true ? (cfg().koffiPath ?? 'stub:/koffi/index.cjs') : null,
      error: cfg().nativeAvailable === true ? null : (cfg().nativeError ?? 'stub: koffi unavailable'),
    }),
    runtimeStatus: () =>
      cfg().runtime ?? {
        electron: null,
        node: '22.19.0',
        electronRunAsNode: true,
        execPath: 'C:/stub/DeepSeek Harness.exe',
        resourcesPath: 'C:/stub/resources',
        platform: 'win32',
        arch: 'x64',
      },
    listWindows: () => ({
      windows: cfg().windows ?? [{ id: 1, title: 'stub-window', visible: true, bounds: { x: 0, y: 0, width: 1200, height: 800 } }],
      error: cfg().windowsError ?? null,
    }),
    async flash(on) {
      calls.flashes.push(on);
      // 0.14.1: `targetAfterFlash` stages the pick succeeding during the flash -
      // the real presenter WRITES state.target inside flash -> pickNativeWindow.
      if (cfg().targetAfterFlash !== undefined) {
        state.target = { id: 2, hwnd: cfg().targetAfterFlash, title: 'stub-window', reason: 'flash-pick', at: Date.now() };
      }
      const ok = cfg().flashOk !== false;
      const result = {
        ok,
        backend: ok ? (cfg().backend ?? 'electron') : 'none',
        action: on ? 'start' : 'stop',
        error: ok ? null : (cfg().flashError ?? 'no-window'),
        at: Date.now(),
      };
      state.lastFlash = result;
      return result;
    },
    playBeep() {
      calls.beeps += 1;
      const mode = cfg().soundMode ?? 'webaudio';
      const sound = { ok: mode !== 'silent', mode, error: cfg().soundError ?? null, at: Date.now(), confirmed: mode === 'webaudio' };
      state.lastSound = sound;
      return sound;
    },
    playSound(spec, { record = true } = {}) {
      calls.beeps += 1;
      calls.sounds = calls.sounds ?? [];
      calls.sounds.push({ spec, record, at: Date.now() });
      const mode = cfg().soundMode ?? 'webaudio';
      const sound = {
        ok: mode !== 'silent',
        mode,
        path: spec ? 'stub:/Media/stub.wav' : null,
        returned: mode !== 'silent',
        error: cfg().soundError ?? null,
        at: Date.now(),
      };
      if (record) state.lastSound = sound;
      return sound;
    },
    foregroundWindow() {
      const hwnd = cfg().foregroundHwnd ?? 0;
      return { ok: hwnd > 0, hwnd: hwnd > 0 ? hwnd : null, error: hwnd > 0 ? null : 'no-foreground-window' };
    },
    // 0.7.0 shape: `source` says where the anchor came from.
    windowBounds() {
      return cfg().windowBounds ?? { ok: true, rect: { x: 0, y: 0, width: 1200, height: 800 }, source: 'rect', error: null };
    },
    focusWindow(hwnd) {
      calls.focuses = calls.focuses ?? [];
      calls.focuses.push(hwnd);
      const ok = cfg().focusOk !== false;
      return {
        ok,
        backend: 'native',
        via: ok ? (cfg().focusVia ?? 'setforeground') : 'none',
        returned: ok,
        steps: ok ? [cfg().focusVia ?? 'setforeground'] : ['setforeground-false'],
        error: ok ? null : 'stub: focus refused',
      };
    },
    getState: () => ({ ...state }),
    // 0.14.1: lets a sim stage an explicit target (or clear it with null) mid-test.
    setTarget(t) {
      state.target = t;
    },
    noteError(where, err) {
      const text = `${where}: ${err && err.message ? err.message : String(err)}`;
      state.lastError = text;
      try {
        log(`[dsh-notice-helper] ${text}`);
      } catch {
        // ignore
      }
      return text;
    },
  };
  // 0.14.1: latest instance registry - the sim reaches the live controller the
  // way index.js does (through this returned object), e.g. to clear state.target
  // between scenarios to stage "first event after restart".
  globalThis.__presenterStubInstances = globalThis.__presenterStubInstances ?? [];
  globalThis.__presenterStubInstances.push(api);
  return api;
}
