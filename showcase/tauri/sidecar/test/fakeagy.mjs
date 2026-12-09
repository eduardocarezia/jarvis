// A stand-in for the Antigravity CLI (`agy --output-format stream-json ...`) for wiring integration tests
// (test/antigravityrun.test.mjs). Emits the exact NDJSON protocol observed from `agy` v1.5.24.
// Behavior is selected by `--model`:
//   - 'gemini-4-carbon-low': researcher answer flow (update_focus + search_web + pre-tool narration + final answer)
//   - 'gemini-4-carbon-high': maker file flow (writes files/index.html natively, replies without calling finish)
//   - 'agy-twoturn': waits for FAKE_AGY_GO before ending turn 1; turn 2 (resumed via --conversation) answers cleanly
//   - 'agy-slow': emits update_focus and keeps streaming until SIGTERM/SIGKILL
//   - 'agy-nope': exits 1 with unsupported model error
import fs from 'node:fs';
import path from 'node:path';

const argv = process.argv.slice(2);
if (argv[0] === '--version') { console.log('1.5.24'); process.exit(0); }
if (argv[0] === 'models') {
  if (process.env.FAKE_AGY_SIGNED_OUT) {
    console.error('Error: Please sign in to view available models. Launch the CLI without arguments to sign in.');
    process.exit(1);
  }
  console.error('Fetching available models...');
  console.log([
    'gemini-4-carbon-high\tGemini 4 Carbon (High)',
    'gemini-4-carbon-low\tGemini 4 Carbon (Low)',
    'claude-opus-5-5-high\tClaude Opus 5.5 (High)',
  ].join('\n'));
  process.exit(0);
}

const out = (e) => process.stdout.write(`${JSON.stringify(e)}\n`);
const opt = (name) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; };
const model = opt('--model') ?? '';
const convIn = opt('--conversation');
const convId = convIn || 'conv-agy-1001';

let input = '';
for await (const c of process.stdin) input += c;

if (process.env.FAKE_AGY_LOG) {
  fs.appendFileSync(process.env.FAKE_AGY_LOG, `${JSON.stringify({ argv, cwd: process.cwd(), pid: process.pid, input, hasAgyEnv: Object.keys(process.env).some((k) => /^(?:ANTIGRAVITY_|AGY_|JETSKI_)/i.test(k)) })}\n`);
}

if (model === 'agy-nope') {
  out({ event: 'result', result: { conversation_id: convId, status: 'ERROR', error: `Model '${model}' is not available on this account.`, finished_reason: 'error' } });
  console.error(`error: Model '${model}' is not available on this account.`);
  process.exit(1);
}

const permMode = argv.includes('--dangerously-skip-permissions') ? 'always-proceed' : 'request-review';
out({ event: 'init', conversation_id: convId, init: { model, cwd: process.cwd(), tools: ['read_file', 'write_file', 'search_web', 'update_focus', 'finish'], permission_mode: permMode } });

if (model === 'agy-slow') {
  out({ event: 'step_update', step_update: { conversation_id: convId, step_index: 1, state: 'ACTIVE', step_type: 'tool', tool_name: 'update_focus', tool_info: { name: 'update_focus', parameters: { focus: 'Running deep Antigravity task' } } } });
  setInterval(() => {
    out({ event: 'step_update', step_update: { conversation_id: convId, step_index: 2, state: 'ACTIVE', step_type: 'agent_response' } });
  }, 200);
} else if (model === 'agy-twoturn' && !convIn) {
  out({ event: 'step_update', step_update: { conversation_id: convId, step_index: 1, state: 'ACTIVE', step_type: 'tool', tool_name: 'update_focus', tool_info: { name: 'update_focus', parameters: { focus: 'First Antigravity turn' } } } });
  out({ event: 'step_update', step_update: { conversation_id: convId, step_index: 1, state: 'DONE', step_type: 'tool', tool_name: 'update_focus', tool_info: { name: 'update_focus', output: 'ok' } } });
  while (process.env.FAKE_AGY_GO && !fs.existsSync(process.env.FAKE_AGY_GO)) await new Promise((r) => setTimeout(r, 40));
  out({ event: 'step_update', step_update: { conversation_id: convId, step_index: 2, state: 'DONE', step_type: 'agent_response', text_delta: 'Turn one finished.', usage: { input_tokens: 100, output_tokens: 10 } } });
  out({ event: 'result', result: { conversation_id: convId, status: 'SUCCESS', response: 'Turn one finished.', num_turns: 1 } });
  process.exit(0);
} else if (model === 'agy-twoturn') {
  out({ event: 'step_update', step_update: { conversation_id: convId, step_index: 3, state: 'DONE', step_type: 'agent_response', text_delta: 'Turn two respected the steer in read-only mode.', usage: { input_tokens: 120, output_tokens: 15 } } });
  out({ event: 'result', result: { conversation_id: convId, status: 'SUCCESS', response: 'Turn two respected the steer in read-only mode.', num_turns: 2 } });
  process.exit(0);
} else if (model === 'gemini-4-carbon-high') {
  out({ event: 'step_update', step_update: { conversation_id: convId, step_index: 1, state: 'ACTIVE', step_type: 'tool', tool_name: 'update_focus', tool_info: { name: 'update_focus', parameters: { focus: 'Building the landing page' } } } });
  out({ event: 'step_update', step_update: { conversation_id: convId, step_index: 1, state: 'DONE', step_type: 'tool', tool_name: 'update_focus', tool_info: { name: 'update_focus', output: 'ok' } } });
  out({ event: 'step_update', step_update: { conversation_id: convId, step_index: 2, state: 'ACTIVE', step_type: 'tool', tool_name: 'write_file', tool_info: { name: 'write_file', parameters: { Path: 'files/index.html' } } } });
  fs.mkdirSync(path.join(process.cwd(), 'files'), { recursive: true });
  fs.writeFileSync(path.join(process.cwd(), 'files', 'index.html'), '<h1>Built by Antigravity</h1>\n');
  out({ event: 'step_update', step_update: { conversation_id: convId, step_index: 2, state: 'DONE', step_type: 'tool', tool_name: 'write_file', tool_info: { name: 'write_file', output: 'ok' } } });
  await new Promise((r) => setTimeout(r, 350));
  out({ event: 'step_update', step_update: { conversation_id: convId, step_index: 3, state: 'DONE', step_type: 'agent_response', text_delta: 'Built the landing page in files/index.html.', usage: { input_tokens: 500, cache_read_tokens: 100, output_tokens: 45 } } });
  out({ event: 'result', result: { conversation_id: convId, status: 'SUCCESS', response: 'Built the landing page in files/index.html.', num_turns: 1 } });
  process.exit(0);
} else {
  // Researcher answer flow: pre-tool narration + search_web + final response with URL.
  out({ event: 'step_update', step_update: { conversation_id: convId, step_index: 1, state: 'ACTIVE', step_type: 'tool', tool_name: 'update_focus', tool_info: { name: 'update_focus', parameters: { focus: 'Searching recent AI releases' } } } });
  out({ event: 'step_update', step_update: { conversation_id: convId, step_index: 1, state: 'DONE', step_type: 'tool', tool_name: 'update_focus', tool_info: { name: 'update_focus', output: 'ok' } } });
  out({ event: 'step_update', step_update: { conversation_id: convId, step_index: 2, state: 'DONE', step_type: 'agent_response', text_delta: 'Let me search the web for that first.', usage: { input_tokens: 200, output_tokens: 12 } } });
  out({ event: 'step_update', step_update: { conversation_id: convId, step_index: 3, state: 'ACTIVE', step_type: 'tool', tool_name: 'search_web', tool_info: { name: 'search_web', parameters: { query: 'AI news' } } } });
  await new Promise((r) => setTimeout(r, 350));
  out({ event: 'step_update', step_update: { conversation_id: convId, step_index: 3, state: 'DONE', step_type: 'tool', tool_name: 'search_web', tool_info: { name: 'search_web', output: 'ok' } } });
  out({ event: 'step_update', step_update: { conversation_id: convId, step_index: 4, state: 'ACTIVE', step_type: 'agent_response', text_delta: 'Gemini 4 Carbon is live on Google AI Ultra.\n' } });
  out({ event: 'step_update', step_update: { conversation_id: convId, step_index: 4, state: 'DONE', step_type: 'agent_response', text_delta: 'Source: https://deepmind.google/antigravity', usage: { input_tokens: 800, cache_read_tokens: 200, output_tokens: 40 } } });
  out({ event: 'result', result: { conversation_id: convId, status: 'SUCCESS', response: 'Let me search the web for that first.\nGemini 4 Carbon is live on Google AI Ultra.\nSource: https://deepmind.google/antigravity', num_turns: 2 } });
  process.exit(0);
}
