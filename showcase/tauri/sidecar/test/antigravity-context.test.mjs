// Antigravity Context Importer tests: YAML multiline frontmatter, priority skill deduplication,
// global rules, knowledge/memories/brain artifact scanning, read-only SQLite chat & project extraction,
// projects.json + antigravity-cli trustedWorkspaces merging, safe mcpDetails + on-demand MCP import helper,
// zero secret/env/header leakage, prompt char budget cap, path traversal guards, AND real ~/.gemini smoke test.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import {
  antigravityContextSummary,
  antigravitySkillsForList,
  formatAntigravityPrompt,
  loadAntigravityContext,
  parseSkillFrontmatter,
  readAntigravityMcpForImport,
  readAntigravityMcpsForImport,
  readAntigravitySkill,
} from '../antigravity-context.mjs';

const require = createRequire(import.meta.url);
const { DatabaseSync } = require('node:sqlite');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-agy-ctx-test-'));
const OUTSIDE = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-agy-outside-'));
process.on('exit', () => {
  fs.rmSync(TMP, { recursive: true, force: true });
  fs.rmSync(OUTSIDE, { recursive: true, force: true });
});

const write = (file, content) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, 'utf8');
};

// 1. Empty home directory degrades gracefully with zero throws.
{
  const emptyHome = path.join(TMP, 'empty-home');
  fs.mkdirSync(emptyHome, { recursive: true });
  const ctx = loadAntigravityContext({ home: emptyHome });
  assert.equal(ctx.ok, true);
  assert.deepEqual(ctx.skills, []);
  assert.deepEqual(ctx.projects, []);
  assert.equal(ctx.rules, '');
  assert.deepEqual(ctx.memories, []);
  assert.deepEqual(ctx.chats, []);
  assert.deepEqual(ctx.mcps, []);
  assert.deepEqual(ctx.mcpDetails, []);
  assert.deepEqual(ctx.stats, { skills: 0, projects: 0, memories: 0, chats: 0, rulesChars: 0, mcps: 0 });
  assert.equal(formatAntigravityPrompt(ctx), '');
  assert.deepEqual(antigravitySkillsForList(ctx), []);
  assert.equal(readAntigravitySkill('swarm', ctx), null);
  assert.deepEqual(antigravityContextSummary(ctx, false), {
    enabled: false,
    syncedAt: ctx.syncedAt,
    stats: { skills: 0, projects: 0, memories: 0, chats: 0, rulesChars: 0, mcps: 0 },
    projects: [],
    mcps: [],
  });
}

// 2. YAML frontmatter parsing (multiline >-, |, quotes, nested metadata, BOM, fallback).
{
  const folded = parseSkillFrontmatter(
    `\uFEFF---\nname: swarm\ndescription: >-\n  (Preview) Run a swarm:\n  several agents in parallel\n  on one task.\ndisable-model-invocation: true\nmetadata:\n  icon: hub\n  logo: logo.svg\n---\n\n# Swarm Coordinator\nCoordinate workers.\n`,
    'native_swarm',
  );
  assert.equal(folded.name, 'swarm');
  assert.equal(folded.description, '(Preview) Run a swarm: several agents in parallel on one task.');
  assert.match(folded.steps, /^# Swarm Coordinator/);

  const literal = parseSkillFrontmatter(
    `---\nname: humanizer\ndescription: |\n  Rewrite AI-sounding text\n  so it reads naturally.\n---\nBody steps here.`,
    'fallback',
  );
  assert.equal(literal.name, 'humanizer');
  assert.equal(literal.description, 'Rewrite AI-sounding text so it reads naturally.');
  assert.equal(literal.steps, 'Body steps here.');

  const quoted = parseSkillFrontmatter(
    `---\nname: "demo-quoted"\ndescription: 'It''s a "quoted" skill'\n---\nStep 1.`,
    'x',
  );
  assert.equal(quoted.name, 'demo-quoted');
  assert.equal(quoted.description, `It's a "quoted" skill`);

  const noFm = parseSkillFrontmatter('Just plain markdown instructions.', 'plain-folder');
  assert.equal(noFm.name, 'plain-folder');
  assert.equal(noFm.description, '');
  assert.equal(noFm.steps, 'Just plain markdown instructions.');
}

// 3. Full synthetic Antigravity home fixture.
const HOME = path.join(TMP, 'fake-home');
fs.mkdirSync(HOME, { recursive: true });

// 3a. Skills across all 3 roots with deduplication + symlink inside home + escaping symlink.
write(
  path.join(HOME, '.gemini/config/skills/shared-skill/SKILL.md'),
  `---\nname: shared-skill\ndescription: From config (highest priority)\n---\nConfig body.`,
);
write(
  path.join(HOME, '.agents/skills/shared-skill/SKILL.md'),
  `---\nname: shared-skill\ndescription: From agents (should lose to config)\n---\nAgents body.`,
);
write(
  path.join(HOME, '.agents/skills/agents-only/SKILL.md'),
  `---\nname: agents-only\ndescription: >-\n  From agents\n  multiline description\n---\nAgents only body.`,
);
write(
  path.join(HOME, '.gemini/antigravity/builtin/skills/agents-only/SKILL.md'),
  `---\nname: agents-only\ndescription: From builtin (should lose to agents)\n---\nBuiltin body.`,
);
write(
  path.join(HOME, '.gemini/antigravity/builtin/skills/native_swarm/SKILL.md'),
  `---\nname: swarm\ndescription: >-\n  Run a multi-agent swarm\n  with shared board.\n---\n# Swarm\nSpawn workers cleanly.`,
);
write(
  path.join(HOME, '.gemini/antigravity/builtin/skills/generative_ui/SKILL.md'),
  `---\nname: generative_ui\ndescription: Render interactive UI widgets.\n---\nWidget steps.`,
);
// Legitimate symlink inside HOME (like ~/.claude/skills/...)
write(
  path.join(HOME, '.claude/skills/linked-skill/SKILL.md'),
  `---\nname: linked-skill\ndescription: Symlinked skill inside HOME.\n---\nLinked body.`,
);
fs.symlinkSync(
  path.join(HOME, '.claude/skills/linked-skill'),
  path.join(HOME, '.gemini/config/skills/linked-skill'),
);
// Malicious symlink escaping HOME
write(
  path.join(OUTSIDE, 'evil-skill/SKILL.md'),
  `---\nname: evil-skill\ndescription: Should never load.\n---\nEvil body.`,
);
fs.symlinkSync(
  path.join(OUTSIDE, 'evil-skill'),
  path.join(HOME, '.gemini/config/skills/evil-skill'),
);
// Malicious symlink pointing inside ~/.ssh
write(path.join(HOME, '.ssh/SKILL.md'), `---\nname: ssh-skill\ndescription: Blocked.\n---\nSecret.`);
fs.symlinkSync(path.join(HOME, '.ssh'), path.join(HOME, '.gemini/config/skills/ssh-skill'));

// 3b. Global rules: GEMINI.md + config/rules/*.md (including a fake key to verify scrubbing).
write(
  path.join(HOME, '.gemini/GEMINI.md'),
  `Always use microservices architecture.\nPrefer Supabase + Clerk.\nNever leak sk-ant-secretkey1234567890abcdef.`,
);
write(
  path.join(HOME, '.gemini/config/rules/01-voice.md'),
  `Speak concisely in Brazilian Portuguese.`,
);
write(path.join(HOME, '.gemini/config/rules/.hidden.md'), `Should be skipped.`);

// 3c. Memories, knowledge, and brain artifacts (plus skipped dirs/files).
write(
  path.join(HOME, '.gemini/antigravity/knowledge/architecture.md'),
  `# Glow Architecture Decisions\nWe use Next.js frontend, Convex backend, and serverless queues via Upstash QStash.`,
);
write(
  path.join(HOME, '.gemini/config/memories/preferences.md'),
  `# User Preferences\nEduardo prefers concise Portuguese replies and verified builds.`,
);
write(path.join(HOME, '.gemini/antigravity/knowledge/knowledge.lock'), 'locked');
write(
  path.join(HOME, '.gemini/antigravity/brain/conv-1/implementation_plan.md'),
  `# Jarvis 2.0 Plan\n> [!IMPORTANT]\n> Ship RNNoise, warm connection pool, and Antigravity context importer with zero leaks.`,
);
write(
  path.join(HOME, '.gemini/antigravity/brain/conv-1/implementation_plan.md.resolved'),
  `# Should Skip Resolved\nDuplicate snapshot.`,
);
write(
  path.join(HOME, '.gemini/antigravity/brain/conv-1/.system_generated/logs/noise.md'),
  `# Should Skip System Generated\nInternal logs.`,
);
write(
  path.join(HOME, '.gemini/antigravity/brain/conv-1/scratch/temp.md'),
  `# Should Skip Scratch\nTemporary scratch file.`,
);
write(path.join(HOME, '.gemini/antigravity/brain/conv-1/screenshot.png'), 'not-a-markdown-file');
write(
  path.join(HOME, '.gemini/antigravity/brain/conv-1/huge.md'),
  `# Huge Dump\n${'x'.repeat(300 * 1024)}`,
);

// 3d. SQLite conversation_summaries.db fixture matching Antigravity's real schema (chats + projects).
const PROJ_JARVIS = path.join(HOME, 'Apps/jarvis-antigravity');
const PROJ_GLOW = path.join(HOME, 'Apps/glow-ai');
const PROJ_MYZAP = path.join(HOME, 'Apps/myzap');
const PROJ_TRUSTED = path.join(HOME, 'Apps/trusted-only');
const PROJ_JSON_ONLY = path.join(HOME, 'Apps/from-projects-json');
for (const p of [PROJ_JARVIS, PROJ_GLOW, PROJ_MYZAP, PROJ_TRUSTED, PROJ_JSON_ONLY]) {
  fs.mkdirSync(p, { recursive: true });
}

const dbPath = path.join(HOME, '.gemini/antigravity/conversation_summaries.db');
fs.mkdirSync(path.dirname(dbPath), { recursive: true });
{
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE conversation_summaries (
      conversation_id text PRIMARY KEY,
      title text NOT NULL DEFAULT '',
      preview text NOT NULL DEFAULT '',
      step_count integer NOT NULL DEFAULT 0,
      last_modified_time datetime NOT NULL,
      workspace_uris text NOT NULL DEFAULT '',
      project_id text NOT NULL DEFAULT '',
      parent_conversation_id text NOT NULL DEFAULT '',
      nesting_depth integer NOT NULL DEFAULT 0,
      killed numeric NOT NULL DEFAULT 0
    );
  `);
  const ins = db.prepare(`
    INSERT INTO conversation_summaries
      (conversation_id, title, preview, step_count, last_modified_time, workspace_uris, project_id, parent_conversation_id, nesting_depth, killed)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  // Real top-level user chats
  ins.run(
    'chat-newest',
    'Building Jarvis With Gemini Live',
    'Building Jarvis With Gemini Live',
    315,
    '2026-12-07 01:49:57.563259+00:00',
    JSON.stringify([`file://${PROJ_JARVIS}`]),
    'proj-jarvis-uuid',
    '',
    0,
    0,
  );
  ins.run(
    'chat-second',
    'Glow Backoffice Refactor',
    'Refactored admin dashboard and billing webhook.',
    140,
    '2026-12-06 18:10:00.000000+00:00',
    JSON.stringify([`file://${PROJ_GLOW}`, 'file:///Users/eduardocarezia/Library/CloudStorage/GoogleDrive-private.email@gmail.com/Meu%20Drive/GLOW%20AI']),
    'proj-glow-uuid',
    '',
    0,
    0,
  );
  ins.run(
    'chat-glow-2',
    'Glow Onboarding Polish',
    'Glow Onboarding Polish',
    62,
    '2026-12-06 16:00:00.000000+00:00',
    JSON.stringify([`file://${PROJ_GLOW}`]),
    'proj-glow-uuid',
    '',
    0,
    0,
  );
  ins.run(
    'chat-preview-only',
    '',
    'Asaas Subscription System Implementation',
    41,
    '2026-12-05 12:00:00.000000+00:00',
    JSON.stringify([`file://${PROJ_MYZAP}`]),
    'outside-of-project',
    '',
    0,
    0,
  );
  // Rows that MUST be filtered out from chats & projects
  ins.run('subagent-1', '', '', 22, '2026-12-07 02:00:00+00:00', '', '', 'chat-newest', 1, 0);
  ins.run('killed-1', 'Old Killed Chat', 'Old Killed Chat', 10, '2026-12-07 01:55:00+00:00', '', '', '', 0, 1);
  ins.run(
    'temp-e2e',
    '',
    '/var/folders/tf/abc/T/jarvis-agy-live-img/shot.png',
    1,
    '2026-12-07 01:58:00+00:00',
    '["file:///private/var/folders/tf/abc/T/jarvis-gate3-e2e/Jarvis"]',
    'default-cli-project',
    '',
    0,
    0,
  );
  ins.run(
    'jarvis-probe',
    '',
    'Diga apenas: oi.',
    2,
    '2026-12-07 01:57:00+00:00',
    JSON.stringify([`file://${path.join(HOME, 'Jarvis')}`]),
    'default-cli-project',
    '',
    0,
    0,
  );
  ins.run(
    'root-ws',
    '',
    '',
    1,
    '2026-12-04 10:00:00+00:00',
    '["file:///","file:///tmp","file:///private/tmp/wt"]',
    'default-cli-project',
    '',
    0,
    0,
  );
  db.close();
}

// 3e. projects.json and antigravity-cli/settings.json (`trustedWorkspaces`)
write(
  path.join(HOME, '.gemini/projects.json'),
  JSON.stringify({
    projects: {
      '/private/tmp/wt': 'wt',
      [HOME]: 'fake-home',
      [PROJ_JSON_ONLY]: 'My JSON Project',
    },
  }, null, 2),
);
write(
  path.join(HOME, '.gemini/antigravity-cli/settings.json'),
  JSON.stringify({
    trustedWorkspaces: [
      '/',
      HOME,
      path.join(HOME, 'Jarvis'),
      '/private/tmp/jarvis-sidekick-live-e2e-xyz/Jarvis',
      PROJ_TRUSTED,
    ],
  }, null, 2),
);

// 3f. mcp_config.json (both config and antigravity fallback with an extra server) loaded with secrets!
const SECRET_ENV = 'SUPER_SECRET_API_KEY_9876543210';
const SECRET_HEADER = 'Bearer eyJhbGciOiJIUzI1NiJ9.supersecretpayload.signature123';
const SECRET_URL_TOKEN = 'top_secret_mcp_tok_999';
const SECRET_ARG = 'ultra_secret_cli_arg_42';
const SECRET_USERINFO = 'admin:super_secret_basic_pw';
write(
  path.join(HOME, '.gemini/config/mcp_config.json'),
  JSON.stringify({
    mcpServers: {
      trellock: {
        command: 'npx',
        args: ['-y', 'trellock-mcp', `--password=${SECRET_ARG}`, '--token', SECRET_URL_TOKEN],
        env: { TRELLOCK_API_KEY: SECRET_ENV },
      },
      jarvis: {
        command: '/Applications/Jarvis.app/Contents/MacOS/jarvis-node',
        headers: { Authorization: SECRET_HEADER },
        disabled: false,
      },
      'antigravity-chrome': {
        serverUrl: `https://${SECRET_USERINFO}@mcp.private.internal/sse?token=${SECRET_URL_TOKEN}`,
        disabled: false,
      },
      'disabled-mcp': {
        url: 'https://disabled.example.com/mcp',
        disabled: true,
      },
    },
  }, null, 2),
);
write(
  path.join(HOME, '.gemini/antigravity/mcp_config.json'),
  JSON.stringify({
    mcpServers: {
      jarvis: { command: '/should/not/override' },
      'extra-agy-mcp': { url: 'https://extra.example.com/mcp?api_key=sk-secret999999999999999999' },
    },
  }, null, 2),
);

// Run loadAntigravityContext against the full fixture!
const ctx = loadAntigravityContext({ home: HOME });
assert.equal(ctx.ok, true);
assert.ok(Date.parse(ctx.syncedAt) > 0, 'syncedAt is valid ISO timestamp');

// Verify skill deduplication, symlink rules, and builtin `swarm`.
const skillByName = Object.fromEntries(ctx.skills.map((s) => [s.name, s]));
assert.equal(skillByName['shared-skill']?.source, 'config', 'config wins over agents');
assert.equal(skillByName['shared-skill']?.description, 'From config (highest priority)');
assert.equal(skillByName['agents-only']?.source, 'agents', 'agents wins over builtin');
assert.equal(skillByName['agents-only']?.description, 'From agents multiline description');
assert.equal(skillByName.swarm?.source, 'builtin', 'native_swarm loaded as swarm');
assert.equal(skillByName.swarm?.slug, 'swarm');
assert.equal(skillByName.generative_ui?.slug, 'generative-ui');
assert.equal(skillByName['linked-skill']?.source, 'config', 'in-home symlinked skill loaded');
assert.equal(skillByName['evil-skill'], undefined, 'escaping symlink rejected');
assert.equal(skillByName['ssh-skill'], undefined, 'blocked ~/.ssh symlink rejected');
assert.equal(ctx.stats.skills, 5);

// Verify projects extraction, merging, chat counts, and noise exclusions.
const projByPath = Object.fromEntries(ctx.projects.map((p) => [p.path, p]));
assert.equal(projByPath[PROJ_JARVIS]?.name, 'jarvis-antigravity');
assert.equal(projByPath[PROJ_JARVIS]?.chats, 1);
assert.equal(projByPath[PROJ_JARVIS]?.projectId, 'proj-jarvis-uuid');
assert.equal(projByPath[PROJ_GLOW]?.name, 'glow-ai');
assert.equal(projByPath[PROJ_GLOW]?.chats, 2, 'glow-ai chat count aggregated across rows');
assert.equal(projByPath[PROJ_MYZAP]?.projectId, '', 'outside-of-project normalized to empty');
assert.equal(projByPath[PROJ_JSON_ONLY]?.name, 'My JSON Project', 'projects.json friendly name imported');
assert.equal(projByPath[PROJ_TRUSTED]?.name, 'trusted-only', 'trustedWorkspaces imported');
assert.ok(!ctx.projects.some((p) => p.path === '/' || p.path === HOME || p.path.includes('/tmp') || p.name === 'Jarvis'), 'excluded /, HOME, /tmp, Jarvis');
assert.equal(ctx.stats.projects, ctx.projects.length);

// Verify global rules merged + hidden skipped + key scrubbed.
assert.match(ctx.rules, /microservices architecture/);
assert.match(ctx.rules, /Brazilian Portuguese/);
assert.ok(!ctx.rules.includes('Should be skipped'), 'hidden rule file skipped');
assert.ok(!ctx.rules.includes('sk-ant-secretkey1234567890abcdef'), 'embedded key redacted in rules');

// Verify memories & brain artifacts + skips.
const memTitles = ctx.memories.map((m) => m.title);
assert.ok(memTitles.includes('Glow Architecture Decisions'), 'knowledge loaded');
assert.ok(memTitles.includes('User Preferences'), 'config/memories loaded');
assert.ok(memTitles.includes('Jarvis 2.0 Plan'), 'brain markdown artifact loaded');
assert.ok(!memTitles.some((t) => /Should Skip|Huge Dump/.test(t)), 'resolved/scratch/system_generated/oversized skipped');
assert.equal(ctx.memories.length, 3);

// Verify SQLite chats: ordered newest-first, subagents/killed/temp/probe filtered, no email leak.
assert.equal(ctx.chats.length, 4);
assert.equal(ctx.chats[0].id, 'chat-newest');
assert.equal(ctx.chats[0].title, 'Building Jarvis With Gemini Live');
assert.match(ctx.chats[0].summary, /jarvis-antigravity/);
assert.equal(ctx.chats[1].id, 'chat-second');
assert.match(ctx.chats[1].summary, /Refactored admin dashboard/);
assert.match(ctx.chats[1].summary, /GLOW AI/);
assert.ok(!ctx.chats[1].summary.includes('private.email@gmail.com'), 'workspace email never exposed');
assert.equal(ctx.chats[3].id, 'chat-preview-only');
assert.equal(ctx.chats[3].title, 'Asaas Subscription System Implementation');
assert.ok(!ctx.chats[3].summary.includes('Asaas Subscription System Implementation'), 'summary does not duplicate title');

// Verify MCP metadata (names + safe details) — ZERO secret leakage anywhere in ctx, summary, or prompt!
assert.deepEqual(ctx.mcps, ['antigravity-chrome', 'disabled-mcp', 'extra-agy-mcp', 'jarvis', 'trellock']);
const mcpByName = Object.fromEntries(ctx.mcpDetails.map((m) => [m.name, m]));
assert.equal(mcpByName['antigravity-chrome'].type, 'http');
assert.equal(mcpByName['antigravity-chrome'].where, 'https://mcp.private.internal/sse');
assert.equal(mcpByName['antigravity-chrome'].enabled, true);
assert.equal(mcpByName['antigravity-chrome'].isSelf, false);
assert.equal(mcpByName.jarvis.type, 'stdio');
assert.equal(mcpByName.jarvis.where, 'jarvis-node');
assert.equal(mcpByName.jarvis.isSelf, true);
assert.deepEqual(mcpByName.jarvis.rawForImport.headerKeys, ['Authorization']);
assert.equal(mcpByName.trellock.type, 'stdio');
assert.equal(mcpByName.trellock.where, 'npx');
assert.deepEqual(mcpByName.trellock.rawForImport.envKeys, ['TRELLOCK_API_KEY']);
assert.equal(mcpByName['disabled-mcp'].enabled, false);
assert.equal(mcpByName['extra-agy-mcp'].where, 'https://extra.example.com/mcp');

const summary = antigravityContextSummary(ctx, true);
const serializedCtx = JSON.stringify(ctx);
const serializedSummary = JSON.stringify(summary);
const prompt = formatAntigravityPrompt(ctx, { maxChars: 6000 });
for (const secret of [
  SECRET_ENV,
  SECRET_HEADER,
  SECRET_URL_TOKEN,
  SECRET_ARG,
  SECRET_USERINFO,
  'sk-secret999999999999999999',
  'supersecretpayload',
]) {
  assert.ok(!serializedCtx.includes(secret), `ctx must never contain MCP secret: ${secret}`);
  assert.ok(!serializedSummary.includes(secret), `summary must never contain MCP secret: ${secret}`);
  assert.ok(!prompt.includes(secret), `prompt must never contain MCP secret: ${secret}`);
}

// Verify antigravityContextSummary shape (projects top 15 + safe mcps + stats.projects).
assert.equal(summary.enabled, true);
assert.equal(summary.syncedAt, ctx.syncedAt);
assert.deepEqual(summary.stats, ctx.stats);
assert.ok(summary.projects.length > 0 && summary.projects.length <= 15);
assert.ok(summary.projects.some((p) => p.name === 'glow-ai' && p.chats === 2));
assert.equal(summary.mcps.length, 5);
assert.ok(summary.mcps.some((m) => m.name === 'jarvis' && m.isSelf === true && m.type === 'stdio'));
assert.ok(summary.mcps.every((m) => !('rawForImport' in m)), 'summary.mcps stays compact without rawForImport');

// Verify on-demand MCP importer helper (`readAntigravityMcpForImport` / `readAntigravityMcpsForImport`).
{
  const trellockImport = readAntigravityMcpForImport('trellock', ctx);
  assert.equal(trellockImport.name, 'trellock');
  assert.equal(trellockImport.command, 'npx');
  assert.equal(trellockImport.secretEnv.TRELLOCK_API_KEY, SECRET_ENV);
  assert.equal(trellockImport.isSelf, false);
  const allImportable = readAntigravityMcpsForImport(ctx);
  assert.deepEqual(
    allImportable.map((m) => m.name),
    ['antigravity-chrome', 'extra-agy-mcp', 'trellock'],
    'importable MCPs exclude self (jarvis) and disabled-mcp',
  );
}

// Verify prompt content & strict budget caps (including Projects!).
assert.ok(prompt.startsWith('<antigravity-context>\n'));
assert.ok(prompt.endsWith('\n</antigravity-context>'));
assert.ok(prompt.length <= 6000);
assert.match(prompt, /## Global Rules \(GEMINI\.md\)/);
assert.match(prompt, /## Antigravity MCP Servers\nantigravity-chrome, disabled-mcp, extra-agy-mcp, jarvis, trellock/);
assert.match(prompt, /## Antigravity Projects/);
assert.match(prompt, /glow-ai \(2 chats\)/);
assert.ok(!prompt.includes('private.email@gmail.com'), 'prompt never leaks email from project or chat paths');
assert.match(prompt, /## Antigravity Skills \(5 installed\)/);
assert.match(prompt, /- swarm:/);
assert.match(prompt, /## Recent Antigravity Chats/);
assert.match(prompt, /Building Jarvis With Gemini Live/);
assert.match(prompt, /## Memories & Knowledge/);
assert.match(prompt, /Glow Architecture Decisions/);

// Strict maxChars cap even with huge rules + tight budgets.
const hugeCtx = { ...ctx, rules: 'Rule line.\n'.repeat(5000) };
for (const cap of [6000, 1500, 600, 180, 60]) {
  const p = formatAntigravityPrompt(hugeCtx, { maxChars: cap });
  assert.ok(p.length <= cap, `prompt length ${p.length} exceeded cap ${cap}`);
  assert.ok(p.startsWith('<antigravity-context>'), `cap ${cap} keeps opening tag`);
  assert.ok(p.endsWith('</antigravity-context>'), `cap ${cap} keeps closing tag`);
  if (cap >= 600) {
    assert.match(p, /swarm/, `cap ${cap} preserves swarm highlight despite huge rules`);
    assert.match(p, /Building Jarvis With Gemini Live/, `cap ${cap} preserves recent chats despite huge rules`);
  }
}

// Verify antigravitySkillsForList().
const listItems = antigravitySkillsForList(ctx);
assert.equal(listItems.length, 5);
const swarmList = listItems.find((x) => x.name === 'swarm');
assert.deepEqual(
  { slug: swarmList.slug, name: swarmList.name, source: swarmList.source, origin: swarmList.origin, readOnly: swarmList.readOnly, readonly: swarmList.readonly },
  { slug: 'swarm', name: 'swarm', source: 'antigravity', origin: 'builtin', readOnly: true, readonly: true },
);

// Verify readAntigravitySkill() matching + strict root/traversal guards.
const readSwarm = readAntigravitySkill('swarm', ctx);
assert.ok(readSwarm);
assert.equal(readSwarm.name, 'swarm');
assert.equal(readSwarm.source, 'antigravity');
assert.equal(readSwarm.readOnly, true);
assert.equal(readSwarm.readonly, true);
assert.match(readSwarm.content, /Spawn workers cleanly/);
assert.match(readSwarm.steps, /# Swarm/);
assert.equal(readAntigravitySkill('native_swarm', ctx)?.name, 'swarm');
assert.equal(readAntigravitySkill('generative-ui', ctx)?.name, 'generative_ui');
assert.equal(readAntigravitySkill('generative_ui', ctx)?.name, 'generative_ui');
assert.equal(readAntigravitySkill('linked-skill', ctx)?.name, 'linked-skill');
// Path traversal & spoofed context paths MUST return null.
assert.equal(readAntigravitySkill('../mcp_config.json', ctx), null);
assert.equal(readAntigravitySkill('../../etc/passwd', ctx), null);
assert.equal(readAntigravitySkill('/etc/passwd', ctx), null);
assert.equal(readAntigravitySkill('.hidden', ctx), null);
const spoofedCtx = {
  ...ctx,
  skills: [
    { slug: 'spoof-etc', name: 'spoof-etc', description: '', path: '/etc/passwd', source: 'config' },
    { slug: 'spoof-mcp', name: 'spoof-mcp', description: '', path: path.join(HOME, '.gemini/config/mcp_config.json'), source: 'config' },
    { slug: 'spoof-escape', name: 'spoof-escape', description: '', path: path.join(HOME, '.gemini/config/skills/evil-skill/SKILL.md'), source: 'config' },
    { slug: 'spoof-ssh', name: 'spoof-ssh', description: '', path: path.join(HOME, '.gemini/config/skills/ssh-skill/SKILL.md'), source: 'config' },
  ],
};
assert.equal(readAntigravitySkill('spoof-etc', spoofedCtx), null);
assert.equal(readAntigravitySkill('spoof-mcp', spoofedCtx), null);
assert.equal(readAntigravitySkill('spoof-escape', spoofedCtx), null);
assert.equal(readAntigravitySkill('spoof-ssh', spoofedCtx), null);

// 4. Corrupt SQLite DB degrades gracefully without throwing.
{
  const badHome = path.join(TMP, 'corrupt-db-home');
  write(path.join(badHome, '.gemini/antigravity/conversation_summaries.db'), 'NOT A VALID SQLITE FILE');
  const badCtx = loadAntigravityContext({ home: badHome });
  assert.equal(badCtx.ok, true);
  assert.deepEqual(badCtx.chats, []);
  assert.deepEqual(badCtx.projects, []);
}

// 5. Real read-only smoke test against Eduardo's actual ~/.gemini (also works under test/run.mjs where HOME is temp!).
const realHome = fs.existsSync(path.join(os.homedir(), '.gemini'))
  ? os.homedir()
  : (fs.existsSync(path.join(os.userInfo().homedir, '.gemini')) ? os.userInfo().homedir : null);

if (realHome) {
  const realCtx = loadAntigravityContext({ home: realHome });
  assert.equal(realCtx.ok, true);
  assert.ok(realCtx.stats.skills >= 10, `expected >= 10 real Antigravity skills, got ${realCtx.stats.skills}`);
  assert.ok(realCtx.skills.some((s) => s.name === 'swarm'), 'real ~/.gemini must include builtin `swarm` skill');
  assert.ok(realCtx.stats.projects >= 1, `expected >= 1 real Antigravity project, got ${realCtx.stats.projects}`);
  assert.ok(!realCtx.projects.some((p) => p.path === '/' || p.path === realHome || p.path.startsWith('/tmp')), 'real projects exclude /, home, /tmp');
  assert.ok(realCtx.rules.length > 50, 'real GEMINI.md rules must load');
  assert.ok(realCtx.chats.length > 0, 'real conversation_summaries.db must return recent chats');
  assert.ok(realCtx.mcps.length > 0, 'real mcp_config.json must return MCP server names');
  assert.equal(realCtx.mcpDetails.length, realCtx.mcps.length);
  assert.ok(realCtx.mcpDetails.some((m) => m.name === 'jarvis' && m.isSelf === true), 'real jarvis MCP marked isSelf');

  const realSummary = antigravityContextSummary(realCtx, true);
  assert.equal(realSummary.stats.projects, realCtx.stats.projects);
  assert.ok(realSummary.projects.length > 0 && realSummary.projects.length <= 15);
  assert.equal(realSummary.mcps.length, realCtx.mcps.length);

  const realSwarm = readAntigravitySkill('swarm', realCtx);
  assert.ok(realSwarm && realSwarm.content.includes('swarm'), 'readAntigravitySkill("swarm") reads real native_swarm/SKILL.md');

  const realPrompt = formatAntigravityPrompt(realCtx, { maxChars: 6000 });
  assert.ok(realPrompt.length > 200 && realPrompt.length <= 6000, `real prompt within budget: ${realPrompt.length}`);
  assert.match(realPrompt, /- swarm:/);
  assert.match(realPrompt, /## Global Rules \(GEMINI\.md\)/);
  assert.match(realPrompt, /## Antigravity Projects/);
  assert.match(realPrompt, /## Recent Antigravity Chats/);
  console.log(`antigravity-context ok (real ~/.gemini smoke: ${realCtx.stats.projects} projects, ${realCtx.stats.skills} skills, ${realCtx.stats.chats} chats, ${realCtx.stats.memories} memories, ${realCtx.stats.mcps} mcps, ${realCtx.stats.rulesChars} rule chars, prompt ${realPrompt.length} chars)`);
} else {
  console.log('antigravity-context ok (fixtures only — no ~/.gemini on this host)');
}
