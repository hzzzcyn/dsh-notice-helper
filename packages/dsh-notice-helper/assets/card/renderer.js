/*
 * Card renderer. Classic script (no modules, no bundler): the page is loaded
 * from file:// inside a sandboxed Electron window, and the only bridge is the
 * `window.card` object exposed by preload.cjs. Everything below writes text
 * through textContent - never innerHTML - because title/body come from the
 * session and must stay inert.
 *
 * Two ways in, one way to draw:
 *   - cold card: the payload arrives as URL query (loaded once, never changes)
 *   - resident card: the host pushes `card:payload` over IPC, once per event
 * Both call apply(), so the two paths cannot drift apart.
 */
(() => {
  'use strict';

  const KINDS = ['approval', 'question', 'plan-review', 'other', 'complete', 'failed'];
  const KIND_LABEL = {
    approval: '待授权',
    question: '待回答',
    'plan-review': '待确认',
    other: '提醒',
    // 0.9.0 completion cards: positive / error badge text.
    complete: '已完成',
    failed: '失败/中断',
  };
  // Completion copy lives here, not in the host. The page half only knows the
  // green dot, so it cannot decide success vs failure; the host sends `kind`.
  const KIND_BODY = {
    complete: '任务已完成，可回到会话查看结果。',
    failed: '任务失败或中断，可回到会话查看详情。',
  };
  const COMPLETION_KINDS = new Set(['complete', 'failed']);
  const DEFAULT_TTL_MS = 8000;
  const MAX_TTL_MS = 60000;

  const params = new URLSearchParams(window.location.search);
  const card = document.getElementById('card');
  const titleEl = document.getElementById('title');
  const bodyEl = document.getElementById('body');
  const labelEl = document.getElementById('label');
  const ttlEl = document.getElementById('ttl');
  const closeEl = document.getElementById('close');

  const toCount = (value, fallback) => {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? Math.max(0, Math.trunc(parsed)) : fallback;
  };

  /**
   * Draw one card state. Safe to call repeatedly: every field is overwritten,
   * both animations are restarted, and the theme attribute is re-applied, so a
   * reused window cannot leak the previous card's look, text or hover state.
   */
  const apply = (data) => {
    const source = data && typeof data === 'object' ? data : {};

    const rawKind = typeof source.kind === 'string' ? source.kind : 'other';
    const kind = KINDS.includes(rawKind) ? rawKind : 'other';
    const count = toCount(source.count, 1);
    // The host does not send `total` yet; fall back to `count` so the label keeps
    // working when it starts to.
    const total = toCount(source.total, count);
    const items = Math.max(count, total);
    const ttlRaw = toCount(source.ttlMs, DEFAULT_TTL_MS) || DEFAULT_TTL_MS;
    const ttlMs = Math.min(MAX_TTL_MS, Math.max(1000, ttlRaw));

    card.dataset.kind = kind;
    titleEl.textContent = typeof source.title === 'string' && source.title ? source.title : 'DeepSeek Harness';
    // A completion event has no count; keep "N 项待确认" for pending kinds only.
    const bodyText =
      typeof source.body === 'string' && source.body ? source.body : KIND_BODY[kind] || '';
    bodyEl.textContent = bodyText;
    labelEl.textContent =
      items > 1 && !COMPLETION_KINDS.has(kind) ? `共 ${items} 项待确认` : KIND_LABEL[kind];

    // A card that was fading out must come back fully visible.
    card.classList.remove('is-leaving');

    // CSS drives the ttl bar; restart it so the first frame already uses the real
    // duration instead of the 8s fallback it was parsed with.
    card.style.setProperty('--ttl-ms', `${ttlMs}ms`);
    ttlEl.style.animation = 'none';
    void ttlEl.offsetWidth;
    ttlEl.style.animation = '';

    if (window.DshCardTheme) {
      window.DshCardTheme.applyThemeAttr(document.documentElement, source.theme);
    }
    return kind;
  };

  const api = window.card;

  apply({
    title: params.get('title'),
    body: params.get('body'),
    kind: params.get('kind'),
    count: params.get('count'),
    total: params.get('total'),
    ttlMs: params.get('ttlMs'),
    theme: params.get('theme'),
  });

  if (api && typeof api.onPayload === 'function') {
    api.onPayload((data) => {
      apply(data);
    });
  }

  card.addEventListener('click', (event) => {
    if (event.target instanceof Element && event.target.closest('#close')) return;
    if (api && typeof api.click === 'function') api.click();
  });

  closeEl.addEventListener('click', (event) => {
    event.stopPropagation();
    if (api && typeof api.close === 'function') api.close();
  });

  card.addEventListener('mouseenter', () => {
    if (api && typeof api.hoverIn === 'function') api.hoverIn();
  });

  card.addEventListener('mouseleave', () => {
    if (api && typeof api.hoverOut === 'function') api.hoverOut();
  });
})();
