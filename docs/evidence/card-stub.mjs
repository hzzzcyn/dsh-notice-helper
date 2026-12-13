// Stub card controller used by router-sim.mjs (0.11.0 merge/anchor section).
// The real lib/card.js spawns electron.exe; this stub only records what the
// router handed it, so `anchorRect`, `anchorSource` and in-place updates are
// observable offline. Behaviour comes from globalThis.__cardStub, calls land in
// globalThis.__cardCalls, and visible/pid live in globalThis.__cardStubState so
// a controller rebuilt by refreshCard() keeps the same fake screen state.

// 0.13.0: index.js imports the pure whitelist builder alongside createCard.
// The stub mirrors the real lib/card.js table (approval/plan-review only).
const KIND_ACTION_WHITELIST = {
  approval: ['allow', 'reject'],
  'plan-review': ['approve', 'decline'],
};

export function buildInteractiveField(kind, sessionId) {
  const actions = KIND_ACTION_WHITELIST[kind];
  if (!Array.isArray(actions) || actions.length === 0) return undefined;
  return {
    actions: [...actions],
    ...(typeof sessionId === 'string' && sessionId ? { sessionId } : {}),
  };
}

// 0.14.1: index.js now imports this too, so the stub mirrors the real
// lib/card.js contract (there is NO payload-borne passthrough: the snapshot is
// always rebuilt from hints.target / hints.anchorTrace with whitelisted shapes,
// which is exactly why the old hints-less card.show calls froze null/[]).
export function normalizeShowSnapshot(payload, hints = {}) {
  const rawHwnd = payload?.hwnd ?? null;
  const target = hints?.target && typeof hints.target === 'object' ? hints.target : null;
  return {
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

export function createCard(opts = {}) {
  const cfg = () => globalThis.__cardStub ?? {};
  // 0.14.1: expose the callbacks index.js injects so the sim can invoke the
  // click fallback through the same wiring the host uses. Rebuilt controllers
  // (refreshCard) re-capture on every createCard call.
  globalThis.__cardCallOpts = globalThis.__cardCallOpts ?? {};
  if (typeof opts.onClick === 'function') globalThis.__cardCallOpts.onClick = opts.onClick;
  if (typeof opts.onNoTargetHwnd === 'function') globalThis.__cardCallOpts.onNoTargetHwnd = opts.onNoTargetHwnd;
  const calls = (globalThis.__cardCalls = globalThis.__cardCalls ?? {
    warm: 0,
    show: [],
    update: [],
    close: [],
    setPrewarm: [],
    dispose: 0,
    noteErrors: [],
  });
  const shared = (globalThis.__cardStubState = globalThis.__cardStubState ?? {
    visible: false,
    pid: cfg().pid ?? 9001,
  });

  return {
    warm() {
      calls.warm += 1;
      return { ok: true, warm: true, pid: shared.pid };
    },
    show(fields, hints) {
      calls.show.push({ fields, hints });
      const result = cfg().showQueue?.shift?.() ?? cfg().show ?? { spawned: true, warm: false, reason: null, pid: shared.pid };
      shared.visible = result.spawned === true || result.warm === true;
      if (result.pid !== undefined && result.pid !== null) shared.pid = result.pid;
      return result;
    },
    update(fields) {
      calls.update.push({ fields });
      const result = cfg().update ?? { updated: true, mode: 'warm', reason: null, pid: shared.pid };
      if (result.updated !== true) shared.visible = false;
      return result;
    },
    isShowing() {
      return typeof cfg().showing === 'boolean' ? cfg().showing : shared.visible;
    },
    close(reason) {
      calls.close.push(reason);
      shared.visible = false;
      return true;
    },
    setPrewarm(flag) {
      calls.setPrewarm.push(flag === true);
      return { ok: true, enabled: flag === true };
    },
    status() {
      if (cfg().statusOverride) return cfg().statusOverride;
      return {
        available: true,
        electronPath: 'stub:/electron.exe',
        electronError: null,
        lastCard: {
          pid: shared.pid,
          visible: shared.visible,
          placed: cfg().placed ?? null,
          reason: null,
          at: null,
          updates: calls.update.length,
        },
        lastClick: null,
        lastError: null,
        prewarm: {
          enabled: opts.prewarm !== false,
          alive: false,
          pid: null,
          pipe: null,
          rssMb: null,
          startedAt: null,
          idleExitAt: null,
          warmShows: 0,
          coldSpawns: 0,
          lastError: null,
        },
      };
    },
    dispose() {
      calls.dispose += 1;
    },
    noteError(message) {
      const text = String(message);
      calls.noteErrors.push(text);
      return text;
    },
  };
}
