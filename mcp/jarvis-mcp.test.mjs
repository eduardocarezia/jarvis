import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  DEFAULT_TIME_ZONE,
  parseDue,
  parseRepeat,
  resolvePaths,
  resolveTimeZone,
  TOOLS,
} from './jarvis-mcp.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER_PATH = path.join(__dirname, 'jarvis-mcp.mjs');

function makeTempHome() {
  // Use /tmp so Unix domain socket paths stay well under macOS sun_path (104 bytes).
  return fs.mkdtempSync('/tmp/jmcp-');
}

function cleanupDir(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {}
}

/** Spawns mcp/jarvis-mcp.mjs over stdio with NDJSON framing helper. */
function spawnMcp(envOverrides = {}) {
  const child = spawn(process.execPath, [SERVER_PATH], {
    env: {
      ...process.env,
      ...envOverrides,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  let stdoutBuf = '';
  let stderrBuf = '';
  const pending = new Map();
  const unsolicited = [];
  const rawLines = [];

  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');

  child.stderr.on('data', (chunk) => {
    stderrBuf += chunk;
  });

  child.stdout.on('data', (chunk) => {
    stdoutBuf += chunk;
    for (;;) {
      const nl = stdoutBuf.indexOf('\n');
      if (nl < 0) break;
      const line = stdoutBuf.slice(0, nl).trim();
      stdoutBuf = stdoutBuf.slice(nl + 1);
      if (!line) continue;
      rawLines.push(line);
      const msg = JSON.parse(line);
      if (msg.id !== undefined && pending.has(msg.id)) {
        const { resolve, timer } = pending.get(msg.id);
        clearTimeout(timer);
        pending.delete(msg.id);
        resolve(msg);
      } else {
        unsolicited.push(msg);
      }
    }
  });

  let nextId = 1;

  function request(method, params = undefined, { id = nextId++, timeoutMs = 5000 } = {}) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`Timed out waiting for response to ${method} (id=${id}). stderr=${stderrBuf}`));
      }, timeoutMs);
      pending.set(id, { resolve, timer });
      const payload = { jsonrpc: '2.0', id, method, ...(params !== undefined ? { params } : {}) };
      child.stdin.write(JSON.stringify(payload) + '\n');
    });
  }

  function notify(method, params = undefined) {
    const payload = { jsonrpc: '2.0', method, ...(params !== undefined ? { params } : {}) };
    child.stdin.write(JSON.stringify(payload) + '\n');
  }

  async function callTool(name, args = {}) {
    const res = await request('tools/call', { name, arguments: args });
    assert.equal(res.error, undefined, `Unexpected JSON-RPC error for ${name}: ${JSON.stringify(res.error)}`);
    assert.ok(Array.isArray(res.result?.content) && res.result.content.length >= 1);
    const text = res.result.content[0].text;
    return {
      raw: res.result,
      isError: Boolean(res.result.isError),
      data: JSON.parse(text),
    };
  }

  async function close() {
    child.stdin.end();
    await new Promise((resolve) => {
      if (child.exitCode !== null) return resolve();
      const t = setTimeout(() => {
        child.kill('SIGTERM');
        resolve();
      }, 2000);
      child.once('exit', () => {
        clearTimeout(t);
        resolve();
      });
    });
  }

  return {
    child,
    request,
    notify,
    callTool,
    close,
    get stderr() { return stderrBuf; },
    get unsolicited() { return unsolicited; },
    get rawLines() { return rawLines; },
  };
}

/** Starts a mock Jarvis control.sock server matching the #34/#35 contract. */
async function startMockControlSock(sockPath, initialState = {}) {
  fs.mkdirSync(path.dirname(sockPath), { recursive: true, mode: 0o700 });
  if (fs.existsSync(sockPath)) fs.unlinkSync(sockPath);

  const calls = [];
  const state = {
    facts: [
      { id: 'f111111', text: 'Eduardo builds automation tools', createdAt: 1700000000000 },
    ],
    commitments: [
      { id: 'c111111', text: 'Ship Jarvis MCP', due: Date.now() + 3600_000, createdAt: 1700000000000, status: 'open', remindedAt: null, kind: 'commitment' },
    ],
    uiLang: 'pt-BR',
    voiceMode: 'live',
    liveOpen: true,
    allowActions: true,
    skipAllow: false,
    secondBrain: null,
    ...initialState,
  };

  let seq = 200;

  const server = net.createServer((socket) => {
    let buf = '';
    socket.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      for (;;) {
        const nl = buf.indexOf('\n');
        if (nl < 0) break;
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        const req = JSON.parse(line);
        calls.push(req);
        const reply = (ok, payload) => {
          const msg = ok ? { id: req.id, ok: true, result: payload } : { id: req.id, ok: false, error: payload };
          socket.write(JSON.stringify(msg) + '\n');
        };

        const p = req.params ?? {};
        switch (req.method) {
          case 'status':
            reply(true, {
              running: true,
              pid: 42424,
              version: '0.9.0-test',
              uiLang: state.uiLang,
              ...(state.timeZone !== undefined ? { timeZone: state.timeZone } : {}),
              voiceMode: state.voiceMode,
              liveOpen: state.liveOpen,
              allowActions: state.allowActions,
              skipAllow: state.skipAllow,
              busy: false,
              look: 'orb',
              name: 'Jarvis',
              model: { provider: 'antigravity', id: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' },
              secondBrain: state.secondBrain,
              antigravity: { ok: true, bin: '/usr/local/bin/agy', version: '1.5.24', models: 20 },
              memoryCount: state.facts.length,
              commitmentsCount: state.commitments.filter((c) => c.status === 'open').length,
            });
            break;
          case 'speak':
            if (p.text === '__FORCE_ERROR__') {
              reply(false, 'speech engine busy');
            } else {
              reply(true, { spoken: true, delivered: true, via: state.liveOpen ? 'live' : 'classic' });
            }
            break;
          case 'ask':
            reply(true, { accepted: true, via: state.liveOpen ? 'live' : 'classic', busy: false });
            break;
          case 'memory_list':
            reply(true, { facts: state.facts.slice(), count: state.facts.length });
            break;
          case 'memory_add': {
            const fact = { id: `f${++seq}`, text: p.text, createdAt: Date.now() };
            state.facts.push(fact);
            reply(true, { fact, count: state.facts.length });
            break;
          }
          case 'memory_forget': {
            const matches = p.id
              ? state.facts.filter((f) => f.id === p.id)
              : state.facts.filter((f) => f.text.toLowerCase().includes(String(p.query || '').toLowerCase()));
            const drop = new Set(matches.map((f) => f.id));
            state.facts = state.facts.filter((f) => !drop.has(f.id));
            reply(true, { forgotten: matches[0] ?? null, removed: matches, count: state.facts.length });
            break;
          }
          case 'commitments_list': {
            const open = state.commitments.filter((c) => c.status === 'open');
            reply(true, { commitments: open, count: open.length, today: open, later: [] });
            break;
          }
          case 'commitments_add': {
            const commitment = {
              id: `c${++seq}`,
              text: p.text,
              due: p.due ? parseDue(p.due) : null,
              createdAt: Date.now(),
              status: 'open',
              remindedAt: null,
              kind: p.kind || 'commitment',
              ...(p.repeat ? { repeat: p.repeat } : {}),
            };
            state.commitments.push(commitment);
            reply(true, { commitment, count: state.commitments.filter((c) => c.status === 'open').length });
            break;
          }
          case 'antigravity_route': {
            if (p.request === '__SELF__') {
              reply(true, { status: 'self_improve', reason: 'self_request', confidence: 'high' });
            } else {
              reply(true, {
                status: 'ready',
                project: { name: p.project || 'glow-ai', path: '/tmp/glow-ai' },
                recommendation: 'ask_resume',
                topChat: { id: 'conv-123', title: 'Auth refactor' },
                openChats: [{ id: 'conv-123', title: 'Auth refactor' }],
                matches: [{ id: 'conv-123', title: 'Auth refactor' }],
              });
            }
            break;
          }
          case 'self_improve_start': {
            state.selfImprove = { state: 'swarm', running: true, request: p.request, autoRestart: true };
            reply(true, { ok: true, started: true, status: state.selfImprove });
            break;
          }
          case 'self_improve_status': {
            reply(true, { ok: true, status: state.selfImprove ?? { state: 'idle', running: false, autoRestart: true } });
            break;
          }
          case 'self_improve_apply': {
            state.selfImprove = { state: 'applying', running: true, autoRestart: false };
            reply(true, { ok: true, updaterPid: 55555, status: state.selfImprove });
            break;
          }
          case 'self_improve_cancel': {
            state.selfImprove = { state: 'idle', running: false, phase: 'cancelled', autoRestart: true };
            reply(true, { ok: true, cancelled: true, status: state.selfImprove });
            break;
          }
          case 'permissions': {
            reply(true, {
              handsAvailable: true,
              accessibility: true,
              screenRecording: true,
              allowActions: state.allowActions,
              skipAllow: state.skipAllow,
              ...(p.openSettings ? { openedPane: p.openSettings } : {}),
            });
            break;
          }
          case 'list_windows': {
            const all = [
              { id: 101, app: 'Google Chrome', title: 'Docs', frontApp: true },
              { id: 102, app: 'Notes', title: 'Todo', frontApp: false },
            ];
            const filt = p.app ? all.filter((w) => w.app.toLowerCase().includes(String(p.app).toLowerCase())) : all;
            reply(true, { count: filt.length, windows: filt });
            break;
          }
          case 'screenshot': {
            reply(true, {
              target: p.target || 'front',
              summary: 'Screenshot of the Google Chrome window (1280×800 px).',
              image: { data: 'SlBH', mimeType: 'image/jpeg' },
            });
            break;
          }
          case 'read_window': {
            reply(true, { target: p.target || 'front', content: 'Google Chrome — Docs\n1 button "Share"' });
            break;
          }
          case 'act_in_app': {
            reply(true, { target: p.target || 'front', foreground: p.foreground !== false, result: 'In Google Chrome: clicked "Share".' });
            break;
          }
          case 'window': {
            reply(true, { action: p.action, target: p.target || 'front', result: `${p.target || 'front'}: ${p.action} applied [0,38,756,874].` });
            break;
          }
          case 'send_agent': {
            reply(true, { title: p.title, result: `Started a1 "${p.title}" (${p.type || 'operator'}, returns ${p.returns || 'answer'}).` });
            break;
          }
          case 'open_target': {
            reply(true, { target: p.target, result: `Opened ${p.target}.` });
            break;
          }
          case 'draw': {
            reply(true, { result: 'Drew a ring.' });
            break;
          }
          default:
            reply(false, `unknown method: ${req.method}`);
        }
      }
    });
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(sockPath, resolve);
  });
  fs.chmodSync(sockPath, 0o600);

  return {
    calls,
    state,
    close: () => new Promise((resolve) => {
      server.close(() => {
        try { fs.unlinkSync(sockPath); } catch {}
        resolve();
      });
    }),
  };
}

// ---------- Unit tests ----------

test('pure helpers: DEFAULT_TIME_ZONE, resolveTimeZone, parseDue, parseRepeat, resolvePaths', () => {
  assert.equal(DEFAULT_TIME_ZONE, 'America/Sao_Paulo');
  assert.equal(resolveTimeZone(undefined), 'America/Sao_Paulo');
  assert.equal(resolveTimeZone(null), 'America/Sao_Paulo');
  assert.equal(resolveTimeZone(''), 'America/Sao_Paulo');
  assert.equal(resolveTimeZone('   '), 'America/Sao_Paulo');
  assert.equal(resolveTimeZone(123), 'America/Sao_Paulo');
  assert.equal(resolveTimeZone('Invalid/Timezone'), 'America/Sao_Paulo');
  assert.equal(resolveTimeZone('America/Sao_Paulo'), 'America/Sao_Paulo');
  assert.equal(resolveTimeZone('  America/Recife  '), 'America/Recife');

  const now = 1_700_000_000_000;
  assert.equal(parseDue('', now), null);
  assert.equal(parseDue('in 10m', now), now + 600_000);
  assert.equal(parseDue('in 1h30m', now), now + 5_400_000);
  assert.equal(parseDue('not-a-date', now), undefined);
  assert.ok(typeof parseDue('2026-12-20T09:30', now) === 'number');

  assert.deepEqual(parseRepeat('daily'), { spec: 'daily', rule: { days: 1 } });
  assert.deepEqual(parseRepeat('weekdays'), { spec: 'weekdays', rule: { days: 1, on: [1, 2, 3, 4, 5] } });
  assert.deepEqual(parseRepeat('mon,wed,fri'), { spec: 'mon,wed,fri', rule: { days: 1, on: [1, 3, 5] } });
  assert.equal(parseRepeat('every 1 minute'), undefined);
  assert.equal(parseRepeat('gibberish'), undefined);

  const tmp = makeTempHome();
  try {
    const p = resolvePaths({ JARVIS_DATA_DIR: tmp });
    assert.equal(p.dir, path.join(tmp, 'Jarvis', 'Data'));
    assert.equal(p.sock, path.join(tmp, 'Jarvis', 'Data', 'control.sock'));
    assert.equal(p.config, path.join(tmp, 'Jarvis', 'Data', 'settings.json'));
  } finally {
    cleanupDir(tmp);
  }
});

// ---------- Protocol & stdio framing tests ----------

test('MCP protocol handshake, tools/list metadata, notifications, and error codes (NDJSON)', async () => {
  const tmp = makeTempHome();
  const mcp = spawnMcp({ JARVIS_DATA_DIR: tmp });
  try {
    const init = await mcp.request('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'test-client', version: '0.1.0' },
    });
    assert.equal(init.jsonrpc, '2.0');
    assert.equal(init.result.protocolVersion, '2025-06-18');
    assert.equal(init.result.serverInfo.name, 'jarvis');
    assert.ok(init.result.capabilities.tools);

    // Notification must not emit a response.
    mcp.notify('notifications/initialized');

    const pong = await mcp.request('ping');
    assert.deepEqual(pong.result, {});
    assert.equal(mcp.unsolicited.length, 0);

    const resources = await mcp.request('resources/list');
    assert.deepEqual(resources.result, { resources: [] });

    const prompts = await mcp.request('prompts/list');
    assert.deepEqual(prompts.result, { prompts: [] });

    const list = await mcp.request('tools/list');
    const names = list.result.tools.map((t) => t.name);
    assert.equal(names.length, 21);
    assert.deepEqual(names, TOOLS.map((t) => t.name));

    const expectedReadOnly = new Set([
      'jarvis_status',
      'jarvis_memory_list',
      'jarvis_commitments_list',
      'jarvis_second_brain_info',
      'jarvis_list_windows',
      'jarvis_permissions',
      'jarvis_screenshot',
      'jarvis_read_window',
      'jarvis_route_antigravity',
    ]);
    for (const tool of list.result.tools) {
      assert.equal(tool.inputSchema.type, 'object');
      assert.equal(Boolean(tool.annotations?.readOnlyHint), expectedReadOnly.has(tool.name), `readOnlyHint mismatch on ${tool.name}`);
    }

    const unknownMethod = await mcp.request('nonexistent/method');
    assert.equal(unknownMethod.error.code, -32601);

    const unknownTool = await mcp.request('tools/call', { name: 'jarvis_does_not_exist', arguments: {} });
    assert.equal(unknownTool.error.code, -32602);

    // Every single stdout line must have been valid JSON-RPC.
    assert.ok(mcp.rawLines.length >= 6);
    assert.equal(mcp.stderr, '');
  } finally {
    await mcp.close();
    cleanupDir(tmp);
  }
});

test('MCP stdio Content-Length framing with multi-byte UTF-8 PT-BR payload', async () => {
  const tmp = makeTempHome();
  const child = spawn(process.execPath, [SERVER_PATH], {
    env: { ...process.env, JARVIS_DATA_DIR: tmp },
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  try {
    const sendLsp = (obj) => {
      const json = JSON.stringify(obj);
      const len = Buffer.byteLength(json, 'utf8');
      const frame = Buffer.from(`Content-Length: ${len}\r\n\r\n${json}`, 'utf8');
      // Split right inside the UTF-8 payload to test chunk reassembly.
      const splitAt = Math.floor(frame.length / 2);
      child.stdin.write(frame.subarray(0, splitAt));
      child.stdin.write(frame.subarray(splitAt));
    };

    const chunks = [];
    child.stdout.on('data', (c) => chunks.push(c));

    sendLsp({
      jsonrpc: '2.0',
      id: 0,
      method: 'initialize',
      params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'lsp', version: '1' } },
    });
    sendLsp({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'jarvis_memory_add', arguments: { text: 'Reunião com João às 15h — café e revisão 🚀' } },
    });

    child.stdin.end();
    await new Promise((resolve) => child.once('exit', resolve));

    const out = Buffer.concat(chunks);
    const decoded = [];
    let offset = 0;
    while (offset < out.length) {
      const headerEnd = out.indexOf('\r\n\r\n', offset);
      assert.ok(headerEnd > offset, `Expected Content-Length header at offset ${offset}`);
      const header = out.subarray(offset, headerEnd).toString('ascii');
      const m = /^Content-Length: (\d+)$/i.exec(header);
      assert.ok(m, `Bad header: ${header}`);
      const len = Number(m[1]);
      const bodyStart = headerEnd + 4;
      const body = out.subarray(bodyStart, bodyStart + len).toString('utf8');
      decoded.push(JSON.parse(body));
      offset = bodyStart + len;
    }

    assert.equal(decoded.length, 2);
    const byId = new Map(decoded.map((m) => [m.id, m]));
    assert.equal(byId.get(0).result.protocolVersion, '2024-11-05');
    const added = JSON.parse(byId.get(2).result.content[0].text);
    assert.equal(added.source, 'disk');
    assert.equal(added.fact.text, 'Reunião com João às 15h — café e revisão 🚀');
  } finally {
    cleanupDir(tmp);
  }
});

// ---------- Offline disk-fallback E2E tests ----------

test('offline disk fallback: status, memory CRUD, commitments CRUD, second brain, speak/ask, windows', async () => {
  const tmp = makeTempHome();
  const dataDir = path.join(tmp, 'Jarvis', 'Data');
  const brainRoot = path.join(tmp, 'SecondBrain');
  const jarvisSkills = path.join(tmp, 'Jarvis', 'Skills', 'custom-skill');

  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(path.join(brainRoot, '_context'), { recursive: true });
  fs.mkdirSync(path.join(brainRoot, 'projects', 'glow'), { recursive: true });
  fs.mkdirSync(path.join(brainRoot, '_research'), { recursive: true });
  fs.mkdirSync(path.join(brainRoot, '_raw'), { recursive: true });
  fs.mkdirSync(path.join(brainRoot, '.agents', 'skills', 'deploy-check'), { recursive: true });
  fs.mkdirSync(jarvisSkills, { recursive: true });

  fs.writeFileSync(path.join(brainRoot, 'AGENTS.md'), '# Rules\nBe crisp.\n');
  fs.writeFileSync(path.join(brainRoot, '_context', 'index.md'), '# Index\n');
  fs.writeFileSync(path.join(brainRoot, 'projects', 'index.md'), '# Projects\n');
  fs.writeFileSync(path.join(brainRoot, '_research', 'mcp-notes.md'), '# Notes\n');
  fs.writeFileSync(path.join(brainRoot, '_raw', 'transcript.txt'), 'raw');
  fs.writeFileSync(path.join(brainRoot, '.agents', 'skills', 'deploy-check', 'SKILL.md'), '# deploy-check');
  fs.writeFileSync(path.join(jarvisSkills, 'SKILL.md'), '# custom-skill');

  fs.writeFileSync(path.join(dataDir, 'settings.json'), JSON.stringify({
    voiceMode: 'classic',
    allowActions: true,
    skipAllow: false,
    secondBrain: { root: brainRoot },
  }, null, 2));

  // Create a fake jarvis-hands binary to test jarvis_list_windows safely.
  const fakeHands = path.join(tmp, 'fake-jarvis-hands');
  fs.writeFileSync(fakeHands, `#!/bin/sh
if [ "$1" = "windows" ]; then
  echo '{"ok":true,"windows":[{"id":101,"app":"Antigravity","title":"Jarvis","bounds":[0,0,1200,800],"frontApp":true},{"id":102,"app":"Finder","title":"Downloads","bounds":[100,100,800,600]}]}'
else
  echo '{"ok":false,"error":"unexpected arg"}'
fi
`, { mode: 0o755 });

  const mcp = spawnMcp({
    JARVIS_DATA_DIR: tmp,
    JARVIS_HANDS_PATH: fakeHands,
  });

  try {
    await mcp.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'offline-test', version: '1' } });
    mcp.notify('notifications/initialized');

    // 1. jarvis_status offline
    const st = await mcp.callTool('jarvis_status');
    assert.equal(st.isError, false);
    assert.equal(st.data.running, false);
    assert.equal(st.data.source, 'disk');
    assert.equal(st.data.uiLang, 'pt-BR');
    assert.equal(st.data.timeZone, 'America/Sao_Paulo');
    assert.equal(st.data.voiceMode, 'classic');
    assert.equal(st.data.liveOpen, false);
    assert.equal(st.data.allowActions, true);
    assert.equal(st.data.memoryCount, 0);
    assert.equal(st.data.commitmentsCount, 0);
    assert.equal(st.data.secondBrain.root, brainRoot);

    // 2. speak & ask offline must return isError suggesting jarvis_launch
    const sp = await mcp.callTool('jarvis_speak', { text: 'Oi!' });
    assert.equal(sp.isError, true);
    assert.match(sp.data.error, /jarvis_launch/);

    const ask = await mcp.callTool('jarvis_ask', { prompt: 'What is on my screen?' });
    assert.equal(ask.isError, true);
    assert.match(ask.data.error, /jarvis_launch/);

    // 3. memory add + dedup + list + forget (ambiguous vs id)
    const m1 = await mcp.callTool('jarvis_memory_add', { text: 'Prefers PT-BR interface' });
    assert.equal(m1.isError, false);
    assert.equal(m1.data.source, 'disk');
    assert.match(m1.data.fact.id, /^f[0-9a-f]{6}$/);

    const m1Dup = await mcp.callTool('jarvis_memory_add', { text: 'prefers pt-br interface!' });
    assert.equal(m1Dup.data.fact.id, m1.data.fact.id);
    assert.equal(m1Dup.data.count, 1);

    const m2 = await mcp.callTool('jarvis_memory_add', { text: 'Prefers dark mode in Antigravity' });
    assert.equal(m2.data.count, 2);

    const mList = await mcp.callTool('jarvis_memory_list');
    assert.equal(mList.data.source, 'disk');
    assert.equal(mList.data.count, 2);

    // Verify 0o600 permissions on memory.json
    const memStat = fs.statSync(path.join(dataDir, 'memory.json'));
    assert.equal(memStat.mode & 0o777, 0o600);

    // Ambiguous query returns matches without deleting
    const amb = await mcp.callTool('jarvis_memory_forget', { query: 'prefers' });
    assert.equal(amb.isError, false);
    assert.equal(amb.data.ambiguous, true);
    assert.equal(amb.data.removed.length, 0);
    assert.equal(amb.data.matches.length, 2);

    // Exact id deletes cleanly
    const del = await mcp.callTool('jarvis_memory_forget', { id: m1.data.fact.id });
    assert.equal(del.data.forgotten.id, m1.data.fact.id);
    assert.equal(del.data.count, 1);

    // 4. commitments add + list + validation
    const badDue = await mcp.callTool('jarvis_commitments_add', { text: 'Bad date', due: 'tomorrow-ish' });
    assert.equal(badDue.isError, true);

    const badRepeatNoDue = await mcp.callTool('jarvis_commitments_add', { text: 'Repeat no due', repeat: 'daily' });
    assert.equal(badRepeatNoDue.isError, true);

    const c1 = await mcp.callTool('jarvis_commitments_add', {
      text: 'Revisar deploy do Jarvis',
      due: 'in 30m',
      repeat: 'daily',
      kind: 'reminder',
    });
    assert.equal(c1.isError, false);
    assert.equal(c1.data.source, 'disk');
    assert.equal(c1.data.commitment.kind, 'reminder');
    assert.equal(c1.data.commitment.repeat, 'daily');
    assert.equal(c1.data.count, 1);

    const cList = await mcp.callTool('jarvis_commitments_list');
    assert.equal(cList.data.source, 'disk');
    assert.equal(cList.data.count, 1);
    assert.equal(cList.data.commitments[0].text, 'Revisar deploy do Jarvis');

    // 5. second brain info
    const sb = await mcp.callTool('jarvis_second_brain_info');
    assert.equal(sb.isError, false);
    assert.equal(sb.data.configured, true);
    assert.equal(sb.data.root, brainRoot);
    assert.equal(sb.data.rulesFile, path.join(brainRoot, 'AGENTS.md'));
    assert.ok(sb.data.sections.context.entries.some((e) => e.name === 'index.md'));
    assert.ok(sb.data.sections.projects.entries.some((e) => e.name === 'glow' && e.type === 'dir'));
    assert.ok(sb.data.sections.research.entries.some((e) => e.name === 'mcp-notes.md'));
    assert.ok(sb.data.sections.skills.skills.some((s) => s.name === 'deploy-check' && s.skillFile?.endsWith('SKILL.md')));
    assert.ok(sb.data.jarvisSkills.skills.some((s) => s.name === 'custom-skill'));

    // 6. jarvis_list_windows (all + filtered)
    const wAll = await mcp.callTool('jarvis_list_windows');
    assert.equal(wAll.isError, false);
    assert.equal(wAll.data.count, 2);

    const wFiltered = await mcp.callTool('jarvis_list_windows', { app: 'antigravity' });
    assert.equal(wFiltered.isError, false);
    assert.equal(wFiltered.data.count, 1);
    assert.equal(wFiltered.data.windows[0].app, 'Antigravity');
  } finally {
    await mcp.close();
    cleanupDir(tmp);
  }
});

// ---------- Online mock control.sock E2E tests ----------

test('online control.sock mode: status, launch (alreadyRunning), speak, ask, memory, commitments', async () => {
  const tmp = makeTempHome();
  const sockPath = path.join(tmp, 'Jarvis', 'Data', 'control.sock');
  const mock = await startMockControlSock(sockPath);
  const mcp = spawnMcp({ JARVIS_DATA_DIR: tmp });

  try {
    await mcp.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'online-test', version: '1' } });
    mcp.notify('notifications/initialized');

    // 1. status over control.sock
    const st = await mcp.callTool('jarvis_status');
    assert.equal(st.isError, false);
    assert.equal(st.data.running, true);
    assert.equal(st.data.source, 'control.sock');
    assert.equal(st.data.pid, 42424);
    assert.equal(st.data.uiLang, 'pt-BR');
    assert.equal(st.data.timeZone, 'America/Sao_Paulo');
    assert.equal(st.data.voiceMode, 'live');
    assert.equal(st.data.liveOpen, true);
    assert.equal(st.data.allowActions, true);
    assert.equal(st.data.antigravity.ok, true);
    assert.equal(st.data.memoryCount, 1);
    assert.equal(st.data.commitmentsCount, 1);

    // 2. launch detects alreadyRunning without calling `open`
    const launch = await mcp.callTool('jarvis_launch', { wait: true });
    assert.equal(launch.isError, false);
    assert.equal(launch.data.alreadyRunning, true);
    assert.equal(launch.data.running, true);

    // 3. speak (ok + error propagation without silent fallback)
    const sp = await mcp.callTool('jarvis_speak', { text: 'Olá do Antigravity!', mood: 'happy' });
    assert.equal(sp.isError, false);
    assert.equal(sp.data.source, 'control.sock');
    assert.equal(sp.data.spoken, true);
    assert.equal(sp.data.via, 'live');

    const spErr = await mcp.callTool('jarvis_speak', { text: '__FORCE_ERROR__' });
    assert.equal(spErr.isError, true);
    assert.equal(spErr.data.running, true);
    assert.match(spErr.data.error, /speech engine busy/);

    // 4. ask
    const ask = await mcp.callTool('jarvis_ask', { prompt: 'Check the active Chrome tab' });
    assert.equal(ask.isError, false);
    assert.equal(ask.data.accepted, true);
    assert.equal(ask.data.via, 'live');

    // 5. memory list / add / forget over control.sock
    const mList = await mcp.callTool('jarvis_memory_list');
    assert.equal(mList.data.source, 'control.sock');
    assert.equal(mList.data.count, 1);

    const mAdd = await mcp.callTool('jarvis_memory_add', { text: 'Lives in Brazil' });
    assert.equal(mAdd.data.source, 'control.sock');
    assert.equal(mAdd.data.count, 2);

    const mForget = await mcp.callTool('jarvis_memory_forget', { id: mAdd.data.fact.id });
    assert.equal(mForget.data.source, 'control.sock');
    assert.equal(mForget.data.forgotten.id, mAdd.data.fact.id);
    assert.equal(mForget.data.count, 1);

    // 6. commitments list / add over control.sock
    const cList = await mcp.callTool('jarvis_commitments_list');
    assert.equal(cList.data.source, 'control.sock');
    assert.equal(cList.data.count, 1);

    const cAdd = await mcp.callTool('jarvis_commitments_add', {
      text: 'Testar Gemini Live em PT-BR',
      due: 'in 15m',
    });
    assert.equal(cAdd.data.source, 'control.sock');
    assert.equal(cAdd.data.count, 2);

    // 7. jarvis_route_antigravity over control.sock
    const routed = await mcp.callTool('jarvis_route_antigravity', {
      request: 'Fix login bug in glow-ai',
      project: 'glow-ai',
    });
    assert.equal(routed.isError, false);
    assert.equal(routed.data.source, 'control.sock');
    assert.equal(routed.data.status, 'ready');
    assert.equal(routed.data.project.name, 'glow-ai');
    assert.equal(routed.data.recommendation, 'ask_resume');
    assert.equal(routed.data.topChat.id, 'conv-123');

    // 8. jarvis_self_improve over control.sock (status, start, apply, cancel + validation)
    const siMissing = await mcp.callTool('jarvis_self_improve', { action: 'start' });
    assert.equal(siMissing.isError, true);
    assert.match(siMissing.data.error, /request.*required/i);

    const siStatus = await mcp.callTool('jarvis_self_improve', { action: 'status' });
    assert.equal(siStatus.isError, false);
    assert.equal(siStatus.data.status.state, 'idle');

    const siStart = await mcp.callTool('jarvis_self_improve', { action: 'start', request: 'Melhorar resposta de voz' });
    assert.equal(siStart.isError, false);
    assert.equal(siStart.data.started, true);
    assert.equal(siStart.data.status.state, 'swarm');

    const siApply = await mcp.callTool('jarvis_self_improve', { action: 'apply' });
    assert.equal(siApply.isError, false);
    assert.equal(siApply.data.updaterPid, 55555);
    assert.equal(siApply.data.status.state, 'applying');

    const siCancel = await mcp.callTool('jarvis_self_improve', { action: 'cancel' });
    assert.equal(siCancel.isError, false);
    assert.equal(siCancel.data.cancelled, true);
    assert.equal(siCancel.data.status.state, 'idle');

    // Verify methods actually hit the mock socket
    const methods = mock.calls.map((c) => c.method);
    assert.ok(methods.includes('status'));
    assert.ok(methods.includes('speak'));
    assert.ok(methods.includes('ask'));
    assert.ok(methods.includes('memory_list'));
    assert.ok(methods.includes('memory_add'));
    assert.ok(methods.includes('memory_forget'));
    assert.ok(methods.includes('commitments_list'));
    assert.ok(methods.includes('commitments_add'));
    assert.ok(methods.includes('antigravity_route'));
    assert.ok(methods.includes('self_improve_status'));
    assert.ok(methods.includes('self_improve_start'));
    assert.ok(methods.includes('self_improve_apply'));
    assert.ok(methods.includes('self_improve_cancel'));
  } finally {
    await mcp.close();
    await mock.close();
    cleanupDir(tmp);
  }
});

test('edge cases: malformed JSON recovery, all:true forget, newer memory.json read-only guard, unconfigured second brain', async () => {
  const tmp = makeTempHome();
  const dataDir = path.join(tmp, 'Jarvis', 'Data');
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });

  const mcp = spawnMcp({ JARVIS_DATA_DIR: tmp });
  try {
    await mcp.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'edge', version: '1' } });
    mcp.notify('notifications/initialized');

    // Malformed JSON line yields -32700 parse error and server keeps serving subsequent requests
    mcp.child.stdin.write('{not valid json\n');
    const pong = await mcp.request('ping');
    assert.deepEqual(pong.result, {});
    assert.ok(mcp.unsolicited.some((m) => m.error?.code === -32700));

    // Unconfigured second brain returns configured: false cleanly
    const sb = await mcp.callTool('jarvis_second_brain_info');
    assert.equal(sb.isError, false);
    assert.equal(sb.data.configured, false);
    assert.equal(sb.data.root, null);

    // Forget multiple facts with all: true
    await mcp.callTool('jarvis_memory_add', { text: 'Project alpha note 1' });
    await mcp.callTool('jarvis_memory_add', { text: 'Project alpha note 2' });
    const forgetAll = await mcp.callTool('jarvis_memory_forget', { query: 'project alpha', all: true });
    assert.equal(forgetAll.isError, false);
    assert.equal(forgetAll.data.removed.length, 2);
    assert.equal(forgetAll.data.count, 0);

    // Newer memory.json version > 1 must never be overwritten offline
    fs.writeFileSync(path.join(dataDir, 'memory.json'), JSON.stringify({ version: 2, commitments: [], facts: [{ id: 'f000001', text: 'future' }] }));
    const blocked = await mcp.callTool('jarvis_memory_add', { text: 'Should fail safely' });
    assert.equal(blocked.isError, true);
    assert.match(blocked.data.error, /newer schema version 2/);
    const stillV2 = JSON.parse(fs.readFileSync(path.join(dataDir, 'memory.json'), 'utf8'));
    assert.equal(stillV2.version, 2);

    // Offline jarvis_route_antigravity and jarvis_self_improve return clean running:false errors
    const routeOff = await mcp.callTool('jarvis_route_antigravity', { request: 'Fix auth' });
    assert.equal(routeOff.isError, true);
    assert.equal(routeOff.data.running, false);
    assert.match(routeOff.data.error, /jarvis_launch/);

    const siOff = await mcp.callTool('jarvis_self_improve', { action: 'status' });
    assert.equal(siOff.isError, true);
    assert.equal(siOff.data.running, false);
    assert.match(siOff.data.error, /jarvis_launch/);
  } finally {
    await mcp.close();
    cleanupDir(tmp);
  }
});

test('timezone default: America/Sao_Paulo in offline and online modes even when spawned with TZ=UTC', async () => {
  const tmp = makeTempHome();
  const sockPath = path.join(tmp, 'Jarvis', 'Data', 'control.sock');

  // 1. Offline under TZ=UTC: reports America/Sao_Paulo and parses local due times in Brasília (UTC-3).
  const mcpOffline = spawnMcp({ JARVIS_DATA_DIR: tmp, TZ: 'UTC' });
  try {
    await mcpOffline.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'tz-offline', version: '1' } });
    mcpOffline.notify('notifications/initialized');

    const stOff = await mcpOffline.callTool('jarvis_status');
    assert.equal(stOff.isError, false);
    assert.equal(stOff.data.source, 'disk');
    assert.equal(stOff.data.timeZone, 'America/Sao_Paulo');

    const added = await mcpOffline.callTool('jarvis_commitments_add', {
      text: 'Reunião em Brasília',
      due: '2026-06-15',
    });
    assert.equal(added.isError, false);
    assert.equal(added.data.commitment.due, Date.parse('2026-06-15T13:00:00.000Z'));
  } finally {
    await mcpOffline.close();
  }

  // 2. Online under TZ=UTC: defaults to America/Sao_Paulo when sidecar omits timeZone, and preserves explicit sidecar timeZone.
  const mock = await startMockControlSock(sockPath);
  const mcpOnline = spawnMcp({ JARVIS_DATA_DIR: tmp, TZ: 'UTC' });
  try {
    await mcpOnline.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'tz-online', version: '1' } });
    mcpOnline.notify('notifications/initialized');

    const stDefault = await mcpOnline.callTool('jarvis_status');
    assert.equal(stDefault.isError, false);
    assert.equal(stDefault.data.source, 'control.sock');
    assert.equal(stDefault.data.timeZone, 'America/Sao_Paulo');

    mock.state.timeZone = 'America/Manaus';
    const stFromSidecar = await mcpOnline.callTool('jarvis_status');
    assert.equal(stFromSidecar.isError, false);
    assert.equal(stFromSidecar.data.source, 'control.sock');
    assert.equal(stFromSidecar.data.timeZone, 'America/Manaus');
  } finally {
    await mcpOnline.close();
    await mock.close();
    cleanupDir(tmp);
  }
});

test('desktop control MCP tools route through control.sock with TCC inheritance and image output', async () => {
  const tmp = makeTempHome();
  const sockPath = path.join(tmp, 'Jarvis', 'Data', 'control.sock');
  const mock = await startMockControlSock(sockPath);
  const mcp = spawnMcp({ JARVIS_DATA_DIR: tmp });
  try {
    await mcp.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'desktop-test', version: '1' } });
    mcp.notify('notifications/initialized');

    const perms = await mcp.callTool('jarvis_permissions', { openSettings: 'accessibility' });
    assert.equal(perms.isError, false);
    assert.equal(perms.data.accessibility, true);
    assert.equal(perms.data.screenRecording, true);
    assert.equal(perms.data.openedPane, 'accessibility');

    const wins = await mcp.callTool('jarvis_list_windows', { app: 'chrome' });
    assert.equal(wins.isError, false);
    assert.equal(wins.data.source, 'control.sock');
    assert.equal(wins.data.count, 1);
    assert.equal(wins.data.windows[0].app, 'Google Chrome');

    const shotRaw = await mcp.request('tools/call', { name: 'jarvis_screenshot', arguments: { target: 'Google Chrome' } });
    assert.equal(Boolean(shotRaw.result.isError), false);
    assert.equal(shotRaw.result.content.length, 2);
    assert.equal(shotRaw.result.content[1].type, 'image');
    assert.equal(shotRaw.result.content[1].data, 'SlBH');
    assert.equal(shotRaw.result.content[1].mimeType, 'image/jpeg');

    const readWin = await mcp.callTool('jarvis_read_window', { target: 'Google Chrome' });
    assert.equal(readWin.isError, false);
    assert.match(readWin.data.content, /Share/);

    const acted = await mcp.callTool('jarvis_act_in_app', {
      target: 'Google Chrome',
      foreground: true,
      steps: [{ do: 'click_text', text: 'Share' }],
    });
    assert.equal(acted.isError, false);
    assert.equal(acted.data.foreground, true);
    assert.match(acted.data.result, /clicked "Share"/);

    // Shorthand alias normalization: { action: "click", element: 10 } auto-wraps & normalizes without error.
    const actedAlias = await mcp.callTool('jarvis_act_in_app', {
      action: 'click',
      element: 10,
      foreground: true,
    });
    assert.equal(actedAlias.isError, false);
    const lastActReq = mock.calls.filter((r) => r.method === 'act_in_app').at(-1);
    assert.deepEqual(lastActReq.params.steps, [{ do: 'click', id: 10 }]);

    const opened = await mcp.callTool('jarvis_open', { target: 'Notes' });
    assert.equal(opened.isError, false);
    assert.match(opened.data.result, /Opened Notes/);

    const drawn = await mcp.callTool('jarvis_draw', { beats: [{ say: 'Aqui', marks: [{ kind: 'ring', at: { text: 'Share' } }] }] });
    assert.equal(drawn.isError, false);
    assert.match(drawn.data.result, /Drew a ring/);

    const winRes = await mcp.callTool('jarvis_window', { action: 'side_by_side', target: 'Antigravity', other_target: 'Google Chrome' });
    assert.equal(winRes.isError, false);
    assert.equal(winRes.data.action, 'side_by_side');
    assert.match(winRes.data.result, /side_by_side applied/);

    const agentRes = await mcp.callTool('jarvis_send_agent', {
      type: 'operator',
      title: 'Preencher formulário',
      brief: 'Abra o Docs e preencha os 5 campos.',
      returns: 'answer',
    });
    assert.equal(agentRes.isError, false);
    assert.match(agentRes.data.result, /Started a1/);
  } finally {
    await mcp.close();
    await mock.close();
    cleanupDir(tmp);
  }
});
