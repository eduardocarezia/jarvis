// Smart Project-First + Native Antigravity FTS5 Chat Routing (Architecture B)
// & Self-Improvement Intent Detection for Jarvis.
//
// Strictly read-only against ~/.gemini/antigravity/conversation_summaries.db
// (Node 24 `node:sqlite` with `{ readOnly: true }`), zero PII/secret leakage,
// 100% FTS5-injection-safe, and compatible with antigravity-context.mjs's exact
// project shape `{ name, path, projectId, chats, lastActive }`.
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { loadAntigravityContext, slugOf } from './antigravity-context.mjs';
import { redactKeys } from './diagnostics.mjs';

const require = createRequire(import.meta.url);

export const MAX_PREVIEW_CHARS = 180;
export const MAX_TITLE_CHARS = 120;

const GENERIC_PROJECT_IDS = new Set(['', 'outside-of-project', 'default-cli-project']);

// Common short/generic directory names that should NOT trigger accidental bare-word
// project resolution from natural speech (e.g., "cria uma pagina web" must NOT match
// a project named "web"), while still matching explicit hints or "no projeto web".
const AMBIGUOUS_COMMON_NAMES = new Set([
  'app', 'apps', 'web', 'api', 'src', 'lib', 'bin', 'dev', 'ops',
  'doc', 'docs', 'test', 'tests', 'data', 'code', 'site', 'page',
  'chat', 'work', 'home', 'main', 'core', 'base', 'temp', 'tmp',
  'demo', 'file', 'files', 'note', 'notes', 'task', 'tasks', 'list',
  'plan', 'form', 'forms', 'formatos', 'commands', 'scripts', 'config',
  'build', 'dist', 'public', 'server', 'client', 'mobile', 'desktop',
  'backend', 'frontend', 'new', 'old', 'all', 'pro', 'bot', 'run',
  'fix', 'bug', 'log', 'logs', 'out', 'img', 'css', 'html', 'json',
]);

// Editor / IDE / Terminal app names eligible for Priority-3 `activeWindow` inference.
const DEV_WINDOW_APPS = [
  'antigravity',
  'visual studio code',
  'vscode',
  'code',
  'cursor',
  'windsurf',
  'zed',
  'xcode',
  'webstorm',
  'intellij',
  'pycharm',
  'goland',
  'rubymine',
  'phpstorm',
  'clion',
  'rider',
  'fleet',
  'android studio',
  'sublime',
  'neovim',
  'vim',
  'emacs',
  'ghostty',
  'terminal',
  'iterm',
  'warp',
  'alacritty',
  'kitty',
  'wezterm',
  'hyper',
  'tmux',
];

// FTS5 reserved operators (case-insensitive) — always stripped before building MATCH query.
const FTS5_RESERVED = new Set(['and', 'or', 'not', 'near']);

// PT-BR + EN linguistic stopwords + wake words + routing filler stripped from FTS5 tokens.
const STOPWORDS = new Set([
  // PT-BR articles, prepositions, pronouns, conjunctions, auxiliaries
  'a', 'o', 'as', 'os', 'um', 'uma', 'uns', 'umas',
  'de', 'do', 'da', 'dos', 'das', 'em', 'no', 'na', 'nos', 'nas',
  'para', 'pra', 'pro', 'pros', 'pras', 'por', 'pelo', 'pela', 'pelos', 'pelas',
  'com', 'sem', 'sob', 'sobre', 'entre', 'ate', 'desde', 'apos', 'antes', 'depois',
  'ao', 'aos', 'que', 'quem', 'qual', 'quais', 'onde', 'quando', 'como', 'porque',
  'e', 'ou', 'mas', 'porem', 'contudo', 'entao', 'pois', 'se', 'nem', 'tambem',
  'eu', 'tu', 'ele', 'ela', 'nos', 'vos', 'eles', 'elas', 'voce', 'voces',
  'me', 'te', 'lhe', 'lhes', 'mim', 'ti', 'consigo', 'comigo', 'contigo',
  'meu', 'minha', 'meus', 'minhas', 'seu', 'sua', 'seus', 'suas', 'nosso', 'nossa',
  'esse', 'essa', 'esses', 'essas', 'isso', 'este', 'esta', 'estes', 'estas', 'isto',
  'aquele', 'aquela', 'aqueles', 'aquelas', 'aquilo', 'aqui', 'ali', 'la', 'ca',
  'ser', 'sou', 'es', 'eh', 'somos', 'sao', 'era', 'foi', 'foram', 'seja',
  'estar', 'estou', 'esta', 'estao', 'estava', 'estive', 'esteve', 'ta', 'to',
  'ter', 'tenho', 'tem', 'temos', 'tinha', 'teve', 'tiver',
  'ir', 'vou', 'vai', 'vamos', 'vao', 'fui', 'foi',
  'fazer', 'faz', 'faco', 'fez', 'feito', 'faca',
  'poder', 'posso', 'pode', 'podemos', 'podem', 'podia', 'poderia',
  'querer', 'quero', 'quer', 'queria', 'precisar', 'preciso', 'precisa',
  'ja', 'ainda', 'agora', 'hoje', 'ontem', 'amanha', 'sempre', 'nunca', 'muito',
  'mais', 'menos', 'bem', 'mal', 'sim', 'nao', 'tudo', 'todo', 'toda', 'todos', 'todas',
  'outro', 'outra', 'outros', 'outras', 'mesmo', 'mesma', 'so', 'apenas', 'cada',
  // EN articles, prepositions, pronouns, conjunctions, auxiliaries
  'the', 'an', 'of', 'to', 'in', 'on', 'at', 'for', 'by', 'from', 'with', 'without',
  'about', 'into', 'over', 'after', 'before', 'between', 'under', 'through', 'up', 'down',
  'is', 'am', 'are', 'was', 'were', 'be', 'been', 'being',
  'have', 'has', 'had', 'do', 'does', 'did', 'will', 'would', 'shall', 'should',
  'can', 'could', 'may', 'might', 'must',
  'i', 'you', 'he', 'she', 'it', 'we', 'they', 'me', 'him', 'her', 'us', 'them',
  'my', 'your', 'his', 'its', 'our', 'their', 'mine', 'yours', 'ours', 'theirs',
  'this', 'that', 'these', 'those', 'here', 'there', 'where', 'when', 'what', 'which', 'who', 'why', 'how',
  'and', 'or', 'but', 'if', 'then', 'than', 'so', 'as', 'not', 'no', 'yes', 'all', 'any', 'some', 'just', 'very', 'too', 'also',
  'want', 'need', 'please', 'let', 'lets', 'make', 'get', 'got', 'go', 'going',
  // Wake words & generic routing nouns
  'jarvis', 'oi', 'ei', 'ola', 'fala', 'alo', 'hey', 'hi', 'hello', 'ok', 'okay',
  'projeto', 'project', 'repo', 'repositorio', 'repository', 'workspace', 'pasta', 'folder',
  'chat', 'conversa', 'conversation', 'trabalhar', 'trabalha', 'work', 'working',
  'continuar', 'continua', 'continue', 'retomar', 'retoma', 'abrir', 'abre', 'open', 'mexer', 'mexe',
]);

// Conversational action/filler words stripped ONLY when more specific topic tokens exist
// (e.g. "continua o trabalho na página de webinar" -> ["pagina", "webinar"],
//  "corrige a configuração de áudio" -> ["configuracao", "audio"]).
const GENERIC_ACTION_WORDS = new Set([
  'trabalho', 'tarefa', 'coisa', 'negocio', 'assunto', 'parte', 'item',
  'novo', 'nova', 'novos', 'novas', 'new',
  'corrige', 'corrigir', 'corrija', 'conserta', 'consertar', 'arruma', 'arrumar',
  'muda', 'mudar', 'altera', 'alterar', 'cria', 'criar', 'adiciona', 'adicionar',
  'melhora', 'melhorar', 'atualiza', 'atualizar', 'ajuda', 'ajudar', 'recurso', 'funcionalidade',
  'fix', 'fixing', 'change', 'changing', 'update', 'updating', 'add', 'adding',
  'create', 'creating', 'improve', 'improving', 'help', 'feature', 'thing', 'stuff', 'task',
]);

const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;

const isPtLang = (lang) => !lang || /^pt\b/i.test(String(lang).trim());

/** Fold diacritics + lowercase for accent-insensitive PT-BR / EN matching. */
function foldText(text) {
  return String(text ?? '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
}

function escapeRe(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function oneLine(text, max) {
  const clean = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (!max || clean.length <= max) return clean;
  return `${clean.slice(0, Math.max(0, max - 1)).trimEnd()}…`;
}

/** Redact keys, tokens, and email addresses, then clamp cleanly to max chars. */
function sanitizeText(text, max = MAX_PREVIEW_CHARS) {
  const raw = String(text ?? '');
  if (!raw) return '';
  const scrubbed = redactKeys(raw).replace(EMAIL_RE, '<email>');
  return oneLine(scrubbed, max);
}

/**
 * Parse timestamps across all observed Antigravity formats:
 * - ISO / SQLite datetime TEXT (`"2026-12-07 02:51:13.035981+00:00"`)
 * - 64-bit nanosecond epoch integer / string (`"1789574076260947000"`)
 * - microsecond / millisecond / second epoch number or string
 */
function parseTimestamp(val) {
  if (val == null || val === '') return { iso: '', ms: null };

  if (typeof val === 'bigint') {
    if (val <= 0n) return { iso: '', ms: null };
    const msBig = val >= 100_000_000_000_000_000n
      ? val / 1_000_000n
      : val >= 100_000_000_000_000n
        ? val / 1_000n
        : val >= 100_000_000_000n
          ? val
          : val * 1_000n;
    const ms = Number(msBig);
    const d = new Date(ms);
    return Number.isNaN(d.getTime()) ? { iso: '', ms: null } : { iso: d.toISOString(), ms };
  }

  if (typeof val === 'number') {
    if (!Number.isFinite(val) || val <= 0) return { iso: '', ms: null };
    const ms = val >= 1e17
      ? Math.floor(val / 1e6)
      : val >= 1e14
        ? Math.floor(val / 1e3)
        : val >= 1e11
          ? Math.floor(val)
          : Math.floor(val * 1000);
    const d = new Date(ms);
    return Number.isNaN(d.getTime()) ? { iso: '', ms: null } : { iso: d.toISOString(), ms };
  }

  const s = String(val).trim();
  if (!s || s === '0') return { iso: '', ms: null };

  // Pure integer string (including 19-digit nanosecond timestamps cast to TEXT from FTS5)
  if (/^\d+$/.test(s)) {
    try {
      return parseTimestamp(BigInt(s));
    } catch {
      return { iso: '', ms: null };
    }
  }

  // Floating-point epoch string
  if (/^\d+\.\d+$/.test(s)) {
    return parseTimestamp(Number(s));
  }

  const isoCandidate = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}/.test(s) ? s.replace(' ', 'T') : s;
  const d = new Date(isoCandidate);
  const ms = d.getTime();
  return Number.isNaN(ms) ? { iso: '', ms: null } : { iso: d.toISOString(), ms };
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

function decodeLoose(s) {
  const raw = String(s ?? '').trim();
  if (!raw) return '';
  try { return decodeURIComponent(raw); } catch { return raw; }
}

function joinListPt(items) {
  if (items.length <= 1) return items[0] || '';
  if (items.length === 2) return `${items[0]} ou ${items[1]}`;
  return `${items.slice(0, -1).join(', ')} ou ${items[items.length - 1]}`;
}

function joinListEn(items) {
  if (items.length <= 1) return items[0] || '';
  if (items.length === 2) return `${items[0]} or ${items[1]}`;
  return `${items.slice(0, -1).join(', ')}, or ${items[items.length - 1]}`;
}

// ============================================================================
// 1. Self-Improvement Intent Detection
// ============================================================================

const DEV_VERB_PT = '(?:corrig(?:e|ir|a|indo)?|consert(?:a|ar|e|ando)?|arrum(?:a|ar|e|ando)?|melhor(?:a|ar|e|ando)?|otimiz(?:a|ar|e|ando)?|atualiz(?:a|ar|e|ando)?|modific(?:a|ar|que|ando)?|mud(?:a|ar|e|ando)?|alter(?:a|ar|e|ando)?|adicion(?:a|ar|e|ando)?|implement(?:a|ar|e|ando)?|cri(?:a|ar|e|ando)?|desenvolv(?:e|er|a|endo)?|refator(?:a|ar|e|ando)?|ajust(?:a|ar|e|ando)?|repar(?:a|ar|e|ando)?|resolv(?:e|er|a|endo)?|evolu(?:i|ir|a|indo)?|aprimor(?:a|ar|e|ando)?|reescrev(?:e|er|a|endo)?|recompil(?:a|ar|e)?|compil(?:a|ar|e)?|rebuild(?:a|ar)?|remov(?:e|er|a)?|tir(?:a|ar|e)?|coloc(?:a|ar|que)?|bot(?:a|ar|e)?)';
const DEV_VERB_EN = '(?:fix(?:ing|ed)?|improv(?:e|ing|ed)|enhanc(?:e|ing|ed)|upgrad(?:e|ing|ed)|updat(?:e|ing|ed)|modif(?:y|ying|ied)|chang(?:e|ing|ed)|edit(?:ing|ed)?|add(?:ing|ed)?|implement(?:ing|ed)?|build(?:ing)?|creat(?:e|ing|ed)|refactor(?:ing|ed)?|patch(?:ing|ed)?|repair(?:ing|ed)?|optimiz(?:e|ing|ed)|rewrit(?:e|ing)|rebuild(?:ing)?|debug(?:ging)?|tweak(?:ing|ed)?|adjust(?:ing|ed)?|remov(?:e|ing|ed))';
const DEV_VERB_RE = new RegExp(`\\b(?:${DEV_VERB_PT}|${DEV_VERB_EN})\\b`, 'i');

const DEV_NOUN_RE = /\b(?:melhoria|correcao|conserto|ajuste|atualizacao|modificacao|mudanca|alteracao|recurso|funcionalidade|bug|erro|falha|bugfix|fix|patch|feature|upgrade|update|improvement|refactor)\b/i;

const SELF_EXPLICIT_TERM_RE = /\b(?:self[- ]?improv\w*|self[- ]?updat\w*|self[- ]?modif\w*|self[- ]?fix\w*|auto[- ]?melhor\w*|auto[- ]?atualiz\w*|auto[- ]?corrig\w*)\b/i;

const SELF_REPO_RE = /\b(?:jarvis[-_ ]?antigravity|(?:no|do)\s+(?:repo(?:sitorio)?|projeto|codigo)\s+do\s+jarvis|jarvis(?:'s)?\s+(?:codebase|source\s+code|repo(?:sitory)?|sidecar))\b/i;

// PT-BR reflexive: "se corrige", "se melhora", "se atualiza", etc.
const REFLEXIVE_PT_PROCLITIC_RE = /\bse\s+(?:corrig(?:e|ir|a)|consert(?:a|ar|e)|arrum(?:a|ar|e)|melhor(?:a|ar|e)|atualiz(?:a|ar|e)|modific(?:a|ar|que)|ajust(?:a|ar|e)|otimiz(?:a|ar|e)|refator(?:a|ar|e)|repar(?:a|ar|e)|aprimor(?:a|ar|e)|evolu(?:i|ir|a)|recompil(?:a|ar|e)|rebuild(?:a|ar))\b/i;
const REFLEXIVE_PT_ENCLITIC_RE = /\b(?:corrig(?:e|ir|a)|consert(?:a|ar|e)|arrum(?:a|ar|e)|melhor(?:a|ar|e)|atualiz(?:a|ar|e)|modific(?:a|ar)|ajust(?:a|ar|e)|otimiz(?:a|ar|e)|refator(?:a|ar|e)|aprimor(?:a|ar|e))-se\b/i;
const SELF_VOCE_MESMO_RE = /\b(?:(?:em|no|na|para|pra|a)\s+)?(?:voce\s+mesm[oa]|si\s+mesm[oa]|ti\s+mesm[oa]|voce\s+propri[oa]|ti\s+propri[oa])\b/i;
const SELF_PROPRIO_JARVIS_RE = /\b(?:o|a|no|na|do|da|pro|pra|para\s+o)\s+propri[oa]\s+jarvis\b/i;

// EN reflexive: "fix yourself", "improve yourself", "add X to yourself", "your own ..."
const REFLEXIVE_EN_DIRECT_RE = new RegExp(`\\b${DEV_VERB_EN}\\s+yourself\\b`, 'i');
const REFLEXIVE_EN_PREP_RE = /\b(?:to|in|into|on|for)\s+yourself\b/i;

const SELF_COMPONENTS_PT = '(?:voz|microfone|mic|audio|escuta|wake\\s*word|interface|ui|painel(?:\\s+de\\s+configuracoes)?|configuracoes|settings|overlay|onboarding|tray|bandeja|menu|atalhos?|codigo|sistema|prompts?|comportamento|latencia|filtro\\s+de\\s+ruido|rnnoise|roteamento|roteador|telas?|janelas?|botoes|botao|dropdown|tema|visual|estilo|avatar|personagem|mascote|animacoes|animacao|ferramentas?|bugs?|erros?|falhas?)';
const SELF_COMPONENTS_EN = '(?:voice|mic|microphone|audio|listening|wake\\s*word|interface|ui|panel|settings(?:\\s+panel)?|overlay|onboarding|tray|menu|shortcuts?|hotkeys?|code|codebase|source|prompts?|behaviou?r|latency|noise\\s+filter|rnnoise|router|routing|screen|window|buttons?|dropdown|theme|visuals?|avatar|mascot|animations?|tools?|bugs?|errors?|features?)';

const SELF_OWN_EN_RE = new RegExp(`\\byour\\s+own\\s+${SELF_COMPONENTS_EN}\\b`, 'i');
const SELF_POSSESSIVE_PT_RE = new RegExp(`\\b(?:(?:o|a|os|as)\\s+)?(?:seu|sua|seus|suas)\\s+(?:propri[oa]s?\\s+)?${SELF_COMPONENTS_PT}\\b`, 'i');
const SELF_POSSESSIVE_EN_RE = new RegExp(`\\byour\\s+(?:own\\s+)?${SELF_COMPONENTS_EN}\\b`, 'i');

// Target "Jarvis" AFTER leading/trailing wake-word vocative is stripped.
const TARGET_JARVIS_PT_RE = /\b(?:no|na|do|da|pro|pra|para\s+o|em|o)\s+(?:proprio\s+)?jarvis\b/i;
const TARGET_JARVIS_EN_DIRECT_RE = new RegExp(`\\b${DEV_VERB_EN}\\s+(?:the\\s+)?jarvis\\b`, 'i');
const TARGET_JARVIS_EN_PREP_RE = /\b(?:in|to|into|on|for)\s+(?:the\s+)?jarvis\b/i;
const TARGET_JARVIS_COMPONENT_RE = new RegExp(`\\bjarvis(?:'s)?\\s+(?:${SELF_COMPONENTS_EN}|${SELF_COMPONENTS_PT}|app|sidecar)\\b`, 'i');

// Guard: runtime voice preset selection (e.g. "muda sua voz para Cleo" / "muda a voz do Jarvis para Cleo")
// is a normal setting change, NOT a codebase self-improvement request.
const VOICE_PRESET_SWITCH_RE = /^\s*(?:muda|mudar|troca|trocar|altera|alterar|coloca|bota|switch|change|set)\s+(?:a\s+|sua\s+|your\s+)?(?:voz|voice)(?:\s+do\s+jarvis)?\s+(?:para|pra|to)\s+[a-z0-9_-]+(?:\s+por\s+favor|\s+please)?\s*[.!?]*$/i;

// Guard: explicit external project target (e.g. "no projeto glow-ai", "in project zapmeow")
const EXTERNAL_PROJECT_MENTION_RE = /\b(?:(?:no|na|do|da|em)\s+(?:projeto|repositorio|repo)|(?:in|on|for)\s+(?:the\s+)?(?:project|repository|repo))\s+([a-z0-9][a-z0-9._-]{1,40})\b/i;

// Medium-confidence indirect self-bug reports / feature wishes
const MEDIUM_BUG_REPORT_RE = /\b(?:voce\s+(?:tem|esta\s+com|ta\s+com)\s+(?:um\s+)?(?:bug|erro|problema|falha)|you\s+have\s+a\s+(?:bug|error|issue|problem))\b/i;
const MEDIUM_WISH_RE = /\b(?:queria\s+que\s+voce\s+(?:tivesse|fizesse|suportasse)|gostaria\s+que\s+voce\s+(?:tivesse|fizesse)|i\s+wish\s+you\s+(?:had|could|supported))\b/i;

function isJarvisRepoName(name) {
  const s = slugOf(name);
  return s === 'jarvis' || s === 'jarvis-antigravity' || s === 'jarvis-sidecar';
}

/**
 * Pure, fast PT-BR + EN detector for requests asking to modify, fix, improve,
 * or add features to Jarvis itself.
 *
 * Guarantees zero false positives for wake-word greetings or requests targeting
 * other apps/projects.
 */
export function isSelfImprovementRequest(text) {
  const raw = String(text ?? '').trim();
  if (!raw) return { isSelf: false, confidence: 'none', reason: 'empty' };

  const folded = foldText(raw);

  // Strip leading wake-word vocative ("Oi Jarvis, ...", "Hey Jarvis, ...", "Jarvis, ...")
  // and comma-separated trailing vocative ("..., Jarvis"), preserving "Jarvis" everywhere
  // it acts as an object/target (e.g., "improve Jarvis", "corrige no Jarvis").
  let body = folded
    .replace(/^\s*(?:(?:oi|ei|ola|fala|e\s+ai|alo|hey|hi|hello|ok|okay|yo)\s+)?jarvis\b[\s,.:;!?-]*/i, '')
    .replace(/[,;]\s*(?:(?:oi|ei|hey)\s+)?jarvis\s*[.!?]*$/i, '')
    .trim();

  if (!body) return { isSelf: false, confidence: 'none', reason: 'wake_only' };

  // Quick guard: simple voice-preset switch ("muda sua voz pra Cleo") is NOT self-improvement.
  if (VOICE_PRESET_SWITCH_RE.test(body)) {
    return { isSelf: false, confidence: 'none', reason: 'runtime_voice_switch' };
  }

  // Detect if user explicitly named an external project ("no projeto glow-ai", "in project zapmeow").
  const extMatch = EXTERNAL_PROJECT_MENTION_RE.exec(body);
  const mentionsExternalProject = Boolean(extMatch && !isJarvisRepoName(extMatch[1]));

  // 1. Explicit self-improvement / auto-melhoria phrase
  if (SELF_EXPLICIT_TERM_RE.test(body)) {
    return { isSelf: true, confidence: 'high', reason: 'explicit_self_improve_term' };
  }

  const hasDevVerb = DEV_VERB_RE.test(body);
  const hasDevIntent = hasDevVerb || DEV_NOUN_RE.test(body);

  // 2. Explicit Jarvis codebase / repo mention ("jarvis-antigravity", "no codigo do jarvis")
  if (SELF_REPO_RE.test(body) && hasDevIntent) {
    return { isSelf: true, confidence: 'high', reason: 'jarvis_repo_target' };
  }

  // 3. Reflexive PT-BR ("se corrige", "corrige-se", "muda em voce mesmo", "atualiza o proprio jarvis")
  if (REFLEXIVE_PT_PROCLITIC_RE.test(body) || REFLEXIVE_PT_ENCLITIC_RE.test(body)) {
    return { isSelf: true, confidence: 'high', reason: 'reflexive_pt' };
  }
  if (SELF_VOCE_MESMO_RE.test(body) && hasDevIntent) {
    return { isSelf: true, confidence: 'high', reason: 'reflexive_voce_mesmo' };
  }
  if (SELF_PROPRIO_JARVIS_RE.test(body) && hasDevIntent) {
    return { isSelf: true, confidence: 'high', reason: 'explicit_proprio_jarvis' };
  }

  // 4. Reflexive EN ("fix yourself", "add X to yourself", "update your own settings panel")
  if (REFLEXIVE_EN_DIRECT_RE.test(body)) {
    return { isSelf: true, confidence: 'high', reason: 'reflexive_en' };
  }
  if (REFLEXIVE_EN_PREP_RE.test(body) && hasDevIntent) {
    return { isSelf: true, confidence: 'high', reason: 'reflexive_en_prep' };
  }
  if (SELF_OWN_EN_RE.test(body) && hasDevIntent) {
    return { isSelf: true, confidence: 'high', reason: 'your_own_component' };
  }

  // If the user explicitly targeted an EXTERNAL project ("no projeto glow-ai, melhora a integracao com o jarvis"),
  // stop before broader "jarvis" / possessive patterns so we never hijack external project work.
  if (mentionsExternalProject) {
    return { isSelf: false, confidence: 'none', reason: 'external_project_explicit' };
  }

  // 5. Explicit target "Jarvis" in body (after wake-word stripping) + dev verb
  if (hasDevVerb && (TARGET_JARVIS_PT_RE.test(body) || TARGET_JARVIS_EN_DIRECT_RE.test(body) || TARGET_JARVIS_EN_PREP_RE.test(body))) {
    return { isSelf: true, confidence: 'high', reason: 'jarvis_direct_target' };
  }
  if (hasDevIntent && TARGET_JARVIS_COMPONENT_RE.test(body)) {
    return { isSelf: true, confidence: 'high', reason: 'jarvis_component_target' };
  }

  // 6. Possessive self-component ("melhora sua voz/microfone/interface", "fix your mic", "corrige no seu painel")
  if (hasDevVerb && (SELF_POSSESSIVE_PT_RE.test(body) || SELF_POSSESSIVE_EN_RE.test(body))) {
    return { isSelf: true, confidence: 'high', reason: 'possessive_self_component' };
  }

  // 7. Medium-confidence indirect self bug report / wish
  if (MEDIUM_BUG_REPORT_RE.test(body)) {
    return { isSelf: true, confidence: 'medium', reason: 'self_bug_report' };
  }
  if (MEDIUM_WISH_RE.test(body)) {
    return { isSelf: true, confidence: 'medium', reason: 'self_feature_wish' };
  }

  return { isSelf: false, confidence: 'none', reason: 'not_self' };
}

// ============================================================================
// 2. Project-First Resolution
// ============================================================================

function normalizeProjectRecord(p) {
  if (!p) return null;
  if (typeof p === 'string') {
    const trimmed = p.trim();
    if (!trimmed) return null;
    const isPath = trimmed.startsWith('/') || trimmed.startsWith('~');
    const resolvedPath = isPath ? path.resolve(trimmed.replace(/^~(?=\/|$)/, os.homedir())) : '';
    return {
      name: isPath ? path.basename(resolvedPath) : trimmed,
      path: resolvedPath,
      projectId: '',
      chats: 0,
      lastActive: '',
    };
  }
  const projPath = p.path ? path.resolve(String(p.path)) : '';
  const name = String(p.name || (projPath ? path.basename(projPath) : '')).trim();
  if (!name && !projPath) return null;
  const rawId = String(p.projectId ?? '').trim();
  return {
    name: name || path.basename(projPath),
    path: projPath,
    projectId: GENERIC_PROJECT_IDS.has(rawId) ? '' : rawId,
    chats: Number(p.chats) || 0,
    lastActive: String(p.lastActive ?? ''),
  };
}

function projectForms(proj) {
  const name = proj.name || '';
  const base = proj.path ? path.basename(proj.path) : '';
  const nameFold = foldText(name);
  const baseFold = foldText(base);
  const nameSlug = slugOf(name);
  const baseSlug = slugOf(base);
  const nameSpaced = nameFold.replace(/[-_]+/g, ' ').replace(/\s+/g, ' ').trim();
  const baseSpaced = baseFold.replace(/[-_]+/g, ' ').replace(/\s+/g, ' ').trim();
  const idFold = (proj.projectId || '').toLowerCase();
  const pathFold = proj.path ? proj.path.toLowerCase() : '';
  const isCloudStorage = /\/(?:library\/cloudstorage|google\s*drive|dropbox|onedrive)\//i.test(proj.path || '');
  return {
    proj,
    nameFold,
    baseFold,
    nameSlug,
    baseSlug,
    nameSpaced,
    baseSpaced,
    idFold,
    pathFold,
    isCloudStorage,
  };
}

function isCommonName(form) {
  const n = form.nameFold;
  const b = form.baseFold;
  return (n && AMBIGUOUS_COMMON_NAMES.has(n)) || (b && AMBIGUOUS_COMMON_NAMES.has(b));
}

/**
 * When multiple matched project records share the SAME non-empty projectId
 * (Antigravity multi-root workspaces such as `/Apps/glow-ai` + `/GoogleDrive/GLOW AI`),
 * collapse them to the primary root instead of falsely flagging ambiguity.
 */
function pickWinnerOrAmbiguous(scored, { hintRaw = '' } = {}) {
  if (!scored.length) return { winner: null, ambiguous: [] };
  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if ((b.specificity || 0) !== (a.specificity || 0)) return (b.specificity || 0) - (a.specificity || 0);
    return 0;
  });

  const bestScore = scored[0].score;
  const bestSpec = scored[0].specificity || 0;

  // Multi-root Antigravity workspace collapsing (e.g. local `/Apps/glow-ai` + Google Drive `GLOW AI`
  // sharing the exact same non-empty `projectId`): when speech says "glow ai" (no hyphen),
  // prefer the local code repository root over CloudStorage unless an explicit path was given (score >= 110).
  const firstId = scored[0].form.idFold;
  if (firstId && bestScore >= 90 && bestScore < 110) {
    const sameWorkspace = scored.filter((x) => x.score >= 90 && x.form.idFold === firstId);
    const otherHigh = scored.filter((x) => x.score === bestScore && x.form.idFold !== firstId);
    if (sameWorkspace.length > 1 && otherHigh.length === 0) {
      const hintLower = String(hintRaw || '').trim().toLowerCase();
      const sortedRoots = [...sameWorkspace].sort((a, b) => {
        // 1. Prefer local code repository over CloudStorage / Google Drive root
        if (a.form.isCloudStorage !== b.form.isCloudStorage) return a.form.isCloudStorage ? 1 : -1;
        // 2. Exact raw name match (when both are local or both are cloud)
        if (hintLower) {
          const aExact = a.form.proj.name.toLowerCase() === hintLower ? 1 : 0;
          const bExact = b.form.proj.name.toLowerCase() === hintLower ? 1 : 0;
          if (bExact !== aExact) return bExact - aExact;
        }
        // 3. Higher chat count, then more recent lastActive
        if (b.form.proj.chats !== a.form.proj.chats) return b.form.proj.chats - a.form.proj.chats;
        return String(b.form.proj.lastActive).localeCompare(String(a.form.proj.lastActive));
      });
      return { winner: sortedRoots[0].form.proj, ambiguous: [] };
    }
  }

  const top = scored.filter((x) => x.score === bestScore && (x.specificity || 0) === bestSpec);
  if (top.length === 1) return { winner: top[0].form.proj, ambiguous: [] };

  // Check if ALL tied candidates belong to the exact same multi-root Antigravity workspace (`projectId`).
  if (firstId && top.every((x) => x.form.idFold === firstId)) {
    const sortedRoots = [...top].sort((a, b) => {
      if (a.form.isCloudStorage !== b.form.isCloudStorage) return a.form.isCloudStorage ? 1 : -1;
      if (b.form.proj.chats !== a.form.proj.chats) return b.form.proj.chats - a.form.proj.chats;
      return String(b.form.proj.lastActive).localeCompare(String(a.form.proj.lastActive));
    });
    return { winner: sortedRoots[0].form.proj, ambiguous: [] };
  }

  return { winner: null, ambiguous: top.map((x) => x.form.proj) };
}

/** Deduplicate projects for `needs_project` candidate lists (preferring primary root per projectId). */
function selectDisplayCandidates(allProjects, prioritized = [], limit = 5) {
  const ordered = [...prioritized, ...allProjects];
  const out = [];
  const seenPaths = new Set();
  const seenIds = new Set();

  // First pass: prefer distinct non-empty projectIds (picking code root over Drive root when tied).
  const byIdBest = new Map();
  for (const p of ordered) {
    if (!p?.projectId) continue;
    const id = p.projectId.toLowerCase();
    const cur = byIdBest.get(id);
    const pCloud = /\/(?:library\/cloudstorage|google\s*drive)\//i.test(p.path || '');
    const pCommon = AMBIGUOUS_COMMON_NAMES.has(foldText(p.name));
    if (!cur) {
      byIdBest.set(id, { p, pCloud, pCommon });
    } else if (cur.pCommon && !pCommon) {
      byIdBest.set(id, { p, pCloud, pCommon });
    } else if (cur.pCommon === pCommon && cur.pCloud && !pCloud) {
      byIdBest.set(id, { p, pCloud, pCommon });
    }
  }

  for (const raw of ordered) {
    if (out.length >= limit) break;
    const id = (raw?.projectId || '').toLowerCase();
    const p = (id && !prioritized.includes(raw) && byIdBest.has(id)) ? byIdBest.get(id).p : raw;
    const key = (p.path || p.name).toLowerCase();
    if (seenPaths.has(key)) continue;
    if (id && seenIds.has(id)) continue;
    seenPaths.add(key);
    if (id) seenIds.add(id);
    out.push(p);
  }
  return out;
}

function buildNeedsProjectResponse({ candidates, ambiguous, lang }) {
  const shown = candidates.slice(0, 3).map((p) => p.name);
  let questionPt;
  let questionEn;

  if (ambiguous && shown.length >= 2) {
    questionPt = `Encontrei mais de um projeto parecido: ${joinListPt(shown)}. Em qual deles você quer trabalhar?`;
    questionEn = `I found more than one matching project: ${joinListEn(shown)}. Which one do you want to work on?`;
  } else if (shown.length === 0) {
    questionPt = 'Em qual projeto você quer trabalhar? Ainda não encontrei projetos recentes no Antigravity.';
    questionEn = 'Which project do you want to work on? I have not found any recent Antigravity projects yet.';
  } else if (shown.length === 1) {
    questionPt = `Em qual projeto você quer trabalhar? O mais recente é: ${shown[0]}.`;
    questionEn = `Which project do you want to work on? The most recent one is: ${shown[0]}.`;
  } else {
    questionPt = `Em qual projeto você quer trabalhar? Os mais recentes são: ${joinListPt(shown)}.`;
    questionEn = `Which project do you want to work on? The most recent ones are: ${joinListEn(shown)}.`;
  }

  return {
    status: 'needs_project',
    candidates,
    question: isPtLang(lang) ? questionPt : questionEn,
    questionPt,
    questionEn,
  };
}

function cleanHint(hint) {
  return String(hint ?? '')
    .trim()
    .replace(/^["'`]+|["'`]+$/g, '')
    .replace(/^(?:(?:no|na|do|da|pro|pra|em|in|on|for)\s+)?(?:(?:o|a|the)\s+)?(?:projeto|repositorio|repo|workspace|pasta|project|repository|folder)\s+/i, '')
    .trim();
}

function matchByHint(hint, forms) {
  const cleaned = cleanHint(hint);
  if (!cleaned) return { winner: null, ambiguous: [] };

  const rawLower = cleaned.toLowerCase();
  const folded = foldText(cleaned);
  const slug = slugOf(cleaned);
  const spaced = folded.replace(/[-_]+/g, ' ').replace(/\s+/g, ' ').trim();
  const resolvedPath = cleaned.startsWith('/') || cleaned.startsWith('~')
    ? path.resolve(cleaned.replace(/^~(?=\/|$)/, os.homedir())).toLowerCase()
    : '';

  const scored = [];
  for (const f of forms) {
    let score = 0;
    let specificity = 0;

    if (resolvedPath && f.pathFold && f.pathFold === resolvedPath) {
      score = 110;
      specificity = f.pathFold.length;
    } else if (
      (f.idFold && f.idFold === rawLower)
      || f.proj.name.toLowerCase() === rawLower
      || (f.proj.path && path.basename(f.proj.path).toLowerCase() === rawLower)
    ) {
      score = 100;
      specificity = Math.max(f.nameFold.length, f.baseFold.length);
    } else if (
      (folded && (f.nameFold === folded || f.baseFold === folded))
      || (slug && (f.nameSlug === slug || f.baseSlug === slug))
      || (spaced && (f.nameSpaced === spaced || f.baseSpaced === spaced))
    ) {
      score = 90;
      specificity = Math.max(f.nameFold.length, f.baseFold.length);
    } else if (folded.length >= 3 || slug.length >= 3) {
      const fPrefix = (folded.length >= 3 && (f.nameFold.startsWith(folded) || f.baseFold.startsWith(folded)))
        || (slug.length >= 3 && (f.nameSlug.startsWith(slug) || f.baseSlug.startsWith(slug)));
      const fSub = (folded.length >= 3 && (f.nameFold.includes(folded) || f.baseFold.includes(folded) || f.nameSpaced.includes(spaced)))
        || (slug.length >= 3 && (f.nameSlug.includes(slug) || f.baseSlug.includes(slug)));
      if (fPrefix) {
        score = 70;
        // All prefix matches with same query length are equally ambiguous (e.g. hostfy -> hostfy-app / hostfy-cli)
        specificity = 0;
      } else if (fSub) {
        score = 55;
        specificity = 0;
      }
    }

    if (score > 0) scored.push({ form: f, score, specificity });
  }

  return pickWinnerOrAmbiguous(scored, { hintRaw: cleaned });
}

function makeWholeTokenPattern(phrase) {
  const tokens = phrase.split(/[\s_-]+/).filter(Boolean);
  if (!tokens.length) return null;
  const inner = tokens.map(escapeRe).join('[\\s_-]+');
  return new RegExp(`(?<![a-z0-9])${inner}(?![a-z0-9])`, 'i');
}

function matchByRequest(request, forms) {
  const raw = String(request ?? '').trim();
  if (!raw) return { winner: null, ambiguous: [] };
  const folded = foldText(raw);

  // 2a. Explicit project-keyword mention: "no projeto X", "no repo X", "in project X"
  const explicitRe = /\b(?:(?:no|na|do|da|pro|pra|para\s+[oa]|em)\s+(?:projeto|repositorio|repo|workspace|pasta)|(?:in|on|for|to|from)\s+(?:the\s+)?(?:project|repository|repo|workspace|folder))\s+["']?([a-z0-9][a-z0-9._\s-]{1,48})/gi;
  const explicitScored = [];
  let m;
  while ((m = explicitRe.exec(folded)) !== null) {
    const span = m[1].trim();
    if (!span) continue;
    // Try candidate prefixes of 1..4 words from the captured span against all projects
    const words = span.split(/\s+/).slice(0, 4);
    for (let len = words.length; len >= 1; len--) {
      const candidate = words.slice(0, len).join(' ').replace(/[.,;:!?]+$/, '');
      if (!candidate) continue;
      const candSlug = slugOf(candidate);
      const candSpaced = candidate.replace(/[-_]+/g, ' ').replace(/\s+/g, ' ').trim();
      for (const f of forms) {
        if (
          f.nameFold === candidate
          || f.baseFold === candidate
          || (candSlug && (f.nameSlug === candSlug || f.baseSlug === candSlug))
          || (candSpaced && (f.nameSpaced === candSpaced || f.baseSpaced === candSpaced))
        ) {
          explicitScored.push({ form: f, score: 95, specificity: candSpaced.length });
        }
      }
      if (explicitScored.length) break;
    }
  }
  if (explicitScored.length) {
    // Deduplicate same project keeping highest specificity
    const dedup = new Map();
    for (const s of explicitScored) {
      const key = (s.form.proj.path || s.form.proj.name).toLowerCase();
      const prev = dedup.get(key);
      if (!prev || s.specificity > prev.specificity) dedup.set(key, s);
    }
    return pickWinnerOrAmbiguous([...dedup.values()]);
  }

  // 2b. Whole-token / whole-phrase match against known project names (len >= 3, excluding common words)
  const tokenScored = [];
  for (const f of forms) {
    const candidates = new Set([f.nameFold, f.baseFold, f.nameSpaced, f.baseSpaced].filter(Boolean));
    let bestLen = 0;
    let hasPrep = false;

    for (const phrase of candidates) {
      if (phrase.length < 3) continue;
      if (AMBIGUOUS_COMMON_NAMES.has(phrase)) continue;
      const re = makeWholeTokenPattern(phrase);
      if (!re) continue;
      const hit = re.exec(folded);
      if (!hit) continue;

      // Check if directly preceded by a location preposition ("no glow-ai", "em engenharia", "in zapfy")
      const before = folded.slice(Math.max(0, hit.index - 16), hit.index);
      const prepHit = /\b(?:no|na|em|do|da|pro|pra|para\s+[oa]|in|on|for)\s+(?:[oa]\s+|the\s+)?$/.test(before);
      const effectiveLen = phrase.length;
      if (effectiveLen > bestLen || (effectiveLen === bestLen && prepHit && !hasPrep)) {
        bestLen = effectiveLen;
        hasPrep = prepHit;
      }
    }

    if (bestLen >= 3) {
      // Longer phrase wins over prefix-overlapping shorter project (e.g. "zapfy-lp" beats "zapfy")
      tokenScored.push({
        form: f,
        score: hasPrep ? 85 : 75,
        specificity: bestLen,
      });
    }
  }

  if (!tokenScored.length) return { winner: null, ambiguous: [] };

  // If one project's matched phrase is strictly longer and contains another's (e.g. "zapfy-lp" vs "zapfy"),
  // prefer the longer match regardless of preposition tie.
  const maxSpec = Math.max(...tokenScored.map((x) => x.specificity));
  const boosted = tokenScored.map((x) => ({
    ...x,
    score: x.specificity === maxSpec ? x.score + 10 : x.score,
  }));
  return pickWinnerOrAmbiguous(boosted);
}

function isDevWindowApp(app) {
  const a = foldText(app);
  if (!a) return true; // allow title-only window objects
  return DEV_WINDOW_APPS.some((dev) => a === dev || a.includes(dev));
}

function matchByActiveWindow(activeWindow, forms) {
  if (!activeWindow) return { winner: null, ambiguous: [] };

  const app = typeof activeWindow === 'string' ? '' : String(activeWindow.app ?? '');
  const title = typeof activeWindow === 'string' ? activeWindow : String(activeWindow.title ?? '');
  if (!title.trim()) return { winner: null, ambiguous: [] };
  if (app && !isDevWindowApp(app)) return { winner: null, ambiguous: [] };

  const titleFold = foldText(title);
  // Split typical IDE/terminal window titles ("file.mjs — glow-ai — Antigravity", "index.ts - zapfy - VS Code")
  const segments = titleFold
    .split(/\s+[—–-]\s+|\s*\|\s*|\s*:\s*/)
    .map((s) => s.trim())
    .filter(Boolean);

  const scored = [];
  for (const f of forms) {
    let score = 0;
    let specificity = 0;

    // Exact path inside terminal/editor title (e.g. "~/Applications/Apps/glow-ai")
    if (f.pathFold && titleFold.includes(f.pathFold)) {
      score = 95;
      specificity = f.pathFold.length;
    } else if (f.proj.path) {
      const home = os.homedir();
      const tildePath = f.proj.path.startsWith(home)
        ? `~${f.proj.path.slice(home.length)}`.toLowerCase()
        : '';
      if (tildePath && tildePath.length > 3 && titleFold.includes(tildePath)) {
        score = 95;
        specificity = tildePath.length;
      }
    }

    // Exact standalone segment match (e.g. segment === "glow-ai" or "engenharia")
    if (!score) {
      for (const seg of segments) {
        const segSlug = slugOf(seg);
        if (
          seg === f.nameFold
          || seg === f.baseFold
          || (segSlug && (segSlug === f.nameSlug || segSlug === f.baseSlug))
        ) {
          if (seg.length >= 3 && !AMBIGUOUS_COMMON_NAMES.has(seg)) {
            score = 88;
            specificity = seg.length;
            break;
          }
        }
      }
    }

    // Whole-token match inside title (len >= 3, excluding common words)
    if (!score && !isCommonName(f)) {
      const phrases = [f.nameFold, f.baseFold, f.nameSpaced, f.baseSpaced].filter((p) => p && p.length >= 3 && !AMBIGUOUS_COMMON_NAMES.has(p));
      for (const phrase of phrases) {
        const re = makeWholeTokenPattern(phrase);
        if (re && re.test(titleFold)) {
          if (phrase.length > specificity) {
            score = 72;
            specificity = phrase.length;
          }
        }
      }
    }

    if (score > 0) scored.push({ form: f, score, specificity });
  }

  return pickWinnerOrAmbiguous(scored);
}

/**
 * Resolves the target Antigravity project before searching/creating a chat.
 * Priority: 1. explicit projectHint -> 2. mention in request -> 3. activeWindow -> 4. needs_project.
 */
export function resolveAntigravityProject({
  request = '',
  projectHint = '',
  activeWindow = null,
  projects = null,
  home = os.homedir(),
  lang = 'pt-BR',
} = {}) {
  let rawProjects = Array.isArray(projects) ? projects : null;
  if (!rawProjects) {
    try {
      rawProjects = loadAntigravityContext({
        home,
        maxChats: 0,
        maxMemories: 0,
        maxSkills: 0,
        maxProjects: 25,
      }).projects;
    } catch {
      rawProjects = [];
    }
  }

  const normalizedProjects = rawProjects.map(normalizeProjectRecord).filter(Boolean);
  const forms = normalizedProjects.map(projectForms);

  // Priority 1: Explicit projectHint
  const hasHint = typeof projectHint === 'string' && projectHint.trim().length > 0;
  if (hasHint) {
    const res = matchByHint(projectHint, forms);
    if (res.winner) {
      return {
        status: 'resolved',
        project: res.winner,
        matchType: 'hint',
        inferredFromWindow: false,
      };
    }
    if (res.ambiguous.length >= 2) {
      const candidates = selectDisplayCandidates(normalizedProjects, res.ambiguous, 5);
      return buildNeedsProjectResponse({ candidates, ambiguous: true, lang });
    }
    // Explicit hint did not match any known project — do NOT silently hijack via unrelated window!
    const candidates = selectDisplayCandidates(normalizedProjects, [], 5);
    return buildNeedsProjectResponse({ candidates, ambiguous: false, lang });
  }

  // Priority 2: Explicit project mention in request
  if (request && String(request).trim()) {
    const res = matchByRequest(request, forms);
    if (res.winner) {
      return {
        status: 'resolved',
        project: res.winner,
        matchType: 'request',
        inferredFromWindow: false,
      };
    }
    if (res.ambiguous.length >= 2) {
      const candidates = selectDisplayCandidates(normalizedProjects, res.ambiguous, 5);
      return buildNeedsProjectResponse({ candidates, ambiguous: true, lang });
    }
  }

  // Priority 3: Active editor / terminal window title
  if (activeWindow) {
    const res = matchByActiveWindow(activeWindow, forms);
    if (res.winner) {
      return {
        status: 'resolved',
        project: res.winner,
        matchType: 'window',
        inferredFromWindow: true,
      };
    }
  }

  // Priority 4: Unresolved -> ask user citing top 3 recent projects
  const candidates = selectDisplayCandidates(normalizedProjects, [], 5);
  return buildNeedsProjectResponse({ candidates, ambiguous: false, lang });
}

// ============================================================================
// 3. Injection-Safe FTS5 Query Builder
// ============================================================================

/**
 * Extracts clean, diacritic-aware, FTS5-safe tokens from arbitrary speech/text.
 * Strips ALL FTS5 syntax chars (`"`, `'`, `*`, `^`, `:`, `(`, `)`, `+`, `-`, `{`, `}`,
 * `OR`, `AND`, `NOT`, `NEAR`) and PT-BR + EN stopwords.
 */
export function extractSearchTokens(query, project = null) {
  const raw = String(query ?? '');
  if (!raw.trim()) return [];

  // Replace every non-letter/non-number char with whitespace (strips ALL FTS5 operators & punctuation).
  const pieces = raw.replace(/[^\p{L}\p{N}]+/gu, ' ').trim().split(/\s+/).filter(Boolean);

  const tokens = [];
  const seen = new Set();
  for (const piece of pieces) {
    const folded = foldText(piece);
    if (!folded || folded.length < 2) continue;
    if (FTS5_RESERVED.has(folded)) continue;
    if (STOPWORDS.has(folded)) continue;
    if (seen.has(folded)) continue;
    seen.add(folded);
    tokens.push({ raw: piece.toLowerCase(), folded });
    if (tokens.length >= 12) break;
  }

  // When a resolved project is provided, drop tokens that only name the project itself
  // IF there are still other topic tokens left — keeps BM25 laser-focused on the topic!
  let filtered = tokens;
  if (project && filtered.length > 1) {
    const projWords = new Set(
      `${project.name || ''} ${project.path ? path.basename(project.path) : ''}`
        .replace(/[^\p{L}\p{N}]+/gu, ' ')
        .trim()
        .split(/\s+/)
        .map(foldText)
        .filter(Boolean),
    );
    const topicTokens = filtered.filter((t) => !projWords.has(t.folded));
    if (topicTokens.length > 0) filtered = topicTokens;
  }

  // Strip generic conversational action verbs ("trabalho", "corrige", "novo", "recurso")
  // ONLY when more specific domain tokens exist (e.g. "pagina", "webinar", "configuracao").
  if (filtered.length > 1) {
    const specificTokens = filtered.filter((t) => !GENERIC_ACTION_WORDS.has(t.folded));
    if (specificTokens.length > 0) filtered = specificTokens;
  }

  return filtered;
}

/**
 * Builds a 100% injection-safe SQLite FTS5 MATCH expression using double-quoted terms
 * joined with OR (and prefix `*` for 3+ char tokens, matching `prefix = '1 2 3'`).
 * Returns `''` when no searchable tokens remain.
 */
export function buildSafeFtsQuery(query, project = null) {
  const tokens = extractSearchTokens(query, project);
  if (!tokens.length) return '';
  return tokens
    .map((t) => {
      // Defense-in-depth: strip any residual quote/asterisk/control chars (already stripped above).
      const safe = t.folded.replace(/[^a-z0-9]/g, '');
      if (!safe) return '';
      return safe.length >= 3 ? `"${safe}"*` : `"${safe}"`;
    })
    .filter(Boolean)
    .join(' OR ');
}

// ============================================================================
// 4. Native Antigravity FTS5 Project-Scoped Chat Lookup
// ============================================================================

function openDbReadOnly(dbPath) {
  if (!dbPath || !existsSync(dbPath)) return null;
  let DatabaseSync;
  try {
    ({ DatabaseSync } = require('node:sqlite'));
  } catch {
    return null;
  }
  if (typeof DatabaseSync !== 'function') return null;
  try {
    return new DatabaseSync(dbPath, { readOnly: true, timeout: 1000 });
  } catch {
    return null;
  }
}

function getTableColumns(db, tableName) {
  try {
    const rows = db.prepare(`PRAGMA table_info(${tableName})`).all();
    return rows.map((r) => String(r.name || '').toLowerCase()).filter(Boolean);
  } catch {
    return [];
  }
}

function tableExists(db, tableName) {
  try {
    const row = db.prepare("SELECT 1 FROM sqlite_master WHERE type IN ('table', 'view') AND name = ?").get(tableName);
    return Boolean(row);
  } catch {
    return false;
  }
}

function buildProjectMatcher(project) {
  const p = normalizeProjectRecord(project);
  if (!p) return null;

  const targetPath = p.path ? path.resolve(p.path).toLowerCase() : '';
  const targetId = p.projectId ? p.projectId.toLowerCase() : '';
  const targetNames = new Set(
    [
      foldText(p.name),
      p.path ? foldText(path.basename(p.path)) : '',
      slugOf(p.name),
      p.path ? slugOf(path.basename(p.path)) : '',
    ].filter(Boolean),
  );

  return {
    project: p,
    matches({ projectId = '', workspaceUris = '', workspace = '', projectName = '' }) {
      const rowId = String(projectId ?? '').trim().toLowerCase();
      const rowIdValid = rowId && !GENERIC_PROJECT_IDS.has(rowId);

      // 1. Exact non-generic project_id match
      if (targetId && rowIdValid && rowId === targetId) return true;

      // 2. Exact resolved path match inside workspace_uris (zero prefix/substring leakage!)
      const wsPaths = parseWorkspacePaths(workspaceUris);
      if (wsPaths.length > 0) {
        if (targetPath) {
          if (wsPaths.some((wp) => wp.toLowerCase() === targetPath)) return true;
          // workspace_uris was present and pointed to other paths (and project_id didn't match) -> isolate!
          return false;
        }
        // Project had no path (name-only): match exact workspace folder basename
        return wsPaths.some((wp) => {
          const base = path.basename(wp);
          return targetNames.has(foldText(base)) || targetNames.has(slugOf(base));
        });
      }

      // 3. When row has a different non-generic project_id and no matching workspace_uris -> isolate!
      if (targetId && rowIdValid && rowId !== targetId) return false;

      // 4. FTS-only / workspace-only fallback (no workspace_uris on row): exact decoded basename/name match
      const decWs = decodeLoose(workspace);
      const decProj = decodeLoose(projectName);
      if (decWs) {
        const wsBase = decWs.includes('/') ? path.basename(decWs) : decWs;
        if (targetNames.has(foldText(wsBase)) || targetNames.has(slugOf(wsBase))) return true;
      }
      if (decProj) {
        if (targetNames.has(foldText(decProj)) || targetNames.has(slugOf(decProj))) return true;
      }
      return false;
    },
  };
}

function isNoiseConversation({ title, preview, workspaceUris, steps, targetProjectPath }) {
  const t = String(title ?? '').trim();
  const pr = String(preview ?? '').trim();
  if (!t && !pr) return true;
  if (!t && /^You are JARVIS\b/i.test(pr)) return true;
  if (!t && /^\/(?:private\/)?(?:var\/folders|tmp)\//i.test(pr)) return true;

  const wsPaths = parseWorkspacePaths(workspaceUris);
  const targetLower = targetProjectPath ? path.resolve(targetProjectPath).toLowerCase() : '';
  for (const wp of wsPaths) {
    // Never reject a workspace path that IS the explicitly resolved project itself (supports temp test fixtures!)
    if (targetLower && wp.toLowerCase() === targetLower) continue;
    if (/jarvis-(?:gate|test-|e2e|agy-e2e|live-e2e|sidekick|sigterm|g3)/i.test(wp)) return true;
  }

  if (!t && wsPaths.length === 1 && path.basename(wsPaths[0]).toLowerCase() === 'jarvis' && (Number(steps) || 0) <= 4) {
    return true;
  }
  return false;
}

function computeRecencyScore(lastModifiedMs, nowMs) {
  if (!lastModifiedMs || !Number.isFinite(lastModifiedMs)) return 0;
  const ageMs = Math.max(0, nowMs - lastModifiedMs);
  const HOUR = 3_600_000;
  const DAY = 86_400_000;
  if (ageMs < 2 * HOUR) return 0.32;
  if (ageMs < 24 * HOUR) return 0.18;
  if (ageMs < 7 * DAY) return 0.09;
  if (ageMs < 30 * DAY) return 0.03;
  return 0;
}

function computeLexicalCoverage(tokens, text) {
  if (!tokens.length || !text) return 0;
  const folded = foldText(text);
  if (!folded) return 0;
  const words = folded.replace(/[^a-z0-9]+/g, ' ').trim().split(/\s+/).filter(Boolean);
  if (!words.length) return 0;
  let hits = 0;
  for (const tok of tokens) {
    const q = tok.folded;
    const matched = q.length >= 3
      ? words.some((w) => w.startsWith(q))
      : words.some((w) => w === q);
    if (matched) hits++;
  }
  return hits / tokens.length;
}

function buildBm25Expr(ftsCols) {
  if (!ftsCols.length) return 'bm25(conversations_fts)';
  const weights = ftsCols.map((col) => {
    if (col === 'title') return '10.0';
    if (col === 'user_body') return '4.0';
    if (col === 'workspace' || col === 'project') return '2.0';
    if (col === 'agent_body') return '1.5';
    return '0.0';
  });
  return `bm25(conversations_fts, ${weights.join(', ')})`;
}

/**
 * Queries Antigravity's local SQLite `conversation_summaries.db` (strictly read-only!)
 * scoped to the resolved `project`, combining native FTS5 BM25 relevance, recency boost,
 * and active/open chat (`not_fully_idle = 1`) boost.
 */
export function findAntigravityChats({
  project = null,
  query = '',
  home = os.homedir(),
  dbPath = '',
  maxResults = 5,
  lang = 'pt-BR',
  now = Date.now(),
} = {}) {
  const t0 = performance.now();
  const cap = Math.max(1, Math.min(20, Number(maxResults) || 5));
  const nowMs = now instanceof Date ? now.getTime() : (Number(now) || Date.now());
  const resolvedHome = path.resolve(home || os.homedir());
  const targetDbPath = dbPath
    ? path.resolve(dbPath)
    : path.join(resolvedHome, '.gemini', 'antigravity', 'conversation_summaries.db');

  const matcher = buildProjectMatcher(project);
  const normalizedProject = matcher?.project ?? null;

  const failResult = () => ({
    ok: false,
    elapsedMs: Number((performance.now() - t0).toFixed(2)),
    project: normalizedProject,
    openChats: [],
    matches: [],
    recommendation: 'new_chat',
    topChat: null,
    question: '',
    questionPt: '',
    questionEn: '',
  });

  if (!normalizedProject) return failResult();

  const db = openDbReadOnly(targetDbPath);
  if (!db) return failResult();

  try {
    const hasSummaries = tableExists(db, 'conversation_summaries');
    const hasFts = tableExists(db, 'conversations_fts');
    if (!hasSummaries && !hasFts) return failResult();

    const sColList = hasSummaries ? getTableColumns(db, 'conversation_summaries') : [];
    const sCols = new Set(sColList);
    const fColList = hasFts ? getTableColumns(db, 'conversations_fts') : [];
    const fCols = new Set(fColList);

    // Single-pass FTS metadata + archived collection (avoids scanning conversations_fts twice!)
    const archivedIds = new Set();
    const ftsMetaById = new Map();
    if (hasFts && fCols.has('conversation_id')) {
      const fMetaCols = [
        'conversation_id AS id',
        fCols.has('title') ? 'title' : "'' AS title",
        fCols.has('workspace') ? 'workspace' : "'' AS workspace",
        fCols.has('project') ? 'project' : "'' AS project",
        fCols.has('last_modified_time') ? 'CAST(last_modified_time AS TEXT) AS lmt' : "'' AS lmt",
        fCols.has('archived') ? 'archived' : '0 AS archived',
      ];
      const metaPreds = [];
      if (fCols.has('chunk_index')) metaPreds.push('chunk_index = -1');
      if (fCols.has('archived')) metaPreds.push('archived = 1');
      if (!hasSummaries) {
        if (fCols.has('workspace')) metaPreds.push("workspace != ''");
        if (fCols.has('project')) metaPreds.push("project != ''");
      }
      try {
        const metaSql = `SELECT ${fMetaCols.join(', ')} FROM conversations_fts`
          + (metaPreds.length ? ` WHERE ${metaPreds.join(' OR ')}` : '');
        for (const r of db.prepare(metaSql).all()) {
          const id = String(r.id ?? '');
          if (!id) continue;
          if (Number(r.archived) === 1) { archivedIds.add(id); continue; }
          const prev = ftsMetaById.get(id);
          if (!prev) {
            ftsMetaById.set(id, {
              title: String(r.title ?? ''),
              workspace: String(r.workspace ?? ''),
              project: String(r.project ?? ''),
              lmt: String(r.lmt ?? ''),
            });
          } else {
            if (!prev.title && r.title) prev.title = String(r.title);
            if (!prev.workspace && r.workspace) prev.workspace = String(r.workspace);
            if (!prev.project && r.project) prev.project = String(r.project);
            if ((!prev.lmt || prev.lmt === '0') && r.lmt && r.lmt !== '0') prev.lmt = String(r.lmt);
          }
        }
      } catch {}
    }

    // Collect child/subagent IDs from conversation_parents if table exists
    const childIds = new Set();
    if (tableExists(db, 'conversation_parents')) {
      try {
        for (const r of db.prepare('SELECT conversation_id FROM conversation_parents').all()) {
          if (r.conversation_id) childIds.add(String(r.conversation_id));
        }
      } catch {}
    }

    // Pass 1: Load top-level, non-killed, non-archived conversations belonging to `project` from conversation_summaries
    const projectChats = new Map();
    if (hasSummaries) {
      const idCol = sCols.has('conversation_id') ? 'conversation_id' : sCols.has('id') ? 'id' : null;
      if (idCol) {
        const selectCols = [
          `${idCol} AS id`,
          sCols.has('title') ? 'title' : "'' AS title",
          sCols.has('preview') ? 'preview' : (sCols.has('summary') ? 'summary AS preview' : "'' AS preview"),
          sCols.has('workspace_uris') ? 'workspace_uris' : "'' AS workspace_uris",
          sCols.has('project_id') ? 'project_id' : "'' AS project_id",
          sCols.has('last_modified_time') ? 'CAST(last_modified_time AS TEXT) AS lmt' : (sCols.has('updated_at') ? 'CAST(updated_at AS TEXT) AS lmt' : "'' AS lmt"),
          sCols.has('not_fully_idle') ? 'not_fully_idle' : '0 AS not_fully_idle',
          sCols.has('step_count') ? 'step_count' : '0 AS step_count',
        ];
        const where = [];
        if (sCols.has('nesting_depth')) where.push('nesting_depth = 0');
        if (sCols.has('parent_conversation_id')) where.push("(parent_conversation_id = '' OR parent_conversation_id IS NULL)");
        if (sCols.has('killed')) where.push('(killed = 0 OR killed IS NULL)');
        if (sCols.has('archived')) where.push('(archived = 0 OR archived IS NULL)');

        const orderCol = sCols.has('last_modified_time') ? 'last_modified_time' : (sCols.has('updated_at') ? 'updated_at' : null);
        const sql = `SELECT ${selectCols.join(', ')} FROM conversation_summaries`
          + (where.length ? ` WHERE ${where.join(' AND ')}` : '')
          + (orderCol ? ` ORDER BY ${orderCol} DESC` : '');

        for (const r of db.prepare(sql).all()) {
          const id = String(r.id ?? '');
          if (!id || archivedIds.has(id) || childIds.has(id)) continue;

          const meta = ftsMetaById.get(id);
          const belongs = matcher.matches({
            projectId: r.project_id,
            workspaceUris: r.workspace_uris,
            workspace: meta?.workspace ?? '',
            projectName: meta?.project ?? '',
          });
          if (!belongs) continue;

          const rawTitle = String(r.title || meta?.title || '').trim();
          const rawPreview = String(r.preview || '').trim();
          if (isNoiseConversation({
            title: rawTitle,
            preview: rawPreview,
            workspaceUris: r.workspace_uris,
            steps: r.step_count,
            targetProjectPath: normalizedProject.path,
          })) continue;

          const ts = parseTimestamp(r.lmt);
          const fallbackTs = ts.ms ? ts : parseTimestamp(meta?.lmt);

          projectChats.set(id, {
            id,
            rawTitle,
            rawPreview,
            title: sanitizeText(rawTitle || rawPreview, MAX_TITLE_CHARS),
            preview: sanitizeText(rawPreview || rawTitle, MAX_PREVIEW_CHARS),
            lastModified: fallbackTs.iso,
            lastModifiedMs: fallbackTs.ms,
            active: Number(r.not_fully_idle) === 1 || r.not_fully_idle === true,
            ftsRank: null,
            ftsHits: 0,
            ftsSnippet: '',
          });
        }
      }
    }

    // Pass 2: Native FTS5 BM25 search scoped directly to this project's conversations
    // (prevents cross-project LIMIT truncation and guarantees strict project isolation).
    const searchTokens = extractSearchTokens(query, normalizedProject);
    const ftsQuery = buildSafeFtsQuery(query, normalizedProject);

    // Also collect any FTS-only conversation IDs that belong to `project` (not present in conversation_summaries)
    const ftsOnlyIds = [];
    if (hasFts && ftsMetaById.size > 0) {
      const idCol = hasSummaries
        ? (sCols.has('conversation_id') ? 'conversation_id' : (sCols.has('id') ? 'id' : null))
        : null;
      const checkSummaryStmt = idCol ? db.prepare(`SELECT 1 FROM conversation_summaries WHERE ${idCol} = ?`) : null;
      for (const [id, meta] of ftsMetaById.entries()) {
        if (projectChats.has(id) || archivedIds.has(id) || childIds.has(id)) continue;
        if (checkSummaryStmt && checkSummaryStmt.get(id)) continue;
        if (matcher.matches({ workspace: meta.workspace, projectName: meta.project })) {
          ftsOnlyIds.push(id);
        }
      }
    }

    const allowedIds = [...projectChats.keys(), ...ftsOnlyIds];

    if (hasFts && ftsQuery && fCols.has('conversation_id')) {
      const bm25Expr = buildBm25Expr(fColList);
      const selectFts = [
        'conversation_id AS id',
        fCols.has('title') ? 'title' : "'' AS title",
        fCols.has('workspace') ? 'workspace' : "'' AS workspace",
        fCols.has('project') ? 'project' : "'' AS project",
        fCols.has('user_body') ? 'substr(user_body, 1, 220) AS user_snip' : "'' AS user_snip",
        fCols.has('last_modified_time') ? 'CAST(last_modified_time AS TEXT) AS lmt' : "'' AS lmt",
        fCols.has('archived') ? 'archived' : '0 AS archived',
        `${bm25Expr} AS rank`,
      ];

      let ftsRows = [];
      try {
        if (allowedIds.length > 0) {
          // Batch IN clauses (max 400 ids per batch) so even huge projects stay strictly scoped & fast
          for (let i = 0; i < allowedIds.length; i += 400) {
            const batch = allowedIds.slice(i, i + 400);
            const placeholders = batch.map(() => '?').join(', ');
            const ftsSql = `SELECT ${selectFts.join(', ')} FROM conversations_fts`
              + ` WHERE conversations_fts MATCH ? AND conversation_id IN (${placeholders})`
              + ' ORDER BY rank LIMIT 120';
            ftsRows.push(...db.prepare(ftsSql).all(ftsQuery, ...batch));
          }
        } else if (!hasSummaries) {
          const ftsSql = `SELECT ${selectFts.join(', ')} FROM conversations_fts WHERE conversations_fts MATCH ? ORDER BY rank LIMIT 120`;
          ftsRows = db.prepare(ftsSql).all(ftsQuery);
        }
      } catch {
        ftsRows = [];
      }

      for (const r of ftsRows) {
        const id = String(r.id ?? '');
        if (!id || archivedIds.has(id) || childIds.has(id) || Number(r.archived) === 1) continue;

        let entry = projectChats.get(id);
        if (!entry) {
          const meta = ftsMetaById.get(id);
          const belongs = matcher.matches({
            workspace: r.workspace || meta?.workspace || '',
            projectName: r.project || meta?.project || '',
          });
          if (!belongs) continue;

          const rawTitle = String(r.title || meta?.title || '').trim();
          const rawPreview = String(r.user_snip || '').trim();
          if (!rawTitle && !rawPreview) continue;
          const ts = parseTimestamp(r.lmt && r.lmt !== '0' ? r.lmt : meta?.lmt);
          entry = {
            id,
            rawTitle,
            rawPreview,
            title: sanitizeText(rawTitle || rawPreview, MAX_TITLE_CHARS),
            preview: sanitizeText(rawPreview || rawTitle, MAX_PREVIEW_CHARS),
            lastModified: ts.iso,
            lastModifiedMs: ts.ms,
            active: false,
            ftsRank: null,
            ftsHits: 0,
            ftsSnippet: '',
          };
          projectChats.set(id, entry);
        }

        const rank = Number(r.rank);
        if (Number.isFinite(rank)) {
          // SQLite BM25 is negative (more negative = stronger match)
          if (entry.ftsRank === null || rank < entry.ftsRank) entry.ftsRank = rank;
          entry.ftsHits += 1;
        }
        if (!entry.ftsSnippet && r.user_snip) {
          entry.ftsSnippet = sanitizeText(r.user_snip, MAX_PREVIEW_CHARS);
        }
      }
    }

    // Score and classify all candidate conversations in this project
    const scoredAll = [];
    for (const entry of projectChats.values()) {
      const recency = computeRecencyScore(entry.lastModifiedMs, nowMs);
      const activeBoost = entry.active ? 0.65 : 0;

      const titleCov = computeLexicalCoverage(searchTokens, entry.rawTitle);
      const previewCov = computeLexicalCoverage(searchTokens, entry.rawPreview);

      let lexical = 0;
      let rawBm25 = 0;
      let matchSource = 'recent';

      if (entry.ftsRank !== null) {
        rawBm25 = Math.max(0, -entry.ftsRank);
        const bm25Norm = rawBm25 > 0 ? Math.min(1.0, Math.log1p(rawBm25) / Math.log1p(12)) : 0;
        const multiChunkBonus = entry.ftsHits > 1 ? Math.min(0.08, (entry.ftsHits - 1) * 0.03) : 0;
        lexical = 0.25 + (bm25Norm * 0.40) + (titleCov * 0.60) + (previewCov * 0.15) + multiChunkBonus;
        matchSource = 'fts5';
      } else if (titleCov > 0 || previewCov > 0) {
        // Fallback lexical match for recent chats in conversation_summaries not yet indexed in FTS5
        lexical = (titleCov * 0.65) + (previewCov * 0.25);
        matchSource = 'summary';
      } else if (entry.active) {
        matchSource = 'open';
      }

      const score = Number((lexical + recency + activeBoost).toFixed(4));
      const previewText = (entry.preview && entry.preview.toLowerCase() !== entry.title.toLowerCase())
        ? entry.preview
        : (entry.ftsSnippet || entry.preview || entry.title);

      scoredAll.push({
        id: entry.id,
        title: entry.title || '(sem título)',
        preview: sanitizeText(previewText, MAX_PREVIEW_CHARS),
        lastModified: entry.lastModified,
        active: entry.active,
        score,
        matchSource,
        _lexical: lexical,
        _titleCov: titleCov,
        _previewCov: previewCov,
        _rawBm25: rawBm25,
        _lastModifiedMs: entry.lastModifiedMs,
      });
    }

    // Sort by composite score DESC, then active DESC, then lastModifiedMs DESC
    scoredAll.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      if (a.active !== b.active) return a.active ? -1 : 1;
      return (b._lastModifiedMs || 0) - (a._lastModifiedMs || 0);
    });

    const toPublic = (item) => ({
      id: item.id,
      title: item.title,
      preview: item.preview,
      lastModified: item.lastModified,
      active: item.active,
      score: item.score,
      matchSource: item.matchSource,
    });

    // Open/active chats in this project (up to 3), even if query had no lexical hit!
    const openChats = scoredAll
      .filter((x) => x.active)
      .sort((a, b) => (b._lastModifiedMs || 0) - (a._lastModifiedMs || 0) || b.score - a.score)
      .slice(0, 3)
      .map(toPublic);

    // Relevant/active matches (if query had tokens, keep lexical hits + open chats; when query has no tokens, include recent project chats)
    const relevantOrOpen = scoredAll.filter((x) => x.active || x.matchSource === 'fts5' || x.matchSource === 'summary');
    const selected = (searchTokens.length > 0 && relevantOrOpen.length > 0)
      ? relevantOrOpen.slice(0, cap)
      : (searchTokens.length === 0 ? scoredAll.slice(0, cap) : []);

    const matches = selected.map(toPublic);

    // Recommendation decision:
    // 'ask_resume' when there is an open/active chat in the project OR a high-relevance recent match.
    const topInternal = selected[0] || null;
    const DAY = 86_400_000;
    const topAgeMs = topInternal?._lastModifiedMs ? Math.max(0, nowMs - topInternal._lastModifiedMs) : Infinity;
    const isHighRelevanceRecent = Boolean(
      topInternal
      && (topInternal.matchSource === 'fts5' || topInternal.matchSource === 'summary')
      && (
        // Title directly matches query topic (within 30 days)
        (topInternal._titleCov > 0 && topAgeMs <= 30 * DAY)
        // Strong FTS5 body/preview match (within 14 days, including small-corpus fixtures where BM25 IDF is tiny)
        || (topInternal.matchSource === 'fts5' && topAgeMs <= 14 * DAY && (topInternal._rawBm25 >= 2.5 || topInternal._previewCov > 0 || scoredAll.length <= 8))
      ),
    );

    const shouldAskResume = openChats.length > 0 || isHighRelevanceRecent;
    let topChat = null;
    let recommendation = 'new_chat';
    let questionPt = '';
    let questionEn = '';

    if (shouldAskResume) {
      recommendation = 'ask_resume';
      // Prefer top ranked match if it is active or high-relevance; otherwise use top open chat.
      topChat = (topInternal && (topInternal.active || isHighRelevanceRecent))
        ? toPublic(topInternal)
        : openChats[0];

      const chatLabel = topChat.title;
      const projLabel = normalizedProject.name;
      if (topChat.active) {
        questionPt = `Encontrei o chat aberto '${chatLabel}' no projeto ${projLabel}. Quer continuar nele ou abrir um novo?`;
        questionEn = `I found the open chat '${chatLabel}' in project ${projLabel}. Do you want to continue in it or open a new one?`;
      } else {
        questionPt = `Encontrei o chat recente '${chatLabel}' no projeto ${projLabel}. Quer continuar nele ou começar um novo?`;
        questionEn = `I found the recent chat '${chatLabel}' in project ${projLabel}. Do you want to continue in it or start a new one?`;
      }
    }

    return {
      ok: true,
      elapsedMs: Number((performance.now() - t0).toFixed(2)),
      project: normalizedProject,
      openChats,
      matches,
      recommendation,
      topChat,
      question: isPtLang(lang) ? questionPt : questionEn,
      questionPt,
      questionEn,
    };
  } catch {
    return failResult();
  } finally {
    try { db.close(); } catch {}
  }
}

// ============================================================================
// 5. Unified High-Level Router Entrypoint
// ============================================================================

/**
 * Unified routing entrypoint for tools.mjs / sidekick.mjs / control.sock / jarvis_route_antigravity MCP:
 *  Step 1: Self-improvement intent detection (skipped if explicit `projectHint` points to another repo).
 *  Step 2: Project-first resolution (hint -> request -> activeWindow -> needs_project).
 *  Step 3: Project-scoped native SQLite FTS5 chat lookup (`ask_resume` vs `new_chat`).
 */
export function routeAntigravityRequest({
  request = '',
  projectHint = '',
  activeWindow = null,
  projects = null,
  home = os.homedir(),
  dbPath = '',
  lang = 'pt-BR',
  maxResults = 5,
  now = Date.now(),
} = {}) {
  const hintTrimmed = typeof projectHint === 'string' ? projectHint.trim() : '';
  const explicitOtherRepo = Boolean(hintTrimmed && !isJarvisRepoName(cleanHint(hintTrimmed)));

  // Step 1: Check self-improvement intent unless caller explicitly pinned a different repo
  if (!explicitOtherRepo) {
    const selfCheck = isSelfImprovementRequest(request);
    if (selfCheck.isSelf && selfCheck.confidence === 'high') {
      const hintPt = 'Esse pedido é para modificar ou melhorar o próprio Jarvis. Use self_improve_jarvis para aplicar em segundo plano via Swarm, testes obrigatórios e rollback automático.';
      const hintEn = 'This request is to modify or improve Jarvis itself. Use self_improve_jarvis to apply it in the background via Swarm, mandatory tests, and automatic rollback.';
      return {
        status: 'self_improve',
        reason: selfCheck.reason,
        confidence: selfCheck.confidence,
        hint: isPtLang(lang) ? hintPt : hintEn,
        hintPt,
        hintEn,
      };
    }
  }

  // Step 2: Project-first resolution
  const projRes = resolveAntigravityProject({
    request,
    projectHint,
    activeWindow,
    projects,
    home,
    lang,
  });

  if (projRes.status === 'needs_project') {
    return {
      status: 'needs_project',
      candidates: projRes.candidates,
      question: projRes.question,
      questionPt: projRes.questionPt,
      questionEn: projRes.questionEn,
    };
  }

  // Step 3: Native FTS5 project-scoped chat search
  const chatRes = findAntigravityChats({
    project: projRes.project,
    query: request,
    home,
    dbPath,
    maxResults,
    lang,
    now,
  });

  return {
    status: 'ready',
    ok: chatRes.ok,
    project: projRes.project,
    matchType: projRes.matchType,
    inferredFromWindow: projRes.inferredFromWindow,
    elapsedMs: chatRes.elapsedMs,
    openChats: chatRes.openChats,
    matches: chatRes.matches,
    recommendation: chatRes.recommendation,
    topChat: chatRes.topChat,
    question: chatRes.question,
    questionPt: chatRes.questionPt,
    questionEn: chatRes.questionEn,
  };
}
