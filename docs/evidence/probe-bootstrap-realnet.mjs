// 0.12.0 electron bootstrap — REAL network probe (npmmirror).
// Downloads the genuine electron-v43.3.0-win32-x64.zip through the REAL
// pipeline (global fetch -> SHASUMS256.txt -> zip -> tar.exe extract ->
// sha256 verify -> renameSync) into a scratch dir under .tmp/.
// The real ~/.dsh/electron/electron.exe is NEVER touched: landingDir is
// redirected to a private scratch dir.
import { mkdtempSync, rmSync, statSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const here = fileURLToPath(new URL('.', import.meta.url));
const mod = await import(new URL('../../packages/dsh-notice-helper/lib/bootstrap.js', import.meta.url).href);

const landing = mkdtempSync(join(here, '..', '..', '.tmp', 'bootstrap-realnet-'));
console.log(`[probe] landing (scratch): ${landing}`);
console.log(`[probe] real ~/.dsh/electron untouched by construction`);

const bs = mod.createElectronBootstrap({ log: (l) => console.log(l), landingDir: landing });
const started = bs.maybeStart('manual');
console.log(`[probe] maybeStart: ${JSON.stringify(started)}`);
if (!started.started) {
  console.log(`[probe] not started: ${JSON.stringify(started)}`);
  process.exit(2);
}
const settled = await bs.whenSettled();
const status = bs.status();
console.log(`[probe] settled: ${JSON.stringify(settled)}`);
console.log(`[probe] status: ${JSON.stringify(status)}`);
const exe = join(landing, 'electron.exe');
const st = existsSync(exe) ? statSync(exe) : null;
console.log(`[probe] exe: ${exe}`);
console.log(`[probe] exe bytes: ${st ? st.size : 'MISSING'}`);
const lr = status.lastResult;
if (lr) {
  console.log(`[probe] URL: ${lr.url}`);
  console.log(`[probe] shasums URL: ${lr.shasumsUrl}`);
  console.log(`[probe] zip bytes: ${lr.bytes}`);
  console.log(`[probe] exe bytes: ${lr.exeBytes}`);
  console.log(`[probe] zip sha256: ${lr.sha256}`);
  console.log(`[probe] elapsed: ${lr.elapsedMs}ms`);
  console.log(`[probe] version: ${lr.version}  mirror: ${lr.mirror}`);
}
// cleanup: the scratch holds ~250MB (zip + dist) — record numbers, then wipe.
console.log(`[probe] final state: ${status.state}`);
bs.dispose();
rmSync(landing, { recursive: true, force: true });
console.log(`[probe] scratch wiped`);
process.exit(status.state === 'ready' ? 0 : 1);
