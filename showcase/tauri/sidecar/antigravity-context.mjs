// Antigravity Context Importer: read-only snapshot of the user's Antigravity workspace —
// skills (~/.gemini/config/skills, ~/.agents/skills, ~/.gemini/antigravity/builtin/skills including `swarm`),
// global rules (~/.gemini/GEMINI.md + ~/.gemini/config/rules/*.md), memories/knowledge & recent brain artifacts,
// recent top-level Antigravity chats (read-only SQLite on conversation_summaries.db), Antigravity projects
// (conversation_summaries.db + projects.json + antigravity-cli/settings.json), and SAFE MCP metadata
// (never exposing env vars, API keys, headers, or tokens in ctx, panelState(), or prompts!).
import { execFileSync } from 'node:child_process';
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, realpathSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { redactKeys } from './diagnostics.mjs';
import { BLOCK, checkRead } from './safety.mjs';

const require = createRequire(import.meta.url);

export const MAX_SKILL_BYTES = 128 * 1024;
export const MAX_RULE_BYTES = 200 * 1024;
export const MAX_EXTRA_RULE_BYTES = 64 * 1024;
export const MAX_MEMORY_FILE_BYTES = 256 * 1024;
export const MEMORY_HEAD_BYTES = 4096;
export const MAX_DESC_CHARS = 240;
export const MAX_TITLE_CHARS = 120;
export const MAX_SUMMARY_CHARS = 240;

const BOM = '\uFEFF';
const NUL = '\0';
const SKIP_DIRS = new Set(['.system_generated', 'scratch', 'node_modules', '.git', '__pycache__']);
const TEXT_MEMORY_EXT = /\.(md|markdown|txt)$/i;
const SKIP_MEMORY_FILE = /(?:\.resolved(?:\.\d+)?|\.metadata\.json|\.lock)$/i;
const GENERIC_PROJECT_IDS = new Set(['', 'outside-of-project', 'default-cli-project']);
const SECRET_FLAG_ONLY = /^--?(?:api[-_]?key|token|access[-_]?token|secret|password|passwd|pwd|auth|bearer|key|cred|credentials)$/i;
const SECRET_FLAG_KV = /^(--?[A-Za-z0-9_-]*(?:key|token|secret|pass|pwd|auth|cred)[A-Za-z0-9_-]*)=.+$/i;
const HIGHLIGHT_SKILLS = [
  'swarm',
  'run-workflow',
  'automation',
  'conversations',
  'agy-customizations',
  'elaborar-ideia',
  'orquestracao-agentica',
  'investigate-first',
  'verify-and-stop',
  'pre-mortem',
  'adaga-da-conquista',
  'ui',
  'copywriting',
];

const oneLine = (text, max) => {
  const clean = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (!max || clean.length <= max) return clean;
  return `${clean.slice(0, Math.max(0, max - 1)).trimEnd()}…`;
};

/** URL/action-safe slug matching skills.mjs (`a-z`, `0-9`, `-`, max 48 chars). */
export const slugOf = (name) => String(name ?? '')
  .toLowerCase()
  .normalize('NFKD')
  .replace(/[\u0300-\u036f]/g, '')
  .replace(/[^a-z0-9]+/g, '-')
  .replace(/^-+|-+$/g, '')
  .slice(0, 48)
  .replace(/-+$/, '');

const safeRealpath = (p) => {
  try { return realpathSync(p); } catch { return path.resolve(p); }
};

const isInside = (child, parent) => {
  const c = path.resolve(child);
  const p = path.resolve(parent);
  return c === p ? false : c.startsWith(p.endsWith(path.sep) ? p : p + path.sep);
};

const badSegment = (name) => {
  const s = String(name ?? '').trim();
  return !s || s.startsWith('.') || /[/\\]|\.\.|\0/.test(s);
};

/** The 3 canonical Antigravity skill roots in deduplication priority order. */
export function ANTIGRAVITY_SKILL_ROOTS(home = os.homedir()) {
  const h = path.resolve(home || os.homedir());
  return [
    { source: 'config', dir: path.join(h, '.gemini', 'config', 'skills') },
    { source: 'agents', dir: path.join(h, '.agents', 'skills') },
    { source: 'builtin', dir: path.join(h, '.gemini', 'antigravity', 'builtin', 'skills') },
  ];
}

/**
 * Parses SKILL.md YAML frontmatter (`name`, `description`) safely, including multiline
 * folded/literal YAML blocks (`>-`, `>`, `>+`, `|-`, `|`, `|+`) and indented continuations.
 */
export function parseSkillFrontmatter(text, fallback = '') {
  const raw = String(text ?? '').replace(new RegExp(`^${BOM}`), '');
  const m = /^---[ \t]*\r?\n([^]*?)\r?\n---[ \t]*(?:\r?\n([^]*))?$/.exec(raw);
  const head = {};
  if (m) {
    const lines = m[1].split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const kv = /^([A-Za-z0-9_-]+):[ \t]*(.*)$/.exec(lines[i]);
      if (!kv) continue;
      const key = kv[1].toLowerCase();
      let val = kv[2].trim();

      if (/^[>|][0-9]*[-+]?$/.test(val)) {
        const literal = val.startsWith('|');
        const block = [];
        let baseIndent = null;
        while (i + 1 < lines.length) {
          const next = lines[i + 1];
          if (/^[ \t]*$/.test(next)) {
            block.push('');
            i++;
            continue;
          }
          const ind = /^([ \t]+)/.exec(next);
          if (!ind) break;
          if (baseIndent === null) baseIndent = ind[1].length;
          block.push(next.slice(Math.min(baseIndent, ind[1].length)).trimEnd());
          i++;
        }
        while (block.length && block[block.length - 1] === '') block.pop();
        if (literal) {
          val = block.join('\n').trim();
        } else {
          val = block.map((l) => l.trim()).join(' ').replace(/\s+/g, ' ').trim();
        }
      } else if (/^".*"$/.test(val)) {
        try { val = JSON.parse(val); } catch { val = val.slice(1, -1); }
      } else if (/^'.*'$/.test(val)) {
        val = val.slice(1, -1).replace(/''/g, "'");
      } else if (val) {
        const extra = [val];
        while (i + 1 < lines.length && /^[ \t]+\S/.test(lines[i + 1])) {
          extra.push(lines[++i].trim());
        }
        val = extra.join(' ');
      }
      head[key] = val;
    }
  }

  const name = oneLine(head.name || fallback, 80);
  const description = oneLine(redactKeys(head.description || ''), MAX_DESC_CHARS);
  const steps = String(m ? (m[2] ?? '') : raw).trim();
  return { name, description, steps };
}

/** Validates that a candidate SKILL.md stays inside an allowed Antigravity skill root & safe inside home. */
function validateSkillPath(filePath, allowedRoots, home) {
  const resolved = path.resolve(filePath);
  if (path.basename(resolved).toLowerCase() !== 'skill.md') return null;

  let matchedRoot = null;
  for (const r of allowedRoots) {
    const rootAbs = path.resolve(r.dir);
    if (!isInside(resolved, rootAbs)) continue;
    const rel = path.relative(rootAbs, resolved);
    const parts = rel.split(path.sep);
    if (parts.length !== 2 || badSegment(parts[0]) || parts[1].toLowerCase() !== 'skill.md') continue;
    matchedRoot = r;
    break;
  }
  if (!matchedRoot) return null;

  let st;
  try { st = statSync(resolved); } catch { return null; }
  if (!st.isFile() || st.size > MAX_SKILL_BYTES) return null;

  const realFile = safeRealpath(resolved);
  const realHome = safeRealpath(home);
  if (!isInside(realFile, realHome)) return null;
  if (path.basename(realFile).toLowerCase() !== 'skill.md') return null;
  if (checkRead(realFile, home).level === BLOCK) return null;

  return { resolved, realFile, source: matchedRoot.source, folder: path.basename(path.dirname(resolved)), size: st.size };
}

function loadSkills(home, maxSkills) {
  if (maxSkills <= 0) return [];
  const roots = ANTIGRAVITY_SKILL_ROOTS(home);
  const seenNames = new Set();
  const seenSlugs = new Set();
  const skills = [];

  for (const r of roots) {
    let entries;
    try { entries = readdirSync(r.dir).sort((a, b) => a.localeCompare(b)); } catch { continue; }
    for (const entry of entries) {
      if (badSegment(entry)) continue;
      const candidate = path.join(r.dir, entry, 'SKILL.md');
      const valid = validateSkillPath(candidate, [r], home);
      if (!valid) continue;

      let text;
      try { text = readFileSync(valid.resolved, 'utf8'); } catch { continue; }
      if (text.includes(NUL)) continue;

      const parsed = parseSkillFrontmatter(text, entry);
      if (!parsed.name) continue;
      const dedupKey = parsed.name.toLowerCase();
      if (seenNames.has(dedupKey)) continue;
      seenNames.add(dedupKey);

      const baseSlug = slugOf(parsed.name) || slugOf(entry) || 'skill';
      let slug = baseSlug;
      for (let n = 2; seenSlugs.has(slug); n++) slug = `${baseSlug.slice(0, 44)}-${n}`;
      seenSlugs.add(slug);

      skills.push({
        slug,
        name: parsed.name,
        description: parsed.description,
        path: valid.resolved,
        source: r.source,
      });

      if (skills.length >= maxSkills) return skills;
    }
  }
  return skills;
}

function readTextFileSafe(filePath, home, maxBytes) {
  const resolved = path.resolve(filePath);
  let st;
  try { st = statSync(resolved); } catch { return ''; }
  if (!st.isFile() || st.size === 0 || st.size > maxBytes) return '';
  const realFile = safeRealpath(resolved);
  const realHome = safeRealpath(home);
  if (!isInside(realFile, realHome)) return '';
  if (checkRead(realFile, home).level === BLOCK) return '';
  try {
    const text = readFileSync(resolved, 'utf8').replace(new RegExp(`^${BOM}`), '');
    return text.includes(NUL) ? '' : text.trim();
  } catch {
    return '';
  }
}

function readHeadSafe(filePath, home, maxBytes = MEMORY_HEAD_BYTES) {
  const resolved = path.resolve(filePath);
  const realFile = safeRealpath(resolved);
  const realHome = safeRealpath(home);
  if (!isInside(realFile, realHome)) return '';
  if (checkRead(realFile, home).level === BLOCK) return '';
  let fd;
  try {
    fd = openSync(resolved, 'r');
    const buf = Buffer.alloc(maxBytes);
    const n = readSync(fd, buf, 0, maxBytes, 0);
    if (n <= 0) return '';
    const text = buf.subarray(0, n).toString('utf8').replace(new RegExp(`^${BOM}`), '');
    return text.includes(NUL) ? '' : text;
  } catch {
    return '';
  } finally {
    if (fd !== undefined) { try { closeSync(fd); } catch {} }
  }
}

function loadRules(home) {
  const parts = [];
  const mainPath = path.join(home, '.gemini', 'GEMINI.md');
  const mainText = readTextFileSafe(mainPath, home, MAX_RULE_BYTES);
  if (mainText) parts.push(mainText);

  const rulesDir = path.join(home, '.gemini', 'config', 'rules');
  let entries = [];
  try { entries = readdirSync(rulesDir).sort((a, b) => a.localeCompare(b)); } catch {}
  for (const name of entries) {
    if (badSegment(name) || !name.toLowerCase().endsWith('.md')) continue;
    const text = readTextFileSafe(path.join(rulesDir, name), home, MAX_EXTRA_RULE_BYTES);
    if (text) parts.push(`### Rule: ${name}\n${text}`);
  }

  return parts.length ? redactKeys(parts.join('\n\n')) : '';
}

function walkMemoryDir(rootDir, maxDepth, out, depth = 0) {
  if (depth > maxDepth) return;
  let entries;
  try { entries = readdirSync(rootDir); } catch { return; }
  for (const entry of entries) {
    if (!entry || entry.startsWith('.') || SKIP_DIRS.has(entry)) continue;
    const full = path.join(rootDir, entry);
    let st;
    try { st = statSync(full); } catch { continue; }
    if (st.isDirectory()) {
      if (depth < maxDepth) walkMemoryDir(full, maxDepth, out, depth + 1);
    } else if (st.isFile()) {
      if (!TEXT_MEMORY_EXT.test(entry) || SKIP_MEMORY_FILE.test(entry)) continue;
      if (st.size < 16 || st.size > MAX_MEMORY_FILE_BYTES) continue;
      out.push({ path: full, mtimeMs: st.mtimeMs, size: st.size });
    }
  }
}

function scanBrainArtifacts(brainDir, out) {
  let convDirs;
  try { convDirs = readdirSync(brainDir); } catch { return; }
  for (const conv of convDirs) {
    if (!conv || conv.startsWith('.') || SKIP_DIRS.has(conv)) continue;
    const dir = path.join(brainDir, conv);
    let entries;
    try { entries = readdirSync(dir); } catch { continue; }
    for (const entry of entries) {
      if (!entry || entry.startsWith('.') || SKIP_DIRS.has(entry)) continue;
      if (!entry.toLowerCase().endsWith('.md') || SKIP_MEMORY_FILE.test(entry)) continue;
      const full = path.join(dir, entry);
      let st;
      try { st = statSync(full); } catch { continue; }
      if (!st.isFile() || st.size < 24 || st.size > MAX_MEMORY_FILE_BYTES) continue;
      out.push({ path: full, mtimeMs: st.mtimeMs, size: st.size });
    }
  }
}

function summarizeMarkdownMemory(rawText, filePath) {
  let text = String(rawText ?? '');
  let fmTitle = '';
  const fm = /^---[ \t]*\r?\n([^]*?)\r?\n---[ \t]*(?:\r?\n([^]*))?$/.exec(text);
  if (fm) {
    const tm = /^title:[ \t]*(.+)$/im.exec(fm[1]);
    if (tm) fmTitle = tm[1].trim().replace(/^["']|["']$/g, '');
    text = fm[2] ?? '';
  }

  let headingTitle = '';
  const summaryLines = [];
  let inFence = false;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (/^```/.test(line)) { inFence = !inFence; continue; }
    if (inFence || !line) continue;
    const h = /^#{1,3}\s+(.+)$/.exec(line);
    if (h) {
      if (!headingTitle) headingTitle = h[1].replace(/[`*]+/g, '').trim();
      continue;
    }
    if (/^>?\s*\[![A-Z]+\]\s*$/i.test(line)) continue;
    if (/^\|?[\s:-]+\|[\s|:-]*$/.test(line)) continue;
    if (/^[-*_]{3,}$/.test(line)) continue;
    const cleaned = line
      .replace(/^>\s*/, '')
      .replace(/^[-*+]\s+/, '')
      .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
      .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
      .replace(/[`*]+/g, '')
      .replace(/(^|\s)_+|_+($|\s|[.,;:!?])/g, '$1$2')
      .trim();
    if (cleaned) {
      summaryLines.push(cleaned);
      if (summaryLines.join(' ').length >= MAX_SUMMARY_CHARS + 40) break;
    }
  }

  const baseFallback = path.basename(filePath, path.extname(filePath)).replace(/[-_]+/g, ' ').trim();
  const title = oneLine(redactKeys(fmTitle || headingTitle || baseFallback), MAX_TITLE_CHARS);
  const summary = oneLine(redactKeys(summaryLines.join(' ')), MAX_SUMMARY_CHARS);
  return { title, summary };
}

function loadMemories(home, maxMemories) {
  if (maxMemories <= 0) return [];
  const explicit = [];
  walkMemoryDir(path.join(home, '.gemini', 'antigravity', 'knowledge'), 3, explicit);
  walkMemoryDir(path.join(home, '.gemini', 'config', 'memories'), 3, explicit);
  explicit.sort((a, b) => b.mtimeMs - a.mtimeMs);

  const brain = [];
  scanBrainArtifacts(path.join(home, '.gemini', 'antigravity', 'brain'), brain);
  brain.sort((a, b) => b.mtimeMs - a.mtimeMs);

  const ordered = [...explicit, ...brain];
  const seen = new Set();
  const memories = [];

  for (const item of ordered) {
    if (memories.length >= maxMemories) break;
    const real = safeRealpath(item.path);
    if (seen.has(real)) continue;
    seen.add(real);

    const head = readHeadSafe(item.path, home, MEMORY_HEAD_BYTES);
    if (!head.trim()) continue;
    const { title, summary } = summarizeMarkdownMemory(head, item.path);
    if (!title && !summary) continue;

    memories.push({
      title: title || path.basename(item.path),
      summary,
      path: path.resolve(item.path),
      updatedAt: new Date(item.mtimeMs).toISOString(),
    });
  }
  return memories;
}

function normalizeTimestamp(val) {
  if (val == null || val === '') return '';
  if (typeof val === 'number' && Number.isFinite(val)) {
    const ms = val > 1e14 ? Math.floor(val / 1e6) : val > 1e11 ? val : val * 1000;
    const d = new Date(ms);
    return Number.isNaN(d.getTime()) ? '' : d.toISOString();
  }
  const s = String(val).trim();
  if (!s) return '';
  const isoCandidate = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}/.test(s) ? s.replace(' ', 'T') : s;
  const d = new Date(isoCandidate);
  return Number.isNaN(d.getTime()) ? s : d.toISOString();
}

function parseWorkspacePaths(rawUris) {
  if (!rawUris) return [];
  let list = [];
  if (Array.isArray(rawUris)) list = rawUris;
  else {
    const s = String(rawUris).trim();
    if (s.startsWith('[')) {
      try {
        const parsed = JSON.parse(s);
        if (Array.isArray(parsed)) list = parsed;
      } catch {}
    } else if (s) {
      list = [s];
    }
  }
  const out = [];
  for (const item of list) {
    const raw = String(item ?? '').trim();
    if (!raw) continue;
    let stripped = raw.replace(/^file:\/\//i, '');
    try { stripped = decodeURIComponent(stripped); } catch {}
    if (!stripped) continue;
    out.push(path.resolve(stripped));
  }
  return out;
}

function extractWorkspaceNames(rawUris, home) {
  const paths = parseWorkspacePaths(rawUris);
  const homeAbs = home ? path.resolve(home) : '';
  const realHome = home ? safeRealpath(homeAbs) : '';
  let isTemp = false;
  const names = [];
  const seen = new Set();
  for (const p of paths) {
    const insideHome = homeAbs && (isInside(p, homeAbs) || isInside(safeRealpath(p), realHome));
    if (!insideHome && /(?:^\/(?:private\/)?(?:var\/folders|tmp)(?:\/|$)|jarvis-(?:gate|test-|e2e|agy-e2e|live-e2e|sidekick|sigterm|g3))/i.test(p)) {
      isTemp = true;
    } else if (insideHome) {
      const rel = isInside(p, homeAbs) ? path.relative(homeAbs, p) : path.relative(realHome, safeRealpath(p));
      if (/jarvis-(?:gate|test-|e2e|agy-e2e|live-e2e|sidekick|sigterm|g3)/i.test(rel)) isTemp = true;
    }
    const base = path.basename(p).trim();
    if (base && !seen.has(base.toLowerCase())) {
      seen.add(base.toLowerCase());
      names.push(base);
    }
  }
  return { names: names.slice(0, 2), isTemp };
}

function isNoiseChat(title, preview, isTempWs, wsNames, steps) {
  if (!title && !preview) return true;
  if (isTempWs) return true;
  if (!title && /^You are JARVIS\b/i.test(preview)) return true;
  if (!title && /^\/(?:private\/)?(?:var\/folders|tmp)\//i.test(preview)) return true;
  if (!title && wsNames.length === 1 && wsNames[0].toLowerCase() === 'jarvis' && steps <= 4) return true;
  return false;
}

function isExcludedProjectPath(rawPath, home) {
  const resolved = path.resolve(rawPath);
  const homeAbs = path.resolve(home);
  if (resolved === '/' || resolved === homeAbs) return true;

  const realP = safeRealpath(resolved);
  const realHome = safeRealpath(homeAbs);
  if (realP === '/' || realP === realHome) return true;

  const insideHome = isInside(resolved, homeAbs) || isInside(realP, realHome);
  if (!insideHome) {
    if (/^\/(?:private\/)?(?:tmp|var\/folders)(?:\/|$)/i.test(resolved)) return true;
    if (/^\/(?:private\/)?(?:tmp|var\/folders)(?:\/|$)/i.test(realP)) return true;
    if (/jarvis-(?:gate|test-|e2e|agy-e2e|live-e2e|sidekick|sigterm|g3)/i.test(resolved)) return true;
  }

  const base = path.basename(resolved);
  if (!base || base.startsWith('.')) return true;
  if (base.toLowerCase() === 'jarvis' || base.toLowerCase() === 'chat-cwd') return true;

  const rel = insideHome
    ? (isInside(resolved, homeAbs) ? path.relative(homeAbs, resolved) : path.relative(realHome, realP))
    : resolved;
  const parts = rel.split(path.sep).filter(Boolean);
  if (parts.some((seg) => seg.toLowerCase() === 'jarvis' || seg === '.gemini' || seg === '.agents' || seg === '.claude' || seg === 'tmp')) {
    return true;
  }
  if (/jarvis-(?:gate|e2e|agy-e2e|live-e2e|sidekick|sigterm|g3)/i.test(rel)) return true;
  return false;
}

function openConversationDb(home) {
  const dbPath = path.join(home, '.gemini', 'antigravity', 'conversation_summaries.db');
  if (!existsSync(dbPath)) return { missing: true, db: null, cols: null };
  let DatabaseSync;
  try {
    ({ DatabaseSync } = require('node:sqlite'));
  } catch {
    return { missing: false, db: null, cols: null };
  }
  if (typeof DatabaseSync !== 'function') return { missing: false, db: null, cols: null };
  try {
    const db = new DatabaseSync(dbPath, { readOnly: true, timeout: 1000 });
    const colsInfo = db.prepare('PRAGMA table_info(conversation_summaries)').all();
    const cols = new Set(colsInfo.map((c) => String(c.name || '').toLowerCase()));
    return { missing: false, db, cols };
  } catch {
    return { missing: false, db: null, cols: null };
  }
}

function loadChatsFromDbHandle(db, cols, maxChats, home) {
  if (!db || !cols || cols.size === 0) return [];
  const idCol = cols.has('conversation_id') ? 'conversation_id' : cols.has('id') ? 'id' : null;
  const titleCol = cols.has('title') ? 'title' : null;
  const previewCol = cols.has('preview') ? 'preview' : cols.has('summary') ? 'summary' : null;
  const timeCol = cols.has('last_modified_time') ? 'last_modified_time' : cols.has('updated_at') ? 'updated_at' : null;
  if (!idCol || (!titleCol && !previewCol)) return [];

  const selectCols = [
    `${idCol} AS id`,
    titleCol ? `${titleCol} AS title` : `'' AS title`,
    previewCol ? `${previewCol} AS preview` : `'' AS preview`,
    timeCol ? `${timeCol} AS updated_at` : `'' AS updated_at`,
    cols.has('workspace_uris') ? 'workspace_uris AS workspace_uris' : `'' AS workspace_uris`,
    cols.has('step_count') ? 'step_count AS step_count' : '0 AS step_count',
  ];

  const where = [];
  if (cols.has('nesting_depth')) where.push('nesting_depth = 0');
  if (cols.has('parent_conversation_id')) where.push("(parent_conversation_id = '' OR parent_conversation_id IS NULL)");
  if (cols.has('killed')) where.push('(killed = 0 OR killed IS NULL)');

  const textFilter = [];
  if (titleCol) textFilter.push(`${titleCol} != ''`);
  if (previewCol) textFilter.push(`${previewCol} != ''`);
  if (textFilter.length) where.push(`(${textFilter.join(' OR ')})`);

  const limit = Math.max(maxChats * 4, 48);
  const sql = `SELECT ${selectCols.join(', ')} FROM conversation_summaries`
    + (where.length ? ` WHERE ${where.join(' AND ')}` : '')
    + (timeCol ? ` ORDER BY ${timeCol} DESC` : '')
    + ` LIMIT ${limit}`;

  const rows = db.prepare(sql).all();
  const chats = [];
  for (const r of rows) {
    if (chats.length >= maxChats) break;
    const rawTitle = oneLine(r.title ?? '', MAX_TITLE_CHARS);
    const rawPreview = oneLine(r.preview ?? '', MAX_SUMMARY_CHARS);
    const steps = Number(r.step_count) || 0;
    const { names: wsNames, isTemp } = extractWorkspaceNames(r.workspace_uris, home);
    if (isNoiseChat(rawTitle, rawPreview, isTemp, wsNames, steps)) continue;

    const title = oneLine(redactKeys(rawTitle || rawPreview), MAX_TITLE_CHARS);
    const wsPart = wsNames.length ? `Workspace: ${wsNames.join(', ')}` : '';
    const stepsPart = steps > 0 ? `${steps} steps` : '';
    const meta = [wsPart, stepsPart].filter(Boolean).join(' · ');

    let summary = '';
    if (rawPreview && rawPreview.toLowerCase() !== title.toLowerCase() && rawPreview.toLowerCase() !== rawTitle.toLowerCase()) {
      summary = meta ? `${rawPreview} (${meta})` : rawPreview;
    } else {
      summary = meta;
    }

    chats.push({
      id: String(r.id ?? ''),
      title,
      summary: oneLine(redactKeys(summary), MAX_SUMMARY_CHARS),
      updatedAt: normalizeTimestamp(r.updated_at),
    });
  }
  return chats;
}

function loadChatsFromCliFallback(maxChats) {
  try {
    const out = execFileSync('agy', ['conversations', 'list', '--json'], {
      encoding: 'utf8',
      timeout: 2500,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const parsed = JSON.parse(out);
    const arr = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.conversations) ? parsed.conversations : [];
    const chats = [];
    for (const item of arr) {
      if (chats.length >= maxChats) break;
      const title = oneLine(redactKeys(item?.title || item?.preview || ''), MAX_TITLE_CHARS);
      if (!title) continue;
      const preview = oneLine(redactKeys(item?.summary || item?.preview || ''), MAX_SUMMARY_CHARS);
      chats.push({
        id: String(item?.id || item?.conversation_id || ''),
        title,
        summary: preview.toLowerCase() === title.toLowerCase() ? '' : preview,
        updatedAt: normalizeTimestamp(item?.updatedAt || item?.last_modified_time || ''),
      });
    }
    return chats;
  } catch {
    return [];
  }
}

function loadProjects(home, db, cols, maxProjects) {
  if (maxProjects <= 0) return [];
  const byKey = new Map();

  const upsert = ({ projPath, name = '', projectId = '', chats = 0, lastActive = '' }) => {
    if (!projPath || isExcludedProjectPath(projPath, home)) return;
    const resolved = path.resolve(projPath);
    const key = resolved.toLowerCase();
    const cleanId = GENERIC_PROJECT_IDS.has(String(projectId ?? '').trim()) ? '' : String(projectId).trim();
    const cleanName = oneLine(redactKeys(name || path.basename(resolved)), 80);
    if (!cleanName) return;
    const iso = normalizeTimestamp(lastActive);

    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, {
        name: cleanName,
        path: resolved,
        projectId: cleanId,
        chats: Number(chats) || 0,
        lastActive: iso,
      });
      return;
    }
    existing.chats += Number(chats) || 0;
    if (iso && (!existing.lastActive || iso > existing.lastActive)) {
      existing.lastActive = iso;
      if (cleanId) existing.projectId = cleanId;
    } else if (cleanId && !existing.projectId) {
      existing.projectId = cleanId;
    }
    if (name && cleanName && existing.name === path.basename(resolved)) {
      existing.name = cleanName;
    }
  };

  // 1. conversation_summaries.db (grouped by workspace_uris & project_id)
  if (db && cols && cols.has('workspace_uris')) {
    try {
      const timeCol = cols.has('last_modified_time') ? 'last_modified_time' : cols.has('updated_at') ? 'updated_at' : null;
      const projCol = cols.has('project_id') ? 'project_id' : null;
      const where = ["workspace_uris != ''"];
      if (cols.has('nesting_depth')) where.push('nesting_depth = 0');
      if (cols.has('parent_conversation_id')) where.push("(parent_conversation_id = '' OR parent_conversation_id IS NULL)");
      if (cols.has('killed')) where.push('(killed = 0 OR killed IS NULL)');

      const sql = `SELECT workspace_uris, ${projCol ? `${projCol} AS project_id` : `'' AS project_id`}, COUNT(*) AS chat_count, ${timeCol ? `MAX(${timeCol}) AS last_active` : `'' AS last_active`}`
        + ` FROM conversation_summaries WHERE ${where.join(' AND ')}`
        + ` GROUP BY workspace_uris${projCol ? `, ${projCol}` : ''}`;

      const rows = db.prepare(sql).all();
      for (const r of rows) {
        const wsPaths = parseWorkspacePaths(r.workspace_uris);
        for (const wsPath of wsPaths) {
          upsert({
            projPath: wsPath,
            projectId: r.project_id ?? '',
            chats: Number(r.chat_count) || 0,
            lastActive: r.last_active ?? '',
          });
        }
      }
    } catch {}
  }

  // 2. ~/.gemini/projects.json
  try {
    const projectsJsonPath = path.join(home, '.gemini', 'projects.json');
    if (existsSync(projectsJsonPath)) {
      const raw = JSON.parse(readFileSync(projectsJsonPath, 'utf8'));
      const map = raw?.projects && typeof raw.projects === 'object' && !Array.isArray(raw.projects) ? raw.projects : raw;
      if (map && typeof map === 'object' && !Array.isArray(map)) {
        for (const [projPath, label] of Object.entries(map)) {
          if (typeof projPath !== 'string' || !projPath.startsWith('/')) continue;
          upsert({
            projPath,
            name: typeof label === 'string' && label.trim() ? label.trim() : path.basename(projPath),
          });
        }
      }
    }
  } catch {}

  // 3. ~/.gemini/antigravity-cli/settings.json (`trustedWorkspaces`)
  try {
    const cliSettingsPath = path.join(home, '.gemini', 'antigravity-cli', 'settings.json');
    if (existsSync(cliSettingsPath)) {
      const raw = JSON.parse(readFileSync(cliSettingsPath, 'utf8'));
      if (Array.isArray(raw?.trustedWorkspaces)) {
        for (const ws of raw.trustedWorkspaces) {
          if (typeof ws !== 'string' || !ws.trim()) continue;
          const cleaned = ws.replace(/^file:\/\//i, '');
          if (!cleaned.startsWith('/')) continue;
          upsert({ projPath: cleaned });
        }
      }
    }
  } catch {}

  return [...byKey.values()]
    .sort((a, b) => {
      if (a.lastActive && b.lastActive && a.lastActive !== b.lastActive) return b.lastActive.localeCompare(a.lastActive);
      if (a.lastActive && !b.lastActive) return -1;
      if (!a.lastActive && b.lastActive) return 1;
      if (a.chats !== b.chats) return b.chats - a.chats;
      return a.name.localeCompare(b.name);
    })
    .slice(0, maxProjects);
}

function sanitizeMcpUrl(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return '';
  try {
    const u = new URL(s);
    // Strip userinfo (username/password), query params (?token=...), and hash!
    return `${u.origin}${u.pathname}`;
  } catch {
    return '';
  }
}

function sanitizeMcpArgs(args) {
  if (!Array.isArray(args)) return [];
  const out = [];
  let redactNext = false;
  for (const raw of args) {
    const s = String(raw ?? '');
    if (redactNext) {
      out.push('<redacted>');
      redactNext = false;
      continue;
    }
    if (SECRET_FLAG_ONLY.test(s)) {
      out.push(s);
      redactNext = true;
      continue;
    }
    if (SECRET_FLAG_KV.test(s)) {
      out.push(s.replace(SECRET_FLAG_KV, '$1=<redacted>'));
      continue;
    }
    out.push(redactKeys(s));
  }
  return out;
}

function mcpConfigPaths(home) {
  return [
    path.join(home, '.gemini', 'config', 'mcp_config.json'),
    path.join(home, '.gemini', 'antigravity', 'mcp_config.json'),
  ];
}

/**
 * Extracts ONLY safe MCP metadata from ~/.gemini/config/mcp_config.json (and ~/.gemini/antigravity/mcp_config.json
 * if distinct): server names, transport type, sanitized `where`, enabled status, `isSelf`, and safe non-secret
 * `rawForImport` (envKeys/headerKeys names ONLY — NEVER secret env/header/token values!).
 */
function loadMcpMetadata(home) {
  const byName = new Map();
  for (const filePath of mcpConfigPaths(home)) {
    let st;
    try { st = statSync(filePath); } catch { continue; }
    if (!st.isFile() || st.size === 0 || st.size > 1024 * 1024) continue;
    let parsed;
    try { parsed = JSON.parse(readFileSync(filePath, 'utf8')); } catch { continue; }
    const servers = parsed?.mcpServers;
    if (!servers || typeof servers !== 'object' || Array.isArray(servers)) continue;

    for (const rawName of Object.keys(servers)) {
      const name = String(rawName ?? '').trim();
      if (!name || byName.has(name)) continue;
      const cfg = servers[rawName];
      if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) {
        byName.set(name, {
          name,
          type: 'stdio',
          where: '',
          enabled: true,
          isSelf: name.toLowerCase() === 'jarvis',
          rawForImport: { name, type: 'stdio', envKeys: [], headerKeys: [], enabled: true, sourceFile: filePath },
        });
        continue;
      }

      const rawUrl = typeof cfg.url === 'string' && cfg.url.trim()
        ? cfg.url.trim()
        : (typeof cfg.serverUrl === 'string' && cfg.serverUrl.trim() ? cfg.serverUrl.trim() : '');
      const rawCommand = typeof cfg.command === 'string' ? cfg.command.trim() : '';
      const type = rawUrl ? 'http' : 'stdio';
      const enabled = cfg.disabled !== true && cfg.enabled !== false;
      const isSelf = name.toLowerCase() === 'jarvis';
      const safeUrl = rawUrl ? sanitizeMcpUrl(rawUrl) : '';
      const where = type === 'http'
        ? (safeUrl || '(http)')
        : (rawCommand ? path.basename(rawCommand) : '(stdio)');
      const envKeys = cfg.env && typeof cfg.env === 'object' && !Array.isArray(cfg.env)
        ? Object.keys(cfg.env).filter((k) => typeof k === 'string' && k.trim()).sort((a, b) => a.localeCompare(b))
        : [];
      const headerKeys = cfg.headers && typeof cfg.headers === 'object' && !Array.isArray(cfg.headers)
        ? Object.keys(cfg.headers).filter((k) => typeof k === 'string' && k.trim()).sort((a, b) => a.localeCompare(b))
        : [];

      const rawForImport = {
        name,
        type,
        ...(type === 'http'
          ? { url: safeUrl }
          : { command: rawCommand, args: sanitizeMcpArgs(cfg.args) }),
        envKeys,
        headerKeys,
        enabled,
        sourceFile: filePath,
      };

      byName.set(name, { name, type, where, enabled, isSelf, rawForImport });
    }
  }

  const mcpDetails = [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
  const mcps = mcpDetails.map((m) => m.name);
  return { mcps, mcpDetails };
}

/**
 * On-demand importer helper: reads ONE named MCP server from Antigravity's mcp_config.json
 * ONLY when explicitly importing into Jarvis (`agy:import_mcps` -> `mcp.add()`), separating all
 * env/header values into `secretEnv` / `secretHeaders` so Jarvis stores them in its secret store.
 * Never call this for prompts, panelState, or diagnostics!
 */
export function readAntigravityMcpForImport(name, ctxOrOpts = {}) {
  const target = String(name ?? '').trim();
  if (!target) return null;
  const home = path.resolve(ctxOrOpts?.home || os.homedir());

  for (const filePath of mcpConfigPaths(home)) {
    let st;
    try { st = statSync(filePath); } catch { continue; }
    if (!st.isFile() || st.size === 0 || st.size > 1024 * 1024) continue;
    let parsed;
    try { parsed = JSON.parse(readFileSync(filePath, 'utf8')); } catch { continue; }
    const servers = parsed?.mcpServers;
    if (!servers || typeof servers !== 'object' || Array.isArray(servers)) continue;
    if (!Object.prototype.hasOwnProperty.call(servers, target)) continue;

    const cfg = servers[target];
    if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) return null;

    const url = typeof cfg.url === 'string' && cfg.url.trim()
      ? cfg.url.trim()
      : (typeof cfg.serverUrl === 'string' && cfg.serverUrl.trim() ? cfg.serverUrl.trim() : '');
    const command = typeof cfg.command === 'string' ? cfg.command.trim() : '';
    const args = Array.isArray(cfg.args) ? cfg.args.map(String) : [];
    const type = url ? 'http' : 'stdio';
    const transport = cfg.type === 'sse' ? 'sse' : (url ? 'http' : undefined);
    const enabled = cfg.disabled !== true && cfg.enabled !== false;
    const isSelf = target.toLowerCase() === 'jarvis';

    const secretEnv = {};
    if (cfg.env && typeof cfg.env === 'object' && !Array.isArray(cfg.env)) {
      for (const [k, v] of Object.entries(cfg.env)) {
        if (typeof k === 'string' && k.trim() && v != null) secretEnv[k.trim()] = String(v);
      }
    }
    const secretHeaders = {};
    if (cfg.headers && typeof cfg.headers === 'object' && !Array.isArray(cfg.headers)) {
      for (const [k, v] of Object.entries(cfg.headers)) {
        if (typeof k === 'string' && k.trim() && v != null) secretHeaders[k.trim()] = String(v);
      }
    }

    return {
      name: target,
      type,
      ...(url ? { url, ...(transport ? { transport } : {}) } : { command, args }),
      secretEnv,
      secretHeaders,
      enabled,
      isSelf,
    };
  }
  return null;
}

/**
 * On-demand importer helper: reads all enabled non-self Antigravity MCP servers ready for `mcp.add()`.
 */
export function readAntigravityMcpsForImport(ctxOrOpts = {}) {
  const home = path.resolve(ctxOrOpts?.home || os.homedir());
  const details = Array.isArray(ctxOrOpts?.mcpDetails) ? ctxOrOpts.mcpDetails : loadMcpMetadata(home).mcpDetails;
  const out = [];
  for (const item of details) {
    if (!item?.name || item.isSelf || !item.enabled) continue;
    const full = readAntigravityMcpForImport(item.name, { home });
    if (full && !full.isSelf && full.enabled && (full.url || full.command)) out.push(full);
  }
  return out;
}

/**
 * Loads a complete read-only snapshot of Eduardo's Antigravity context:
 * skills (deduped config > agents > builtin), global rules, memories/knowledge/brain artifacts,
 * recent top-level Antigravity chats, distinct projects/workspaces, and safe MCP metadata
 * (zero secret/env/header/token leakage).
 */
export function loadAntigravityContext({
  home = os.homedir(),
  maxChats = 12,
  maxMemories = 15,
  maxSkills = 200,
  maxProjects = 25,
  allowCliFallback = false,
} = {}) {
  const resolvedHome = path.resolve(home || os.homedir());
  const syncedAt = new Date().toISOString();

  const skills = loadSkills(resolvedHome, Math.max(0, Number(maxSkills) || 0));
  const rules = loadRules(resolvedHome);
  const memories = loadMemories(resolvedHome, Math.max(0, Number(maxMemories) || 0));

  const chatCap = Math.max(0, Number(maxChats) || 0);
  const projCap = Math.max(0, Number(maxProjects) || 0);
  const dbInfo = openConversationDb(resolvedHome);
  let chats = [];
  let projects = [];
  try {
    if (chatCap > 0) {
      if (dbInfo.db) {
        try { chats = loadChatsFromDbHandle(dbInfo.db, dbInfo.cols, chatCap, resolvedHome); } catch { chats = []; }
      } else if (!dbInfo.missing && allowCliFallback) {
        chats = loadChatsFromCliFallback(chatCap);
      }
    }
    projects = loadProjects(resolvedHome, dbInfo.db, dbInfo.cols, projCap);
  } finally {
    if (dbInfo.db) { try { dbInfo.db.close(); } catch {} }
  }

  const { mcps, mcpDetails } = loadMcpMetadata(resolvedHome);

  return {
    ok: true,
    syncedAt,
    home: resolvedHome,
    skills,
    projects,
    rules,
    memories,
    chats,
    mcps,
    mcpDetails,
    stats: {
      skills: skills.length,
      projects: projects.length,
      memories: memories.length,
      chats: chats.length,
      rulesChars: rules.length,
      mcps: mcps.length,
    },
  };
}

/** Compact, secret-free summary object for panelState().antigravityContext and obState().antigravityContext. */
export function antigravityContextSummary(ctx, enabled = true) {
  const projects = Array.isArray(ctx?.projects)
    ? ctx.projects.slice(0, 15).map((p) => ({
      name: p.name,
      path: p.path,
      chats: Number(p.chats) || 0,
    }))
    : [];

  const mcps = Array.isArray(ctx?.mcpDetails)
    ? ctx.mcpDetails.map((m) => ({
      name: m.name,
      type: m.type === 'http' ? 'http' : 'stdio',
      where: m.where || '',
      enabled: m.enabled !== false,
      isSelf: !!m.isSelf,
    }))
    : (Array.isArray(ctx?.mcps)
      ? ctx.mcps.map((name) => ({
        name,
        type: 'stdio',
        where: '',
        enabled: true,
        isSelf: String(name).toLowerCase() === 'jarvis',
      }))
      : []);

  return {
    enabled: !!enabled,
    syncedAt: ctx?.syncedAt ?? null,
    stats: {
      skills: ctx?.stats?.skills ?? ctx?.skills?.length ?? 0,
      projects: ctx?.stats?.projects ?? ctx?.projects?.length ?? 0,
      memories: ctx?.stats?.memories ?? ctx?.memories?.length ?? 0,
      chats: ctx?.stats?.chats ?? ctx?.chats?.length ?? 0,
      rulesChars: ctx?.stats?.rulesChars ?? ctx?.rules?.length ?? 0,
      mcps: ctx?.stats?.mcps ?? ctx?.mcps?.length ?? 0,
    },
    projects,
    mcps,
  };
}

function trimToBudget(text, budget) {
  const s = String(text ?? '').trim();
  if (!s || budget <= 0) return '';
  if (s.length <= budget) return s;
  if (budget <= 1) return s.slice(0, budget);
  return `${s.slice(0, budget - 1).trimEnd()}…`;
}

function formatProjectsSection(projects, budget) {
  if (!projects?.length || budget < 44) return '';
  const header = `## Antigravity Projects (${projects.length})\n`;
  const avail = budget - header.length;
  if (avail < 12) return '';
  const items = [];
  let len = 0;
  for (const p of projects) {
    const tag = p.chats > 0 ? `${p.name} (${p.chats} chats)` : p.name;
    const piece = (items.length ? ', ' : '') + tag;
    if (len + piece.length > avail - 12) {
      if (!items.length && avail >= 8) items.push(trimToBudget(tag, avail));
      break;
    }
    items.push(tag);
    len += piece.length;
  }
  if (!items.length) return '';
  const leftover = projects.length - items.length;
  const suffix = leftover > 0 ? ` (+${leftover} more)` : '';
  return trimToBudget(header + items.join(', ') + suffix, budget);
}

function formatSkillsSection(skills, budget) {
  if (!skills?.length || budget < 48) return '';
  const header = `## Antigravity Skills (${skills.length} installed)`;
  const rootsLine = '\nRoots: ~/.gemini/config/skills, ~/.agents/skills, ~/.gemini/antigravity/builtin/skills';
  let current = budget >= 240 ? header + rootsLine : header;

  // Prioritize key workflow skills (especially `swarm` first!)
  const byLower = new Map(skills.map((s) => [s.name.toLowerCase(), s]));
  const highlighted = [];
  const used = new Set();
  for (const key of HIGHLIGHT_SKILLS) {
    const hit = byLower.get(key);
    if (hit) { highlighted.push(hit); used.add(hit.name.toLowerCase()); }
  }
  const rest = skills.filter((s) => !used.has(s.name.toLowerCase()));

  let added = 0;
  for (const s of highlighted) {
    const full = `\n- ${s.name}${s.description ? `: ${oneLine(s.description, 110)}` : ''}`;
    if (current.length + full.length <= budget) {
      current += full;
      added++;
      continue;
    }
    const avail = budget - current.length;
    if (added === 0 && avail >= s.name.length + 4) {
      current += trimToBudget(full, avail);
      added++;
    }
    break;
  }

  if (rest.length) {
    const prefix = added ? '\nOther skills: ' : '\nSkills: ';
    const avail = budget - current.length - prefix.length;
    if (avail > 20) {
      const names = [];
      let len = 0;
      for (const s of rest) {
        const piece = (names.length ? ', ' : '') + s.name;
        if (len + piece.length > avail - 12) break;
        names.push(s.name);
        len += piece.length;
      }
      if (names.length) {
        const leftover = rest.length - names.length;
        const suffix = leftover > 0 ? ` (+${leftover} more)` : '';
        current += prefix + names.join(', ') + suffix;
      }
    }
  }
  return trimToBudget(current, budget);
}

function formatChatsSection(chats, budget) {
  if (!chats?.length || budget < 48) return '';
  let out = '## Recent Antigravity Chats';
  let added = 0;
  for (const c of chats) {
    const day = c.updatedAt ? c.updatedAt.slice(0, 10) : '';
    const dateTag = day ? `[${day}] ` : '';
    const detail = c.summary ? ` — ${oneLine(c.summary, 90)}` : '';
    const full = `\n- ${dateTag}${oneLine(c.title, 80)}${detail}`;
    if (out.length + full.length <= budget) {
      out += full;
      added++;
      continue;
    }
    const compact = `\n- ${dateTag}${oneLine(c.title, 80)}`;
    if (out.length + compact.length <= budget) {
      out += compact;
      added++;
      continue;
    }
    const avail = budget - out.length;
    if (added === 0 && avail >= 16) {
      out += trimToBudget(compact, avail);
      added++;
    }
    break;
  }
  return added ? trimToBudget(out, budget) : '';
}

function formatMemoriesSection(memories, budget) {
  if (!memories?.length || budget < 48) return '';
  let out = '## Memories & Knowledge';
  let added = 0;
  for (const m of memories) {
    const day = m.updatedAt ? ` (${m.updatedAt.slice(0, 10)})` : '';
    const detail = m.summary ? `: ${oneLine(m.summary, 110)}` : '';
    const full = `\n- ${oneLine(m.title, 70)}${day}${detail}`;
    if (out.length + full.length <= budget) {
      out += full;
      added++;
      continue;
    }
    const compact = `\n- ${oneLine(m.title, 70)}${day}`;
    if (out.length + compact.length <= budget) {
      out += compact;
      added++;
      continue;
    }
    const avail = budget - out.length;
    if (added === 0 && avail >= 16) {
      out += trimToBudget(compact, avail);
      added++;
    }
    break;
  }
  return added ? trimToBudget(out, budget) : '';
}

/**
 * Formats an Antigravity context snapshot into a clean, token-budgeted `<antigravity-context>`
 * prompt block guaranteed to stay within `maxChars`.
 */
export function formatAntigravityPrompt(ctx, { maxChars = 6000 } = {}) {
  if (!ctx || !ctx.ok) return '';
  const cap = Math.floor(Number(maxChars) || 0);
  if (cap <= 0) return '';

  const hasAny = Boolean(
    ctx.rules?.trim()
    || ctx.mcps?.length
    || ctx.projects?.length
    || ctx.skills?.length
    || ctx.memories?.length
    || ctx.chats?.length
  );
  if (!hasAny) return '';

  const openTag = '<antigravity-context>\n';
  const closeTag = '\n</antigravity-context>';
  const wrapperLen = openTag.length + closeTag.length;
  if (cap <= wrapperLen + 8) return trimToBudget('<antigravity-context></antigravity-context>', cap);

  const innerBudget = cap - wrapperLen;
  const sections = [];
  let used = 0;

  const pushSection = (text) => {
    if (!text) return;
    const sep = sections.length ? 2 : 0;
    const rem = innerBudget - used - sep;
    if (rem <= 12) return;
    const piece = trimToBudget(text, rem);
    if (!piece) return;
    sections.push(piece);
    used += sep + piece.length;
  };

  const activeCount = [
    ctx.rules?.trim(),
    ctx.mcps?.length,
    ctx.projects?.length,
    ctx.skills?.length,
    ctx.chats?.length,
    ctx.memories?.length,
  ].filter(Boolean).length;
  const share = (weight) => Math.max(72, Math.floor(innerBudget * (activeCount <= 2 ? Math.min(0.85, weight * 2) : weight)));

  if (ctx.rules?.trim()) {
    const header = '## Global Rules (GEMINI.md)\n';
    const budget = Math.min(share(0.28), innerBudget - used);
    if (budget > header.length + 16) {
      pushSection(header + trimToBudget(ctx.rules, budget - header.length));
    }
  }

  if (ctx.mcps?.length) {
    const mcpLine = `## Antigravity MCP Servers\n${ctx.mcps.join(', ')}`;
    pushSection(trimToBudget(mcpLine, Math.min(share(0.07), innerBudget - used)));
  }

  if (ctx.projects?.length) {
    const remaining = innerBudget - used - (sections.length ? 2 : 0);
    const budget = Math.min(share(0.11), remaining);
    pushSection(formatProjectsSection(ctx.projects, budget));
  }

  if (ctx.skills?.length) {
    const remaining = innerBudget - used - (sections.length ? 2 : 0);
    const reserveAfter = (ctx.chats?.length ? share(0.18) : 0) + (ctx.memories?.length ? share(0.14) : 0);
    const budget = Math.max(share(0.22), remaining - reserveAfter);
    pushSection(formatSkillsSection(ctx.skills, Math.min(budget, remaining)));
  }

  if (ctx.chats?.length) {
    const remaining = innerBudget - used - (sections.length ? 2 : 0);
    const reserveAfter = ctx.memories?.length ? share(0.14) : 0;
    const budget = Math.max(share(0.18), remaining - reserveAfter);
    pushSection(formatChatsSection(ctx.chats, Math.min(budget, remaining)));
  }

  if (ctx.memories?.length) {
    const remaining = innerBudget - used - (sections.length ? 2 : 0);
    pushSection(formatMemoriesSection(ctx.memories, remaining));
  }

  const body = trimToBudget(sections.join('\n\n'), innerBudget);
  const out = `${openTag}${body}${closeTag}`;
  return out.length <= cap ? out : trimToBudget(out, cap);
}

/**
 * Formats imported Antigravity skills for merging with Jarvis's `listSkills()`
 * in Panel -> Habilidades -> Skills.
 */
export function antigravitySkillsForList(ctx) {
  if (!ctx?.skills || !Array.isArray(ctx.skills)) return [];
  return ctx.skills.map((s) => ({
    slug: s.slug || slugOf(s.name),
    name: s.name,
    description: s.description || '',
    path: s.path,
    source: 'antigravity',
    origin: s.source || 'config',
    readOnly: true,
    readonly: true,
  }));
}

/**
 * Safely reads a named Antigravity skill's SKILL.md content, validating that the file
 * strictly stays inside one of the allowed Antigravity skill roots and safe inside `home`.
 */
export function readAntigravitySkill(name, ctx) {
  const query = String(name ?? '').trim();
  if (!query || badSegment(query)) return null;

  const snapshot = ctx && Array.isArray(ctx.skills) ? ctx : loadAntigravityContext();
  const home = snapshot.home || os.homedir();
  const roots = ANTIGRAVITY_SKILL_ROOTS(home);

  const qLower = query.toLowerCase();
  const qSlug = slugOf(query);

  const hit = snapshot.skills.find((s) => {
    const sName = String(s.name ?? '').toLowerCase();
    const sSlug = String(s.slug || slugOf(s.name)).toLowerCase();
    const sFolder = s.path ? path.basename(path.dirname(String(s.path))).toLowerCase() : '';
    return sName === qLower || (qSlug && sSlug === qSlug) || sFolder === qLower;
  });
  if (!hit?.path) return null;

  const valid = validateSkillPath(hit.path, roots, home);
  if (!valid) return null;

  let content;
  try { content = readFileSync(valid.resolved, 'utf8'); } catch { return null; }
  if (content.includes(NUL)) return null;

  const parsed = parseSkillFrontmatter(content, valid.folder);
  return {
    slug: hit.slug || slugOf(parsed.name || valid.folder),
    name: parsed.name || hit.name,
    description: parsed.description || hit.description || '',
    path: valid.resolved,
    source: 'antigravity',
    origin: valid.source,
    readOnly: true,
    readonly: true,
    content,
    steps: parsed.steps,
  };
}
