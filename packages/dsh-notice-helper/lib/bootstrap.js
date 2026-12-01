/**
 * dsh-notice-helper - electron bootstrap (0.12.0).
 *
 * The desktop card spawns an electron.exe child. Card path discovery accepts
 * three candidates; when all three are missing, `card.show()` answers
 * { spawned: false, reason: 'no-electron' } and the card never appears. This
 * module fills that gap: it downloads one electron build from the npmmirror
 * mirror (the same source dsh-pet uses), verifies SHASUMS256.txt, and lands
 * exactly one file at ~/.dsh/electron/electron.exe — the same path dsh-pet
 * manages, so the two plugins share one download.
 *
 * Zero runtime dependencies (hard rule): the zip is unpacked with the OS tar
 * (bsdtar on Windows Server 2019+ / Windows 10 1803+ reads zip archives;
 * member selection via `tar -xf archive -C dir <member>`), which is why the
 * downloader receives an explicit `tarPath` instead of guessing.
 *
 * Hard rules (mirrored from lib/prewarm.js):
 *   - nothing escapes: createElectronBootstrap() and every step resolve to
 *     plain objects; the caller decides how to log;
 *   - the download is atomic: everything lands in a private temp dir, only a
 *     renameSync of the verified exe touches ~/.dsh/electron;
 *   - an existing, non-empty exe is reused — never re-downloaded;
 *   - concurrent triggers collapse into one in-flight run (single-flight);
 *   - the notification chain (taskbar flash / sounds) does not depend on this
 *     module in any way; a bootstrap failure must never block or throw into it.
 *
 * Injected impls (fsImpl, fetchImpl, timer, extractImpl, verifyImpl, now,
 * homedirImpl, tarPath) exist so docs/evidence/bootstrap-sim.mjs can drive the
 * state machine offline without a real network or real disk.
 */

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as rawSetTimeout, clearTimeout as rawClearTimeout } from 'node:timers';

/** Where dsh-pet and this plugin both land electron.exe. */
export const ELECTRON_VERSION = '43.3.0';
export const ELECTRON_MIRROR = 'https://npmmirror.com/mirrors/electron/';
/** Per-attempt timeout. dsh-pet uses 10 minutes for the same file. */
const DOWNLOAD_TIMEOUT_MS = 10 * 60 * 1000;
/** Retries per attempt (network hiccups), between attempt stages. */
const MAX_RETRIES = 2;
const RETRY_DELAY_MS = 2000;
/** Single-flight waiters cap: a runaway page must not hold the event loop. */
const MAX_WAITERS = 100;

/**
 * Resolve ~/.dsh/electron. honours DSH_HOME exactly like dsh-pet does
 * (dshHomeDir() in dsh-pet/lib/app.js), so both plugins agree on one landing
 * spot even in profile-mode DSH installs.
 */
/**
 * Landing dir must match card.js candidate #2 exactly: <home>\.dsh\electron.
 * DSH_HOME is deliberately NOT consulted: card.js resolves its candidates from
 * homedir only, and a download card.js cannot see is worthless. On every normal
 * machine DSH_HOME is <home>\.dsh, so this equals dsh-pet's location anyway.
 */
export function electronLandingDir(_env = process.env, homedirImpl = os.homedir) {
  return path.join(homedirImpl(), '.dsh', 'electron');
}

export function electronExePath(env = process.env, homedirImpl = os.homedir) {
  return path.join(electronLandingDir(env, homedirImpl), 'electron.exe');
}

/** `exists && size > 0` — a zero-byte leftovers file must not count as usable. */
export function isNonEmptyFile(fsImpl, filePath) {
  try {
    const stat = fsImpl.statSync(filePath);
    return stat.isFile() && stat.size > 0;
  } catch {
    return false;
  }
}

/**
 * One state transition, guarded. Unknown state is coerced to 'failed' with an
 * explanatory error so a bug can never wedge the machine silently.
 */
function setState(bootstrap, state, patch = {}) {
  if (!STATES.has(state)) {
    bootstrap.state = 'failed';
    bootstrap.error = 'bootstrap bug: unknown state ' + String(state);
    return { ok: false, error: bootstrap.error };
  }
  bootstrap.state = state;
  for (const key of Object.keys(patch)) bootstrap[key] = patch[key];
  return { ok: true };
}

const STATES = new Set(['idle', 'checking', 'downloading', 'extracting', 'verifying', 'ready', 'failed', 'disabled']);

/**
 * Create the bootstrap controller. Pure wiring; nothing runs until
 * maybeStart() is called.
 */
export function createElectronBootstrap(options = {}) {
  const log = typeof options.log === 'function' ? options.log : () => {};
  const env = options.env || process.env;
  const homedirImpl = typeof options.homedirImpl === 'function' ? options.homedirImpl : os.homedir;
  const fsImpl = options.fsImpl || fs;
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  const timer = typeof options.timer?.setTimeout === 'function' ? options.timer.setTimeout : null;
  /**
   * Sleep between retry passes. Retry sleeps are ACTIVE pipeline work (the
   * run is mid-flight), so the native handle is deliberately NOT unref'd — an
   * unref'd 0-2 s timer can let the host drain-exit between retries while a
   * top-level await is still pending. The pin-risk timer is the per-attempt
   * timeout instead; it is unref'd where it is created and explicitly cleared
   * when the run settles.
   */
  const sleepImpl = (ms) => new Promise((resolve) => {
    if (timer) {
      timer(ms).then(resolve, resolve);
      return;
    }
    rawSetTimeout(resolve, ms);
  });
  const fetchImpl = typeof options.fetchImpl === 'function'
    ? options.fetchImpl
    // Production default: the real global fetch (Node 22 / Electron main).
    // The offline sims inject their own; index.js passes only a logger.
    : (typeof globalThis.fetch === 'function' ? globalThis.fetch.bind(globalThis) : null);
  const extractImpl = typeof options.extractImpl === 'function' ? options.extractImpl : null;
  const verifyImpl = typeof options.verifyImpl === 'function' ? options.verifyImpl : null;
  const tarPath = typeof options.tarPath === 'string' && options.tarPath.trim() !== ''
    ? options.tarPath
    : 'tar.exe';
  const mirrorBase = typeof options.mirror === 'string' && options.mirror.trim() !== ''
    ? options.mirror
    : ELECTRON_MIRROR;
  const electronVersion = typeof options.version === 'string' && options.version.trim() !== ''
    ? options.version
    : ELECTRON_VERSION;
  // Per-attempt timeout; injectable so the sim never races a 10-min timer.
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
    ? options.timeoutMs
    : DOWNLOAD_TIMEOUT_MS;
  // Retry gap; injectable so the sim proves the retry loop without waiting.
  const retryDelayMs = Number.isFinite(options.retryDelayMs) && options.retryDelayMs >= 0
    ? options.retryDelayMs
    : RETRY_DELAY_MS;
  // Test seam: the sim points this at a scratch dir so the real ~/.dsh/electron
  // is never touched by automated runs.
  const landingDirOverride = typeof options.landingDir === 'string' && options.landingDir.trim() !== ''
    ? options.landingDir
    : null;

  const exePath = landingDirOverride
    ? path.join(landingDirOverride, 'electron.exe')
    : electronExePath(env, homedirImpl);
  const workDir = landingDirOverride
    ? path.join(landingDirOverride, '.bootstrap-tmp')
    : path.join(electronLandingDir(env, homedirImpl), '.bootstrap-tmp');

  const bootstrap = {
    state: 'idle',
    attempt: 0, // bumped on every trigger (auto or manual); survives resets
    error: null,
    finishedAt: null,
    startedAt: null, // last run's wall start, for the settings page
    source: null, // 'auto' | 'manual' | 'config' — what triggered the last run
    progressPct: null, // 0..100 while downloading, else null
    // last successful run report (URL / bytes / elapsed / sha256), for /status
    lastResult: null,
  };

  let running = false;
  let runId = 0; // distinguishes stale timers from the current run
  const waiters = new Set();
  // The in-flight run's timeout timer handle, shared so dispose() can clear
  // it: a ref'd 10-minute timer must never outlive its run.
  let activeTimeoutHandle = null;
  // The in-flight run's AbortController, so dispose() can stop a download
  // that no longer has an owner (host unloading the plugin).
  let activeController = null;

  /** Snapshot for /status and the settings page. Never throws. */
  function status() {
    return {
      state: bootstrap.state,
      attempt: bootstrap.attempt,
      error: bootstrap.error,
      startedAt: bootstrap.startedAt,
      finishedAt: bootstrap.finishedAt,
      source: bootstrap.source,
      progressPct: bootstrap.state === 'downloading' ? bootstrap.progressPct : null,
      target: exePath,
      lastResult: bootstrap.lastResult ? { ...bootstrap.lastResult } : null,
      running,
    };
  }

  /** Change the master switch (config card.bootstrapDownload). */
  function setEnabled(enabled) {
    const on = enabled !== false;
    if (!on) {
      // Off means back to 0.11.0 behaviour: no download, diagnostics only.
      if (running) log('warn', 'bootstrap disabled while a run is in flight; it will finish but not retry');
      setState(bootstrap, 'disabled', { error: null });
    } else if (bootstrap.state === 'disabled') {
      setState(bootstrap, 'idle', { error: null });
    }
    return { ok: true, state: bootstrap.state };
  }

  /**
   * Trim the temp work dir. Deletes only under workDir; ~/.dsh/electron files
   * outside it are never touched.
   */
  function cleanupWorkDir() {
    try {
      fsImpl.rmSync(workDir, { recursive: true, force: true });
    } catch {
      /* best effort; the dir also dies with the next successful run */
    }
  }

  /** Fetch helper: returns { ok, res } or { ok: false, error }. Never throws. */
  async function safeFetch(url, init) {
    if (!fetchImpl) return { ok: false, error: 'no-fetch-impl' };
    try {
      const res = await fetchImpl(url, init);
      return { ok: Boolean(res), res };
    } catch (err) {
      const aborted = Boolean(err) && (err.name === 'AbortError' || err.name === 'TimeoutError');
      return { ok: false, error: aborted ? 'timeout' : (err && err.message) || 'fetch failed' };
    }
  }

  const sleep = (ms, id) => sleepImpl(ms).then(() => id === runId);

  /**
   * Download one URL to a local file, streamed to disk. The artifact is
   * ~110 MB, so buffering it whole in memory is wrong twice over: it spikes
   * the host's RSS and it makes progress a guess. Reading the body chunk by
   * chunk gives real progress (bytes received / content-length) and keeps the
   * memory profile flat.
   */
  async function downloadFile(url, destPath, signal, onProgress) {
    const fetched = await safeFetch(url, { signal });
    if (!fetched.ok) return { ok: false, error: fetched.error || 'fetch failed' };
    const res = fetched.res;
    if (!Number.isInteger(res.status) || res.status < 200 || res.status >= 300) {
      return { ok: false, error: 'http-' + res.status };
    }
    const totalHeader = Number(res.headers?.get?.('content-length'));
    // npmmirror serves SHASUMS256.txt with Content-Encoding (gzip/br): the
    // header counts compressed bytes while undici hands us decoded ones, so
    // the byte equation would false-positive a short-read. When the response
    // is transport-encoded, Content-Length says nothing about body bytes —
    // integrity is guaranteed by the SHA256 verify step instead.
    const contentEncoding = String(res.headers?.get?.('content-encoding') || '').trim();
    const compressed = contentEncoding !== '' && contentEncoding.toLowerCase() !== 'identity';
    const hasTotal = !compressed && Number.isFinite(totalHeader) && totalHeader > 0;
    let bytes = 0;
    try {
      fsImpl.mkdirSync(path.dirname(destPath), { recursive: true });
      // Delete a stale partial file first: appendFileSync would otherwise
      // grow from leftovers of a previous crashed attempt.
      try { fsImpl.rmSync(destPath, { force: true }); } catch { /* fresh is fine */ }
      const handle = fsImpl.openSync(destPath, 'w');
      try {
        for await (const chunk of res.body) {
          const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          bytes += data.length;
          fsImpl.writeSync(handle, data);
          if (onProgress && hasTotal) {
            try { onProgress(bytes / totalHeader); } catch { /* report only */ }
          }
        }
      } finally {
        fsImpl.closeSync(handle);
      }
    } catch (err) {
      if (err && (err.name === 'AbortError' || err.name === 'TimeoutError')) {
        return { ok: false, error: 'timeout' };
      }
      // ENOSPC and friends land here; the message is the diagnostic.
      return { ok: false, error: 'write-failed: ' + ((err && err.code) || err?.message || 'unknown') };
    }
    if (hasTotal && bytes !== totalHeader) {
      return { ok: false, error: 'short-read: got ' + bytes + ' of ' + totalHeader };
    }
    if (bytes <= 0) return { ok: false, error: 'empty-body' };
    return { ok: true, bytes };
  }

  /**
   * Verify `sha256(file) === expected`. verifyImpl replaces the whole check in
   * tests; the default reads SHASUMS256.txt content (already filtered to the
   * artifact line by the caller) and hashes the extracted file.
   */
  function defaultVerify(exeCandidate, shasumsText, artifactName) {
    let expected = null;
    for (const line of String(shasumsText || '').split('\n')) {
      const parts = line.trim().split(/\s+/);
      // SHASUMS lines come in two dialects: "<hex>  <file>" (two spaces) and
      // "<hex> *<file>" (binary-mode marker — what npmmirror serves). The
      // asterisk glues onto the filename with no space, so strip it before
      // comparing.
      const name = (parts[1] || '').replace(/^\*/, '');
      if (parts.length === 2 && name === artifactName) expected = parts[0];
    }
    if (!expected || !/^[0-9a-f]{64}$/i.test(expected)) return { ok: false, error: 'shasums-missing-line' };
    let actual = '';
    try {
      actual = createHash('sha256').update(fsImpl.readFileSync(exeCandidate)).digest('hex');
    } catch (err) {
      return { ok: false, error: 'hash-read-failed: ' + ((err && err.code) || 'unknown') };
    }
    if (actual.toLowerCase() !== expected.toLowerCase()) {
      return { ok: false, error: 'sha-mismatch: got ' + actual };
    }
    return { ok: true, sha256: actual.toLowerCase() };
  }

  /**
   * Unzip with the OS tar (bsdtar understands zip; see the probe evidence in
   * docs/evidence/bootstrap-download.log). extractImpl replaces this in tests.
   */
  function defaultExtract(zipPath, destDir) {
    return new Promise((resolve) => {
      let settled = false;
      const done = (result) => { if (!settled) { settled = true; resolve(result); } };
      let child;
      try {
        child = spawn(tarPath, ['-xf', zipPath, '-C', destDir], { stdio: 'ignore', windowsHide: true });
      } catch (err) {
        return done({ ok: false, error: 'tar-spawn-failed: ' + ((err && err.message) || 'unknown') });
      }
      child.on('error', (err) => done({ ok: false, error: 'tar-error: ' + ((err && err.message) || 'unknown') }));
      child.on('exit', (code) => {
        if (code === 0) return done({ ok: true });
        done({ ok: false, error: 'tar-exit-' + code });
      });
    });
  }

  /** Zip member name inside the electron artifact. The win32-x64 zip is
   * FLAT — verified against the real artifact (75 members, all at root,
   * electron.exe included); there is no version-prefixed folder inside. */
  const zipMember = 'electron.exe';
  const zipName = 'electron-v' + electronVersion + '-win32-x64.zip';
  const artifactUrl = mirrorBase.replace(/\/+$/, '') + '/v' + electronVersion + '/' + zipName;
  const shasumsUrl = mirrorBase.replace(/\/+$/, '') + '/v' + electronVersion + '/SHASUMS256.txt';

  /**
   * The real pipeline, in order: existing? -> download zip + SHASUMS ->
   * extract -> verify -> rename into place. Every failure path leaves the
   * landing dir untouched.
   */
  async function runPipeline(run, startedAtMs) {
    const setPct = (value) => {
      bootstrap.progressPct = value === null ? null : Math.max(0, Math.min(100, Math.round(value * 100)));
    };
    bootstrap.progressPct = null;
    setState(bootstrap, 'downloading', { error: null });
    try {
      fsImpl.mkdirSync(workDir, { recursive: true });
    } catch (err) {
      return { ok: false, error: 'workdir-failed: ' + ((err && err.code) || err?.message || 'unknown') };
    }

    // -- 1. SHASUMS256.txt first (small, and it gates the zip we accept) ----
    const shasumsDest = path.join(workDir, 'SHASUMS256.txt');
    let shasumsText = null;
    for (let tries = 0; tries <= MAX_RETRIES; tries += 1) {
      const dl = await downloadFile(shasumsUrl, shasumsDest, run.signal, null);
      if (dl.ok) {
        try { shasumsText = fsImpl.readFileSync(shasumsDest, 'utf8'); } catch { shasumsText = null; }
        if (shasumsText) break;
      }
      run.error = 'shasums-fetch-failed: ' + (dl.error || (dl.ok ? 'unreadable' : 'unknown'));
      if (tries < MAX_RETRIES) {
        const stillCurrent = await sleep(retryDelayMs, run.id);
        if (!stillCurrent) return { ok: false, error: run.error, stale: true };
      }
    }
    if (!shasumsText) return { ok: false, error: run.error || 'shasums-fetch-failed' };

    // -- 2. the zip itself ---------------------------------------------------
    const zipDest = path.join(workDir, zipName);
    let zipBytes = 0;
    for (let tries = 0; tries <= MAX_RETRIES; tries += 1) {
      const dl = await downloadFile(artifactUrl, zipDest, run.signal, setPct);
      if (dl.ok) { zipBytes = dl.bytes; break; }
      run.error = 'zip-fetch-failed: ' + dl.error;
      if (tries < MAX_RETRIES) {
        const stillCurrent = await sleep(retryDelayMs, run.id);
        if (!stillCurrent) return { ok: false, error: run.error, stale: true };
      }
    }
    if (zipBytes <= 0) return { ok: false, error: run.error || 'zip-fetch-failed' };
    setPct(1);

    // -- 3. verify the ZIP against SHASUMS256.txt ----------------------------
    // The official SHASUMS256.txt lists the zip artifact (same semantics as
    // @electron/get), not files inside it — so the checksum is verified here,
    // before extraction. A checksum-verified zip is the source of truth for
    // every member inside it, including electron.exe.
    setState(bootstrap, 'verifying', { error: null });
    const verified = verifyImpl
      ? verifyImpl(zipDest, shasumsText, zipName)
      : defaultVerify(zipDest, shasumsText, zipName);
    if (!verified || verified.ok !== true) {
      return { ok: false, error: 'verify-failed: ' + ((verified && verified.error) || 'unknown') };
    }

    // -- 4. extract with the OS tar into the private work dir ---------------
    setState(bootstrap, 'extracting', { error: null });
    const extract = extractImpl
      ? await extractImpl(zipDest, workDir)
      : await defaultExtract(zipDest, workDir);
    if (!extract || extract.ok !== true) {
      return { ok: false, error: 'extract-failed: ' + ((extract && extract.error) || 'unknown') };
    }
    const extracted = path.join(workDir, zipMember);
    if (!isNonEmptyFile(fsImpl, extracted)) {
      return { ok: false, error: 'extract-missing-member: ' + zipMember };
    }
    let exeBytes = null;
    try {
      exeBytes = fsImpl.statSync(extracted).size;
    } catch {
      exeBytes = null;
    }

    // -- 5. atomic rename into ~/.dsh/electron -------------------------------
    // A disposed/superseded run must not land an exe nobody is waiting for:
    // check the abort signal one last time before touching the landing dir.
    if (run.signal && run.signal.aborted) {
      return { ok: false, error: 'aborted-before-land', stale: true };
    }
    try {
      fsImpl.mkdirSync(path.dirname(exePath), { recursive: true });
      // renameSync over an existing file works on Windows since Node 12
      // (libuv handles MOVEFILE_REPLACE_EXISTING); the pre-check above makes
      // overwriting a *usable* exe impossible anyway.
      fsImpl.renameSync(extracted, exePath);
    } catch (err) {
      return { ok: false, error: 'land-failed: ' + ((err && err.code) || err?.message || 'unknown') };
    }

    const elapsedMs = now() - startedAtMs;
    const result = {
      url: artifactUrl,
      shasumsUrl,
      bytes: zipBytes,
      exeBytes,
      sha256: verified.sha256 || null,
      elapsedMs,
      version: electronVersion,
      mirror: mirrorBase,
      finishedAt: now(),
    };
    bootstrap.lastResult = result;
    bootstrap.progressPct = 100;
    // The extracted dist is ~250 MB; the exe is all we keep, so drop the rest.
    cleanupWorkDir();
    return { ok: true, result };
  }

  /**
   * Single-flight entry. `source` is 'auto' (a card.show() no-electron miss),
   * 'manual' (settings-page button) or 'config' (switch turned on).
   * Returns { started, status } — callers never await the pipeline itself.
   */
  function maybeStart(source = 'auto') {
    if (running) {
      return { started: false, status: status(), reason: 'already-running' };
    }
    if (bootstrap.state === 'disabled') {
      return { started: false, status: status(), reason: 'disabled' };
    }
    // Reuse check happens on the trigger path too: a fresh event with the exe
    // already present must not spin a pipeline.
    if (isNonEmptyFile(fsImpl, exePath)) {
      setState(bootstrap, 'ready', { error: null, finishedAt: now() });
      return { started: false, status: status(), reason: 'already-present' };
    }
    running = true;
    runId += 1;
    const run = { id: runId, signal: null };
    bootstrap.attempt += 1;
    bootstrap.source = source;
    bootstrap.startedAt = now();
    bootstrap.finishedAt = null;
    setState(bootstrap, 'checking', { error: null });

    const controller = new AbortController();
    run.signal = controller.signal;
    activeController = controller;
    const startedAtMs = now();

    // Hard per-attempt timeout: an aborted fetch rejects inside safeFetch and
    // surfaces as 'zip-fetch-failed: timeout' / 'shasums-fetch-failed: timeout'.
    // The handle is deliberately kept ref'd while the run is in flight: an
    // active download IS live work and a drain-exited host would otherwise
    // silently kill mid-download runs. The pin risk belongs to ORPHANED
    // timers instead — those are cleared explicitly (settle path + dispose).
    let timeoutHandle = null;
    if (timer) {
      timer(timeoutMs).then(() => {
        if (run.id === runId && running) {
          try { controller.abort(); } catch { /* already aborted */ }
        }
      });
    } else {
      timeoutHandle = rawSetTimeout(() => {
        if (run.id === runId && running) {
          try { controller.abort(); } catch { /* already aborted */ }
        }
      }, timeoutMs);
      activeTimeoutHandle = timeoutHandle;
    }

    (async () => {
      let outcome = null;
      try {
        outcome = await runPipeline(run, startedAtMs);
      } catch (err) {
        outcome = { ok: false, error: 'pipeline-threw: ' + ((err && err.message) || 'unknown') };
      }
      if (run.id !== runId) return; // superseded mid-flight (should not happen)
      running = false;
      activeController = null;
      if (timeoutHandle) {
        try { rawClearTimeout(timeoutHandle); } catch { /* already fired */ }
        if (activeTimeoutHandle === timeoutHandle) activeTimeoutHandle = null;
      }
      bootstrap.finishedAt = now();
      if (outcome && outcome.ok) {
        setState(bootstrap, 'ready', { error: null });
        log('info', 'bootstrap: electron ready at ' + exePath
          + ' (' + (outcome.result.bytes || 0) + ' B zip, '
          + outcome.result.elapsedMs + ' ms, sha256 ' + (outcome.result.sha256 || 'n/a') + ')');
      } else if (outcome && outcome.stale) {
        log('info', 'bootstrap: superseded mid-flight; state left as-is');
      } else {
        bootstrap.error = (outcome && outcome.error) || 'unknown-error';
        setState(bootstrap, 'failed', {});
        log('warn', 'bootstrap: failed — ' + bootstrap.error);
        cleanupWorkDir();
      }
      const currentWaiters = [...waiters];
      waiters.clear();
      for (const waiter of currentWaiters) {
        try { waiter(bootstrap.state); } catch { /* waiter is a diagnostic */ }
      }
    })();

    return { started: true, status: status() };
  }

  /**
   * Promise flavour for the sim and manual retry: resolves when the current
   * or next run finishes. Bounded by MAX_WAITERS so a runaway page cannot
   * accumulate thousands of closures.
   */
  function whenSettled() {
    if (!running) return Promise.resolve(status());
    if (waiters.size >= MAX_WAITERS) return Promise.resolve(status());
    return new Promise((resolve) => waiters.add(() => resolve(status())));
  }

  /**
   * Manual "download now / retry" from the settings page: same single-flight
   * path, tagged 'manual', and it re-enables a 'disabled' state.
   */
  function manualStart() {
    if (bootstrap.state === 'disabled') setState(bootstrap, 'idle', { error: null });
    return maybeStart('manual');
  }

  function dispose() {
    runId += 1; // orphan any pending timers into stale runs
    running = false;
    if (activeTimeoutHandle) {
      try { rawClearTimeout(activeTimeoutHandle); } catch { /* already fired */ }
      activeTimeoutHandle = null;
    }
    // Stop an in-flight download: a disposed controller no longer owns the
    // run, so the fetch should abort instead of burning bandwidth and then
    // landing an exe nobody is waiting for.
    if (activeController) {
      try { activeController.abort(); } catch { /* already aborted */ }
      activeController = null;
    }
    const currentWaiters = [...waiters];
    waiters.clear();
    for (const waiter of currentWaiters) {
      try { waiter(bootstrap.state); } catch { /* ignore */ }
    }
  }

  // Internal, sim-only handles: the state machine fields themselves.
  bootstrap._test = {
    setState,
    cleanupWorkDir,
    exePath,
    workDir,
    artifactUrl,
    shasumsUrl,
    zipMember,
    zipName,
  };

  return {
    status,
    setEnabled,
    maybeStart,
    manualStart,
    whenSettled,
    dispose,
    __test: bootstrap._test,
  };
}

export const __test = { STATES, electronLandingDir, electronExePath, isNonEmptyFile };
