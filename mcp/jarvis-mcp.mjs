#!/usr/bin/env node
// Jarvis MCP Server — zero-dependency Node.js stdio Model Context Protocol server.
// Talks to a running Jarvis desktop app over ~/Jarvis/Data/control.sock (newline-delimited JSON)
// and falls back gracefully to reading/updating ~/Jarvis/Data/{settings.json,memory.json} on disk
// when Jarvis.app is offline. NEVER writes non-JSON-RPC output to stdout.

import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  existsSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from 'node:fs';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const SERVER_INFO = {
  name: 'jarvis',
  version: '1.0.0',
};

export const DEFAULT_TIME_ZONE = 'America/Sao_Paulo';

export function resolveTimeZone(raw) {
  const candidate = typeof raw === 'string' ? raw.trim() : '';
  if (!candidate) return DEFAULT_TIME_ZONE;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: candidate });
    return candidate;
  } catch {
    return DEFAULT_TIME_ZONE;
  }
}

const DEFAULT_TZ = resolveTimeZone(process.env.JARVIS_TIME_ZONE);
const UTC_TZ_RE = /^(?:UTC|GMT|Etc\/(?:UTC|GMT))$/i;
if (isMainModule() || !process.env.TZ || UTC_TZ_RE.test(process.env.TZ.trim())) {
  process.env.TZ = DEFAULT_TZ;
}

export const SUPPORTED_PROTOCOL_VERSIONS = [
  '2025-11-25',
  '2025-06-18',
  '2025-03-26',
  '2024-11-05',
];

const DEFAULT_PROTOCOL_VERSION = '2025-06-18';
const MAX_FRAME_BYTES = 16 * 1024 * 1024;
const OLD_ROOT_NAME = 'Roamies';
const FACT_CAP = 150;
const COMMITMENT_CAP = 200;
const VALID_MOODS = new Set(['normal', 'happy', 'concerned', 'determined', 'surprised', 'thinking']);

function debugLog(...args) {
  if (process.env.JARVIS_MCP_DEBUG === '1') {
    process.stderr.write(`[jarvis-mcp] ${args.map(String).join(' ')}\n`);
  }
}

// ---------- Data paths (mirrors showcase/tauri/sidecar/datadir.mjs, read-only resolution) ----------

function isDir(p) {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function isFile(p) {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

/**
 * Resolves Jarvis paths identically to datadir.mjs (agent/non-migrating mode).
 * JARVIS_DATA_DIR stands in for the home folder (so data lives in <JARVIS_DATA_DIR>/Jarvis/Data).
 */
export function resolvePaths(env = process.env) {
  const home = os.homedir();
  const base = env.JARVIS_DATA_DIR || home;
  const oldBase = env.JARVIS_DATA_DIR || path.join(home, '.gg');

  const newRoot = path.join(base, 'Jarvis');
  const oldRoot = path.join(base, OLD_ROOT_NAME);
  const root = existsSync(newRoot) || !isDir(oldRoot) ? newRoot : oldRoot;

  const newDir = path.join(root, 'Data');
  const newConfig = path.join(newDir, 'settings.json');
  const oldDir = path.join(oldBase, 'sidekick');
  const oldConfig = path.join(oldBase, 'sidekick.json');

  const hasOld = isDir(oldDir) || existsSync(oldConfig);
  const useLegacy = !existsSync(newDir) && hasOld;

  const dir = useLegacy ? oldDir : newDir;
  const config = useLegacy ? oldConfig : newConfig;
  const memory = path.join(dir, 'memory.json');
  const sock = env.JARVIS_CONTROL_SOCK || path.join(dir, 'control.sock');
  const appPath = env.JARVIS_APP_PATH || '/Applications/Jarvis.app';
  const handsPath = env.JARVIS_HANDS_PATH || path.join(appPath, 'Contents', 'MacOS', 'jarvis-hands');

  return {
    home,
    base,
    root,
    dir,
    config,
    memory,
    sock,
    skillsDir: path.join(root, 'Skills'),
    appPath,
    handsPath,
    legacy: useLegacy,
  };
}

// ---------- Safe atomic JSON storage (mirrors showcase/tauri/sidecar/store.mjs) ----------

const writeChains = new Map();

function readJsonSafe(file, { backup = false } = {}) {
  const tryRead = (f) => JSON.parse(readFileSync(f, 'utf8'));
  try {
    return tryRead(file);
  } catch (err) {
    if (backup && existsSync(`${file}.bak`)) {
      try {
        return tryRead(`${file}.bak`);
      } catch {
        return null;
      }
    }
    if (err?.code !== 'ENOENT') {
      debugLog(`failed to parse ${file}: ${err?.message || err}`);
    }
    return null;
  }
}

function writeJsonAtomic(file, data, { backup = false } = {}) {
  const run = async () => {
    await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    const tmp = `${file}.${process.pid}.${randomBytes(3).toString('hex')}.tmp`;
    const fh = await fs.open(tmp, 'w', 0o600);
    try {
      await fh.writeFile(JSON.stringify(data, null, 2));
      await fh.sync();
    } finally {
      await fh.close();
    }
    if (backup && existsSync(file)) {
      await fs.copyFile(file, `${file}.bak`).catch(() => {});
    }
    await fs.rename(tmp, file);
  };
  const next = (writeChains.get(file) ?? Promise.resolve()).then(run, run);
  writeChains.set(file, next.catch(() => {}));
  return next;
}

function loadMemoryFromDisk(memoryFile) {
  const raw = readJsonSafe(memoryFile, { backup: true });
  if (typeof raw?.version === 'number' && raw.version > 1) {
    return {
      readOnly: true,
      version: raw.version,
      commitments: Array.isArray(raw.commitments) ? raw.commitments : [],
      facts: Array.isArray(raw.facts) ? raw.facts : [],
    };
  }
  const data = raw?.version === 1 && Array.isArray(raw.commitments)
    ? { ...raw, commitments: raw.commitments.slice(), facts: Array.isArray(raw.facts) ? raw.facts.slice() : [] }
    : { version: 1, commitments: [], facts: [] };
  return { readOnly: false, ...data };
}

function newId(prefix, mem) {
  const taken = new Set([
    ...(mem.commitments ?? []).map((x) => x.id),
    ...(mem.facts ?? []).map((x) => x.id),
  ]);
  for (;;) {
    const id = `${prefix}${randomBytes(3).toString('hex')}`;
    if (!taken.has(id)) return id;
  }
}

// ---------- Due & Repeat parsing (mirrors showcase/tauri/sidecar/store.mjs) ----------

const UNIT = {
  s: 1e3, sec: 1e3, secs: 1e3, second: 1e3, seconds: 1e3,
  m: 6e4, min: 6e4, mins: 6e4, minute: 6e4, minutes: 6e4,
  h: 36e5, hr: 36e5, hrs: 36e5, hour: 36e5, hours: 36e5,
  d: 864e5, day: 864e5, days: 864e5,
};

export function parseDue(due, now = Date.now()) {
  if (due == null || due === '') return null;
  if (typeof due === 'number') {
    return Number.isFinite(due) && due > 0 ? Math.round(due) : undefined;
  }
  const raw = String(due).trim();
  if (/^\d{10,13}$/.test(raw)) {
    const n = Number(raw);
    return Number.isFinite(n) ? (raw.length === 10 ? n * 1000 : n) : undefined;
  }
  const s = raw.toLowerCase();
  const rel = /^(?:in\s+)?((?:\d+(?:\.\d+)?\s*[a-z]+\s*)+)$/.exec(s);
  if (rel && /^in\s/.test(s)) {
    let ms = 0;
    for (const [, n, u] of rel[1].matchAll(/(\d+(?:\.\d+)?)\s*([a-z]+)/g)) {
      if (!UNIT[u]) return undefined;
      ms += parseFloat(n) * UNIT[u];
    }
    return ms > 0 ? Math.round(now + ms) : undefined;
  }
  const d = /^\d{4}-\d{2}-\d{2}$/.test(s) ? new Date(`${s}T10:00`) : new Date(raw);
  return Number.isNaN(d.getTime()) ? undefined : d.getTime();
}

const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const DAY_WORDS = {
  sun: 0, sunday: 0, sundays: 0,
  mon: 1, monday: 1, mondays: 1,
  tue: 2, tues: 2, tuesday: 2, tuesdays: 2,
  wed: 3, wednesday: 3, wednesdays: 3,
  thu: 4, thur: 4, thurs: 4, thursday: 4, thursdays: 4,
  fri: 5, friday: 5, fridays: 5,
  sat: 6, saturday: 6, saturdays: 6,
};
const MIN_REPEAT_MS = 5 * 6e4;

export function parseRepeat(text) {
  if (text == null) return null;
  let s = String(text).trim().toLowerCase().replace(/\s+/g, ' ').replace(/^(?:repeat(?:s|ing)?|recurring)\s+/, '');
  if (s === '' || s === 'none' || s === 'never' || s === 'no' || s === 'off') return null;
  const named = {
    daily: 'daily', 'every day': 'daily', 'each day': 'daily',
    weekdays: 'weekdays', 'every weekday': 'weekdays', 'on weekdays': 'weekdays',
    weekly: 'weekly', 'every week': 'weekly',
    monthly: 'monthly', 'every month': 'monthly',
    yearly: 'yearly', annually: 'yearly', 'every year': 'yearly',
    hourly: 'every 1 hour', 'every hour': 'every 1 hour',
    weekends: 'sat,sun', 'every weekend': 'sat,sun', 'on weekends': 'sat,sun',
    fortnightly: 'every 2 weeks',
  };
  if (named[s]) s = named[s];
  if (s === 'daily') return { spec: s, rule: { days: 1 } };
  if (s === 'weekdays') return { spec: s, rule: { days: 1, on: [1, 2, 3, 4, 5] } };
  if (s === 'weekly') return { spec: s, rule: { days: 7 } };
  if (s === 'monthly') return { spec: s, rule: { months: 1 } };
  if (s === 'yearly') return { spec: s, rule: { months: 12 } };
  const every = /^every (\d+) ?([a-z]+)$/.exec(s);
  if (every) {
    const n = parseInt(every[1], 10);
    const u = every[2].replace(/s$/, '');
    if (!(n >= 1 && n <= 1000)) return undefined;
    const plural = (w) => `every ${n} ${w}${n === 1 ? '' : 's'}`;
    if (['m', 'min', 'minute', 'h', 'hr', 'hour'].includes(u)) {
      const unit = u.startsWith('h') ? 'hour' : 'minute';
      const ms = n * (unit === 'hour' ? 36e5 : 6e4);
      return ms < MIN_REPEAT_MS ? undefined : { spec: plural(unit), rule: { ms } };
    }
    if (['d', 'day'].includes(u)) return { spec: n === 1 ? 'daily' : plural('day'), rule: { days: n } };
    if (['w', 'wk', 'week'].includes(u)) return { spec: n === 1 ? 'weekly' : plural('week'), rule: { days: 7 * n } };
    if (['mo', 'month'].includes(u)) return { spec: n === 1 ? 'monthly' : plural('month'), rule: { months: n } };
    if (['y', 'yr', 'year'].includes(u)) return { spec: n === 1 ? 'yearly' : plural('year'), rule: { months: 12 * n } };
    return undefined;
  }
  const words = s.replace(/^(?:every|on|each) /, '').split(/\s*(?:,|\band\b|&|\/|\s)\s*/).filter(Boolean);
  if (words.length && words.every((w) => w in DAY_WORDS)) {
    const on = [...new Set(words.map((w) => DAY_WORDS[w]))].sort((a, b) => a - b);
    if (on.length === 7) return { spec: 'daily', rule: { days: 1 } };
    if (on.join() === '1,2,3,4,5') return { spec: 'weekdays', rule: { days: 1, on } };
    return { spec: on.map((d) => DAYS[d]).join(','), rule: { days: 1, on } };
  }
  return undefined;
}

function startOfDay(ms) {
  const d = new Date(ms);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

function stepLocal(start, { days = 0, months = 0 }) {
  const s = new Date(start);
  if (months) {
    const y = s.getFullYear();
    const m = s.getMonth() + months;
    const last = new Date(y, m + 1, 0).getDate();
    return new Date(y, m, Math.min(s.getDate(), last), s.getHours(), s.getMinutes(), s.getSeconds()).getTime();
  }
  return new Date(s.getFullYear(), s.getMonth(), s.getDate() + days, s.getHours(), s.getMinutes(), s.getSeconds()).getTime();
}

export function nextOccurrence(rule, start, after) {
  if (rule.ms) return start > after ? start : start + (Math.floor((after - start) / rule.ms) + 1) * rule.ms;
  if (rule.months) {
    const a = new Date(after);
    const s = new Date(start);
    let k = Math.max(0, (a.getFullYear() - s.getFullYear()) * 12 + a.getMonth() - s.getMonth() - 1);
    k -= k % rule.months;
    for (;; k += rule.months) {
      const t = stepLocal(start, { months: k });
      if (t > after) return t;
    }
  }
  let k = Math.max(0, Math.round((startOfDay(after) - startOfDay(start)) / 864e5) - 1);
  k -= k % rule.days;
  for (let i = 0; i < 400; i++, k += rule.days) {
    const t = stepLocal(start, { days: k });
    if (t > after && (!rule.on || rule.on.includes(new Date(t).getDay()))) return t;
  }
  return null;
}

function listCommitmentItems(commitments, now = Date.now()) {
  const today = startOfDay(now);
  const tomorrow = startOfDay(today + 36 * 36e5);
  const shown = commitments.filter((c) => c.status === 'open' || (c.status === 'done' && (c.doneAt ?? 0) >= today));
  const item = (c) => ({
    id: c.id,
    text: c.text,
    due: c.due ?? null,
    done: c.status === 'done',
    overdue: c.status === 'open' && !!c.due && c.due < now,
    kind: c.kind ?? 'commitment',
    repeat: c.repeat ?? null,
  });
  const order = (a, b) => ((a.status === 'done') - (b.status === 'done'))
    || ((a.due ?? Infinity) - (b.due ?? Infinity))
    || ((a.createdAt ?? 0) - (b.createdAt ?? 0));
  const isToday = (c) => (c.status === 'done'
    ? (c.due == null || c.due < tomorrow)
    : c.due != null && c.due < tomorrow);
  return {
    today: shown.filter(isToday).sort(order).map(item),
    later: shown.filter((c) => !isToday(c)).sort(order).map(item),
  };
}

// ---------- Second Brain inspection (mirrors showcase/tauri/sidecar/secondbrain.mjs) ----------

const BRAIN_SUBS = [
  { key: 'raw', name: '_raw', also: [] },
  { key: 'context', name: '_context', also: ['wiki'] },
  { key: 'research', name: '_research', also: [] },
  { key: 'projects', name: 'projects', also: [] },
  { key: 'agents', name: '.agents', also: [] },
];
const BRAIN_KEYS = ['root', ...BRAIN_SUBS.map((s) => s.key)];
const RULE_FILES = ['AGENTS.md', 'CLAUDE.md'];

function expandTilde(raw, home) {
  let d = String(raw ?? '').trim().replace(/^["']|["']$/g, '');
  if (!d) return '';
  if (d === '~' || d.startsWith('~/') || d.startsWith('~\\')) d = path.join(home, d.slice(1));
  return path.isAbsolute(d) ? path.resolve(d) : '';
}

function caseInsensitiveFind(baseDir, rel, wantDir) {
  if (!baseDir || !isDir(baseDir)) return null;
  let at = baseDir;
  for (const part of rel.split('/')) {
    let entries;
    try {
      entries = readdirSync(at);
    } catch {
      return null;
    }
    const hit = entries.find((e) => e.toLowerCase() === part.toLowerCase());
    if (!hit) return null;
    at = path.join(at, hit);
  }
  return (wantDir ? isDir(at) : isFile(at)) ? at : null;
}

function resolveSecondBrainConfig(saved, home) {
  if (!saved) return null;
  let obj;
  if (typeof saved === 'string') {
    const root = expandTilde(saved, home);
    if (!root) return null;
    obj = { root };
  } else if (typeof saved === 'object' && !Array.isArray(saved)) {
    const root = expandTilde(saved.root, home);
    if (!root) return null;
    obj = Object.fromEntries(BRAIN_KEYS.map((k) => [k, expandTilde(saved[k], home)]));
  } else {
    return null;
  }

  if (!isDir(obj.root)) {
    return { root: obj.root, missing: true, using: null };
  }

  const using = { root: obj.root };
  for (const sub of BRAIN_SUBS) {
    const explicit = obj[sub.key];
    if (explicit && isDir(explicit)) {
      using[sub.key] = explicit;
    } else {
      const detected = [sub.name, ...sub.also]
        .map((name) => caseInsensitiveFind(obj.root, name, true))
        .find(Boolean) ?? '';
      using[sub.key] = detected;
    }
  }
  using.skills = using.agents ? (caseInsensitiveFind(using.agents, 'skills', true) ?? path.join(using.agents, 'skills')) : '';
  return { root: obj.root, missing: false, using };
}

function listDirSummary(dirPath, maxEntries = 50) {
  if (!dirPath || !isDir(dirPath)) return null;
  let raw;
  try {
    raw = readdirSync(dirPath, { withFileTypes: true });
  } catch (err) {
    return { path: dirPath, error: err?.message || String(err), entries: [] };
  }
  const filtered = raw
    .filter((d) => d.name !== '.DS_Store' && d.name !== '.git')
    .map((d) => ({
      name: d.name,
      type: d.isDirectory() ? 'dir' : d.isFile() ? 'file' : 'other',
    }))
    .sort((a, b) => (a.type === 'dir' ? 0 : 1) - (b.type === 'dir' ? 0 : 1) || a.name.localeCompare(b.name));

  return {
    path: dirPath,
    totalEntries: filtered.length,
    truncated: filtered.length > maxEntries,
    entries: filtered.slice(0, maxEntries),
  };
}

function listSkillsDir(dirPath, maxEntries = 50) {
  if (!dirPath || !isDir(dirPath)) return null;
  let raw;
  try {
    raw = readdirSync(dirPath, { withFileTypes: true });
  } catch (err) {
    return { path: dirPath, error: err?.message || String(err), skills: [] };
  }
  const skills = [];
  for (const d of raw) {
    if (d.name.startsWith('.')) continue;
    const full = path.join(dirPath, d.name);
    if (d.isDirectory()) {
      const skillMd = caseInsensitiveFind(full, 'SKILL.md', false);
      skills.push({
        name: d.name,
        path: full,
        skillFile: skillMd,
      });
    } else if (d.isFile() && /\.md$/i.test(d.name)) {
      skills.push({
        name: d.name.replace(/\.md$/i, ''),
        path: full,
        skillFile: full,
      });
    }
  }
  skills.sort((a, b) => a.name.localeCompare(b.name));
  return {
    path: dirPath,
    totalSkills: skills.length,
    truncated: skills.length > maxEntries,
    skills: skills.slice(0, maxEntries),
  };
}

export function inspectSecondBrain(savedConfig, paths, { maxEntriesPerSection = 50 } = {}) {
  const cap = Math.max(1, Math.min(200, Math.floor(Number(maxEntriesPerSection) || 50)));
  const jarvisSkills = listSkillsDir(paths.skillsDir, cap);

  const resolved = resolveSecondBrainConfig(savedConfig, paths.home);
  if (!resolved) {
    return {
      configured: false,
      root: null,
      missing: false,
      rulesFile: null,
      sections: {
        context: null,
        wiki: null,
        projects: null,
        research: null,
        raw: null,
        skills: null,
      },
      jarvisSkills,
      note: 'No Second Brain folder is configured in Jarvis settings.',
    };
  }

  if (resolved.missing || !resolved.using) {
    return {
      configured: true,
      root: resolved.root,
      missing: true,
      rulesFile: null,
      sections: {
        context: null,
        wiki: null,
        projects: null,
        research: null,
        raw: null,
        skills: null,
      },
      jarvisSkills,
      note: `Configured Second Brain root does not exist on disk: ${resolved.root}`,
    };
  }

  const u = resolved.using;
  const rulesFile = RULE_FILES.map((name) => caseInsensitiveFind(u.root, name, false)).find(Boolean) ?? null;
  const nestedWiki = u.context ? caseInsensitiveFind(u.context, 'wiki', true) : null;

  return {
    configured: true,
    root: u.root,
    missing: false,
    rulesFile,
    locations: {
      root: u.root,
      context: u.context || null,
      wiki: nestedWiki && nestedWiki !== u.context ? nestedWiki : null,
      projects: u.projects || null,
      research: u.research || null,
      raw: u.raw || null,
      agents: u.agents || null,
      skills: u.skills && isDir(u.skills) ? u.skills : null,
    },
    sections: {
      context: listDirSummary(u.context, cap),
      wiki: nestedWiki && nestedWiki !== u.context ? listDirSummary(nestedWiki, cap) : null,
      projects: listDirSummary(u.projects, cap),
      research: listDirSummary(u.research, cap),
      raw: listDirSummary(u.raw, cap),
      skills: listSkillsDir(u.skills, cap),
    },
    jarvisSkills,
  };
}

// ---------- control.sock newline-delimited JSON IPC client ----------

let ipcSeq = 1;

export function callControlSocket(sockPath, method, params = {}, { timeoutMs = 4000 } = {}) {
  return new Promise((resolve) => {
    if (!sockPath || !existsSync(sockPath)) {
      resolve({ connected: false, reason: 'socket_not_found' });
      return;
    }

    const reqId = ipcSeq++;
    let settled = false;
    let buf = '';

    const socket = net.createConnection({ path: sockPath });

    const done = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        socket.destroy();
      } catch {}
      resolve(result);
    };

    const timer = setTimeout(() => {
      done({ connected: false, reason: 'timeout' });
    }, timeoutMs);
    timer.unref?.();

    socket.on('connect', () => {
      const payload = JSON.stringify({ id: reqId, method, params }) + '\n';
      socket.write(payload, 'utf8');
    });

    socket.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      for (;;) {
        const nl = buf.indexOf('\n');
        if (nl < 0) break;
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        if (msg && (msg.id === undefined || msg.id === reqId)) {
          if (msg.ok) {
            done({ connected: true, ok: true, result: msg.result ?? {} });
          } else {
            done({ connected: true, ok: false, error: String(msg.error || 'Jarvis returned an error') });
          }
          return;
        }
      }
    });

    socket.on('error', (err) => {
      done({ connected: false, reason: err?.code || err?.message || 'socket_error' });
    });

    socket.on('end', () => {
      if (!settled) {
        const tail = buf.trim();
        if (tail) {
          try {
            const msg = JSON.parse(tail);
            if (msg?.ok) {
              done({ connected: true, ok: true, result: msg.result ?? {} });
              return;
            }
            if (msg && msg.ok === false) {
              done({ connected: true, ok: false, error: String(msg.error || 'Jarvis returned an error') });
              return;
            }
          } catch {}
        }
        done({ connected: false, reason: 'closed_without_response' });
      }
    });
  });
}

// ---------- MCP Tool Definitions ----------

export const TOOLS = [
  {
    name: 'jarvis_status',
    description: 'Check whether Jarvis is currently running (via control.sock) and inspect its state, UI language, voice mode, Gemini Live status, permissions, Second Brain configuration, Antigravity engine status, and memory/commitment counts. Falls back to disk settings when Jarvis is offline.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
    annotations: {
      title: 'Jarvis Status',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: 'jarvis_launch',
    description: 'Launch /Applications/Jarvis.app on macOS and optionally wait for its local control.sock IPC bridge to come online.',
    inputSchema: {
      type: 'object',
      properties: {
        wait: {
          type: 'boolean',
          description: 'Wait for control.sock to come online after launching (default: true).',
        },
        timeoutMs: {
          type: 'integer',
          minimum: 500,
          maximum: 30000,
          description: 'Maximum milliseconds to wait for Jarvis to become reachable when wait is true (default: 8000).',
        },
      },
      additionalProperties: false,
    },
    annotations: {
      title: 'Launch Jarvis',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: 'jarvis_speak',
    description: 'Ask the running Jarvis companion to speak aloud and/or display an on-screen speech bubble.',
    inputSchema: {
      type: 'object',
      properties: {
        text: {
          type: 'string',
          minLength: 1,
          maxLength: 2000,
          description: 'Text for Jarvis to say or show on screen.',
        },
        mood: {
          type: 'string',
          enum: ['normal', 'happy', 'concerned', 'determined', 'surprised', 'thinking'],
          description: 'Optional visual expression/mood for Jarvis (default: normal).',
        },
      },
      required: ['text'],
      additionalProperties: false,
    },
    annotations: {
      title: 'Jarvis Speak',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
  },
  {
    name: 'jarvis_ask',
    description: 'Send a prompt, question, or desktop task (screen inspection, drawing/pointing, or desktop action) to the running Jarvis companion.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: {
          type: 'string',
          minLength: 1,
          maxLength: 8000,
          description: 'Request or instruction to send to Jarvis.',
        },
      },
      required: ['prompt'],
      additionalProperties: false,
    },
    annotations: {
      title: 'Ask Jarvis',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
  },
  {
    name: 'jarvis_memory_list',
    description: 'List all long-term facts remembered by Jarvis about the user. Uses control.sock when Jarvis is running, or reads memory.json from disk when offline.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
    annotations: {
      title: 'List Jarvis Memory',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: 'jarvis_memory_add',
    description: 'Store a long-term fact in Jarvis memory (deduplicated). Uses control.sock when Jarvis is running, or updates memory.json atomically on disk when offline.',
    inputSchema: {
      type: 'object',
      properties: {
        text: {
          type: 'string',
          minLength: 1,
          maxLength: 240,
          description: 'Fact to remember.',
        },
      },
      required: ['text'],
      additionalProperties: false,
    },
    annotations: {
      title: 'Add Jarvis Memory',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: 'jarvis_memory_forget',
    description: 'Remove a remembered fact from Jarvis memory by exact id or case-insensitive text query.',
    inputSchema: {
      type: 'object',
      properties: {
        id: {
          type: 'string',
          description: 'Exact fact id (e.g. f1a2b3c) to remove.',
        },
        query: {
          type: 'string',
          description: 'Case-insensitive substring to match against remembered facts when id is omitted.',
        },
        all: {
          type: 'boolean',
          description: 'When query matches multiple facts, remove all matches instead of returning an ambiguous list (default: false).',
        },
      },
      additionalProperties: false,
    },
    annotations: {
      title: 'Forget Jarvis Memory',
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: 'jarvis_commitments_list',
    description: 'List open commitments and reminders tracked by Jarvis (plus today/later grouping). Falls back to memory.json when offline.',
    inputSchema: {
      type: 'object',
      properties: {
        includeDoneToday: {
          type: 'boolean',
          description: 'Include items completed today in the today/later breakdown (default: true).',
        },
      },
      additionalProperties: false,
    },
    annotations: {
      title: 'List Jarvis Commitments',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: 'jarvis_commitments_add',
    description: 'Create a commitment or reminder in Jarvis with optional due date/time and repeat schedule.',
    inputSchema: {
      type: 'object',
      properties: {
        text: {
          type: 'string',
          minLength: 1,
          maxLength: 200,
          description: 'Commitment or reminder description.',
        },
        due: {
          type: 'string',
          description: 'Optional due time: ISO local time ("YYYY-MM-DD", "YYYY-MM-DDTHH:mm") or relative ("in 15m", "in 2h", "in 1 day").',
        },
        repeat: {
          type: 'string',
          description: 'Optional recurrence rule ("daily", "weekdays", "weekly", "monthly", "yearly", "every 2 hours", "mon,wed,fri"). Requires due.',
        },
        kind: {
          type: 'string',
          enum: ['commitment', 'reminder'],
          description: 'Item kind: "commitment" (open until completed) or "reminder" (auto-done after firing). Default: "commitment".',
        },
      },
      required: ['text'],
      additionalProperties: false,
    },
    annotations: {
      title: 'Add Jarvis Commitment',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
  },
  {
    name: 'jarvis_second_brain_info',
    description: 'Inspect Jarvis’s configured Second Brain root directory and list files/subfolders under _context, projects, _research, _raw, and skills.',
    inputSchema: {
      type: 'object',
      properties: {
        maxEntriesPerSection: {
          type: 'integer',
          minimum: 1,
          maximum: 200,
          description: 'Maximum entries to return per section (default: 50).',
        },
      },
      additionalProperties: false,
    },
    annotations: {
      title: 'Second Brain Info',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: 'jarvis_list_windows',
    description: 'List visible macOS desktop windows (front-to-back) through the running Jarvis app (inherits Jarvis.app TCC permissions, falling back to jarvis-hands when offline).',
    inputSchema: {
      type: 'object',
      properties: {
        app: {
          type: 'string',
          description: 'Optional case-insensitive substring filter on application name.',
        },
      },
      additionalProperties: false,
    },
    annotations: {
      title: 'List macOS Windows',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: 'jarvis_permissions',
    description: 'Check macOS Accessibility and Screen Recording permissions inside the running Jarvis.app process, plus allowActions/skipAllow flags. Optionally opens the exact System Settings privacy pane if a permission is missing.',
    inputSchema: {
      type: 'object',
      properties: {
        openSettings: {
          type: 'string',
          enum: ['accessibility', 'screen'],
          description: 'Optional macOS Privacy & Security pane to open ("accessibility" or "screen").',
        },
      },
      additionalProperties: false,
    },
    annotations: {
      title: 'Check Jarvis macOS Permissions',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: 'jarvis_screenshot',
    description: 'Capture a screenshot of the Mac screen, the frontmost app window, a specific app ("Google Chrome", "Safari", "Notes", "browser"), or "window:<id>" via Jarvis.app. Returns the image PLUS live windowText (app, title, controls, and visible text) right in the text response so you can answer immediately in one turn without calling read_file unless pixel-level visual inspection is needed.',
    inputSchema: {
      type: 'object',
      properties: {
        target: {
          type: 'string',
          description: 'What to capture: "front" (default, active window), "screen" (entire display), an app name (e.g. "browser", "Safari", "Figma"), or "window:<id>".',
        },
      },
      additionalProperties: false,
    },
    annotations: {
      title: 'Capture macOS Screen or Window',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: 'jarvis_read_window',
    description: 'Read interactive UI controls (buttons, links, text fields, checkboxes with numeric ids) and visible/offscreen text from a macOS window using Jarvis.app Accessibility permissions.',
    inputSchema: {
      type: 'object',
      properties: {
        target: {
          type: 'string',
          description: 'Window target: "front" (default), an app name (e.g. "Google Chrome", "Notes"), or "browser".',
        },
      },
      additionalProperties: false,
    },
    annotations: {
      title: 'Read macOS Window Controls & Text',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: 'jarvis_act_in_app',
    description: 'Take control of a macOS app through Jarvis.app: click buttons/links by visible text (click_text) or id (click) or screenshot coordinates (click_at), fill text fields (fill), type text (type), press keys/shortcuts (key, e.g. "return", "cmd+l", "tab"), pick dropdown options (choose), scroll (scroll), or wait. Enforces all Jarvis safety rules and HANDS_OFF protections.',
    inputSchema: {
      type: 'object',
      properties: {
        target: {
          type: 'string',
          description: 'Target window: "front" (default), an app name (e.g. "Google Chrome", "Notes", "Spotify"), or "browser".',
        },
        foreground: {
          type: 'boolean',
          description: 'Bring the target app window to the front before acting (default: true for reliable clicks/typing in modern macOS/Chrome/Electron apps).',
        },
        steps: {
          type: 'array',
          minItems: 1,
          maxItems: 40,
          description: 'Ordered list of actions to execute in the target app.',
          items: {
            type: 'object',
            properties: {
              do: {
                type: 'string',
                enum: ['click_text', 'fill', 'choose', 'scroll', 'set', 'focus', 'click', 'type', 'key', 'click_at', 'wait'],
              },
              id: { type: 'integer' },
              field: { type: 'string' },
              text: { type: 'string' },
              option: { type: 'string' },
              near: { type: 'string' },
              key: { type: 'string' },
              direction: { type: 'string', enum: ['down', 'up', 'left', 'right'] },
              amount: { type: 'integer' },
              to_end: { type: 'boolean' },
              x: { type: 'number' },
              y: { type: 'number' },
              seconds: { type: 'number' },
            },
            required: ['do'],
          },
        },
      },
      required: ['steps'],
      additionalProperties: false,
    },
    annotations: {
      title: 'Control macOS App',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
  },
  {
    name: 'jarvis_window',
    description: 'Move, resize, tile, arrange side-by-side, maximize, center, minimize, unminimize, fullscreen, or focus macOS app windows through Jarvis.app. Use this whenever the user asks to resize, move, split/side-by-side, snap left/right/top/bottom/quarters/thirds, maximize, center, minimize, or restore windows.',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: [
            'left', 'right', 'top', 'bottom',
            'top_left', 'top_right', 'bottom_left', 'bottom_right',
            'left_third', 'center_third', 'right_third', 'left_two_thirds', 'right_two_thirds',
            'maximize', 'center', 'resize', 'move', 'bounds', 'side_by_side',
            'focus', 'minimize', 'unminimize', 'fullscreen',
          ],
          description: 'Window arrangement or state action to perform.',
        },
        target: {
          type: 'string',
          description: 'Target window: "front" (default), an app name (e.g. "Antigravity", "Google Chrome", "Safari"), or "window:<id>" from jarvis_list_windows.',
        },
        other_target: {
          type: 'string',
          description: 'Optional second app or window:<id> placed on the right when action is "side_by_side" (defaults to the next open window).',
        },
        x: { type: 'number', description: 'Target X position (screen points, or 0..1 fraction of visible screen width).' },
        y: { type: 'number', description: 'Target Y position (screen points, or 0..1 fraction of visible screen height).' },
        width: { type: 'number', description: 'Target width (screen points, or 0..1 fraction of visible screen width).' },
        height: { type: 'number', description: 'Target height (screen points, or 0..1 fraction of visible screen height).' },
        screen: { type: 'integer', description: 'Optional zero-based display index.' },
        focus: { type: 'boolean', description: 'Bring the window to the front (default: true).' },
      },
      required: ['action'],
      additionalProperties: false,
    },
    annotations: {
      title: 'Resize, Move, or Tile macOS Windows',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
  },
  {
    name: 'jarvis_send_agent',
    description: 'Start a background Jarvis agent (operator for multi-step UI automation across apps/windows, researcher for web research, maker for files/pages/code, organizer for tidying folders) that works autonomously in the corner tray while you keep talking live.',
    inputSchema: {
      type: 'object',
      properties: {
        type: {
          type: 'string',
          enum: ['operator', 'researcher', 'maker', 'organizer'],
          description: 'Agent role: use "operator" for multi-step UI tasks across apps/tabs/forms.',
        },
        title: {
          type: 'string',
          minLength: 1,
          maxLength: 60,
          description: 'Short 2–5 word title for the tray card.',
        },
        brief: {
          type: 'string',
          minLength: 1,
          maxLength: 8000,
          description: 'Complete self-contained instructions (apps, URLs, exact values, and what done looks like).',
        },
        returns: {
          type: 'string',
          enum: ['answer', 'files'],
          description: 'Use "answer" to report back in chat/voice, or "files" when creating deliverables.',
        },
        project: { type: 'string', maxLength: 200 },
        workdir: { type: 'string', maxLength: 500 },
        conversation_id: { type: 'string', maxLength: 120 },
      },
      required: ['title', 'brief'],
      additionalProperties: false,
    },
    annotations: {
      title: 'Dispatch Background Jarvis Agent',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
  },
  {
    name: 'jarvis_open',
    description: 'Open a macOS app by name (e.g. "Safari", "Notes", "Google Chrome"), a website URL (e.g. "https://google.com"), or a local file/folder path via Jarvis.app.',
    inputSchema: {
      type: 'object',
      properties: {
        target: {
          type: 'string',
          minLength: 1,
          maxLength: 2000,
          description: 'App name, URL, or file/folder path to open.',
        },
        app: {
          type: 'string',
          maxLength: 200,
          description: 'Optional specific app to open a URL or file in (e.g. "Safari" or "Google Chrome").',
        },
      },
      required: ['target'],
      additionalProperties: false,
    },
    annotations: {
      title: 'Open App, URL, or File on macOS',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
  },
  {
    name: 'jarvis_draw',
    description: 'Draw visual highlights, targets, rings, arrows, notes, or cards directly on the Mac screen overlay through Jarvis.app.',
    inputSchema: {
      type: 'object',
      properties: {
        beats: {
          type: 'array',
          description: 'Drawing beats ({ say, marks, wait? }) matching Jarvis draw schema.',
          items: { type: 'object' },
        },
        edit: {
          type: 'array',
          description: 'Edits to existing drawings ({ do: "recolor"|"move"|"erase"|"clear", part?, tone?, dx?, dy? }).',
          items: { type: 'object' },
        },
        keep: { type: 'boolean' },
        deep: { type: 'boolean' },
      },
      additionalProperties: false,
    },
    annotations: {
      title: 'Draw on macOS Screen Overlay',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
  },
  {
    name: 'jarvis_route_antigravity',
    description: 'Resolve the target Antigravity project and find open or recent relevant Antigravity chats via native FTS5 search before delegating coding or project work.',
    inputSchema: {
      type: 'object',
      properties: {
        request: {
          type: 'string',
          minLength: 1,
          maxLength: 2000,
          description: 'The user request or topic to route to an Antigravity project and chat.',
        },
        project: {
          type: 'string',
          maxLength: 200,
          description: 'Optional explicit project name or path if mentioned by the user.',
        },
      },
      required: ['request'],
      additionalProperties: false,
    },
    annotations: {
      title: 'Route Antigravity Project & Chat',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: 'jarvis_self_improve',
    description: 'Start, inspect, apply, or cancel Jarvis’s autonomous self-improvement pipeline (Antigravity Swarm + mandatory tests + signed build + detached hot-swap with automatic rollback).',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['start', 'status', 'apply', 'cancel'],
          description: 'Pipeline action: "start" (requires request), "status", "apply" (when awaiting_restart), or "cancel".',
        },
        request: {
          type: 'string',
          maxLength: 4000,
          description: 'Description of the bug fix or improvement to apply to Jarvis itself (required when action is "start").',
        },
      },
      required: ['action'],
      additionalProperties: false,
    },
    annotations: {
      title: 'Self-Improve Jarvis',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
  },
];

// ---------- Tool execution ----------

function okResult(payload) {
  return {
    content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
  };
}

function errResult(payload) {
  const obj = typeof payload === 'string' ? { ok: false, error: payload } : { ok: false, ...payload };
  return {
    isError: true,
    content: [{ type: 'text', text: JSON.stringify(obj, null, 2) }],
  };
}

function factDedupKey(text) {
  return String(text)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9 ]/g, '')
    .trim();
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function createJarvisHandlers({ env = process.env, callSocket = callControlSocket, runExecFile = execFileAsync } = {}) {
  const getPaths = () => resolvePaths(env);

  async function handleStatus() {
    const paths = getPaths();
    const defaultTz = env === process.env ? DEFAULT_TZ : resolveTimeZone(env?.JARVIS_TIME_ZONE);
    const appInstalled = existsSync(paths.appPath);
    const live = await callSocket(paths.sock, 'status', {}, { timeoutMs: 2500 });

    if (live.connected && live.ok) {
      const r = live.result ?? {};
      const agySummary = r.antigravity && typeof r.antigravity === 'object'
        ? {
          ok: r.antigravity.ok ?? null,
          version: r.antigravity.version ?? null,
          modelCount: Array.isArray(r.antigravity.models) ? r.antigravity.models.length : (typeof r.antigravity.models === 'number' ? r.antigravity.models : 0),
        }
        : null;
      const si = r.selfImprove && typeof r.selfImprove === 'object'
        ? {
          state: r.selfImprove.state ?? 'idle',
          running: Boolean(r.selfImprove.running),
          autoRestart: r.selfImprove.autoRestart !== false,
          phase: r.selfImprove.phase ?? null,
          request: r.selfImprove.request ?? null,
          branch: r.selfImprove.branch ?? null,
          conversationId: r.selfImprove.conversationId ?? null,
          pendingApply: Boolean(r.selfImprove.pendingApply),
          lastError: r.selfImprove.lastError ?? null,
        }
        : null;
      const agentsList = Array.isArray(r.agents) ? r.agents.slice(0, 8) : [];
      return okResult({
        running: true,
        source: 'control.sock',
        appInstalled,
        pid: r.pid ?? null,
        version: r.version ?? null,
        uiLang: r.uiLang === 'en' ? 'en' : 'pt-BR',
        timeZone: r.timeZone || defaultTz,
        voiceMode: r.voiceMode === 'live' ? 'live' : 'classic',
        liveProvider: r.liveProvider ?? null,
        liveSpeed: r.liveSpeed ?? 1,
        liveDuplex: Boolean(r.liveDuplex),
        liveBuffer: r.liveBuffer ?? null,
        liveOpen: Boolean(r.liveOpen),
        allowActions: Boolean(r.allowActions),
        skipAllow: Boolean(r.skipAllow),
        permissions: r.permissions ?? null,
        busy: Boolean(r.busy),
        look: r.look ?? null,
        name: r.name ?? null,
        model: r.model ?? null,
        secondBrain: r.secondBrain ?? null,
        antigravity: agySummary,
        selfImprove: si,
        agents: agentsList,
        memoryCount: typeof r.memoryCount === 'number' ? r.memoryCount : 0,
        commitmentsCount: typeof r.commitmentsCount === 'number' ? r.commitmentsCount : 0,
        dataDir: paths.dir,
        socketPath: paths.sock,
      });
    }

    const settings = readJsonSafe(paths.config, { backup: true }) ?? {};
    const mem = loadMemoryFromDisk(paths.memory);
    const sb = resolveSecondBrainConfig(settings.secondBrain, paths.home);
    const openCount = mem.commitments.filter((c) => c.status === 'open').length;

    return okResult({
      running: false,
      source: 'disk',
      appInstalled,
      pid: null,
      version: settings.seenVersion ?? null,
      uiLang: settings.uiLang === 'en' ? 'en' : 'pt-BR',
      timeZone: defaultTz,
      voiceMode: settings.voiceMode === 'live' ? 'live' : 'classic',
      liveOpen: false,
      allowActions: Boolean(settings.allowActions),
      skipAllow: Boolean(settings.allowActions && settings.skipAllow),
      busy: false,
      look: settings.look ?? null,
      name: settings.wakeName || 'Jarvis',
      model: settings.provider && settings.model ? { provider: settings.provider, id: settings.model } : null,
      secondBrain: sb ? { root: sb.root, using: sb.using, missing: sb.missing } : null,
      antigravity: {
        ok: null,
        note: 'Jarvis is not running; start Jarvis to probe live Antigravity status.',
      },
      memoryCount: mem.facts.length,
      commitmentsCount: openCount,
      dataDir: paths.dir,
      socketPath: paths.sock,
    });
  }

  async function handleLaunch(args = {}) {
    const paths = getPaths();
    const wait = args.wait !== false;
    const timeoutMs = Math.max(500, Math.min(30000, Math.floor(Number(args.timeoutMs) || 8000)));

    const existing = await callSocket(paths.sock, 'status', {}, { timeoutMs: 1500 });
    if (existing.connected && existing.ok) {
      return okResult({
        ok: true,
        launched: false,
        alreadyRunning: true,
        running: true,
        appPath: paths.appPath,
        status: existing.result,
      });
    }

    if (process.platform !== 'darwin') {
      return errResult({ error: `jarvis_launch is only supported on macOS (current platform: ${process.platform}).` });
    }

    if (!existsSync(paths.appPath)) {
      return errResult({
        error: `Jarvis.app not found at ${paths.appPath}.`,
        appPath: paths.appPath,
      });
    }

    try {
      await runExecFile('/usr/bin/open', ['-a', paths.appPath], {
        timeout: 5000,
        maxBuffer: 256 * 1024,
      });
    } catch (err) {
      return errResult({
        error: `Failed to launch ${paths.appPath}: ${err?.message || err}`,
        appPath: paths.appPath,
      });
    }

    if (!wait) {
      return okResult({
        ok: true,
        launched: true,
        running: false,
        waitedMs: 0,
        appPath: paths.appPath,
        note: 'Launch requested without waiting for control.sock.',
      });
    }

    const started = Date.now();
    while (Date.now() - started < timeoutMs) {
      const probe = await callSocket(paths.sock, 'status', {}, { timeoutMs: 1000 });
      if (probe.connected && probe.ok) {
        return okResult({
          ok: true,
          launched: true,
          alreadyRunning: false,
          running: true,
          waitedMs: Date.now() - started,
          appPath: paths.appPath,
          status: probe.result,
        });
      }
      await sleep(250);
    }

    return okResult({
      ok: true,
      launched: true,
      alreadyRunning: false,
      running: false,
      waitedMs: Date.now() - started,
      appPath: paths.appPath,
      note: 'Jarvis.app was launched, but control.sock did not come online before timeout. Call jarvis_status shortly to re-check.',
    });
  }

  async function handleSpeak(args = {}) {
    const text = typeof args.text === 'string' ? args.text.trim() : '';
    if (!text) return errResult('Parameter "text" must be a non-empty string.');
    if (text.length > 2000) return errResult('Parameter "text" exceeds 2000 characters.');
    const mood = typeof args.mood === 'string' && VALID_MOODS.has(args.mood) ? args.mood : 'normal';

    const paths = getPaths();
    const res = await callSocket(paths.sock, 'speak', { text, mood }, { timeoutMs: 5000 });
    if (!res.connected) {
      return errResult({
        running: false,
        error: 'Jarvis is not currently running. Call jarvis_launch first, then retry jarvis_speak.',
        reason: res.reason,
      });
    }
    if (!res.ok) return errResult({ running: true, error: res.error });
    return okResult({ ok: true, source: 'control.sock', ...res.result });
  }

  async function handleAsk(args = {}) {
    const prompt = typeof args.prompt === 'string' ? args.prompt.trim() : '';
    if (!prompt) return errResult('Parameter "prompt" must be a non-empty string.');
    if (prompt.length > 8000) return errResult('Parameter "prompt" exceeds 8000 characters.');

    const paths = getPaths();
    const res = await callSocket(paths.sock, 'ask', { prompt }, { timeoutMs: 15000 });
    if (!res.connected) {
      return errResult({
        running: false,
        error: 'Jarvis is not currently running. Call jarvis_launch first, then retry jarvis_ask.',
        reason: res.reason,
      });
    }
    if (!res.ok) return errResult({ running: true, error: res.error });
    return okResult({ ok: true, source: 'control.sock', ...res.result });
  }

  async function handleMemoryList() {
    const paths = getPaths();
    const res = await callSocket(paths.sock, 'memory_list', {}, { timeoutMs: 4000 });
    if (res.connected) {
      if (!res.ok) return errResult({ running: true, error: res.error });
      const facts = Array.isArray(res.result?.facts) ? res.result.facts : [];
      return okResult({
        source: 'control.sock',
        count: typeof res.result?.count === 'number' ? res.result.count : facts.length,
        facts,
      });
    }

    const mem = loadMemoryFromDisk(paths.memory);
    return okResult({
      source: 'disk',
      count: mem.facts.length,
      facts: mem.facts,
    });
  }

  async function handleMemoryAdd(args = {}) {
    const raw = typeof args.text === 'string' ? args.text.trim().replace(/\s+/g, ' ') : '';
    if (!raw) return errResult('Parameter "text" must be a non-empty string.');
    const text = raw.slice(0, 240);

    const paths = getPaths();
    const res = await callSocket(paths.sock, 'memory_add', { text }, { timeoutMs: 4000 });
    if (res.connected) {
      if (!res.ok) return errResult({ running: true, error: res.error });
      return okResult({
        source: 'control.sock',
        fact: res.result?.fact ?? null,
        count: res.result?.count ?? null,
      });
    }

    const mem = loadMemoryFromDisk(paths.memory);
    if (mem.readOnly) {
      return errResult(`memory.json has newer schema version ${mem.version}; refusing to overwrite offline.`);
    }

    const key = factDedupKey(text);
    const same = mem.facts.find((f) => {
      const fk = factDedupKey(f.text);
      return key ? fk === key : String(f.text).toLowerCase() === text.toLowerCase();
    });

    let fact;
    if (same) {
      same.updatedAt = Date.now();
      fact = same;
    } else {
      fact = { id: newId('f', mem), text, createdAt: Date.now() };
      mem.facts.push(fact);
      if (mem.facts.length > FACT_CAP) {
        mem.facts.splice(0, mem.facts.length - FACT_CAP);
      }
    }

    await writeJsonAtomic(paths.memory, {
      version: 1,
      commitments: mem.commitments,
      facts: mem.facts,
    }, { backup: true });

    return okResult({
      source: 'disk',
      fact,
      count: mem.facts.length,
    });
  }

  async function handleMemoryForget(args = {}) {
    const id = typeof args.id === 'string' ? args.id.trim() : '';
    const query = typeof args.query === 'string' ? args.query.trim() : '';
    const all = Boolean(args.all);

    if (!id && !query) {
      return errResult('Provide either "id" or "query" to forget a fact.');
    }

    const paths = getPaths();
    const params = { ...(id ? { id } : {}), ...(query ? { query } : {}), ...(all ? { all: true } : {}) };
    const res = await callSocket(paths.sock, 'memory_forget', params, { timeoutMs: 4000 });
    if (res.connected) {
      if (!res.ok) return errResult({ running: true, error: res.error });
      return okResult({
        source: 'control.sock',
        ...res.result,
      });
    }

    const mem = loadMemoryFromDisk(paths.memory);
    if (mem.readOnly) {
      return errResult(`memory.json has newer schema version ${mem.version}; refusing to overwrite offline.`);
    }

    let matches;
    if (id) {
      matches = mem.facts.filter((f) => f.id === id);
    } else {
      const q = query.toLowerCase();
      matches = mem.facts.filter((f) => String(f.text ?? '').toLowerCase().includes(q));
    }

    if (matches.length === 0) {
      return okResult({
        source: 'disk',
        forgotten: null,
        removed: [],
        count: mem.facts.length,
      });
    }

    if (!id && matches.length > 1 && !all) {
      return okResult({
        source: 'disk',
        forgotten: null,
        removed: [],
        ambiguous: true,
        matches: matches.map((f) => ({ id: f.id, text: f.text })),
        count: mem.facts.length,
      });
    }

    const dropIds = new Set(matches.map((f) => f.id));
    mem.facts = mem.facts.filter((f) => !dropIds.has(f.id));

    await writeJsonAtomic(paths.memory, {
      version: 1,
      commitments: mem.commitments,
      facts: mem.facts,
    }, { backup: true });

    return okResult({
      source: 'disk',
      forgotten: matches[0] ?? null,
      removed: matches,
      count: mem.facts.length,
    });
  }

  async function handleCommitmentsList(args = {}) {
    const includeDoneToday = args.includeDoneToday !== false;
    const paths = getPaths();
    const res = await callSocket(paths.sock, 'commitments_list', {}, { timeoutMs: 4000 });
    if (res.connected) {
      if (!res.ok) return errResult({ running: true, error: res.error });
      const r = res.result ?? {};
      const commitments = Array.isArray(r.commitments) ? r.commitments : [];
      const rawToday = Array.isArray(r.today) ? r.today : Array.isArray(r.list?.today) ? r.list.today : [];
      const rawLater = Array.isArray(r.later) ? r.later : Array.isArray(r.list?.later) ? r.list.later : [];
      return okResult({
        source: 'control.sock',
        count: typeof r.count === 'number' ? r.count : commitments.length,
        commitments,
        today: includeDoneToday ? rawToday : rawToday.filter((x) => !x.done),
        later: includeDoneToday ? rawLater : rawLater.filter((x) => !x.done),
      });
    }

    const mem = loadMemoryFromDisk(paths.memory);
    const open = mem.commitments.filter((c) => c.status === 'open');
    const grouped = listCommitmentItems(mem.commitments);
    return okResult({
      source: 'disk',
      count: open.length,
      commitments: open,
      today: includeDoneToday ? grouped.today : grouped.today.filter((x) => !x.done),
      later: includeDoneToday ? grouped.later : grouped.later.filter((x) => !x.done),
    });
  }

  async function handleCommitmentsAdd(args = {}) {
    const rawText = typeof args.text === 'string' ? args.text.trim() : '';
    if (!rawText) return errResult('Parameter "text" must be a non-empty string.');
    const text = rawText.slice(0, 200);
    const kind = args.kind === 'reminder' ? 'reminder' : 'commitment';
    const hasDue = args.due !== undefined && args.due !== null && String(args.due).trim() !== '';
    const hasRepeat = args.repeat !== undefined && args.repeat !== null && String(args.repeat).trim() !== '';

    const paths = getPaths();
    const params = {
      text,
      kind,
      ...(hasDue ? { due: args.due } : {}),
      ...(hasRepeat ? { repeat: String(args.repeat).trim() } : {}),
    };

    const res = await callSocket(paths.sock, 'commitments_add', params, { timeoutMs: 4000 });
    if (res.connected) {
      if (!res.ok) return errResult({ running: true, error: res.error });
      return okResult({
        source: 'control.sock',
        commitment: res.result?.commitment ?? null,
        count: res.result?.count ?? null,
      });
    }

    const mem = loadMemoryFromDisk(paths.memory);
    if (mem.readOnly) {
      return errResult(`memory.json has newer schema version ${mem.version}; refusing to overwrite offline.`);
    }

    let dueMs = null;
    if (hasDue) {
      dueMs = parseDue(args.due);
      if (dueMs === undefined) {
        return errResult(`Could not parse due time "${args.due}". Use ISO ("2026-12-05T15:00"), date ("2026-12-05"), or relative ("in 30m", "in 2h").`);
      }
    }

    let repeatParsed = null;
    if (hasRepeat) {
      repeatParsed = parseRepeat(args.repeat);
      if (repeatParsed === undefined) {
        return errResult(`Could not parse repeat rule "${args.repeat}". Examples: "daily", "weekdays", "weekly", "every 2 hours", "mon,wed,fri".`);
      }
      if (repeatParsed && dueMs == null) {
        return errResult('A repeating commitment requires a "due" time for the first occurrence.');
      }
    }

    const commitment = {
      id: newId('c', mem),
      text,
      due: dueMs,
      createdAt: Date.now(),
      status: 'open',
      remindedAt: null,
      kind,
    };

    if (repeatParsed && commitment.due != null) {
      commitment.repeat = repeatParsed.spec;
      commitment.repeatFrom = commitment.due;
      if (repeatParsed.rule.on && !repeatParsed.rule.on.includes(new Date(commitment.due).getDay())) {
        const next = nextOccurrence(repeatParsed.rule, commitment.due, commitment.due);
        if (next != null) {
          commitment.due = next;
          commitment.repeatFrom = next;
        }
      }
    }

    mem.commitments.push(commitment);
    if (mem.commitments.length > COMMITMENT_CAP) {
      const finished = mem.commitments
        .filter((x) => x.status !== 'open')
        .sort((a, b) => (a.doneAt ?? a.createdAt ?? 0) - (b.doneAt ?? b.createdAt ?? 0));
      const drop = new Set(finished.slice(0, mem.commitments.length - COMMITMENT_CAP).map((x) => x.id));
      mem.commitments = mem.commitments.filter((x) => !drop.has(x.id));
    }

    await writeJsonAtomic(paths.memory, {
      version: 1,
      commitments: mem.commitments,
      facts: mem.facts,
    }, { backup: true });

    const openCount = mem.commitments.filter((c) => c.status === 'open').length;
    return okResult({
      source: 'disk',
      commitment,
      count: openCount,
    });
  }

  async function handleSecondBrainInfo(args = {}) {
    const paths = getPaths();
    let savedConfig = null;
    let source = 'disk';

    const live = await callSocket(paths.sock, 'status', {}, { timeoutMs: 1500 });
    if (live.connected && live.ok && live.result && live.result.secondBrain !== undefined) {
      const sb = live.result.secondBrain;
      savedConfig = sb ? (sb.using || (sb.root ? { root: sb.root } : null)) : null;
      source = 'control.sock';
    } else {
      const settings = readJsonSafe(paths.config, { backup: true }) ?? {};
      savedConfig = settings.secondBrain ?? null;
    }

    const info = inspectSecondBrain(savedConfig, paths, {
      maxEntriesPerSection: args.maxEntriesPerSection,
    });

    return okResult({ source, ...info });
  }

  async function handleListWindows(args = {}) {
    const paths = getPaths();
    const appFilter = typeof args.app === 'string' ? args.app.trim() : '';

    // Route through control.sock first so jarvis-hands runs inside Jarvis.app and inherits its TCC permissions.
    const ipc = await callSocket(
      paths.sock,
      'list_windows',
      appFilter ? { app: appFilter } : {},
      { timeoutMs: 6000 },
    );
    if (ipc.connected) {
      if (!ipc.ok) return errResult({ running: true, error: ipc.error });
      const windows = Array.isArray(ipc.result?.windows) ? ipc.result.windows : [];
      return okResult({
        ok: true,
        source: 'control.sock',
        count: typeof ipc.result?.count === 'number' ? ipc.result.count : windows.length,
        windows,
      });
    }

    if (process.platform !== 'darwin' && !env.JARVIS_HANDS_PATH) {
      return errResult(`jarvis_list_windows requires macOS jarvis-hands (current platform: ${process.platform}).`);
    }
    if (!existsSync(paths.handsPath)) {
      return errResult({
        error: `jarvis-hands binary not found at ${paths.handsPath}.`,
        handsPath: paths.handsPath,
      });
    }

    let stdout;
    try {
      const res = await runExecFile(paths.handsPath, ['windows'], {
        timeout: 5000,
        maxBuffer: 2 * 1024 * 1024,
      });
      stdout = String(res?.stdout ?? '').trim();
    } catch (err) {
      return errResult({
        error: `jarvis-hands windows failed: ${err?.message || err}`,
        handsPath: paths.handsPath,
      });
    }

    let parsed;
    try {
      parsed = JSON.parse(stdout);
    } catch (err) {
      return errResult({
        error: `jarvis-hands returned invalid JSON: ${err?.message || err}`,
      });
    }

    if (!parsed?.ok) {
      return errResult({ error: parsed?.error || 'jarvis-hands windows returned ok: false' });
    }

    let windows = Array.isArray(parsed.windows) ? parsed.windows : [];
    const lowFilter = appFilter.toLowerCase();
    if (lowFilter) {
      windows = windows.filter((w) => String(w?.app ?? '').toLowerCase().includes(lowFilter));
    }

    return okResult({
      ok: true,
      source: 'hands-direct',
      count: windows.length,
      windows,
    });
  }

  async function handlePermissions(args = {}) {
    const openSettings = args.openSettings === 'accessibility' || args.openSettings === 'screen'
      ? args.openSettings
      : undefined;
    const paths = getPaths();
    const res = await callSocket(
      paths.sock,
      'permissions',
      openSettings ? { openSettings } : {},
      { timeoutMs: 8000 },
    );
    if (!res.connected) {
      return errResult({
        running: false,
        error: 'Jarvis is not currently running. Call jarvis_launch first, then retry jarvis_permissions.',
        reason: res.reason,
      });
    }
    if (!res.ok) return errResult({ running: true, error: res.error });
    return okResult({ ok: true, source: 'control.sock', ...res.result });
  }

  async function handleScreenshot(args = {}) {
    const target = typeof args.target === 'string' && args.target.trim() ? args.target.trim() : 'front';
    const paths = getPaths();
    const res = await callSocket(paths.sock, 'screenshot', { target }, { timeoutMs: 15000 });
    if (!res.connected) {
      return errResult({
        running: false,
        error: 'Jarvis is not currently running. Call jarvis_launch first, then retry jarvis_screenshot.',
        reason: res.reason,
      });
    }
    if (!res.ok) return errResult({ running: true, error: res.error });
    const summary = String(res.result?.summary || 'Screenshot taken.');
    const content = [{ type: 'text', text: JSON.stringify({ ok: true, source: 'control.sock', target, summary }, null, 2) }];
    if (res.result?.image?.data) {
      content.push({
        type: 'image',
        data: res.result.image.data,
        mimeType: res.result.image.mimeType || 'image/jpeg',
      });
    }
    return { content };
  }

  async function handleReadWindow(args = {}) {
    const target = typeof args.target === 'string' && args.target.trim() ? args.target.trim() : 'front';
    const paths = getPaths();
    const res = await callSocket(paths.sock, 'read_window', { target }, { timeoutMs: 20000 });
    if (!res.connected) {
      return errResult({
        running: false,
        error: 'Jarvis is not currently running. Call jarvis_launch first, then retry jarvis_read_window.',
        reason: res.reason,
      });
    }
    if (!res.ok) return errResult({ running: true, error: res.error });
    return okResult({ ok: true, source: 'control.sock', target, content: res.result?.content ?? '' });
  }

  function normalizeActStep(raw) {
    if (!raw || typeof raw !== 'object') return raw;
    const step = { ...raw };
    if (!step.do && typeof step.action === 'string') {
      step.do = step.action.trim();
      delete step.action;
    }
    if (step.id == null) {
      const altId = step.element ?? step.element_id ?? step.control_id ?? step.controlId ?? step.index;
      if (typeof altId === 'number' && Number.isInteger(altId)) {
        step.id = altId;
        delete step.element;
        delete step.element_id;
        delete step.control_id;
        delete step.controlId;
        delete step.index;
      }
    }
    if (step.text == null && typeof step.value === 'string') {
      step.text = step.value;
      delete step.value;
    }
    if (step.do === 'click' && step.id == null && typeof step.text === 'string' && step.text.trim()) {
      step.do = 'click_text';
    }
    return step;
  }

  async function handleActInApp(args = {}) {
    let rawSteps = Array.isArray(args.steps) ? args.steps : null;
    if (!rawSteps && (typeof args.do === 'string' || typeof args.action === 'string')) {
      const { target: _t, foreground: _f, steps: _s, ...single } = args;
      rawSteps = [single];
    }
    if (!Array.isArray(rawSteps) || rawSteps.length === 0) {
      return errResult('Parameter "steps" must be a non-empty array of action objects (e.g. [{"do":"click","id":10}] or [{"do":"click_text","text":"Save"}]).');
    }
    const steps = rawSteps.map(normalizeActStep);
    const target = typeof args.target === 'string' && args.target.trim() ? args.target.trim() : 'front';
    const foreground = args.foreground !== false;
    const paths = getPaths();
    const res = await callSocket(
      paths.sock,
      'act_in_app',
      { target, steps, foreground },
      { timeoutMs: 60000 },
    );
    if (!res.connected) {
      return errResult({
        running: false,
        error: 'Jarvis is not currently running. Call jarvis_launch first, then retry jarvis_act_in_app.',
        reason: res.reason,
      });
    }
    if (!res.ok) return errResult({ running: true, error: res.error });
    return okResult({ ok: true, source: 'control.sock', ...res.result });
  }

  const WINDOW_ACTIONS = new Set([
    'left', 'right', 'top', 'bottom',
    'top_left', 'top_right', 'bottom_left', 'bottom_right',
    'left_third', 'center_third', 'right_third', 'left_two_thirds', 'right_two_thirds',
    'maximize', 'center', 'resize', 'move', 'bounds', 'side_by_side',
    'focus', 'minimize', 'unminimize', 'fullscreen',
  ]);
  async function handleWindow(args = {}) {
    const action = typeof args.action === 'string' ? args.action.trim() : '';
    if (!WINDOW_ACTIONS.has(action)) {
      return errResult(`Unsupported window action "${action}".`);
    }
    const target = typeof args.target === 'string' && args.target.trim() ? args.target.trim() : 'front';
    const payload = {
      action,
      target,
      ...(typeof args.other_target === 'string' && args.other_target.trim() ? { other_target: args.other_target.trim() } : {}),
      ...(Number.isFinite(args.x) ? { x: args.x } : {}),
      ...(Number.isFinite(args.y) ? { y: args.y } : {}),
      ...(Number.isFinite(args.width) ? { width: args.width } : {}),
      ...(Number.isFinite(args.height) ? { height: args.height } : {}),
      ...(Number.isInteger(args.screen) ? { screen: args.screen } : {}),
      ...(typeof args.focus === 'boolean' ? { focus: args.focus } : {}),
    };
    const paths = getPaths();
    const res = await callSocket(paths.sock, 'window', payload, { timeoutMs: 15000 });
    if (!res.connected) {
      return errResult({
        running: false,
        error: 'Jarvis is not currently running. Call jarvis_launch first, then retry jarvis_window.',
        reason: res.reason,
      });
    }
    if (!res.ok) return errResult({ running: true, error: res.error });
    return okResult({ ok: true, source: 'control.sock', ...res.result });
  }

  async function handleSendAgent(args = {}) {
    const title = typeof args.title === 'string' ? args.title.trim() : '';
    const brief = typeof args.brief === 'string' ? args.brief.trim() : '';
    if (!title) return errResult('Parameter "title" must be a non-empty string.');
    if (!brief) return errResult('Parameter "brief" must be a non-empty string.');
    const payload = {
      title: title.slice(0, 60),
      brief: brief.slice(0, 8000),
      ...(typeof args.type === 'string' && args.type.trim() ? { type: args.type.trim() } : {}),
      ...(typeof args.returns === 'string' && args.returns.trim() ? { returns: args.returns.trim() } : {}),
      ...(typeof args.project === 'string' && args.project.trim() ? { project: args.project.trim() } : {}),
      ...(typeof args.workdir === 'string' && args.workdir.trim() ? { workdir: args.workdir.trim() } : {}),
      ...(typeof args.conversation_id === 'string' && args.conversation_id.trim() ? { conversation_id: args.conversation_id.trim() } : {}),
    };
    const paths = getPaths();
    const res = await callSocket(paths.sock, 'send_agent', payload, { timeoutMs: 15000 });
    if (!res.connected) {
      return errResult({
        running: false,
        error: 'Jarvis is not currently running. Call jarvis_launch first, then retry jarvis_send_agent.',
        reason: res.reason,
      });
    }
    if (!res.ok) return errResult({ running: true, error: res.error });
    return okResult({ ok: true, source: 'control.sock', ...res.result });
  }

  async function handleOpen(args = {}) {
    const target = typeof args.target === 'string' ? args.target.trim() : '';
    if (!target) return errResult('Parameter "target" must be a non-empty string.');
    const app = typeof args.app === 'string' && args.app.trim() ? args.app.trim() : undefined;
    const paths = getPaths();
    const res = await callSocket(
      paths.sock,
      'open_target',
      { target, ...(app ? { app } : {}) },
      { timeoutMs: 10000 },
    );
    if (!res.connected) {
      return errResult({
        running: false,
        error: 'Jarvis is not currently running. Call jarvis_launch first, then retry jarvis_open.',
        reason: res.reason,
      });
    }
    if (!res.ok) return errResult({ running: true, error: res.error });
    return okResult({ ok: true, source: 'control.sock', ...res.result });
  }

  async function handleDraw(args = {}) {
    if (!Array.isArray(args.beats) && !Array.isArray(args.edit)) {
      return errResult('Provide "beats" or "edit" to draw on screen.');
    }
    const paths = getPaths();
    const res = await callSocket(paths.sock, 'draw', args, { timeoutMs: 60000 });
    if (!res.connected) {
      return errResult({
        running: false,
        error: 'Jarvis is not currently running. Call jarvis_launch first, then retry jarvis_draw.',
        reason: res.reason,
      });
    }
    if (!res.ok) return errResult({ running: true, error: res.error });
    return okResult({ ok: true, source: 'control.sock', ...res.result });
  }

  async function handleRouteAntigravity(args = {}) {
    const request = typeof args.request === 'string' ? args.request.trim() : '';
    if (!request) return errResult('Parameter "request" must be a non-empty string.');
    if (request.length > 2000) return errResult('Parameter "request" exceeds 2000 characters.');
    const project = typeof args.project === 'string' ? args.project.trim() : '';
    if (project.length > 200) return errResult('Parameter "project" exceeds 200 characters.');

    const paths = getPaths();
    const res = await callSocket(
      paths.sock,
      'antigravity_route',
      { request, ...(project ? { project } : {}) },
      { timeoutMs: 8000 },
    );
    if (!res.connected) {
      return errResult({
        running: false,
        error: 'Jarvis is not currently running. Call jarvis_launch first, then retry jarvis_route_antigravity.',
        reason: res.reason,
      });
    }
    if (!res.ok) return errResult({ running: true, error: res.error });
    return okResult({ ok: true, source: 'control.sock', ...res.result });
  }

  const SELF_IMPROVE_ACTIONS = new Set(['start', 'status', 'apply', 'cancel']);
  async function handleSelfImprove(args = {}) {
    const action = typeof args.action === 'string' ? args.action.trim() : '';
    if (!SELF_IMPROVE_ACTIONS.has(action)) {
      return errResult('Parameter "action" must be one of "start", "status", "apply", or "cancel".');
    }
    const request = typeof args.request === 'string' ? args.request.trim() : '';
    if (action === 'start' && !request) {
      return errResult('Parameter "request" is required when action is "start".');
    }
    if (request.length > 4000) return errResult('Parameter "request" exceeds 4000 characters.');

    const method = `self_improve_${action}`;
    const params = action === 'start' ? { request } : {};
    const paths = getPaths();
    const res = await callSocket(paths.sock, method, params, { timeoutMs: 10000 });
    if (!res.connected) {
      return errResult({
        running: false,
        error: 'Jarvis is not currently running. Call jarvis_launch first, then retry jarvis_self_improve.',
        reason: res.reason,
      });
    }
    if (!res.ok) return errResult({ running: true, error: res.error });
    return okResult({
      ok: res.result?.ok !== false,
      source: 'control.sock',
      ...res.result,
    });
  }

  const handlers = {
    jarvis_status: handleStatus,
    jarvis_launch: handleLaunch,
    jarvis_speak: handleSpeak,
    jarvis_ask: handleAsk,
    jarvis_memory_list: handleMemoryList,
    jarvis_memory_add: handleMemoryAdd,
    jarvis_memory_forget: handleMemoryForget,
    jarvis_commitments_list: handleCommitmentsList,
    jarvis_commitments_add: handleCommitmentsAdd,
    jarvis_second_brain_info: handleSecondBrainInfo,
    jarvis_list_windows: handleListWindows,
    jarvis_permissions: handlePermissions,
    jarvis_screenshot: handleScreenshot,
    jarvis_read_window: handleReadWindow,
    jarvis_act_in_app: handleActInApp,
    jarvis_window: handleWindow,
    jarvis_send_agent: handleSendAgent,
    jarvis_open: handleOpen,
    jarvis_draw: handleDraw,
    jarvis_route_antigravity: handleRouteAntigravity,
    jarvis_self_improve: handleSelfImprove,
  };

  return { handlers, getPaths };
}

// ---------- JSON-RPC 2.0 MCP Server Engine ----------

function negotiateProtocolVersion(requested) {
  if (typeof requested === 'string' && SUPPORTED_PROTOCOL_VERSIONS.includes(requested)) {
    return requested;
  }
  return DEFAULT_PROTOCOL_VERSION;
}

export function createMcpDispatcher(options = {}) {
  const { handlers } = createJarvisHandlers(options);

  async function dispatch(msg) {
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
      return {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32600, message: 'Invalid Request' },
      };
    }

    const hasId = Object.prototype.hasOwnProperty.call(msg, 'id') && msg.id !== undefined;
    const id = hasId ? msg.id : null;
    const method = msg.method;

    if (typeof method !== 'string') {
      if (!hasId) return null;
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32600, message: 'Invalid Request: missing method' },
      };
    }

    // Notifications (no id) must never produce a JSON-RPC response.
    if (method === 'notifications/initialized' || method === 'notifications/cancelled' || method.startsWith('notifications/')) {
      if (!hasId) return null;
      return { jsonrpc: '2.0', id, result: {} };
    }

    try {
      switch (method) {
        case 'initialize': {
          const requested = msg.params?.protocolVersion;
          const protocolVersion = negotiateProtocolVersion(requested);
          return {
            jsonrpc: '2.0',
            id,
            result: {
              protocolVersion,
              capabilities: {
                tools: { listChanged: false },
              },
              serverInfo: SERVER_INFO,
              instructions: 'Inspect and control the local Jarvis desktop companion and macOS desktop: status, launch, macOS Accessibility/Screen permissions (jarvis_permissions), screenshots (jarvis_screenshot), reading window UI trees (jarvis_read_window), moving/resizing/tiling/side-by-side windows (jarvis_window), clicking/typing/scrolling in macOS apps (jarvis_act_in_app), dispatching background operator/research/maker agents (jarvis_send_agent), opening apps/URLs/files (jarvis_open), drawing on screen (jarvis_draw), listing windows (jarvis_list_windows), voice/bubble speech, memory, commitments, Second Brain vault, Antigravity project/chat routing, and autonomous Jarvis self-improvement.',
            },
          };
        }

        case 'ping':
          return { jsonrpc: '2.0', id, result: {} };

        case 'tools/list':
          return { jsonrpc: '2.0', id, result: { tools: TOOLS } };

        case 'tools/call': {
          const name = msg.params?.name;
          const args = msg.params?.arguments ?? {};
          if (typeof name !== 'string' || !Object.prototype.hasOwnProperty.call(handlers, name)) {
            return {
              jsonrpc: '2.0',
              id,
              error: { code: -32602, message: `Unknown tool: ${String(name)}` },
            };
          }
          if (args !== null && (typeof args !== 'object' || Array.isArray(args))) {
            return {
              jsonrpc: '2.0',
              id,
              error: { code: -32602, message: 'Tool arguments must be a JSON object.' },
            };
          }
          const result = await handlers[name](args ?? {});
          return { jsonrpc: '2.0', id, result };
        }

        case 'resources/list':
          return { jsonrpc: '2.0', id, result: { resources: [] } };

        case 'resources/templates/list':
          return { jsonrpc: '2.0', id, result: { resourceTemplates: [] } };

        case 'prompts/list':
          return { jsonrpc: '2.0', id, result: { prompts: [] } };

        default:
          if (!hasId) return null;
          return {
            jsonrpc: '2.0',
            id,
            error: { code: -32601, message: `Method not found: ${method}` },
          };
      }
    } catch (err) {
      debugLog(`unhandled error in ${method}: ${err?.stack || err}`);
      if (!hasId) return null;
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32603, message: err?.message || 'Internal error' },
      };
    }
  }

  return { dispatch };
}

// ---------- Dual-framing stdio transport (NDJSON + Content-Length) ----------

const HEADER_PREFIX_RE = /^(?:content-length|content-type)\s*:/i;

function findHeaderTerminator(buf) {
  const crlf = buf.indexOf('\r\n\r\n');
  const lf = buf.indexOf('\n\n');
  if (crlf >= 0 && (lf < 0 || crlf < lf)) return { idx: crlf, sepLen: 4 };
  if (lf >= 0) return { idx: lf, sepLen: 2 };
  return null;
}

export function startStdioServer({ input = process.stdin, output = process.stdout, options = {} } = {}) {
  const { dispatch } = createMcpDispatcher(options);
  let buf = Buffer.alloc(0);
  let responseFraming = 'ndjson';
  let inFlight = 0;
  let stdinEnded = false;
  let resolveDone;
  const done = new Promise((r) => { resolveDone = r; });

  function writeResponse(payload, framing) {
    const body = JSON.stringify(payload);
    if (framing === 'content-length') {
      const len = Buffer.byteLength(body, 'utf8');
      output.write(`Content-Length: ${len}\r\n\r\n${body}`);
    } else {
      output.write(`${body}\n`);
    }
  }

  function maybeFinish() {
    if (stdinEnded && inFlight === 0) {
      resolveDone();
    }
  }

  function processRawJson(rawText, framing) {
    let parsed;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      writeResponse({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: 'Parse error' },
      }, framing);
      return;
    }

    inFlight += 1;
    Promise.resolve()
      .then(async () => {
        if (Array.isArray(parsed)) {
          const replies = [];
          for (const item of parsed) {
            const r = await dispatch(item);
            if (r !== null) replies.push(r);
          }
          if (replies.length > 0) writeResponse(replies, framing);
        } else {
          const reply = await dispatch(parsed);
          if (reply !== null) writeResponse(reply, framing);
        }
      })
      .catch((err) => {
        debugLog(`dispatch crash: ${err?.stack || err}`);
      })
      .finally(() => {
        inFlight -= 1;
        maybeFinish();
      });
  }

  function drain(flushTail = false) {
    for (;;) {
      // Skip leading CR/LF bytes between frames.
      let skip = 0;
      while (skip < buf.length && (buf[skip] === 0x0d || buf[skip] === 0x0a)) skip += 1;
      if (skip > 0) buf = buf.subarray(skip);
      if (buf.length === 0) return;

      if (buf.length > MAX_FRAME_BYTES) {
        buf = Buffer.alloc(0);
        writeResponse({
          jsonrpc: '2.0',
          id: null,
          error: { code: -32600, message: 'Message exceeds maximum frame size' },
        }, responseFraming);
        return;
      }

      // Detect LSP-style Content-Length framing.
      const peek = buf.subarray(0, Math.min(buf.length, 64)).toString('ascii');
      if (HEADER_PREFIX_RE.test(peek)) {
        const term = findHeaderTerminator(buf);
        if (!term) return; // wait for complete headers
        const headerText = buf.subarray(0, term.idx).toString('ascii');
        const m = /content-length\s*:\s*(\d+)/i.exec(headerText);
        if (!m) {
          buf = buf.subarray(term.idx + term.sepLen);
          writeResponse({
            jsonrpc: '2.0',
            id: null,
            error: { code: -32700, message: 'Missing Content-Length header' },
          }, 'content-length');
          continue;
        }
        const contentLength = Number.parseInt(m[1], 10);
        if (!Number.isFinite(contentLength) || contentLength < 0 || contentLength > MAX_FRAME_BYTES) {
          buf = Buffer.alloc(0);
          writeResponse({
            jsonrpc: '2.0',
            id: null,
            error: { code: -32600, message: 'Invalid Content-Length' },
          }, 'content-length');
          return;
        }
        const bodyStart = term.idx + term.sepLen;
        if (buf.length < bodyStart + contentLength) return; // wait for full body
        const body = buf.subarray(bodyStart, bodyStart + contentLength).toString('utf8');
        buf = buf.subarray(bodyStart + contentLength);
        responseFraming = 'content-length';
        processRawJson(body, 'content-length');
        continue;
      }

      // Standard MCP stdio newline-delimited JSON-RPC.
      const nl = buf.indexOf(0x0a);
      if (nl >= 0) {
        const line = buf.subarray(0, nl).toString('utf8').replace(/\r$/, '').trim();
        buf = buf.subarray(nl + 1);
        if (!line) continue;
        responseFraming = 'ndjson';
        processRawJson(line, 'ndjson');
        continue;
      }

      if (flushTail) {
        const tail = buf.toString('utf8').trim();
        buf = Buffer.alloc(0);
        if (tail) processRawJson(tail, responseFraming);
      }
      return;
    }
  }

  input.on('data', (chunk) => {
    const piece = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
    buf = buf.length === 0 ? piece : Buffer.concat([buf, piece]);
    drain(false);
  });

  input.on('end', () => {
    drain(true);
    stdinEnded = true;
    maybeFinish();
  });

  input.on('error', (err) => {
    debugLog(`stdin error: ${err?.message || err}`);
    stdinEnded = true;
    maybeFinish();
  });

  return { done };
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);
  } catch {
    return path.resolve(fileURLToPath(import.meta.url)) === path.resolve(process.argv[1]);
  }
}

if (isMainModule()) {
  process.stdout.on('error', (err) => {
    if (err?.code === 'EPIPE') process.exit(0);
    debugLog(`stdout error: ${err?.message || err}`);
    process.exit(1);
  });
  startStdioServer();
}
