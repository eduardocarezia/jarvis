// Autonomous Jarvis Self-Improvement Pipeline:
//   Phase 1 (checkpoint): safe git checkpoint (new self-improve/* branch if clean; lightweight tag if dirty — NEVER git reset --hard).
//   Phase 2 (swarm): headless `agy --output-format stream-json --dangerously-skip-permissions` implementing the requested change.
//   Phase 3 (testing): mandatory independent gate (sidecar npm test + build, cargo test rnnoise-ffi + src-tauri, jarvis-voice tests, MCP tests)
//                      with up to 1 auto-repair cycle in the same Antigravity conversation before aborting untouched.
//   Phase 4 (building): disk space check (>= 500 MB), signed `TAURI_BUNDLES=app ./build.sh`, strict `codesign` + `Jarvis Self-Signed` check,
//                       auditable git commit (on self-improve/* branch), and atomic `pending-update-report.json` manifest write.
//   Phase 5 (applying / awaiting_restart): either launches detached `scripts/self-update-apply.sh` immediately (autoRestart=true)
//                                          or waits for explicit user confirmation (`applyPendingUpdate()`).
// On next boot, `consumePendingUpdateReport()` atomically reads & deletes the manifest, cleans up `.app.prev` on healthy boot,
// and returns the PT-BR / EN spoken announcement.
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { agyError, resolveAgy } from './antigravity.mjs';
import { DATA_DIR } from './datadir.mjs';

export const DEFAULT_JARVIS_REPO = '/Users/eduardocarezia/Applications/Apps/jarvis-antigravity';
export const PENDING_UPDATE_FILE = 'pending-update-report.json';
export const EXPECTED_CERT_AUTHORITY = 'Jarvis Self-Signed';
export const EXPECTED_CERT_SHA1 = '936660E63DEBE69BCF07DA3E2B20966D02B1165C';
export const MIN_FREE_DISK_MB = 500;

const STRIP_ENV_RE = /^(?:ANTIGRAVITY_|AGY_|JETSKI_)/i;
const OUTPUT_TAIL_CHARS = 6_000;
const KILL_GRACE_MS = 1_500;
const ACTIVE_STATES = new Set(['checkpoint', 'swarm', 'testing', 'building', 'applying']);

const nowIso = () => new Date().toISOString();

const dirExists = (p) => {
  try { return fs.statSync(p).isDirectory(); } catch { return false; }
};

const isPtLang = (lang) => String(lang || 'pt-BR').toLowerCase().startsWith('pt');

function slugify(text, maxLen = 32) {
  const s = String(text ?? '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, maxLen)
    .replace(/-+$/, '');
  return s || 'update';
}

function timestampSlug(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return [
    date.getFullYear(),
    pad(date.getMonth() + 1),
    pad(date.getDate()),
    '-',
    pad(date.getHours()),
    pad(date.getMinutes()),
    pad(date.getSeconds()),
  ].join('');
}

function cleanSummary(text, fallback = '') {
  const cleaned = String(text ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^["'`]+|["'`]+$/g, '')
    .replace(/[.!?\s]+$/, '')
    .slice(0, 220)
    .trim();
  return cleaned || fallback;
}

/** Extracts `SUMMARY_PT:` and `SUMMARY_EN:` lines from Antigravity's final response. */
export function parseSummaryLines(text, fallbackRequest = '') {
  const raw = String(text ?? '');
  let pt = '';
  let en = '';
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim().replace(/^[-*•>\s]+/, '').replace(/^\*{1,2}|\*{1,2}$/g, '').trim();
    const mPt = /^SUMMARY_PT\s*:\s*(.+)$/i.exec(trimmed);
    if (mPt) {
      pt = cleanSummary(mPt[1].replace(/^\*{1,2}|\*{1,2}$/g, ''));
      continue;
    }
    const mEn = /^SUMMARY_EN\s*:\s*(.+)$/i.exec(trimmed);
    if (mEn) {
      en = cleanSummary(mEn[1].replace(/^\*{1,2}|\*{1,2}$/g, ''));
    }
  }
  const fb = cleanSummary(fallbackRequest, 'melhoria solicitada');
  const summaryPt = pt || en || fb;
  const summaryEn = en || pt || cleanSummary(fallbackRequest, 'requested improvement');
  return { summaryPt, summaryEn };
}

function findNvmNodeBin(home) {
  if (!home) return '';
  const preferred = path.join(home, '.nvm', 'versions', 'node', 'v24.13.0', 'bin');
  if (dirExists(preferred)) return preferred;
  const nvmRoot = path.join(home, '.nvm', 'versions', 'node');
  if (!dirExists(nvmRoot)) return '';
  try {
    const versions = fs.readdirSync(nvmRoot)
      .filter((v) => /^v(24|23|22)\./.test(v))
      .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
    for (const v of versions) {
      const bin = path.join(nvmRoot, v, 'bin');
      if (dirExists(bin)) return bin;
    }
  } catch {}
  return '';
}

/** Clean child env: strips parent `ANTIGRAVITY_*`/`AGY_*`/`JETSKI_*` vars and adds Node 24, Cargo, and Homebrew bin dirs. */
export function buildCleanEnv(env = process.env, extraDirs = []) {
  const out = {};
  for (const [k, v] of Object.entries(env ?? {})) {
    if (v === undefined || STRIP_ENV_RE.test(k)) continue;
    out[k] = v;
  }
  if (process.platform !== 'win32') {
    const home = 'HOME' in out ? out.HOME : os.homedir();
    const existing = String(out.PATH ?? '').split(path.delimiter).filter(Boolean);
    const front = [
      ...extraDirs,
      findNvmNodeBin(home),
      home ? path.join(home, '.cargo', 'bin') : '',
    ].filter((d) => d && dirExists(d));
    const back = [
      home ? path.join(home, '.local', 'bin') : '',
      '/opt/homebrew/bin',
      '/usr/local/bin',
      '/usr/bin',
      '/bin',
      '/usr/sbin',
      '/sbin',
    ].filter((d) => d && dirExists(d));
    const merged = [];
    for (const d of [...front, ...existing, ...back]) {
      if (d && !merged.includes(d)) merged.push(d);
    }
    if (merged.length) out.PATH = merged.join(path.delimiter);
  }
  return out;
}

function writeJsonAtomicSync(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${process.pid}.${randomBytes(3).toString('hex')}.tmp`;
  const fd = fs.openSync(tmp, 'w', 0o600);
  try {
    fs.writeFileSync(fd, JSON.stringify(data, null, 2), 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, filePath);
}

function killChildTree(child, graceMs = KILL_GRACE_MS) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const send = (sig) => {
    if (process.platform !== 'win32' && child.pid > 1) {
      try { process.kill(-child.pid, sig); return; } catch {}
    }
    try { child.kill(sig); } catch {}
  };
  send('SIGTERM');
  const timer = setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) send('SIGKILL');
  }, graceMs);
  timer.unref?.();
  child.once('close', () => clearTimeout(timer));
}

function createDefaultRunCmd(activeChildren) {
  return ({ cmd, args = [], cwd, env, signal, timeoutMs = 0 }) => new Promise((resolve) => {
    if (signal?.aborted) {
      return resolve({ ok: false, code: null, signal: 'ABORT', stdout: '', stderr: 'aborted' });
    }
    let child;
    try {
      child = spawn(cmd, args, {
        cwd,
        env,
        detached: process.platform !== 'win32',
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (err) {
      return resolve({ ok: false, code: null, signal: null, stdout: '', stderr: String(err?.message || err) });
    }

    activeChildren.add(child);
    let stdout = '';
    let stderr = '';
    let settled = false;
    let timeoutTimer = null;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      activeChildren.delete(child);
      if (timeoutTimer) clearTimeout(timeoutTimer);
      signal?.removeEventListener?.('abort', onAbort);
      resolve(result);
    };

    const onAbort = () => killChildTree(child);
    signal?.addEventListener?.('abort', onAbort, { once: true });

    if (timeoutMs > 0) {
      timeoutTimer = setTimeout(() => {
        stderr = `${stderr}\nCommand timed out after ${timeoutMs}ms`.slice(-OUTPUT_TAIL_CHARS);
        killChildTree(child);
      }, timeoutMs);
      timeoutTimer.unref?.();
    }

    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (d) => { stdout = (stdout + d).slice(-64_000); });
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (d) => { stderr = (stderr + d).slice(-64_000); });

    child.on('error', (err) => {
      finish({ ok: false, code: null, signal: null, stdout, stderr: String(err?.message || err) });
    });
    child.on('close', (code, sig) => {
      finish({ ok: code === 0 && !signal?.aborted, code, signal: sig, stdout, stderr });
    });
  });
}

function ndjson(onMessage) {
  let buf = '';
  const parseLine = (raw) => {
    const line = raw.trim();
    if (!line) return;
    let parsed;
    try { parsed = JSON.parse(line); } catch { return; }
    onMessage(parsed);
  };
  const push = (chunk) => {
    buf += chunk;
    for (let i; (i = buf.indexOf('\n')) >= 0;) {
      parseLine(buf.slice(0, i));
      buf = buf.slice(i + 1);
    }
  };
  push.flush = () => { if (buf) { parseLine(buf); buf = ''; } };
  return push;
}

function createDefaultRunAgySwarm(activeChildren, { agyOverride } = {}) {
  return ({ prompt, cwd, conversationId, env, model, signal, onUpdate }) => new Promise((resolve) => {
    if (signal?.aborted) {
      return resolve({ ok: false, text: '', conversationId: conversationId ?? null, error: 'cancelled', stderr: '' });
    }
    const baseEnv = buildCleanEnv(env ?? process.env);
    const { bin, args: pre = [] } = agyOverride ?? resolveAgy(baseEnv);
    const childEnv = buildCleanEnv(env ?? process.env, [path.isAbsolute(bin) ? path.dirname(bin) : '']);
    const args = [...pre, '--output-format', 'stream-json', '--dangerously-skip-permissions'];
    if (model) args.push('--model', String(model));
    if (conversationId) args.push('--conversation', String(conversationId));

    let child;
    try {
      child = spawn(bin, args, {
        cwd,
        env: childEnv,
        detached: process.platform !== 'win32',
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (err) {
      return resolve({ ok: false, text: '', conversationId: conversationId ?? null, error: agyError(String(err?.message || err), model), stderr: '' });
    }

    activeChildren.add(child);
    let convId = conversationId ?? null;
    const stepTexts = new Map();
    let resultEvent = null;
    let stderr = '';
    let lastError = '';
    let settled = false;

    const noteConv = (id) => {
      if (typeof id === 'string' && id) convId = id;
    };

    const parseOut = ndjson((e) => {
      if (!e || typeof e !== 'object') return;
      if (e.event === 'init') {
        noteConv(e.conversation_id);
        return;
      }
      if (e.event === 'step_update') {
        const su = e.step_update ?? {};
        noteConv(su.conversation_id);
        if (su.step_type === 'agent_response') {
          const idx = typeof su.step_index === 'number' ? su.step_index : 0;
          if (typeof su.text_delta === 'string' && su.text_delta.length > 0) {
            stepTexts.set(idx, (stepTexts.get(idx) ?? '') + su.text_delta);
          }
          if (su.state === 'ERROR') {
            const err = su.error?.message ?? (typeof su.error === 'string' ? su.error : '');
            if (err) lastError = String(err);
          }
        }
        if (typeof su.focus === 'string' && su.focus.trim()) {
          try { onUpdate?.(su.focus.trim()); } catch {}
        }
        return;
      }
      if (e.event === 'result') {
        const r = e.result ?? {};
        noteConv(r.conversation_id);
        resultEvent = r;
        if (r.status === 'ERROR' || r.finished_reason === 'error' || r.error) {
          lastError = String(r.error || lastError || 'Antigravity returned an error');
        }
        return;
      }
      if (e.event === 'error' || e.type === 'error') {
        const msg = String(e.error?.message ?? e.error ?? e.message ?? '');
        if (msg) lastError = msg;
      }
    });

    const finish = (out) => {
      if (settled) return;
      settled = true;
      activeChildren.delete(child);
      signal?.removeEventListener?.('abort', onAbort);
      resolve(out);
    };

    const onAbort = () => killChildTree(child);
    signal?.addEventListener?.('abort', onAbort, { once: true });

    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', parseOut);
    child.stdout?.on('end', () => parseOut.flush());
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (d) => { stderr = (stderr + d).slice(-OUTPUT_TAIL_CHARS); });

    child.on('error', (err) => {
      const msg = err?.code === 'ENOENT' ? 'Antigravity CLI (agy) not found.' : String(err?.message || err);
      finish({ ok: false, text: '', conversationId: convId, error: agyError(msg, model), stderr });
    });

    child.on('close', (code) => {
      parseOut.flush();
      let finalText = '';
      for (const [, chunk] of [...stepTexts.entries()].sort((a, b) => b[0] - a[0])) {
        if (chunk.trim()) { finalText = chunk.trim(); break; }
      }
      if (!finalText && typeof resultEvent?.response === 'string' && resultEvent.response.trim()) {
        finalText = resultEvent.response.trim();
      }
      if (signal?.aborted) {
        return finish({ ok: false, text: finalText, conversationId: convId, error: 'cancelled', stderr });
      }
      const failed = code !== 0 || resultEvent?.status === 'ERROR' || resultEvent?.finished_reason === 'error' || Boolean(resultEvent?.error);
      if (failed) {
        return finish({
          ok: false,
          text: finalText,
          conversationId: convId,
          error: agyError(lastError || stderr || `exit ${code}`, model),
          stderr,
        });
      }
      finish({ ok: true, text: finalText, conversationId: convId, error: null, stderr });
    });

    child.stdin?.on('error', () => {});
    child.stdin?.end(prompt);
  });
}

async function defaultCheckDiskFreeMb(runCmd, targetPath, env, signal) {
  const res = await runCmd({ cmd: 'df', args: ['-m', targetPath], cwd: targetPath, env, signal });
  if (!res.ok) return null;
  const lines = String(res.stdout ?? '').trim().split(/\r?\n/);
  if (lines.length < 2) return null;
  const cols = lines[lines.length - 1].trim().split(/\s+/);
  const avail = Number(cols[3]);
  return Number.isFinite(avail) ? avail : null;
}

function defaultSpawnDetachedUpdater({ scriptPath, args = [], env }) {
  const child = spawn(scriptPath, args, {
    detached: true,
    stdio: 'ignore',
    env,
    windowsHide: true,
  });
  child.unref();
  return { pid: child.pid ?? null };
}

function parseFilesChanged(porcelainOut, diffOut) {
  const files = new Set();
  for (const raw of String(porcelainOut ?? '').split(/\r?\n/)) {
    if (!raw.trim()) continue;
    let entry = raw.length >= 4 && raw[2] === ' ' ? raw.slice(3).trim() : raw.trim().replace(/^\S+\s+/, '');
    if (entry.includes(' -> ')) entry = entry.split(' -> ').pop().trim();
    entry = entry.replace(/^"|"$/g, '');
    if (entry) files.add(entry);
  }
  for (const raw of String(diffOut ?? '').split(/\r?\n/)) {
    const f = raw.trim();
    if (f) files.add(f);
  }
  return [...files].sort();
}

function resolveVoiceBinary(repoDir) {
  const arch = process.arch === 'arm64' ? 'aarch64' : 'x86_64';
  const tauriDir = path.join(repoDir, 'showcase', 'tauri', 'src-tauri');
  const candidates = [
    path.join(tauriDir, 'binaries', `jarvis-voice-${arch}-apple-darwin`),
    path.join(tauriDir, 'target', 'release', 'jarvis-voice'),
    path.join(tauriDir, 'target', 'debug', 'jarvis-voice'),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return candidates[0];
}

function buildSwarmPrompt({ repoDir, request }) {
  return [
    'Use the `jarvis-self-improve` skill and (when edits span multiple layers or files) the Antigravity `swarm` workflow with non-overlapping workers and a verifier.',
    '',
    `Repository: ${repoDir}`,
    `User request for Jarvis self-improvement: ${request}`,
    '',
    'Strict rules:',
    '- Make targeted, minimal, clean changes strictly scoped to the user request.',
    '- NEVER weaken, disable, or bypass `showcase/tauri/sidecar/safety.mjs` or `HANDS_OFF`.',
    '- Preserve 100% `pt-BR` / `en` key parity and 0 missing static keys in `showcase/jarvis/i18n.js` (and keep `test/panelpages.test.mjs` passing).',
    '- Preserve all `test/voicemode.test.mjs` and `test/secondbrain.test.mjs` invariants (never alter the exact `const system =` line in `sidekick.mjs`).',
    '- Add or update unit tests covering your change.',
    '- Do NOT run `./build.sh`, do NOT touch `/Applications/Jarvis.app`, and do NOT run destructive git commands (`git reset --hard`, `git clean`). The autonomous pipeline runs the mandatory verification gate, signed build, and hot-swap after you finish.',
    '',
    'End your final response with these exact two single-line summaries for post-restart speech:',
    'SUMMARY_PT: <resumo curto em 1 frase em português do que foi alterado>',
    'SUMMARY_EN: <short 1-sentence English summary of what was changed>',
  ].join('\n');
}

function buildRepairPrompt({ request, failedStep, code, outputTail }) {
  return [
    `The mandatory Jarvis self-improvement verification gate FAILED at step "${failedStep}" (exit code: ${code ?? 'unknown'}).`,
    `Original request: ${request}`,
    '',
    'Failing output (tail):',
    '```',
    outputTail || '(no output)',
    '```',
    '',
    'Fix the root cause cleanly while preserving `safety.mjs`, `i18n.js` pt-BR/en parity, `voicemode.test.mjs`, and `secondbrain.test.mjs` invariants.',
    'Do NOT weaken tests or skip checks, and do NOT run `./build.sh` or touch `/Applications/Jarvis.app`.',
    'End your reply with updated `SUMMARY_PT:` and `SUMMARY_EN:` lines.',
  ].join('\n');
}

function formatErrorMessages(phase, detail) {
  const cleanDetail = String(detail || 'erro desconhecido').replace(/\s+/g, ' ').trim().slice(0, 260);
  const messagePt = `Não consegui concluir a auto-melhoria na etapa ${phase}: ${cleanDetail}. A atualização foi abortada e sua versão atual do Jarvis continua intacta.`;
  const messageEn = `Self-improvement failed during ${phase}: ${cleanDetail}. The update was aborted and your current Jarvis installation is untouched.`;
  return { messagePt, messageEn };
}

/**
 * Creates the autonomous Jarvis self-improvement pipeline controller.
 *
 * `start(request, { autoRestart }?)` synchronously validates & acquires the run lock and returns
 * `{ ok: true, started: true, status, done }` (non-blocking for IPC/tool callers; `await res.done` waits for completion)
 * or `{ ok: false, reason: 'busy' | 'invalid_request', status }`.
 */
export function createSelfImprover(opts = {}) {
  const repoDir = path.resolve(opts.repoDir || DEFAULT_JARVIS_REPO);
  const dataDir = path.resolve(opts.dataDir || DATA_DIR);
  const appPath = opts.appPath || '/Applications/Jarvis.app';
  const backupPath = opts.backupPath || `${appPath}.prev`;
  const controlSock = opts.controlSock || opts.env?.JARVIS_CONTROL_SOCK || path.join(dataDir, 'control.sock');
  const updaterScript = opts.updaterScript || path.join(repoDir, 'scripts', 'self-update-apply.sh');
  const builtAppPath = opts.builtAppPath || path.join(repoDir, 'showcase', 'tauri', 'src-tauri', 'target', 'release', 'bundle', 'macos', 'Jarvis.app');
  const maxRepairAttempts = Number.isInteger(opts.maxRepairAttempts) && opts.maxRepairAttempts >= 0 ? opts.maxRepairAttempts : 1;
  const minDiskFreeMb = Number.isFinite(opts.minDiskFreeMb) ? opts.minDiskFreeMb : MIN_FREE_DISK_MB;
  const manifestPath = path.join(dataDir, PENDING_UPDATE_FILE);
  const model = opts.model || null;

  const activeChildren = new Set();
  const runCmd = opts.runCmd ?? createDefaultRunCmd(activeChildren);
  const runAgySwarm = opts.runAgySwarm ?? createDefaultRunAgySwarm(activeChildren, { agyOverride: opts.agy });
  const spawnDetachedUpdater = opts.spawnDetachedUpdater ?? defaultSpawnDetachedUpdater;

  const getAutoRestartDefault = () => (typeof opts.autoRestart === 'function' ? Boolean(opts.autoRestart()) : opts.autoRestart !== false);
  const getLang = () => (typeof opts.uiLang === 'function' ? String(opts.uiLang() || 'pt-BR') : String(opts.uiLang || 'pt-BR'));
  const getAppPid = () => {
    if (typeof opts.appPid === 'function') return opts.appPid();
    if (typeof opts.appPid === 'number') return opts.appPid;
    return process.ppid > 1 ? process.ppid : null;
  };
  const checkDiskFreeMb = opts.checkDiskFreeMb
    ?? ((targetPath, env, signal) => defaultCheckDiskFreeMb(runCmd, targetPath, env, signal));

  let state = 'idle';
  let phase = null;
  let request = null;
  let startedAt = null;
  let finishedAt = null;
  let branch = null;
  let baseCommit = null;
  let checkpointTag = null;
  let dirtyRepo = false;
  let conversationId = null;
  let repairAttempts = 0;
  let summaryPt = null;
  let summaryEn = null;
  let filesChanged = [];
  let lastError = null;
  let pendingApply = false;
  let runAutoRestartOverride = null;
  let updaterPid = null;

  let activeAbort = null;
  let activeRunPromise = null;

  const currentAutoRestart = () => (
    (ACTIVE_STATES.has(state) || state === 'awaiting_restart') && runAutoRestartOverride !== null
      ? runAutoRestartOverride
      : getAutoRestartDefault()
  );

  function status() {
    const pt = isPtLang(getLang());
    return {
      state,
      running: ACTIVE_STATES.has(state),
      request,
      phase,
      startedAt,
      finishedAt,
      branch,
      baseCommit,
      checkpointTag,
      dirtyRepo,
      conversationId,
      repairAttempts,
      summary: pt ? (summaryPt || summaryEn) : (summaryEn || summaryPt),
      summaryPt,
      summaryEn,
      filesChanged: [...filesChanged],
      lastError,
      pendingApply,
      autoRestart: currentAutoRestart(),
      manifestPath,
      builtAppPath,
      updaterPid,
    };
  }

  function emitProgress() {
    try { opts.onProgress?.(status()); } catch {}
  }

  function emitDone() {
    try { opts.onDone?.(status()); } catch {}
  }

  function emitError(phaseName, detail) {
    const { messagePt, messageEn } = formatErrorMessages(phaseName, detail);
    const message = isPtLang(getLang()) ? messagePt : messageEn;
    try {
      opts.onError?.({
        message,
        messagePt,
        messageEn,
        phase: phaseName,
        rawError: String(detail || ''),
        status: status(),
      });
    } catch {}
    return message;
  }

  function failRun(phaseName, detail) {
    state = 'failed';
    phase = phaseName;
    finishedAt = nowIso();
    pendingApply = false;
    lastError = String(detail || 'unknown error');
    emitProgress();
    const message = emitError(phaseName, detail);
    return { ok: false, error: lastError, message, status: status() };
  }

  async function runVerificationGate(cleanEnv, signal) {
    const sidecarDir = path.join(repoDir, 'showcase', 'tauri', 'sidecar');
    const tauriDir = path.join(repoDir, 'showcase', 'tauri', 'src-tauri');
    const rnnoiseDir = path.join(tauriDir, 'rnnoise-ffi');
    const voiceBin = resolveVoiceBinary(repoDir);

    const steps = [
      { id: 'testing:sidecar-test', label: 'sidecar npm test', cmd: 'npm', args: ['test'], cwd: sidecarDir },
      { id: 'testing:sidecar-build', label: 'sidecar npm run build', cmd: 'npm', args: ['run', 'build'], cwd: sidecarDir },
      { id: 'testing:cargo-rnnoise', label: 'rnnoise-ffi cargo test', cmd: 'cargo', args: ['test', '--release'], cwd: rnnoiseDir },
      { id: 'testing:cargo-tauri', label: 'src-tauri cargo test', cmd: 'cargo', args: ['test'], cwd: tauriDir },
      { id: 'testing:voice', label: 'jarvis-voice tests', cmd: voiceBin, args: ['--test-rnnoise', '--test-livemic', '--test-wake'], cwd: tauriDir },
      { id: 'testing:mcp', label: 'jarvis-mcp tests', cmd: 'node', args: ['mcp/jarvis-mcp.test.mjs'], cwd: repoDir },
    ];

    for (const step of steps) {
      if (signal.aborted) return { ok: false, cancelled: true, step: step.label, code: null, outputTail: 'cancelled' };
      phase = step.id;
      emitProgress();
      const res = await runCmd({ cmd: step.cmd, args: step.args, cwd: step.cwd, env: cleanEnv, signal });
      if (signal.aborted) return { ok: false, cancelled: true, step: step.label, code: null, outputTail: 'cancelled' };
      if (!res?.ok) {
        const combined = [res?.stdout, res?.stderr].filter(Boolean).join('\n').trim();
        return {
          ok: false,
          cancelled: false,
          step: step.label,
          code: res?.code ?? null,
          outputTail: combined.slice(-OUTPUT_TAIL_CHARS),
        };
      }
    }
    return { ok: true };
  }

  function applyPendingUpdate() {
    if (state === 'applying') {
      return { ok: false, reason: 'already_applying', error: 'Update is already being applied.', status: status() };
    }
    if (!fs.existsSync(manifestPath)) {
      return { ok: false, error: `Pending update manifest not found: ${manifestPath}`, status: status() };
    }
    let manifest;
    try {
      manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    } catch (err) {
      return { ok: false, error: `Invalid update manifest: ${err?.message || err}`, status: status() };
    }
    const sourceApp = manifest?.sourceApp || builtAppPath;
    if (!sourceApp || !fs.existsSync(sourceApp)) {
      return { ok: false, error: `Built Jarvis.app not found at ${sourceApp}`, status: status() };
    }
    if (!fs.existsSync(updaterScript)) {
      return { ok: false, error: `Updater script not found at ${updaterScript}`, status: status() };
    }

    const cleanEnv = buildCleanEnv(opts.env ?? process.env);
    const resolvedPid = getAppPid();
    const updaterEnv = {
      ...cleanEnv,
      SOURCE_APP: sourceApp,
      TARGET_APP: appPath,
      BACKUP_APP: backupPath,
      CONTROL_SOCK: controlSock,
      MANIFEST_PATH: manifestPath,
      APP_PID: resolvedPid ? String(resolvedPid) : '',
      LOG_FILE: path.join(dataDir, 'self-update.log'),
      EXPECTED_AUTHORITY: EXPECTED_CERT_AUTHORITY,
      EXPECTED_CERT_SHA1,
    };

    state = 'applying';
    phase = 'applying';
    pendingApply = false;
    finishedAt = nowIso();
    emitProgress();

    try {
      const spawned = spawnDetachedUpdater({ scriptPath: updaterScript, args: [], env: updaterEnv });
      updaterPid = spawned?.pid ?? null;
      return { ok: true, updaterPid, status: status() };
    } catch (err) {
      return failRun('applying', `Failed to launch detached updater: ${err?.message || err}`);
    }
  }

  async function executePipeline(reqText, signal) {
    const cleanEnv = buildCleanEnv(opts.env ?? process.env);
    const isCancelled = () => signal.aborted;
    const cancelledResult = () => ({ ok: false, cancelled: true, status: status() });

    try {
      // ---------- Phase 1: Safe git checkpoint ----------
      state = 'checkpoint';
      phase = 'checkpoint';
      emitProgress();

      const inside = await runCmd({ cmd: 'git', args: ['rev-parse', '--is-inside-work-tree'], cwd: repoDir, env: cleanEnv, signal });
      if (isCancelled()) return cancelledResult();
      if (!inside?.ok || !String(inside.stdout).trim().startsWith('true')) {
        return failRun('checkpoint', `Not a git work tree: ${repoDir}`);
      }

      const headRes = await runCmd({ cmd: 'git', args: ['rev-parse', 'HEAD'], cwd: repoDir, env: cleanEnv, signal });
      if (isCancelled()) return cancelledResult();
      if (!headRes?.ok) return failRun('checkpoint', `Unable to resolve git HEAD: ${headRes?.stderr || ''}`);
      baseCommit = String(headRes.stdout).trim();

      const branchRes = await runCmd({ cmd: 'git', args: ['rev-parse', '--abbrev-ref', 'HEAD'], cwd: repoDir, env: cleanEnv, signal });
      if (isCancelled()) return cancelledResult();
      const currentBranch = branchRes?.ok ? String(branchRes.stdout).trim() : 'HEAD';

      const statusRes = await runCmd({ cmd: 'git', args: ['status', '--porcelain'], cwd: repoDir, env: cleanEnv, signal });
      if (isCancelled()) return cancelledResult();
      const dirty = Boolean(String(statusRes?.stdout ?? '').trim());
      dirtyRepo = dirty;

      const ts = timestampSlug();
      if (!dirty) {
        const newBranch = `self-improve/${ts}-${slugify(reqText, 32)}`;
        const checkoutRes = await runCmd({ cmd: 'git', args: ['checkout', '-b', newBranch], cwd: repoDir, env: cleanEnv, signal });
        if (isCancelled()) return cancelledResult();
        if (!checkoutRes?.ok) {
          return failRun('checkpoint', `Failed to create branch ${newBranch}: ${checkoutRes?.stderr || ''}`);
        }
        branch = newBranch;
      } else {
        // NEVER run destructive git reset --hard over uncommitted changes; create a lightweight tag instead.
        branch = currentBranch;
        const tag = `jarvis-checkpoint-${ts}`;
        const tagRes = await runCmd({ cmd: 'git', args: ['tag', tag], cwd: repoDir, env: cleanEnv, signal });
        if (isCancelled()) return cancelledResult();
        if (tagRes?.ok) {
          checkpointTag = tag;
        } else {
          const fallbackTag = `${tag}-${randomBytes(2).toString('hex')}`;
          const retryTag = await runCmd({ cmd: 'git', args: ['tag', fallbackTag], cwd: repoDir, env: cleanEnv, signal });
          if (retryTag?.ok) checkpointTag = fallbackTag;
        }
      }

      // ---------- Phase 2: Antigravity headless Swarm ----------
      state = 'swarm';
      phase = 'swarm';
      emitProgress();

      const swarmPrompt = buildSwarmPrompt({ repoDir, request: reqText });
      const swarmRes = await runAgySwarm({
        prompt: swarmPrompt,
        cwd: repoDir,
        conversationId: null,
        env: cleanEnv,
        model,
        signal,
        onUpdate: () => emitProgress(),
      });
      if (isCancelled()) return cancelledResult();
      if (swarmRes?.conversationId) conversationId = swarmRes.conversationId;
      if (!swarmRes?.ok) {
        return failRun('swarm', swarmRes?.error || swarmRes?.stderr || 'Antigravity swarm execution failed');
      }

      const parsed = parseSummaryLines(swarmRes.text, reqText);
      summaryPt = parsed.summaryPt;
      summaryEn = parsed.summaryEn;

      // ---------- Phase 3: Mandatory Verification Gate (+ up to 1 auto-repair) ----------
      state = 'testing';
      phase = 'testing';
      emitProgress();

      let gate = await runVerificationGate(cleanEnv, signal);
      if (isCancelled() || gate.cancelled) return cancelledResult();

      while (!gate.ok && repairAttempts < maxRepairAttempts) {
        repairAttempts += 1;
        phase = 'testing:repair';
        emitProgress();

        const repairPrompt = buildRepairPrompt({
          request: reqText,
          failedStep: gate.step,
          code: gate.code,
          outputTail: gate.outputTail,
        });
        const repairRes = await runAgySwarm({
          prompt: repairPrompt,
          cwd: repoDir,
          conversationId,
          env: cleanEnv,
          model,
          signal,
          onUpdate: () => emitProgress(),
        });
        if (isCancelled()) return cancelledResult();
        if (repairRes?.conversationId) conversationId = repairRes.conversationId;
        if (!repairRes?.ok) {
          return failRun('testing', `Auto-repair failed after ${gate.step}: ${repairRes?.error || repairRes?.stderr || 'unknown error'}`);
        }
        if (repairRes.text && /SUMMARY_(?:PT|EN)\s*:/i.test(repairRes.text)) {
          const repParsed = parseSummaryLines(repairRes.text, reqText);
          summaryPt = repParsed.summaryPt;
          summaryEn = repParsed.summaryEn;
        }

        gate = await runVerificationGate(cleanEnv, signal);
        if (isCancelled() || gate.cancelled) return cancelledResult();
      }

      if (!gate.ok) {
        return failRun('testing', `${gate.step} failed (exit ${gate.code ?? 'err'}): ${gate.outputTail.slice(-300)}`);
      }

      // ---------- Phase 4: Disk check, Signed Release Build, Codesign, Commit & Manifest ----------
      state = 'building';
      phase = 'building:disk';
      emitProgress();

      const freeMb = await checkDiskFreeMb(repoDir, cleanEnv, signal);
      if (isCancelled()) return cancelledResult();
      if (freeMb !== null && freeMb < minDiskFreeMb) {
        return failRun('building', `Insufficient disk space (${freeMb} MB free, need >= ${minDiskFreeMb} MB)`);
      }

      phase = 'building:tauri';
      emitProgress();
      const tauriRoot = path.join(repoDir, 'showcase', 'tauri');
      const buildRes = await runCmd({
        cmd: './build.sh',
        args: [],
        cwd: tauriRoot,
        env: { ...cleanEnv, TAURI_BUNDLES: 'app' },
        signal,
      });
      if (isCancelled()) return cancelledResult();
      if (!buildRes?.ok) {
        return failRun('building', `build.sh failed (exit ${buildRes?.code ?? 'err'}): ${(buildRes?.stderr || buildRes?.stdout || '').slice(-300)}`);
      }

      phase = 'building:codesign';
      emitProgress();
      const csVerify = await runCmd({
        cmd: 'codesign',
        args: ['--verify', '--deep', '--strict', builtAppPath],
        cwd: repoDir,
        env: cleanEnv,
        signal,
      });
      if (isCancelled()) return cancelledResult();
      if (!csVerify?.ok) {
        return failRun('building', `codesign --verify failed for ${builtAppPath}: ${(csVerify?.stderr || '').slice(-300)}`);
      }

      const csDetail = await runCmd({
        cmd: 'codesign',
        args: ['-dvv', builtAppPath],
        cwd: repoDir,
        env: cleanEnv,
        signal,
      });
      if (isCancelled()) return cancelledResult();
      const csText = `${csDetail?.stdout || ''}\n${csDetail?.stderr || ''}`;
      if (!csDetail?.ok || !csText.includes(`Authority=${EXPECTED_CERT_AUTHORITY}`)) {
        return failRun('building', `Built app is missing expected signature Authority=${EXPECTED_CERT_AUTHORITY}`);
      }

      phase = 'building:commit';
      emitProgress();
      const postPorcelain = await runCmd({ cmd: 'git', args: ['status', '--porcelain'], cwd: repoDir, env: cleanEnv, signal });
      const postDiff = await runCmd({ cmd: 'git', args: ['diff', '--name-only', 'HEAD'], cwd: repoDir, env: cleanEnv, signal });
      if (isCancelled()) return cancelledResult();
      filesChanged = parseFilesChanged(postPorcelain?.stdout, postDiff?.stdout);

      let finalCommit = baseCommit;
      if (branch && branch.startsWith('self-improve/') && String(postPorcelain?.stdout ?? '').trim()) {
        const addRes = await runCmd({ cmd: 'git', args: ['add', '-A'], cwd: repoDir, env: cleanEnv, signal });
        if (addRes?.ok && !isCancelled()) {
          const subjectTail = cleanSummary(summaryEn || summaryPt || reqText, 'autonomous update').slice(0, 60);
          const subject = `✨ [feat] self-improve: ${subjectTail}`;
          const body = `Request: ${reqText}\nSummary (PT): ${summaryPt}\nSummary (EN): ${summaryEn}`;
          await runCmd({ cmd: 'git', args: ['commit', '-m', subject, '-m', body], cwd: repoDir, env: cleanEnv, signal });
        }
      }
      const newHead = await runCmd({ cmd: 'git', args: ['rev-parse', 'HEAD'], cwd: repoDir, env: cleanEnv, signal });
      if (newHead?.ok && String(newHead.stdout).trim()) finalCommit = String(newHead.stdout).trim();

      phase = 'building:manifest';
      emitProgress();
      const manifest = {
        version: 1,
        createdAt: nowIso(),
        request: reqText,
        summary: summaryPt,
        summaryPt,
        summaryEn,
        filesChanged: [...filesChanged],
        branch,
        baseCommit,
        commit: finalCommit,
        checkpointTag,
        sourceApp: builtAppPath,
        targetApp: appPath,
        appBackupPath: backupPath,
        rolledBack: false,
        rollbackReason: null,
        rolledBackAt: null,
      };
      writeJsonAtomicSync(manifestPath, manifest);

      // ---------- Phase 5: Apply immediately or await restart confirmation ----------
      if (currentAutoRestart()) {
        const applied = applyPendingUpdate();
        if (!applied.ok) return applied;
        emitDone();
        return { ok: true, applied: true, updaterPid: applied.updaterPid, status: status() };
      }

      state = 'awaiting_restart';
      phase = 'awaiting_restart';
      pendingApply = true;
      finishedAt = nowIso();
      emitProgress();
      emitDone();
      return { ok: true, awaitingRestart: true, status: status() };
    } catch (err) {
      if (isCancelled()) return cancelledResult();
      return failRun(phase || state || 'pipeline', err?.message || String(err));
    } finally {
      if (activeAbort?.signal === signal) activeAbort = null;
      activeRunPromise = null;
    }
  }

  function start(reqInput, startOpts = {}) {
    const cleanReq = String(reqInput ?? '').trim();
    if (!cleanReq) {
      return { ok: false, reason: 'invalid_request', error: 'Self-improvement request is required.', status: status() };
    }
    if (ACTIVE_STATES.has(state) || activeRunPromise) {
      return { ok: false, reason: 'busy', error: `Self-improvement already active (${state}).`, status: status() };
    }

    runAutoRestartOverride = typeof startOpts?.autoRestart === 'boolean' ? startOpts.autoRestart : null;
    state = 'checkpoint';
    phase = 'checkpoint';
    request = cleanReq;
    startedAt = nowIso();
    finishedAt = null;
    branch = null;
    baseCommit = null;
    checkpointTag = null;
    dirtyRepo = false;
    conversationId = null;
    repairAttempts = 0;
    summaryPt = null;
    summaryEn = null;
    filesChanged = [];
    lastError = null;
    pendingApply = false;
    updaterPid = null;

    activeAbort = new AbortController();
    const signal = activeAbort.signal;
    const runPromise = executePipeline(cleanReq, signal);
    activeRunPromise = runPromise;
    // Prevent unhandled rejections if caller intentionally fires-and-forgets.
    runPromise.catch(() => {});

    return { ok: true, started: true, status: status(), done: runPromise };
  }

  function cancel() {
    const wasRunning = ACTIVE_STATES.has(state) || Boolean(activeRunPromise);
    const wasAwaiting = state === 'awaiting_restart';
    if (!wasRunning && !wasAwaiting) {
      return { ok: true, cancelled: false, status: status() };
    }

    if (activeAbort) {
      try { activeAbort.abort(); } catch {}
      activeAbort = null;
    }
    for (const child of [...activeChildren]) {
      killChildTree(child);
    }
    if (wasAwaiting && fs.existsSync(manifestPath)) {
      try { fs.unlinkSync(manifestPath); } catch {}
    }

    state = 'idle';
    phase = 'cancelled';
    finishedAt = nowIso();
    pendingApply = false;
    lastError = 'cancelled';
    activeRunPromise = null;
    emitProgress();

    return { ok: true, cancelled: true, status: status() };
  }

  async function waitForIdle() {
    if (activeRunPromise) await activeRunPromise;
    return status();
  }

  return {
    status,
    start,
    applyPendingUpdate,
    cancel,
    waitForIdle,
  };
}

/**
 * Atomically consumes `<dataDir>/pending-update-report.json` on Jarvis startup (announce-once).
 * Cleans up the `.app.prev` backup bundle when the update booted cleanly (`!rolledBack && healthy`).
 */
export function consumePendingUpdateReport({ dataDir = DATA_DIR, backupPath, lang = 'pt-BR', healthy = true } = {}) {
  const manifestPath = path.join(path.resolve(dataDir), PENDING_UPDATE_FILE);
  if (!fs.existsSync(manifestPath)) return { found: false };

  const claimPath = `${manifestPath}.consuming.${process.pid}.${randomBytes(3).toString('hex')}`;
  try {
    fs.renameSync(manifestPath, claimPath);
  } catch (err) {
    if (err?.code === 'ENOENT') return { found: false };
    throw err;
  }

  let report;
  try {
    report = JSON.parse(fs.readFileSync(claimPath, 'utf8'));
  } catch {
    return { found: false, corrupt: true };
  } finally {
    try { fs.unlinkSync(claimPath); } catch {}
  }

  if (!report || typeof report !== 'object') return { found: false, corrupt: true };

  const rolledBack = Boolean(report.rolledBack);
  const rollbackReason = typeof report.rollbackReason === 'string' && report.rollbackReason.trim()
    ? report.rollbackReason.trim()
    : null;
  const summaryPt = cleanSummary(report.summaryPt || report.summary || report.request, 'melhoria solicitada');
  const summaryEn = cleanSummary(report.summaryEn || report.summary || report.request, 'requested improvement');
  const filesChanged = Array.isArray(report.filesChanged)
    ? report.filesChanged.filter((f) => typeof f === 'string')
    : [];

  let backupCleaned = false;
  const candidateBackup = typeof report.appBackupPath === 'string' && report.appBackupPath
    ? report.appBackupPath
    : (typeof backupPath === 'string' ? backupPath : '');

  if (!rolledBack && healthy && candidateBackup && path.isAbsolute(candidateBackup) && candidateBackup.endsWith('.app.prev')) {
    try {
      if (fs.existsSync(candidateBackup)) {
        fs.rmSync(candidateBackup, { recursive: true, force: true });
        backupCleaned = true;
      }
    } catch {}
  }

  const messagePt = rolledBack
    ? 'A atualização falhou ao iniciar, mas restaurei automaticamente minha versão estável anterior. Nada foi perdido.'
    : `Atualização concluída! Acabei de aplicar: ${summaryPt}. Todos os testes passaram e já estou rodando na versão nova.`;

  const messageEn = rolledBack
    ? 'The update failed to start, so I automatically restored my previous stable version. Nothing was lost.'
    : `Update complete! I just applied: ${summaryEn}. All tests passed and I'm now running the new version.`;

  const pt = isPtLang(lang);
  return {
    found: true,
    rolledBack,
    rollbackReason,
    summary: pt ? summaryPt : summaryEn,
    summaryPt,
    summaryEn,
    filesChanged,
    message: pt ? messagePt : messageEn,
    messagePt,
    messageEn,
    backupCleaned,
    report,
  };
}
