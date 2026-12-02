'use strict';

// Shared by the host half (via lib/card.js) and the Electron child process.
// Keep every magic number here so the offline self-check can assert them.
module.exports = {
  // 0.13.0: 420 wide; two heights split by answerability. Answerable kinds
  // (approval / plan-review) reserve a 34px button row (CARD_HEIGHT_ANSWER),
  // pure-notification kinds stay compact (CARD_HEIGHT_NOTIFY). placeCard()
  // reads these, so the position follows the size without extra math.
  CARD_WIDTH: 420,
  CARD_HEIGHT_ANSWER: 152,
  CARD_HEIGHT_NOTIFY: 132,
  // Narrow work areas (design §7): below this width the card falls back to
  // the old 0.12.0 footprint so it never fills a tiny screen edge to edge.
  NARROW_WORKAREA_WIDTH: 440,
  FALLBACK_WIDTH: 380,
  FALLBACK_HEIGHT: 120,
  CARD_MARGIN: 16,
  DEFAULT_TTL_MS: 8000,
  HOVER_LEAVE_GRACE_MS: 3000,
  // 0.13.0 interactive card: buttons are dead for this long after the card
  // appears (design §2 anti-misclick layer 3), and a hover must be held this
  // long before the body expands (design §5).
  ANSWER_DELAY_MS: 700,
  ANSWER_TIMEOUT_MS: 800,
  HOVER_EXPAND_DELAY_MS: 400,
  HOVER_COLLAPSE_MS: 120,
  HOVER_EXPAND_EXTRA_MS: 64,
  // Design §4: the host hides a successfully answered card after this long.
  ANSWER_HIDE_DELAY_MS: 1400,
};
