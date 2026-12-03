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
 *
 * 0.13.0 interactive card: for kinds the host whitelisted via
 * `interactive.actions` the renderer shows an answer button row. One state
 * field (answerState) decides whether the buttons are clickable, so the three
 * disable sources (initial delay / sending / missing whitelist) can never
 * disagree. An answer that is not acked by the host within ANSWER_TIMEOUT_MS
 * puts the card back into guide mode (failure must not hijack the user).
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
  // 0.13.1: the host may send ttlMs=0 = "never auto-hide" (approval cards the
  // user wants to keep); the ceiling now matches the host's 30-minute max.
  const MAX_TTL_MS = 1800000;
  // 0.13.1: the "click to return to DSH" hint only makes sense for kinds where
  // an answer is still pending; completion/other cards would lie.
  const HINT_KINDS = new Set(['approval', 'plan-review', 'question']);
  // Mirrors constants.cjs (the sandboxed renderer cannot require it): the
  // anti-misclick dwell, the host ack timeout and the hover-expand dwell.
  const ANSWER_DELAY_MS = 700;
  const ANSWER_TIMEOUT_MS = 800;
  const HOVER_EXPAND_DELAY_MS = 400;

  // 0.13.0 interactive card. The host whitelist is the ONLY source of button
  // semantics; the card never infers an action from the kind alone.
  const KIND_ACTIONS = {
    approval: { approve: 'allow', reject: 'reject', approveLabel: '允许一次', rejectLabel: '拒绝' },
    'plan-review': { approve: 'approve', reject: 'decline', approveLabel: '同意执行', rejectLabel: '需要修改' },
  };
  const CHOICE_BY_ACTION = { allow: 'allowed-once', reject: 'rejected', approve: 'approve', decline: 'decline' };
  const RESULT_TEXT = { allow: '✓ 已允许', approve: '✓ 已同意', reject: '已拒绝', decline: '已退回修改' };

  const params = new URLSearchParams(window.location.search);
  const card = document.getElementById('card');
  const titleEl = document.getElementById('title');
  const bodyEl = document.getElementById('body');
  const cmdSummaryEl = document.getElementById('cmdSummary');
  const labelEl = document.getElementById('label');
  const stackWrapEl = document.getElementById('stackWrap');
  const stackBadgeEl = document.getElementById('stackBadge');
  const hintEl = document.getElementById('hint');
  const actionsEl = document.getElementById('actions');
  const approveEl = document.getElementById('approve');
  const rejectEl = document.getElementById('reject');
  const answerStatusEl = document.getElementById('answerStatus');
  const ttlEl = document.getElementById('ttl');
  const closeEl = document.getElementById('close');

  const toCount = (value, fallback) => {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? Math.max(0, Math.trunc(parsed)) : fallback;
  };

  /**
   * One decision point for "may the buttons be clicked". `delayed` covers the
   * 700ms anti-misclick window, `sending` the in-flight answer, and a missing
   * whitelist means there is nothing to click at all (guide card).
   */
  const state = {
    kind: 'other',
    choiceVerb: null,
    rejectVerb: null,
    answerState: 'idle', // idle | sending | success | failed
    delayed: true,
    actionsAllowed: false,
    // 0.13.1 task item 8: apply() decides per kind whether the hint element
    // shows the guide text or nothing; render() must not fight that decision
    // (it used to force hidden=sending on every pass and kill the completion
    // cards' hidden hint).
    hintForcedHidden: false,
    expanded: false,
  };

  let sendTimer = null;
  let expandTimer = null;
  let answerTimer = null;

  const clearTimer = (timer) => {
    if (timer) clearTimeout(timer);
  };

  const buttonsDisabled = () =>
    !state.actionsAllowed ||
    (state.answerState !== 'idle' && state.answerState !== 'failed') ||
    state.delayed === true;

  const renderButtons = () => {
    if (!approveEl || !rejectEl) return;
    const disabled = buttonsDisabled();
    approveEl.disabled = disabled;
    rejectEl.disabled = disabled;
    const cls = disabled ? 'add' : 'remove';
    approveEl.classList[cls]('is-disabled');
    rejectEl.classList[cls]('is-disabled');
  };

  const renderActionsArea = () => {
    if (!actionsEl) return;
    const showButtons = state.actionsAllowed && (state.answerState === 'idle' || state.answerState === 'failed');
    const showResult = state.actionsAllowed && (state.answerState === 'success' || state.answerState === 'sending');
    actionsEl.hidden = !(showButtons || showResult);
    actionsEl.classList.toggle('is-sending', state.answerState === 'sending');
    actionsEl.classList.toggle('is-result', state.answerState === 'success');
    if (state.answerState === 'success' && state.choiceVerb && RESULT_TEXT[state.choiceVerb]) {
      actionsEl.dataset.result = state.choiceVerb === 'reject' || state.choiceVerb === 'decline' ? 'reject' : 'approve';
      // 0.13.1: the pill's label is attr(data-result-text) in card.css; 0.13.0
      // only ever wrote data-result, so the green "✓ 已允许" pill stayed empty.
      actionsEl.dataset.resultText = RESULT_TEXT[state.choiceVerb];
    } else {
      delete actionsEl.dataset.result;
      delete actionsEl.dataset.resultText;
    }
    renderButtons();
  };

  /** Full state → DOM sync; the only place touches the answer UI. */
  const render = () => {
    renderActionsArea();
    const showStatus = state.answerState === 'failed';
    if (answerStatusEl) {
      answerStatusEl.hidden = !showStatus;
      if (showStatus) answerStatusEl.textContent = '应答失败，请回 DSH 处理';
    }
    if (hintEl) hintEl.hidden = state.hintForcedHidden || state.answerState === 'sending';
  };

  const finishAnswer = (verb) => {
    state.answerState = 'success';
    state.choiceVerb = verb;
    clearTimer(answerTimer);
    answerTimer = null;
    render();
    if (ttlEl) {
      ttlEl.classList.remove('is-done-approve', 'is-done-reject');
      ttlEl.classList.add(verb === 'reject' || verb === 'decline' ? 'is-done-reject' : 'is-done-approve');
    }
  };

  const failAnswer = () => {
    if (state.answerState !== 'sending') return;
    clearTimer(answerTimer);
    answerTimer = null;
    state.answerState = 'failed';
    render();
    if (ttlEl) {
      ttlEl.classList.remove('is-done-approve', 'is-done-reject');
    }
  };

  const sendAnswer = (verb) => {
    const api = window.card;
    if (!api || typeof api.answer !== 'function') return;
    const choice = CHOICE_BY_ACTION[verb];
    if (!choice) return;
    state.answerState = 'sending';
    state.choiceVerb = verb;
    render();
    api.answer(choice);
    clearTimer(answerTimer);
    answerTimer = setTimeout(failAnswer, ANSWER_TIMEOUT_MS);
  };

  const onAnswerAck = (data) => {
    if (state.answerState !== 'sending') return;
    const ack = data && typeof data === 'object' ? data : {};
    if (ack.ok === true) {
      finishAnswer(state.choiceVerb);
    } else {
      failAnswer();
    }
  };

  /** Guide-card kinds and non-whitelisted kinds share this shape. */
  const resetInteraction = () => {
    state.actionsAllowed = false;
    state.choiceVerb = null;
    state.rejectVerb = null;
    state.answerState = 'idle';
    state.delayed = true;
    render();
  };

  const armButtons = () => {
    state.delayed = false;
    render();
  };

  const apply = (data) => {
    const source = data && typeof data === 'object' ? data : {};

    const rawKind = typeof source.kind === 'string' ? source.kind : 'other';
    const kind = KINDS.includes(rawKind) ? rawKind : 'other';
    const count = toCount(source.count, 1);
    // The host does not send `total` yet; fall back to `count` so the label keeps
    // working when it starts to.
    const total = toCount(source.total, count);
    const items = Math.max(count, total);
    const ttlRaw = toCount(source.ttlMs, DEFAULT_TTL_MS);
    // 0.13.1: ttlMs=0 means "never auto-hide" - keep it, don't fold it into the
    // 8s default (the old `|| DEFAULT_TTL_MS` ate the 0).
    const ttlMs = ttlRaw === 0 ? 0 : Math.min(MAX_TTL_MS, Math.max(1000, ttlRaw));
    const interactive =
      source.interactive && typeof source.interactive === 'object' && !Array.isArray(source.interactive)
        ? source.interactive
        : null;
    const actions = interactive && Array.isArray(interactive.actions) ? interactive.actions : null;
    const spec = KIND_ACTIONS[kind] || null;
    const allowed =
      actions !== null && spec !== null && actions.includes(spec.approve) && actions.includes(spec.reject);

    card.dataset.kind = kind;
    titleEl.textContent = typeof source.title === 'string' && source.title ? source.title : 'DeepSeek Harness';
    // A completion event has no count; keep "N 项待确认" for pending kinds only.
    const bodyText =
      typeof source.body === 'string' && source.body ? source.body : KIND_BODY[kind] || '';
    bodyEl.textContent = bodyText;

    // 0.13.0 approval only: lift the first body line into a mono command
    // summary. Plain body split, no semantics invented (still textContent).
    if (cmdSummaryEl) {
      if (kind === 'approval' && bodyText.includes('\n')) {
        const first = bodyText.split('\n', 1)[0].trim();
        const rest = bodyText.slice(first.length).trim();
        if (first && rest) {
          cmdSummaryEl.textContent = first;
          cmdSummaryEl.hidden = false;
          bodyEl.textContent = rest;
        } else {
          cmdSummaryEl.hidden = true;
        }
      } else {
        cmdSummaryEl.hidden = true;
      }
    }

    // Stacking indicator (design §6): the host counts distinct-session events
    // merged into this card while it was showing; >=2 renders the badge.
    const stack = toCount(source.stackCount, 0);
    if (stackWrapEl) stackWrapEl.hidden = false;
    if (stackBadgeEl) {
      stackBadgeEl.textContent = stack >= 2 ? `+${stack}` : '';
      stackBadgeEl.hidden = stack < 2;
    }
    labelEl.textContent =
      items > 1 && !COMPLETION_KINDS.has(kind) ? `共 ${items} 项待确认` : KIND_LABEL[kind];

    // 0.13.1: the return-to-DSH hint is kind-specific. Pending kinds keep it;
    // completion / other cards get "already recorded in DSH" instead of a
    // misleading "click to answer" (real-machine feedback, task item 8).
    if (hintEl) {
      if (HINT_KINDS.has(kind)) {
        hintEl.hidden = false;
        hintEl.textContent = '点击回到 DSH 回答 →';
        state.hintForcedHidden = false;
      } else {
        hintEl.hidden = true;
        hintEl.textContent = '已在 DSH 记录';
        state.hintForcedHidden = true;
      }
    }

    // A card that was fading out must come back fully visible.
    card.classList.remove('is-leaving');

    // CSS drives the ttl bar; restart it so the first frame already uses the real
    // duration instead of the 8s fallback it was parsed with. 0.13.1: ttlMs=0 =
    // never auto-hide - the bar stays at full width and must not animate.
    if (ttlMs === 0) {
      card.style.setProperty('--ttl-ms', '0ms');
      ttlEl.style.animation = 'none';
    } else {
      card.style.setProperty('--ttl-ms', `${ttlMs}ms`);
      ttlEl.style.animation = 'none';
      void ttlEl.offsetWidth;
      ttlEl.style.animation = '';
    }
    if (ttlEl) {
      ttlEl.classList.remove('is-done-approve', 'is-done-reject');
    }

    // New card = fresh interaction state, then the 700ms anti-misclick window.
    clearTimer(sendTimer);
    sendTimer = null;
    resetInteraction();
    state.kind = kind;
    if (allowed) {
      state.actionsAllowed = true;
      state.choiceVerb = spec.approve;
      state.rejectVerb = spec.reject;
      if (approveEl) approveEl.textContent = spec.approveLabel;
      if (rejectEl) rejectEl.textContent = spec.rejectLabel;
      clearTimer(sendTimer);
      sendTimer = setTimeout(armButtons, ANSWER_DELAY_MS);
    } else {
      if (approveEl) approveEl.textContent = '';
      if (rejectEl) rejectEl.textContent = '';
    }
    render();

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
    interactive: parseInteractiveParam(params.get('interactive')),
    stackCount: params.get('stackCount'),
  });

  function parseInteractiveParam(raw) {
    if (typeof raw !== 'string' || raw.length === 0) return null;
    try {
      const value = JSON.parse(raw);
      return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
    } catch {
      return null;
    }
  }

  if (api && typeof api.onPayload === 'function') {
    api.onPayload((data) => {
      apply(data);
    });
  }

  if (api && typeof api.onAnswerAck === 'function') {
    api.onAnswerAck(onAnswerAck);
  }

  card.addEventListener('click', (event) => {
    // instanceof Element keeps DOM-less hosts (and stray objects) out; every
    // real click target is an Element with closest(). Blank areas fall through
    // to return-to-DSH, the design's primary affordance.
    if (event.target && typeof event.target.closest === 'function' && event.target.closest('#close')) return;
    if (event.target && typeof event.target.closest === 'function' && event.target.closest('#actions')) return;
    if (api && typeof api.click === 'function') api.click();
  });

  if (actionsEl) {
    actionsEl.addEventListener('click', (event) => event.stopPropagation());
  }
  if (approveEl) {
    approveEl.addEventListener('click', (event) => {
      event.stopPropagation();
      if (buttonsDisabled()) return;
      sendAnswer(state.choiceVerb);
    });
  }
  if (rejectEl) {
    rejectEl.addEventListener('click', (event) => {
      event.stopPropagation();
      if (buttonsDisabled()) return;
      sendAnswer(state.rejectVerb);
    });
  }

  closeEl.addEventListener('click', (event) => {
    event.stopPropagation();
    if (api && typeof api.close === 'function') api.close();
  });

  card.addEventListener('mouseenter', () => {
    if (api && typeof api.hoverIn === 'function') api.hoverIn();
    // Hover-expand (design §5): only after the 400ms dwell, never on fly-by.
    clearTimer(expandTimer);
    expandTimer = setTimeout(() => {
      if (api && typeof api.expand === 'function') api.expand();
    }, HOVER_EXPAND_DELAY_MS);
  });

  card.addEventListener('mouseleave', () => {
    clearTimer(expandTimer);
    expandTimer = null;
    if (api && typeof api.collapse === 'function') api.collapse();
    if (api && typeof api.hoverOut === 'function') api.hoverOut();
  });
})();
