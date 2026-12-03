'use strict';

// Pure placement math, shared by the Electron main process and the offline
// self-check. Coordinates are DIP and always relative to the work area origin,
// so a secondary monitor at x=1920 gets its own bottom-right corner.
//
// `checkAnchor` is shared with the host half (lib/presenter.js imports this
// file): the "is this rectangle a real window position?" rule must be identical
// on both sides, or the presenter would accept an anchor the card then throws
// away.
const { CARD_HEIGHT_NOTIFY, CARD_MARGIN, CARD_WIDTH } = require('./constants.cjs');

/**
 * Anything smaller than this is not a window: a minimized window answers
 * GetWindowRect with the -32000 sentinel and a 160x28 rect, and a 1x1 rect is a
 * tool window nobody is looking at.
 */
const MIN_ANCHOR_SIZE = 50;

function finite(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

/**
 * Bottom-right corner inside a work area.
 *
 * @param {{x?: number, y?: number, width?: number, height?: number}} workArea
 * @param {{width?: number, height?: number}} [size]
 * @param {number} [margin]
 * @returns {{x: number, y: number}}
 */
function placeCard(workArea, size = {}, margin = CARD_MARGIN) {
  const area = workArea && typeof workArea === 'object' ? workArea : {};
  const x0 = finite(area.x, 0);
  const y0 = finite(area.y, 0);
  const areaWidth = Math.max(0, finite(area.width, CARD_WIDTH));
  const areaHeight = Math.max(0, finite(area.height, CARD_HEIGHT_NOTIFY));
  const width = Math.max(1, finite(size.width, CARD_WIDTH));
  const height = Math.max(1, finite(size.height, CARD_HEIGHT_NOTIFY));
  const gap = Math.max(0, finite(margin, CARD_MARGIN));

  // Clamp to the work-area origin when the card is larger than the screen.
  const x = Math.max(x0, x0 + areaWidth - width - gap);
  const y = Math.max(y0, y0 + areaHeight - height - gap);
  return { x, y };
}

/** True when two rectangles share at least one pixel. Zero-width edges never do. */
function intersects(a, b) {
  if (!a || !b) return false;
  const ax = finite(a.x, 0);
  const ay = finite(a.y, 0);
  const aw = finite(a.width, 0);
  const ah = finite(a.height, 0);
  const bx = finite(b.x, 0);
  const by = finite(b.y, 0);
  const bw = finite(b.width, 0);
  const bh = finite(b.height, 0);
  return ax < bx + bw && bx < ax + aw && ay < by + bh && by < ay + ah;
}

/**
 * 0.13.1: overlap area between two rectangles (0 when they do not intersect).
 * Used by pickDisplayIndex: the monitor sharing the most anchor pixels wins.
 */
function overlapArea(a, b) {
  if (!intersects(a, b)) return 0;
  const width = Math.min(finite(a.x, 0) + finite(a.width, 0), finite(b.x, 0) + finite(b.width, 0)) - Math.max(finite(a.x, 0), finite(b.x, 0));
  const height = Math.min(finite(a.y, 0) + finite(a.height, 0), finite(b.y, 0) + finite(b.height, 0)) - Math.max(finite(a.y, 0), finite(b.y, 0));
  return Math.max(0, width) * Math.max(0, height);
}

/**
 * 0.13.1: which display owns this anchor?
 *
 * `screen.getDisplayMatching` uses the rectangle *centre*, which mis-picks on
 * mixed-resolution multi-monitor desktops (0.13.0 real-machine bug: an anchor
 * on the secondary monitor chose DISPLAY2's work area, then Electron placed
 * the card on the primary). Containment - the display sharing the most anchor
 * pixels - cannot make that mistake, and DPI/offset quirks in Electron's
 * display metrics only shrink the overlap instead of moving the winner.
 *
 * Pure: unit-tested in card-sim (primary 1280x800 + secondary 1920x1080@x1920,
 * negative coords, DPI-mixed rows).
 *
 * @param {{x: number, y: number, width: number, height: number}} anchorRect
 * @param {Array<{bounds?: object, workArea?: object}> | null} displays
 *   Electron display objects (bounds preferred) or plain rectangles.
 * @returns {number} index of the best display; -1 when none touches it
 */
function pickDisplayIndex(anchorRect, displays = []) {
  if (!anchorRect || typeof anchorRect !== 'object') return -1;
  const list = (Array.isArray(displays) ? displays : []).filter(Boolean);
  let best = -1;
  let bestArea = 0;
  for (let index = 0; index < list.length; index += 1) {
    const display = list[index];
    // bounds is the physical screen rect; workArea shrinks by the taskbar and
    // can miss an anchor that sits on the taskbar strip. Prefer bounds.
    const rect = display.bounds ?? display.workArea;
    if (!rect) continue;
    const area = overlapArea(anchorRect, rect);
    if (area > bestArea) {
      best = index;
      bestArea = area;
    }
  }
  return best;
}

/**
 * 0.13.1: work area of the display owning `anchorRect` (see pickDisplayIndex),
 * or null when no display touches it - the caller falls back to the primary.
 */
function pickDisplayWorkArea(anchorRect, displays = []) {
  const index = pickDisplayIndex(anchorRect, displays);
  if (index < 0) return null;
  const display = displays[index];
  return display.workArea ?? display.bounds ?? null;
}

/**
 * Is `rect` usable as the card's anchor?
 *
 * Rejects the two real-machine failure modes (docs/DECISIONS.md D14):
 *   - a minimized window's sentinel rect (-32000,-32000,160x28) - too small;
 *   - a rectangle that touches none of the known screens - offscreen.
 *
 * @param {{x: number, y: number, width: number, height: number} | null} rect
 * @param {Array<{x?: number, y?: number, width?: number, height?: number}>} [screens]
 *   Screen or work-area rectangles. An empty list means "screen geometry
 *   unknown": only the size rule applies, because guessing is worse than
 *   trusting the caller.
 * @returns {{ok: boolean, reason: string | null}}
 */
function checkAnchor(rect, screens = []) {
  if (!rect || typeof rect !== 'object') return { ok: false, reason: 'no-rect' };
  const { x, y, width, height } = rect;
  if (![x, y, width, height].every((number) => typeof number === 'number' && Number.isFinite(number))) {
    return { ok: false, reason: 'rect-not-finite' };
  }
  if (width < MIN_ANCHOR_SIZE || height < MIN_ANCHOR_SIZE) {
    return { ok: false, reason: `rect-too-small(${width}x${height})` };
  }
  const list = (Array.isArray(screens) ? screens : []).filter(Boolean);
  if (list.length > 0 && !list.some((screen) => intersects(rect, screen))) {
    return { ok: false, reason: `rect-offscreen(${x},${y} ${width}x${height})` };
  }
  return { ok: true, reason: null };
}

module.exports = { placeCard, checkAnchor, intersects, pickDisplayIndex, pickDisplayWorkArea, MIN_ANCHOR_SIZE };
