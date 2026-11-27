'use strict';

// Shared by the host half (via lib/card.js) and the Electron child process.
// Keep every magic number here so the offline self-check can assert them.
module.exports = {
  // 0.3.2: 380x120 fits the icon + two text lines + the meta row. placeCard()
  // reads these, so the position follows the size without extra math.
  CARD_WIDTH: 380,
  CARD_HEIGHT: 120,
  CARD_MARGIN: 16,
  DEFAULT_TTL_MS: 8000,
  HOVER_LEAVE_GRACE_MS: 3000,
};
