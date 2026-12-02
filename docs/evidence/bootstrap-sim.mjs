// Offline checks for lib/bootstrap.js (0.12.0 electron bootstrap).
// Every byte the state machine touches lives in a mkdtemp scratch dir — the
// real ~/.dsh/electron is never touched here. fetchImpl is a mock registry:
// no network at all. Mock responses are STREAMED (async generator body with a
// real content-length header) because downloadFile() reads the body chunk by
// chunk — the same shape undici gives the real code.
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

import {
  ELECTRON_MIRROR,
  ELECTRON_VERSION,
  createElectronBootstrap,
  electronLandingDir,
} from '../../packages/dsh-notice-helper/lib/bootstrap.js';
import { DEFAULTS, validate } from '../../packages/dsh-notice-helper/lib/config.js';

const LOG_PATH = fileURLToPath(new URL('./bootstrap-sim.log', import.meta.url));
const ROOT = mkdtempSync(join(os.tmpdir(), 'dsh-notice-helper-bootstrap-sim-'));

const results = [];
function check(name, condition, detail) {
  results.push({ name, ok: Boolean(condition), detail });
}

function tempDir(label) {
  const dir = join(ROOT, label);
  mkdirSync(dir, { recursive: true });
  return dir;
}

const ZIP_MAGIC = Buffer.from([0x50, 0x4b, 0x03, 0x04]);
function fakeZipBody(text) {
  return Buffer.concat([ZIP_MAGIC, Buffer.from(text, 'utf8')]);
}
function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function chunkBuffer(buf, size) {
  const chunks = [];
  for (let offset = 0; offset < buf.length; offset += size) {
    chunks.push(buf.subarray(offset, Math.min(offset + size, buf.length)));
  }
  return chunks;
}

/** A streamed mock response: exactly the shape bootstrap.js consumes. */
function streamResponse(buf, status = 200) {
  const chunks = chunkBuffer(buf, 1024);
  let index = 0;
  return {
    status,
    headers: {
      get: (name) => (String(name).toLowerCase() === 'content-length' ? String(buf.length) : null),
    },
    body: (async function* generate() {
      while (index < chunks.length) {
        yield chunks[index];
        index += 1;
      }
    })(),
  };
}

/**
 * Mock network. Routes:
 *   SHASUMS256.txt  -> correct shasums line for the served zip body
 *   electron zip    -> body from bodyMap.zip (or the configured failure)
 * Failures are configured as error-message strings ('ECONNRESET', 'timeout').
 */
function makeFetchMock({ shasums = true, zip = true, zipBody = 'fake-electron-payload' } = {}) {
  const bodyMap = { zip: zipBody };
  const shasumsText = () =>
    `${sha256(fakeZipBody(bodyMap.zip))}  electron-v${ELECTRON_VERSION}-win32-x64.zip\n`;
  const calls = { shasums: 0, zip: 0 };
  const impl = async (url) => {
    if (String(url).endsWith('SHASUMS256.txt')) {
      calls.shasums += 1;
      if (shasums !== true) throw new Error(String(shasums));
      return streamResponse(Buffer.from(shasumsText(), 'utf8'));
    }
    if (String(url).endsWith('.zip')) {
      calls.zip += 1;
      if (zip !== true) throw new Error(String(zip));
      return streamResponse(fakeZipBody(bodyMap.zip));
    }
    throw new Error('unrouted: ' + String(url));
  };
  return { impl, calls, bodyMap, shasumsText };
}

function makeExtractMock(dirTaken) {
  return async (zipPath, destDir) => {
    mkdirSync(destDir, { recursive: true });
    // The real electron win32-x64 zip is FLAT (verified against the actual
    // npmmirror artifact: 75 members, electron.exe at root).
    const member = join(destDir, 'electron.exe');
    mkdirSync(dirname(member), { recursive: true });
    writeFileSync(member, Buffer.from('fake-exe-bytes'));
    if (dirTaken) dirTaken.push({ zipPath, destDir, member });
    return { ok: true };
  };
}

const FLAKY_EXTRACT_ERROR = 'tar-exit-1';
function isNonEmptyFileFs(filePath) {
  try {
    const s = statSync(filePath);
    return s.isFile() && s.size > 0;
  } catch {
    return false;
  }
}

// ============================================================================
// 1. happy path: idle -> downloading -> verifying -> extracting -> ready
// ============================================================================
{
  const dir = tempDir('happy');
  const net = makeFetchMock();
  const bootstrap = createElectronBootstrap({
    log: () => {},
    landingDir: dir,
    fetchImpl: net.impl,
    extractImpl: makeExtractMock(),
  });
  check('1 happy: starts idle', bootstrap.status().state === 'idle', JSON.stringify(bootstrap.status()));
  const started = bootstrap.maybeStart('auto');
  check('1 happy: maybeStart reports started with attempt 1', started.started === true && started.status.attempt === 1, JSON.stringify(started));
  check('1 happy: state is checking/downloading right after start', ['checking', 'downloading'].includes(bootstrap.status().state), bootstrap.status().state);
  const settled = await bootstrap.whenSettled();
  check('1 happy: settles ready', settled.state === 'ready', JSON.stringify(settled));
  check('1 happy: lastResult carries url/bytes/sha256/elapsed', Boolean(settled.lastResult)
    && settled.lastResult.url === `${ELECTRON_MIRROR}v${ELECTRON_VERSION}/electron-v${ELECTRON_VERSION}-win32-x64.zip`
    && settled.lastResult.bytes > 0
    && settled.lastResult.sha256 === sha256(fakeZipBody(net.bodyMap.zip))
    && typeof settled.lastResult.elapsedMs === 'number', JSON.stringify(settled.lastResult));
  const exe = join(dir, 'electron.exe');
  check('1 happy: exe landed in the scratch landing dir, non-empty', isNonEmptyFileFs(exe), `exists=${existsSync(exe)}`);
  check('1 happy: work dir cleaned up (zip + dist not kept)', existsSync(join(dir, '.bootstrap-tmp')) === false, join(dir, '.bootstrap-tmp'));
  check('1 happy: attempt stays 1 after success', bootstrap.status().attempt === 1, String(bootstrap.status().attempt));
}

// ============================================================================
// 2. reuse: exe already present -> ready without any network call
// ============================================================================
{
  const dir = tempDir('reuse');
  writeFileSync(join(dir, 'electron.exe'), Buffer.from('already here'));
  const net = makeFetchMock();
  const bootstrap = createElectronBootstrap({
    log: () => {},
    landingDir: dir,
    fetchImpl: net.impl,
    extractImpl: makeExtractMock(),
  });
  const started = bootstrap.maybeStart('auto');
  check('2 reuse: not started', started.started === false, JSON.stringify(started));
  check('2 reuse: reason already-present', started.reason === 'already-present', String(started.reason));
  check('2 reuse: state ready', bootstrap.status().state === 'ready', bootstrap.status().state);
  check('2 reuse: no network call at all', net.calls.shasums === 0 && net.calls.zip === 0, JSON.stringify(net.calls));
}

// ============================================================================
// 3. single flight: two maybeStart calls while running -> one download
// ============================================================================
{
  const dir = tempDir('single-flight');
  const net = makeFetchMock();
  let releaseExtract;
  const gate = new Promise((resolve) => { releaseExtract = resolve; });
  let extractCalls = 0;
  const bootstrap = createElectronBootstrap({
    log: () => {},
    landingDir: dir,
    fetchImpl: net.impl,
    extractImpl: async (zipPath, destDir) => {
      extractCalls += 1;
      await gate;
      return makeExtractMock()(zipPath, destDir);
    },
  });
  const first = bootstrap.maybeStart('auto');
  const second = bootstrap.maybeStart('auto');
  check('3 single-flight: first starts', first.started === true, JSON.stringify(first));
  check('3 single-flight: second refused already-running', second.started === false && second.reason === 'already-running', JSON.stringify(second));
  releaseExtract();
  await bootstrap.whenSettled();
  check('3 single-flight: exactly one extraction ran', extractCalls === 1, String(extractCalls));
  check('3 single-flight: one zip download only', net.calls.zip === 1, JSON.stringify(net.calls));
}

// ============================================================================
// 4. shasums failure -> failed state, nothing lands, retry-then-success
// ============================================================================
{
  const dir = tempDir('shasums-fail');
  // ONE controller across the failure and the manual retry: attempt is a
  // cumulative counter on the controller, exactly like production.
  let shasumsHealthy = false;
  const flaky = makeFetchMock({ shasums: 'ECONNRESET' });
  const healed = makeFetchMock();
  const net = {
    calls: { shasums: 0, zip: 0 },
    impl: async (url, init) => {
      if (String(url).endsWith('SHASUMS256.txt')) {
        net.calls.shasums += 1;
        if (!shasumsHealthy) throw new Error('ECONNRESET');
        return healed.impl(url, init);
      }
      net.calls.zip += 1;
      return healed.impl(url, init);
    },
  };
  const bootstrap = createElectronBootstrap({
    log: () => {},
    landingDir: dir,
    fetchImpl: net.impl,
    extractImpl: makeExtractMock(),
    retryDelayMs: 0,
  });
  bootstrap.maybeStart('auto');
  const settled = await bootstrap.whenSettled();
  check('4 shasums: settles failed', settled.state === 'failed', JSON.stringify(settled));
  check('4 shasums: error mentions shasums-fetch-failed', typeof settled.error === 'string' && settled.error.startsWith('shasums-fetch-failed'), String(settled.error));
  check('4 shasums: exe never landed', existsSync(join(dir, 'electron.exe')) === false, join(dir, 'electron.exe'));
  check('4 shasums: work dir cleaned', existsSync(join(dir, '.bootstrap-tmp')) === false, 'workdir');
  // retry loop did its MAX_RETRIES extra passes before giving up
  check('4 shasums: retried (1 + MAX_RETRIES) fetches per stage', net.calls.shasums === 1 + 2, String(net.calls.shasums));
  check('4 shasums: failure attempt is 1', settled.attempt === 1, String(settled.attempt));

  // heal the network and retry on the SAME controller
  shasumsHealthy = true;
  const retry = bootstrap.maybeStart('manual');
  check('4 shasums: retry can start after failure', retry.started === true, JSON.stringify(retry));
  const settled2 = await bootstrap.whenSettled();
  check('4 shasums: retry succeeds to ready', settled2.state === 'ready', JSON.stringify(settled2));
  check('4 shasums: attempt counter survived the failure (2 total)', settled2.attempt === 2, String(settled2.attempt));
}

// ============================================================================
// 5. checksum mismatch -> verify-failed, corrupt zip never lands
// ============================================================================
{
  const dir = tempDir('sha-mismatch');
  // correct shasums line, but a DIFFERENT zip body actually served
  const shasumsText = `${sha256(fakeZipBody('the-real-zip'))}  electron-v${ELECTRON_VERSION}-win32-x64.zip\n`;
  const tampered = async (url) => {
    if (String(url).endsWith('SHASUMS256.txt')) {
      return streamResponse(Buffer.from(shasumsText, 'utf8'));
    }
    return streamResponse(fakeZipBody('TAMPERED-PAYLOAD'));
  };
  const bootstrap = createElectronBootstrap({
    log: () => {},
    landingDir: dir,
    fetchImpl: tampered,
    extractImpl: makeExtractMock(),
  });
  bootstrap.maybeStart('auto');
  const settled = await bootstrap.whenSettled();
  check('5 sha: settles failed', settled.state === 'failed', JSON.stringify(settled));
  check('5 sha: error is verify-failed sha-mismatch', typeof settled.error === 'string' && settled.error.startsWith('verify-failed: sha-mismatch'), String(settled.error));
  check('5 sha: tampered bytes never landed as electron.exe', existsSync(join(dir, 'electron.exe')) === false, join(dir, 'electron.exe'));
}

// ============================================================================
// 6. extract failure -> failed, work dir cleaned
// ============================================================================
{
  const dir = tempDir('extract-fail');
  const net = makeFetchMock();
  const bootstrap = createElectronBootstrap({
    log: () => {},
    landingDir: dir,
    fetchImpl: net.impl,
    extractImpl: async () => ({ ok: false, error: FLAKY_EXTRACT_ERROR }),
  });
  bootstrap.maybeStart('auto');
  const settled = await bootstrap.whenSettled();
  check('6 extract: settles failed', settled.state === 'failed', JSON.stringify(settled));
  check('6 extract: error wraps extract-failed', typeof settled.error === 'string' && settled.error.startsWith('extract-failed: ' + FLAKY_EXTRACT_ERROR), String(settled.error));
  check('6 extract: nothing landed', existsSync(join(dir, 'electron.exe')) === false, join(dir, 'electron.exe'));
  check('6 extract: work dir cleaned', existsSync(join(dir, '.bootstrap-tmp')) === false, 'workdir');
}

// ============================================================================
// 7. switch off -> disabled; manual button bypasses it
// ============================================================================
{
  const dir = tempDir('switch');
  const net = makeFetchMock();
  const bootstrap = createElectronBootstrap({
    log: () => {},
    landingDir: dir,
    fetchImpl: net.impl,
    extractImpl: makeExtractMock(),
  });
  bootstrap.setEnabled(false);
  check('7 switch: state disabled', bootstrap.status().state === 'disabled', bootstrap.status().state);
  const blocked = bootstrap.maybeStart('auto');
  check('7 switch: auto trigger refused', blocked.started === false && blocked.reason === 'disabled', JSON.stringify(blocked));
  check('7 switch: no network while disabled', net.calls.zip === 0 && net.calls.shasums === 0, JSON.stringify(net.calls));
  const manual = bootstrap.manualStart();
  check('7 switch: manual bypasses disabled', manual.started === true, JSON.stringify(manual));
  const settled = await bootstrap.whenSettled();
  check('7 switch: manual run succeeds', settled.state === 'ready', JSON.stringify(settled));
}

// ============================================================================
// 8. config plumbing: default on, validate/normalize tolerate the field
// ============================================================================
{
  check('8 config: DEFAULTS.card.bootstrapDownload is true', DEFAULTS.card.bootstrapDownload === true, JSON.stringify(DEFAULTS.card));
  const on = validate({ card: { bootstrapDownload: true } });
  const off = validate({ card: { bootstrapDownload: false } });
  const bad = validate({ card: { bootstrapDownload: 'yes' } });
  check('8 config: validate accepts boolean on/off', on.ok === true && off.ok === true, `${JSON.stringify(on)} / ${JSON.stringify(off)}`);
  check('8 config: validate rejects non-boolean', bad.ok === false, JSON.stringify(bad));
  check('8 config: changed includes card.bootstrapDownload', on.changed.includes('card.bootstrapDownload'), JSON.stringify(on.changed));
  check('8 config: bootstrapRetry flag accepted, not persisted, not in changed', (() => {
    const r = validate({ bootstrapRetry: true });
    return r.ok === true && !Object.keys(r.patch).includes('bootstrapRetry') && r.changed.length === 0;
  })(), JSON.stringify(validate({ bootstrapRetry: true })));
  check('8 config: unknown top-level field still rejected', validate({ bogus: 1 }).ok === false, JSON.stringify(validate({ bogus: 1 })));
}

// ============================================================================
// 9. path helpers: landing dir matches card.js candidate #2 exactly
// ============================================================================
{
  const fakeHome = tempDir('home-fake');
  const homedirImpl = () => fakeHome;
  const dir = electronLandingDir(process.env, homedirImpl);
  check('9 paths: landing dir is <home>\\.dsh\\electron', dir === join(fakeHome, '.dsh', 'electron'), dir);
  // DSH_HOME must NOT redirect the landing dir (card.js cannot see it either).
  const dirWithEnv = electronLandingDir({ DSH_HOME: tempDir('dsh-home-decoy') }, homedirImpl);
  check('9 paths: DSH_HOME does not move the landing dir', dirWithEnv === join(fakeHome, '.dsh', 'electron'), dirWithEnv);
}

// ============================================================================
// 10. progress: downloading state exposes progressPct, non-downloading hides it
// ============================================================================
{
  const dir = tempDir('progress');
  // A slow (2 ticks x 25 ms) streamed zip body: without real time passing,
  // the whole run finishes inside microtasks and no poller can ever observe
  // the downloading window.
  const bigBody = Buffer.concat([ZIP_MAGIC, Buffer.from('x'.repeat(4096), 'utf8')]);
  const shasumsText = `${sha256(bigBody)}  electron-v${ELECTRON_VERSION}-win32-x64.zip\n`;
  const slowNet = async (url) => {
    if (String(url).endsWith('SHASUMS256.txt')) {
      return streamResponse(Buffer.from(shasumsText, 'utf8'));
    }
    const chunks = chunkBuffer(bigBody, 2048);
    let index = 0;
    return {
      status: 200,
      headers: { get: (name) => (String(name).toLowerCase() === 'content-length' ? String(bigBody.length) : null) },
      body: (async function* generate() {
        while (index < chunks.length) {
          await new Promise((resolve) => setTimeout(resolve, 25));
          yield chunks[index];
          index += 1;
        }
      })(),
    };
  };
  let seenDownloadingPct = null;
  const pctDuringExtract = [];
  const bootstrap = createElectronBootstrap({
    log: () => {},
    landingDir: dir,
    fetchImpl: slowNet,
    extractImpl: async (zipPath, destDir) => {
      // by the time extraction runs, the download phase has ended
      pctDuringExtract.push({ state: bootstrap.status().state, pct: bootstrap.status().progressPct });
      return makeExtractMock()(zipPath, destDir);
    },
  });
  bootstrap.maybeStart('auto');
  const pollTimer = setInterval(() => {
    const snap = bootstrap.status();
    if (snap.state === 'downloading' && seenDownloadingPct === null) seenDownloadingPct = snap.progressPct;
  }, 5);
  const settled = await bootstrap.whenSettled();
  clearInterval(pollTimer);
  check('10 progress: downloading state had a numeric pct', typeof seenDownloadingPct === 'number' && seenDownloadingPct >= 0 && seenDownloadingPct < 100, String(seenDownloadingPct));
  check('10 progress: after download the pct resets to null', pctDuringExtract.every((s) => s.pct === null), JSON.stringify(pctDuringExtract));
  check('10 progress: final state ready with pct null', settled.state === 'ready' && settled.progressPct === null, JSON.stringify({ state: settled.state, pct: settled.progressPct }));
}

// ============================================================================
// 11. zero-byte existing exe is NOT reused (leftover file)
// ============================================================================
{
  const dir = tempDir('zero-byte');
  writeFileSync(join(dir, 'electron.exe'), Buffer.alloc(0));
  const net = makeFetchMock();
  const bootstrap = createElectronBootstrap({
    log: () => {},
    landingDir: dir,
    fetchImpl: net.impl,
    extractImpl: makeExtractMock(),
  });
  const started = bootstrap.maybeStart('auto');
  check('11 zero-byte: download IS started (0-byte exe unusable)', started.started === true, JSON.stringify(started));
  const settled = await bootstrap.whenSettled();
  check('11 zero-byte: settles ready', settled.state === 'ready', JSON.stringify(settled));
  check('11 zero-byte: real bytes replaced the stub', statSync(join(dir, 'electron.exe')).size > 0, String(statSync(join(dir, 'electron.exe')).size));
}

// ============================================================================
// 12. dispose mid-flight orphans the run (stale result cannot overwrite state)
// ============================================================================
{
  const dir = tempDir('dispose');
  const net = makeFetchMock();
  let releaseExtract;
  const gate = new Promise((resolve) => { releaseExtract = resolve; });
  const bootstrap = createElectronBootstrap({
    log: () => {},
    landingDir: dir,
    fetchImpl: net.impl,
    extractImpl: async (zipPath, destDir) => { await gate; return makeExtractMock()(zipPath, destDir); },
  });
  bootstrap.maybeStart('auto');
  bootstrap.dispose();
  releaseExtract();
  // give the orphaned pipeline a tick to settle; the status must stay intact
  await new Promise((resolve) => setTimeout(resolve, 30));
  const snap = bootstrap.status();
  check('12 dispose: disposed snapshot is terminal or idle, never mid-flight lying', ['idle', 'ready', 'failed'].includes(snap.state) || snap.running === false, JSON.stringify(snap));
  // and a disposed controller can still be re-armed by a fresh manual start
  const again = bootstrap.manualStart();
  check('12 dispose: manual restart works after dispose', again.started === true, JSON.stringify(again));
  const settled2 = await bootstrap.whenSettled();
  check('12 dispose: restart lands ready', settled2.state === 'ready', JSON.stringify(settled2));
}

// ============================================================================
// 13. stale-run guard: a retry racing a finished run cannot double-land
// ============================================================================
{
  const dir = tempDir('stale');
  const net = makeFetchMock();
  const bootstrap = createElectronBootstrap({
    log: () => {},
    landingDir: dir,
    fetchImpl: net.impl,
    extractImpl: makeExtractMock(),
  });
  bootstrap.maybeStart('auto');
  const settled = await bootstrap.whenSettled();
  check('13 stale: first run ready', settled.state === 'ready', JSON.stringify(settled));
  const again = bootstrap.maybeStart('auto');
  check('13 stale: second trigger after success is already-present, not a re-download', again.started === false && again.reason === 'already-present', JSON.stringify(again));
  check('13 stale: no extra zip fetch', net.calls.zip === 1, String(net.calls.zip));
}

// ============================================================================
// 14. timeout: a hanging fetch aborts into 'timeout' diagnostics, run fails
// ============================================================================
{
  const dir = tempDir('timeout');
  const bootstrap = createElectronBootstrap({
    log: () => {},
    landingDir: dir,
    timeoutMs: 60,
    retryDelayMs: 0,
    fetchImpl: (url, init) => new Promise((resolve, reject) => {
      const onAbort = () => {
        const err = new Error('The operation was aborted');
        err.name = 'AbortError';
        reject(err);
      };
      if (init && init.signal) {
        if (init.signal.aborted) return onAbort();
        init.signal.addEventListener('abort', onAbort, { once: true });
      }
      // never resolves on its own — simulates a black-holed connection
    }),
    extractImpl: makeExtractMock(),
  });
  bootstrap.maybeStart('auto');
  const settled = await bootstrap.whenSettled();
  check('14 timeout: settles failed', settled.state === 'failed', JSON.stringify(settled));
  check('14 timeout: error reports shasums-fetch-failed: timeout', settled.error === 'shasums-fetch-failed: timeout', String(settled.error));
  check('14 timeout: nothing landed', existsSync(join(dir, 'electron.exe')) === false, join(dir, 'electron.exe'));
}

// --- report -----------------------------------------------------------------
const failed = results.filter((entry) => !entry.ok);
const lines = results.map((entry) => `${entry.ok ? 'PASS' : 'FAIL'}  ${entry.name}  [${entry.detail}]`);
const summary = `${results.length - failed.length}/${results.length} checks passed`;
for (const line of lines) console.log(line);
console.log(`\n${summary}`);
writeFileSync(LOG_PATH, [...lines, '', summary, ''].join('\n'), 'utf8');
console.log(`log: ${LOG_PATH}`);

try {
  rmSync(ROOT, { recursive: true, force: true });
} catch {
  // best effort
}

process.exit(failed.length === 0 ? 0 : 1);
