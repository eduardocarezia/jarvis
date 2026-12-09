// Unit tests for antigravity.mjs: binary resolution (including minimal Finder PATH), model catalog parsing,
// read-only vs write CLI arguments, error mapping, probing, NDJSON stream mapping, multi-turn resume,
// dynamic allowActions toggle, abort cleanup, and clean env isolation. Run: npm test
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { agentEvents } from '../agentstream.mjs';
import {
  ANTIGRAVITY_MODELS,
  AntigravityAgent,
  READONLY_SETTINGS,
  agyArgs,
  agyError,
  agyModels,
  defaultAgyModel,
  mapToolName,
  parseModels,
  probeAgy,
  resolveAgy,
} from '../antigravity.mjs';

const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-agy-test-')));

try {
  // ---------- 1. resolveAgy ----------
  {
    const fakeHome = path.join(tmp, 'home');
    const localBin = path.join(fakeHome, '.local', 'bin');
    fs.mkdirSync(localBin, { recursive: true });
    const homeAgy = path.join(localBin, 'agy');
    fs.writeFileSync(homeAgy, '#!/bin/sh\n', { mode: 0o755 });

    // Minimal macOS Finder/Spotlight PATH resolves $HOME/.local/bin/agy.
    assert.deepEqual(
      resolveAgy({ PATH: '/usr/bin:/bin:/usr/sbin:/sbin', HOME: fakeHome }, { platform: 'darwin' }),
      { bin: homeAgy, args: [] },
    );

    // PATH takes precedence when agy is present on PATH.
    const customBin = path.join(tmp, 'custom-bin');
    fs.mkdirSync(customBin, { recursive: true });
    const pathAgy = path.join(customBin, 'agy');
    fs.writeFileSync(pathAgy, '#!/bin/sh\n', { mode: 0o755 });
    assert.deepEqual(
      resolveAgy({ PATH: `${customBin}:/usr/bin:/bin`, HOME: fakeHome }, { platform: 'darwin' }),
      { bin: pathAgy, args: [] },
    );

    // Non-executable file is ignored; falls back to /opt/homebrew/bin/agy then /usr/local/bin/agy.
    const nonExec = path.join(tmp, 'noexec-bin');
    fs.mkdirSync(nonExec, { recursive: true });
    fs.writeFileSync(path.join(nonExec, 'agy'), 'not executable', { mode: 0o644 });
    assert.deepEqual(
      resolveAgy(
        { PATH: `${nonExec}:/usr/bin:/bin`, HOME: path.join(tmp, 'empty-home') },
        { platform: 'darwin', isExecutable: (p) => p === '/opt/homebrew/bin/agy' },
      ),
      { bin: '/opt/homebrew/bin/agy', args: [] },
    );
    assert.deepEqual(
      resolveAgy(
        { PATH: '/usr/bin:/bin', HOME: path.join(tmp, 'empty-home') },
        { platform: 'darwin', isExecutable: (p) => p === '/usr/local/bin/agy' },
      ),
      { bin: '/usr/local/bin/agy', args: [] },
    );
    assert.deepEqual(
      resolveAgy(
        { PATH: '/usr/bin:/bin', HOME: path.join(tmp, 'empty-home') },
        { platform: 'darwin', isExecutable: () => false },
      ),
      { bin: 'agy', args: [] },
    );

    // Windows resolution checks PATH then LOCALAPPDATA.
    assert.deepEqual(
      resolveAgy(
        { PATH: 'C:\\Windows\\System32', LOCALAPPDATA: 'C:\\Users\\Ed\\AppData\\Local', USERPROFILE: 'C:\\Users\\Ed' },
        { platform: 'win32', isExecutable: (p) => p === path.join('C:\\Users\\Ed\\AppData\\Local', 'Antigravity', 'agy.exe') },
      ),
      { bin: path.join('C:\\Users\\Ed\\AppData\\Local', 'Antigravity', 'agy.exe'), args: [] },
    );
  }

  // ---------- 2. parseModels & agyModels ----------
  {
    const piped = [
      'gemini-4-neon-high\tGemini 4 Neon (High)',
      'gemini-4-carbon-low\tGemini 4 Carbon (Low)',
      'claude-opus-5-5-high\tClaude Opus 5.5 (High)',
      'gemini-4-carbon-low\tDuplicate Ignored',
      '',
    ].join('\n');
    assert.deepEqual(parseModels(piped), [
      { id: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' },
      { id: 'gemini-4-carbon-low', name: 'Gemini 4 Carbon (Low)' },
      { id: 'claude-opus-5-5-high', name: 'Claude Opus 5.5 (High)' },
    ]);

    // TTY output with spinner prefix and ANSI colors on the first line.
    const tty = '\r\x1b[36m⠋ Fetching available models...\x1b[0m\r\x1b[36m⠙ Fetching available models...\x1b[0m\rgemini-4-neon-high             Gemini 4 Neon (High)\r\ngemini-pro-orchestrator        Orchestrator (Carbon)\r\n';
    assert.deepEqual(parseModels(tty), [
      { id: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' },
      { id: 'gemini-pro-orchestrator', name: 'Orchestrator (Carbon)' },
    ]);

    assert.equal(agyModels(null), ANTIGRAVITY_MODELS);
    assert.equal(agyModels({ ok: true }), ANTIGRAVITY_MODELS);
    const custom = [{ id: 'custom-1', name: 'Custom 1' }];
    assert.deepEqual(agyModels({ ok: true, models: custom }), custom);

    // defaultAgyModel preference order: carbon-medium -> neon-medium -> first gemini-* -> first model.
    assert.equal(defaultAgyModel(null), 'gemini-4-carbon-medium');
    assert.equal(defaultAgyModel({ ok: true, models: [{ id: 'claude-opus-5-5-high', name: 'Opus' }, { id: 'gemini-4-neon-medium', name: 'Neon Med' }] }), 'gemini-4-neon-medium');
    assert.equal(defaultAgyModel({ ok: true, models: [{ id: 'claude-opus-5-5-high', name: 'Opus' }, { id: 'gemini-4-hydrogen-low', name: 'H Low' }] }), 'gemini-4-hydrogen-low');
    assert.equal(defaultAgyModel({ ok: true, models: [{ id: 'claude-sonnet-5-5-medium', name: 'Sonnet' }] }), 'claude-sonnet-5-5-medium');
  }

  // ---------- 3. agyArgs ----------
  {
    const ro = agyArgs({ model: 'gemini-4-carbon-low', write: false });
    assert.ok(ro.includes('--output-format') && ro[ro.indexOf('--output-format') + 1] === 'stream-json');
    assert.ok(ro.includes('--disable-slash-commands'));
    assert.ok(!ro.includes('--dangerously-skip-permissions'), 'read-only never skips permissions');
    assert.equal(ro[ro.indexOf('--settings') + 1], READONLY_SETTINGS);
    const parsedRo = JSON.parse(READONLY_SETTINGS);
    assert.deepEqual(parsedRo.permissions.deny, ['write_file(*)', 'command(*)', 'execute_url(*)', 'download_url(*)']);
    assert.equal(ro[ro.indexOf('--model') + 1], 'gemini-4-carbon-low');
    assert.ok(!ro.includes('--conversation'));

    const rw = agyArgs({ model: 'gemini-4-neon-high', conversationId: 'conv-42', write: true, addDirs: ['/tmp/a'], prompt: '-leading-dash' });
    assert.ok(rw.includes('--dangerously-skip-permissions'));
    assert.ok(!rw.includes('--settings'));
    assert.equal(rw[rw.indexOf('--model') + 1], 'gemini-4-neon-high');
    assert.equal(rw[rw.indexOf('--conversation') + 1], 'conv-42');
    assert.equal(rw[rw.indexOf('--add-dir') + 1], '/tmp/a');
    assert.ok(rw.includes('-p=-leading-dash'));
  }

  // ---------- 4. agyError ----------
  {
    assert.match(agyError('unknown model "bad-x"', 'bad-x'), /Antigravity can't use the model bad-x.*Subagents page/);
    assert.match(agyError('Error: Please sign in to view available models. Launch the CLI without arguments to sign in.'), /signed out.*Run agy in a terminal/i);
    assert.match(agyError('error: authentication failed or timed out'), /signed out/i);
    assert.match(agyError('RESOURCE_EXHAUSTED: quota exceeded (429)'), /usage or rate limit/i);
    assert.equal(agyError('\r⠋ Working...\rerror: something broke\n', 'm'), 'Antigravity stopped: something broke');
  }

  // ---------- 5. mapToolName ----------
  {
    assert.equal(mapToolName('view_file'), 'read_file');
    assert.equal(mapToolName('read_file'), 'read_file');
    assert.equal(mapToolName('list_dir'), 'list_files');
    assert.equal(mapToolName('grep_search'), 'search_files');
    assert.equal(mapToolName('find_by_name'), 'search_files');
    assert.equal(mapToolName('write_to_file'), 'write_file');
    assert.equal(mapToolName('replace_file_content'), 'write_file');
    assert.equal(mapToolName('multi_replace_file_content'), 'write_file');
    assert.equal(mapToolName('run_command'), 'run_command');
    assert.equal(mapToolName('call_mcp_tool'), 'run_command');
    assert.equal(mapToolName('search_web'), 'web_search');
    assert.equal(mapToolName('read_url_content'), 'web_fetch');
    assert.equal(mapToolName('open_browser_url'), 'web_fetch');
    assert.equal(mapToolName('browser_click_element'), 'act_in_app');
    assert.equal(mapToolName('browser_custom_future_tool'), 'act_in_app');
    assert.equal(mapToolName('mcp_slack_post'), 'run_command');
    assert.equal(mapToolName('github:create_issue'), 'run_command');
  }

  // ---------- Inline fake `agy` CLI for probeAgy and AntigravityAgent tests ----------
  const fakeAgy = path.join(tmp, 'fake-agy.mjs');
  const logFile = path.join(tmp, 'fake-agy.log');
  fs.writeFileSync(fakeAgy, `
import fs from 'node:fs';
const argv = process.argv.slice(2);
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
const opt = (flag) => { const i = argv.indexOf(flag); return i >= 0 ? argv[i + 1] : undefined; };

if (argv[0] === '--version') {
  console.log('1.5.24');
  process.exit(0);
}
if (argv[0] === 'models') {
  if (process.env.FAKE_AGY_LOG) {
    const leaked = Object.keys(process.env).filter((k) => /^(?:ANTIGRAVITY_|AGY_|JETSKI_)/i.test(k));
    fs.appendFileSync(process.env.FAKE_AGY_LOG, JSON.stringify({ cmd: 'models', leaked, tz: process.env.TZ }) + '\\n');
  }
  if (process.env.FAKE_AGY_SIGNED_OUT) {
    console.error('Error: Please sign in to view available models. Launch the CLI without arguments to sign in.');
    process.exit(1);
  }
  if (process.env.FAKE_AGY_NO_MODELS_CMD) {
    console.error('error: unknown command "models"');
    process.exit(2);
  }
  console.error('Fetching available models...');
  process.stdout.write('gemini-4-neon-high\\tGemini 4 Neon (High)\\ngemini-4-carbon-low\\tGemini 4 Carbon (Low)\\n');
  process.exit(0);
}

let input = '';
for await (const c of process.stdin) input += c;

const model = opt('--model');
const conv = opt('--conversation');
const addDirs = [];
for (let i = 0; i < argv.length; i++) if (argv[i] === '--add-dir' && argv[i + 1]) addDirs.push(argv[i + 1]);
const attachedSnapshot = [];
for (const d of addDirs) {
  try {
    const st = fs.statSync(d);
    const files = fs.readdirSync(d).sort().map((f) => ({
      name: f,
      path: d + '/' + f,
      b64: fs.readFileSync(d + '/' + f).toString('base64'),
    }));
    attachedSnapshot.push({ dir: d, mode: st.mode & 0o777, files });
  } catch {}
}
const leaked = Object.keys(process.env).filter((k) => /^(?:ANTIGRAVITY_|AGY_|JETSKI_)/i.test(k));
if (process.env.FAKE_AGY_LOG) {
  fs.appendFileSync(process.env.FAKE_AGY_LOG, JSON.stringify({
    argv, pid: process.pid, cwd: process.cwd(), input, leaked, path: process.env.PATH, tz: process.env.TZ, addDirs, attachedSnapshot,
  }) + '\\n');
}

if (model === 'bad-model') {
  out({ event: 'init', conversation_id: 'conv-err', init: { model, cwd: process.cwd() } });
  out({ event: 'result', result: { conversation_id: 'conv-err', status: 'ERROR', error: 'unknown model: bad-model', finished_reason: 'error' } });
  process.exit(1);
}
if (model === 'crash-stderr') {
  console.error('error: unexpected network failure');
  process.exit(1);
}
if (model === 'result-only') {
  out({ event: 'init', conversation_id: 'conv-ro', init: { model, cwd: process.cwd() } });
  out({ event: 'result', result: { conversation_id: 'conv-ro', status: 'SUCCESS', response: 'Direct result text.', usage: { input_tokens: 100, output_tokens: 20, cache_read_tokens: 50 } } });
  process.exit(0);
}
if (model === 'denied-only') {
  out({ event: 'init', conversation_id: 'conv-deny', init: { model, cwd: process.cwd(), permission_mode: 'request-review' } });
  out({ event: 'result', result: { conversation_id: 'conv-deny', status: 'SUCCESS', response: '', denied_actions: [{ action: 'write_file', display_name: 'Write file note.md' }] } });
  process.exit(0);
}
if (model === 'slow-abort') {
  out({ event: 'init', conversation_id: 'conv-slow', init: { model, cwd: process.cwd() } });
  out({ event: 'step_update', step_update: { conversation_id: 'conv-slow', step_index: 1, state: 'ACTIVE', step_type: 'tool', tool_name: 'update_focus', tool_info: { name: 'update_focus', parameters: { focus: 'Running slow task' } } } });
  setInterval(() => out({ event: 'step_update', step_update: { conversation_id: 'conv-slow', step_index: 2, state: 'ACTIVE', step_type: 'agent_response' } }), 200);
  // Keep alive until signaled.
} else if (!conv) {
  // Turn 1: pre-tool narration, focus update, tool calls, then final answer.
  const cid = 'conv-123';
  out({ event: 'init', conversation_id: cid, init: { model, cwd: process.cwd(), tools: ['view_file', 'write_to_file', 'run_command'], permission_mode: argv.includes('--dangerously-skip-permissions') ? 'always-proceed' : 'request-review' } });
  out({ event: 'step_update', step_update: { conversation_id: cid, step_index: 0, state: 'DONE', step_type: 'user_input' } });
  out({ event: 'step_update', step_update: { conversation_id: cid, step_index: 1, state: 'ACTIVE', step_type: 'agent_response', text_delta: 'Let me check your files first.' } });
  out({ event: 'step_update', step_update: { conversation_id: cid, step_index: 1, state: 'DONE', step_type: 'agent_response', usage: { input_tokens: 500, output_tokens: 15, thinking_tokens: 10, cache_read_tokens: 200 } } });
  out({ event: 'step_update', step_update: { conversation_id: cid, step_index: 2, state: 'ACTIVE', step_type: 'tool', tool_name: 'update_focus', tool_info: { name: 'update_focus', parameters: { focus: 'Inspecting workspace files' } } } });
  out({ event: 'step_update', step_update: { conversation_id: cid, step_index: 2, state: 'DONE', step_type: 'tool', tool_name: 'update_focus', duration_seconds: 0.01, tool_info: { name: 'update_focus', parameters: { focus: 'Inspecting workspace files' }, output: 'ok' } } });
  out({ event: 'step_update', step_update: { conversation_id: cid, step_index: 3, state: 'ACTIVE', step_type: 'tool', tool_name: 'view_file', tool_info: { name: 'view_file', parameters: { Path: 'README.md' } } } });
  out({ event: 'step_update', step_update: { conversation_id: cid, step_index: 3, state: 'DONE', step_type: 'tool', tool_name: 'view_file', duration_seconds: 0.25, tool_info: { name: 'view_file', parameters: { Path: 'README.md' }, output: '# Hello' } } });
  out({ event: 'step_update', step_update: { conversation_id: cid, step_index: 4, state: 'ACTIVE', step_type: 'tool', tool_name: 'run_command', tool_info: { name: 'run_command', parameters: { CommandLine: 'false' } } } });
  out({ event: 'step_update', step_update: { conversation_id: cid, step_index: 4, state: 'ERROR', step_type: 'tool', tool_name: 'run_command', duration_seconds: 0.1, tool_info: { name: 'run_command', parameters: { CommandLine: 'false' }, error: { type: 'TOOL_ERROR', message: 'command failed' } } } });
  out({ event: 'step_update', step_update: { conversation_id: cid, step_index: 5, state: 'ACTIVE', step_type: 'agent_response', text_delta: 'Final answer: ' } });
  out({ event: 'step_update', step_update: { conversation_id: cid, step_index: 5, state: 'DONE', step_type: 'agent_response', text_delta: '42.', usage: { input_tokens: 600, output_tokens: 25, thinking_tokens: 0, cache_read_tokens: 300 } } });
  out({ event: 'result', result: { conversation_id: cid, status: 'SUCCESS', response: 'Let me check your files first.\\nFinal answer: 42.', duration_seconds: 2.5, num_turns: 1, usage: { input_tokens: 1100, output_tokens: 40, thinking_tokens: 10, cache_read_tokens: 500 } } });
  process.exit(0);
} else {
  // Turn 2 (resumed via --conversation): update_steps plan + concise reply.
  out({ event: 'init', conversation_id: conv, init: { model, cwd: process.cwd() } });
  out({ event: 'step_update', step_update: { conversation_id: conv, step_index: 6, state: 'ACTIVE', step_type: 'tool', tool_name: 'update_steps', tool_info: { name: 'update_steps', parameters: { steps: [{ title: 'Done step', status: 'done' }, { title: 'Verifying follow-up', status: 'in_progress' }] } } } });
  out({ event: 'step_update', step_update: { conversation_id: conv, step_index: 6, state: 'DONE', step_type: 'tool', tool_name: 'update_steps', duration_seconds: 0.01, tool_info: { name: 'update_steps', output: 'ok' } } });
  out({ event: 'step_update', step_update: { conversation_id: conv, step_index: 7, state: 'DONE', step_type: 'agent_response', text_delta: 'Follow-up complete.', usage: { input_tokens: 200, output_tokens: 10, cache_read_tokens: 100 } } });
  out({ event: 'result', result: { conversation_id: conv, status: 'SUCCESS', response: 'Follow-up complete.', num_turns: 2 } });
  process.exit(0);
}
`);

  const readLog = () => fs.readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const fakeTarget = { bin: process.execPath, args: [fakeAgy] };

  // ---------- 6. probeAgy ----------
  {
    assert.deepEqual(
      await probeAgy({ bin: path.join(tmp, 'no-such-agy') }),
      { ok: false, reason: 'Antigravity CLI (agy) not found. Install Google Antigravity and run agy install.' },
    );

    const probeEnv = {
      ...process.env,
      TZ: 'UTC',
      FAKE_AGY_LOG: logFile,
      ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:9999',
      ANTIGRAVITY_CONVERSATION_ID: 'parent-conv',
      AGY_REQUIRE_AUTHENTICATED_UI_BOOTSTRAP: '1',
      JETSKI_APP_DATA_DIR: '/tmp/jetski',
    };
    const ready = await probeAgy(fakeTarget, { env: probeEnv });
    assert.deepEqual(ready, {
      ok: true,
      version: '1.5.24',
      models: [
        { id: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' },
        { id: 'gemini-4-carbon-low', name: 'Gemini 4 Carbon (Low)' },
      ],
    });
    assert.deepEqual(readLog().at(-1).leaked, [], 'probeAgy strips parent ANTIGRAVITY_*/AGY_*/JETSKI_* env vars');
    assert.equal(readLog().at(-1).tz, 'America/Sao_Paulo', 'probeAgy defaults TZ to America/Sao_Paulo even when parent env had TZ=UTC');

    const signedOut = await probeAgy(fakeTarget, { env: { ...process.env, FAKE_AGY_SIGNED_OUT: '1' } });
    assert.deepEqual(signedOut, { ok: false, reason: 'Antigravity is signed out. Run agy in a terminal to sign in.' });

    const noModels = await probeAgy(fakeTarget, { env: { ...process.env, FAKE_AGY_NO_MODELS_CMD: '1' } });
    assert.deepEqual(noModels, { ok: true, version: '1.5.24' });
    assert.equal(agyModels(noModels), ANTIGRAVITY_MODELS);
  }

  // ---------- 7. AntigravityAgent: happy path, tools, usage, lastText, onPlan, multi-turn + dynamic write toggle ----------
  {
    fs.rmSync(logFile, { force: true });
    let allow = true;
    const plans = [];
    const workdir = path.join(tmp, 'work');
    fs.mkdirSync(workdir, { recursive: true });
    const homeWithLocalBin = path.join(tmp, 'home');

    const resumedIds = [];
    const agent = new AntigravityAgent({
      model: 'gemini-4-carbon-low',
      system: 'SYSTEM INSTRUCTIONS',
      cwd: workdir,
      write: () => allow,
      agy: fakeTarget,
      onPlan: (t) => plans.push(t),
      onResume: (id) => resumedIds.push(id),
      env: {
        PATH: '/usr/bin:/bin',
        HOME: homeWithLocalBin,
        TZ: 'UTC',
        FAKE_AGY_LOG: logFile,
        ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:1234',
        ANTIGRAVITY_CONVERSATION_ID: 'stale-parent',
        AGY_TEST_VAR: 'strip-me',
        JETSKI_APP_DATA_DIR: '/tmp/strip-me',
      },
    });

    const events1 = [];
    const stream1 = agent.prompt([{ type: 'text', text: 'Inspect README and answer.' }]);
    assert.equal(agent.running, true);
    assert.throws(() => agent.prompt('concurrent'), /already running/);
    for await (const e of agentEvents(stream1)) events1.push(e);
    const res1 = await stream1;

    assert.equal(agent.running, false);
    assert.equal(agent.conversationId, 'conv-123');
    assert.deepEqual(resumedIds, ['conv-123'], 'onResume fires once with conversationId');
    assert.equal(agent.lastText, 'Final answer: 42.', 'lastText captures ONLY final agent_response step, not pre-tool narration');
    assert.deepEqual(res1, { text: 'Final answer: 42.', conversationId: 'conv-123' });
    assert.deepEqual(plans, ['Inspecting workspace files']);
    assert.equal(agent.getMessages().length, 3, 'system + user + assistant recorded in getMessages()');

    // Tool mapping and start/end pairing.
    const starts = events1.filter((e) => e.type === 'tool_call_start');
    const ends = events1.filter((e) => e.type === 'tool_call_end');
    assert.deepEqual(starts.map((e) => e.name), ['update_focus', 'read_file', 'run_command']);
    assert.equal(ends.length, 3);
    assert.equal(ends[1].isError, false);
    assert.equal(ends[1].durationMs, 250);
    assert.equal(ends[2].isError, true);
    assert.equal(ends[2].result, 'command failed');

    // Usage emitted per agent_response DONE step, NOT double-counted with result.usage.
    const turns = events1.filter((e) => e.type === 'turn_end');
    assert.equal(turns.length, 2);
    assert.deepEqual(turns[0].usage, { inputTokens: 500, outputTokens: 15, reasoningTokens: 10, cacheRead: 200 });
    assert.deepEqual(turns[1].usage, { inputTokens: 600, outputTokens: 25, cacheRead: 300 });

    const log1 = readLog()[0];
    assert.equal(log1.cwd, workdir);
    assert.ok(log1.argv.includes('--dangerously-skip-permissions'), 'turn 1 had allow=true');
    assert.ok(!log1.argv.includes('--conversation'), 'turn 1 is a new conversation');
    assert.equal(log1.input, 'SYSTEM INSTRUCTIONS\n\nInspect README and answer.');
    assert.deepEqual(log1.leaked, [], 'spawned agy strips ANTIGRAVITY_*/AGY_*/JETSKI_*');
    assert.equal(log1.tz, 'America/Sao_Paulo', 'spawned agy receives TZ=America/Sao_Paulo even when parent env had TZ=UTC');
    assert.ok(log1.path.includes(path.join(homeWithLocalBin, '.local', 'bin')), 'minimal PATH is augmented with ~/.local/bin');
    assert.ok(log1.path.includes(path.dirname(process.execPath)), 'minimal PATH is augmented with binary dir');

    // Turn 2: toggle allow=false mid-run -> resumes conversation in read-only mode, does not re-send system prompt.
    allow = false;
    const events2 = [];
    const stream2 = agent.prompt('(Message from the user while you work: double check)');
    for await (const e of agentEvents(stream2)) events2.push(e);
    assert.equal(agent.running, false);
    assert.equal(agent.lastText, 'Follow-up complete.', 'lastText resets per turn');
    assert.deepEqual(plans, ['Inspecting workspace files', 'Verifying follow-up']);

    const log2 = readLog()[1];
    assert.equal(log2.argv[log2.argv.indexOf('--conversation') + 1], 'conv-123');
    assert.ok(!log2.argv.includes('--dangerously-skip-permissions'), 'turn 2 respects allow=false');
    assert.equal(log2.argv[log2.argv.indexOf('--settings') + 1], READONLY_SETTINGS);
    assert.equal(log2.input, '(Message from the user while you work: double check)');
  }

  // ---------- 8. Result-only & denied_actions fallbacks ----------
  {
    const a1 = new AntigravityAgent({ model: 'result-only', cwd: tmp, agy: fakeTarget, write: true });
    const ev1 = [];
    for await (const e of agentEvents(a1.prompt('hi'))) ev1.push(e);
    assert.equal(a1.lastText, 'Direct result text.');
    assert.ok(ev1.some((e) => e.type === 'text_delta' && e.text === 'Direct result text.'));
    assert.deepEqual(ev1.find((e) => e.type === 'turn_end')?.usage, { inputTokens: 100, outputTokens: 20, cacheRead: 50 });

    const a2 = new AntigravityAgent({ model: 'denied-only', cwd: tmp, agy: fakeTarget, write: false });
    const ev2 = [];
    for await (const e of agentEvents(a2.prompt('write a file'))) ev2.push(e);
    assert.match(a2.lastText, /Blocked because actions are disabled: Write file note\.md\./);
    assert.ok(ev2.some((e) => e.type === 'text_delta' && /Write file note\.md/.test(e.text)));
  }

  // ---------- 9. Error handling: result ERROR, stderr crash, ENOENT missing binary ----------
  {
    const bad = new AntigravityAgent({ model: 'bad-model', cwd: tmp, agy: fakeTarget, write: true });
    const badEv = [];
    for await (const e of agentEvents(bad.prompt('hi'))) badEv.push(e);
    const badErr = badEv.find((e) => e.type === 'error');
    assert.ok(badErr, 'emits error event on result status ERROR');
    assert.match(badErr.error.message, /Antigravity can't use the model bad-model.*Subagents page/);
    assert.equal(bad.running, false);

    const crash = new AntigravityAgent({ model: 'crash-stderr', cwd: tmp, agy: fakeTarget, write: true });
    const crashEv = [];
    for await (const e of agentEvents(crash.prompt('hi'))) crashEv.push(e);
    const crashErr = crashEv.find((e) => e.type === 'error');
    assert.ok(crashErr);
    assert.match(crashErr.error.message, /Antigravity stopped: unexpected network failure/);

    const missing = new AntigravityAgent({ model: 'gemini-4-carbon-low', cwd: tmp, agy: { bin: path.join(tmp, 'missing-agy'), args: [] }, write: true });
    const missEv = [];
    for await (const e of agentEvents(missing.prompt('hi'))) missEv.push(e);
    const missErr = missEv.find((e) => e.type === 'error');
    assert.ok(missErr, 'ENOENT emits error without hanging');
    assert.match(missErr.error.message, /Antigravity CLI \(agy\) not found/);
    assert.equal(missing.running, false);
  }

  // ---------- 10. Abort terminates child cleanly & pre-aborted signal never spawns ----------
  {
    fs.rmSync(logFile, { force: true });
    const ctl = new AbortController();
    const plans = [];
    const slow = new AntigravityAgent({
      model: 'slow-abort',
      cwd: tmp,
      agy: fakeTarget,
      signal: ctl.signal,
      write: true,
      onPlan: (t) => { plans.push(t); ctl.abort(); },
      env: { ...process.env, FAKE_AGY_LOG: logFile },
    });
    const slowEv = [];
    for await (const e of agentEvents(slow.prompt('work forever'))) slowEv.push(e);
    assert.deepEqual(plans, ['Running slow task']);
    assert.equal(slow.running, false);
    assert.ok(!slowEv.some((e) => e.type === 'error'), 'aborted run does not emit error');
    const { pid } = readLog()[0];
    await new Promise((r) => setTimeout(r, 300));
    assert.throws(() => process.kill(pid, 0), 'child agy process terminated on abort');

    // Already-aborted signal never spawns a child.
    fs.rmSync(logFile, { force: true });
    const preCtl = new AbortController();
    preCtl.abort();
    const pre = new AntigravityAgent({
      model: 'gemini-4-carbon-low',
      cwd: tmp,
      agy: fakeTarget,
      signal: preCtl.signal,
      env: { ...process.env, FAKE_AGY_LOG: logFile },
    });
    const preEv = [];
    for await (const e of agentEvents(pre.prompt('never run'))) preEv.push(e);
    assert.equal(preEv.length, 0);
    assert.ok(!fs.existsSync(logFile), 'pre-aborted signal does not spawn child');
  }

  // ---------- 11. Worker SIGTERM gives child agy a graceful SIGTERM window before SIGKILL ----------
  if (process.platform !== 'win32') {
    const agyMod = fileURLToPath(new URL('../antigravity.mjs', import.meta.url));
    const streamMod = fileURLToPath(new URL('../agentstream.mjs', import.meta.url));
    const sigFake = path.join(tmp, 'sig-agy.mjs');
    fs.writeFileSync(sigFake, `
import { spawn } from 'node:child_process';
import fs from 'node:fs';
const mode = process.env.FAKE_SIG_MODE;
const log = process.env.FAKE_SIG_LOG;
const record = (obj) => fs.appendFileSync(log, JSON.stringify(obj) + '\\n');
let grand = null;
if (mode === 'graceful') {
  // Spawn a detached grandchild (own PGID, just like agy's run_command) that only dies if fake agy catches SIGTERM.
  grand = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' });
  grand.unref();
  process.on('SIGTERM', () => {
    try { process.kill(grand.pid, 'SIGTERM'); } catch {}
    record({ event: 'graceful-sigterm', pid: process.pid, grandPid: grand.pid });
    setTimeout(() => process.exit(0), 60);
  });
} else {
  process.on('SIGTERM', () => {
    record({ event: 'ignored-sigterm', pid: process.pid });
  });
}
record({ event: 'ready', pid: process.pid, ...(grand ? { grandPid: grand.pid } : {}) });
process.stdout.write(JSON.stringify({ event: 'init', conversation_id: 'conv-sig' }) + '\\n');
setInterval(() => {}, 1000);
`);
    const worker = path.join(tmp, 'sig-worker.mjs');
    fs.writeFileSync(worker, `
import { pathToFileURL } from 'node:url';
const { AntigravityAgent } = await import(pathToFileURL(${JSON.stringify(agyMod)}).href);
const { agentEvents } = await import(pathToFileURL(${JSON.stringify(streamMod)}).href);
const agent = new AntigravityAgent({ model: 'gemini-4-carbon-low', cwd: ${JSON.stringify(tmp)}, agy: { bin: process.execPath, args: [${JSON.stringify(sigFake)}] }, write: true });
for await (const _ of agentEvents(agent.prompt('hold'))) {}
`);

    const waitReady = async (file) => {
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline) {
        if (fs.existsSync(file)) {
          const lines = fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
          const r = lines.find((x) => x.event === 'ready');
          if (r) return r;
        }
        await new Promise((r) => setTimeout(r, 25));
      }
      throw new Error('sig fake agy did not become ready');
    };

    // 11a: Graceful child cleans up its detached grandchild on SIGTERM and worker exits 143 promptly (<1s).
    {
      const sigLog = path.join(tmp, 'sig-graceful.log');
      const w = spawn(process.execPath, [worker], {
        env: { ...process.env, FAKE_SIG_MODE: 'graceful', FAKE_SIG_LOG: sigLog },
        stdio: 'ignore',
      });
      const ready = await waitReady(sigLog);
      const t0 = Date.now();
      const exited = new Promise((resolve) => w.once('close', (code, signal) => resolve({ code, signal, ms: Date.now() - t0 })));
      w.kill('SIGTERM');
      const res = await exited;
      assert.equal(res.code, 143, 'worker exits 143 after graceful child cleanup');
      assert.ok(res.ms < 1_400, `exited promptly without waiting for SIGKILL timeout (${res.ms} ms)`);
      const entries = fs.readFileSync(sigLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
      assert.ok(entries.some((e) => e.event === 'graceful-sigterm'), 'child received SIGTERM instead of instant SIGKILL');
      await new Promise((r) => setTimeout(r, 150));
      assert.throws(() => process.kill(ready.pid, 0), 'fake agy exited');
      assert.throws(() => process.kill(ready.grandPid, 0), 'detached grandchild was cleaned up by agy');
    }

    // 11b: Child that ignores SIGTERM gets SIGKILLed after STOP_GRACE_MS (~1.5s) and worker still exits 143 (<3s).
    {
      const sigLog = path.join(tmp, 'sig-stubborn.log');
      const w = spawn(process.execPath, [worker], {
        env: { ...process.env, FAKE_SIG_MODE: 'stubborn', FAKE_SIG_LOG: sigLog },
        stdio: 'ignore',
      });
      const ready = await waitReady(sigLog);
      const t0 = Date.now();
      const exited = new Promise((resolve) => w.once('close', (code, signal) => resolve({ code, signal, ms: Date.now() - t0 })));
      w.kill('SIGTERM');
      const res = await exited;
      assert.equal(res.code, 143, 'worker exits 143 after escalating to SIGKILL');
      assert.ok(res.ms >= 1_200 && res.ms < 2_900, `escalated after grace window (${res.ms} ms)`);
      const entries = fs.readFileSync(sigLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
      assert.ok(entries.some((e) => e.event === 'ignored-sigterm'), 'stubborn child first received SIGTERM');
      await new Promise((r) => setTimeout(r, 150));
      assert.throws(() => process.kill(ready.pid, 0), 'stubborn child was SIGKILLed');
    }
  }

  // ---------- 12. Multimodal image attachments, temp dir cleanup, resume/onResume, transformContext ----------
  {
    fs.rmSync(logFile, { force: true });
    const pngData = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString('base64');
    const jpgData = Buffer.from([0xff, 0xd8, 0xff, 0xe0]).toString('base64');
    const imgAgent = new AntigravityAgent({
      model: 'gemini-4-carbon-low',
      system: 'SYSTEM',
      cwd: tmp,
      write: false,
      agy: fakeTarget,
      env: { ...process.env, FAKE_AGY_LOG: logFile },
    });
    for await (const _ of agentEvents(imgAgent.prompt([
      { type: 'text', text: 'Describe these screenshots.' },
      { type: 'image', mediaType: 'image/png', data: pngData },
      { type: 'image', mediaType: 'image/jpeg', data: jpgData },
    ]))) {}

    const imgLog = readLog()[0];
    assert.equal(imgLog.addDirs.length, 1, 'image temp dir added to --add-dir');
    const imgDir = imgLog.addDirs[0];
    assert.match(path.basename(imgDir), /^jarvis-agy-img-/);
    assert.equal(imgLog.attachedSnapshot.length, 1);
    if (process.platform !== 'win32') assert.equal(imgLog.attachedSnapshot[0].mode, 0o700, 'temp image dir is 0o700');
    assert.deepEqual(imgLog.attachedSnapshot[0].files.map((f) => [f.name, f.b64]), [
      ['attachment-1.png', pngData],
      ['attachment-2.jpg', jpgData],
    ]);
    assert.match(imgLog.input, /read_file/);
    assert.ok(imgLog.input.includes(path.join(imgDir, 'attachment-1.png')), 'prompt names exact png path');
    assert.ok(imgLog.input.includes(path.join(imgDir, 'attachment-2.jpg')), 'prompt names exact jpg path');
    assert.equal(fs.existsSync(imgDir), false, 'temp image dir is cleaned up after turn finishes');

    // Cleanup also runs when turn fails with an error.
    fs.rmSync(logFile, { force: true });
    const errImg = new AntigravityAgent({
      model: 'bad-model',
      cwd: tmp,
      write: false,
      agy: fakeTarget,
      env: { ...process.env, FAKE_AGY_LOG: logFile },
    });
    for await (const _ of agentEvents(errImg.prompt([
      { type: 'text', text: 'Broken turn with image' },
      { type: 'image', mediaType: 'image/png', data: pngData },
    ]))) {}
    const errDir = readLog()[0].addDirs[0];
    assert.ok(errDir && !fs.existsSync(errDir), 'temp image dir is cleaned up even after error');

    // Rebuilt agent with `resume` continues conversation via --conversation and applies transformContext cleanly.
    fs.rmSync(logFile, { force: true });
    const rebuilt = new AntigravityAgent({
      model: 'gemini-4-carbon-low',
      system: 'SYSTEM',
      priorMessages: [{ role: 'user', content: 'Old Q' }, { role: 'assistant', content: 'Old A' }],
      transformContext: (msgs) => msgs.map((m, i) => (i === msgs.length - 1 ? { ...m, content: `<live-state>FRONT: Safari</live-state>\n\n${m.content}` } : m)),
      resume: 'conv-existing',
      cwd: tmp,
      write: false,
      agy: fakeTarget,
      env: { ...process.env, FAKE_AGY_LOG: logFile },
    });
    for await (const _ of agentEvents(rebuilt.prompt('Follow-up question'))) {}
    const rLog = readLog()[0];
    assert.equal(rLog.argv[rLog.argv.indexOf('--conversation') + 1], 'conv-existing', 'resume passes --conversation');
    assert.ok(rLog.input.startsWith('<live-state>FRONT: Safari</live-state>'), 'transformContext live block reaches agy');
    assert.ok(!rLog.input.includes('SYSTEM'), 'resumed agent does not re-send system prompt');
    assert.equal(rebuilt.getMessages().at(-2).content, 'Follow-up question', 'getMessages keeps clean user message without live block');
    assert.equal(rebuilt.getMessages().at(-1).content, 'Follow-up complete.', 'getMessages appends assistant reply');

    // Fresh agent without resume seeds priorMessages into <conversation_so_far>.
    fs.rmSync(logFile, { force: true });
    const seeded = new AntigravityAgent({
      model: 'gemini-4-carbon-low',
      system: 'SYSTEM',
      priorMessages: [{ role: 'user', content: 'Earlier user' }, { role: 'assistant', content: 'Earlier assistant' }],
      cwd: tmp,
      write: false,
      agy: fakeTarget,
      env: { ...process.env, FAKE_AGY_LOG: logFile },
    });
    for await (const _ of agentEvents(seeded.prompt('New question'))) {}
    const sLog = readLog()[0];
    assert.match(sLog.input, /^SYSTEM\n\n<conversation_so_far>\nUser: Earlier user\n\nAssistant: Earlier assistant\n<\/conversation_so_far>\n\nNew question$/);
  }

  console.log('antigravity tests: passed');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
