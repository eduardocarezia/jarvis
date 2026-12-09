// Google Antigravity (headless `agy` CLI) as a native engine for background agents: `agy --output-format stream-json`
// runs Antigravity's own model loop, skills, MCP servers and built-in tools on the user's Google AI Ultra sign-in.
// When actions are allowed (`write: true`), Antigravity runs with `--dangerously-skip-permissions` so it can use its
// full native capabilities headless. When actions are off (`write: false`), it runs without auto-approval and with a
// session-only `--settings` deny rule blocking file writes, shell commands and URL execution/downloads.
// AntigravityAgent has the surface agentrun.mjs uses of gg-agent's Agent, plus `lastText` and `conversationId`.
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AgentStream } from '@kenkaiiii/gg-agent';
import { DEFAULT_TIME_ZONE, resolveTimeZone } from './timezone.mjs';

// Fallback catalog when `agy models` can't report the account's live list.
export const ANTIGRAVITY_MODELS = [
  { id: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' },
  { id: 'gemini-4-neon-xhigh', name: 'Gemini 4 Neon (XHigh)' },
  { id: 'gemini-4-neon-medium', name: 'Gemini 4 Neon (Medium)' },
  { id: 'gemini-4-neon-low', name: 'Gemini 4 Neon (Low)' },
  { id: 'gemini-4-carbon-high', name: 'Gemini 4 Carbon (High)' },
  { id: 'gemini-4-carbon-medium', name: 'Gemini 4 Carbon (Medium)' },
  { id: 'gemini-4-carbon-low', name: 'Gemini 4 Carbon (Low)' },
  { id: 'gemini-4-hydrogen-high', name: 'Gemini 4 Hydrogen (High)' },
  { id: 'gemini-4-hydrogen-xhigh', name: 'Gemini 4 Hydrogen (XHigh)' },
  { id: 'gemini-4-hydrogen-medium', name: 'Gemini 4 Hydrogen (Medium)' },
  { id: 'gemini-4-hydrogen-low', name: 'Gemini 4 Hydrogen (Low)' },
  { id: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)' },
  { id: 'gemini-pro-orchestrator', name: 'Orchestrator (Carbon)' },
  { id: 'gemini-pro-orchestrator-argon', name: 'Orchestrator (Argon)' },
  { id: 'claude-opus-5-5-high', name: 'Claude Opus 5.5 (High)' },
  { id: 'claude-opus-5-5-medium', name: 'Claude Opus 5.5 (Medium)' },
  { id: 'claude-opus-5-5-low', name: 'Claude Opus 5.5 (Low)' },
  { id: 'claude-sonnet-5-5-high', name: 'Claude Sonnet 5.5 (High)' },
  { id: 'claude-sonnet-5-5-medium', name: 'Claude Sonnet 5.5 (Medium)' },
  { id: 'claude-sonnet-5-5-low', name: 'Claude Sonnet 5.5 (Low)' },
];

/** The models to offer: the account's own catalog from `agy models`, else ANTIGRAVITY_MODELS. */
export const agyModels = (state) => (state?.models?.length ? state.models : ANTIGRAVITY_MODELS);

/** Preferred default Antigravity model for fast Classic chat: Carbon Medium → Neon Medium → first Gemini → first model. */
export function defaultAgyModel(state) {
  const models = agyModels(state);
  if (!models.length) return 'gemini-4-carbon-medium';
  const byId = (id) => models.find((m) => m.id === id)?.id;
  return (
    byId('gemini-4-carbon-medium')
    ?? byId('gemini-4-neon-medium')
    ?? models.find((m) => /^gemini-/i.test(m.id))?.id
    ?? models[0].id
  );
}

// Session-only read-only policy for `write: false` (never saved to user settings, never clobbers MCPs/skills).
export const READONLY_SETTINGS = JSON.stringify({
  permissions: { deny: ['write_file(*)', 'command(*)', 'execute_url(*)', 'download_url(*)'] },
});

const STDERR_TAIL_CHARS = 4_000;
const KILL_GRACE_MS = 3_000;
const STOP_GRACE_MS = 1_500; // < agents.mjs LIMITS.killMs (3000 ms) so agy gets SIGTERM to clean up its own subprocesses
const NOT_FOUND = 'Antigravity CLI (agy) not found. Install Google Antigravity and run agy install.';
const SIGNED_OUT = 'Antigravity is signed out. Run agy in a terminal to sign in.';
const STRIP_ENV_RE = /^(?:ANTIGRAVITY_|AGY_|JETSKI_)/i;

const stripAnsi = (s) => String(s ?? '')
  .replace(/\r\n/g, '\n')
  .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
  .replace(/[^\n]*\r/g, '');

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

// Newline-delimited JSON from a stream's chunks; call flush() on stream end to parse a trailing line without '\n'.
function ndjson(onMessage) {
  let buf = '';
  const parseLine = (raw) => {
    const line = raw.trim();
    if (!line) return;
    let m; try { m = JSON.parse(line); } catch { return; }
    onMessage(m);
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

const isExecFile = (p, platform = process.platform) => {
  try {
    if (!fs.statSync(p).isFile()) return false;
    if (platform !== 'win32') fs.accessSync(p, fs.constants.X_OK);
    return true;
  } catch { return false; }
};

const dirExists = (p) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };

// Child environment: strip inherited parent Antigravity session vars so headless `agy` runs standalone (matching
// Finder-launched Jarvis.app), default TZ to Brasília (America/Sao_Paulo) rather than UTC, and ensure common
// user/Homebrew bin dirs exist on PATH for tools and MCP servers.
function buildEnv(env = process.env, bin = '', platform = process.platform, timeZone = DEFAULT_TIME_ZONE) {
  const out = {};
  for (const [k, v] of Object.entries(env ?? {})) {
    if (v === undefined || STRIP_ENV_RE.test(k)) continue;
    out[k] = v;
  }
  out.TZ = resolveTimeZone(timeZone);
  if (platform !== 'win32') {
    const home = 'HOME' in out ? out.HOME : os.homedir();
    const parts = String(out.PATH ?? '').split(path.delimiter).filter(Boolean);
    const extra = [
      path.isAbsolute(bin) ? path.dirname(bin) : '',
      home ? path.join(home, '.local', 'bin') : '',
      '/opt/homebrew/bin',
      '/usr/local/bin',
    ];
    for (const dir of extra) {
      if (dir && !parts.includes(dir) && dirExists(dir)) parts.push(dir);
    }
    if (parts.length) out.PATH = parts.join(path.delimiter);
  }
  return out;
}

const run = (bin, args, timeout = 10_000, env) => new Promise((resolve) => {
  execFile(bin, args, { timeout, windowsHide: true, env }, (error, stdout, stderr) => {
    resolve({ error, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
  });
});

/** The Antigravity CLI to run: { bin, args }. Checks PATH first, then standard user/Homebrew install locations
 *  (`$HOME/.local/bin/agy`, `/opt/homebrew/bin/agy`, `/usr/local/bin/agy`) so Finder/Spotlight launches with a
 *  minimal macOS PATH still find `agy`. */
export function resolveAgy(env = process.env, { platform = process.platform, isExecutable = isExecFile } = {}) {
  const e = env ?? {};
  const pathStr = String(platform === 'win32' ? (e.PATH ?? e.Path ?? '') : (e.PATH ?? ''));
  const pathDirs = pathStr.split(path.delimiter).filter(Boolean);
  if (platform === 'win32') {
    const home = 'USERPROFILE' in e ? e.USERPROFILE : ('HOME' in e ? e.HOME : os.homedir());
    const names = ['agy.exe', 'agy.cmd'];
    for (const dir of pathDirs) {
      for (const n of names) {
        const p = path.join(dir, n);
        if (isExecutable(p, platform)) return { bin: p, args: [] };
      }
    }
    const fallbacks = [
      home ? path.join(home, '.local', 'bin', 'agy.exe') : '',
      e.LOCALAPPDATA ? path.join(e.LOCALAPPDATA, 'Antigravity', 'agy.exe') : '',
      e.LOCALAPPDATA ? path.join(e.LOCALAPPDATA, 'Programs', 'antigravity', 'agy.exe') : '',
    ];
    for (const p of fallbacks) if (p && isExecutable(p, platform)) return { bin: p, args: [] };
    return { bin: 'agy.exe', args: [] };
  }
  const home = 'HOME' in e ? e.HOME : os.homedir();
  for (const dir of pathDirs) {
    const p = path.join(dir, 'agy');
    if (isExecutable(p, platform)) return { bin: p, args: [] };
  }
  const fallbacks = [
    home ? path.join(home, '.local', 'bin', 'agy') : '',
    '/opt/homebrew/bin/agy',
    '/usr/local/bin/agy',
  ];
  for (const p of fallbacks) if (p && isExecutable(p, platform)) return { bin: p, args: [] };
  return { bin: 'agy', args: [] };
}

/** Parses `agy models` stdout (`<id>\t<Display Name>` when piped, or `<id>   <Display Name>` on a TTY). */
export function parseModels(stdout) {
  const out = [], seen = new Set();
  for (const raw of stripAnsi(stdout).split('\n')) {
    const line = raw.trim();
    if (!line || /^fetching\b/i.test(line)) continue;
    const cols = line.split(/\t+|\s{2,}/).map((c) => c.trim()).filter(Boolean);
    if (cols.length < 1) continue;
    const id = cols[0];
    if (!/^[a-z0-9][a-z0-9._:-]*$/i.test(id) || seen.has(id)) continue;
    seen.add(id);
    out.push({ id, name: cols.slice(1).join(' ') || id });
  }
  return out;
}

/** Whether Antigravity can run here: { ok: true, version, models? } or { ok: false, reason }.
 *  Runs `--version` then `models` (validates auth fast without triggering OAuth browser prompts and fetches models). */
export async function probeAgy({ bin, args = [] } = resolveAgy(), { env, timeZone } = {}) {
  const childEnv = buildEnv(env ?? process.env, bin, process.platform, timeZone);
  const v = await run(bin, [...args, '--version'], 10_000, childEnv);
  if (v.error?.code === 'ENOENT' || (v.error && !v.stdout.trim())) return { ok: false, reason: NOT_FOUND };
  const version = stripAnsi(v.stdout).match(/\d+\.\d+\.\d+\S*/)?.[0] ?? stripAnsi(v.stdout).trim();
  const m = await run(bin, [...args, 'models'], 20_000, childEnv);
  if (m.error) {
    const combined = `${stripAnsi(m.stderr)}\n${stripAnsi(m.stdout)}`.trim();
    if (/unknown (?:sub)?command|unrecognized/i.test(combined)) return { ok: true, version };
    if (/please sign in|not logged in|not signed in|unauthenticated|unauthori[sz]ed|authentication failed|401|launch the cli without arguments to sign in/i.test(combined)) {
      return { ok: false, reason: SIGNED_OUT };
    }
    return { ok: false, reason: agyError(combined || m.error.message) };
  }
  const models = parseModels(m.stdout);
  return { ok: true, version, ...(models.length ? { models } : {}) };
}

/** An Antigravity failure in plain words that say what to do. */
export function agyError(text, model) {
  const t = stripAnsi(text).replace(/^(?:error:\s*)+/i, '').trim();
  if (t === NOT_FOUND || /\bENOENT\b.*agy/i.test(t)) return NOT_FOUND;
  if (/model.{0,80}(not supported|isn't supported|not available|does not exist|not found|invalid)|unknown model|invalid model|model_not_found/i.test(t)) {
    return model
      ? `Antigravity can't use the model ${model} on this account. Pick another Antigravity model on the Subagents page.`
      : 'Antigravity can\'t use that model on this account. Pick another Antigravity model on the Subagents page.';
  }
  if (/please sign in|not logged in|not signed in|unauthenticated|unauthori[sz]ed|authentication failed|401|agy login|launch the cli without arguments to sign in/i.test(t)) {
    return SIGNED_OUT;
  }
  if (/quota|rate.?limit|too many requests|resource_exhausted|429|capacity/i.test(t)) {
    return 'Antigravity hit a usage or rate limit. Try again in a moment, or pick another Antigravity model on the Subagents page.';
  }
  return `Antigravity stopped: ${t.slice(-300) || 'it exited without a reason'}`;
}

/** The arguments for one headless `agy` turn: new conversation or resumed via `--conversation`.
 *  `write: true` allows native tools/skills/MCPs headless (`--dangerously-skip-permissions`);
 *  `write: false` enforces read-only (`request-review` + `--settings` deny rules for writes/commands/URL execution).
 *  By default the prompt is piped via stdin; pass `prompt` only if explicitly invoking `-p=<prompt>`. */
export function agyArgs({ model, conversationId, write = false, prompt, addDirs = [] } = {}) {
  const args = ['--output-format', 'stream-json', '--disable-slash-commands'];
  if (write) args.push('--dangerously-skip-permissions');
  else args.push('--settings', READONLY_SETTINGS);
  if (model) args.push('--model', String(model));
  if (conversationId) args.push('--conversation', String(conversationId));
  for (const dir of addDirs ?? []) if (dir) args.push('--add-dir', String(dir));
  if (typeof prompt === 'string' && prompt.length > 0) args.push(`-p=${prompt}`);
  return args;
}

// Map Antigravity native tool names to Jarvis's canonical tool names (agents.mjs GLYPH).
const TOOL_MAP = {
  read_file: 'read_file', view_file: 'read_file', view_file_outline: 'read_file', view_code_item: 'read_file',
  read_resource: 'read_file', read_terminal: 'read_file',
  list_dir: 'list_files', list_files: 'list_files', list_resources: 'list_files',
  list_browser_pages: 'list_files', list_plugin_accounts: 'list_files', list_permissions: 'list_files',
  grep_search: 'search_files', find_by_name: 'search_files', search_files: 'search_files', search_marketplace: 'search_files',
  write_file: 'write_file', write_to_file: 'write_file', edit_file: 'write_file',
  replace_file_content: 'write_file', multi_replace_file_content: 'write_file', sed_file: 'write_file',
  notebook_edit: 'write_file', delete_knowledge: 'write_file', generate_image: 'write_file',
  run_command: 'run_command', send_command_input: 'run_command', command_status: 'run_command',
  notebook_execution: 'run_command', run_workflow: 'run_command', schedule: 'run_command',
  call_mcp_tool: 'run_command', invoke_subagent: 'run_command', define_subagent: 'run_command',
  manage_task: 'run_command', manage_subagents: 'run_command',
  search_web: 'web_search', web_search: 'web_search',
  read_url_content: 'web_fetch', web_fetch: 'web_fetch', open_browser_url: 'web_fetch',
  read_browser_page: 'web_fetch', browser_get_dom: 'web_fetch', browser_get_network_request: 'web_fetch',
  browser_list_network_requests: 'web_fetch', capture_browser_console_logs: 'web_fetch',
  capture_browser_screenshot: 'web_fetch',
  browser_subagent: 'act_in_app', click_browser_pixel: 'act_in_app', execute_browser_javascript: 'act_in_app',
};

/** Maps an Antigravity native tool name to Jarvis's canonical tool name for row glyphs. */
export function mapToolName(name) {
  const raw = String(name ?? '').trim();
  if (!raw) return 'run_command';
  if (TOOL_MAP[raw]) return TOOL_MAP[raw];
  if (raw.startsWith('browser_')) return 'act_in_app';
  if (raw.startsWith('mcp_') || raw.includes(':')) return 'run_command';
  return raw;
}

function toUsage(raw) {
  const u = raw ?? {};
  const usage = { inputTokens: num(u.input_tokens), outputTokens: num(u.output_tokens) };
  if (num(u.thinking_tokens)) usage.reasoningTokens = num(u.thinking_tokens);
  if (num(u.cache_read_tokens)) usage.cacheRead = num(u.cache_read_tokens);
  if (num(u.cache_write_tokens)) usage.cacheWrite = num(u.cache_write_tokens);
  return usage;
}

function extractPlan(rawName, params, su) {
  if (rawName === 'update_focus' && typeof params?.focus === 'string') return params.focus;
  if (rawName === 'plan' && typeof params?.now === 'string') return params.now;
  if (rawName === 'task_boundary' && (params?.TaskStatus || params?.TaskName)) return String(params.TaskStatus || params.TaskName);
  if (rawName === 'update_steps' && Array.isArray(params?.steps)) {
    const active = params.steps.find((s) => s?.status === 'in_progress' && typeof s.title === 'string');
    if (active) return active.title;
  }
  if (typeof su?.focus === 'string' && su.focus.trim()) return su.focus;
  return '';
}

// Every `agy` process this worker started: on worker SIGTERM, forward SIGTERM first so `agy` can clean up its own
// `run_command` subprocesses before escalating to SIGKILL (within agents.mjs's 3s killMs budget).
const children = new Set();
const tempDirs = new Set();
const killAll = (sig = 'SIGKILL') => { for (const c of children) { try { c.kill(sig); } catch {} } };
const cleanTempDirs = () => {
  for (const dir of [...tempDirs]) {
    tempDirs.delete(dir);
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
};
let hooked = false;
let terminating = false;
function hookExit() {
  if (hooked) return;
  hooked = true;
  process.on('exit', () => { killAll('SIGKILL'); cleanTempDirs(); });
  process.once('SIGTERM', () => {
    terminating = true;
    if (!children.size) { cleanTempDirs(); return process.exit(143); }
    const remaining = new Set(children);
    let timer = null, finished = false;
    const done = () => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      killAll('SIGKILL');
      cleanTempDirs();
      process.exit(143);
    };
    const markDone = (c) => {
      remaining.delete(c);
      if (!remaining.size) done();
    };
    for (const c of [...remaining]) {
      if (c.exitCode !== null || c.signalCode !== null) { markDone(c); continue; }
      c.once('exit', () => markDone(c));
      c.once('close', () => markDone(c));
      try { c.kill('SIGTERM'); } catch { markDone(c); }
    }
    if (!finished) timer = setTimeout(done, STOP_GRACE_MS);
  });
}

const IMAGE_EXT = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
};
const MAX_PRIOR_CHARS = 24_000;

function contentText(content) {
  if (typeof content === 'string') return content;
  return (content ?? []).map((p) => (typeof p?.text === 'string' ? p.text : '')).filter(Boolean).join('\n');
}

function renderPriorTranscript(messages) {
  const entries = [];
  let used = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (!m || m.role === 'system') continue;
    const who = m.role === 'user' ? 'User' : m.role === 'assistant' ? 'Assistant' : null;
    if (!who) continue;
    const body = contentText(m.content).trim();
    if (!body) continue;
    const entry = `${who}: ${body}`;
    if (used + entry.length > MAX_PRIOR_CHARS) break;
    entries.unshift(entry);
    used += entry.length + 2;
  }
  if (!entries.length) return '';
  return `<conversation_so_far>\n${entries.join('\n\n')}\n</conversation_so_far>`;
}

function writeImageAttachments(content) {
  if (!Array.isArray(content)) return { imgDir: null, paths: [] };
  const images = content.filter((p) => p?.type === 'image' && typeof p.data === 'string' && p.data.length > 0);
  if (!images.length) return { imgDir: null, paths: [] };
  const imgDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-agy-img-'));
  try { fs.chmodSync(imgDir, 0o700); } catch {}
  tempDirs.add(imgDir);
  const paths = [];
  for (let i = 0; i < images.length; i++) {
    const img = images[i];
    const ext = IMAGE_EXT[String(img.mediaType ?? '').toLowerCase()] ?? '.png';
    const filePath = path.join(imgDir, `attachment-${i + 1}${ext}`);
    fs.writeFileSync(filePath, Buffer.from(img.data, 'base64'), { mode: 0o600 });
    paths.push(filePath);
  }
  return { imgDir, paths };
}

function imageNote(paths) {
  if (!paths.length) return '';
  if (paths.length === 1) {
    return `[Attached image file: ${paths[0]} — inspect this exact file using read_file before answering.]`;
  }
  return `[Attached image files — inspect each exact path using read_file before answering:\n${paths.map((p) => `- ${p}`).join('\n')}]`;
}

function eventQueue() {
  const items = [];
  let wake = null, closed = false;
  return {
    push(e) { if (closed) return; items.push(e); wake?.(); },
    close() { closed = true; wake?.(); },
    async *drain() {
      for (;;) {
        while (items.length) yield items.shift();
        if (closed) return;
        await new Promise((r) => { wake = r; });
        wake = null;
      }
    },
  };
}

/** prompt(content) -> AgentStream. Options: model, system, priorMessages, transformContext, signal, cwd,
 *  write (bool or `() => bool`, re-read each turn), agy ({ bin, args }), onPlan(text), env, addDirs,
 *  conversationId, resume (alias for conversationId), onResume(conversationId). */
export class AntigravityAgent {
  #running = false;
  #conversationId = null;
  #lastText = '';
  #messages = [];
  constructor(options = {}) {
    this.options = options;
    this.#conversationId = options.resume ?? options.conversationId ?? null;
    this.#messages = [
      ...(options.system ? [{ role: 'system', content: options.system }] : []),
      ...(options.priorMessages ?? []),
    ];
  }
  get running() { return this.#running; }
  get lastText() { return this.#lastText; }
  get conversationId() { return this.#conversationId; }
  getMessages() { return [...this.#messages]; }
  steer() {} // no mid-run steering: agentrun queues it as the next turn
  setSignal(signal) { this.options = { ...this.options, signal }; }
  prompt(content) {
    if (this.#running) throw new Error('Agent is already running');
    this.#running = true;
    this.#messages.push({ role: 'user', content });
    return new AgentStream(this.#run(content), () => { this.#running = false; });
  }
  async *#run(content) {
    const o = this.options;
    this.#lastText = '';
    if (o.signal?.aborted || terminating) return { text: '', conversationId: this.#conversationId };

    let activeContent = content;
    let priorBlock = '';
    if (o.transformContext) {
      const loopMsgs = [...(await o.transformContext(this.#messages, {}))];
      if (loopMsgs.length) activeContent = loopMsgs.at(-1).content;
      if (!this.#conversationId && loopMsgs.length > 1) {
        priorBlock = renderPriorTranscript(loopMsgs.slice(0, -1));
      }
    } else if (!this.#conversationId && this.#messages.length > (o.system ? 2 : 1)) {
      priorBlock = renderPriorTranscript(this.#messages.slice(0, -1));
    }

    let imgDir = null;
    const cleanupImgDir = () => {
      if (!imgDir) return;
      const dir = imgDir;
      imgDir = null;
      tempDirs.delete(dir);
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
    };

    try {
      const attached = writeImageAttachments(activeContent);
      imgDir = attached.imgDir;
      const baseText = contentText(activeContent);
      const note = imageNote(attached.paths);
      const userText = note ? (baseText ? `${baseText}\n\n${note}` : note) : baseText;
      const seededUser = !this.#conversationId && priorBlock ? `${priorBlock}\n\n${userText}` : userText;
      const rawInput = this.#conversationId ? userText : `${o.system ? `${o.system}\n\n` : ''}${seededUser}`;
      const input = rawInput.trim() ? rawInput : 'Continue.';

      const write = !!(typeof o.write === 'function' ? o.write() : o.write);
      const { bin, args: pre = [] } = o.agy ?? resolveAgy();
      const addDirs = [...(o.addDirs ?? []), ...(imgDir ? [imgDir] : [])];
      const args = [...pre, ...agyArgs({ model: o.model, cwd: o.cwd, conversationId: this.#conversationId, write, addDirs })];

      const q = eventQueue();
      const stepTexts = new Map();
      const activeTools = new Map();
      let fallbackStep = 0;
      let stderr = '', failure = null, lastError = '', exit = null, resultEvent = null, lastPlan = '';
      let emittedTurnEnd = false, sawTextDelta = false;
      let reportedConvId = this.#conversationId;

      const noteConversationId = (id) => {
        if (typeof id !== 'string' || !id) return;
        this.#conversationId = id;
        if (id !== reportedConvId) {
          reportedConvId = id;
          try { o.onResume?.(id); } catch {}
        }
      };
      const fail = (msg) => { failure ??= agyError(msg, o.model); };
      const emitPlan = (raw) => {
        const clean = String(raw ?? '').replace(/\s+/g, ' ').trim().slice(0, 60);
        if (!clean || clean === lastPlan) return;
        lastPlan = clean;
        try { o.onPlan?.(clean); } catch {}
      };

      const handleMessage = (e) => {
        if (!e || typeof e !== 'object') return;
        if (e.event === 'init') {
          noteConversationId(e.conversation_id);
          return;
        }
        if (e.event === 'step_update') {
          const su = e.step_update ?? {};
          noteConversationId(su.conversation_id);
          if (su.step_type === 'agent_response') {
            const idx = typeof su.step_index === 'number' ? su.step_index : 0;
            if (typeof su.thinking_delta === 'string' && su.thinking_delta.length > 0) {
              q.push({ type: 'thinking_delta', text: su.thinking_delta });
            }
            if (typeof su.text_delta === 'string' && su.text_delta.length > 0) {
              sawTextDelta = true;
              stepTexts.set(idx, (stepTexts.get(idx) ?? '') + su.text_delta);
              q.push({ type: 'text_delta', text: su.text_delta });
            } else if (su.state === 'ACTIVE') {
              q.push({ type: 'thinking_delta', text: '' });
            }
            const plan = extractPlan('', null, su);
            if (plan) emitPlan(plan);
            if (su.state === 'DONE') {
              if (su.usage) {
                const usage = toUsage(su.usage);
                if (usage.reasoningTokens && !stepTexts.has(idx)) q.push({ type: 'thinking_delta', text: '' });
                emittedTurnEnd = true;
                q.push({ type: 'turn_end', usage });
              }
            } else if (su.state === 'ERROR') {
              const err = su.error?.message ?? (typeof su.error === 'string' ? su.error : '');
              if (err) lastError = String(err);
            }
            return;
          }
          if (su.step_type === 'tool') {
            const idx = typeof su.step_index === 'number' ? su.step_index : ++fallbackStep;
            const rawName = String(su.tool_name || su.tool_info?.name || 'tool');
            const params = su.tool_info?.parameters ?? {};
            const mappedName = mapToolName(rawName);
            const plan = extractPlan(rawName, params, su);
            if (plan) emitPlan(plan);
            if (su.state === 'ACTIVE') {
              if (!activeTools.has(idx)) {
                const toolCallId = `agy_step_${idx}`;
                activeTools.set(idx, toolCallId);
                q.push({ type: 'tool_call_start', toolCallId, name: mappedName, args: params });
              } else {
                q.push({ type: 'thinking_delta', text: '' });
              }
            } else if (su.state === 'DONE' || su.state === 'ERROR' || su.state === 'CANCELLED') {
              let toolCallId = activeTools.get(idx);
              if (!toolCallId) {
                toolCallId = `agy_step_${idx}`;
                q.push({ type: 'tool_call_start', toolCallId, name: mappedName, args: params });
              }
              activeTools.delete(idx);
              const isError = su.state === 'ERROR' || su.state === 'CANCELLED' || !!su.tool_info?.error;
              const errMsg = su.tool_info?.error?.message ?? (typeof su.tool_info?.error === 'string' ? su.tool_info.error : '');
              const result = isError ? String(errMsg || su.tool_info?.output || '') : String(su.tool_info?.output ?? '');
              const durationMs = typeof su.duration_seconds === 'number' && Number.isFinite(su.duration_seconds) ? Math.round(su.duration_seconds * 1000) : undefined;
              q.push({ type: 'tool_call_end', toolCallId, result, isError, ...(durationMs !== undefined ? { durationMs } : {}) });
            }
            return;
          }
          const plan = extractPlan('', null, su);
          if (plan) emitPlan(plan);
          return;
        }
        if (e.event === 'result') {
          const r = e.result ?? {};
          noteConversationId(r.conversation_id);
          resultEvent = r;
          if (!emittedTurnEnd && r.usage) {
            emittedTurnEnd = true;
            q.push({ type: 'turn_end', usage: toUsage(r.usage) });
          }
          if (r.status === 'ERROR' || r.finished_reason === 'error' || r.error) {
            fail(r.error || lastError || 'Antigravity returned an error');
          }
          return;
        }
        if (e.event === 'error' || e.type === 'error') {
          const msg = String(e.error?.message ?? e.error ?? e.message ?? '');
          if (msg) lastError = msg;
        }
      };

      hookExit();
      const child = spawn(bin, args, {
        cwd: o.cwd,
        env: buildEnv(o.env ?? process.env, bin, process.platform, o.timeZone),
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
      children.add(child);

      let killTimer = null;
      const abort = () => {
        if (exit) return;
        try { child.kill('SIGTERM'); } catch {}
        if (!killTimer) {
          killTimer = setTimeout(() => {
            if (!exit) { try { child.kill('SIGKILL'); } catch {} }
          }, KILL_GRACE_MS);
          killTimer.unref?.();
        }
      };

      const parseOut = ndjson(handleMessage);
      child.on('error', (err) => {
        const missingBin = err.code === 'ENOENT' && (!o.cwd || fs.existsSync(o.cwd));
        fail(missingBin ? NOT_FOUND : String(err.message));
        exit ??= { code: null, sig: null, error: err };
        children.delete(child);
        clearTimeout(killTimer);
        q.close();
      });
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (d) => { stderr = (stderr + d).slice(-STDERR_TAIL_CHARS); });
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', parseOut);
      child.stdout.on('end', () => parseOut.flush());
      child.on('close', (code, sig) => {
        parseOut.flush();
        for (const toolCallId of activeTools.values()) {
          q.push({ type: 'tool_call_end', toolCallId, result: '', isError: true });
        }
        activeTools.clear();
        exit = { code, sig };
        children.delete(child);
        clearTimeout(killTimer);
        q.close();
      });
      child.stdin.on('error', () => {});
      child.stdin.end(input);

      o.signal?.addEventListener('abort', abort, { once: true });
      try {
        for await (const ev of q.drain()) yield ev;
      } finally {
        o.signal?.removeEventListener('abort', abort);
        if (!exit) abort();
      }

      // Final assistant text: prefer the last non-empty `agent_response` step (excluding earlier pre-tool narration),
      // falling back to `result.response`, or an explicit summary when headless read-only mode auto-denied all actions.
      let finalText = '';
      for (const [, chunk] of [...stepTexts.entries()].sort((a, b) => b[0] - a[0])) {
        if (chunk.trim()) { finalText = chunk.trim(); break; }
      }
      if (!finalText && typeof resultEvent?.response === 'string' && resultEvent.response.trim()) {
        finalText = resultEvent.response.trim();
      }
      if (!finalText && resultEvent?.status === 'SUCCESS' && Array.isArray(resultEvent.denied_actions) && resultEvent.denied_actions.length) {
        const acts = resultEvent.denied_actions.map((d) => d?.display_name || d?.action).filter(Boolean);
        finalText = `Blocked because actions are disabled: ${acts.join(', ') || 'tool permission denied'}.`;
      }
      this.#lastText = finalText;

      if (o.signal?.aborted) return { text: this.#lastText, conversationId: this.#conversationId };
      if (!failure && exit?.code !== 0) fail(lastError || stderr || `exit ${exit?.code ?? exit?.sig}`);
      if (failure) {
        yield { type: 'error', error: new Error(failure) };
      } else {
        if (finalText) this.#messages.push({ role: 'assistant', content: finalText });
        if (!sawTextDelta && finalText) yield { type: 'text_delta', text: finalText };
      }
      return { text: this.#lastText, conversationId: this.#conversationId };
    } finally {
      cleanupImgDir();
    }
  }
}
