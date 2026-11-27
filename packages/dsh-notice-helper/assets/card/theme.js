/*
 * Deterministic card theme. Classic script (no ESM): the page half is loaded by
 * a file:// <script src> and preload exposes nothing but callbacks.
 *
 * Why not just nativeTheme + prefers-color-scheme? Because the resident card is
 * built once and reused; its window's preferred color scheme is fixed at
 * creation time, so a later theme change would only repaint if the media query
 * re-evaluated. Writing data-theme on <html> makes the switch a plain CSS
 * attribute match, identical on the cold path and the warm path.
 */
(function () {
  'use strict';

  var THEME_ATTR = 'data-theme';

  function normalizeTheme(value) {
    return value === 'dark' || value === 'light' ? value : 'system';
  }

  /** '' means "no attribute": let @media (prefers-color-scheme) decide. */
  function themeValue(value) {
    var theme = normalizeTheme(value);
    return theme === 'system' ? '' : theme;
  }

  /**
   * Apply `value` to `element` and return what was applied ('' for system).
   * Tolerates a missing element so the caller never has to guard.
   */
  function applyThemeAttr(element, value) {
    var applied = themeValue(value);
    if (!element || typeof element.setAttribute !== 'function') return applied;
    if (applied) element.setAttribute(THEME_ATTR, applied);
    else if (typeof element.removeAttribute === 'function') element.removeAttribute(THEME_ATTR);
    return applied;
  }

  var api = {
    THEMES: Object.freeze(['dark', 'light', 'system']),
    THEME_ATTR: THEME_ATTR,
    normalizeTheme: normalizeTheme,
    themeValue: themeValue,
    applyThemeAttr: applyThemeAttr,
  };

  if (typeof window !== 'undefined') window.DshCardTheme = api;
  /* eslint-disable no-undef */
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();
