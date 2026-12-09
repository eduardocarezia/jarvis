// Unit + isolated real bash E2E tests for self-improve.mjs and scripts/self-update-apply.sh.
// Covers: happy path (autoRestart=true), dirty-repo safe checkpointing (no git reset --hard),
// confirm-before-restart (autoRestart=false -> applyPendingUpdate), test gate failure + 1 auto-repair
// success, test gate failure after repair (aborts untouched), low disk / bad codesign abort,
// concurrency lock (busy) + cancel() cleanup, consumePendingUpdateReport (success, rollback,
// .app.prev safety guard, idempotency), AND real macOS hot-swap + crash-rollback E2E in /tmp.
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_JARVIS_REPO,
  PENDING_UPDATE_FILE,
  buildCleanEnv,
  consumePendingUpdateReport,
  createSelfImprover,
  parseSummaryLines,
} from '../self-improve.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../../../..');
const UPDATER_SCRIPT = path.join(REPO_ROOT, 'scripts', 'self-update-apply.sh');

function makeShortTmpDir(prefix = 'jsi-') {
  const candidate = fs.realpathSync.native(os.tmpdir());
  const base = Buffer.byteLength(candidate) < 60 ? candidate : '/tmp';
  return fs.mkdtempSync(path.join(base, prefix));
}

function queryControlSock(sockPath, method = 'status', params = {}, timeoutMs = 1500) {
  return new Promise((resolve) => {
    if (!fs.existsSync(sockPath)) return resolve({ ok: false, error: 'missing' });
    let done = false;
    let buf = '';
    const sock = net.createConnection({ path: sockPath });
    const finish = (v) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { sock.destroy(); } catch {}
      resolve(v);
    };
    const timer = setTimeout(() => finish({ ok: false, error: 'timeout' }), timeoutMs);
    timer.unref?.();
    sock.on('connect', () => {
      sock.write(`${JSON.stringify({ id: 42, method, params })}\n`);
    });
    sock.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      const nl = buf.indexOf('\n');
      if (nl >= 0) {
        try { finish(JSON.parse(buf.slice(0, nl))); } catch { finish({ ok: false, error: 'bad_json' }); }
      }
    });
    sock.on('error', (err) => finish({ ok: false, error: err?.code || String(err) }));
    sock.on('end', () => finish({ ok: false, error: 'eof' }));
  });
}

async function waitForControlSock(sockPath, expectedVersion, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await queryControlSock(sockPath, 'status', {}, 500);
    if (res?.ok && res?.result?.running === true && (!expectedVersion || res.result.version === expectedVersion)) {
      return res;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  return null;
}

function runScript(scriptPath, env, timeoutMs = 15_000) {
  return new Promise((resolve) => {
    const start = Date.now();
    execFile(scriptPath, [], { env, timeout: timeoutMs }, (error, stdout, stderr) => {
      const code = error ? (typeof error.code === 'number' ? error.code : 1) : 0;
      resolve({ code, stdout: String(stdout ?? ''), stderr: String(stderr ?? ''), elapsedMs: Date.now() - start });
    });
  });
}

function killPidSafe(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return;
  try { process.kill(pid, 'SIGTERM'); } catch {}
  try { process.kill(pid, 'SIGKILL'); } catch {}
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
}

function createFakeAppBundle(bundleDir, { version, crash = false }) {
  const macosDir = path.join(bundleDir, 'Contents', 'MacOS');
  fs.mkdirSync(macosDir, { recursive: true });
  fs.writeFileSync(path.join(bundleDir, 'Contents', 'version.txt'), `${version}\n`, 'utf8');
  const binPath = path.join(macosDir, 'jarvis');
  const script = crash
    ? `#!/usr/bin/env bash\nexit 1\n`
    : `#!/usr/bin/env bash
exec "${process.execPath}" -e '
const fs = require("node:fs");
const net = require("node:net");
const sock = process.argv[1];
const ver = process.argv[2];
try { fs.unlinkSync(sock); } catch {}
const srv = net.createServer((c) => {
  c.setEncoding("utf8");
  let buf = "";
  c.on("data", (d) => {
    buf += d;
    for (let i; (i = buf.indexOf("\\n")) >= 0;) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      let req;
      try { req = JSON.parse(line); } catch { continue; }
      if (req.method === "status") {
        c.write(JSON.stringify({ id: req.id ?? null, ok: true, result: { running: true, pid: process.pid, version: ver } }) + "\\n");
      } else {
        c.write(JSON.stringify({ id: req.id ?? null, ok: false, error: "unknown" }) + "\\n");
      }
    }
  });
});
const shutdown = () => {
  try { srv.close(); } catch {}
  try { fs.unlinkSync(sock); } catch {}
  process.exit(0);
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
srv.listen(sock);
' "$1" "${version}"
`;
  fs.writeFileSync(binPath, script, { mode: 0o755 });
  return binPath;
}

function makeFakeWorkspace(root) {
  const repoDir = path.join(root, 'repo');
  const dataDir = path.join(root, 'data');
  const builtAppPath = path.join(repoDir, 'showcase', 'tauri', 'src-tauri', 'target', 'release', 'bundle', 'macos', 'Jarvis.app');
  const updaterPath = path.join(repoDir, 'scripts', 'self-update-apply.sh');
  fs.mkdirSync(path.join(repoDir, 'showcase', 'tauri', 'sidecar'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'showcase', 'tauri', 'src-tauri', 'rnnoise-ffi'), { recursive: true });
  fs.mkdirSync(builtAppPath, { recursive: true });
  fs.mkdirSync(path.dirname(updaterPath), { recursive: true });
  fs.writeFileSync(updaterPath, '#!/usr/bin/env bash\nexit 0\n', { mode: 0o755 });
  fs.mkdirSync(dataDir, { recursive: true });
  return { repoDir, dataDir, builtAppPath, updaterPath };
}

function createMockRunCmd({
  dirty = false,
  changedFiles = [' M showcase/tauri/sidecar/speaker.mjs\n?? showcase/tauri/sidecar/test/new.test.mjs\n'],
  failGateOnce = false,
  failGateAlways = false,
  badCodesign = false,
  calls = [],
} = {}) {
  let cargoAttempts = 0;
  let statusCallCount = 0;
  return async ({ cmd, args = [], cwd, env }) => {
    calls.push({ cmd, args: [...args], cwd, env });
    if (cmd === 'git') {
      if (args[0] === 'rev-parse' && args[1] === '--is-inside-work-tree') return { ok: true, code: 0, stdout: 'true\n', stderr: '' };
      if (args[0] === 'rev-parse' && args[1] === 'HEAD') return { ok: true, code: 0, stdout: 'abc1234deadbeef\n', stderr: '' };
      if (args[0] === 'rev-parse' && args[1] === '--abbrev-ref') return { ok: true, code: 0, stdout: 'main\n', stderr: '' };
      if (args[0] === 'status' && args[1] === '--porcelain') {
        statusCallCount += 1;
        if (statusCallCount === 1) return { ok: true, code: 0, stdout: dirty ? ' M dirty-existing.txt\n' : '', stderr: '' };
        return { ok: true, code: 0, stdout: changedFiles.join(''), stderr: '' };
      }
      if (args[0] === 'diff' && args[1] === '--name-only') {
        return { ok: true, code: 0, stdout: 'showcase/tauri/sidecar/speaker.mjs\n', stderr: '' };
      }
      return { ok: true, code: 0, stdout: '', stderr: '' };
    }
    if (cmd === 'cargo' && args[0] === 'test' && args.length === 1) {
      cargoAttempts += 1;
      if (failGateAlways || (failGateOnce && cargoAttempts === 1)) {
        return { ok: false, code: 101, stdout: '', stderr: 'test voice_gate ... FAILED\nassertion failed' };
      }
      return { ok: true, code: 0, stdout: 'test result: ok.\n', stderr: '' };
    }
    if (cmd === 'codesign' && args[0] === '-dvv') {
      const authority = badCodesign ? 'Authority=Ad-Hoc' : 'Authority=Jarvis Self-Signed';
      return { ok: true, code: 0, stdout: '', stderr: `Executable=...\n${authority}\n` };
    }
    return { ok: true, code: 0, stdout: 'ok\n', stderr: '' };
  };
}

const tmpRoot = makeShortTmpDir('jsi-');
const spawnedPids = new Set();

try {
  // ---------- 1. Pure helpers ----------
  {
    assert.equal(DEFAULT_JARVIS_REPO, '/Users/eduardocarezia/Applications/Apps/jarvis-antigravity');
    assert.equal(PENDING_UPDATE_FILE, 'pending-update-report.json');

    const p1 = parseSummaryLines('Done!\n**SUMMARY_PT:** melhorei o filtro de ruído.\n- SUMMARY_EN: improved noise gate!', 'fallback');
    assert.equal(p1.summaryPt, 'melhorei o filtro de ruído');
    assert.equal(p1.summaryEn, 'improved noise gate');

    const p2 = parseSummaryLines('No markers here', 'corrigir botão do painel.');
    assert.equal(p2.summaryPt, 'corrigir botão do painel');
    assert.equal(p2.summaryEn, 'corrigir botão do painel');

    const clean = buildCleanEnv({
      PATH: '/usr/bin:/bin',
      HOME: os.homedir(),
      KEEP_ME: 'yes',
      ANTIGRAVITY_SESSION: 'secret',
      AGY_PARENT_PID: '999',
      JETSKI_TOKEN: 'hidden',
    });
    assert.equal(clean.KEEP_ME, 'yes');
    assert.equal('ANTIGRAVITY_SESSION' in clean, false);
    assert.equal('AGY_PARENT_PID' in clean, false);
    assert.equal('JETSKI_TOKEN' in clean, false);
  }

  // ---------- 2. Full happy path (autoRestart=true) ----------
  {
    const ws = makeFakeWorkspace(path.join(tmpRoot, 'happy'));
    const calls = [];
    const phases = [];
    let doneSnap = null;
    let updaterCall = null;

    const improver = createSelfImprover({
      repoDir: ws.repoDir,
      dataDir: ws.dataDir,
      appPath: path.join(tmpRoot, 'happy', 'Jarvis.app'),
      backupPath: path.join(tmpRoot, 'happy', 'Jarvis.app.prev'),
      controlSock: path.join(ws.dataDir, 'control.sock'),
      builtAppPath: ws.builtAppPath,
      updaterScript: ws.updaterPath,
      autoRestart: () => true,
      appPid: 42424,
      runCmd: createMockRunCmd({ calls }),
      checkDiskFreeMb: async () => 12_000,
      runAgySwarm: async ({ prompt, cwd, conversationId }) => {
        assert.equal(cwd, ws.repoDir);
        assert.equal(conversationId, null);
        assert.match(prompt, /jarvis-self-improve/);
        assert.match(prompt, /safety\.mjs/);
        return {
          ok: true,
          conversationId: 'conv-happy-1',
          text: 'Updated speaker gate.\nSUMMARY_PT: melhorei o filtro de ruído no microfone.\nSUMMARY_EN: improved microphone noise filter.',
        };
      },
      spawnDetachedUpdater: (info) => {
        updaterCall = info;
        return { pid: 99123 };
      },
      onProgress: (snap) => phases.push(`${snap.state}:${snap.phase}`),
      onDone: (snap) => { doneSnap = snap; },
      onError: (e) => assert.fail(`Unexpected onError: ${JSON.stringify(e)}`),
    });

    const started = improver.start('Melhora o filtro de ruído');
    assert.equal(started.ok, true);
    assert.equal(started.started, true);
    assert.equal(started.status.state, 'checkpoint');

    const res = await started.done;
    assert.equal(res.ok, true);
    assert.equal(res.applied, true);
    assert.equal(res.updaterPid, 99123);

    const st = improver.status();
    assert.equal(st.state, 'applying');
    assert.match(st.branch, /^self-improve\/\d{8}-\d{6}-melhora-o-filtro-de-ruido$/);
    assert.equal(st.baseCommit, 'abc1234deadbeef');
    assert.equal(st.dirtyRepo, false);
    assert.equal(st.conversationId, 'conv-happy-1');
    assert.equal(st.summaryPt, 'melhorei o filtro de ruído no microfone');
    assert.equal(st.summaryEn, 'improved microphone noise filter');
    assert.deepEqual(st.filesChanged, [
      'showcase/tauri/sidecar/speaker.mjs',
      'showcase/tauri/sidecar/test/new.test.mjs',
    ]);
    assert.ok(doneSnap && doneSnap.state === 'applying');
    assert.ok(phases.includes('checkpoint:checkpoint'));
    assert.ok(phases.includes('swarm:swarm'));
    assert.ok(phases.includes('testing:testing:sidecar-test'));
    assert.ok(phases.includes('testing:testing:cargo-tauri'));
    assert.ok(phases.includes('testing:testing:voice'));
    assert.ok(phases.includes('testing:testing:mcp'));
    assert.ok(phases.includes('building:building:tauri'));
    assert.ok(phases.includes('applying:applying'));

    // Verify git commit followed .githooks/commit-msg format.
    const commitCall = calls.find((c) => c.cmd === 'git' && c.args[0] === 'commit');
    assert.ok(commitCall, 'should create auditable git commit on self-improve/* branch');
    assert.match(commitCall.args[2], /^✨ \[feat\] self-improve: /);

    // Verify TAURI_BUNDLES=app was set on build.sh.
    const buildCall = calls.find((c) => c.cmd === './build.sh');
    assert.ok(buildCall, 'should invoke ./build.sh');
    assert.equal(buildCall.env.TAURI_BUNDLES, 'app');

    // Verify manifest written atomically & updater env matches.
    const manifestFile = path.join(ws.dataDir, PENDING_UPDATE_FILE);
    assert.equal(fs.existsSync(manifestFile), true);
    const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
    assert.equal(manifest.rolledBack, false);
    assert.equal(manifest.summaryPt, 'melhorei o filtro de ruído no microfone');
    assert.equal(manifest.sourceApp, ws.builtAppPath);

    assert.ok(updaterCall, 'detached updater should be invoked when autoRestart=true');
    assert.equal(updaterCall.scriptPath, ws.updaterPath);
    assert.equal(updaterCall.env.SOURCE_APP, ws.builtAppPath);
    assert.equal(updaterCall.env.TARGET_APP, path.join(tmpRoot, 'happy', 'Jarvis.app'));
    assert.equal(updaterCall.env.BACKUP_APP, path.join(tmpRoot, 'happy', 'Jarvis.app.prev'));
    assert.equal(updaterCall.env.APP_PID, '42424');
  }

  // ---------- 3. Dirty repo safe checkpoint (never git reset --hard) ----------
  {
    const ws = makeFakeWorkspace(path.join(tmpRoot, 'dirty'));
    const calls = [];
    const improver = createSelfImprover({
      repoDir: ws.repoDir,
      dataDir: ws.dataDir,
      builtAppPath: ws.builtAppPath,
      updaterScript: ws.updaterPath,
      autoRestart: false,
      runCmd: createMockRunCmd({ dirty: true, calls }),
      checkDiskFreeMb: async () => 5000,
      runAgySwarm: async () => ({ ok: true, conversationId: 'conv-dirty', text: 'SUMMARY_PT: ajuste seguro\nSUMMARY_EN: safe tweak' }),
      spawnDetachedUpdater: () => { assert.fail('must not apply when autoRestart=false'); },
    });

    const res = await improver.start('Ajuste em repo sujo').done;
    assert.equal(res.ok, true);
    assert.equal(res.awaitingRestart, true);
    assert.equal(improver.status().dirtyRepo, true);
    assert.equal(improver.status().branch, 'main');
    assert.match(improver.status().checkpointTag, /^jarvis-checkpoint-\d{8}-\d{6}$/);
    // Strictly assert NO destructive git commands and NO branch switch or commit over dirty repo.
    assert.equal(calls.some((c) => c.cmd === 'git' && c.args.includes('--hard')), false);
    assert.equal(calls.some((c) => c.cmd === 'git' && c.args[0] === 'checkout'), false);
    assert.equal(calls.some((c) => c.cmd === 'git' && c.args[0] === 'commit'), false);
  }

  // ---------- 4. Confirm-before-restart (autoRestart=false -> applyPendingUpdate) ----------
  {
    const ws = makeFakeWorkspace(path.join(tmpRoot, 'confirm'));
    let updaterSpawned = 0;
    const improver = createSelfImprover({
      repoDir: ws.repoDir,
      dataDir: ws.dataDir,
      builtAppPath: ws.builtAppPath,
      updaterScript: ws.updaterPath,
      autoRestart: () => false,
      runCmd: createMockRunCmd(),
      checkDiskFreeMb: async () => 5000,
      runAgySwarm: async () => ({ ok: true, conversationId: 'conv-c1', text: 'SUMMARY_PT: novo atalho\nSUMMARY_EN: new shortcut' }),
      spawnDetachedUpdater: () => { updaterSpawned += 1; return { pid: 55111 }; },
    });

    const res = await improver.start('Adiciona atalho no painel').done;
    assert.equal(res.ok, true);
    assert.equal(res.awaitingRestart, true);
    assert.equal(improver.status().state, 'awaiting_restart');
    assert.equal(improver.status().pendingApply, true);
    assert.equal(updaterSpawned, 0);

    const applied = improver.applyPendingUpdate();
    assert.equal(applied.ok, true);
    assert.equal(applied.updaterPid, 55111);
    assert.equal(updaterSpawned, 1);
    assert.equal(improver.status().state, 'applying');
    assert.equal(improver.status().pendingApply, false);

    // Second applyPendingUpdate while already applying is rejected safely.
    const dupApply = improver.applyPendingUpdate();
    assert.equal(dupApply.ok, false);
    assert.equal(dupApply.reason, 'already_applying');
    assert.equal(updaterSpawned, 1);

    // Cancel from awaiting_restart removes pending manifest and resets to idle.
    const wsC2 = makeFakeWorkspace(path.join(tmpRoot, 'confirm-cancel'));
    const impC2 = createSelfImprover({
      repoDir: wsC2.repoDir,
      dataDir: wsC2.dataDir,
      builtAppPath: wsC2.builtAppPath,
      updaterScript: wsC2.updaterPath,
      autoRestart: false,
      runCmd: createMockRunCmd(),
      checkDiskFreeMb: async () => 5000,
      runAgySwarm: async () => ({ ok: true, conversationId: 'conv-c2', text: 'SUMMARY_PT: cancelável\nSUMMARY_EN: cancellable' }),
      spawnDetachedUpdater: () => { assert.fail('must not apply cancelled update'); },
    });
    const rC2 = await impC2.start('Teste cancelar pendente').done;
    assert.equal(rC2.ok, true);
    assert.equal(fs.existsSync(path.join(wsC2.dataDir, PENDING_UPDATE_FILE)), true);
    const cC2 = impC2.cancel();
    assert.equal(cC2.cancelled, true);
    assert.equal(impC2.status().state, 'idle');
    assert.equal(fs.existsSync(path.join(wsC2.dataDir, PENDING_UPDATE_FILE)), false);
  }

  // ---------- 4b. Real default headless agy runner (NDJSON stream, clean env, --conversation resume) ----------
  {
    const ws = makeFakeWorkspace(path.join(tmpRoot, 'real-agy'));
    const traceFile = path.join(tmpRoot, 'real-agy', 'trace.jsonl');
    const fakeAgyBin = path.join(tmpRoot, 'real-agy', 'fake-agy.mjs');
    fs.writeFileSync(fakeAgyBin, `#!/usr/bin/env node
import fs from 'node:fs';
const args = process.argv.slice(2);
const stdin = fs.readFileSync(0, 'utf8');
const envLeaks = Object.keys(process.env).filter((k) => /^(?:ANTIGRAVITY_|AGY_|JETSKI_)/i.test(k));
fs.appendFileSync(${JSON.stringify(traceFile)}, JSON.stringify({ args, envLeaks, stdinLen: stdin.length }) + '\\n');
const resumed = args.includes('--conversation');
process.stdout.write(JSON.stringify({ event: 'init', conversation_id: 'conv-real-agy-42' }) + '\\n');
process.stdout.write(JSON.stringify({
  event: 'step_update',
  step_update: {
    step_type: 'agent_response',
    step_index: 1,
    text_delta: resumed
      ? 'Repaired!\\nSUMMARY_PT: corrigi o erro no teste.\\nSUMMARY_EN: fixed the test error.'
      : 'Initial edit.\\nSUMMARY_PT: adicionei recurso.\\nSUMMARY_EN: added feature.',
  },
}) + '\\n');
process.stdout.write(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', conversation_id: 'conv-real-agy-42' } }) + '\\n');
`, { mode: 0o755 });

    const improver = createSelfImprover({
      repoDir: ws.repoDir,
      dataDir: ws.dataDir,
      builtAppPath: ws.builtAppPath,
      updaterScript: ws.updaterPath,
      autoRestart: false,
      agy: { bin: process.execPath, args: [fakeAgyBin] },
      env: {
        ...process.env,
        ANTIGRAVITY_LEAK: 'must-strip',
        AGY_SESSION_ID: 'must-strip',
        JETSKI_SECRET: 'must-strip',
      },
      runCmd: createMockRunCmd({ failGateOnce: true }),
      checkDiskFreeMb: async () => 5000,
      spawnDetachedUpdater: () => ({ pid: 1 }),
    });

    const res = await improver.start('Teste agy real NDJSON').done;
    assert.equal(res.ok, true);
    assert.equal(improver.status().conversationId, 'conv-real-agy-42');
    assert.equal(improver.status().summaryPt, 'corrigi o erro no teste');
    const entries = fs.readFileSync(traceFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(entries.length, 2);
    assert.deepEqual(entries[0].envLeaks, []);
    assert.deepEqual(entries[1].envLeaks, []);
    assert.ok(entries[0].args.includes('--output-format'));
    assert.ok(entries[0].args.includes('stream-json'));
    assert.ok(entries[0].args.includes('--dangerously-skip-permissions'));
    assert.equal(entries[0].args.includes('--conversation'), false);
    assert.ok(entries[1].args.includes('--conversation'));
    assert.ok(entries[1].args.includes('conv-real-agy-42'));
  }

  // ---------- 5. Test gate failure + 1 auto-repair success ----------
  {
    const ws = makeFakeWorkspace(path.join(tmpRoot, 'repair-ok'));
    const swarmCalls = [];
    const improver = createSelfImprover({
      repoDir: ws.repoDir,
      dataDir: ws.dataDir,
      builtAppPath: ws.builtAppPath,
      updaterScript: ws.updaterPath,
      autoRestart: false,
      runCmd: createMockRunCmd({ failGateOnce: true }),
      checkDiskFreeMb: async () => 5000,
      runAgySwarm: async ({ prompt, conversationId }) => {
        swarmCalls.push({ prompt, conversationId });
        if (swarmCalls.length === 1) {
          return { ok: true, conversationId: 'conv-repair-77', text: 'SUMMARY_PT: tentativa inicial\nSUMMARY_EN: initial try' };
        }
        return { ok: true, conversationId: 'conv-repair-77', text: 'SUMMARY_PT: corrigi o teste e o filtro\nSUMMARY_EN: fixed test and filter' };
      },
      spawnDetachedUpdater: () => ({ pid: 1 }),
    });

    const res = await improver.start('Melhora detecção de voz').done;
    assert.equal(res.ok, true);
    assert.equal(swarmCalls.length, 2);
    assert.equal(swarmCalls[0].conversationId, null);
    assert.equal(swarmCalls[1].conversationId, 'conv-repair-77');
    assert.match(swarmCalls[1].prompt, /voice_gate.*FAILED/);
    assert.equal(improver.status().repairAttempts, 1);
    assert.equal(improver.status().summaryPt, 'corrigi o teste e o filtro');
  }

  // ---------- 6. Test gate failure after repair -> ABORT cleanly untouched ----------
  {
    const ws = makeFakeWorkspace(path.join(tmpRoot, 'repair-fail'));
    const calls = [];
    let swarmCalls = 0;
    let errEvent = null;
    let updaterCalled = false;

    const improver = createSelfImprover({
      repoDir: ws.repoDir,
      dataDir: ws.dataDir,
      builtAppPath: ws.builtAppPath,
      updaterScript: ws.updaterPath,
      autoRestart: true,
      runCmd: createMockRunCmd({ failGateAlways: true, calls }),
      checkDiskFreeMb: async () => 5000,
      runAgySwarm: async () => {
        swarmCalls += 1;
        return { ok: true, conversationId: 'conv-fail-99', text: 'SUMMARY_PT: tentei corrigir\nSUMMARY_EN: tried fixing' };
      },
      spawnDetachedUpdater: () => { updaterCalled = true; return { pid: 1 }; },
      onError: (e) => { errEvent = e; },
    });

    const res = await improver.start('Quebra proposital').done;
    assert.equal(res.ok, false);
    assert.equal(swarmCalls, 2); // initial + 1 repair attempt
    assert.equal(improver.status().state, 'failed');
    assert.equal(improver.status().repairAttempts, 1);
    assert.equal(updaterCalled, false);
    assert.equal(calls.some((c) => c.cmd === './build.sh'), false);
    assert.equal(fs.existsSync(path.join(ws.dataDir, PENDING_UPDATE_FILE)), false);
    assert.ok(errEvent && /abortada/.test(errEvent.messagePt));
  }

  // ---------- 7. Low disk space & invalid codesign abort untouched ----------
  {
    const wsDisk = makeFakeWorkspace(path.join(tmpRoot, 'low-disk'));
    let errDisk = null;
    const impDisk = createSelfImprover({
      repoDir: wsDisk.repoDir,
      dataDir: wsDisk.dataDir,
      builtAppPath: wsDisk.builtAppPath,
      updaterScript: wsDisk.updaterPath,
      autoRestart: true,
      runCmd: createMockRunCmd(),
      checkDiskFreeMb: async () => 120,
      runAgySwarm: async () => ({ ok: true, conversationId: 'c-d', text: 'SUMMARY_PT: ok\nSUMMARY_EN: ok' }),
      spawnDetachedUpdater: () => { assert.fail('must not spawn updater on low disk'); },
      onError: (e) => { errDisk = e; },
    });
    const resDisk = await impDisk.start('Teste disco baixo').done;
    assert.equal(resDisk.ok, false);
    assert.match(errDisk.rawError, /Insufficient disk space/);
    assert.equal(fs.existsSync(path.join(wsDisk.dataDir, PENDING_UPDATE_FILE)), false);

    const wsSig = makeFakeWorkspace(path.join(tmpRoot, 'bad-sig'));
    let errSig = null;
    const impSig = createSelfImprover({
      repoDir: wsSig.repoDir,
      dataDir: wsSig.dataDir,
      builtAppPath: wsSig.builtAppPath,
      updaterScript: wsSig.updaterPath,
      autoRestart: true,
      runCmd: createMockRunCmd({ badCodesign: true }),
      checkDiskFreeMb: async () => 5000,
      runAgySwarm: async () => ({ ok: true, conversationId: 'c-s', text: 'SUMMARY_PT: ok\nSUMMARY_EN: ok' }),
      spawnDetachedUpdater: () => { assert.fail('must not spawn updater on bad codesign'); },
      onError: (e) => { errSig = e; },
    });
    const resSig = await impSig.start('Teste assinatura inválida').done;
    assert.equal(resSig.ok, false);
    assert.match(errSig.rawError, /Jarvis Self-Signed/);
    assert.equal(fs.existsSync(path.join(wsSig.dataDir, PENDING_UPDATE_FILE)), false);
  }

  // ---------- 8. Concurrency lock (busy) & cancel() ----------
  {
    const ws = makeFakeWorkspace(path.join(tmpRoot, 'busy-cancel'));
    let releaseSwarm;
    let sawAbort = false;

    const improver = createSelfImprover({
      repoDir: ws.repoDir,
      dataDir: ws.dataDir,
      builtAppPath: ws.builtAppPath,
      updaterScript: ws.updaterPath,
      autoRestart: true,
      runCmd: createMockRunCmd(),
      runAgySwarm: ({ signal }) => new Promise((resolve) => {
        signal.addEventListener('abort', () => {
          sawAbort = true;
          resolve({ ok: false, text: '', conversationId: null, error: 'cancelled' });
        }, { once: true });
        releaseSwarm = resolve;
      }),
      spawnDetachedUpdater: () => { assert.fail('must not apply after cancel'); },
    });

    const r1 = improver.start('Primeira tarefa');
    assert.equal(r1.ok, true);

    const r2 = improver.start('Segunda tarefa concorrente');
    assert.equal(r2.ok, false);
    assert.equal(r2.reason, 'busy');

    // Wait a brief tick for checkpoint -> swarm
    await new Promise((r) => setTimeout(r, 30));
    const cancelled = improver.cancel();
    assert.equal(cancelled.ok, true);
    assert.equal(cancelled.cancelled, true);
    assert.equal(improver.status().state, 'idle');
    assert.equal(improver.status().phase, 'cancelled');
    await r1.done;
    assert.equal(sawAbort, true);
    assert.equal(fs.existsSync(path.join(ws.dataDir, PENDING_UPDATE_FILE)), false);
    void releaseSwarm;
  }

  // ---------- 9. consumePendingUpdateReport (success, safety guard, rollback, idempotency) ----------
  {
    const cDir = path.join(tmpRoot, 'consume');
    fs.mkdirSync(cDir, { recursive: true });
    const fakePrev = path.join(tmpRoot, 'consume-Jarvis.app.prev');
    fs.mkdirSync(fakePrev, { recursive: true });
    fs.writeFileSync(path.join(fakePrev, 'marker'), 'old');

    const manifestPath = path.join(cDir, PENDING_UPDATE_FILE);
    fs.writeFileSync(manifestPath, JSON.stringify({
      version: 1,
      summaryPt: 'ajustei o ganho do RNNoise.',
      summaryEn: 'tuned the RNNoise gain.',
      filesChanged: ['showcase/tauri/src-tauri/voice/livemic.swift'],
      appBackupPath: fakePrev,
      rolledBack: false,
    }));

    const r1 = consumePendingUpdateReport({ dataDir: cDir, lang: 'pt-BR', healthy: true });
    assert.equal(r1.found, true);
    assert.equal(r1.rolledBack, false);
    assert.equal(r1.backupCleaned, true);
    assert.equal(r1.message, 'Atualização concluída! Acabei de aplicar: ajustei o ganho do RNNoise. Todos os testes passaram e já estou rodando na versão nova.');
    assert.equal(r1.messageEn, "Update complete! I just applied: tuned the RNNoise gain. All tests passed and I'm now running the new version.");
    assert.equal(fs.existsSync(manifestPath), false);
    assert.equal(fs.existsSync(fakePrev), false);

    // Idempotent 2nd call returns found: false.
    const r2 = consumePendingUpdateReport({ dataDir: cDir, lang: 'pt-BR', healthy: true });
    assert.deepEqual(r2, { found: false });

    // Safety guard: never remove a directory not ending in `.app.prev`.
    const unsafeDir = path.join(tmpRoot, 'do-not-delete');
    fs.mkdirSync(unsafeDir, { recursive: true });
    fs.writeFileSync(manifestPath, JSON.stringify({
      summaryPt: 'teste seguro',
      appBackupPath: unsafeDir,
      rolledBack: false,
    }));
    const rSafe = consumePendingUpdateReport({ dataDir: cDir, lang: 'en', healthy: true });
    assert.equal(rSafe.found, true);
    assert.equal(rSafe.backupCleaned, false);
    assert.equal(fs.existsSync(unsafeDir), true);

    // Rollback case preserves backup & returns PT-BR rollback message.
    const rbPrev = path.join(tmpRoot, 'rb-Jarvis.app.prev');
    fs.mkdirSync(rbPrev, { recursive: true });
    fs.writeFileSync(manifestPath, JSON.stringify({
      summaryPt: 'teste quebrado',
      appBackupPath: rbPrev,
      rolledBack: true,
      rollbackReason: 'watchdog timeout',
    }));
    const rRb = consumePendingUpdateReport({ dataDir: cDir, lang: 'pt-BR', healthy: true });
    assert.equal(rRb.found, true);
    assert.equal(rRb.rolledBack, true);
    assert.equal(rRb.backupCleaned, false);
    assert.equal(rRb.message, 'A atualização falhou ao iniciar, mas restaurei automaticamente minha versão estável anterior. Nada foi perdido.');
    assert.equal(fs.existsSync(rbPrev), true);
    assert.equal(fs.existsSync(manifestPath), false);
  }

  // ---------- 10. Real Bash E2E A: Codesign preflight rejects unsigned app untouched ----------
  {
    const e2eDir = makeShortTmpDir('jsi-sig-');
    try {
      const targetApp = path.join(e2eDir, 'Jarvis.app');
      const sourceApp = path.join(e2eDir, 'NewJarvis.app');
      const backupApp = path.join(e2eDir, 'Jarvis.app.prev');
      createFakeAppBundle(targetApp, { version: '1.0.0' });
      createFakeAppBundle(sourceApp, { version: '2.0.0' });

      const res = await runScript(UPDATER_SCRIPT, {
        ...process.env,
        SOURCE_APP: sourceApp,
        TARGET_APP: targetApp,
        BACKUP_APP: backupApp,
        CONTROL_SOCK: path.join(e2eDir, 'c.sock'),
        MANIFEST_PATH: path.join(e2eDir, PENDING_UPDATE_FILE),
        LOG_FILE: path.join(e2eDir, 'update.log'),
        SKIP_CODESIGN_CHECK: '0',
      });
      assert.notEqual(res.code, 0, 'unsigned bundle must fail codesign preflight');
      assert.equal(fs.existsSync(backupApp), false, 'must not create backup on preflight failure');
      assert.equal(fs.readFileSync(path.join(targetApp, 'Contents', 'version.txt'), 'utf8').trim(), '1.0.0');
    } finally {
      fs.rmSync(e2eDir, { recursive: true, force: true });
    }
  }

  // ---------- 11. Real Bash E2E B: Hot-swap success (< 3s) ----------
  {
    const e2eDir = makeShortTmpDir('jsi-ok-');
    const targetApp = path.join(e2eDir, 'Jarvis.app');
    const sourceApp = path.join(e2eDir, 'NewJarvis.app');
    const backupApp = path.join(e2eDir, 'Jarvis.app.prev');
    const controlSock = path.join(e2eDir, 'c.sock');
    const manifestPath = path.join(e2eDir, PENDING_UPDATE_FILE);
    const logFile = path.join(e2eDir, 'update.log');
    assert.ok(Buffer.byteLength(controlSock) < 100, `controlSock too long: ${controlSock}`);

    try {
      const oldBin = createFakeAppBundle(targetApp, { version: '1.0.0' });
      createFakeAppBundle(sourceApp, { version: '2.0.0' });

      // Boot fake old app v1.0.0.
      const oldProc = spawn(oldBin, [controlSock], { detached: true, stdio: 'ignore' });
      oldProc.unref();
      spawnedPids.add(oldProc.pid);

      const oldHealth = await waitForControlSock(controlSock, '1.0.0', 4000);
      assert.ok(oldHealth, 'fake old app should listen on control.sock');
      const oldServerPid = oldHealth.result.pid;
      spawnedPids.add(oldServerPid);

      fs.writeFileSync(manifestPath, JSON.stringify({
        version: 1,
        summaryPt: 'atualização E2E bem-sucedida',
        summaryEn: 'successful E2E update',
        appBackupPath: backupApp,
        rolledBack: false,
      }));

      const res = await runScript(UPDATER_SCRIPT, {
        ...process.env,
        SOURCE_APP: sourceApp,
        TARGET_APP: targetApp,
        BACKUP_APP: backupApp,
        CONTROL_SOCK: controlSock,
        MANIFEST_PATH: manifestPath,
        APP_PID: String(oldServerPid),
        WAIT_TIMEOUT_SECS: '5',
        STOP_GRACE_SECS: '2',
        SKIP_CODESIGN_CHECK: '1',
        LOG_FILE: logFile,
        LAUNCH_CMD: 'nohup "$TARGET_APP/Contents/MacOS/jarvis" "$CONTROL_SOCK" </dev/null >/dev/null 2>&1 &',
      });

      assert.equal(res.code, 0, `expected exit 0, got ${res.code}\nstderr=${res.stderr}\nlog=${fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8') : ''}`);
      assert.ok(res.elapsedMs < 3500, `hot-swap should finish fast (<3.5s), took ${res.elapsedMs}ms`);
      assert.equal(isPidAlive(oldServerPid), false, 'old app process should have been stopped');
      assert.equal(fs.existsSync(backupApp), true, '.app.prev backup must exist until new app cleans it');
      assert.equal(fs.readFileSync(path.join(backupApp, 'Contents', 'version.txt'), 'utf8').trim(), '1.0.0');
      assert.equal(fs.readFileSync(path.join(targetApp, 'Contents', 'version.txt'), 'utf8').trim(), '2.0.0');

      const newHealth = await queryControlSock(controlSock, 'status');
      assert.equal(newHealth.ok, true);
      assert.equal(newHealth.result.version, '2.0.0');
      spawnedPids.add(newHealth.result.pid);

      const logText = fs.readFileSync(logFile, 'utf8');
      assert.match(logText, /UPDATE_HEALTHY/);

      // Clean up running v2.0.0 fake app and verify consumePendingUpdateReport cleans backup.
      killPidSafe(newHealth.result.pid);
      const consumed = consumePendingUpdateReport({ dataDir: e2eDir, lang: 'pt-BR', healthy: true });
      assert.equal(consumed.found, true);
      assert.equal(consumed.rolledBack, false);
      assert.equal(consumed.backupCleaned, true);
      assert.equal(fs.existsSync(backupApp), false);
    } finally {
      const alive = await queryControlSock(controlSock, 'status', {}, 300);
      if (alive?.result?.pid) killPidSafe(alive.result.pid);
      fs.rmSync(e2eDir, { recursive: true, force: true });
    }
  }

  // ---------- 12. Real Bash E2E C: Crash Auto-Rollback ----------
  {
    const e2eDir = makeShortTmpDir('jsi-rb-');
    const targetApp = path.join(e2eDir, 'Jarvis.app');
    const sourceApp = path.join(e2eDir, 'BrokenJarvis.app');
    const backupApp = path.join(e2eDir, 'Jarvis.app.prev');
    const controlSock = path.join(e2eDir, 'c.sock');
    const manifestPath = path.join(e2eDir, PENDING_UPDATE_FILE);
    const logFile = path.join(e2eDir, 'update.log');

    try {
      const oldBin = createFakeAppBundle(targetApp, { version: '1.0.0' });
      createFakeAppBundle(sourceApp, { version: '2.0.0-broken', crash: true });

      const oldProc = spawn(oldBin, [controlSock], { detached: true, stdio: 'ignore' });
      oldProc.unref();
      spawnedPids.add(oldProc.pid);

      const oldHealth = await waitForControlSock(controlSock, '1.0.0', 4000);
      assert.ok(oldHealth, 'fake old app should listen before broken update');
      const oldServerPid = oldHealth.result.pid;
      spawnedPids.add(oldServerPid);

      fs.writeFileSync(manifestPath, JSON.stringify({
        version: 1,
        summaryPt: 'versão com crash intencional',
        summaryEn: 'intentionally crashing build',
        appBackupPath: backupApp,
        rolledBack: false,
      }));

      const res = await runScript(UPDATER_SCRIPT, {
        ...process.env,
        SOURCE_APP: sourceApp,
        TARGET_APP: targetApp,
        BACKUP_APP: backupApp,
        CONTROL_SOCK: controlSock,
        MANIFEST_PATH: manifestPath,
        APP_PID: String(oldServerPid),
        WAIT_TIMEOUT_SECS: '2',
        STOP_GRACE_SECS: '2',
        SKIP_CODESIGN_CHECK: '1',
        LOG_FILE: logFile,
        LAUNCH_CMD: 'nohup "$TARGET_APP/Contents/MacOS/jarvis" "$CONTROL_SOCK" </dev/null >/dev/null 2>&1 &',
      });

      assert.equal(res.code, 2, `expected rollback exit 2, got ${res.code}\nstderr=${res.stderr}\nlog=${fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8') : ''}`);
      assert.equal(fs.existsSync(backupApp), false, 'backup should have been moved back into TARGET_APP');
      assert.equal(fs.readFileSync(path.join(targetApp, 'Contents', 'version.txt'), 'utf8').trim(), '1.0.0');

      // Restored stable v1.0.0 app must be back up and serving control.sock!
      const restoredHealth = await waitForControlSock(controlSock, '1.0.0', 4000);
      assert.ok(restoredHealth, 'restored stable app should be running after rollback');
      spawnedPids.add(restoredHealth.result.pid);

      // Manifest must record rolledBack=true with reason and timestamp.
      const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      assert.equal(manifest.rolledBack, true);
      assert.match(manifest.rollbackReason, /watchdog timeout/i);
      assert.ok(manifest.rolledBackAt);

      const consumed = consumePendingUpdateReport({ dataDir: e2eDir, lang: 'pt-BR', healthy: true });
      assert.equal(consumed.found, true);
      assert.equal(consumed.rolledBack, true);
      assert.equal(consumed.message, 'A atualização falhou ao iniciar, mas restaurei automaticamente minha versão estável anterior. Nada foi perdido.');

      killPidSafe(restoredHealth.result.pid);
    } finally {
      const alive = await queryControlSock(controlSock, 'status', {}, 300);
      if (alive?.result?.pid) killPidSafe(alive.result.pid);
      fs.rmSync(e2eDir, { recursive: true, force: true });
    }
  }

  console.log('self-improve.test.mjs: all 12 test groups passed (including real hot-swap & rollback E2E)');
} finally {
  for (const pid of spawnedPids) killPidSafe(pid);
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}
