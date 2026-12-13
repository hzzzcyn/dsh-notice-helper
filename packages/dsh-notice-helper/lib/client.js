/**
 * dsh-notice-helper - client half.
 *
 * ABI (measured, 2026-11-19): the DSH page half is NOT an ES module. The host
 * evaluates this file as a plain script and it must self-register on the global
 * module loader:
 *
 *   window.__ModuleLoader__.load({ id, factory: (require) => module.exports });
 *
 * So: no top-level `import` / `export` anywhere in this file, and the factory
 * must end with `return module.exports`. Reference implementation:
 * `profiles/<profile>/node_modules/dsh-agent-desk/lib/client.js`.
 * Shipping ESM here fails the whole web boot with
 * `Uncaught SyntaxError: Unexpected token 'export'`.
 *
 * Watches the set of pending interactions ("something waits for my
 * confirmation") and posts a same-origin event to the host half, which flashes
 * the DSH taskbar button and plays a short tone (see docs/ARCHITECTURE.md).
 * Runs in the DSH renderer; the observation path never touches the DOM.
 *
 * 0.5.0 adds the settings page ("设置 → 通知助手") further down this file;
 * 0.6.0 regroups it by channel (闪任务栏 / 提示音 / 桌面卡片): each group owns
 * one switch, and a group's detail block is only rendered while that switch is
 * on — the decision comes from the pure `groupPlan()`.
 * React is resolved lazily inside apply() — never at factory scope, so the
 * loader ABI check still sees a require-free factory — and registration is
 * wrapped in try/catch: a missing slot service only costs the page, never the
 * notifications. Pure helpers are re-exported through `exports.__test`.
 *
 * The host half can degrade to `none` (no electron, no koffi). When its reply
 * says `ok:false`, or the route cannot be reached at all, this half raises one
 * system `Notification` (silent: the host already owns the sound). A granted
 * permission is reused; `denied` is honoured and warned about only once.
 *
 * Rules that keep this safe:
 *   - never throw: every failure is a console.warn();
 *   - probe several DSH generations and silently disable when none matches;
 *   - only signal on a *new* pending key, or when the count drops to zero;
 *   - do not keep timers/subscriptions after the plugin is disposed.
 *
 * Probe order (see docs/ARCHITECTURE.md):
 *   1. ctx.uiSession.pendingInteractions
 *   2. ctx.uiSession.sessionStatus
 *   3. ctx.sessions.list snapshot (SessionSummary.pendingInteraction)
 *   4. ctx.sessions snapshot
 */
window.__ModuleLoader__.load({
  id: 'dsh-notice-helper',
  factory: (require) => {
    'use strict';

    var module = { exports: {} };
    var exports = module.exports;

    const ENDPOINT = '/dsh-notice-helper/event';
    const DEBOUNCE_MS = 300;
    const FALLBACK_TITLE = 'DSH 会话';
    const MAX_BODY = 120;
    const NOTIFY_PREFIX = 'dsh-notice-helper';

    /** 0.14.0: last click->openSession failure, exposed via exports.__test. */
    let lastClickError = null;

    const KINDS = new Set(['approval', 'question', 'plan-review', 'other']);
    const KIND_BODY = {
      approval: '有一个操作等你确认',
      question: '有一个问题等你回答',
      'plan-review': '有一份方案等你确认',
      other: '有待确认的事项',
    };

    // 0.9.0 completion notifications. The page half only sees the green dot
    // (`completionUnread`); the end reason stays in the host's turn/end stream.
    // Copy lives in the card renderer, so the host writes no Chinese here.
    const COMPLETION_SOUND_KIND = Object.freeze({ success: 'complete', failed: 'failed' });

    /** Read the set of session ids whose green dot is currently on. */
    function completionIds(snapshot) {
      const ids = new Set();
      if (!snapshot) return ids;
      if (snapshot instanceof Map) {
        for (const [key, value] of snapshot) {
          if (value && value.completionUnread === true) ids.add(String(key));
        }
      } else if (typeof snapshot === 'object') {
        for (const [key, value] of Object.entries(snapshot)) {
          if (value && value.completionUnread === true) ids.add(String(key));
        }
      }
      return ids;
    }

    // --- self-diagnosis (0.2.5) ---------------------------------------------
    // The page half cannot be inspected from the host, so it reports what it
    // actually saw through the existing event route (`event: 'page-report'`).
    // Reporting is fire-and-forget: never awaited, every failure swallowed, no
    // effect whatsoever on the pending-interaction flow or the notifications.

    function errText(err) {
      if (typeof err === 'string') return err;
      if (err instanceof Error) return err.message || String(err);
      try {
        return String(err);
      } catch {
        return 'unknown error';
      }
    }

    /** Read a possibly hostile ctx path without letting a getter throw. */
    function readPath(root, keys) {
      try {
        let value = root;
        for (const key of keys) {
          if (value === null || value === undefined) return null;
          value = value[key];
        }
        return value ?? null;
      } catch {
        return null;
      }
    }

    function probeDiagnostics(ctx) {
      const candidates = [
        ['uiSession.pendingInteractions', readPath(ctx, ['uiSession', 'pendingInteractions'])],
        ['uiSession.sessionStatus', readPath(ctx, ['uiSession', 'sessionStatus'])],
        ['sessions.list', readPath(ctx, ['sessions', 'list'])],
        ['sessions', readPath(ctx, ['sessions'])],
      ];
      const out = [];
      for (const [name, candidate] of candidates) {
        const hasGetSnapshot = typeof candidate?.getSnapshot === 'function';
        const entry = {
          name,
          exists: candidate !== null && candidate !== undefined,
          hasGetSnapshot,
          snapshotType: null,
          itemCount: null,
        };
        if (hasGetSnapshot) {
          try {
            const snapshot = candidate.getSnapshot();
            entry.snapshotType = Array.isArray(snapshot) ? 'array' : typeof snapshot;
            entry.itemCount = extract(snapshot, null, 0).length;
          } catch (err) {
            entry.error = errText(err);
          }
        }
        out.push(entry);
      }
      return out;
    }

    function ctxFlagsOf(ctx) {
      return {
        sessions: Boolean(readPath(ctx, ['sessions'])),
        sessionsList: Boolean(readPath(ctx, ['sessions', 'list'])),
        uiSession: Boolean(readPath(ctx, ['uiSession'])),
        uiSessionPendingInteractions: Boolean(readPath(ctx, ['uiSession', 'pendingInteractions'])),
        uiSessionSessionStatus: Boolean(readPath(ctx, ['uiSession', 'sessionStatus'])),
      };
    }

    /** First session summary of ctx.sessions.list, reduced to safe facts. */
    function sampleOf(ctx) {
      try {
        const list = readPath(ctx, ['sessions', 'list']);
        if (!list || typeof list.getSnapshot !== 'function') return null;
        const byId = list.getSnapshot()?.byId;
        if (!byId || typeof byId !== 'object') return null;
        const firstKey = Object.keys(byId)[0];
        if (firstKey === undefined) return null;
        const summary = byId[firstKey];
        if (!summary || typeof summary !== 'object') return null;

        const pending = summary.pendingInteraction;
        let preview;
        try {
          preview = JSON.stringify(pending);
          if (preview === undefined) preview = String(pending);
          if (preview.length > 200) preview = preview.slice(0, 200);
        } catch {
          preview = 'unserializable';
        }
        return {
          keys: Object.keys(summary).slice(0, 20),
          pendingInteraction: { type: typeof pending, preview },
        };
      } catch (err) {
        return { error: errText(err) };
      }
    }

    /**
     * POST one diagnostic record. Never throws, never returns a promise, and
     * never blocks the caller: the request is sent with `keepalive` and its
     * outcome is ignored on purpose.
     *
     * `flush` fires on every pending-interaction change, so by default it stays
     * light: only the counts and keys we already have. The expensive inspection
     * (probe every candidate, walk the snapshots) is reserved for the stages
     * that run once per page load, plus the first flush that actually raises a
     * notification — that is the one moment worth a full snapshot.
     */
    function report(ctx, stage, extra) {
      try {
        const heavy = stage !== 'flush' || (extra && extra.heavy === true);
        const data = {
          stage,
          source: extra && Object.prototype.hasOwnProperty.call(extra, 'source') ? extra.source : null,
        };
        if (heavy) {
          data.probe = probeDiagnostics(ctx);
          data.ctxFlags = ctxFlagsOf(ctx);
          data.sample = sampleOf(ctx);
        }
        if (extra) {
          for (const key of Object.keys(extra)) {
            if (key === 'source' || key === 'heavy') continue;
            data[key] = extra[key];
          }
        }
        const pending = fetch(ENDPOINT, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ event: 'page-report', ts: Date.now(), data }),
          keepalive: true,
        });
        if (pending && typeof pending.catch === 'function') pending.catch(() => {});
      } catch {
        // diagnostics are best-effort only
      }
    }

    /**
     * Plugin entry point. Returns a disposer; never throws.
     *
     * @param {object} ctx - DSH client root context.
     * @returns {() => void} dispose callback.
     */
    function apply(ctx) {
      report(ctx, 'apply');
      // Additive only: the settings page (and its nav icon) register themselves.
      // Their cleanup is chained into the returned disposer; any failure here is
      // a warning — the observation chain below must run regardless.
      let offSettings = () => {};
      try {
        offSettings = registerSettingsPage(ctx) || offSettings;
      } catch (err) {
        console.warn('[dsh-notice-helper] settings section registration failed; notifications unaffected', err);
      }
      try {
        const offNotifications = install(ctx);
        // 0.9.0: a separate watcher, so the pending-interaction chain below
        // stays byte-for-byte unchanged and the two never swallow each other.
        let offCompletion = () => {};
        try {
          offCompletion = installCompletion(ctx);
        } catch (err) {
          report(ctx, 'completion-error', { error: errText(err) });
          console.warn('[dsh-notice-helper] completion watcher failed; pending notifications unaffected', err);
        }
        // 0.13.0: card answers -> pending.answer(). Isolated like the watcher
        // above: a bridge failure must never touch the notification chain.
        let offAnswerBridge = () => {};
        try {
          offAnswerBridge = installAnswerBridge(ctx);
        } catch (err) {
          report(ctx, 'answer-bridge-error', { error: errText(err) });
          console.warn('[dsh-notice-helper] card answer bridge failed; notifications unaffected', err);
        }
        // 0.14.0: card click -> uiWorkspace.openSession(sessionId). Isolated
        // from the answer bridge: a missing/old uiWorkspace costs nothing else.
        let offClickBridge = () => {};
        try {
          offClickBridge = installClickBridge(ctx);
        } catch (err) {
          report(ctx, 'click-bridge-error', { error: errText(err) });
          console.warn('[dsh-notice-helper] card click bridge failed; notifications unaffected', err);
        }
        return () => {
          offSettings();
          offNotifications();
          offCompletion();
          offAnswerBridge();
          offClickBridge();
        };
      } catch (err) {
        report(ctx, 'error', { error: errText(err) });
        console.warn('[dsh-notice-helper] apply failed; notifications disabled', err);
        offSettings();
        return () => {};
      }
    }

    function install(ctx) {
      const source = pickSource(ctx);
      if (!source) {
        report(ctx, 'no-source');
        console.warn('[dsh-notice-helper] no pending-interaction source found; notifications disabled');
        return () => {};
      }

      const initial = readItems(ctx, source) || [];
      let known = new Map(initial.map((item) => [item.key, item]));
      let debounceTimer = null;
      let disposed = false;
      let reportedAttention = false;

      const flush = () => {
        if (disposed) return;
        try {
          const nextItems = readItems(ctx, source);
          if (nextItems === null) {
            // Transient read failure: keep the old baseline, but say so.
            report(ctx, 'flush', { source: source.name, items: null, keys: [], error: 'snapshot unreadable' });
            return;
          }
          const next = new Map(nextItems.map((item) => [item.key, item]));
          let added = null;
          for (const [key, item] of next) {
            if (!known.has(key)) {
              added = item;
              break;
            }
          }
          const previousCount = known.size;
          known = next;
          let heavy = false;
          if (added) {
            heavy = !reportedAttention;
            reportedAttention = true;
            sendAttention(ctx, added, next.size);
          } else if (next.size === 0 && previousCount > 0) {
            send({ event: 'clear', count: 0, ts: Date.now() });
          }
          report(ctx, 'flush', {
            source: source.name,
            items: next.size,
            keys: Array.from(next.keys()).slice(0, 10),
            heavy,
          });
        } catch (err) {
          report(ctx, 'flush', { source: source.name, items: null, keys: [], error: errText(err) });
          console.warn('[dsh-notice-helper] flush failed', err);
        }
      };

      const schedule = () => {
        if (disposed) return;
        if (debounceTimer !== null) clearTimeout(debounceTimer);
        debounceTimer = setTimeout(() => {
          debounceTimer = null;
          flush();
        }, DEBOUNCE_MS);
      };

      let unsubscribe = () => {};
      const dispose = () => {
        if (disposed) return;
        disposed = true;
        if (debounceTimer !== null) {
          clearTimeout(debounceTimer);
          debounceTimer = null;
        }
        try {
          unsubscribe();
        } catch (err) {
          console.warn('[dsh-notice-helper] unsubscribe failed', err);
        }
      };

      try {
        const result = source.subscribe(schedule);
        if (typeof result === 'function') unsubscribe = result;
      } catch (err) {
        report(ctx, 'error', { source: source.name, error: errText(err) });
        console.warn('[dsh-notice-helper] subscribe failed; notifications disabled', err);
        disposed = true;
        return () => {};
      }

      report(ctx, 'installed', { source: source.name });

      try {
        if (typeof ctx?.on === 'function') ctx.on('dispose', dispose);
      } catch (err) {
        console.warn('[dsh-notice-helper] dispose hook failed', err);
      }

      return dispose;
    }

    /**
     * 0.9.0: watch only the green-dot edge. One session is reported exactly once
     * per no-green -> green transition; clearing the dot (returning to the main
     * view) only removes it from `known` and never sends anything by itself.
     */
    function installCompletion(ctx) {
      const store = asStore('uiSession.sessionStatus', ctx?.uiSession?.sessionStatus);
      if (!store) {
        report(ctx, 'completion-install', { reason: 'no-sessionStatus-store' });
        return () => {};
      }

      let known = new Set();
      try {
        known = completionIds(store.getSnapshot());
      } catch (err) {
        report(ctx, 'completion-install', { reason: 'snapshot-failed', error: errText(err) });
      }

      const flush = () => {
        let current;
        try {
          current = completionIds(store.getSnapshot());
        } catch (err) {
          report(ctx, 'completion-flush', { error: errText(err) });
          return;
        }
        for (const id of current) {
          if (known.has(id)) continue;
          known.add(id);
          const info = detectThemeInfo();
          send({
            event: 'complete',
            sessionId: id,
            title: resolveTitle(ctx, id),
            theme: info.theme,
            themeSource: info.source,
            view: viewInfo(),
            ts: Date.now(),
          });
        }
        // Clearing the dot is not a notification; it only re-arms this session.
        known = current;
      };

      let unsubscribe = () => {};
      try {
        const result = store.subscribe(flush);
        if (typeof result === 'function') unsubscribe = result;
      } catch (err) {
        report(ctx, 'completion-error', { error: errText(err) });
        console.warn('[dsh-notice-helper] completion subscribe failed', err);
        return () => {};
      }
      report(ctx, 'completion-install', { known: known.size });

      const dispose = () => {
        try {
          unsubscribe();
        } catch (err) {
          console.warn('[dsh-notice-helper] completion unsubscribe failed', err);
        }
      };
      try {
        if (typeof ctx?.on === 'function') ctx.on('dispose', dispose);
      } catch (err) {
        console.warn('[dsh-notice-helper] completion dispose hook failed', err);
      }
      return dispose;
    }

    /** Try the documented probes in order and return the first readable store. */
    function pickSource(ctx) {
      const candidates = [
        ['uiSession.pendingInteractions', ctx?.uiSession?.pendingInteractions],
        ['uiSession.sessionStatus', ctx?.uiSession?.sessionStatus],
        ['sessions.list', ctx?.sessions?.list],
        ['sessions', ctx?.sessions],
      ];
      for (const [name, candidate] of candidates) {
        const store = asStore(name, candidate);
        if (!store) continue;
        try {
          const snapshot = store.getSnapshot();
          if (snapshot === undefined || snapshot === null) continue;
          return store;
        } catch (err) {
          console.warn(`[dsh-notice-helper] probe ${name} failed`, err);
        }
      }
      return null;
    }

    function asStore(name, candidate) {
      if (!candidate || typeof candidate !== 'object') return null;
      if (typeof candidate.getSnapshot !== 'function') return null;
      return {
        name,
        getSnapshot: () => candidate.getSnapshot(),
        subscribe: (listener) =>
          typeof candidate.subscribe === 'function' ? candidate.subscribe(listener) : () => {},
      };
    }

    /** Read + normalize the pending set; returns null when the snapshot is unreadable. */
    function readItems(ctx, source) {
      try {
        const items = collectItems(source.name, source.getSnapshot());
        const seen = new Set();
        const result = [];
        for (const item of items) {
          if (seen.has(item.key)) continue;
          seen.add(item.key);
          result.push(item);
        }
        return result;
      } catch (err) {
        console.warn('[dsh-notice-helper] snapshot read failed', err);
        return null;
      }
    }

    /** Normalize whatever shape the probe returned into { key, sessionId, kind } items. */
    function collectItems(sourceName, snapshot) {
      return extract(snapshot, null, 0);
    }

    function extract(value, sessionHint, depth) {
      const out = [];
      if (value === null || value === undefined || depth > 5) return out;

      if (value instanceof Map) {
        for (const [key, child] of value) {
          const hint = sessionHint ?? (typeof key === 'string' ? key : null);
          if (child instanceof Map || Array.isArray(child)) {
            out.push(...extract(child, hint, depth + 1));
          } else {
            const item = itemOf(hint, child);
            if (item) out.push(item);
          }
        }
        return out;
      }

      if (Array.isArray(value)) {
        for (const child of value) {
          if (child instanceof Map || Array.isArray(child)) {
            out.push(...extract(child, sessionHint, depth + 1));
          } else {
            const item = itemOf(sessionHint ?? idOf(child), child);
            if (item) out.push(item);
          }
        }
        return out;
      }

      if (typeof value === 'object') {
        // SessionListState: { ids, byId, current, ... }
        if (value.byId && typeof value.byId === 'object') {
          for (const [sessionId, summary] of Object.entries(value.byId)) {
            const item = itemOf(sessionId, summary);
            if (item) out.push(item);
          }
          return out;
        }
        if (Array.isArray(value.items)) {
          return extract(value.items, sessionHint, depth + 1);
        }

        const single = itemOf(sessionHint ?? idOf(value), value);
        if (single) {
          out.push(single);
          return out;
        }

        // A per-session map: { sessionId: statusOrInteraction }
        for (const [key, child] of Object.entries(value)) {
          if (child && typeof child === 'object') {
            out.push(...extract(child, sessionHint ?? key, depth + 1));
          }
        }
      }
      return out;
    }

    function idOf(value) {
      if (!value || typeof value !== 'object') return null;
      return value.sessionId ?? value.session?.sessionId ?? value.id ?? null;
    }

    function itemOf(sessionId, value) {
      if (value === null || value === undefined) return null;
      if (typeof value === 'string') {
        const kind = normalizeKind(value);
        return kind ? { key: `${sessionId ?? 'unknown'}:${kind}`, sessionId: sessionId ?? null, kind } : null;
      }
      if (typeof value !== 'object') return null;
      const kind = kindOf(value);
      if (!kind) return null;
      // 0.14.3 fix: on real DSH the live answer()/review live on the inner
      // pendingInteraction (or pending[0]) object, NOT on the session-status
      // wrapper that kindOf() inspected. The answer bridge calls raw.answer(),
      // so hand it the inner object; keep the wrapper for other consumers.
      const inner =
        value.pendingInteraction && typeof value.pendingInteraction === 'object'
          ? value.pendingInteraction
          : Array.isArray(value.pending) && value.pending.length > 0 && typeof value.pending[0] === 'object'
            ? value.pending[0]
            : value;
      const id = inner.key ?? value.key ?? value.rpcId ?? value.requestId ?? value.id ?? sessionId ?? 'unknown';
      return { key: String(id), sessionId: sessionId ?? value.sessionId ?? null, kind, raw: inner, wrapper: inner === value ? undefined : value };
    }

    function kindOf(value) {
      if (!value || typeof value !== 'object') return null;
      if (Array.isArray(value.pending)) {
        return value.pending.length > 0 ? kindOf(value.pending[0]) || 'other' : null;
      }
      if (value.pending && typeof value.pending === 'object') {
        return kindOf(value.pending) || 'other';
      }
      if (value.pendingInteraction) {
        const raw =
          typeof value.pendingInteraction === 'string'
            ? value.pendingInteraction
            : value.pendingInteraction.kind;
        return normalizeKind(raw) || 'other';
      }
      if (value.pending === true) return 'other';
      if (typeof value.kind === 'string') {
        const kind = normalizeKind(value.kind);
        if (kind) return kind;
      }
      if (typeof value.type === 'string') {
        if (value.type.startsWith('approval/')) return 'approval';
        if (value.type.startsWith('question/')) return 'question';
        if (value.type.startsWith('plan')) return 'plan-review';
      }
      return null;
    }

    function normalizeKind(raw) {
      if (typeof raw !== 'string') return null;
      const value = raw.trim().toLowerCase();
      if (value === 'plan_review' || value === 'planreview') return 'plan-review';
      if (value === 'plan') return 'plan-review';
      return KINDS.has(value) ? value : null;
    }

    function resolveTitle(ctx, sessionId) {
      if (sessionId === null || sessionId === undefined) return FALLBACK_TITLE;
      try {
        const snapshot = ctx?.sessions?.list?.getSnapshot?.();
        const summary = snapshot?.byId?.[String(sessionId)];
        if (summary) {
          if (typeof summary.title === 'string' && summary.title.length > 0) return summary.title;
          if (typeof summary.displayTitle === 'string' && summary.displayTitle.length > 0) {
            return summary.displayTitle;
          }
        }
      } catch (err) {
        console.warn('[dsh-notice-helper] title lookup failed', err);
      }
      return FALLBACK_TITLE;
    }

    function sendAttention(ctx, item, count) {
      var info = detectThemeInfo();
      send({
        event: 'attention',
        count,
        kind: item.kind,
        // 0.11.0 D3: the host merges repeats per session; it needs the id.
        sessionId: item.sessionId ?? null,
        title: resolveTitle(ctx, item.sessionId),
        body: bodyFor(item.kind, count),
        theme: info.theme,
        themeSource: info.source,
        // 0.11.0 D2: page-side screen facts for the fallback anchor.
        view: viewInfo(),
        ts: Date.now(),
      });
    }

    // DSH's own dark theme lives on `body[data-ds-dark-theme]` (verified in the
    // host asar, design-platform.css). Reading that attribute is the whole
    // contract: the card follows DSH, not the Windows setting, which is why 0.6.0
    // drew a white card on a dark app.
    //
    // 0.11.0 D4: a failed read used to mean 'light', which drew a white card on a
    // dark app (the user saw "one white, one matching"). The last theme read from
    // the DOM is remembered for the lifetime of this page module, so a transient
    // miss reuses it (`source:'cache'`); only a first-ever miss falls back to
    // 'system' (`source:'system'`), where the card follows Windows as before.
    var THEME_ATTR = 'data-ds-dark-theme';
    var lastDetectedTheme = null;

    /** @returns {{theme: 'dark'|'light'|'system', source: 'attr'|'cache'|'system'}} */
    function detectThemeInfo() {
      var read = null;
      try {
        var doc = typeof document === 'undefined' ? null : document;
        var body = doc ? doc.body : null;
        if (body) {
          if (typeof body.hasAttribute === 'function') {
            read = body.hasAttribute(THEME_ATTR) ? 'dark' : 'light';
          } else if (typeof body.getAttribute === 'function') {
            read = body.getAttribute(THEME_ATTR) === null ? 'light' : 'dark';
          }
        }
      } catch (err) {
        read = null;
      }
      if (read === 'dark' || read === 'light') {
        lastDetectedTheme = read;
        return { theme: read, source: 'attr' };
      }
      if (lastDetectedTheme) return { theme: lastDetectedTheme, source: 'cache' };
      return { theme: 'system', source: 'system' };
    }

    function detectTheme() {
      return detectThemeInfo().theme;
    }

    /** Offline checks only: forget the cached theme (a fresh page starts cold). */
    function resetThemeCache() {
      lastDetectedTheme = null;
    }

    /**
     * 0.11.0 D2: the screen the page is actually on. The host's native window
     * probe is the first choice, but when koffi is unavailable (or the window is
     * minimized to a sentinel rect) this is the only honest anchor left - it
     * keeps the card off the primary screen. Every field is validated: a partial
     * or nonsense answer is reported as null, never as a made-up rectangle.
     */
    function viewInfo() {
      try {
        var scr = typeof window === 'undefined' ? null : window.screen;
        if (!scr) return null;
        var availLeft = finiteOrNull(scr.availLeft);
        var availTop = finiteOrNull(scr.availTop);
        var availWidth = finiteOrNull(scr.availWidth);
        var availHeight = finiteOrNull(scr.availHeight);
        if (availLeft === null || availTop === null) return null;
        if (availWidth === null || availWidth <= 0 || availHeight === null || availHeight <= 0) return null;
        return {
          availLeft: availLeft,
          availTop: availTop,
          availWidth: availWidth,
          availHeight: availHeight,
          screenX: finiteOrNull(window.screenX),
          screenY: finiteOrNull(window.screenY),
          devicePixelRatio: finiteOrNull(window.devicePixelRatio),
        };
      } catch (err) {
        return null;
      }
    }

    function finiteOrNull(value) {
      return typeof value === 'number' && isFinite(value) ? value : null;
    }

    function bodyFor(kind, count) {
      const text = count > 1 ? `共 ${count} 项待确认` : KIND_BODY[kind] || KIND_BODY.other;
      return text.slice(0, MAX_BODY);
    }

    /*
     * ===================== 卡片应答桥（0.13.0） =====================
     * 桌面卡片上的「允许一次 / 拒绝 / 同意执行 / 需要修改」按钮最终通过
     * 宿主 /status 的 card.lastAnswer 露出（stdout `answered choice=…`）。
     * 这个 1 秒轮询器把该事件接回 ctx 里对应的 pending 实例：
     *   approval     -> pending.answer('allowed-once' | 'rejected')
     *   plan-review  -> pending.answer({answers:[{id, selected:[label]}]})
     *                   （approve/decline 的 label 必须原样回传，不得改写）
     * question / other 没有卡片应答通道，永不匹配。全链路不抛错。
     */
    const ANSWER_POLL_MS = 1000;
    const CARD_ANSWER_ENDPOINT = '/dsh-notice-helper/status';
    const CARD_LAST_ANSWER_KINDS = {
      approval: new Set(['allowed-once', 'rejected']),
      'plan-review': new Set(['approve', 'decline']),
    };
    /** Mirror of the host whitelist; a rejected choice keeps lastAnswer.ok=false. */
    const CARD_ANSWER_CHOICES = new Set(['allowed-once', 'rejected', 'approve', 'decline']);

    /**
     * Pure: can this pending item be answered from the card? Only the two
     * interactive kinds count, and only while a real answer() exists.
     */
    function answerableItem(item) {
      if (!item || typeof item !== 'object') return false;
      if (item.kind !== 'approval' && item.kind !== 'plan-review') return false;
      return typeof item.raw?.answer === 'function';
    }

    /** Pure: classify a /status card.lastAnswer payload against an item. */
    function matchAnswer(item, lastAnswer) {
      if (!answerableItem(item)) return { ok: false };
      if (!isAnswerPayload(lastAnswer)) return { ok: false };
      const allowed = CARD_LAST_ANSWER_KINDS[item.kind];
      if (!allowed.has(lastAnswer.choice)) return { ok: false };
      if (item.sessionId && typeof lastAnswer.sessionId === 'string' && lastAnswer.sessionId) {
        if (lastAnswer.sessionId !== item.sessionId) return { ok: false };
      }
      return { ok: true, choice: lastAnswer.choice };
    }

    /** Pure: shape check for the lastAnswer object surfaced by GET /status. */
    function isAnswerPayload(value) {
      return Boolean(value)
        && typeof value === 'object'
        && typeof value.choice === 'string'
        && CARD_ANSWER_CHOICES.has(value.choice)
        && typeof value.at === 'number';
    }

    /**
     * Pure: build the plan-review answer payload. Approve/decline must carry
     * the asker's own option label VERBATIM (asar contract); a missing
     * decline option means the card's 需要修改 cannot be honoured.
     */
    function planReviewAnswerFor(raw, choice) {
      const review = raw?.review;
      if (!review || typeof review !== 'object') return null;
      const option = choice === 'approve' ? review.approve : review.decline;
      if (!option || typeof option !== 'object' || typeof option.label !== 'string' || !option.label) return null;
      const id = typeof review.id === 'string' && review.id ? review.id : null;
      if (!id) return null;
      return { answers: [{ id: id, selected: [option.label] }] };
    }

    /** One guarded raw.answer(...) call; resolves {ok, error?} and never throws. */
    function deliverAnswer(item, choice) {
      return Promise.resolve()
        .then(() => {
          if (!answerableItem(item)) return { ok: false, error: 'not-answerable' };
          if (item.kind === 'plan-review') {
            const payload = planReviewAnswerFor(item.raw, choice);
            if (!payload) return { ok: false, error: 'no-decline-option' };
            return Promise.resolve(item.raw.answer(payload)).then(
              () => ({ ok: true }),
              (err) => ({ ok: false, error: errText(err) }),
            );
          }
          return Promise.resolve(item.raw.answer(choice)).then(
            () => ({ ok: true }),
            (err) => ({ ok: false, error: errText(err) }),
          );
        })
        .catch((err) => ({ ok: false, error: errText(err) }));
    }

    /**
     * Poll GET /status for card.lastAnswer and hand each fresh answer to the
     * matching pending interaction. Dedupes on `at` (host wall-clock). Runs
     * for the page lifetime; dispose stops it.
     */
    function installAnswerBridge(ctx) {
      let disposed = false;
      let timer = null;
      let inflight = false;
      let lastAt = null;

      const tick = async () => {
        if (disposed || inflight) return;
        inflight = true;
        try {
          const response = await fetch(CARD_ANSWER_ENDPOINT, { method: 'GET' });
          let data = null;
          try {
            data = response && typeof response.json === 'function' ? await response.json() : null;
          } catch {
            data = null;
          }
          const lastAnswer = data?.card?.lastAnswer;
          if (isAnswerPayload(lastAnswer) && lastAnswer.at !== lastAt) {
            lastAt = lastAnswer.at;
            const item = findAnswerTarget(ctx, lastAnswer);
            if (item) {
              const result = await deliverAnswer(item, lastAnswer.choice);
              report(ctx, 'card-answer', {
                ok: result.ok === true,
                choice: lastAnswer.choice,
                kind: item.kind,
                error: result.error ?? null,
              });
            }
          }
        } catch {
          // host unreachable: stay quiet, retry next tick
        } finally {
          inflight = false;
        }
      };

      const loop = () => {
        if (disposed) return;
        timer = setTimeout(() => {
          timer = null;
          Promise.resolve(tick()).catch(() => {}).then(loop);
        }, ANSWER_POLL_MS);
      };

      try {
        loop();
      } catch (err) {
        console.warn('[dsh-notice-helper] answer bridge failed to start', err);
        disposed = true;
        return () => {};
      }

      return () => {
        disposed = true;
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
      };
    }

    /** Find the one pending interaction this card answer belongs to (never throws). */
    function findAnswerTarget(ctx, lastAnswer) {
      try {
        const source = pickSource(ctx);
        if (!source) return null;
        const items = readItems(ctx, source) || [];
        for (const item of items) {
          if (matchAnswer(item, lastAnswer).ok) return item;
        }
      } catch {
        return null;
      }
      return null;
    }

    /*
     * ===================== 点击卡片 → 定位会话（0.14.0） =====================
     * 宿主把卡片点击（含 sessionId）写到 /status 的 card.lastClick。这个 1 秒
     * 轮询器和上面的应答桥同构，但按 lastClick.at 独立去重：拿到新 sessionId
     * 就调用 DSH 的 uiWorkspace.openSession(sessionId)。老版本 DSH 没有这个
     * 服务时静默跳过；调用失败只 warn 一次，并留痕给 /status 的 page.latest
     * 与 exports.__test.lastClickError。全链路不抛错。
     */
    /** Pure shape check: only a real click carrying a session id can navigate. */
    function isClickPayload(value) {
      return Boolean(value)
        && typeof value === 'object'
        && typeof value.at === 'number'
        && typeof value.sessionId === 'string'
        && value.sessionId.length > 0;
    }

    /** Pure: one guarded ctx.get('uiWorkspace').openSession() call. */
    function openSessionForClick(ctx, lastClick) {
      if (!isClickPayload(lastClick)) return { ok: false, error: 'no-session' };
      try {
        const workspace = ctx && typeof ctx.get === 'function' ? ctx.get('uiWorkspace') : null;
        if (!workspace || typeof workspace.openSession !== 'function') {
          return { ok: false, error: 'no-uiWorkspace', sessionId: lastClick.sessionId };
        }
        workspace.openSession(lastClick.sessionId);
        return { ok: true, sessionId: lastClick.sessionId };
      } catch (err) {
        return { ok: false, error: errText(err), sessionId: lastClick.sessionId };
      }
    }

    function installClickBridge(ctx) {
      let disposed = false;
      let timer = null;
      let inflight = false;
      let lastAt = null;
      // 0.14.0 diagnostics: real machine showed page.latest=null with a live
      // click, which cannot separate "bridge never installed" from "fetch
      // always failing" from "installed but no click yet". These one-shot
      // markers answer that from /status.page alone.
      let installedReported = false;
      let firstPollReported = false;

      const tick = async () => {
        if (disposed || inflight) return;
        inflight = true;
        try {
          const response = await fetch(CARD_ANSWER_ENDPOINT, { method: 'GET' });
          if (!firstPollReported) {
            firstPollReported = true;
            // Evidence that the installed loop is alive and the host route
            // answers - whatever page.latest shows later.
            report(ctx, 'click-bridge', { event: 'first-poll', ok: response?.ok === true, status: response?.status ?? null });
          }
          let data = null;
          try {
            data = response && typeof response.json === 'function' ? await response.json() : null;
          } catch {
            data = null;
          }
          const lastClick = data?.card?.lastClick;
          if (isClickPayload(lastClick) && lastClick.at !== lastAt) {
            lastAt = lastClick.at;
            const result = openSessionForClick(ctx, lastClick);
            if (result.ok === true) {
              lastClickError = null;
            } else {
              lastClickError = result.error ?? 'unknown';
              console.warn('[dsh-notice-helper] click -> openSession failed:', lastClickError);
            }
            // page.latest in GET /status keeps the success/failure evidence.
            report(ctx, 'card-click', {
              ok: result.ok === true,
              sessionId: lastClick.sessionId,
              error: result.error ?? null,
            });
          }
        } catch {
          // host unreachable: stay quiet, retry next tick. The one-shot
          // first-poll marker stays pending, so "no first-poll + no card-click"
          // in page.log still means the fetch never succeeded.
        } finally {
          inflight = false;
        }
      };

      const loop = () => {
        if (disposed) return;
        timer = setTimeout(() => {
          timer = null;
          Promise.resolve(tick()).catch(() => {}).then(loop);
        }, ANSWER_POLL_MS);
      };

      try {
        loop();
        if (!installedReported) {
          installedReported = true;
          // The installer ran - separate "bridge absent" from "bridge silent".
          report(ctx, 'click-bridge', { event: 'installed', pollMs: ANSWER_POLL_MS });
        }
      } catch (err) {
        console.warn('[dsh-notice-helper] click bridge failed to start', err);
        disposed = true;
        try {
          report(ctx, 'click-bridge', { event: 'install-failed', error: errText(err) });
        } catch {
          // reporting must never break teardown
        }
        return () => {};
      }

      return () => {
        disposed = true;
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
      };
    }

    // --- system notification fallback (host half degraded to `none`) ---------
    // One notification per attention batch: `send` is called once per debounced
    // flush, and `clear` never notifies.
    let permissionRequested = false;
    let permissionGranted = false;
    let deniedWarned = false;

    function notifySilently(text) {
      try {
        console.warn(`[dsh-notice-helper] ${text}`);
      } catch {
        // console can be replaced by the host; ignore
      }
    }

    function notificationConstructor() {
      try {
        if (typeof Notification === 'undefined' || Notification === null) return null;
        return Notification;
      } catch {
        return null;
      }
    }

    /** Raise the fallback notification for a *failed* attention event. */
    function notify(payload, reason) {
      try {
        if (!payload || payload.event !== 'attention') return;
        const API = notificationConstructor();
        if (!API) return; // no Notification support: the host is on its own

        const title =
          typeof payload.title === 'string' && payload.title.length > 0 ? payload.title.slice(0, MAX_BODY) : FALLBACK_TITLE;
        const text = typeof payload.body === 'string' && payload.body.length > 0 ? payload.body : KIND_BODY.other;
        const kind = typeof payload.kind === 'string' ? payload.kind : 'other';
        showNotification(API, title, text, kind, reason);
      } catch (err) {
        console.warn('[dsh-notice-helper] notification failed', err, reason);
      }
    }

    function showNotification(API, title, text, kind, reason) {
      let permission = 'default';
      try {
        permission = typeof API.permission === 'string' ? API.permission : 'default';
      } catch {
        permission = 'default';
      }

      const options = { body: text, tag: `${NOTIFY_PREFIX}:${kind}`, silent: true };

      // Some engines keep `permission` at 'default' after a granted prompt;
      // remember the answer ourselves so later batches do not go quiet.
      if (permission === 'granted' || (permission === 'default' && permissionGranted)) {
        constructNotification(API, title, options);
        return;
      }

      if (permission === 'denied') {
        if (!deniedWarned) {
          deniedWarned = true;
          notifySilently('系统通知权限被拒绝，宿主降级时无法提醒（' + reason + '）');
        }
        return;
      }

      // 'default': ask once, then show only if the user says yes.
      if (permissionRequested) return;
      permissionRequested = true;
      let request;
      try {
        request = API.requestPermission();
      } catch (err) {
        console.warn('[dsh-notice-helper] requestPermission failed', err);
        return;
      }
      Promise.resolve(request).then(
        (result) => {
          if (result === 'granted') {
            permissionGranted = true;
            constructNotification(API, title, options);
          } else if (result === 'denied' && !deniedWarned) {
            deniedWarned = true;
            notifySilently('系统通知权限被拒绝，宿主降级时无法提醒');
          }
        },
        (err) => console.warn('[dsh-notice-helper] requestPermission rejected', err),
      );
    }

    function constructNotification(API, title, options) {
      try {
        return new API(title, options);
      } catch (err) {
        console.warn('[dsh-notice-helper] new Notification failed', err);
        return null;
      }
    }

    /**
     * Same-origin POST. The reply decides whether the page half must speak up:
     * `ok:false` (or an unreachable route) means the host could neither flash
     * nor beep, so we raise one system notification. Never affects the page.
     */
    function send(payload) {
      let pending;
      try {
        const body = JSON.stringify(payload);
        pending = fetch(ENDPOINT, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body,
          keepalive: true,
        });
      } catch (err) {
        console.warn('[dsh-notice-helper] send failed', err);
        notify(payload, 'send failed');
        return;
      }

      Promise.resolve(pending)
        .then((response) => {
          if (!response || typeof response.json !== 'function') {
            if (response && response.ok === false) notify(payload, `http ${response.status}`);
            return null;
          }
          return Promise.resolve(response.json()).then(
            (data) => ({ data, response }),
            () => ({ data: null, response }),
          );
        })
        .then((settled) => {
          if (!settled) return;
          const data = settled.data;
          if (data && typeof data === 'object') {
            if (data.ok === false) notify(payload, typeof data.reason === 'string' ? data.reason : 'host reported ok:false');
            return;
          }
          if (settled.response && settled.response.ok === false) {
            notify(payload, `http ${settled.response.status}`);
          }
        })
        .catch((err) => {
          console.warn('[dsh-notice-helper] send failed (host route unavailable?)', err);
          notify(payload, 'host route unavailable');
        });
    }

    /*
     * ===================== 设置页（0.5.0，页面半） =====================
     *
     * 这一段只服务「设置 → 通知助手」。它和上面的观测链路完全解耦：
     * 观测链路（pickSource / install / flush / send / report）从不调用这里，
     * 这里也从不碰 known / flush / send，所以设置页出错最多是设置页不出来。
     *
     * 纯函数集中在上面，组件在下面；纯函数通过 exports.__test 暴露给
     * docs/evidence/settings-sim.mjs 离线自检（页面半不能跑 React 渲染）。
     */

    const SETTINGS_BASE = '/dsh-notice-helper';
    const REQUEST_TIMEOUT_MS = 8000;
    // 0.13.1: 秒为单位输入（数字框），0 = 不自动收起。范围与 lib/config.js
    // 的 clampTtl / clampApprovalTtl 对齐：普通卡 3–1800 秒，授权卡 5–3600 秒。
    const TTL_MIN = 3000;
    const TTL_MAX = 1_800_000;
    const TTL_STEP = 500;
    const TTL_DEFAULT = 8000;
    const APPROVAL_TTL_MIN = 5000;
    const APPROVAL_TTL_MAX = 3_600_000;
    const APPROVAL_TTL_DEFAULT = 300_000;

    /** 场景的中文名与说明，顺序固定：待授权 / 待回答 / 异常提醒 / 任务成功。
     *  0.10.0 成功提示音从「待授权」独立出来，主任务完成时单独试听/选择。 */
    const SCENARIOS = [
      { id: 'approval', label: '待授权', hint: '等你允许或拒绝这次工具调用' },
      { id: 'question', label: '待回答', hint: '等你选一个选项或补一句信息' },
      { id: 'error', label: '异常提醒', hint: '任务出错、需要你看一眼' },
      { id: 'success', label: '任务成功', hint: '主任务完成时响一声（默认同待授权）' },
    ];

    /**
     * 0.8.3 卡片主题三选一。白色=light、黑色=dark、跟随主题=follow（默认）。
     * 只有这三个值；跟 DSH 走的 system 探测值由 follow 保留，不引入第四个值。
     */
    const CARD_THEME_OPTIONS = [
      { value: 'light', label: '白色', hint: '卡片固定用白色' },
      { value: 'dark', label: '黑色', hint: '卡片固定用黑色' },
      { value: 'follow', label: '跟随主题', hint: '跟 DSH 当前主题一致（默认）' },
    ];
    const CARD_THEME_DEFAULT = 'follow';

    /**
     * 三类通知（0.6.0）：每组 = 组标题 + 总开关 + 细节设置。
     * 总开关关掉时细节整块不渲染，只留一行「已关闭」——见 groupPlan()。
     * key 与 config.enabled 的字段一一对应，不得改名。
     */
    const NOTIFY_GROUPS = [
      {
        key: 'flash',
        label: '闪任务栏',
        hint: 'DSH 窗口在任务栏时就闪图标；被收进托盘时闪不到，只记一笔',
        offHint: '已关闭：DSH 不再闪任务栏',
      },
      {
        key: 'sound',
        label: '提示音',
        hint: '有待我确认时响一声，三个场景可以各选一个音',
        offHint: '已关闭：不会再响提示音',
      },
      {
        key: 'card',
        label: '桌面卡片',
        hint: '右下角浮出提醒卡片，到时间自动收起',
        offHint: '已关闭：不会再弹卡片',
      },
    ];

    function isPlainObject(value) {
      return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
    }

    /** Config is plain JSON; a JSON round-trip is the simplest deep clone. */
    function cloneConfig(value) {
      try {
        return JSON.parse(JSON.stringify(isPlainObject(value) ? value : {}));
      } catch {
        return {};
      }
    }

    /**
     * Clamp a TTL input (ms) to [3000, 1800000] and floor it to the nearest
     * 500 ms. 0 means "never auto-hide" and is kept as-is; anything non-numeric
     * (empty input, "abc", NaN) falls back to 8000.
     */
    function clampTtlInput(value) {
      const parsed = typeof value === 'number' ? value : Number.parseFloat(String(value === undefined || value === null ? '' : value).trim());
      if (parsed === 0) return 0;
      if (!Number.isFinite(parsed) || parsed <= 0) return TTL_DEFAULT;
      const clamped = Math.min(TTL_MAX, Math.max(TTL_MIN, Math.round(parsed)));
      const stepped = Math.floor(clamped / TTL_STEP) * TTL_STEP;
      return Math.min(TTL_MAX, Math.max(TTL_MIN, stepped));
    }

    /**
     * 0.13.1: same clamp for the approval card's own ttl. 0 = never hides;
     * non-numeric falls back to the 5-minute default; everything else lives in
     * [5000, 3600000] (aligned with lib/config.js clampApprovalTtl).
     */
    function clampApprovalTtlInput(value) {
      const parsed = typeof value === 'number' ? value : Number.parseFloat(String(value === undefined || value === null ? '' : value).trim());
      if (parsed === 0) return 0;
      if (!Number.isFinite(parsed) || parsed <= 0) return APPROVAL_TTL_DEFAULT;
      return Math.min(APPROVAL_TTL_MAX, Math.max(APPROVAL_TTL_MIN, Math.round(parsed)));
    }

    /**
     * Compare the whole config and return only the fields that actually moved,
     * so a toggle click does not rewrite the two other switches. `{}` means
     * "nothing to send" and the caller skips the request entirely.
     */
    function buildPatch(next, prev) {
      const from = isPlainObject(prev) ? prev : {};
      const to = isPlainObject(next) ? next : {};
      const patch = {};

      const enabled = {};
      let enabledChanged = false;
      for (const key of ['flash', 'sound', 'card']) {
        const before = isPlainObject(from.enabled) ? from.enabled[key] : undefined;
        const after = isPlainObject(to.enabled) ? to.enabled[key] : undefined;
        if (typeof after === 'boolean' && after !== before) {
          enabled[key] = after;
          enabledChanged = true;
        }
      }
      if (enabledChanged) patch.enabled = enabled;

      const sounds = {};
      let soundsChanged = false;
      for (const scenario of SCENARIOS) {
        const before = isPlainObject(from.sounds) ? from.sounds[scenario.id] : undefined;
        const after = isPlainObject(to.sounds) ? to.sounds[scenario.id] : undefined;
        if (!isPlainObject(after)) continue;
        const afterType = after.type === 'custom' ? 'custom' : 'builtin';
        const afterId = typeof after.id === 'string' ? after.id : '';
        const beforeType = isPlainObject(before) && before.type === 'custom' ? 'custom' : 'builtin';
        const beforeId = isPlainObject(before) && typeof before.id === 'string' ? before.id : '';
        if (afterType !== beforeType || afterId !== beforeId) {
          sounds[scenario.id] = { type: afterType, id: afterId };
          soundsChanged = true;
        }
      }
      if (soundsChanged) patch.sounds = sounds;

      const card = {};
      let cardChanged = false;
      const beforeTtl = isPlainObject(from.card) ? from.card.ttlMs : undefined;
      const afterTtl = isPlainObject(to.card) ? to.card.ttlMs : undefined;
      if (typeof afterTtl === 'number' && afterTtl !== beforeTtl) {
        card.ttlMs = afterTtl;
        cardChanged = true;
      }
      // 0.13.1: the approval card's ttl diffs exactly like ttlMs (number only).
      const beforeApprovalTtl = isPlainObject(from.card) ? from.card.approvalTtlMs : undefined;
      const afterApprovalTtl = isPlainObject(to.card) ? to.card.approvalTtlMs : undefined;
      if (typeof afterApprovalTtl === 'number' && afterApprovalTtl !== beforeApprovalTtl) {
        card.approvalTtlMs = afterApprovalTtl;
        cardChanged = true;
      }
      const beforeSuppress = isPlainObject(from.card) ? from.card.suppressWhenFocused : undefined;
      const afterSuppress = isPlainObject(to.card) ? to.card.suppressWhenFocused : undefined;
      if (typeof afterSuppress === 'boolean' && afterSuppress !== beforeSuppress) {
        card.suppressWhenFocused = afterSuppress;
        cardChanged = true;
      }
      const beforePrewarm = isPlainObject(from.card) ? from.card.prewarm : undefined;
      const afterPrewarm = isPlainObject(to.card) ? to.card.prewarm : undefined;
      if (typeof afterPrewarm === 'boolean' && afterPrewarm !== beforePrewarm) {
        card.prewarm = afterPrewarm;
        cardChanged = true;
      }
      // 0.12.0: the bootstrap switch diffs exactly like prewarm (boolean,
      // missing field counts as on).
      const beforeBootstrap = isPlainObject(from.card) ? from.card.bootstrapDownload : undefined;
      const afterBootstrap = isPlainObject(to.card) ? to.card.bootstrapDownload : undefined;
      if (typeof afterBootstrap === 'boolean' && afterBootstrap !== beforeBootstrap) {
        card.bootstrapDownload = afterBootstrap;
        cardChanged = true;
      }
      // 0.8.3: theme is a string enum; only a real value change is sent.
      const beforeTheme = isPlainObject(from.card) ? from.card.theme : undefined;
      const afterTheme = isPlainObject(to.card) ? to.card.theme : undefined;
      if (CARD_THEME_OPTIONS.some((option) => option.value === afterTheme) && afterTheme !== beforeTheme) {
        card.theme = afterTheme;
        cardChanged = true;
      }
      if (cardChanged) patch.card = card;

      return patch;
    }

    /**
     * Render plan for the three groups: the ONLY thing that decides whether a
     * group's detail block exists is its own switch. Pure so settings-sim can
     * prove "switch off => details not rendered" without a DOM.
     */
    function groupPlan(config) {
      const source = isPlainObject(config) ? config : {};
      const enabled = isPlainObject(source.enabled) ? source.enabled : {};
      return NOTIFY_GROUPS.map((group) => {
        const on = enabled[group.key] === true;
        return {
          key: group.key,
          label: group.label,
          hint: group.hint,
          on,
          showDetails: on,
          offText: group.offHint,
        };
      });
    }

    /** Flip one class switch in a copy; shared by the panel and settings-sim. */
    function toggleEnabled(config, key) {
      const next = cloneConfig(config);
      if (!isPlainObject(next.enabled)) next.enabled = { flash: true, sound: true, card: true };
      next.enabled[key] = next.enabled[key] !== true;
      return next;
    }

    /**
     * Flip `card.suppressWhenFocused` in a copy. The config default is on, so an
     * absent field counts as on and the first click turns it off.
     */
    function toggleCardSuppress(config) {
      const next = cloneConfig(config);
      if (!isPlainObject(next.card)) next.card = {};
      next.card.suppressWhenFocused = next.card.suppressWhenFocused === false;
      return next;
    }

    /**
     * Flip `card.prewarm` in a copy. Default is on, so the first click turns it
     * off; an old config file without the field also counts as on.
     */
    function toggleCardPrewarm(config) {
      const next = cloneConfig(config);
      if (!isPlainObject(next.card)) next.card = {};
      next.card.prewarm = next.card.prewarm === false;
      return next;
    }

    /**
     * 0.12.0: flip `card.bootstrapDownload` in a copy. Default on; an old
     * config file without the field also counts as on. Turning it off does
     * not kill a download already in flight — the host finishes it.
     */
    function toggleCardBootstrap(config) {
      const next = cloneConfig(config);
      if (!isPlainObject(next.card)) next.card = {};
      next.card.bootstrapDownload = next.card.bootstrapDownload === false;
      return next;
    }

    /** Read the configured card theme as one of the three options (default follow). */
    function cardThemeValue(config) {
      const value = isPlainObject(config) && isPlainObject(config.card) ? config.card.theme : undefined;
      return CARD_THEME_OPTIONS.some((option) => option.value === value) ? value : CARD_THEME_DEFAULT;
    }

    /** Set card.theme to a validated option in a copy; illegal values -> follow. */
    function setCardTheme(config, value) {
      const next = cloneConfig(config);
      if (!isPlainObject(next.card)) next.card = {};
      next.card.theme = CARD_THEME_OPTIONS.some((option) => option.value === value) ? value : CARD_THEME_DEFAULT;
      return next;
    }

    /**
     * Group the two sound sources for a <select>. Builtins that the host
     * reported as missing (`exists === false`) are dropped: they would play
     * nothing. Order inside each group follows the host's order.
     */
    function soundOptions(catalog, custom) {
      const groups = [];
      const builtins = (Array.isArray(catalog) ? catalog : [])
        .filter((entry) => isPlainObject(entry) && typeof entry.id === 'string' && entry.id !== '' && entry.exists !== false)
        .map((entry) => ({ id: entry.id, label: typeof entry.label === 'string' && entry.label ? entry.label : entry.id }));
      if (builtins.length > 0) groups.push({ group: '内置系统音', items: builtins });

      const own = (Array.isArray(custom) ? custom : [])
        .filter((entry) => isPlainObject(entry) && typeof entry.id === 'string' && entry.id !== '')
        .map((entry) => ({ id: entry.id, label: typeof entry.name === 'string' && entry.name ? entry.name : entry.id }));
      if (own.length > 0) groups.push({ group: '我的音频', items: own });

      return groups;
    }

    /** `0 B` / `1 KB` / `1.5 MB` — used in the "my sounds" list. */
    function formatBytes(bytes) {
      const value = Number(bytes);
      if (!Number.isFinite(value) || value <= 0) return '0 B';
      if (value < 1024) return Math.round(value) + ' B';
      const kb = value / 1024;
      if (kb < 1024) return trimDecimal(kb) + ' KB';
      return trimDecimal(kb / 1024) + ' MB';
    }

    function trimDecimal(value) {
      const rounded = Math.round(value * 10) / 10;
      return String(rounded).replace(/\.0$/, '');
    }

    /** Map one host upload failure reason to a sentence a user can act on. */
    function uploadErrorMessage(reason, detail) {
      switch (reason) {
        case 'not-wav':
          return '只支持 WAV 格式（MP3 请先转成 WAV）';
        case 'too-large':
          return '文件太大，请控制在 2 MB 以内';
        case 'too-small':
          return '这个文件是空的或已损坏';
        case 'empty':
          return '这个文件是空的，换一个试试';
        case 'invalid':
          return '上传失败：格式不对';
        default:
          return typeof detail === 'string' && detail ? '上传失败：' + detail : '上传失败，请稍后重试';
      }
    }

    /**
     * 0.12.0: settings-page text for the bootstrap state machine. Pure so
     * settings-sim can assert every state's wording without a DOM.
     */
    function bootstrapStatusText(snapshot) {
      const snap = isPlainObject(snapshot) ? snapshot : {};
      const state = typeof snap.state === 'string' ? snap.state : 'idle';
      if (state === 'disabled') return { text: '自动下载已关闭', failed: false };
      if (state === 'downloading') {
        const pct = typeof snap.progressPct === 'number' && snap.progressPct >= 0 ? Math.round(snap.progressPct) : null;
        return { text: pct !== null ? '下载中 ' + pct + '%' : '下载中…', failed: false };
      }
      if (state === 'checking' || state === 'extracting' || state === 'verifying') {
        return { text: '准备中…', failed: false };
      }
      if (state === 'ready') return { text: '就绪', failed: false };
      if (state === 'failed') {
        const detail = typeof snap.error === 'string' && snap.error ? snap.error : '未知原因';
        return { text: '下载失败：' + detail, failed: true };
      }
      return { text: '空闲', failed: false };
    }

    /** Mid-flight states keep the settings page polling for fresh progress. */
    function bootstrapIsBusy(snapshot) {
      const state = isPlainObject(snapshot) && typeof snapshot.state === 'string' ? snapshot.state : '';
      return state === 'checking' || state === 'downloading' || state === 'extracting' || state === 'verifying';
    }

    /** Fill in anything the host left out so the component never reads undefined. */
    function normalizeConfig(raw) {
      const config = isPlainObject(raw) ? raw : {};
      const enabled = isPlainObject(config.enabled) ? config.enabled : {};
      const sounds = isPlainObject(config.sounds) ? config.sounds : {};
      const card = isPlainObject(config.card) ? config.card : {};
      const nextSounds = {};
      for (const scenario of SCENARIOS) {
        const entry = isPlainObject(sounds[scenario.id]) ? sounds[scenario.id] : {};
        nextSounds[scenario.id] = {
          type: entry.type === 'custom' ? 'custom' : 'builtin',
          id: typeof entry.id === 'string' ? entry.id : '',
        };
      }
      return {
        schemaVersion: typeof config.schemaVersion === 'number' ? config.schemaVersion : 1,
        enabled: {
          flash: enabled.flash !== false,
          sound: enabled.sound !== false,
          card: enabled.card !== false,
        },
        sounds: nextSounds,
        card: {
          ttlMs: clampTtlInput(card.ttlMs === undefined ? TTL_DEFAULT : card.ttlMs),
          approvalTtlMs: clampApprovalTtlInput(card.approvalTtlMs === undefined ? APPROVAL_TTL_DEFAULT : card.approvalTtlMs),
          suppressWhenFocused: card.suppressWhenFocused !== false,
          prewarm: card.prewarm !== false,
          bootstrapDownload: card.bootstrapDownload !== false,
          theme: CARD_THEME_OPTIONS.some((option) => option.value === card.theme) ? card.theme : CARD_THEME_DEFAULT,
        },
      };
    }

    /** `<select>` value `builtin:windows-notify` -> `{type, id}`; null if unusable. */
    function parseSoundValue(value) {
      const text = typeof value === 'string' ? value : '';
      const index = text.indexOf(':');
      if (index <= 0) return null;
      const id = text.slice(index + 1);
      if (!id) return null;
      return { type: text.slice(0, index) === 'custom' ? 'custom' : 'builtin', id };
    }

    function soundValue(sound) {
      if (!isPlainObject(sound)) return '';
      return (sound.type === 'custom' ? 'custom' : 'builtin') + ':' + String(sound.id || '');
    }

    /** Turn a failed request result into one short Chinese sentence. */
    function describeRequestError(result, fallback) {
      if (!isPlainObject(result)) return fallback || '没有收到宿主回应';
      if (result.reason === 'timeout') return '宿主 8 秒内没有回应';
      if (result.reason === 'network') return '连不上宿主（插件可能没加载）';
      if (result.reason === 'bad-json') return '宿主返回了看不懂的数据';
      if (typeof result.reason === 'string' && result.reason.indexOf('http-') === 0) {
        return '宿主返回 ' + result.reason.slice(5);
      }
      if (typeof result.detail === 'string' && result.detail) return result.detail;
      if (typeof result.error === 'string' && result.error) return result.error;
      return fallback || '未知错误';
    }

    function configErrorText(result) {
      if (isPlainObject(result) && result.reason === 'invalid') {
        return '这个设置没被接受：' + (typeof result.detail === 'string' && result.detail ? result.detail : '格式不对');
      }
      if (isPlainObject(result) && result.reason === 'write-failed') {
        return '保存失败：配置文件写不进去（看诊断信息里的配置目录）';
      }
      return '保存失败：' + describeRequestError(result, '宿主没回应');
    }

    function previewText(result) {
      if (!isPlainObject(result)) return '试听没有回应';
      if (result.mode === 'file') {
        const name = typeof result.path === 'string' && result.path ? result.path.split(/[\\/]/).pop() : '音频文件';
        return '已试听：' + name;
      }
      if (result.mode === 'beep') return '已用系统蜂鸣代替（这个音频放不出来）';
      if (result.mode === 'silent') return '当前环境没有可用的声音设备';
      return '已试听';
    }

    /*
     * 样式：全部内联，颜色只走 DSH 设计令牌（--dsw-alias-* / --dsw-static-*）。
     * 这组令牌由主题包声明在 :root（浅色）与 body[data-ds-dark-theme]（深色）上，
     * 且全局继承 —— 主题切换由 CSS 自动跟随，不需要 JS 监听，也不会闪。
     * **不要写回退值**：单主题硬回退（#1f2328 / #6b7280 / #ffffff）正是 0.5.0
     * 在深色主题下看不清字的根因；`--dsh-*` 这组变量 DSH 里根本不存在。
     */
    const UI_COLORS = {
      text: 'var(--dsw-alias-label-primary)',              // 正文 / 标题 / 下拉与按钮文字
      muted: 'var(--dsw-alias-label-secondary)',           // 说明 hint / value / mono
      faint: 'var(--dsw-alias-label-tertiary)',            // 诊断区折叠按钮（更弱的辅助文字）
      border: 'var(--dsw-alias-border-l2)',                // 卡片 / 输入 / 按钮描边
      surface: 'var(--dsw-alias-bg-layer-1)',              // 卡片底（一级层）
      field: 'var(--dsw-alias-bg-layer-2)',                // 输入 / 下拉底：在卡片上再抬一层；浅色两者同为白，靠边框区分
      accent: 'var(--dsw-alias-state-business-primary)',   // 强调：滑块 accentColor、开关开启态
      switchOff: 'var(--dsw-alias-interactive-bg-active)', // 开关关闭态轨道（半透明，深浅都成立）
      knob: 'var(--dsw-static-neutral-00)',                // 开关滑块（纯白，两套主题都清晰）
      error: 'var(--dsw-alias-state-error-primary)',
      success: 'var(--dsw-alias-state-success-primary)',
    };

    const UI = {
      // 0.13.0 M3: 12 -> 16px root gap; the page header sits at the top.
      root: {
        display: 'flex',
        flexDirection: 'column',
        gap: '16px',
        color: UI_COLORS.text,
        fontSize: '13px',
        lineHeight: '1.5',
        padding: '4px 0',
      },
      // 0.13.0 M1: page header (icon badge + title/subtitle), hairline below.
      pageHeader: {
        display: 'flex',
        alignItems: 'center',
        gap: '10px',
        paddingBottom: '12px',
        paddingTop: '12px',
        paddingLeft: '4px',
        paddingRight: '4px',
        borderBottom: '1px solid ' + UI_COLORS.border,
      },
      headerBadge: {
        width: '28px',
        height: '28px',
        borderRadius: '8px',
        background: 'color-mix(in srgb, var(--dsw-alias-state-business-primary) 14%, transparent)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        color: UI_COLORS.accent,
        flex: '0 0 auto',
      },
      headerText: { display: 'flex', flexDirection: 'column', gap: '1px', minWidth: 0 },
      headerTitle: { fontSize: '15px', fontWeight: 600, color: UI_COLORS.text, margin: 0, lineHeight: '20px' },
      headerSubtitle: { fontSize: '12px', color: UI_COLORS.muted, lineHeight: '16px' },
      card: {
        display: 'flex',
        flexDirection: 'column',
        gap: '10px',
        border: '1px solid ' + UI_COLORS.border,
        borderRadius: '10px',
        // 0.13.0 M3: 14px -> 16px 16px 14px.
        padding: '16px 16px 14px',
        background: UI_COLORS.surface,
      },
      cardTitle: { fontSize: '13px', fontWeight: 600, color: UI_COLORS.text, margin: 0 },
      /** 分组卡片：标题行（组名 + 总开关）与展开后的细节块 */
      groupHead: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '12px' },
      groupTitleWrap: { display: 'flex', alignItems: 'center', gap: '8px', minWidth: 0 },
      // 0.13.0 M3: group title keeps its 32px line; colour is set per on/off.
      groupTitle: { fontSize: '13px', fontWeight: 600, color: UI_COLORS.text, margin: 0, lineHeight: '32px' },
      groupTitleOff: { fontSize: '13px', fontWeight: 600, color: UI_COLORS.muted, margin: 0, lineHeight: '32px' },
      // 0.13.0 M3: 16px stroke icons for the three groups.
      groupIcon: { display: 'flex', alignItems: 'center', flex: '0 0 auto' },
      // 0.13.0 M3: the closed line carries a 6px dot before the text.
      offLine: { display: 'flex', alignItems: 'center', gap: '6px' },
      offDot: { width: '6px', height: '6px', borderRadius: '50%', background: UI_COLORS.faint, flex: '0 0 auto' },
      details: { display: 'flex', flexDirection: 'column', gap: '10px' },
      subTitle: { fontSize: '12px', fontWeight: 600, color: UI_COLORS.text, marginTop: '2px' },
      // 0.13.0 M3: 「我的音频」 gets a hairline divider above it.
      subTitleDivided: {
        fontSize: '12px',
        fontWeight: 600,
        color: UI_COLORS.text,
        marginTop: '12px',
        paddingTop: '12px',
        borderTop: '1px solid ' + UI_COLORS.border,
      },
      hint: { fontSize: '12px', color: UI_COLORS.muted, lineHeight: '1.5' },
      row: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '12px', minHeight: '32px' },
      rowText: { display: 'flex', flexDirection: 'column', gap: '2px', minWidth: 0 },
      // 0.13.0 M3: the four sound scenario rows share one label column that
      // still leaves room for the hint to wrap naturally (0.13.1: the fixed
      // 72px column squeezed hints into three-word strips next to a wide gap;
      // min-width + flex-grow keeps the controls aligned AND readable).
      soundRowText: { display: 'flex', flexDirection: 'column', gap: '2px', minWidth: '200px', flex: '1 1 auto', paddingRight: '12px' },
      rowLabel: { fontSize: '13px', color: UI_COLORS.text },
      rowHint: { fontSize: '12px', color: UI_COLORS.muted },
      rowControl: { display: 'flex', alignItems: 'center', gap: '8px', flex: '0 0 auto' },
      select: {
        fontSize: '13px',
        color: UI_COLORS.text,
        background: UI_COLORS.field,
        border: '1px solid ' + UI_COLORS.border,
        borderRadius: '8px',
        padding: '5px 8px',
        minWidth: '180px',
        maxWidth: '240px',
        // 让原生下拉弹层跟随 DSH 的 color-scheme（DSH 在 html 上投影），深色下不再是白底
        colorScheme: 'inherit',
      },
      button: {
        fontSize: '12px',
        color: UI_COLORS.text,
        background: 'transparent',
        border: '1px solid ' + UI_COLORS.border,
        borderRadius: '8px',
        padding: '5px 10px',
        cursor: 'pointer',
        whiteSpace: 'nowrap',
      },
      // 0.13.0 M4: the retry action reads as the primary affordance.
      buttonPrimary: {
        fontSize: '12px',
        fontWeight: 600,
        color: UI_COLORS.accent,
        background: 'transparent',
        border: '1px solid ' + UI_COLORS.border,
        borderRadius: '8px',
        padding: '5px 10px',
        cursor: 'pointer',
        whiteSpace: 'nowrap',
      },
      buttonDisabled: { opacity: 0.55, cursor: 'default' },
      slider: { width: '220px', accentColor: UI_COLORS.accent },
      value: { fontSize: '12px', color: UI_COLORS.muted, minWidth: '52px', textAlign: 'right' },
      // 0.13.0 S2: the value reads accent-coloured while a drag is pending.
      valueActive: { fontSize: '12px', color: UI_COLORS.accent, minWidth: '52px', textAlign: 'right', fontWeight: 600 },
      // 0.13.1: number input (seconds) replaces the slider; native spinner,
      // token colours only, no custom chrome.
      numberInput: {
        fontSize: '13px',
        color: UI_COLORS.text,
        background: UI_COLORS.field,
        border: '1px solid ' + UI_COLORS.border,
        borderRadius: '8px',
        padding: '5px 8px',
        width: '96px',
        colorScheme: 'inherit',
      },
      // 0.13.0 S2: tick labels under the slider (3s / 8s默认 / 15s / 30s).
      tickRow: {
        display: 'flex',
        justifyContent: 'space-between',
        fontSize: '11px',
        color: UI_COLORS.faint,
        padding: '0 2px',
        marginTop: '-4px',
      },
      // 0.13.0 S3: segmented control replaces the theme <select>.
      segControl: {
        display: 'flex',
        alignItems: 'center',
        border: '1px solid ' + UI_COLORS.border,
        borderRadius: '8px',
        overflow: 'hidden',
      },
      segBtn: {
        height: '28px',
        padding: '0 12px',
        fontSize: '12px',
        border: 'none',
        background: 'transparent',
        color: UI_COLORS.muted,
        cursor: 'pointer',
        whiteSpace: 'nowrap',
      },
      segBtnActive: {
        height: '28px',
        padding: '0 12px',
        fontSize: '12px',
        border: 'none',
        background: UI_COLORS.field,
        color: UI_COLORS.text,
        fontWeight: 600,
        cursor: 'pointer',
        whiteSpace: 'nowrap',
        boxShadow: 'inset 0 0 0 1px ' + UI_COLORS.border,
      },
      // 0.13.0 S1: notice pill (icon + text) instead of a bare coloured line.
      noticePill: {
        display: 'flex',
        alignItems: 'center',
        gap: '6px',
        borderRadius: '8px',
        padding: '6px 10px',
        fontSize: '12px',
        transition: 'opacity 200ms ease',
      },
      noticePillOk: {
        color: UI_COLORS.success,
        background: 'color-mix(in srgb, var(--dsw-alias-state-success-primary) 10%, transparent)',
      },
      noticePillErr: {
        color: UI_COLORS.error,
        background: 'color-mix(in srgb, var(--dsw-alias-state-error-primary) 10%, transparent)',
      },
      mono: {
        fontFamily: 'ui-monospace, SFMono-Regular, Consolas, monospace',
        fontSize: '12px',
        color: UI_COLORS.muted,
        wordBreak: 'break-all',
      },
      // 0.13.0 S4: diagnostic mono values get a code-block look.
      codeBlock: {
        fontFamily: 'ui-monospace, SFMono-Regular, Consolas, monospace',
        fontSize: '12px',
        color: UI_COLORS.muted,
        wordBreak: 'break-all',
        background: UI_COLORS.field,
        borderRadius: '8px',
        padding: '8px 10px',
      },
      // 0.13.0 S4: 可写/不可写 status dot (colour set inline per state).
      statusDot: { width: '6px', height: '6px', borderRadius: '50%', flex: '0 0 auto' },
      statusLine: { display: 'flex', alignItems: 'center', gap: '6px' },
      // 0.13.0 M4: loading skeleton (pulse handled by the injected stylesheet).
      skeletonCard: {
        border: '1px solid ' + UI_COLORS.border,
        borderRadius: '10px',
        background: UI_COLORS.field,
      },
      error: { fontSize: '12px', color: UI_COLORS.error },
      success: { fontSize: '12px', color: UI_COLORS.success },
      errorHead: { display: 'flex', alignItems: 'center', gap: '6px' },
      diagToggle: {
        alignSelf: 'flex-start',
        display: 'flex',
        alignItems: 'center',
        gap: '4px',
        background: 'transparent',
        border: 'none',
        padding: 0,
        color: UI_COLORS.faint,
        fontSize: '12px',
        cursor: 'pointer',
      },
      // 0.13.0 S4: the 12px caret rotates 90° when open (CSS transition).
      diagCaret: { display: 'flex', alignItems: 'center', transition: 'transform 160ms ease', transform: 'rotate(0deg)' },
      diagCaretOpen: { display: 'flex', alignItems: 'center', transition: 'transform 160ms ease', transform: 'rotate(90deg)' },
      diagBody: { display: 'flex', flexDirection: 'column', gap: '6px' },
      diagRow: { display: 'flex', flexDirection: 'column', gap: '2px' },
      soundRow: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' },
    };

    function switchStyle(on) {
      return {
        position: 'relative',
        width: '38px',
        height: '22px',
        borderRadius: '999px',
        border: 'none',
        padding: 0,
        cursor: 'pointer',
        background: on ? UI_COLORS.accent : UI_COLORS.switchOff,
        transition: 'background 120ms ease',
        flex: '0 0 auto',
      };
    }

    function knobStyle(on) {
      return {
        position: 'absolute',
        top: '2px',
        left: on ? '18px' : '2px',
        width: '18px',
        height: '18px',
        borderRadius: '50%',
        background: UI_COLORS.knob,
        boxShadow: '0 1px 2px rgba(0,0,0,0.25)',
        transition: 'left 120ms ease',
      };
    }

    // --- 0.8.2: settings navigation icon (official slot, DSH 0.2.2+) --------
    // The host paints a default gear when nobody registers this slot. The id
    // must equal the section id (`notice-helper`); a `label` option here is not
    // rendered, so the icon carries none. Colour is deliberately only
    // `currentColor`: the host's active/normal `color` then flows through the
    // `--dsw-alias-*` theme tokens without any hard-coded fallback.
    const NOTICE_ICON_BODY = 'M11 5 6 9H3v6h3l5 4V5z';
    const NOTICE_ICON_WAVES = ['M15.5 8.5a5 5 0 0 1 0 7', 'M18 5.5a9 9 0 0 1 0 13'];

    /** Pure SVG descriptor; no React/DOM dependency, directly testable. */
    function noticeIconSvg(owner) {
      const size = owner?.size ?? 16;
      return {
        type: 'svg',
        props: {
          width: size,
          height: size,
          viewBox: '0 0 24 24',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.6,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          'aria-hidden': 'true',
          focusable: 'false',
        },
        paths: [NOTICE_ICON_BODY, ...NOTICE_ICON_WAVES],
      };
    }

    /** Component factory over the lazily resolved React; no factory-scope require. */
    function makeNoticeIcon(React) {
      const h = React.createElement;
      return function NoticeIcon(owner = {}) {
        const svg = noticeIconSvg(owner);
        return h('svg', svg.props, ...svg.paths.map((d) => h('path', { d })));
      };
    }

    // --- 0.13.0 M2: interaction states live in one injected stylesheet -------
    // Pseudoclasses cannot be expressed with inline styles, so the page owns a
    // single <style id="nh-settings-style"> in document.head. All rules are
    // scoped under the plugin root and use only --dsw-alias-* / --dsw-static-*
    // tokens (the rgba() shadow is explicitly allowed by the review doc; no
    // #hex literals anywhere).
    const SETTINGS_STYLE_ID = 'nh-settings-style';

    function buildSettingsStyleCss() {
      const scope = '[data-plugin="dsh-notice-helper"]';
      return [
        scope + ' .nh-btn:hover { background: var(--dsw-alias-bg-layer-2); }',
        scope + ' .nh-btn:active { background: var(--dsw-alias-interactive-bg-active); }',
        scope + ' .nh-btn:focus-visible { outline: 2px solid var(--dsw-alias-state-business-primary); outline-offset: 1px; }',
        scope + ' .nh-btn:disabled { opacity: 0.55; cursor: default; }',
        scope + ' .nh-select:hover { background: var(--dsw-alias-bg-layer-2); }',
        scope + ' .nh-select:focus-visible { outline: 2px solid var(--dsw-alias-state-business-primary); outline-offset: 1px; }',
        scope + ' .nh-switch:hover .nh-track-on { background: color-mix(in srgb, var(--dsw-alias-state-business-primary) 85%, transparent); }',
        scope + ' .nh-switch:hover .nh-track-off { background: var(--dsw-alias-interactive-bg-active); }',
        scope + ' .nh-switch:hover .nh-knob { box-shadow: 0 1px 3px rgba(0, 0, 0, 0.3); }',
        scope + ' .nh-switch:focus-visible { outline: 2px solid var(--dsw-alias-state-business-primary); outline-offset: 1px; }',
        scope + ' .nh-skeleton { animation: nh-skeleton-pulse 1.2s ease-in-out infinite alternate; }',
        '@keyframes nh-skeleton-pulse { from { opacity: 0.55; } to { opacity: 1; } }',
        '@media (prefers-reduced-motion: reduce) { ' + scope + ' .nh-skeleton { animation: none; opacity: 0.7; } }',
      ].join('\n');
    }

    function injectSettingsStyle() {
      try {
        if (typeof document === 'undefined' || !document || !document.head) return null;
        const existing = document.getElementById(SETTINGS_STYLE_ID);
        if (existing) return existing;
        const el = document.createElement('style');
        el.id = SETTINGS_STYLE_ID;
        el.textContent = buildSettingsStyleCss();
        document.head.appendChild(el);
        return el;
      } catch (err) {
        console.warn('[dsh-notice-helper] settings style inject failed', err);
        return null;
      }
    }

    function removeSettingsStyle() {
      try {
        if (typeof document === 'undefined' || !document) return;
        const el = document.getElementById(SETTINGS_STYLE_ID);
        if (el && el.parentNode) el.parentNode.removeChild(el);
      } catch (err) {
        console.warn('[dsh-notice-helper] settings style remove failed', err);
      }
    }

    // --- 0.13.0 M3: 16px stroke icons for the three groups -------------------
    const GROUP_ICON_DESCRIPTORS = {
      flash: { paths: ['M3 4h18v12H3z', 'M9 20h6', 'M12 16v4'] },
      sound: { paths: ['M9 18V5l12-2v13'], circles: [[6, 18, 3], [18, 16, 3]] },
      card: { paths: ['M12 2 2 7l10 5 10-5z', 'M2 12l10 5 10-5', 'M2 17l10 5 10-5'] },
    };

    /** Pure descriptor (same shape as noticeIconSvg) — on/off colouring is the caller's job. */
    function groupIconSvg(kind, on) {
      const desc = GROUP_ICON_DESCRIPTORS[kind] || GROUP_ICON_DESCRIPTORS.other;
      return {
        type: 'svg',
        kind,
        on,
        props: {
          width: 16,
          height: 16,
          viewBox: '0 0 24 24',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.6,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          'aria-hidden': 'true',
          focusable: 'false',
        },
        paths: desc.paths.slice(),
        circles: desc.circles ? desc.circles.map((c) => c.slice()) : [],
      };
    }

    /** Resolve React once, lazily: the factory itself must not require() anything. */
    let settingsReact = null;
    function loadReact() {
      if (settingsReact) return settingsReact;
      try {
        const react = require('react');
        if (react && typeof react.createElement === 'function' && typeof react.useState === 'function') {
          settingsReact = react;
          return settingsReact;
        }
      } catch (err) {
        console.warn('[dsh-notice-helper] react unavailable; settings page disabled', err);
      }
      return null;
    }

    function readAsDataUrl(file) {
      return new Promise((resolve, reject) => {
        try {
          const reader = new FileReader();
          reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : '');
          reader.onerror = () => reject(reader.error || new Error('read failed'));
          reader.readAsDataURL(file);
        } catch (err) {
          reject(err);
        }
      });
    }

    /**
     * Build the settings section component. React is injected (rather than read
     * from a module-scope const) so this whole block stays inert until the
     * host actually asks for the page and `require` is known to work.
     */
    function makeSettingsSection(React) {
      const { useState, useEffect, useRef, useCallback } = React;
      const h = React.createElement;

      function GroupIcon(props) {
        const svg = groupIconSvg(props.kind, props.on === true);
        const children = svg.paths.map((d) => h('path', { d }));
        for (const circle of svg.circles) {
          children.push(h('circle', { cx: circle[0], cy: circle[1], r: circle[2] }));
        }
        return h(
          'span',
          { style: UI.groupIcon, 'aria-hidden': 'true', className: 'nh-group-icon' },
          h('svg', svg.props, ...children),
        );
      }

      function Switch(props) {
        return h(
          'button',
          {
            type: 'button',
            role: 'switch',
            'aria-checked': props.checked ? 'true' : 'false',
            'aria-label': props.label,
            onClick: props.onToggle,
            className: 'nh-switch',
            style: switchStyle(props.checked),
          },
          h(
            'span',
            { className: props.checked ? 'nh-track-on' : 'nh-track-off', style: { display: 'block', width: '100%', height: '100%', borderRadius: '999px' } },
            h('span', { className: 'nh-knob', style: knobStyle(props.checked) }),
          ),
        );
      }

      // 0.13.0 M1: page header — icon badge + title/subtitle, hairline below.
      function PageHeader() {
        const svg = noticeIconSvg({ size: 16 });
        return h(
          'div',
          { style: UI.pageHeader, className: 'nh-page-header' },
          h('span', { style: UI.headerBadge }, h('svg', svg.props, ...svg.paths.map((d) => h('path', { d })))),
          h(
            'div',
            { style: UI.headerText },
            h('div', { style: UI.headerTitle }, '通知助手'),
            h('div', { style: UI.headerSubtitle }, '任务栏闪烁 · 提示音 · 桌面卡片'),
          ),
        );
      }

      function SettingsSection() {
        const mountedRef = useRef(true);
        const configRef = useRef(null);
        const persistedRef = useRef(null);
        const ttlTimerRef = useRef(null);
        const fileInputRef = useRef(null);

        const [config, setConfig] = useState(null);
        const [catalog, setCatalog] = useState([]);
        const [custom, setCustom] = useState([]);
        const [meta, setMeta] = useState(null);
        const [status, setStatus] = useState('loading');
        const [error, setError] = useState('');
        const [notice, setNotice] = useState(null);
        const [uploading, setUploading] = useState(false);
        const [deletingId, setDeletingId] = useState(null);
        const [previewing, setPreviewing] = useState(null);
        const [diagOpen, setDiagOpen] = useState(false);
        // 0.12.0: bootstrap state machine snapshot from GET/POST /config.
        const [bootstrap, setBootstrap] = useState(null);

        const showConfig = useCallback((next) => {
          configRef.current = next;
          if (mountedRef.current) setConfig(next);
        }, []);

        /** One fetch with an 8 s AbortController; never throws, always an object. */
        const request = useCallback(async (method, path, body) => {
          let controller = null;
          let timer = null;
          try {
            if (typeof AbortController === 'function') controller = new AbortController();
            if (controller) {
              timer = setTimeout(() => {
                try {
                  controller.abort();
                } catch {
                  /* aborted already */
                }
              }, REQUEST_TIMEOUT_MS);
            }
            const init = { method, headers: {} };
            if (controller) init.signal = controller.signal;
            if (body !== undefined) {
              init.headers['content-type'] = 'application/json';
              init.body = JSON.stringify(body);
            }
            const response = await fetch(SETTINGS_BASE + path, init);
            if (!response) return { ok: false, reason: 'network' };
            let data = null;
            try {
              data = await response.json();
            } catch {
              data = null;
            }
            if (!isPlainObject(data)) {
              return { ok: false, reason: response.ok === false ? 'http-' + response.status : 'bad-json' };
            }
            if (response.ok === false && data.ok !== true) return { ok: false, reason: 'http-' + response.status, detail: data.detail };
            return data;
          } catch (err) {
            const aborted = Boolean(err) && (err.name === 'AbortError' || err.name === 'TimeoutError' || err.code === 20);
            return { ok: false, reason: aborted ? 'timeout' : 'network' };
          } finally {
            if (timer !== null) clearTimeout(timer);
          }
        }, []);

        /** Absorb a GET /config payload into every piece of state we render. */
        const absorb = useCallback((result) => {
          if (!isPlainObject(result) || result.ok !== true || !isPlainObject(result.config)) return false;
          const normalized = normalizeConfig(result.config);
          configRef.current = normalized;
          persistedRef.current = normalized;
          if (mountedRef.current) {
            setConfig(normalized);
            setCatalog(Array.isArray(result.catalog) ? result.catalog : []);
            setCustom(Array.isArray(result.custom) ? result.custom : []);
            setMeta({
              configPath: typeof result.configPath === 'string' ? result.configPath : '',
              configDir: typeof result.configDir === 'string' ? result.configDir : '',
              configError: typeof result.configError === 'string' ? result.configError : '',
              probe: Array.isArray(result.probe) ? result.probe : [],
            });
            setBootstrap(isPlainObject(result.bootstrap) ? result.bootstrap : null);
          }
          return true;
        }, []);

        const load = useCallback(async () => {
          if (mountedRef.current) {
            setStatus('loading');
            setError('');
          }
          const result = await request('GET', '/config');
          if (!mountedRef.current) return;
          if (absorb(result)) {
            setStatus('ready');
            return;
          }
          setStatus('error');
          setError('读取配置失败：' + describeRequestError(result, '宿主没回应'));
        }, [absorb, request]);

        /** Re-read the host config without flipping the whole panel to "loading". */
        const refresh = useCallback(async () => {
          const result = await request('GET', '/config');
          if (!mountedRef.current) return;
          absorb(result);
        }, [absorb, request]);

        /**
         * POST a patch with optimistic update already applied by the caller.
         * On failure the visible config snaps back to the last confirmed one.
         */
        const submit = useCallback(async (patch) => {
          if (!isPlainObject(patch) || Object.keys(patch).length === 0) return true;
          const result = await request('POST', '/config', patch);
          if (!mountedRef.current) return false;
          if (isPlainObject(result) && result.ok === true) {
            if (isPlainObject(result.config)) {
              const normalized = normalizeConfig(result.config);
              configRef.current = normalized;
              persistedRef.current = normalized;
              setConfig(normalized);
            }
            if (isPlainObject(result.bootstrap)) setBootstrap(result.bootstrap); else if (persistedRef.current) {
              const merged = cloneConfig(persistedRef.current);
              if (patch.enabled) merged.enabled = Object.assign({}, merged.enabled, patch.enabled);
              if (patch.sounds) merged.sounds = Object.assign({}, merged.sounds, patch.sounds);
              if (patch.card) merged.card = Object.assign({}, merged.card, patch.card);
              persistedRef.current = merged;
              configRef.current = merged;
              setConfig(merged);
            }
            setNotice({ kind: 'ok', text: '已保存' });
            return true;
          }
          if (persistedRef.current) {
            configRef.current = persistedRef.current;
            setConfig(persistedRef.current);
          }
          setNotice({ kind: 'err', text: configErrorText(result) });
          return false;
        }, [request]);

        const toggle = useCallback((key) => {
          const base = configRef.current;
          if (!base) return;
          const next = toggleEnabled(base, key);
          configRef.current = next;
          setConfig(next);
          setNotice(null);
          submit(buildPatch(next, persistedRef.current || base));
        }, [submit]);

        /** 「DSH 在前台就不弹卡片」：只翻 card.suppressWhenFocused 一个字段。 */
        const toggleSuppress = useCallback(() => {
          const base = configRef.current;
          if (!base) return;
          const next = toggleCardSuppress(base);
          configRef.current = next;
          setConfig(next);
          setNotice(null);
          submit(buildPatch(next, persistedRef.current || base));
        }, [submit]);

        /** 「预热常驻（弹得更快）」：只翻 card.prewarm 一个字段。 */
        const togglePrewarm = useCallback(() => {
          const base = configRef.current;
          if (!base) return;
          const next = toggleCardPrewarm(base);
          configRef.current = next;
          setConfig(next);
          setNotice(null);
          submit(buildPatch(next, persistedRef.current || base));
        }, [submit]);

        /** 0.12.0 「自动下载 Electron」：只翻 card.bootstrapDownload 一个字段。 */
        const toggleBootstrap = useCallback(() => {
          const base = configRef.current;
          if (!base) return;
          const next = toggleCardBootstrap(base);
          configRef.current = next;
          setConfig(next);
          setNotice(null);
          submit(buildPatch(next, persistedRef.current || base));
        }, [submit]);

        /**
         * 0.12.0 「立即下载/重试」：one-shot action flag on POST /config. The
         * response's bootstrap snapshot (absorbed by submit) shows the new
         * state immediately; busy polling below keeps the page updated after.
         */
        const retryBootstrap = useCallback(async () => {
          setNotice(null);
          await submit({ bootstrapRetry: true });
        }, [submit]);

        /** 「卡片主题」：三选一，只翻 card.theme 一个字段。 */
        const changeCardTheme = useCallback((value) => {
          const base = configRef.current;
          if (!base) return;
          const next = setCardTheme(base, value);
          if (next.card.theme === base.card?.theme) return;
          configRef.current = next;
          setConfig(next);
          setNotice(null);
          submit(buildPatch(next, persistedRef.current || base));
        }, [submit]);

        /**
         * Number input moves locally at once; only the last value is persisted
         * (400 ms debounce per field). Seconds in, ms out - 0 passes through
         * (never auto-hide). Shared by both TTL rows; `field` selects which key
         * moves. 0.13.1 follow-up: the debounce timer is keyed BY FIELD
         * (`ttlTimerRef.current = { [field]: id }`) so editing one row no
         * longer cancels the other row's pending submit, and the per-row
         * highlight (`ttlNumberRow`) reads only its own slot.
         */
        const changeTtlField = useCallback((field, rawSeconds, fallbackMs) => {
          const base = configRef.current;
          if (!base) return;
          const seconds = typeof rawSeconds === 'number' ? rawSeconds : Number.parseFloat(String(rawSeconds ?? '').trim());
          const ms = field === 'approvalTtlMs'
            ? clampApprovalTtlInput(Number.isFinite(seconds) ? seconds * 1000 : fallbackMs)
            : clampTtlInput(Number.isFinite(seconds) ? seconds * 1000 : fallbackMs);
          const next = cloneConfig(base);
          next.card[field] = ms;
          configRef.current = next;
          setConfig(next);
          const pending = ttlTimerRef.current && typeof ttlTimerRef.current === 'object' ? ttlTimerRef.current : {};
          if (pending[field]) clearTimeout(pending[field]);
          pending[field] = setTimeout(() => {
            const live = ttlTimerRef.current && typeof ttlTimerRef.current === 'object' ? ttlTimerRef.current : {};
            delete live[field];
            if (!mountedRef.current) return;
            const current = configRef.current;
            const confirmed = persistedRef.current;
            if (!current || !confirmed) return;
            const patch = buildPatch(current, confirmed);
            if (!patch.card || typeof patch.card[field] !== 'number') return;
            setNotice(null);
            submit({ card: { [field]: patch.card[field] } });
          }, 400);
          ttlTimerRef.current = pending;
        }, [submit]);

        /** 普通卡停留秒数（0 = 不自动收起）。 */
        const changeTtl = useCallback((raw) => changeTtlField('ttlMs', raw, TTL_DEFAULT), [changeTtlField]);
        /** 授权卡停留秒数（0 = 不自动收起，默认 300 秒）。 */
        const changeApprovalTtl = useCallback((raw) => changeTtlField('approvalTtlMs', raw, APPROVAL_TTL_DEFAULT), [changeTtlField]);

        const preview = useCallback(async (scenario) => {
          if (mountedRef.current) setPreviewing(scenario);
          const result = await request('POST', '/preview', { scenario });
          if (!mountedRef.current) return;
          setPreviewing(null);
          if (isPlainObject(result) && result.ok === true) {
            setNotice({ kind: 'ok', text: previewText(result) });
            return;
          }
          setNotice({ kind: 'err', text: '试听失败：' + describeRequestError(result, '宿主没回应') });
        }, [request]);

        const chooseSound = useCallback(async (scenario, value) => {
          const base = configRef.current;
          const parsed = parseSoundValue(value);
          if (!base || !parsed) return;
          const next = cloneConfig(base);
          next.sounds[scenario] = parsed;
          configRef.current = next;
          setConfig(next);
          setNotice(null);
          const saved = await submit(buildPatch(next, persistedRef.current || base));
          if (saved && mountedRef.current) preview(scenario);
        }, [preview, submit]);

        const pickFile = useCallback(async (event) => {
          const input = event && event.target ? event.target : null;
          const file = input && input.files && input.files[0] ? input.files[0] : null;
          if (input) {
            try {
              input.value = '';
            } catch {
              /* some browsers lock it down; harmless */
            }
          }
          if (!file) return;
          setNotice(null);
          setUploading(true);
          try {
            const dataUrl = await readAsDataUrl(file);
            if (!mountedRef.current) return;
            const dataBase64 = String(dataUrl || '').replace(/^data:[^,]*,/, '');
            if (!dataBase64) {
              setNotice({ kind: 'err', text: uploadErrorMessage('empty') });
              return;
            }
            const result = await request('POST', '/sound', { name: file.name, dataBase64 });
            if (!mountedRef.current) return;
            if (isPlainObject(result) && result.ok === true && isPlainObject(result.sound)) {
              setNotice({ kind: 'ok', text: '已添加，可在下拉里选择' });
              await refresh();
            } else {
              setNotice({ kind: 'err', text: uploadErrorMessage(isPlainObject(result) ? result.reason : 'invalid', isPlainObject(result) ? result.detail : '') });
            }
          } catch (err) {
            if (mountedRef.current) setNotice({ kind: 'err', text: '读取文件失败，请重试' });
          } finally {
            if (mountedRef.current) setUploading(false);
          }
        }, [refresh, request]);

        const removeSound = useCallback(async (sound) => {
          if (!isPlainObject(sound) || typeof sound.id !== 'string' || !sound.id) return;
          const label = typeof sound.name === 'string' && sound.name ? sound.name : '这个音频';
          try {
            if (typeof window !== 'undefined' && typeof window.confirm === 'function'
              && !window.confirm('删除「' + label + '」？引用它的场景会回退到默认音。')) {
              return;
            }
          } catch {
            /* confirm unavailable: go ahead */
          }
          setNotice(null);
          setDeletingId(sound.id);
          const result = await request('DELETE', '/sound?id=' + encodeURIComponent(sound.id));
          if (!mountedRef.current) return;
          setDeletingId(null);
          if (isPlainObject(result) && result.ok === true) {
            const reset = Array.isArray(result.resetScenarios) ? result.resetScenarios.length : 0;
            setNotice({
              kind: 'ok',
              text: reset > 0 ? '已把 ' + reset + ' 个场景回退到默认音' : '已删除「' + label + '」',
            });
            await refresh();
            return;
          }
          if (isPlainObject(result) && result.reason === 'not-found') {
            setNotice({ kind: 'err', text: '这个音频已经不在了，刷新一下列表' });
            await refresh();
            return;
          }
          setNotice({ kind: 'err', text: '删除失败：' + describeRequestError(result, '宿主没回应') });
        }, [refresh, request]);

        useEffect(() => {
          mountedRef.current = true;
          load();
          // 0.13.0 M2: interaction-state stylesheet lives only while mounted.
          injectSettingsStyle();
          return () => {
            mountedRef.current = false;
            removeSettingsStyle();
            const pending = ttlTimerRef.current && typeof ttlTimerRef.current === 'object' ? ttlTimerRef.current : null;
            if (pending) {
              for (const id of Object.values(pending)) clearTimeout(id);
              ttlTimerRef.current = null;
            } else if (typeof ttlTimerRef.current === 'number') {
              clearTimeout(ttlTimerRef.current);
              ttlTimerRef.current = null;
            }
          };
        }, [load]);

        // 0.12.0: while a bootstrap download is in flight, poll every 2 s so
        // the progress line moves. Idles down to nothing when not busy.
        useEffect(() => {
          if (!bootstrapIsBusy(bootstrap)) return undefined;
          const pollTimer = setTimeout(() => {
            if (!mountedRef.current) return;
            refresh();
          }, 2000);
          return () => clearTimeout(pollTimer);
        }, [bootstrap, refresh]);

        // 0.13.0 S1: notice as a pill (icon + text); success fades out after 2.4s.
        const noticeTimerRef = useRef(null);
        useEffect(() => {
          if (!notice || notice.kind !== 'ok') return undefined;
          noticeTimerRef.current = setTimeout(() => {
            noticeTimerRef.current = null;
            if (!mountedRef.current) return;
            setNotice(null);
          }, 2400);
          return () => {
            if (noticeTimerRef.current !== null) {
              clearTimeout(noticeTimerRef.current);
              noticeTimerRef.current = null;
            }
          };
        }, [notice]);

        function noticeIconPaths(kind) {
          return kind === 'ok'
            ? ['M22 11.08V12a10 10 0 1 1-5.93-9.14', 'M22 4 12 14.01l-3.59-3.59']
            : ['M12 3 2 21h20L12 3z', 'M12 9v4', 'M12 17h.01'];
        }

        function textNotice() {
          if (!notice || !notice.text) return null;
          const ok = notice.kind === 'ok';
          const paths = noticeIconPaths(ok ? 'ok' : 'err');
          return h('div', {
            style: Object.assign({}, UI.noticePill, ok ? UI.noticePillOk : UI.noticePillErr),
            role: 'status',
            'data-kind': ok ? 'ok' : 'err',
          },
            h('svg', {
              width: 16, height: 16, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
              strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true', focusable: 'false',
            }, ...paths.map((d) => h('path', { d }))),
            h('span', null, notice.text));
        }

        function row(key, label, hint, control) {
          return h('div', { key, style: UI.row },
            h('div', { style: UI.rowText },
              h('div', { style: UI.rowLabel }, label),
              h('div', { style: UI.rowHint }, hint)),
            h('div', { style: UI.rowControl }, control));
        }

        /** 组标题行：0.13.0 M3 组图标 + 组名（开/关着色）+ 自绘总开关。 */
        function groupHead(group) {
          return h('div', { style: UI.groupHead },
            h('div', { style: UI.groupTitleWrap },
              h(GroupIcon, { kind: group.key, on: group.on === true }),
              h('h3', { style: group.on === true ? UI.groupTitle : UI.groupTitleOff }, group.label)),
            h(Switch, {
              checked: group.on,
              label: group.label + '开关',
              onToggle: () => toggle(group.key),
            }));
        }

        /** 总开关关掉时代替整块细节的一行：6px 灰点 + 灰字。 */
        function groupClosed(group) {
          return h('div', { key: group.key + '-off', style: UI.offLine },
            h('span', { style: UI.offDot, 'aria-hidden': 'true' }),
            h('span', { style: UI.hint }, group.offText));
        }

        function soundSelect(scenario) {
          const sound = config.sounds[scenario.id];
          const currentValue = soundValue(sound);
          const groups = soundOptions(catalog, custom);
          const exists = groups.some((group) => group.items.some(
            (item) => (group.group === '我的音频' ? 'custom' : 'builtin') + ':' + item.id === currentValue,
          ));
          const children = [];
          if (!exists) {
            children.push(h('option', { key: 'missing', value: currentValue }, (sound.id || '默认音') + '（当前配置，暂不可用）'));
          }
          groups.forEach((group, index) => {
            const type = group.group === '我的音频' ? 'custom' : 'builtin';
            children.push(h('optgroup', { key: 'group-' + index, label: group.group },
              group.items.map((item) => h('option', { key: type + ':' + item.id, value: type + ':' + item.id }, item.label))));
          });
          if (children.length === 0) children.push(h('option', { key: 'none', value: '' }, '（没有可用音频）'));
          return h('select', {
            value: currentValue,
            'aria-label': scenario.label + '提示音',
            disabled: config.enabled.sound !== true,
            onChange: (event) => chooseSound(scenario.id, event.target.value),
            style: UI.select,
          }, children);
        }

        /** 闪任务栏：只有一段说明文字，没有其它控件。 */
        function flashDetails(group) {
          return h('div', { key: group.key + '-details', style: UI.details },
            h('div', { style: UI.hint }, group.hint));
        }

        /** 提示音：0.13.0 M3 固定 72px 标签列 + 右侧控件列对齐。 */
        function soundDetails(group) {
          const scenarioRows = SCENARIOS.map((scenario) => {
            const busy = previewing === scenario.id;
            return h('div', { key: scenario.id, style: UI.row },
              h('div', { style: UI.soundRowText },
                h('div', { style: UI.rowLabel }, scenario.label),
                h('div', { style: UI.rowHint }, scenario.hint)),
              h('div', { style: UI.rowControl },
                soundSelect(scenario),
                h('button', {
                  type: 'button',
                  className: 'nh-btn',
                  onClick: () => preview(scenario.id),
                  disabled: busy,
                  style: busy ? Object.assign({}, UI.button, UI.buttonDisabled) : UI.button,
                }, busy ? '试听中…' : '试听')),
            );
          });

          const items = custom.length > 0
            ? custom.map((sound) => h('div', { key: sound.id, style: UI.row },
              h('div', { style: UI.rowText },
                h('div', { style: UI.rowLabel }, typeof sound.name === 'string' && sound.name ? sound.name : sound.id),
                h('div', { style: UI.rowHint }, formatBytes(sound.bytes))),
              h('div', { style: UI.rowControl },
                h('button', {
                  type: 'button',
                  disabled: deletingId === sound.id,
                  onClick: () => removeSound(sound),
                  style: deletingId === sound.id ? Object.assign({}, UI.button, UI.buttonDisabled) : UI.button,
                }, deletingId === sound.id ? '删除中…' : '删除'))))
            : [h('div', { key: 'empty', style: UI.hint }, '还没有上传过音频。')];

          return h('div', { key: group.key + '-details', style: UI.details },
            h('div', { style: UI.hint }, group.hint),
            ...scenarioRows,
            h('div', { style: UI.subTitleDivided }, '我的音频'),
            h('div', { style: UI.hint }, '只收 WAV，单个文件不超过 2 MB；上传后不会自动选中。'),
            h('div', { style: UI.soundRow },
              h('input', {
                ref: fileInputRef,
                type: 'file',
                accept: '.wav,audio/wav',
                onChange: pickFile,
                style: { display: 'none' },
              }),
              h('button', {
                type: 'button',
                disabled: uploading,
                onClick: () => {
                  if (fileInputRef.current && typeof fileInputRef.current.click === 'function') fileInputRef.current.click();
                },
                style: uploading ? Object.assign({}, UI.button, UI.buttonDisabled) : UI.button,
              }, uploading ? '上传中…' : '选择 WAV 文件')),
            ...items);
        }

        /** 0.13.0 S3: 卡片主题三选一改为分段控件（28px 三格并排）。 */
        function cardThemeSelect() {
          const current = cardThemeValue(config);
          return h('div', { role: 'group', 'aria-label': '卡片主题', style: UI.segControl },
            CARD_THEME_OPTIONS.map((option) => {
              const active = option.value === current;
              return h('button', {
                key: option.value,
                type: 'button',
                'aria-pressed': active ? 'true' : 'false',
                title: option.hint,
                onClick: () => changeCardTheme(option.value),
                style: active ? UI.segBtnActive : UI.segBtn,
              }, option.label);
            }));
        }

        /**
         * 0.13.1: 数字输入行（秒）。滑杆 + 刻度整排替换：滑杆对「精确到秒」的
         * 语义太钝，刻度行的对齐问题也随之消失。0.13.1 追加轮：高亮只看本行
         * （timer 按 field 分桶，「永久停留」开关管 0 值——输入框只管秒数）。
         */
        function ttlNumberRow(key, label, hint, valueMs, onChange, field, defaultMs) {
          const seconds = valueMs === 0 ? 0 : Math.round(valueMs / 1000);
          const forever = valueMs === 0;
          const pending = ttlTimerRef.current && typeof ttlTimerRef.current === 'object' ? ttlTimerRef.current : null;
          const dragging = !!(pending && pending[field]);
          const maxSeconds = Math.round((field === 'approvalTtlMs' ? APPROVAL_TTL_MAX : TTL_MAX) / 1000);
          return h('div', { key, style: UI.row },
            h('div', { style: UI.rowText },
              h('div', { style: UI.rowLabel }, label),
              h('div', { style: UI.rowHint }, forever ? '卡片不自动收起；点右侧开关恢复默认时长' : hint)),
            h('div', { style: UI.rowControl },
              h(Switch, {
                checked: forever,
                label: label.replace(/（秒）/, '') + '永久停留开关',
                onToggle: () => onChange(forever ? null : '0'),
              }),
              h('input', {
                type: 'number',
                className: 'nh-number',
                min: 0,
                max: maxSeconds,
                step: 1,
                value: forever ? '' : seconds,
                placeholder: forever ? '—' : null,
                disabled: forever,
                'aria-label': label + '（秒，0 或永久停留开关 = 不自动收起）',
                onChange: (event) => onChange(event.target.value),
                style: dragging ? Object.assign({}, UI.numberInput, { borderColor: UI_COLORS.accent }) : UI.numberInput,
              }),
              h('span', {
                style: dragging ? UI.valueActive : UI.value,
                'aria-label': forever ? '永久停留' : null,
              }, forever ? '永久' : seconds + ' 秒')));
        }

        /** 桌面卡片：两个停留时长数字框 + 主题三选一 + 开关。 */
        function cardDetails(group) {
          const ttl = config.card.ttlMs;
          const approvalTtl = config.card.approvalTtlMs;
          return h('div', { key: group.key + '-details', style: UI.details },
            h('div', { style: UI.hint }, group.hint),
            h('div', { style: UI.row },
              h('div', { style: UI.rowText },
                h('div', { style: UI.rowLabel }, '卡片主题'),
                h('div', { style: UI.rowHint }, '白色 / 黑色固定外观；跟随主题跟 DSH 当前主题一致（默认）')),
              h('div', { style: UI.rowControl }, cardThemeSelect())),
            h('div', { style: UI.details },
              ttlNumberRow('ttlMs-row', '卡片停留时间（秒）', '普通提醒卡停留 3–1800 秒后自动收起；开「永久停留」则不自动收起', ttl, changeTtl, 'ttlMs', TTL_DEFAULT),
              ttlNumberRow('approvalTtlMs-row', '授权卡停留时间（秒）', '待授权卡片单独控制，默认 300 秒；开「永久停留」则不自动收起', approvalTtl, changeApprovalTtl, 'approvalTtlMs', APPROVAL_TTL_DEFAULT)),
            h('div', { style: UI.row },
              h('div', { style: UI.rowText },
                h('div', { style: UI.rowLabel }, 'DSH 在前台就不弹卡片'),
                h('div', { style: UI.rowHint }, 'DSH 是当前窗口时不打扰，切到别处再弹')),
              h('div', { style: UI.rowControl },
                h(Switch, {
                  checked: config.card.suppressWhenFocused !== false,
                  label: 'DSH 在前台就不弹卡片开关',
                  onToggle: toggleSuppress,
                }))),
            h('div', { style: UI.row },
              h('div', { style: UI.rowText },
                h('div', { style: UI.rowLabel }, '预热常驻（弹得更快）'),
                h('div', { style: UI.rowHint }, '常驻一个隐藏的小进程，约几十 MB 内存；关掉后卡片要等 3 秒左右才弹出')),
              h('div', { style: UI.rowControl },
                h(Switch, {
                  checked: config.card.prewarm !== false,
                  label: '预热常驻（弹得更快）开关',
                  onToggle: togglePrewarm,
                }))),
            h('div', { style: UI.row },
              h('div', { style: UI.rowText },
                h('div', { style: UI.rowLabel }, '自动下载 Electron'),
                h('div', { style: UI.rowHint }, '缺 electron.exe 时自动从 npmmirror 下载一份；没有它右下角卡片弹不出来，任务栏闪烁和提示音不受影响（走系统原生通道）')),
              h('div', { style: UI.rowControl },
                h(Switch, {
                  checked: config.card.bootstrapDownload !== false,
                  label: '自动下载 Electron 开关',
                  onToggle: toggleBootstrap,
                }))),
            (() => {
              const snapshot = isPlainObject(bootstrap) ? bootstrap : {};
              const view = bootstrapStatusText(snapshot);
              const running = bootstrapIsBusy(snapshot) || snapshot.running === true;
              return h('div', { style: UI.row },
                h('div', { style: UI.rowText },
                  h('div', { style: UI.rowLabel }, 'Electron 下载'),
                  h('div', { style: UI.rowHint },
                    view.failed ? h('span', { style: UI.error }, view.text) : view.text)),
                h('div', { style: UI.rowControl },
                  // 0.13.1 follow-up round 2: ready renders NO button at all -
                  // the status line already says 就绪, and any download-flavored
                  // button (live or disabled placeholder) reads as "something is
                  // happening" when nothing is. Only busy states get the
                  // disabled placeholder; failed/idle/disabled get 立即下载.
                  running
                    ? h('button', {
                      type: 'button',
                      style: UI.button,
                      disabled: true,
                      onClick: retryBootstrap,
                    }, '后台进行中…')
                    : snapshot.state === 'ready'
                      ? null
                      : h('button', {
                        type: 'button',
                        style: UI.button,
                        disabled: false,
                        onClick: retryBootstrap,
                      }, '立即下载')));
            })());
        }

        const GROUP_DETAILS = { flash: flashDetails, sound: soundDetails, card: cardDetails };

        /** 三个分组：细节块只在对应总开关打开时渲染，关闭时只留一行灰字。 */
        function sectionGroups() {
          return groupPlan(config).map((group) => h('section', {
            key: group.key,
            style: UI.card,
            'data-group': group.key,
          },
            groupHead(group),
            group.showDetails ? GROUP_DETAILS[group.key](group) : groupClosed(group)));
        }

        function sectionDiagnostics() {
          const info = meta || {};
          const rows = [];
          if (info.configPath) {
            rows.push(h('div', { key: 'path', style: UI.diagRow },
              h('div', { style: UI.rowHint }, '配置文件'),
              h('div', { style: UI.codeBlock }, info.configPath)));
          }
          if (info.configDir) {
            rows.push(h('div', { key: 'dir', style: UI.diagRow },
              h('div', { style: UI.rowHint }, '配置目录'),
              h('div', { style: UI.codeBlock }, info.configDir)));
          }
          if (info.configError) {
            rows.push(h('div', { key: 'config-error', style: UI.error }, '配置错误：' + info.configError));
          }
          const probe = Array.isArray(info.probe) ? info.probe : [];
          probe.forEach((entry, index) => {
            const ok = isPlainObject(entry) && entry.ok === true;
            rows.push(h('div', { key: 'probe-' + index, style: UI.diagRow },
              h('div', { style: UI.statusLine },
                h('span', { style: Object.assign({}, UI.statusDot, { background: ok ? UI_COLORS.success : UI_COLORS.error }), 'aria-hidden': 'true' }),
                h('div', { style: ok ? UI.success : UI.error }, ok ? '可写' : '不可写')),
              h('div', { style: UI.codeBlock }, isPlainObject(entry) && typeof entry.path === 'string' ? entry.path : '（未知路径）'),
              !ok && isPlainObject(entry) && typeof entry.error === 'string' && entry.error
                ? h('div', { style: UI.error }, entry.error)
                : null));
          });
          if (probe.length === 0) rows.push(h('div', { key: 'probe-none', style: UI.hint }, '宿主没有上报存储探测结果'));

          const caret = h('svg', {
            width: 12, height: 12, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
            strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true', focusable: 'false',
          }, h('path', { d: 'M6 9l6 6 6-6' }));
          return h('section', { style: UI.card },
            h('button', {
              type: 'button',
              className: 'nh-btn',
              style: UI.diagToggle,
              'aria-expanded': diagOpen ? 'true' : 'false',
              onClick: () => setDiagOpen(!diagOpen),
            },
              h('span', { style: diagOpen ? UI.diagCaretOpen : UI.diagCaret }, caret),
              '诊断信息'),
            diagOpen ? h('div', { style: UI.diagBody }, rows) : null);
        }

        if (status === 'loading') {
          return h('div', { style: UI.root, 'data-plugin': 'dsh-notice-helper' },
            h(PageHeader, null),
            h('section', { style: UI.skeletonCard, 'data-testid': 'nh-skeleton-1' },
              h('div', { className: 'nh-skeleton', style: { height: '64px' }, 'aria-hidden': 'true' })),
            h('section', { style: UI.skeletonCard, 'data-testid': 'nh-skeleton-2' },
              h('div', { className: 'nh-skeleton', style: { height: '96px' }, 'aria-hidden': 'true' })),
            h('section', { style: UI.skeletonCard, 'data-testid': 'nh-skeleton-3' },
              h('div', { className: 'nh-skeleton', style: { height: '96px' }, 'aria-hidden': 'true' })));
        }

        if (status === 'error' || !config) {
          const paths = ['M12 3 2 21h20L12 3z', 'M12 9v4', 'M12 17h.01'];
          return h('div', { style: UI.root, 'data-plugin': 'dsh-notice-helper' },
            h(PageHeader, null),
            h('section', { style: UI.card },
              h('div', { style: UI.errorHead },
                h('svg', {
                  width: 16, height: 16, viewBox: '0 0 24 24', fill: 'none', stroke: UI_COLORS.error,
                  strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true', focusable: 'false',
                }, ...paths.map((d) => h('path', { d })))),
              h('div', { style: UI.error }, error || '读取配置失败'),
              h('div', null, h('button', { type: 'button', className: 'nh-btn', style: UI.buttonPrimary, onClick: load }, '重试'))));
        }

        return h('div', { style: UI.root, 'data-plugin': 'dsh-notice-helper' },
          h(PageHeader, null),
          textNotice(),
          ...sectionGroups(),
          sectionDiagnostics());
      }

      return SettingsSection;
    }

    /**
     * Register the settings section. Only called when the host exposes
     * `ctx.slots`; any failure here is a console.warn, never a thrown error,
     * because the observation half must keep working without a settings page.
     */
    function registerSettingsPage(ctx) {
      const cleanups = [];
      try {
        const slots = ctx && ctx.slots;
        if (!slots || typeof slots.inject !== 'function' || typeof slots.register !== 'function') return () => {};
        const React = loadReact();
        if (!React) {
          console.warn('[dsh-notice-helper] react not available; settings page not registered');
          return () => {};
        }
        const SettingsSection = makeSettingsSection(React);
        const offSection = slots.inject('settings.section', function* settingsSection() {
          yield slots.register({
            name: 'settings.section',
            id: 'notice-helper',
            order: 60,
            label: () => '通知助手',
            inject: () => ({}),
          }, SettingsSection);
        });
        if (typeof offSection === 'function') cleanups.push(offSection);

        // 0.8.2: official icon slot. The id must equal the section id; the host
        // keeps its default gear when nobody registers it, so no legacy path.
        const offIcon = slots.inject('settings.section.icon', () => {
          const off = slots.register({
            name: 'settings.section.icon',
            id: 'notice-helper',
          }, makeNoticeIcon(React));
          return typeof off === 'function' ? off : () => {};
        });
        if (typeof offIcon === 'function') cleanups.push(offIcon);
      } catch (err) {
        console.warn('[dsh-notice-helper] settings section registration failed', err);
      }
      return () => {
        for (const off of cleanups.splice(0)) {
          try {
            off();
          } catch (err) {
            console.warn('[dsh-notice-helper] settings cleanup failed', err);
          }
        }
      };
    }

    exports.name = 'dsh-notice-helper';
    /** Services this client half reads from. */
    exports.inject = ['sessions', 'uiSession', 'slots'];
    exports.apply = apply;
    /**
     * Offline test surface (0.5.0 settings page). No runtime code reads this:
     * `docs/evidence/settings-sim.mjs` loads the file as a classic script and
     * drives the pure helpers here, because the sandbox cannot render React.
     */
    exports.__test = {
      buildPatch,
      clampTtlInput,
      clampApprovalTtlInput,
      TTL_MAX,
      APPROVAL_TTL_DEFAULT,
      // Grouping model (0.6.0): decides which detail block exists at all.
      groupPlan,
      toggleEnabled,
      toggleCardSuppress,
      // 0.8.0: the resident-card switch, kept next to its sibling on purpose.
      toggleCardPrewarm,
      // 0.12.0: electron bootstrap switch + status wording (pure helpers).
      toggleCardBootstrap,
      bootstrapStatusText,
      bootstrapIsBusy,
      // 0.9.0: green-dot edge reader + host outcome -> card kind map.
      completionIds,
      COMPLETION_SOUND_KIND,
      // 0.10.0: settings sound scenarios (now includes 'success'); lets the
      // offline check prove the fourth row without rendering React.
      SCENARIOS,
      // 0.8.3: card theme three-way (白色=light / 黑色=dark / 跟随主题=follow).
      cardThemeValue,
      setCardTheme,
      CARD_THEME_OPTIONS,
      CARD_THEME_DEFAULT,
      // Lets the offline checks prove that a missing key reads as "on".
      normalizeConfig,
      NOTIFY_GROUPS,
      soundOptions,
      uploadErrorMessage,
      formatBytes,
      // Colour guard (0.5.1): lets settings-sim prove every inline colour is a
      // DSH design token instead of regexing the source.
      UI_COLORS,
      UI,
      switchStyle,
      knobStyle,
      // Theme probe (0.7.0): 'dark' | 'light' from body[data-ds-dark-theme],
      // 'system' when there is no document. Exposed so client-sim can drive all
      // three branches without a DOM.
      detectTheme,
      // 0.11.0 D4: the same probe plus where the answer came from, and a reset
      // for the process-wide cache so a check can start from a cold page.
      detectThemeInfo,
      resetThemeCache,
      // 0.11.0 D2: page-side screen facts for the host's fallback anchor.
      viewInfo,
      THEME_ATTR,
      // 0.13.0: card answer bridge pure helpers + constants.
      answerableItem,
      matchAnswer,
      isAnswerPayload,
      planReviewAnswerFor,
      deliverAnswer,
      CARD_LAST_ANSWER_KINDS,
      CARD_ANSWER_CHOICES,
      ANSWER_POLL_MS,
      // 0.14.0: card click -> openSession bridge pure helpers + last error.
      isClickPayload,
      openSessionForClick,
      getLastClickError: () => lastClickError,
      // 0.8.2: pure SVG descriptor + component factory for the nav icon, so
      // settings-sim can prove the size/currentColor contract without a DOM.
      noticeIconSvg,
      makeNoticeIcon,
      NOTICE_ICON_BODY,
      NOTICE_ICON_WAVES,
      // 0.13.0: injected interaction-state stylesheet + group icon descriptors.
      SETTINGS_STYLE_ID,
      buildSettingsStyleCss,
      injectSettingsStyle,
      removeSettingsStyle,
      GROUP_ICON_DESCRIPTORS,
      groupIconSvg,
    };
    return module.exports;
  },
});
