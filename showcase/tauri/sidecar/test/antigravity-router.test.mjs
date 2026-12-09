// Comprehensive unit + synthetic SQLite FTS5 + real read-only smoke tests for
// antigravity-router.mjs (Architecture B: Smart Project-First + Native FTS5 Chat Routing
// + Self-Improvement Intent Detection).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { loadAntigravityContext } from '../antigravity-context.mjs';
import {
  buildSafeFtsQuery,
  extractSearchTokens,
  findAntigravityChats,
  isSelfImprovementRequest,
  MAX_PREVIEW_CHARS,
  resolveAntigravityProject,
  routeAntigravityRequest,
} from '../antigravity-router.mjs';

const require = createRequire(import.meta.url);
const { DatabaseSync } = require('node:sqlite');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-agy-router-test-'));
process.on('exit', () => {
  fs.rmSync(TMP, { recursive: true, force: true });
});

// ============================================================================
// 1. isSelfImprovementRequest(text) — Positives & Strict Zero-False-Positives
// ============================================================================
{
  const highPositives = [
    'muda em você mesmo',
    'se corrige',
    'corrige-se agora',
    'corrige esse bug no Jarvis',
    'Oi Jarvis, corrige esse bug no Jarvis',
    'atualiza o próprio Jarvis',
    'melhora sua voz',
    'melhora seu microfone',
    'melhora sua interface',
    'melhora a sua interface do painel',
    'adiciona no Jarvis um atalho de teclado',
    'altera o seu onboarding pra ficar mais rápido',
    'corrige o filtro de ruído no repositório jarvis-antigravity',
    'faz uma auto-melhoria na sua escuta',
    'fix yourself',
    'improve Jarvis',
    'Hey Jarvis, improve Jarvis voice latency',
    'update your own settings panel',
    'add a dark theme toggle to yourself',
    'refactor your own routing module',
    'fix a bug in Jarvis sidecar',
    'self-improve your wake word detector',
  ];

  for (const phrase of highPositives) {
    const res = isSelfImprovementRequest(phrase);
    assert.equal(res.isSelf, true, `expected isSelf=true for: ${phrase}`);
    assert.equal(res.confidence, 'high', `expected confidence='high' for: ${phrase} (got ${JSON.stringify(res)})`);
    assert.ok(res.reason && res.reason !== 'not_self', `expected non-empty reason for: ${phrase}`);
  }

  // Medium-confidence indirect self bug reports / wishes
  for (const phrase of [
    'você tem um bug no microfone',
    'queria que você tivesse um modo escuro',
    'you have a bug in the overlay',
    'I wish you had a shortcut for that',
  ]) {
    const res = isSelfImprovementRequest(phrase);
    assert.equal(res.isSelf, true, `expected isSelf=true (medium) for: ${phrase}`);
    assert.equal(res.confidence, 'medium', `expected confidence='medium' for: ${phrase} (got ${JSON.stringify(res)})`);
  }

  // CRITICAL: Zero false positives on greetings, general tasks, or external project work!
  const strictNegatives = [
    '',
    '   ',
    'Jarvis',
    'Oi Jarvis',
    'Oi Jarvis, quanto é 12+5?',
    'Jarvis, corrige o bug no projeto glow-ai',
    'Jarvis, abre o Chrome',
    'Hey Jarvis, fix the login page in zapmeow',
    'Jarvis, melhora esse texto de vendas pra mim',
    'Jarvis, atualiza o layout da página de webinar',
    'Jarvis, adiciona uma tabela no dashboard do engenharia',
    'Ei Jarvis, qual a previsão do tempo em São Paulo?',
    'corrige o bug no glow-ai, Jarvis',
    'Hey Jarvis, improve API performance in hostfy-app',
    'Jarvis, aumenta o volume do Mac',
    'Jarvis, no projeto glow-ai corrige a integração com o Jarvis',
    'In project zapmeow, fix the jarvis webhook endpoint',
    'Jarvis, troca a voz para Cleo',
    'Jarvis, muda sua voz para Cleo',
    'Jarvis, muda a voz do Jarvis para Cleo',
    'O que o Jarvis consegue fazer?',
    'Jarvis, tira um print da tela',
  ];

  for (const phrase of strictNegatives) {
    const res = isSelfImprovementRequest(phrase);
    assert.equal(res.isSelf, false, `FALSE POSITIVE isSelf=true for: "${phrase}" (${JSON.stringify(res)})`);
    assert.equal(res.confidence, 'none', `expected confidence='none' for: "${phrase}"`);
  }
}

// ============================================================================
// 2. resolveAntigravityProject(...) — Priority 1..4, Multi-Root, Common Words
// ============================================================================
const PROJECTS = [
  {
    name: 'engenharia',
    path: path.join(TMP, 'Apps/engenharia'),
    projectId: 'proj-eng-111',
    chats: 5,
    lastActive: '2026-12-07T02:40:00.000Z',
  },
  {
    name: 'glow-ai',
    path: path.join(TMP, 'Apps/glow-ai'),
    projectId: 'proj-glow-222',
    chats: 29,
    lastActive: '2026-12-07T02:20:00.000Z',
  },
  {
    name: 'GLOW AI',
    path: path.join(TMP, 'Library/CloudStorage/GoogleDrive-edu@example.com/Meu Drive/GLOW AI'),
    projectId: 'proj-glow-222', // multi-root workspace sharing projectId with glow-ai!
    chats: 27,
    lastActive: '2026-12-07T02:20:00.000Z',
  },
  {
    name: 'Configurações',
    path: path.join(TMP, 'Apps/configuracoes'),
    projectId: 'proj-cfg-333',
    chats: 4,
    lastActive: '2026-12-06T12:00:00.000Z',
  },
  {
    name: 'zapfy',
    path: path.join(TMP, 'Apps/zapfy'),
    projectId: 'proj-zap-444',
    chats: 8,
    lastActive: '2026-12-05T10:00:00.000Z',
  },
  {
    name: 'zapfy-lp',
    path: path.join(TMP, 'Apps/zapfy/zapfy-lp'),
    projectId: 'proj-zaplp-555',
    chats: 3,
    lastActive: '2026-12-04T10:00:00.000Z',
  },
  {
    name: 'hostfy-app',
    path: path.join(TMP, 'Apps/hostfy-app'),
    projectId: 'proj-h1-666',
    chats: 5,
    lastActive: '2026-12-03T10:00:00.000Z',
  },
  {
    name: 'hostfy-cli',
    path: path.join(TMP, 'Apps/hostfy-cli'),
    projectId: 'proj-h2-777',
    chats: 2,
    lastActive: '2026-12-02T10:00:00.000Z',
  },
  {
    name: 'web',
    path: path.join(TMP, 'Apps/glow-ai/web'),
    projectId: '',
    chats: 10,
    lastActive: '2026-12-01T10:00:00.000Z',
  },
];

{
  // Priority 1: Explicit projectHint (exact, diacritic-folded, multi-root collapsing, projectId, prefix, ambiguous)
  const rExact = resolveAntigravityProject({ projectHint: 'engenharia', projects: PROJECTS });
  assert.equal(rExact.status, 'resolved');
  assert.equal(rExact.project.name, 'engenharia');
  assert.equal(rExact.matchType, 'hint');
  assert.equal(rExact.inferredFromWindow, false);

  const rDiacritic = resolveAntigravityProject({ projectHint: 'configuracoes', projects: PROJECTS });
  assert.equal(rDiacritic.status, 'resolved');
  assert.equal(rDiacritic.project.name, 'Configurações');
  assert.equal(rDiacritic.matchType, 'hint');

  const rProjectId = resolveAntigravityProject({ projectHint: 'proj-zap-444', projects: PROJECTS });
  assert.equal(rProjectId.status, 'resolved');
  assert.equal(rProjectId.project.name, 'zapfy');

  // Multi-root shared projectId: "glow ai" resolves cleanly to primary local code root `glow-ai` (NOT CloudStorage!)
  const rMultiRoot = resolveAntigravityProject({ projectHint: 'glow ai', projects: PROJECTS });
  assert.equal(rMultiRoot.status, 'resolved');
  assert.equal(rMultiRoot.project.projectId, 'proj-glow-222');
  assert.equal(rMultiRoot.project.name, 'glow-ai');

  // Explicit full path still selects the exact requested root even if it is in CloudStorage
  const rExplicitCloud = resolveAntigravityProject({ projectHint: PROJECTS[2].path, projects: PROJECTS });
  assert.equal(rExplicitCloud.status, 'resolved');
  assert.equal(rExplicitCloud.project.name, 'GLOW AI');

  // Unambiguous prefix match
  const rPrefix = resolveAntigravityProject({ projectHint: 'engenh', projects: PROJECTS });
  assert.equal(rPrefix.status, 'resolved');
  assert.equal(rPrefix.project.name, 'engenharia');

  // Genuinely ambiguous prefix ("hostfy" -> hostfy-app & hostfy-cli)
  const rAmb = resolveAntigravityProject({ projectHint: 'hostfy', projects: PROJECTS });
  assert.equal(rAmb.status, 'needs_project');
  assert.deepEqual(rAmb.candidates.slice(0, 2).map((c) => c.name).sort(), ['hostfy-app', 'hostfy-cli']);
  assert.match(rAmb.questionPt, /hostfy-app/i);
  assert.match(rAmb.questionPt, /hostfy-cli/i);

  // Explicit unknown hint does NOT silently fall back to unrelated activeWindow
  const rUnknownHint = resolveAntigravityProject({
    projectHint: 'projeto-fantasma',
    activeWindow: { app: 'Antigravity', title: 'app.ts — engenharia — Antigravity' },
    projects: PROJECTS,
  });
  assert.equal(rUnknownHint.status, 'needs_project');

  // Priority 2: Explicit mention in request ("no projeto X", "no repo X", "in project X", whole-token, longer specificity)
  const rReqExplicit = resolveAntigravityProject({ request: 'corrige o login no projeto zapfy', projects: PROJECTS });
  assert.equal(rReqExplicit.status, 'resolved');
  assert.equal(rReqExplicit.project.name, 'zapfy');
  assert.equal(rReqExplicit.matchType, 'request');
  assert.equal(rReqExplicit.inferredFromWindow, false);

  const rReqLonger = resolveAntigravityProject({ request: 'ajusta o hero da zapfy-lp agora', projects: PROJECTS });
  assert.equal(rReqLonger.status, 'resolved');
  assert.equal(rReqLonger.project.name, 'zapfy-lp');
  assert.equal(rReqLonger.matchType, 'request');

  const rReqDiacritic = resolveAntigravityProject({ request: 'abre o repo configuracoes e checa o lint', projects: PROJECTS });
  assert.equal(rReqDiacritic.status, 'resolved');
  assert.equal(rReqDiacritic.project.name, 'Configurações');

  // Common-word protection: bare "web" does NOT accidentally resolve /glow-ai/web,
  // while explicit "no projeto web" DOES resolve it!
  const rCommonBare = resolveAntigravityProject({ request: 'cria uma página web de captura', projects: PROJECTS });
  assert.equal(rCommonBare.status, 'needs_project');

  const rCommonExplicit = resolveAntigravityProject({ request: 'corrige o CSS no projeto web', projects: PROJECTS });
  assert.equal(rCommonExplicit.status, 'resolved');
  assert.equal(rCommonExplicit.project.name, 'web');

  // Priority 3: activeWindow inference for dev editors / terminals ONLY
  for (const win of [
    { app: 'Antigravity', title: 'sidekick.mjs — glow-ai — Antigravity' },
    { app: 'Visual Studio Code', title: 'index.ts - zapfy - Visual Studio Code' },
    { app: 'Cursor', title: 'App.tsx — engenharia — Cursor' },
    { app: 'Ghostty', title: 'engenharia — zsh' },
    { app: 'Terminal', title: `${path.join(TMP, 'Apps/zapfy-lp')} — zsh` },
  ]) {
    const rWin = resolveAntigravityProject({ request: 'corrige esse bug aqui', activeWindow: win, projects: PROJECTS });
    assert.equal(rWin.status, 'resolved', `expected window resolve for ${JSON.stringify(win)}`);
    assert.equal(rWin.matchType, 'window');
    assert.equal(rWin.inferredFromWindow, true);
  }

  // Non-dev apps (Chrome / Safari / Slack) do NOT trigger activeWindow inference
  const rChrome = resolveAntigravityProject({
    request: 'corrige o bug do botão',
    activeWindow: { app: 'Google Chrome', title: 'glow-ai - GitHub' },
    projects: PROJECTS,
  });
  assert.equal(rChrome.status, 'needs_project');

  // Priority 4: needs_project top-3 natural PT-BR & EN prompt (deduplicating multi-root GLOW AI / glow-ai!)
  const rNeedsPt = resolveAntigravityProject({ request: 'cria uma tela de checkout', projects: PROJECTS, lang: 'pt-BR' });
  assert.equal(rNeedsPt.status, 'needs_project');
  assert.ok(rNeedsPt.candidates.length >= 3 && rNeedsPt.candidates.length <= 5);
  assert.deepEqual(rNeedsPt.candidates.slice(0, 3).map((c) => c.name), ['engenharia', 'glow-ai', 'Configurações']);
  assert.equal(rNeedsPt.questionPt, 'Em qual projeto você quer trabalhar? Os mais recentes são: engenharia, glow-ai ou Configurações.');
  assert.equal(rNeedsPt.question, rNeedsPt.questionPt);

  const rNeedsEn = resolveAntigravityProject({ request: 'build a checkout screen', projects: PROJECTS, lang: 'en' });
  assert.equal(rNeedsEn.status, 'needs_project');
  assert.equal(rNeedsEn.questionEn, 'Which project do you want to work on? The most recent ones are: engenharia, glow-ai, or Configurações.');
  assert.equal(rNeedsEn.question, rNeedsEn.questionEn);

  // Empty projects list degrades gracefully
  const rEmpty = resolveAntigravityProject({ request: 'cria um app', projects: [] });
  assert.equal(rEmpty.status, 'needs_project');
  assert.deepEqual(rEmpty.candidates, []);
  assert.match(rEmpty.questionPt, /Em qual projeto/);
}

// ============================================================================
// 3. buildSafeFtsQuery & extractSearchTokens — Injection Safety & Hygiene
// ============================================================================
{
  assert.equal(buildSafeFtsQuery(''), '');
  assert.equal(buildSafeFtsQuery('   '), '');
  assert.equal(buildSafeFtsQuery('OR AND NOT NEAR * ^ : ( ) + - { } " \''), '');
  assert.equal(buildSafeFtsQuery('🚀 🔥 ??? !!!'), '');
  assert.equal(buildSafeFtsQuery('o a os as de do da em no na para por com que um uma the to in for of and or'), '');

  const qCpp = buildSafeFtsQuery('C++ O\'Brien "quoted" foo:bar 12+5?');
  assert.ok(qCpp.length > 0);
  assert.ok(!/[:^()+{}\[\]']/.test(qCpp), `residual unsafe FTS5 char in: ${qCpp}`);
  assert.match(qCpp, /"brien"\*/);
  assert.match(qCpp, /"quoted"\*/);
  assert.match(qCpp, /"foo"\*/);
  assert.match(qCpp, /"bar"\*/);

  // Project-name & generic-verb stripping when topic tokens exist
  const toks = extractSearchTokens('continua o trabalho na página de webinar do glow-ai', PROJECTS[1]);
  assert.deepEqual(toks.map((t) => t.folded), ['pagina', 'webinar']);
}

// ============================================================================
// 4. Synthetic SQLite FTS5 Fixture — Real Antigravity Schema & Chunk Layout
// ============================================================================
const FIXTURE_HOME = path.join(TMP, 'fixture-home');
const DB_PATH = path.join(FIXTURE_HOME, '.gemini', 'antigravity', 'conversation_summaries.db');
fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });

const NOW_MS = Date.parse('2026-12-07T03:00:00.000Z');
const isoAgo = (msAgo) => new Date(NOW_MS - msAgo).toISOString().replace('T', ' ').replace('Z', '+00:00');
const nanosAgo = (msAgo) => BigInt(NOW_MS - msAgo) * 1_000_000n;
const HOUR = 3_600_000;
const DAY = 86_400_000;

{
  const db = new DatabaseSync(DB_PATH);
  db.exec(`
    CREATE TABLE conversation_summaries (
      conversation_id TEXT PRIMARY KEY,
      title TEXT NOT NULL DEFAULT '',
      preview TEXT NOT NULL DEFAULT '',
      step_count INTEGER NOT NULL DEFAULT 0,
      last_modified_time DATETIME NOT NULL,
      workspace_uris TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT '',
      source TEXT NOT NULL DEFAULT '',
      project_id TEXT NOT NULL DEFAULT '',
      agent_name TEXT NOT NULL DEFAULT '',
      parent_conversation_id TEXT NOT NULL DEFAULT '',
      nesting_depth INTEGER NOT NULL DEFAULT 0,
      not_fully_idle NUMERIC NOT NULL DEFAULT 0,
      killed NUMERIC NOT NULL DEFAULT 0,
      last_user_input_time DATETIME NOT NULL DEFAULT ''
    );

    CREATE VIRTUAL TABLE conversations_fts USING fts5(
      conversation_id UNINDEXED,
      chunk_index UNINDEXED,
      chunk_first_step UNINDEXED,
      chunk_last_step UNINDEXED,
      last_modified_time UNINDEXED,
      step_count UNINDEXED,
      last_step_created_at UNINDEXED,
      archived UNINDEXED,
      user_step_byte_offsets UNINDEXED,
      agent_step_byte_offsets UNINDEXED,
      title,
      workspace,
      project,
      user_body,
      agent_body,
      tokenize = 'unicode61 remove_diacritics 2',
      prefix = '1 2 3'
    );

    CREATE TABLE conversation_parents (
      conversation_id TEXT PRIMARY KEY,
      parent_id TEXT NOT NULL
    ) WITHOUT ROWID;
  `);

  const insSum = db.prepare(`
    INSERT INTO conversation_summaries (
      conversation_id, title, preview, step_count, last_modified_time,
      workspace_uris, status, project_id, parent_conversation_id,
      nesting_depth, not_fully_idle, killed, last_user_input_time
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const insFts = db.prepare(`
    INSERT INTO conversations_fts (
      conversation_id, chunk_index, chunk_first_step, chunk_last_step,
      last_modified_time, step_count, last_step_created_at, archived,
      user_step_byte_offsets, agent_step_byte_offsets,
      title, workspace, project, user_body, agent_body
    ) VALUES (?, ?, 0, 10, ?, 10, 0, ?, '', '', ?, ?, ?, ?, ?)
  `);

  const glowWs = JSON.stringify([`file://${PROJECTS[1].path}`]);
  const engWs = JSON.stringify([`file://${PROJECTS[0].path}`]);
  const zapWs = JSON.stringify([`file://${PROJECTS[4].path}`]);
  const webWs = JSON.stringify([`file://${PROJECTS[8].path}`]);

  // Helper matching Antigravity's real split-chunk layout (chunk -1 metadata w/ 64-bit nanos + chunk 0 body)
  const addChat = ({
    id, title, preview, msAgo, wsUris, projectId, wsName, projName,
    userBody = '', agentBody = '', active = 0, killed = 0, archived = 0,
    nestingDepth = 0, parentId = '', steps = 20, inFts = true,
  }) => {
    insSum.run(
      id, title, preview, steps, isoAgo(msAgo),
      wsUris, active ? 'CASCADE_RUN_STATUS_RUNNING' : 'CASCADE_RUN_STATUS_IDLE',
      projectId, parentId, nestingDepth, active, killed, isoAgo(msAgo),
    );
    if (inFts) {
      // Metadata row with 64-bit nanosecond epoch timestamp (exceeds Number.MAX_SAFE_INTEGER!)
      insFts.run(id, -1, nanosAgo(msAgo), archived, title, wsName, projName, '', '');
      // Body chunk with empty title/workspace/project & lmt=0 (exactly like real Antigravity!)
      if (userBody || agentBody) {
        insFts.run(id, 0, 0, archived, '', '', '', userBody, agentBody);
      }
    }
  };

  // --- glow-ai chats ---
  // 1. Diacritics + secret redaction test (recent: 1h ago)
  addChat({
    id: 'glow-cfg-recent',
    title: 'Configuracao de audio e microfone',
    preview: `Ajustar configuracao com token Bearer secret_tok_1234567890abcdef e email dev@glow.ai ${'x'.repeat(220)}`,
    msAgo: 1 * HOUR,
    wsUris: glowWs,
    projectId: 'proj-glow-222',
    wsName: 'glow-ai',
    projName: 'GLOW AI',
    userBody: 'Precisamos revisar a configuracao de audio, RNNoise e O Brien C++ foo bar',
    agentBody: 'Configuracao aplicada com sucesso no pipeline de microfone.',
  });

  // 2. Older chat with identical keywords (10 days ago) — tests recency decay!
  addChat({
    id: 'glow-cfg-old',
    title: 'Configuracao de audio inicial',
    preview: 'Setup antigo da configuracao de audio',
    msAgo: 10 * DAY,
    wsUris: glowWs,
    projectId: 'proj-glow-222',
    wsName: 'glow-ai',
    projName: 'GLOW AI',
    userBody: 'Configuracao de audio e microfone antiga',
    agentBody: 'Feito.',
  });

  // 3. Very stale chat (90 days ago) — should NOT trigger ask_resume
  addChat({
    id: 'glow-stale',
    title: 'Migracao antiga de planilhas',
    preview: 'Planilha legada de 2025',
    msAgo: 90 * DAY,
    wsUris: glowWs,
    projectId: 'proj-glow-222',
    wsName: 'glow-ai',
    projName: 'GLOW AI',
    userBody: 'planilha legada antiga',
  });

  // 4. Archived chat in glow-ai — MUST be excluded!
  addChat({
    id: 'glow-archived',
    title: 'Configuracao arquivada secreta',
    preview: 'Nao deve aparecer',
    msAgo: 10 * 60_000,
    wsUris: glowWs,
    projectId: 'proj-glow-222',
    wsName: 'glow-ai',
    projName: 'GLOW AI',
    userBody: 'configuracao audio arquivada',
    archived: 1,
  });

  // 5. Killed chat in glow-ai — MUST be excluded!
  addChat({
    id: 'glow-killed',
    title: 'Configuracao morta',
    preview: 'Killed chat',
    msAgo: 5 * 60_000,
    wsUris: glowWs,
    projectId: 'proj-glow-222',
    wsName: 'glow-ai',
    projName: 'GLOW AI',
    userBody: 'configuracao audio killed',
    killed: 1,
  });

  // 6. Subagent chat in glow-ai — MUST be excluded!
  addChat({
    id: 'glow-subagent',
    title: 'Configuracao subagent worker',
    preview: 'Subagent internal',
    msAgo: 5 * 60_000,
    wsUris: glowWs,
    projectId: 'proj-glow-222',
    wsName: 'glow-ai',
    projName: 'GLOW AI',
    userBody: 'configuracao audio subagent',
    nestingDepth: 1,
    parentId: 'glow-cfg-recent',
  });

  // 7. Noise system prompt chat — MUST be excluded!
  addChat({
    id: 'glow-noise',
    title: '',
    preview: 'You are JARVIS, a desktop companion...',
    msAgo: 5 * 60_000,
    wsUris: glowWs,
    projectId: 'proj-glow-222',
    wsName: 'glow-ai',
    projName: 'GLOW AI',
    inFts: false,
  });

  // --- engenharia chats (testing active/open not_fully_idle = 1 boost!) ---
  addChat({
    id: 'eng-open',
    title: 'Painel de Metricas em Tempo Real',
    preview: 'Construindo dashboard de engenharia',
    msAgo: 20 * 60_000,
    wsUris: engWs,
    projectId: 'proj-eng-111',
    wsName: 'engenharia',
    projName: 'Engenharia',
    userBody: 'dashboard engenharia metricas ao vivo',
    active: 1,
  });

  addChat({
    id: 'eng-closed-auth',
    title: 'Login OAuth do painel',
    preview: 'Integracao OAuth',
    msAgo: 5 * DAY,
    wsUris: engWs,
    projectId: 'proj-eng-111',
    wsName: 'engenharia',
    projName: 'Engenharia',
    userBody: 'login oauth sessao jwt',
    active: 0,
  });

  // --- zapfy chat (cross-project isolation test!) ---
  addChat({
    id: 'zap-login',
    title: 'Configuracao de Login Zapfy',
    preview: 'Autenticacao e configuracao de audio do Zapfy',
    msAgo: 15 * 60_000,
    wsUris: zapWs,
    projectId: 'proj-zap-444',
    wsName: 'zapfy',
    projName: 'Zapfy',
    userBody: 'configuracao audio microfone login zapfy',
    active: 1,
  });

  // --- glow-ai/web child-folder chat (must NOT leak into parent glow-ai!) ---
  addChat({
    id: 'web-only',
    title: 'Configuracao de CSS do Web',
    preview: 'Estilos exclusivos do subdiretorio web',
    msAgo: 15 * 60_000,
    wsUris: webWs,
    projectId: '',
    wsName: 'web',
    projName: 'web',
    userBody: 'configuracao audio css subdiretorio web',
  });

  db.close();
}

// 4a. Diacritic matching (`configuração` -> `Configuracao`), recency decay, exclusion hygiene,
// project isolation, and zero secret/PII leakage!
{
  const res = findAntigravityChats({
    project: PROJECTS[1], // glow-ai
    query: 'ajusta a configuração de áudio e microfone',
    dbPath: DB_PATH,
    now: NOW_MS,
  });

  assert.equal(res.ok, true);
  assert.ok(res.elapsedMs >= 0 && res.elapsedMs < 50, `expected fast query, got ${res.elapsedMs}ms`);
  assert.equal(res.project.name, 'glow-ai');
  assert.deepEqual(res.openChats, []);
  assert.equal(res.recommendation, 'ask_resume');
  assert.ok(res.topChat);
  assert.equal(res.topChat.id, 'glow-cfg-recent', 'recent matching chat must rank above 10d older chat');
  assert.equal(res.topChat.matchSource, 'fts5');
  assert.match(res.questionPt, /chat recente 'Configuracao de audio e microfone' no projeto glow-ai/);
  assert.match(res.questionEn, /recent chat 'Configuracao de audio e microfone' in project glow-ai/);

  const ids = res.matches.map((m) => m.id);
  // Both glow-ai matching chats found in recency order
  assert.deepEqual(ids, ['glow-cfg-recent', 'glow-cfg-old']);
  assert.ok(res.matches[0].score > res.matches[1].score, 'recency decay: 1h chat must outscore 10d chat');

  // Strict exclusions verified:
  assert.ok(!ids.includes('glow-archived'), 'archived=1 excluded');
  assert.ok(!ids.includes('glow-killed'), 'killed=1 excluded');
  assert.ok(!ids.includes('glow-subagent'), 'nesting_depth=1 subagent excluded');
  assert.ok(!ids.includes('glow-noise'), 'noise chat excluded');
  // Strict project isolation verified:
  assert.ok(!ids.includes('zap-login'), 'zapfy chat must NEVER leak into glow-ai');
  assert.ok(!ids.includes('web-only'), 'child folder glow-ai/web must NEVER leak into glow-ai');

  // Zero PII / secret leakage & preview truncation <= 180 chars
  assert.ok(res.topChat.preview.length <= MAX_PREVIEW_CHARS, `preview len ${res.topChat.preview.length} > ${MAX_PREVIEW_CHARS}`);
  assert.ok(!res.topChat.preview.includes('secret_tok_1234567890abcdef'), 'Bearer token redacted');
  assert.ok(!res.topChat.preview.includes('dev@glow.ai'), 'email scrubbed');
}

// 4b. FTS5 special-char injection resistance against real SQLite FTS5
{
  for (const hostile of [
    'C++',
    '"quotes" AND NOT *',
    'foo:bar ^baz (test) {1} +2 -3',
    "O'Brien's \"configuração\"",
    '12+5? 🚀',
    'OR NOT NEAR',
    '',
  ]) {
    const res = findAntigravityChats({
      project: PROJECTS[1],
      query: hostile,
      dbPath: DB_PATH,
      now: NOW_MS,
    });
    assert.equal(res.ok, true, `hostile query crashed FTS5: ${hostile}`);
    assert.ok(Array.isArray(res.matches));
    assert.ok(Array.isArray(res.openChats));
  }
}

// 4c. Active open chat (`not_fully_idle = 1`) surfaces strongly EVEN with 0 lexical FTS hits!
{
  const res = findAntigravityChats({
    project: PROJECTS[0], // engenharia
    query: 'implementar faturamento stripe completamente novo',
    dbPath: DB_PATH,
    now: NOW_MS,
  });

  assert.equal(res.ok, true);
  assert.equal(res.openChats.length, 1);
  assert.equal(res.openChats[0].id, 'eng-open');
  assert.equal(res.openChats[0].active, true);
  assert.equal(res.recommendation, 'ask_resume');
  assert.equal(res.topChat?.id, 'eng-open');
  assert.match(res.questionPt, /chat aberto 'Painel de Metricas em Tempo Real' no projeto engenharia/);
  assert.match(res.questionEn, /open chat 'Painel de Metricas em Tempo Real' in project engenharia/);
}

// 4d. No matching / no open chat -> recommendation === 'new_chat'
{
  const res = findAntigravityChats({
    project: PROJECTS[1], // glow-ai (no active open chats)
    query: 'integracao kubernetes terraform completamente inexistente',
    dbPath: DB_PATH,
    now: NOW_MS,
  });
  assert.equal(res.ok, true);
  assert.deepEqual(res.openChats, []);
  assert.deepEqual(res.matches, []);
  assert.equal(res.recommendation, 'new_chat');
  assert.equal(res.topChat, null);
  assert.equal(res.questionPt, '');
  assert.equal(res.questionEn, '');
}

// 4e. Very stale 90-day match does NOT trigger ask_resume
{
  const res = findAntigravityChats({
    project: PROJECTS[1],
    query: 'planilhas legadas',
    dbPath: DB_PATH,
    now: NOW_MS,
  });
  assert.equal(res.ok, true);
  assert.equal(res.matches.length, 1);
  assert.equal(res.matches[0].id, 'glow-stale');
  assert.equal(res.recommendation, 'new_chat');
  assert.equal(res.topChat, null);
}

// 4f. Missing & corrupt DB degrade gracefully without throwing
{
  const missing = findAntigravityChats({
    project: PROJECTS[1],
    query: 'configuracao',
    dbPath: path.join(TMP, 'does-not-exist.db'),
  });
  assert.equal(missing.ok, false);
  assert.deepEqual(missing.matches, []);
  assert.deepEqual(missing.openChats, []);
  assert.equal(missing.recommendation, 'new_chat');
  assert.equal(missing.topChat, null);

  const corruptPath = path.join(TMP, 'corrupt.db');
  fs.writeFileSync(corruptPath, 'NOT A VALID SQLITE DATABASE FILE', 'utf8');
  const corrupt = findAntigravityChats({
    project: PROJECTS[1],
    query: 'configuracao',
    dbPath: corruptPath,
  });
  assert.equal(corrupt.ok, false);
  assert.deepEqual(corrupt.matches, []);
  assert.deepEqual(corrupt.openChats, []);
  assert.equal(corrupt.recommendation, 'new_chat');
}

// ============================================================================
// 5. routeAntigravityRequest(...) — Unified 3-Step Pipeline
// ============================================================================
{
  // Step 1: Self-improvement short-circuits directly to 'self_improve'
  const rSelf = routeAntigravityRequest({
    request: 'Oi Jarvis, corrige esse bug no Jarvis e melhora seu microfone',
    projects: PROJECTS,
    dbPath: DB_PATH,
    lang: 'pt-BR',
    now: NOW_MS,
  });
  assert.equal(rSelf.status, 'self_improve');
  assert.ok(rSelf.reason);
  assert.match(rSelf.hintPt, /self_improve_jarvis/);
  assert.match(rSelf.hintEn, /self_improve_jarvis/);

  // Explicit projectHint pointing to another repo bypasses self_improve!
  const rSelfOverride = routeAntigravityRequest({
    request: 'melhora sua interface de login',
    projectHint: 'glow-ai',
    projects: PROJECTS,
    dbPath: DB_PATH,
    now: NOW_MS,
  });
  assert.equal(rSelfOverride.status, 'ready');
  assert.equal(rSelfOverride.project.name, 'glow-ai');

  // Medium-confidence wish does NOT short-circuit to self_improve
  const rMedium = routeAntigravityRequest({
    request: 'queria que você tivesse uma lista de tarefas no glow-ai',
    projects: PROJECTS,
    dbPath: DB_PATH,
    now: NOW_MS,
  });
  assert.equal(rMedium.status, 'ready');
  assert.equal(rMedium.project.name, 'glow-ai');

  // Step 2: Unresolved project returns needs_project with localized question
  const rNeeds = routeAntigravityRequest({
    request: 'cria uma API de notificações',
    projects: PROJECTS,
    dbPath: DB_PATH,
    lang: 'pt-BR',
    now: NOW_MS,
  });
  assert.equal(rNeeds.status, 'needs_project');
  assert.ok(rNeeds.candidates.length >= 3);
  assert.match(rNeeds.question, /Em qual projeto você quer trabalhar\?/);

  // Step 3: Full end-to-end ready response with activeWindow inference + open chat
  const rReadyWin = routeAntigravityRequest({
    request: 'adiciona gráficos de latência',
    activeWindow: { app: 'Cursor', title: 'metrics.tsx — engenharia — Cursor' },
    projects: PROJECTS,
    dbPath: DB_PATH,
    lang: 'pt-BR',
    now: NOW_MS,
  });
  assert.equal(rReadyWin.status, 'ready');
  assert.equal(rReadyWin.ok, true);
  assert.equal(rReadyWin.project.name, 'engenharia');
  assert.equal(rReadyWin.matchType, 'window');
  assert.equal(rReadyWin.inferredFromWindow, true);
  assert.equal(rReadyWin.recommendation, 'ask_resume');
  assert.equal(rReadyWin.topChat?.id, 'eng-open');
  assert.equal(rReadyWin.question, rReadyWin.questionPt);

  // Lazy fallback: omitting `projects` cleanly loads them via loadAntigravityContext({ home })!
  const lazyHome = path.join(TMP, 'lazy-home');
  const lazyProjPath = path.join(lazyHome, 'Apps', 'alpha-crm');
  fs.mkdirSync(path.join(lazyHome, '.gemini'), { recursive: true });
  fs.mkdirSync(lazyProjPath, { recursive: true });
  fs.writeFileSync(
    path.join(lazyHome, '.gemini', 'projects.json'),
    JSON.stringify({ projects: { [lazyProjPath]: 'alpha-crm' } }),
    'utf8',
  );
  const rLazy = resolveAntigravityProject({ request: 'corrige o bug no projeto alpha-crm', home: lazyHome });
  assert.equal(rLazy.status, 'resolved');
  assert.equal(rLazy.project.name, 'alpha-crm');
  assert.equal(rLazy.project.path, lazyProjPath);
}

// ============================================================================
// 6. Real Read-Only Smoke Test against ~/.gemini/antigravity/conversation_summaries.db
//    (Gracefully skipped under temp HOME in test/run.mjs!)
// ============================================================================
const realDbPath = path.join(os.homedir(), '.gemini', 'antigravity', 'conversation_summaries.db');
if (fs.existsSync(realDbPath)) {
  const realCtx = loadAntigravityContext({ home: os.homedir(), maxChats: 0, maxMemories: 0, maxSkills: 0, maxProjects: 25 });
  assert.ok(realCtx.projects.length > 0, 'real ~/.gemini must yield >= 1 project');
  const targetProject = realCtx.projects[0];

  const smoke = findAntigravityChats({
    project: targetProject,
    query: 'interface configuração página',
    home: os.homedir(),
  });
  assert.equal(smoke.ok, true, 'real read-only DB smoke query must succeed');
  assert.ok(smoke.elapsedMs < 50, `real FTS5 query exceeded 50ms budget: ${smoke.elapsedMs}ms`);

  const routed = routeAntigravityRequest({
    request: `continua o trabalho no projeto ${targetProject.name}`,
    projects: realCtx.projects,
    home: os.homedir(),
  });
  assert.equal(routed.status, 'ready');
  assert.equal(routed.ok, true);
  assert.ok(routed.elapsedMs < 50, `real routed query exceeded 50ms budget: ${routed.elapsedMs}ms`);

  console.log(
    `antigravity-router ok (real ~/.gemini smoke: project="${targetProject.name}", `
    + `elapsedMs=${smoke.elapsedMs}ms, routedMs=${routed.elapsedMs}ms, `
    + `openChats=${smoke.openChats.length}, matches=${smoke.matches.length}, rec=${smoke.recommendation})`,
  );
} else {
  console.log('antigravity-router ok (synthetic fixtures — no real ~/.gemini DB under current HOME)');
}
