// Local Antigravity interactive Gemini Live engine: drives the official `agy` CLI (`/voice live`) inside a real
// macOS/POSIX PTY via an inline zero-dependency Python 3 runner, giving Jarvis real, interruptible Gemini Live voice
// on the user's Google AI Ultra subscription with zero API keys and $0 API cost.
//
// `agy` owns CoreAudio mic & speaker natively (`handlesAudio: true`), so livecall.mjs skips Jarvis's own live_capture
// helper to avoid mic contention or echo. Every event emitted matches createLiveBrain's contract:
//   { type: 'state', state: 'connecting' | 'listening' | 'thinking' | 'speaking' | 'closed', muted? }
//   { type: 'turn' }
//   { type: 'caption', who: 'user' | 'jarvis', text, done }
//   { type: 'error', reason: 'agy' | 'mic_permission' | 'quota' | 'network' | 'dropped', message }
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { resolveAgy } from './antigravity.mjs';
import {
  DEFAULT_TIME_ZONE,
  formatDateLong,
  localDateKey,
  resolveTimeZone,
  timeZoneOffset,
} from './timezone.mjs';

export { DEFAULT_TIME_ZONE, localDateKey };

// Official `/voice speaker <name>` voices reported by interactive `agy` CLI (default in agy is Fola).
export const AGY_LIVE_VOICES = ['Fola', 'Arlo', 'Cleo', 'Finn', 'Gero', 'Lora', 'Neno', 'Olin', 'Tari'];

const STRIP_ENV_RE = /^(?:ANTIGRAVITY_|AGY_|JETSKI_)/i;
const IMAGE_EXT = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
};

const KEY_CTRL_U = '\x15';
const KEY_ESC = '\x1b';
const KEY_F6 = '\x1b[17~';
const KEY_F7 = '\x1b[18~';
const KEY_EOF2 = '\x04\x04';

const DEFAULT_ROWS = 40;
const DEFAULT_COLS = 140;
const DEFAULT_CMD_GAP_MS = 140;
export const DEFAULT_REWARM_DELAY_MS = 150;

const val = (v) => (typeof v === 'function' ? v() : v);

/** Normalizes a requested `/voice speaker` name against AGY_LIVE_VOICES; returns '' for default/invalid. */
export function normalizeAgyVoice(voice) {
  const raw = String(voice ?? '').trim();
  if (!raw) return '';
  const match = AGY_LIVE_VOICES.find((v) => v.toLowerCase() === raw.toLowerCase());
  return match ?? '';
}

const MAX_PRIME_PROMPT_CHARS = 1100;
const MAX_PRIME_CONTEXT_CHARS = 380;

function formatLiveDateLine({ isEn = false, now = new Date(), timeZone } = {}) {
  if (now === null || now === false) return '';
  const d = now instanceof Date ? now : new Date(now);
  const safeDate = Number.isNaN(d.getTime()) ? new Date() : d;
  const tz = resolveTimeZone(timeZone);
  const offset = timeZoneOffset(safeDate, tz);
  const formatted = formatDateLong(safeDate, { isEn, timeZone: tz });
  const isBrasilia = tz === DEFAULT_TIME_ZONE;
  const offsetRule = tz === 'UTC' ? offset : `${offset}, ${isEn ? 'never UTC' : 'nunca UTC'}`;
  if (isEn) {
    if (isBrasilia) {
      return `Today is ${formatted} (timezone ${tz}, Brasília time, ${offset}). Always use this date and Brasília time (${offsetRule}) when answering about date or time; if asked for the exact current time, quickly check the local clock in ${tz}.`;
    }
    return `Today is ${formatted} (timezone ${tz}, ${offset}). Always use this date and timezone ${tz} (${offsetRule}) when answering about date or time; if asked for the exact current time, quickly check the local clock in ${tz}.`;
  }
  if (isBrasilia) {
    return `Hoje é ${formatted} (fuso ${tz}, horário de Brasília, ${offset}). Use sempre esta data e o horário de Brasília (${offsetRule}) ao responder sobre data ou hora; se perguntarem a hora exata agora, verifique rapidamente no relógio local em ${tz}.`;
  }
  return `Hoje é ${formatted} (fuso ${tz}, ${offset}). Use sempre esta data e o fuso ${tz} (${offsetRule}) ao responder sobre data ou hora; se perguntarem a hora exata agora, verifique rapidamente no relógio local em ${tz}.`;
}

/**
 * Builds the `agy` CLI args for interactive Gemini Live sessions:
 * - Applies `--effort low` by default for fast realtime Live priming & Thinker responses (without touching background agents).
 * - Applies session-only `--settings '{"voice":{"fullDuplex":...,"voice":...}}'` (merged cleanly with any caller `--settings`,
 *   such as `{"voice":{"volume":0}}` in tests) so duplex + speaker are set at spawn time without mutating user settings.json.
 */
const RESUME_ID_RE = /^[A-Za-z0-9_-]{8,128}$/;

export function listAgyVoiceSessions({ home = os.homedir(), limit = 15 } = {}) {
  const dir = path.join(home, '.gemini', 'antigravity-cli', 'voice_chats');
  let files = [];
  try {
    files = fs.readdirSync(dir)
      .filter((f) => f.endsWith('.json'))
      .map((f) => {
        const full = path.join(dir, f);
        try {
          const st = fs.statSync(full);
          return { f, full, mtimeMs: st.mtimeMs, size: st.size };
        } catch {
          return null;
        }
      })
      .filter((x) => x && x.size > 10)
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
  } catch {
    return [];
  }
  const out = [];
  for (const item of files) {
    if (out.length >= limit) break;
    const id = item.f.replace(/\.json$/, '');
    if (!RESUME_ID_RE.test(id)) continue;
    let data;
    try { data = JSON.parse(fs.readFileSync(item.full, 'utf8')); } catch { continue; }
    const chats = Array.isArray(data?.chats) ? data.chats : [];
    const allLines = chats.flatMap((c) => (Array.isArray(c?.lines) ? c.lines : []));
    const userLines = allLines
      .filter((l) => l?.role === 'ROLE_USER' && typeof l.text === 'string' && l.text.trim().length > 1)
      .map((l) => l.text.replace(/\s+/g, ' ').trim());
    if (!userLines.length) continue;
    const first = userLines.find((t) => t.length >= 4) || userLines[0];
    const title = first.length > 90 ? `${first.slice(0, 89)}…` : first;
    const startedMs = Date.parse(chats[0]?.startedAt || '') || item.mtimeMs;
    const stoppedMs = Date.parse(chats[chats.length - 1]?.stoppedAt || '') || item.mtimeMs;
    out.push({
      id,
      startedAt: startedMs,
      lastActiveAt: stoppedMs,
      turns: userLines.length,
      title,
    });
  }
  return out;
}

export function buildAgyLiveArgs(preArgs = [], {
  duplex = true,
  voice = '',
  allowActions = false,
  effort = 'low',
  model = '',
  speed = 1,
  resumeConversationId = '',
  useSettingsFlag = true,
} = {}) {
  const args = Array.isArray(preArgs) ? [...preArgs] : [];
  if (allowActions && !args.includes('--dangerously-skip-permissions')) {
    args.push('--dangerously-skip-permissions');
  }
  const hasModel = args.some((a, i) => a === '--model' || a.startsWith('--model=') || (i > 0 && args[i - 1] === '--model'));
  const desiredModel = typeof model === 'string' ? model.trim() : '';
  if (desiredModel && !hasModel) {
    args.push('--model', desiredModel);
  }
  const modelHasEffortSuffix = /-(?:low|medium|high|xhigh|max)$/i.test(desiredModel);
  const hasEffort = args.some((a, i) => a === '--effort' || a.startsWith('--effort=') || (i > 0 && args[i - 1] === '--effort'));
  if (effort && !hasEffort && !modelHasEffortSuffix) {
    args.push('--effort', String(effort));
  }
  const resumeId = typeof resumeConversationId === 'string' ? resumeConversationId.trim() : '';
  const hasConv = args.some((a, i) => a === '--conversation' || a === '--resume' || a === '-r' || a.startsWith('--conversation=') || a.startsWith('--resume='));
  if (resumeId && RESUME_ID_RE.test(resumeId) && !hasConv) {
    args.push('--conversation', resumeId);
  }

  let settingsApplied = false;
  if (useSettingsFlag) {
    const desiredVoice = normalizeAgyVoice(voice);
    const voiceOverrides = { fullDuplex: duplex !== false };
    if (desiredVoice) voiceOverrides.voice = desiredVoice;
    const spd = Number(speed);
    if (Number.isFinite(spd) && spd >= 0.5 && spd <= 3 && Math.abs(spd - 1) > 0.01) {
      voiceOverrides.playbackSpeed = Math.round(spd * 100) / 100;
    }

    let flagIdx = -1;
    let eqIdx = -1;
    for (let i = 0; i < args.length; i++) {
      if (args[i] === '--settings' && i + 1 < args.length) { flagIdx = i; break; }
      if (args[i].startsWith('--settings=')) { eqIdx = i; break; }
    }

    if (flagIdx >= 0 || eqIdx >= 0) {
      const rawVal = flagIdx >= 0 ? args[flagIdx + 1] : args[eqIdx].slice('--settings='.length);
      let baseObj = null;
      try {
        const parsed = JSON.parse(rawVal);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) baseObj = parsed;
      } catch {
        try {
          if (rawVal && fs.existsSync(rawVal)) {
            const parsed = JSON.parse(fs.readFileSync(rawVal, 'utf8'));
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) baseObj = parsed;
          }
        } catch {}
      }
      if (baseObj) {
        const merged = {
          ...baseObj,
          voice: {
            ...(baseObj.voice && typeof baseObj.voice === 'object' && !Array.isArray(baseObj.voice) ? baseObj.voice : {}),
            ...voiceOverrides,
          },
        };
        const serialized = JSON.stringify(merged);
        if (flagIdx >= 0) args[flagIdx + 1] = serialized;
        else args[eqIdx] = `--settings=${serialized}`;
        settingsApplied = true;
      }
    } else {
      args.push('--settings', JSON.stringify({ voice: voiceOverrides }));
      settingsApplied = true;
    }
  }

  return { args, settingsApplied };
}

/**
 * Builds a clean single-line pre-voice priming prompt sent BEFORE `F6` (`seed_turns: 2`) so Google's
 * server-side `jetski_voice_talker` speaks 100% natural PT-BR (zero English/Portuglish handoff filler),
 * knows today's real local date/weekday/timezone, and knows Jarvis's routing/self-improvement role with 0 ms call-open latency.
 */
export function buildLivePrimingPrompt({ uiLang = 'pt-BR', contextSummary = '', now = new Date(), timeZone, speed = 1 } = {}) {
  const oneLine = (s) => String(s ?? '')
    .replace(/[\x00-\x1f\x7f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const isEn = /^en\b/i.test(String(uiLang ?? 'pt-BR').trim());
  const rawCtx = oneLine(contextSummary);
  const dateLine = oneLine(formatLiveDateLine({ isEn, now, timeZone }));
  const spd = Number(speed) || 1;
  const speedLine = spd > 1.05
    ? (isEn
      ? `Speak at a brisk, fast ${spd}x pace: concise sentences, zero pauses or filler.`
      : `Fale em ritmo acelerado (${spd}x): frases curtas e diretas, sem pausas nem enrolação.`)
    : '';
  const compactCtx = (budget) => {
    if (!rawCtx || budget <= 0) return '';
    const limit = Math.min(MAX_PRIME_CONTEXT_CHARS, budget);
    if (rawCtx.length <= limit) return rawCtx;
    if (limit <= 1) return rawCtx.slice(0, limit);
    return `${rawCtx.slice(0, limit - 1).trimEnd()}…`;
  };

  if (isEn) {
    if (!rawCtx && !dateLine && !speedLine) return '';
    const base = 'Voice session instruction: you are Jarvis. Reply concisely, finish your full line of reasoning without repeating yourself, and use Jarvis MCP tools to inspect or control the Mac screen and apps.';
    const end = 'Reply only: Understood.';
    const fixed = [base, speedLine, dateLine, end].filter(Boolean).join(' ');
    const ctx = compactCtx(MAX_PRIME_PROMPT_CHARS - fixed.length - 1);
    return [base, speedLine, dateLine, ctx, end].filter(Boolean).join(' ').slice(0, MAX_PRIME_PROMPT_CHARS);
  }

  const base = "Instrução desta sessão de voz: você é o Jarvis. Fale SEMPRE 100% em português do Brasil natural, sem palavras em inglês (proibido I'll, Let me, To explore, I see, Got it). Conclua sempre seu raciocínio sem repetir frases, use as ferramentas MCP do Jarvis para ver ou controlar a tela/apps do Mac, e responda perguntas simples direto sem inventar buscas desnecessárias.";
  const end = 'Confirme respondendo apenas: Entendido.';
  const fixed = [base, speedLine, dateLine, end].filter(Boolean).join(' ');
  const ctx = compactCtx(MAX_PRIME_PROMPT_CHARS - fixed.length - 1);
  return [base, speedLine, dateLine, ctx, end].filter(Boolean).join(' ').slice(0, MAX_PRIME_PROMPT_CHARS);
}

const isExecFile = (p) => {
  try {
    if (!fs.statSync(p).isFile()) return false;
    if (process.platform !== 'win32') fs.accessSync(p, fs.constants.X_OK);
    return true;
  } catch { return false; }
};

const dirExists = (p) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };

/** Resolves Python 3 for the inline PTY wrapper; prefers `/usr/bin/python3` on macOS (available under minimal PATH). */
export function resolvePython(pythonBin) {
  if (typeof pythonBin === 'string' && pythonBin.trim()) return pythonBin.trim();
  if (process.platform === 'darwin' && isExecFile('/usr/bin/python3')) return '/usr/bin/python3';
  for (const p of ['/usr/bin/python3', '/opt/homebrew/bin/python3', '/usr/local/bin/python3']) {
    if (isExecFile(p)) return p;
  }
  return 'python3';
}

export function buildPtyEnv(env = process.env, bin = '', uiLang = 'pt-BR', platform = process.platform, timeZone = DEFAULT_TIME_ZONE) {
  const out = {};
  for (const [k, v] of Object.entries(env ?? {})) {
    if (v === undefined || STRIP_ENV_RE.test(k)) continue;
    out[k] = v;
  }
  out.TERM = 'xterm-256color';
  out.COLORTERM = out.COLORTERM || 'truecolor';
  out.TZ = resolveTimeZone(timeZone);
  if (uiLang === 'pt-BR') {
    out.LANG = 'pt_BR.UTF-8';
    out.LC_ALL = 'pt_BR.UTF-8';
  } else if (!out.LANG) {
    out.LANG = 'en_US.UTF-8';
  }
  if (platform !== 'win32') {
    const home = 'HOME' in out ? out.HOME : os.homedir();
    const parts = String(out.PATH ?? '').split(path.delimiter).filter(Boolean);
    const extra = [
      path.isAbsolute(bin) ? path.dirname(bin) : '',
      home ? path.join(home, '.local', 'bin') : '',
      '/opt/homebrew/bin',
      '/usr/local/bin',
      '/usr/bin',
      '/bin',
    ];
    for (const dir of extra) {
      if (dir && !parts.includes(dir) && dirExists(dir)) parts.push(dir);
    }
    if (parts.length) out.PATH = parts.join(path.delimiter);
  }
  return out;
}

// Inline Python 3.9+ PTY host: allocates a controlling PTY for `agy`, streams raw PTY bytes to stdout, reads
// line-delimited JSON ops (`write`, `resize`, `stop`) on stdin, reports `agy`'s PGID on stderr, and ALWAYS kills the
// entire `agy` process group on stdin EOF, SIGTERM/SIGINT, parent death (ppid change), or stop command.
const PTY_RUNNER_PY = `
import fcntl, json, os, pty, select, signal, struct, subprocess, sys, termios, time

if len(sys.argv) < 2:
    sys.exit(2)

init_ppid = os.getppid()
master_fd, slave_fd = pty.openpty()
try:
    fcntl.ioctl(slave_fd, termios.TIOCSWINSZ, struct.pack('HHHH', ${DEFAULT_ROWS}, ${DEFAULT_COLS}, 0, 0))
except Exception:
    pass

try:
    proc = subprocess.Popen(
        sys.argv[1:],
        stdin=slave_fd,
        stdout=slave_fd,
        stderr=slave_fd,
        start_new_session=True,
        close_fds=True,
    )
finally:
    try:
        os.close(slave_fd)
    except OSError:
        pass

pgid = proc.pid
try:
    sys.stderr.write("__JARVIS_PTY_PID__:%d\\n" % pgid)
    sys.stderr.flush()
except Exception:
    pass

stopping = False
def on_sig(signum, frame):
    global stopping
    stopping = True

signal.signal(signal.SIGTERM, on_sig)
signal.signal(signal.SIGINT, on_sig)

stdin_fd = sys.stdin.fileno()
stdin_buf = b""
stdin_open = True

def write_all(fd, data):
    view = memoryview(data)
    while view:
        try:
            n = os.write(fd, view)
            if n <= 0:
                break
            view = view[n:]
        except BlockingIOError:
            select.select([], [fd], [], 0.05)
        except OSError:
            break

def handle_cmd(line):
    global stopping
    s = line.strip()
    if not s:
        return
    try:
        msg = json.loads(s)
    except Exception:
        write_all(master_fd, line.encode("utf-8", "replace"))
        return
    if not isinstance(msg, dict):
        return
    op = msg.get("op")
    if op == "write":
        data = msg.get("data", "")
        if isinstance(data, str) and data:
            write_all(master_fd, data.encode("utf-8", "replace"))
    elif op == "resize":
        rows = int(msg.get("rows", ${DEFAULT_ROWS}) or ${DEFAULT_ROWS})
        cols = int(msg.get("cols", ${DEFAULT_COLS}) or ${DEFAULT_COLS})
        try:
            fcntl.ioctl(master_fd, termios.TIOCSWINSZ, struct.pack('HHHH', max(5, rows), max(20, cols), 0, 0))
            os.killpg(pgid, signal.SIGWINCH)
        except Exception:
            pass
    elif op == "stop":
        stopping = True

try:
    while not stopping:
        if os.getppid() != init_ppid:
            stopping = True
            break
        watch = [master_fd] + ([stdin_fd] if stdin_open else [])
        try:
            r, _, _ = select.select(watch, [], [], 0.05)
        except InterruptedError:
            continue
        except (OSError, ValueError):
            break
        if master_fd in r:
            try:
                chunk = os.read(master_fd, 65536)
            except OSError:
                chunk = b""
            if not chunk:
                break
            write_all(1, chunk)
        if stdin_open and stdin_fd in r:
            try:
                data = os.read(stdin_fd, 16384)
            except OSError:
                data = b""
            if not data:
                stdin_open = False
                stopping = True
                break
            stdin_buf += data
            while b"\\n" in stdin_buf:
                raw_line, stdin_buf = stdin_buf.split(b"\\n", 1)
                handle_cmd(raw_line.decode("utf-8", "replace"))
                if stopping:
                    break
        if proc.poll() is not None:
            # Drain any final bytes buffered on the PTY before exiting.
            while True:
                r2, _, _ = select.select([master_fd], [], [], 0.02)
                if not r2:
                    break
                try:
                    c2 = os.read(master_fd, 65536)
                except OSError:
                    break
                if not c2:
                    break
                write_all(1, c2)
            break
finally:
    if proc.poll() is None:
        try:
            os.killpg(pgid, signal.SIGTERM)
        except Exception:
            pass
        deadline = time.time() + 0.2
        while time.time() < deadline and proc.poll() is None:
            time.sleep(0.02)
        if proc.poll() is None:
            try:
                os.killpg(pgid, signal.SIGKILL)
            except Exception:
                pass
        try:
            proc.wait(timeout=1.0)
        except Exception:
            pass
    try:
        os.close(master_fd)
    except OSError:
        pass

rc = proc.returncode
sys.exit(0 if stopping else (rc if isinstance(rc, int) and rc >= 0 else 1))
`.trim();

/** Strips ANSI CSI/OSC/DCS/2-byte escape sequences and normalizes CR/LF without erasing CR-prefixed TUI updates. */
export function stripAnsi(text) {
  return String(text ?? '')
    .replace(/\r\n/g, '\n')
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '') // OSC
    .replace(/\x1b[PX^_][\s\S]*?\x1b\\/g, '') // DCS / SOS / PM / APC
    .replace(/\x1b\[[0-9;?<>!=]*[ -/]*[@-~]/g, '') // CSI
    .replace(/\x1b[()][0-9A-Za-z]/g, '') // charset select
    .replace(/\x1b[=>78DEHM]/g, '') // keypad / cursor save / reset
    .replace(/\r/g, '\n')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '');
}

const COMBINING_MARK_RE = /^\p{Mark}$/u;

/** Terminal cell display width (0 = combining/invisible, 1 = standard/Latin/box/Braille, 2 = wide CJK/emoji). */
function codePointWidth(cp) {
  if (cp >= 0x20 && cp <= 0x7e) return 1;
  if (cp < 0x20 || (cp >= 0x7f && cp < 0xa0)) return 0;
  if (cp === 0x00ad || (cp >= 0x200b && cp <= 0x200f) || (cp >= 0x202a && cp <= 0x202e)
    || (cp >= 0x2060 && cp <= 0x206f) || cp === 0xfeff
    || (cp >= 0xfe00 && cp <= 0xfe0f) || (cp >= 0xe0100 && cp <= 0xe01ef)) {
    return 0;
  }
  if (cp >= 0xa0 && cp < 0x0300) return 1;
  if (COMBINING_MARK_RE.test(String.fromCodePoint(cp))) return 0;
  if (
    (cp >= 0x1100 && cp <= 0x115f)
    || cp === 0x2329 || cp === 0x232a
    || (cp >= 0x231a && cp <= 0x231b)
    || (cp >= 0x23e9 && cp <= 0x23ec) || cp === 0x23f0 || cp === 0x23f3
    || (cp >= 0x25fd && cp <= 0x25fe)
    || (cp >= 0x2614 && cp <= 0x2615)
    || (cp >= 0x2648 && cp <= 0x2653)
    || cp === 0x267f || cp === 0x2693 || cp === 0x26a1
    || (cp >= 0x26aa && cp <= 0x26ab)
    || (cp >= 0x26bd && cp <= 0x26be)
    || (cp >= 0x26c4 && cp <= 0x26c5)
    || cp === 0x26ce || cp === 0x26d4 || cp === 0x26ea
    || (cp >= 0x26f2 && cp <= 0x26f3) || cp === 0x26f5 || cp === 0x26fa || cp === 0x26fd
    || cp === 0x2705 || (cp >= 0x270a && cp <= 0x270b) || cp === 0x2728
    || cp === 0x274c || cp === 0x274e || (cp >= 0x2753 && cp <= 0x2755) || cp === 0x2757
    || (cp >= 0x2795 && cp <= 0x2797) || cp === 0x27b0 || cp === 0x27bf
    || (cp >= 0x2b1b && cp <= 0x2b1c) || cp === 0x2b50 || cp === 0x2b55
    || (cp >= 0x2e80 && cp <= 0x303e)
    || (cp >= 0x3040 && cp <= 0x3247)
    || (cp >= 0x3250 && cp <= 0x4dbf)
    || (cp >= 0x4e00 && cp <= 0xa4cf)
    || (cp >= 0xa960 && cp <= 0xa97c)
    || (cp >= 0xac00 && cp <= 0xd7a3)
    || (cp >= 0xf900 && cp <= 0xfaff)
    || (cp >= 0xfe10 && cp <= 0xfe19)
    || (cp >= 0xfe30 && cp <= 0xfe6f)
    || (cp >= 0xff01 && cp <= 0xff60)
    || (cp >= 0xffe0 && cp <= 0xffe6)
    || cp === 0x1f004 || cp === 0x1f0cf || cp === 0x1f18e
    || (cp >= 0x1f191 && cp <= 0x1f19a)
    || (cp >= 0x1f200 && cp <= 0x1f2ff)
    || (cp >= 0x1f300 && cp <= 0x1f64f)
    || (cp >= 0x1f680 && cp <= 0x1f6ff)
    || (cp >= 0x1f900 && cp <= 0x1f9ff)
    || (cp >= 0x1fa70 && cp <= 0x1faff)
    || (cp >= 0x20000 && cp <= 0x2fffd)
    || (cp >= 0x30000 && cp <= 0x3fffd)
  ) {
    return 2;
  }
  return 1;
}

const clampInt = (n, lo, hi) => (n < lo ? lo : n > hi ? hi : n);
const makeBlankRow = (cols) => new Array(cols).fill(' ');
const makeGrid = (rows, cols) => Array.from({ length: rows }, () => makeBlankRow(cols));
const cloneGrid = (g) => g.map((r) => r.slice());
const makeAttrRow = (cols) => new Uint8Array(cols);
const makeAttrGrid = (rows, cols) => Array.from({ length: rows }, () => makeAttrRow(cols));
const cloneAttrGrid = (g) => g.map((r) => Uint8Array.from(r));

// SGR bit flags tracked per cell so dimmed / italic / muted-gray Thinker reasoning blocks are cleanly
// distinguished from real assistant replies rendered in normal foreground color.
const SGR_DIM = 1;
const SGR_ITALIC = 2;
const SGR_MUTED_FG = 4;
const isMuted256Color = (n) => n === 8 || n === 59 || n === 60 || n === 102 || n === 103 || n === 110 || (n >= 237 && n <= 250);
const isMutedRgbColor = (r, g, b) => {
  const hi = Math.max(r, g, b);
  const lo = Math.min(r, g, b);
  return (hi - lo) <= 36 && hi <= 178 && lo >= 40;
};

/**
 * Zero-dependency 2D VT100/ANSI screen buffer for interactive TUI applications (`charmbracelet/ultraviolet` / xterm-256color).
 * Maintains cursor position, scroll regions, alt-screen switching, wide Unicode/emoji cells, PT-BR diacritics,
 * and partial escape sequences split cleanly across arbitrary chunk boundaries.
 */
export function createVtScreen(initRows = DEFAULT_ROWS, initCols = DEFAULT_COLS, initialState = null) {
  let rows = Math.max(1, Math.floor(Number(initialState?.rows ?? initRows) || DEFAULT_ROWS));
  let cols = Math.max(1, Math.floor(Number(initialState?.cols ?? initCols) || DEFAULT_COLS));
  let grid = initialState?.grid ? cloneGrid(initialState.grid) : makeGrid(rows, cols);
  let attrGrid = initialState?.attrGrid ? cloneAttrGrid(initialState.attrGrid) : makeAttrGrid(rows, cols);
  let curAttr = Number(initialState?.curAttr ?? 0) | 0;
  let row = clampInt(initialState?.row ?? 0, 0, rows - 1);
  let col = clampInt(initialState?.col ?? 0, 0, cols - 1);
  let pendingWrap = Boolean(initialState?.pendingWrap);
  let autoWrap = initialState?.autoWrap !== undefined ? Boolean(initialState.autoWrap) : true;
  let scrollTop = clampInt(initialState?.scrollTop ?? 0, 0, rows - 1);
  let scrollBottom = clampInt(initialState?.scrollBottom ?? (rows - 1), scrollTop, rows - 1);
  let savedCursor = initialState?.savedCursor ? { ...initialState.savedCursor } : null;
  let altScreen = Boolean(initialState?.altScreen);
  let savedMain = initialState?.savedMain ? {
    grid: cloneGrid(initialState.savedMain.grid),
    attrGrid: initialState.savedMain.attrGrid ? cloneAttrGrid(initialState.savedMain.attrGrid) : makeAttrGrid(rows, cols),
    row: initialState.savedMain.row,
    col: initialState.savedMain.col,
    pendingWrap: Boolean(initialState.savedMain.pendingWrap),
    scrollTop: initialState.savedMain.scrollTop,
    scrollBottom: initialState.savedMain.scrollBottom,
    savedCursor: initialState.savedMain.savedCursor ? { ...initialState.savedMain.savedCursor } : null,
  } : null;
  let syncUpdate = Boolean(initialState?.syncUpdate);
  let parseState = initialState?.parseState ?? 'normal'; // normal | esc | esc_inter | csi | osc | str
  let csiBuf = initialState?.csiBuf ?? '';
  let stEsc = Boolean(initialState?.stEsc);
  let lastChar = initialState?.lastChar ?? '';
  let lastCellRow = initialState?.lastCellRow ?? -1;
  let lastCellCol = initialState?.lastCellCol ?? -1;
  let zwjPending = Boolean(initialState?.zwjPending);
  let pendingHighSurrogate = initialState?.pendingHighSurrogate ?? '';
  const utf8Decoder = new StringDecoder('utf8');
  let lastDirtyRows = new Set();

  const markDirty = (r) => {
    if (r >= 0 && r < rows) lastDirtyRows.add(r);
  };
  const markAllDirty = () => {
    for (let r = 0; r < rows; r++) lastDirtyRows.add(r);
  };

  const clearWideOverlap = (r, c) => {
    const line = grid[r];
    if (!line || c < 0 || c >= cols) return;
    if (line[c] === '' && c > 0) {
      line[c - 1] = ' ';
    } else if (c + 1 < cols && line[c + 1] === '') {
      line[c + 1] = ' ';
    }
  };

  const eraseLineRange = (r, startCol, endCol) => {
    if (r < 0 || r >= rows) return;
    const from = clampInt(startCol, 0, cols - 1);
    const to = clampInt(endCol, 0, cols - 1);
    if (from > to) return;
    clearWideOverlap(r, from);
    clearWideOverlap(r, to);
    const line = grid[r];
    const attrs = attrGrid[r];
    for (let c = from; c <= to; c++) { line[c] = ' '; attrs[c] = 0; }
    markDirty(r);
  };

  const scrollRegionUp = (top, bot, count = 1) => {
    const n = Math.min(Math.max(1, count), bot - top + 1);
    for (let r = top; r <= bot - n; r++) {
      grid[r] = grid[r + n];
      attrGrid[r] = attrGrid[r + n];
    }
    for (let r = bot - n + 1; r <= bot; r++) {
      grid[r] = makeBlankRow(cols);
      attrGrid[r] = makeAttrRow(cols);
    }
    for (let r = top; r <= bot; r++) markDirty(r);
  };

  const scrollRegionDown = (top, bot, count = 1) => {
    const n = Math.min(Math.max(1, count), bot - top + 1);
    for (let r = bot; r >= top + n; r--) {
      grid[r] = grid[r - n];
      attrGrid[r] = attrGrid[r - n];
    }
    for (let r = top; r < top + n; r++) {
      grid[r] = makeBlankRow(cols);
      attrGrid[r] = makeAttrRow(cols);
    }
    for (let r = top; r <= bot; r++) markDirty(r);
  };

  const lineFeed = () => {
    pendingWrap = false;
    zwjPending = false;
    if (row === scrollBottom) {
      scrollRegionUp(scrollTop, scrollBottom, 1);
    } else if (row < rows - 1) {
      row += 1;
    }
  };

  const reverseIndex = () => {
    pendingWrap = false;
    zwjPending = false;
    if (row === scrollTop) {
      scrollRegionDown(scrollTop, scrollBottom, 1);
    } else if (row > 0) {
      row -= 1;
    }
  };

  const resizeGridData = (srcGrid, newRows, newCols) => {
    const next = makeGrid(newRows, newCols);
    const copyR = Math.min(srcGrid.length, newRows);
    for (let r = 0; r < copyR; r++) {
      const srcRow = srcGrid[r];
      const copyC = Math.min(srcRow.length, newCols);
      for (let c = 0; c < copyC; c++) next[r][c] = srcRow[c];
      // Prevent dangling wide-char half at right edge after shrinking cols.
      if (copyC === newCols && copyC < srcRow.length && srcRow[copyC] === '') {
        next[r][newCols - 1] = ' ';
      }
    }
    return next;
  };

  const resizeAttrGridData = (srcGrid, newRows, newCols) => {
    const next = makeAttrGrid(newRows, newCols);
    const copyR = Math.min(srcGrid.length, newRows);
    for (let r = 0; r < copyR; r++) {
      const srcRow = srcGrid[r];
      const copyC = Math.min(srcRow.length, newCols);
      for (let c = 0; c < copyC; c++) next[r][c] = srcRow[c];
    }
    return next;
  };

  const enterAltScreen = (clear = true) => {
    if (!altScreen) {
      savedMain = {
        grid: cloneGrid(grid),
        attrGrid: cloneAttrGrid(attrGrid),
        row,
        col,
        pendingWrap,
        scrollTop,
        scrollBottom,
        savedCursor: savedCursor ? { ...savedCursor } : null,
      };
      altScreen = true;
    }
    if (clear) {
      grid = makeGrid(rows, cols);
      attrGrid = makeAttrGrid(rows, cols);
    }
    row = 0;
    col = 0;
    pendingWrap = false;
    scrollTop = 0;
    scrollBottom = rows - 1;
    lastCellRow = -1;
    lastCellCol = -1;
    zwjPending = false;
    markAllDirty();
  };

  const leaveAltScreen = () => {
    if (altScreen && savedMain) {
      grid = resizeGridData(savedMain.grid, rows, cols);
      attrGrid = resizeAttrGridData(savedMain.attrGrid ?? makeAttrGrid(rows, cols), rows, cols);
      row = clampInt(savedMain.row, 0, rows - 1);
      col = clampInt(savedMain.col, 0, cols - 1);
      pendingWrap = Boolean(savedMain.pendingWrap);
      scrollTop = clampInt(savedMain.scrollTop, 0, rows - 1);
      scrollBottom = clampInt(savedMain.scrollBottom, scrollTop, rows - 1);
      savedCursor = savedMain.savedCursor ? { ...savedMain.savedCursor } : null;
      savedMain = null;
      altScreen = false;
      lastCellRow = -1;
      lastCellCol = -1;
      zwjPending = false;
      markAllDirty();
    } else if (altScreen) {
      grid = makeGrid(rows, cols);
      attrGrid = makeAttrGrid(rows, cols);
      row = 0;
      col = 0;
      pendingWrap = false;
      altScreen = false;
      markAllDirty();
    }
  };

  const resetAll = () => {
    grid = makeGrid(rows, cols);
    attrGrid = makeAttrGrid(rows, cols);
    curAttr = 0;
    savedMain = null;
    altScreen = false;
    row = 0;
    col = 0;
    pendingWrap = false;
    autoWrap = true;
    scrollTop = 0;
    scrollBottom = rows - 1;
    savedCursor = null;
    syncUpdate = false;
    lastChar = '';
    lastCellRow = -1;
    lastCellCol = -1;
    zwjPending = false;
    markAllDirty();
  };

  const putChar = (ch, cp) => {
    const w = codePointWidth(cp);
    if (w === 0) {
      if (cp === 0x200d) {
        if (lastCellRow >= 0 && lastCellRow < rows && lastCellCol >= 0 && lastCellCol < cols) {
          grid[lastCellRow][lastCellCol] += ch;
          zwjPending = true;
          markDirty(lastCellRow);
        }
        return;
      }
      if ((cp >= 0xfe00 && cp <= 0xfe0f) || COMBINING_MARK_RE.test(ch)) {
        if (lastCellRow >= 0 && lastCellRow < rows && lastCellCol >= 0 && lastCellCol < cols) {
          grid[lastCellRow][lastCellCol] += ch;
          markDirty(lastCellRow);
        }
      }
      return;
    }

    if (zwjPending) {
      zwjPending = false;
      if (lastCellRow >= 0 && lastCellRow < rows && lastCellCol >= 0 && lastCellCol < cols) {
        grid[lastCellRow][lastCellCol] += ch;
        markDirty(lastCellRow);
        return;
      }
    }

    if (pendingWrap) {
      if (autoWrap) {
        col = 0;
        lineFeed();
      }
      pendingWrap = false;
    }

    let width = w;
    if (width === 2 && col >= cols - 1) {
      if (autoWrap && cols >= 2) {
        clearWideOverlap(row, col);
        grid[row][col] = ' ';
        markDirty(row);
        col = 0;
        lineFeed();
      } else {
        width = 1;
      }
    }

    clearWideOverlap(row, col);
    if (width === 2 && col + 1 < cols) clearWideOverlap(row, col + 1);
    grid[row][col] = ch;
    attrGrid[row][col] = curAttr;
    if (width === 2 && col + 1 < cols) {
      grid[row][col + 1] = '';
      attrGrid[row][col + 1] = curAttr;
    }
    lastChar = ch;
    lastCellRow = row;
    lastCellCol = col;
    markDirty(row);

    if (col + width >= cols) {
      col = cols - 1;
      pendingWrap = true;
    } else {
      col += width;
      pendingWrap = false;
    }
  };

  const handleControl = (cp) => {
    if (cp === 0x0d) { // CR
      col = 0;
      pendingWrap = false;
      zwjPending = false;
    } else if (cp === 0x0a || cp === 0x0b || cp === 0x0c) { // LF / VT / FF
      lineFeed();
    } else if (cp === 0x08) { // BS
      pendingWrap = false;
      zwjPending = false;
      if (col > 0) col -= 1;
    } else if (cp === 0x09) { // TAB
      pendingWrap = false;
      zwjPending = false;
      col = Math.min(cols - 1, ((col >> 3) + 1) << 3);
    }
  };

  const dispatchCsi = (buf, finalCh) => {
    let prefix = '';
    let rest = buf;
    if (rest.length && (rest[0] === '?' || rest[0] === '>' || rest[0] === '<' || rest[0] === '=' || rest[0] === '!')) {
      prefix = rest[0];
      rest = rest.slice(1);
    }
    // Strip trailing intermediate bytes (0x20..0x2F).
    let inter = '';
    while (rest.length) {
      const code = rest.charCodeAt(rest.length - 1);
      if (code >= 0x20 && code <= 0x2f) {
        inter = rest[rest.length - 1] + inter;
        rest = rest.slice(0, -1);
      } else {
        break;
      }
    }
    const params = rest.length
      ? rest.split(';').map((part) => {
        if (!part) return 0;
        const head = part.split(':')[0];
        const n = parseInt(head, 10);
        return Number.isFinite(n) && n >= 0 ? n : 0;
      })
      : [];
    const p1 = (idx, def = 1) => (idx < params.length && params[idx] > 0 ? params[idx] : def);
    const p0 = (idx, def = 0) => (idx < params.length ? params[idx] : def);

    if (prefix === '?') {
      if (finalCh === 'h' || finalCh === 'l') {
        const enable = finalCh === 'h';
        for (const mode of params) {
          if (mode === 1049 || mode === 1047 || mode === 47) {
            if (enable) enterAltScreen(mode !== 47);
            else leaveAltScreen();
          } else if (mode === 2026) {
            syncUpdate = enable;
          } else if (mode === 7) {
            autoWrap = enable;
          }
        }
      }
      return;
    }

    if (prefix) return; // Ignore >, <, =, ! CSI extensions (Kitty keyboard, etc.) cleanly.
    if (inter) return; // Ignore intermediate CSI sequences (DECSCUSR `\x1b[2 q`, etc.).

    switch (finalCh) {
      case 'H':
      case 'f':
        row = clampInt(p1(0, 1) - 1, 0, rows - 1);
        col = clampInt(p1(1, 1) - 1, 0, cols - 1);
        pendingWrap = false;
        zwjPending = false;
        break;
      case 'A': {
        const top = row >= scrollTop ? scrollTop : 0;
        row = Math.max(top, row - p1(0, 1));
        pendingWrap = false;
        break;
      }
      case 'B':
      case 'e': {
        const bot = row <= scrollBottom ? scrollBottom : rows - 1;
        row = Math.min(bot, row + p1(0, 1));
        pendingWrap = false;
        break;
      }
      case 'C':
      case 'a':
        col = Math.min(cols - 1, col + p1(0, 1));
        pendingWrap = false;
        break;
      case 'D':
        col = Math.max(0, col - p1(0, 1));
        pendingWrap = false;
        break;
      case 'E':
        row = Math.min(rows - 1, row + p1(0, 1));
        col = 0;
        pendingWrap = false;
        break;
      case 'F':
        row = Math.max(0, row - p1(0, 1));
        col = 0;
        pendingWrap = false;
        break;
      case 'G':
      case '`':
        col = clampInt(p1(0, 1) - 1, 0, cols - 1);
        pendingWrap = false;
        break;
      case 'd':
        row = clampInt(p1(0, 1) - 1, 0, rows - 1);
        pendingWrap = false;
        break;
      case 'J': {
        const mode = p0(0, 0);
        if (mode === 0) {
          eraseLineRange(row, col, cols - 1);
          for (let r = row + 1; r < rows; r++) {
            grid[r] = makeBlankRow(cols);
            attrGrid[r] = makeAttrRow(cols);
            markDirty(r);
          }
        } else if (mode === 1) {
          for (let r = 0; r < row; r++) {
            grid[r] = makeBlankRow(cols);
            attrGrid[r] = makeAttrRow(cols);
            markDirty(r);
          }
          eraseLineRange(row, 0, col);
        } else if (mode === 2 || mode === 3) {
          grid = makeGrid(rows, cols);
          attrGrid = makeAttrGrid(rows, cols);
          markAllDirty();
        }
        break;
      }
      case 'K': {
        const mode = p0(0, 0);
        if (mode === 0) eraseLineRange(row, col, cols - 1);
        else if (mode === 1) eraseLineRange(row, 0, col);
        else if (mode === 2) eraseLineRange(row, 0, cols - 1);
        break;
      }
      case 'X': {
        const n = p1(0, 1);
        eraseLineRange(row, col, Math.min(cols - 1, col + n - 1));
        break;
      }
      case 'P': {
        const n = Math.min(p1(0, 1), cols - col);
        clearWideOverlap(row, col);
        if (col + n < cols) clearWideOverlap(row, col + n);
        const line = grid[row];
        const attrs = attrGrid[row];
        for (let c = col; c < cols - n; c++) { line[c] = line[c + n]; attrs[c] = attrs[c + n]; }
        for (let c = cols - n; c < cols; c++) { line[c] = ' '; attrs[c] = 0; }
        markDirty(row);
        break;
      }
      case '@': {
        const n = Math.min(p1(0, 1), cols - col);
        clearWideOverlap(row, col);
        const line = grid[row];
        const attrs = attrGrid[row];
        for (let c = cols - 1; c >= col + n; c--) { line[c] = line[c - n]; attrs[c] = attrs[c - n]; }
        for (let c = col; c < col + n; c++) { line[c] = ' '; attrs[c] = 0; }
        if (cols >= 2 && line[cols - 1] !== '' && line[cols - 1] !== ' ' && codePointWidth(line[cols - 1].codePointAt(0)) === 2) {
          line[cols - 1] = ' ';
          attrs[cols - 1] = 0;
        }
        markDirty(row);
        break;
      }
      case 'L': {
        if (row >= scrollTop && row <= scrollBottom) {
          scrollRegionDown(row, scrollBottom, p1(0, 1));
          col = 0;
          pendingWrap = false;
        }
        break;
      }
      case 'M': {
        if (row >= scrollTop && row <= scrollBottom) {
          scrollRegionUp(row, scrollBottom, p1(0, 1));
          col = 0;
          pendingWrap = false;
        }
        break;
      }
      case 'S':
        scrollRegionUp(scrollTop, scrollBottom, p1(0, 1));
        break;
      case 'T':
        scrollRegionDown(scrollTop, scrollBottom, p1(0, 1));
        break;
      case 'r': {
        const top = clampInt(p1(0, 1) - 1, 0, rows - 1);
        const bot = clampInt(params.length >= 2 && params[1] > 0 ? params[1] - 1 : rows - 1, 0, rows - 1);
        if (top < bot) {
          scrollTop = top;
          scrollBottom = bot;
        } else {
          scrollTop = 0;
          scrollBottom = rows - 1;
        }
        row = 0;
        col = 0;
        pendingWrap = false;
        break;
      }
      case 'b': { // REP: repeat preceding graphic char
        if (lastChar) {
          const count = Math.min(p1(0, 1), cols * 2);
          const cp = lastChar.codePointAt(0);
          for (let i = 0; i < count; i++) putChar(lastChar, cp);
        }
        break;
      }
      case 's':
        savedCursor = { row, col, pendingWrap };
        break;
      case 'u':
        if (savedCursor) {
          row = clampInt(savedCursor.row, 0, rows - 1);
          col = clampInt(savedCursor.col, 0, cols - 1);
          pendingWrap = Boolean(savedCursor.pendingWrap);
        }
        break;
      case 'm': { // Track dim/italic/muted-gray SGR styling so Thought/reasoning blocks are excluded from speech bubbles.
        const codes = params.length ? params : [0];
        for (let i = 0; i < codes.length; i++) {
          const c = codes[i];
          if (c === 0) curAttr = 0;
          else if (c === 2) curAttr |= SGR_DIM;
          else if (c === 3) curAttr |= SGR_ITALIC;
          else if (c === 22) curAttr &= ~SGR_DIM;
          else if (c === 23) curAttr &= ~SGR_ITALIC;
          else if (c === 90) curAttr |= SGR_MUTED_FG;
          else if (c === 39 || (c >= 30 && c <= 37) || (c >= 91 && c <= 97)) curAttr &= ~SGR_MUTED_FG;
          else if (c === 38) {
            const mode = codes[i + 1];
            if (mode === 5 && i + 2 < codes.length) {
              if (isMuted256Color(codes[i + 2])) curAttr |= SGR_MUTED_FG;
              else curAttr &= ~SGR_MUTED_FG;
              i += 2;
            } else if (mode === 2 && i + 4 < codes.length) {
              if (isMutedRgbColor(codes[i + 2], codes[i + 3], codes[i + 4])) curAttr |= SGR_MUTED_FG;
              else curAttr &= ~SGR_MUTED_FG;
              i += 4;
            }
          } else if (c === 48) {
            const mode = codes[i + 1];
            if (mode === 5) i += 2;
            else if (mode === 2) i += 4;
          }
        }
        break;
      }
      default:
        break;
    }
  };

  function write(chunk) {
    lastDirtyRows = new Set();
    if (chunk === null || chunk === undefined) return api;
    let str = Buffer.isBuffer(chunk) ? utf8Decoder.write(chunk) : String(chunk);
    if (!str) return api;

    if (pendingHighSurrogate) {
      str = pendingHighSurrogate + str;
      pendingHighSurrogate = '';
    }
    const lastUnit = str.charCodeAt(str.length - 1);
    if (lastUnit >= 0xd800 && lastUnit <= 0xdbff) {
      pendingHighSurrogate = str[str.length - 1];
      str = str.slice(0, -1);
    }

    for (let i = 0; i < str.length;) {
      const cp = str.codePointAt(i);
      const step = cp > 0xffff ? 2 : 1;
      const ch = str.slice(i, i + step);
      i += step;

      if (parseState === 'normal') {
        if (cp === 0x1b) {
          parseState = 'esc';
        } else if (cp < 0x20 || cp === 0x7f) {
          handleControl(cp);
        } else {
          putChar(ch, cp);
        }
      } else if (parseState === 'esc') {
        if (cp === 0x5b) { // '[' -> CSI
          parseState = 'csi';
          csiBuf = '';
        } else if (cp === 0x5d) { // ']' -> OSC
          parseState = 'osc';
          stEsc = false;
        } else if (cp === 0x50 || cp === 0x58 || cp === 0x5e || cp === 0x5f) { // P X ^ _ -> DCS/SOS/PM/APC
          parseState = 'str';
          stEsc = false;
        } else if (cp >= 0x20 && cp <= 0x2f) { // intermediate (e.g. `(B`, `)0`)
          parseState = 'esc_inter';
        } else if (cp === 0x37) { // '7' DECSC
          savedCursor = { row, col, pendingWrap };
          parseState = 'normal';
        } else if (cp === 0x38) { // '8' DECRC
          if (savedCursor) {
            row = clampInt(savedCursor.row, 0, rows - 1);
            col = clampInt(savedCursor.col, 0, cols - 1);
            pendingWrap = Boolean(savedCursor.pendingWrap);
          }
          parseState = 'normal';
        } else if (cp === 0x44) { // 'D' IND
          lineFeed();
          parseState = 'normal';
        } else if (cp === 0x45) { // 'E' NEL
          col = 0;
          lineFeed();
          parseState = 'normal';
        } else if (cp === 0x4d) { // 'M' RI
          reverseIndex();
          parseState = 'normal';
        } else if (cp === 0x63) { // 'c' RIS
          resetAll();
          parseState = 'normal';
        } else if (cp === 0x1b) {
          parseState = 'esc';
        } else {
          parseState = 'normal';
        }
      } else if (parseState === 'esc_inter') {
        if (cp >= 0x20 && cp <= 0x2f) {
          // stay in esc_inter
        } else if (cp === 0x1b) {
          parseState = 'esc';
        } else {
          parseState = 'normal';
        }
      } else if (parseState === 'csi') {
        if (cp >= 0x40 && cp <= 0x7e) {
          dispatchCsi(csiBuf, ch);
          csiBuf = '';
          parseState = 'normal';
        } else if (cp === 0x18 || cp === 0x1a) { // CAN / SUB aborts CSI
          csiBuf = '';
          parseState = 'normal';
        } else if (cp === 0x1b) {
          csiBuf = '';
          parseState = 'esc';
        } else if (cp < 0x20) {
          handleControl(cp);
        } else if (csiBuf.length < 256) {
          csiBuf += ch;
        } else {
          csiBuf = '';
          parseState = 'normal';
        }
      } else if (parseState === 'osc') {
        if (cp === 0x07) {
          parseState = 'normal';
          stEsc = false;
        } else if (stEsc && cp === 0x5c) { // ST (\x1b\\)
          parseState = 'normal';
          stEsc = false;
        } else if (cp === 0x1b) {
          stEsc = true;
        } else {
          stEsc = false;
        }
      } else if (parseState === 'str') {
        if (stEsc && cp === 0x5c) { // ST (\x1b\\)
          parseState = 'normal';
          stEsc = false;
        } else if (cp === 0x1b) {
          stEsc = true;
        } else {
          stEsc = false;
        }
      }
    }
    return api;
  }

  function lines() {
    return grid.map((r) => r.join('').trimEnd());
  }

  function dirtyRows() {
    return [...lastDirtyRows].sort((a, b) => a - b);
  }

  function rowMuted() {
    const out = new Array(rows).fill(false);
    for (let r = 0; r < rows; r++) {
      const line = grid[r];
      const attrs = attrGrid[r];
      let nonSpace = 0;
      let muted = 0;
      for (let c = 0; c < cols; c++) {
        const ch = line[c];
        if (!ch || ch === ' ') continue;
        nonSpace++;
        if (attrs[c] !== 0) muted++;
      }
      if (nonSpace > 0 && muted * 10 >= nonSpace * 7) out[r] = true;
    }
    return out;
  }

  function resize(newRows, newCols) {
    const nr = Math.max(1, Math.floor(Number(newRows) || rows));
    const nc = Math.max(1, Math.floor(Number(newCols) || cols));
    if (nr === rows && nc === cols) return api;
    grid = resizeGridData(grid, nr, nc);
    attrGrid = resizeAttrGridData(attrGrid, nr, nc);
    if (savedMain) {
      savedMain.grid = resizeGridData(savedMain.grid, nr, nc);
      if (savedMain.attrGrid) savedMain.attrGrid = resizeAttrGridData(savedMain.attrGrid, nr, nc);
    }
    rows = nr;
    cols = nc;
    row = clampInt(row, 0, rows - 1);
    col = clampInt(col, 0, cols - 1);
    pendingWrap = false;
    scrollTop = 0;
    scrollBottom = rows - 1;
    markAllDirty();
    return api;
  }

  function clear() {
    grid = makeGrid(rows, cols);
    attrGrid = makeAttrGrid(rows, cols);
    curAttr = 0;
    row = 0;
    col = 0;
    pendingWrap = false;
    lastCellRow = -1;
    lastCellCol = -1;
    zwjPending = false;
    markAllDirty();
    return api;
  }

  function cloneState() {
    return {
      rows,
      cols,
      grid: cloneGrid(grid),
      attrGrid: cloneAttrGrid(attrGrid),
      curAttr,
      row,
      col,
      pendingWrap,
      autoWrap,
      scrollTop,
      scrollBottom,
      savedCursor: savedCursor ? { ...savedCursor } : null,
      altScreen,
      savedMain: savedMain ? {
        grid: cloneGrid(savedMain.grid),
        attrGrid: savedMain.attrGrid ? cloneAttrGrid(savedMain.attrGrid) : makeAttrGrid(rows, cols),
        row: savedMain.row,
        col: savedMain.col,
        pendingWrap: savedMain.pendingWrap,
        scrollTop: savedMain.scrollTop,
        scrollBottom: savedMain.scrollBottom,
        savedCursor: savedMain.savedCursor ? { ...savedMain.savedCursor } : null,
      } : null,
      syncUpdate,
      parseState,
      csiBuf,
      stEsc,
      lastChar,
      lastCellRow,
      lastCellCol,
      zwjPending,
      pendingHighSurrogate,
    };
  }

  function snapshot() {
    const outLines = lines();
    return {
      rows,
      cols,
      row,
      col,
      altScreen,
      syncUpdate,
      lines: outLines,
      mutedRows: rowMuted(),
      dirtyRows: dirtyRows(),
      text: outLines.join('\n'),
    };
  }

  const api = {
    get rows() { return rows; },
    get cols() { return cols; },
    get cursor() { return { row, col }; },
    get altScreen() { return altScreen; },
    get inSyncUpdate() { return syncUpdate; },
    write,
    lines,
    rowMuted,
    dirtyRows,
    resize,
    clear,
    cloneState,
    snapshot,
  };
  return api;
}

// Patterns for TUI chrome that must NEVER leak into Jarvis's spoken reply caption bubbles.
const CHROME_LINE_RE = [
  /^[─━═┄┅┈┉┌┐└┘├┤┬┴┼│┃╭╮╰╯\s]+$/,
  /[▄▀█░▒▓]{2,}/,
  /^\s*>/, // prompt or user input echo (`> /voice`, `> Auto mode...`)
  /^\s*⎿/, // tool/system status lines (`⎿ 🎤 Started voice chat`, `⎿ Voice: Fola`, `⎿ Full duplex:`)
  /^\s*└\s*Tip:/i, // TUI generating tips (`└ Tip: Use @ to mention files...`)
  /^\s*┃/, // notice banners (`┃ Auto is now the default agent mode`)
  /^\s*\/[a-z0-9_-]+(?:\s|$)/i, // slash command autocomplete items
  /^\s*↓\s*\d+\s+more\b/i,
  /↑\/↓\s*Navigate|enter\s+(?:Select|Confirm)|tab\s+Complete/i,
  /\?\s*for shortcuts/i,
  /shift\+tab\s+to\s+cycle/i,
  /esc\s+to\s+dismiss/i,
  /^\s*esc\s+to\s+cancel\b/i,
  /Antigravity CLI\s+\d+\.\d+/i,
  /Google AI (?:Ultra|Pro)/i,
  /Welcome to the Antigravity CLI/i,
  /You are currently not signed in/i,
  /Accessing workspace:/i,
  /Do you trust the contents of this project/i,
  /Antigravity CLI requires permission/i,
  /Yes,\s*I trust this folder/i,
  /^\s*No,\s*exit\s*$/i,
  /Auto is now the default agent mode/i,
  /Press Shift\+Tab to switch agent modes/i,
  /Auto mode:\s*edits/i,
  /Talk to the agent;\s*typed prompts still work/i,
  /(?:Started|Stopped) voice chat/i,
  /(?:Full|Half) duplex:/i,
  /^Voice:\s*[A-Za-z]+\.?$/i,
  /^Voice set to\s+[A-Za-z]+\.?$/i,
  /^Voice is already\s+[A-Za-z]+\.?$/i,
  /^Volume:\s*\d+%?\.?$/i,
  /^Playback speed:\s*[\d.]+x?\.?$/i,
  /Live mode isn't available in this session/i,
  /Unknown \/voice option/i,
  /Change it with \/voice speaker/i,
  /●\s*Live\b/i,
  /\bf6\s+(?:mute|unmute)\b/i,
  /\bf7\s+hang\s+up\b/i,
  /\besc\s+hang\s+up\b/i,
  /^\s*(?:[·•|]\s*)?You:/i,
  /^\s*[▸▾▶▼]\s*(?:Thought|Thinking|Working|Tool|Ran|Called|Read|Edit|Search|Using)\b/i,
  /^\s*Thought\s+for\s+\d/i,
  /^\s*Thinking\s+Process:?$/i,
  /\(ctrl\+o\s+to\s+expand\)/i,
  /^\s*●\s*(?:Explored|Searched|Read|Reading|Edited|Editing|Wrote|Writing|Created|Creating|Deleted|Deleting|Ran|Running|Called|Calling|Listed|Listing|Checked|Checking|Used|Using|Opened|Opening|Found|Fetched|Fetching|MCP|Tool|jarvis_)\b/i,
  /^\s*[\u2800-\u28ff]\s*(?:Generating|Thinking|Working|Loading|Signing|Connecting)?\.{0,3}\s*$/i,
  /^\s*(?:Generating|Thinking|Signing in)\.{1,3}\s*$/i,
  /^\s*auto\s*·\s*(?:Gemini|Claude|Orchestrator)/i,
  /\s{2,}auto\s*·\s*(?:Gemini|Claude|Orchestrator)\b/i,
  /Press\s+(?:up|↑)\s+to\s+edit\s+queued\s+messages/i,
  /^\s*(?:Gemini|Claude)\s+\d+(?:\.\d+)?\s+\w+\s*·\s*(?:low|medium|high|xhigh|max)\s*$/i,
  /^\s*Fix:\s*replace\b/i,
  /or use \/permissions\.?$/i,
  /^\s*~\/[^\s]*\s*$/, // workspace path in banner (`~/Jarvis`)
  /^\s*[\d:]+\s*$/, // live timer diff ticks (`1`, `2`, `00:05`)
];

// Partial spinner/diff fragments emitted by cursor-diff redraws (`ener`, `ting...`, `think`, `Ge`, `Genera`, etc.).
const DIFF_FRAGMENT_RE = /^(?:[\u2800-\u28ff]\s*(?:Ge|Gen|Gene|Gener|Genera|Generat|Generati|Generatin|Generating|Th|Thi|Thin|Think|Thinki|Thinkin|Thinking)\.{0,3}|ener|ting\.{1,3}|think|listening|starting|speaking|muted|ted voice chat.*)$/i;

function isChromeLine(line) {
  const t = line.trim();
  if (!t || t.length < 2) return true;
  if (DIFF_FRAGMENT_RE.test(t)) return true;
  return CHROME_LINE_RE.some((re) => re.test(t));
}

function detectError(clean) {
  if (/microphone permission|mic(?:rophone)? (?:access )?denied|permission denied.*(?:mic|audio|recording)|avfoundation.*denied|coreaudio.*permission|not authorized.*(?:mic|audio)/i.test(clean)) {
    return { reason: 'mic_permission', message: 'Microphone permission denied for Antigravity Live.' };
  }
  if (/exceeded.*quota|out of quota|usage limit|rate.?limit|too many requests|resource_exhausted|\b429\b|capacity exceeded/i.test(clean)) {
    return { reason: 'quota', message: 'Antigravity hit a usage or rate limit.' };
  }
  if (/econnrefused|enotfound|etimedout|network (?:error|unreachable)|connection (?:refused|failed|reset|timed out)|could not connect|failed to connect/i.test(clean)) {
    return { reason: 'network', message: 'Antigravity Live could not reach the network.' };
  }
  // Note: `agy` briefly flashes "You are currently not signed in. ⣷ Signing in..." on normal cached startup;
  // only flag explicit auth/voice failures here so startup never false-positives.
  if (/authentication failed|sign[- ]?in failed|failed to sign in|unauthenticated|unauthori[sz]ed|\b401\b|login required|voice (?:chat )?(?:is )?unavailable|voice (?:mode )?not (?:supported|available)|failed to start voice|could not start voice|command not found.*\bagy\b|\bENOENT\b/i.test(clean)) {
    const first = clean.split('\n').map((l) => l.trim()).find((l) => /auth|sign|401|voice|unavailable|failed|ENOENT|not found/i.test(l)) || clean.trim().slice(-200);
    return { reason: 'agy', message: first };
  }
  return null;
}

/**
 * Parses one raw PTY chunk from interactive `agy` TUI.
 * Pure & stateless so it can be unit-tested directly against captured ANSI chunks.
 */
export function parseAgyTuiChunk(chunk) {
  const clean = stripAnsi(chunk);
  const lines = clean.split('\n');

  const trustPrompt = /Do you trust the contents of this project|Yes,\s*I trust this folder/i.test(clean);
  const bannerDismiss = /\besc\s+to\s+dismiss\b/i.test(clean);
  const signingInSplash = /Signing in\.\.\./i.test(clean) && !/\?\s*for shortcuts/i.test(clean);
  const promptReady = !trustPrompt && !signingInSplash && (
    /\?\s*for shortcuts/i.test(clean)
    || /shift\+tab\s+to\s+cycle/i.test(clean)
    || /Antigravity CLI\s+\d+\.\d+/i.test(clean)
    || /^\s*>\s*$/m.test(clean)
  );

  const voiceStarted = /Started voice chat/i.test(clean);
  const voiceStopped = /Stopped voice chat/i.test(clean);
  const halfDuplexConfirmed = /Half duplex:|Half duplex\s+(?:enabled|on|is\s+already)|Duplex mode:\s*off|microphone is muted while the agent speaks/i.test(clean);
  const fullDuplexConfirmed = /Full duplex:|Full duplex\s+(?:enabled|on|is\s+already)|Duplex mode:\s*on|you can interrupt the agent while it speaks/i.test(clean);
  const voiceConfigUnavailable = /Live mode isn't available in this session|Unknown \/voice option\s+"?(?:duplex|speaker|volume)"?/i.test(clean);
  const volumeMatch = clean.match(/Volume:\s*(\d+)%/i);
  const volumeLevel = volumeMatch ? Number(volumeMatch[1]) : null;

  // Detect live status from full status lines (`● Live 00:01 · listening · f6 mute · f7 hang up`)
  // or partial diff redraws (`listening · f6 mute · f7 hang up`, `muted · f6 unmute`, spinner `Generating...`).
  let rawState = null;
  let state = null;
  let muted = null;
  let userCaption = null;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    // User live transcription (`· You: ... · f6 mute · f7 hang up` or `You: ...`)
    const youMatch = line.match(/(?:^|[·•|]\s*)You:\s*(.+?)(?=\s*[·•]\s*(?:f6|f7|esc|mute|unmute|hang\s+up)\b|$)/i);
    if (youMatch) {
      const text = youMatch[1].replace(/[·•\s]+$/g, '').trim();
      if (text) userCaption = text;
    }

    // Status transitions on the Live bar or diff updates.
    const liveBar = /●\s*Live\b/i.test(line) || /\bf6\s+(?:mute|unmute)\b|\bf7\s+hang\s+up\b|\besc\s+hang\s+up\b/i.test(line);
    if (liveBar) {
      if (/\bmuted\b|\bf6\s+unmute\b/i.test(line)) {
        rawState = 'muted'; state = 'listening'; muted = true;
      } else if (/\bspeaking\b/i.test(line)) {
        rawState = 'speaking'; state = 'speaking'; muted = false;
      } else if (/\bthinking\b/i.test(line)) {
        rawState = 'thinking'; state = 'thinking'; muted = false;
      } else if (/\blistening\b/i.test(line)) {
        rawState = 'listening'; state = 'listening'; muted = false;
      } else if (/\breconnecting\b/i.test(line)) {
        rawState = 'reconnecting'; state = 'connecting';
      } else if (/\b(?:starting|connecting)\b/i.test(line)) {
        rawState = 'starting'; state = 'connecting';
      }
    } else if (/^[\u2800-\u28ff]\s*(?:Generating|Thinking)/i.test(line) || /^(?:Generating|Thinking)\.{2,3}$/i.test(line)) {
      rawState = 'thinking'; state = 'thinking';
    }
  }

  // If `Started voice chat` appeared without a subsequent status line in the same chunk, mark connecting.
  if (voiceStarted && !state) {
    rawState = 'starting';
    state = 'connecting';
  }

  // Candidate assistant spoken/text lines (filtered against all TUI chrome).
  // If `Started voice chat` appears in this chunk, ignore everything above it (that's pre-voice startup scrollback).
  let agentStartIdx = 0;
  for (let i = 0; i < lines.length; i++) {
    if (/Started voice chat/i.test(lines[i])) agentStartIdx = i + 1;
  }
  const agentLines = [];
  for (let i = agentStartIdx; i < lines.length; i++) {
    const rawLine = lines[i];
    if (isChromeLine(rawLine)) continue;
    // Interactive agy indents assistant replies with 2 spaces (or prefixes with `● `, `◆ `, `✦ `, `Jarvis:`, `Gemini:`, `Agent:`).
    const explicitPrefix = rawLine.match(/^\s*(?:[●◆✦]\s+|(?:Agent|Gemini|Jarvis|Assistant):\s*)(.+)$/);
    const indented = /^\s{2,}\S/.test(rawLine);
    if (!explicitPrefix && !indented) continue;
    const text = (explicitPrefix ? explicitPrefix[1] : rawLine).trim();
    if (!text || isChromeLine(text)) continue;
    agentLines.push(text);
  }

  const error = detectError(clean);

  return {
    clean,
    promptReady,
    trustPrompt,
    bannerDismiss,
    voiceStarted,
    voiceStopped,
    halfDuplexConfirmed,
    fullDuplexConfirmed,
    voiceConfigUnavailable,
    volumeLevel,
    rawState,
    state,
    muted,
    userCaption,
    agentLines,
    error,
  };
}

const BORDER_LINE_RE = /^[─━═┄┅┈┉┌┐└┘├┤┬┴┼│┃╭╮╰╯\s]{4,}$/;
const LIVE_BAR_SUFFIX_RE = /\s*[·•]\s*(?:f6|f7|esc|mute|unmute|hang\s+up)\b/i;
const BRAILLE_SPINNER_RE = /[\u2800-\u28ff]/;
const EXPLICIT_ASSISTANT_PREFIX_RE = /^\s*(?:[●◆✦]\s+|(?:Agent|Gemini|Jarvis|Assistant):\s*)(.+)$/;

function isGeneratingLine(line) {
  const t = String(line ?? '').trim();
  if (!t) return false;
  if (BRAILLE_SPINNER_RE.test(t)) return true;
  if (/^(?:Generating|Thinking|Working)\.{1,3}$/i.test(t)) return true;
  if (/\besc\s+to\s+cancel\b/i.test(t)) return true;
  return false;
}

function addPreVoiceLine(set, rawLine, { force = false, maxSize = 1000 } = {}) {
  const t = String(rawLine ?? '').trim();
  if (!t) return;
  if (force || set.size < maxSize) set.add(t);
  const m = t.match(EXPLICIT_ASSISTANT_PREFIX_RE);
  if (m) {
    const inner = m[1].trim();
    if (inner && (force || set.size < maxSize)) set.add(inner);
  }
}

function findInputBoxRows(rows) {
  const inputBoxRows = new Set();
  for (let r = rows.length - 1; r >= 0; r--) {
    if (!/^\s*>/.test(rows[r])) continue;
    let topBorder = -1;
    for (let u = r - 1; u >= Math.max(0, r - 3); u--) {
      if (BORDER_LINE_RE.test(rows[u])) { topBorder = u; break; }
      if (rows[u].trim()) break;
    }
    if (topBorder < 0) continue;
    let botBorder = r;
    for (let d = r + 1; d <= Math.min(rows.length - 1, r + 16); d++) {
      if (BORDER_LINE_RE.test(rows[d])) { botBorder = d; break; }
    }
    let onlyChromeBelow = true;
    for (let d = botBorder + 1; d < rows.length; d++) {
      if (rows[d].trim() && !isChromeLine(rows[d])) { onlyChromeBelow = false; break; }
    }
    if (onlyChromeBelow) {
      for (let k = topBorder; k <= botBorder; k++) inputBoxRows.add(k);
    }
    break;
  }
  return inputBoxRows;
}

/**
 * Inspects a 2D VT screen during pre-voice priming to detect when the assistant has emitted a reply
 * (e.g. "Entendido." / "Understood." or any non-prompt assistant line) without active generating spinners,
 * while never confusing wrapped scrollback lines of our own priming prompt for an assistant reply.
 */
function analyzePrimingScreen(screenLines, dirtyRows, { promptText = '', baselineLines = null } = {}) {
  const rows = Array.isArray(screenLines) ? screenLines : [];
  const dirty = Array.isArray(dirtyRows) ? dirtyRows : [];
  const inputBoxRows = findInputBoxRows(rows);
  const promptNorm = looseNorm(promptText);
  const promptHead = promptNorm.slice(0, Math.min(24, promptNorm.length));

  // Locate the submitted `> <priming prompt>` block in scrollback and all its contiguous wrapped lines.
  let promptStartRow = -1;
  const promptEchoRows = new Set();
  if (promptHead) {
    for (let r = 0; r < rows.length; r++) {
      if (inputBoxRows.has(r)) continue;
      if (!/^\s*>\s*\S/.test(rows[r])) continue;
      const body = rows[r].replace(/^\s*>\s*/, '');
      const bodyNorm = looseNorm(body);
      if (bodyNorm && (promptNorm.startsWith(bodyNorm) || bodyNorm.includes(promptHead))) {
        promptStartRow = r;
      }
    }
  }
  if (promptStartRow >= 0) {
    promptEchoRows.add(promptStartRow);
    const firstBodyNorm = looseNorm(rows[promptStartRow].replace(/^\s*>\s*/, ''));
    let matchedPos = promptNorm.indexOf(firstBodyNorm);
    matchedPos = matchedPos >= 0 ? matchedPos + firstBodyNorm.length : firstBodyNorm.length;

    for (let k = promptStartRow + 1; k < rows.length; k++) {
      if (inputBoxRows.has(k)) break;
      const raw = rows[k];
      const trimmed = raw.trim();
      if (!trimmed) break;
      if (isChromeLine(raw) || isGeneratingLine(raw) || EXPLICIT_ASSISTANT_PREFIX_RE.test(raw)) break;
      if (matchedPos >= promptNorm.length) break;
      const lineNorm = looseNorm(trimmed);
      if (!lineNorm) break;
      const searchFrom = Math.max(0, matchedPos - 4);
      const nextIdx = promptNorm.indexOf(lineNorm, searchFrom);
      if (nextIdx >= 0 && nextIdx <= matchedPos + 4) {
        promptEchoRows.add(k);
        matchedPos = nextIdx + lineNorm.length;
      } else if (lineNorm.length >= 12 && promptNorm.includes(lineNorm)) {
        promptEchoRows.add(k);
        const foundAt = promptNorm.indexOf(lineNorm, Math.max(0, matchedPos - 20));
        if (foundAt >= 0) matchedPos = Math.max(matchedPos, foundAt + lineNorm.length);
      } else {
        break;
      }
    }
  }

  const expectsAck = /(?:entendido|understood)[.!]?\s*$/i.test(String(promptText ?? '').trim());
  const scanStart = promptStartRow >= 0 ? promptStartRow + 1 : 0;
  const replyLines = [];
  let replyRow = -1;
  for (let r = scanStart; r < rows.length; r++) {
    if (inputBoxRows.has(r) || promptEchoRows.has(r)) continue;
    const raw = rows[r];
    const trimmed = raw.trim();
    if (!trimmed) continue;
    if (isGeneratingLine(raw) || isChromeLine(raw)) continue;
    if (baselineLines?.has(trimmed)) continue;

    const explicit = raw.match(EXPLICIT_ASSISTANT_PREFIX_RE);
    const indented = /^\s{2,}\S/.test(raw);
    const standaloneAck = /^(?:entendido|understood)[.!]?$/i.test(trimmed);
    if (!explicit && !indented && !standaloneAck) continue;

    const text = (explicit ? explicit[1] : trimmed).trim();
    if (!text || isChromeLine(text) || isGeneratingLine(text)) continue;
    if (baselineLines?.has(text)) continue;

    const textNorm = looseNorm(text);
    // Guard against scrolled-off wrapped prompt fragments when the leading `>` row left the viewport.
    if (promptNorm && textNorm.length >= 18 && promptNorm.includes(textNorm)) continue;
    if (/^(?:instrucao desta sessao|voice session instruction|hoje e |today is |use sempre esta data|always use this date|confirme respondendo apenas|reply only:)/i.test(textNorm)) continue;

    replyLines.push(text);
    replyRow = r;
  }

  const replyText = replyLines.join('\n');
  const ackSeen = /\b(?:entendido|understood)\b/i.test(replyText);
  // When our prompt asks for `Entendido.` / `Understood.`, never false-trigger on stray pre-prompt banner lines
  // before either the submitted `>` prompt has appeared or an explicit `Entendido`/`Understood` ack is rendered.
  const replySeen = expectsAck
    ? (ackSeen || (promptStartRow >= 0 && replyLines.length > 0))
    : replyLines.length > 0;

  const dirtyHasSpinner = dirty.some((r) => r >= 0 && r < rows.length && isGeneratingLine(rows[r]));
  let belowHasSpinner = false;
  const spinnerScanFrom = replyRow >= 0 ? replyRow + 1 : scanStart;
  for (let r = spinnerScanFrom; r < rows.length; r++) {
    if (isGeneratingLine(rows[r])) {
      belowHasSpinner = true;
      break;
    }
  }

  return {
    replySeen,
    ackSeen,
    replyRow,
    replyText,
    hasActiveSpinner: dirtyHasSpinner || belowHasSpinner,
  };
}

function looseNorm(s) {
  return String(s ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

/** Normalizes a boundary line (e.g. `● Live 00:05 · You: oi · f6 mute`) by stripping volatile clock ticks and chrome
 *  so 1 Hz timer updates on the Live bar NEVER reset turn deduplication state. */
export function normalizeBoundaryKey(line) {
  const cleaned = String(line ?? '')
    .replace(/●\s*Live(?:\s+\d{1,2}:\d{2}(?::\d{2})?)?\s*[·•|]?/gi, '')
    .replace(/\s*[·•|]\s*(?:listening|speaking|thinking|muted|reconnecting|starting|connecting)\b/gi, '')
    .replace(/\s*[·•|]\s*(?:f6|f7|esc)\s+(?:mute|unmute|hang\s+up)\b/gi, '')
    .replace(/^\s*(?:>\s*|(?:[·•|]\s*)?You:\s*)/i, '');
  return looseNorm(cleaned);
}

/** Word-level overlap detector to catch Talker paraphrases/echoes of a just-committed Thinker paragraph. */
function isNearDuplicateParagraph(prev, curr) {
  const p = looseNorm(prev).replace(/[^\p{L}\p{N}\s]/gu, ' ').replace(/\s+/g, ' ').trim();
  const c = looseNorm(curr).replace(/[^\p{L}\p{N}\s]/gu, ' ').replace(/\s+/g, ' ').trim();
  if (!p || !c) return false;
  if (p === c) return true;
  if (c.length >= 16 && (p.startsWith(c) || p.includes(c))) return true;
  const pWords = p.split(' ').filter((w) => w.length >= 3);
  const cWords = c.split(' ').filter((w) => w.length >= 3);
  if (pWords.length < 4 || cWords.length < 4) return false;
  const pSet = new Set(pWords);
  let shared = 0;
  for (const w of cWords) if (pSet.has(w)) shared++;
  const ratio = shared / cWords.length;
  return ratio >= 0.8 && cWords.length <= pWords.length + 3;
}

const TOOL_ACTIVITY_RE = /^\s*(?:[▸▾▶▼]\s*(?:Thought|Thinking|Working|Tool|Ran|Called|Calling|Read|Reading|Edit|Editing|Search|Searching|Running|Using|jarvis_)|⎿\s*(?:Running|Calling|Waiting|MCP|jarvis_))/i;

/**
 * Merges the current turn's newly rendered 2D screen reply block (`next`) into `prev` without EVER duplicating
 * sentences on reflow/accent corrections or losing lines when a long reply scrolls up past the top of the viewport.
 */
export function mergeAgentTurnText(prev, next) {
  const p = String(prev ?? '').trim();
  const n = String(next ?? '').trim();
  if (!n) return p;
  if (!p) return n;
  if (n === p) return p;
  if (n.startsWith(p)) return n;
  if (p.startsWith(n)) return p; // transient partial erase/redraw — never shrink

  const prevLines = p.split('\n').map((l) => l.trim()).filter(Boolean);
  const nextLines = n.split('\n').map((l) => l.trim()).filter(Boolean);
  if (prevLines.length > 1 && nextLines.length >= 1) {
    // Viewport scrolled up: find longest overlapping suffix of `prevLines` matching a prefix of `nextLines`.
    const maxK = Math.min(prevLines.length - 1, nextLines.length);
    for (let k = maxK; k >= 1; k--) {
      let match = true;
      for (let j = 0; j < k; j++) {
        if (looseNorm(prevLines[prevLines.length - k + j]) !== looseNorm(nextLines[j])) {
          match = false;
          break;
        }
      }
      if (match) {
        return [...prevLines.slice(0, prevLines.length - k), ...nextLines].join('\n');
      }
    }
  }

  // Guard against transient truncation that matches a loose prefix of `prev` (e.g., partial line repaint).
  const lp = looseNorm(p);
  const ln = looseNorm(n);
  if (ln.length < lp.length && lp.startsWith(ln)) return p;

  // In-place accent/punctuation/reflow revision on the 2D screen: replace cleanly (NEVER append duplicate!).
  return n;
}

/** Removes any leading paragraphs already committed/finalized in earlier segments of this turn,
 *  including progressive Talker voice-echo prefixes of the Thinker's just-committed final paragraph. */
function stripCommittedPrefix(turnParas, committed) {
  if (!turnParas.length || !committed.length) return turnParas;
  let rest = turnParas;
  const maxM = Math.min(rest.length, committed.length);
  for (let m = maxM; m >= 1; m--) {
    let allMatch = true;
    for (let j = 0; j < m; j++) {
      if (looseNorm(committed[committed.length - m + j]) !== looseNorm(rest[j])) {
        allMatch = false;
        break;
      }
    }
    if (allMatch) {
      rest = rest.slice(m);
      break;
    }
  }
  // When `agy`'s Talker reads the Thinker's printed answer aloud under the same turn, it streams a progressive
  // prefix or slight paraphrase of the paragraph that was just committed. Suppress that redundant echo!
  while (rest.length && committed.length) {
    const recent = committed.slice(-3);
    const head = rest[0];
    const headNorm = looseNorm(head);
    const isEcho = recent.some((c) => {
      const cNorm = looseNorm(c);
      return (headNorm && cNorm && cNorm.startsWith(headNorm)) || isNearDuplicateParagraph(c, head);
    });
    if (isEcho) rest = rest.slice(1);
    else break;
  }
  return rest;
}

/**
 * Parses a rendered 2D VT screen (`screen.lines()`) plus optional raw chunk & dirty row indices.
 * Unlike stateless `stripAnsi()` parsing, every row read here is already 2D cursor-assembled, eliminating
 * cell-diff tail cutting, chrome/reply concatenation, and redraw duplication.
 */
export function parseAgyScreen(linesInput, rawChunk = '', { dirtyRows = null, cols = DEFAULT_COLS, preVoiceLines = null, mutedRows = null } = {}) {
  const rows = Array.isArray(linesInput)
    ? linesInput.map((l) => String(l ?? ''))
    : String(linesInput ?? '').split('\n');
  const dirtySet = dirtyRows !== null && dirtyRows !== undefined ? new Set(dirtyRows) : null;
  const activeIndices = dirtySet !== null
    ? [...dirtySet].filter((i) => i >= 0 && i < rows.length).sort((a, b) => a - b)
    : rows.map((_, i) => i);
  const activeLines = activeIndices.map((i) => rows[i]);
  const screenText = rows.join('\n');
  const activeText = activeLines.join('\n');
  const rawClean = rawChunk ? stripAnsi(rawChunk) : '';

  const trustPrompt = /Do you trust the contents of this project|Yes,\s*I trust this folder/i.test(screenText);
  const bannerDismiss = /\besc\s+to\s+dismiss\b/i.test(screenText);
  const signingInSplash = /Signing in\.\.\./i.test(screenText) && !/\?\s*for shortcuts/i.test(screenText);
  const promptReady = !trustPrompt && !signingInSplash && (
    /\?\s*for shortcuts/i.test(screenText)
    || /shift\+tab\s+to\s+cycle/i.test(screenText)
    || /Antigravity CLI\s+\d+\.\d+/i.test(screenText)
    || /^\s*>\s*$/m.test(screenText)
  );

  // One-shot / directional signals from newly updated rows (or full screen when dirtyRows is omitted).
  let lastVoiceStartedIdx = -1;
  let lastVoiceStoppedIdx = -1;
  let lastHalfDuplexIdx = -1;
  let lastFullDuplexIdx = -1;
  let lastUnavailableIdx = -1;
  let volumeLevel = null;

  for (let idx = 0; idx < activeIndices.length; idx++) {
    const r = activeIndices[idx];
    const line = rows[r];
    if (!line) continue;
    if (/Started voice chat/i.test(line)) lastVoiceStartedIdx = r;
    if (/Stopped voice chat/i.test(line)) lastVoiceStoppedIdx = r;
    if (/Half duplex:|Half duplex\s+(?:enabled|on|is\s+already)|Duplex mode:\s*off|microphone is muted while the agent speaks/i.test(line)) lastHalfDuplexIdx = r;
    if (/Full duplex:|Full duplex\s+(?:enabled|on|is\s+already)|Duplex mode:\s*on|you can interrupt the agent while it speaks/i.test(line)) lastFullDuplexIdx = r;
    if (/Live mode isn't available in this session|Unknown \/voice option\s+"?(?:duplex|speaker|volume)"?/i.test(line)) lastUnavailableIdx = r;
    const vm = line.match(/Volume:\s*(\d+)%/i);
    if (vm) volumeLevel = Number(vm[1]);
  }

  const voiceStarted = lastVoiceStartedIdx >= 0;
  const voiceStopped = lastVoiceStoppedIdx >= 0 && lastVoiceStoppedIdx >= lastVoiceStartedIdx;
  const halfDuplexConfirmed = lastHalfDuplexIdx >= 0 && lastHalfDuplexIdx >= lastFullDuplexIdx;
  const fullDuplexConfirmed = lastFullDuplexIdx >= 0 && lastFullDuplexIdx > lastHalfDuplexIdx;
  const voiceConfigUnavailable = lastUnavailableIdx >= 0
    && lastUnavailableIdx > lastHalfDuplexIdx
    && lastUnavailableIdx > lastFullDuplexIdx;

  // Live status bar / spinner detection on updated rows (bottom-most Live bar is authoritative over spinners).
  const parseLiveBarLine = (line) => {
    if (/\bmuted\b|\bf6\s+unmute\b/i.test(line)) return { rawState: 'muted', state: 'listening', muted: true };
    if (/\bspeaking\b/i.test(line)) return { rawState: 'speaking', state: 'speaking', muted: false };
    if (/\bthinking\b/i.test(line)) return { rawState: 'thinking', state: 'thinking', muted: false };
    if (/\blistening\b/i.test(line)) return { rawState: 'listening', state: 'listening', muted: false };
    if (/\breconnecting\b/i.test(line)) return { rawState: 'reconnecting', state: 'connecting', muted: null };
    if (/\b(?:starting|connecting)\b/i.test(line)) return { rawState: 'starting', state: 'connecting', muted: null };
    return null;
  };
  const isLiveBarLine = (line) => /●\s*Live\b/i.test(line) || /\bf6\s+(?:mute|unmute)\b|\bf7\s+hang\s+up\b|\besc\s+hang\s+up\b/i.test(line);

  let screenLiveBarRow = -1;
  let screenLiveBarState = null;
  for (let r = 0; r < rows.length; r++) {
    const trimmed = rows[r].trim();
    if (trimmed && isLiveBarLine(trimmed)) {
      const bar = parseLiveBarLine(trimmed);
      if (bar) {
        screenLiveBarRow = r;
        screenLiveBarState = bar;
      }
    }
  }

  let rawState = null;
  let state = null;
  let muted = null;
  let sawActiveLiveBar = false;
  let sawSpinner = false;
  let sawToolActivity = false;
  for (const r of activeIndices) {
    const line = rows[r].trim();
    if (!line) continue;
    if (isLiveBarLine(line)) {
      const bar = parseLiveBarLine(line);
      if (bar) {
        rawState = bar.rawState;
        state = bar.state;
        muted = bar.muted;
        sawActiveLiveBar = true;
      }
    } else if (/^[\u2800-\u28ff]\s*(?:Generating|Thinking)/i.test(line) || /^(?:Generating|Thinking)\.{2,3}$/i.test(line)) {
      sawSpinner = true;
    } else if (TOOL_ACTIVITY_RE.test(rows[r])) {
      sawToolActivity = true;
    }
  }
  // Check visible rows for any active Braille spinner or tool-execution indicator so `quiet()` never drops mid-tool.
  let hasScreenSpinner = sawSpinner;
  let hasScreenTool = sawToolActivity;
  for (let r = Math.max(0, rows.length - 14); r < rows.length; r++) {
    const raw = rows[r];
    if (!raw || !raw.trim()) continue;
    if (isGeneratingLine(raw)) hasScreenSpinner = true;
    if (TOOL_ACTIVITY_RE.test(raw)) hasScreenTool = true;
  }
  const toolBusy = hasScreenSpinner || sawToolActivity;
  // Only emit `thinking` from a Braille `Generating...` spinner when the Live bar itself isn't already `speaking`/`muted`.
  if (!sawActiveLiveBar && (sawSpinner || sawToolActivity)) {
    const barBlocksSpinner = screenLiveBarRow >= 0 && (screenLiveBarState?.rawState === 'speaking' || screenLiveBarState?.rawState === 'muted');
    if (!barBlocksSpinner) {
      rawState = 'thinking';
      state = 'thinking';
    }
  }
  if (voiceStarted && !state) {
    rawState = 'starting';
    state = 'connecting';
  }

  // Identify the bottom live input box (bordered `────` + `> ...` + optional `────` followed only by chrome/blanks)
  // so wrapped user draft text inside the box never leaks into agent captions.
  const inputBoxRows = findInputBoxRows(rows);

  // Extract complete `You:` user caption blocks (joining wrapped continuation rows cleanly).
  const youBlocks = [];
  const userCaptionRowSet = new Set();
  for (let r = 0; r < rows.length; r++) {
    if (inputBoxRows.has(r) || userCaptionRowSet.has(r)) continue;
    const rawLine = rows[r];
    if (!rawLine || /^\s*>/.test(rawLine) || /You are currently not signed in/i.test(rawLine)) continue;
    const m = rawLine.match(/(?:^|[·•|]\s*)You:\s*(.*)$/i);
    if (!m) continue;

    let firstPart = m[1];
    let hasTerminator = false;
    const termIdx = firstPart.search(LIVE_BAR_SUFFIX_RE);
    if (termIdx >= 0) {
      firstPart = firstPart.slice(0, termIdx);
      hasTerminator = true;
    }
    const isFooterBar = /●\s*Live\b/i.test(rawLine) || hasTerminator;
    const colonIdx = rawLine.toLowerCase().indexOf('you:');
    let youTextCol = colonIdx >= 0 ? colonIdx + 4 : 0;
    while (youTextCol < rawLine.length && rawLine[youTextCol] === ' ') youTextCol++;

    const parts = [firstPart.replace(/[·•\s]+$/g, '').trim()];
    const blockRows = [r];
    let footerFlag = isFooterBar;

    if (!hasTerminator) {
      for (let k = r + 1; k < rows.length && k <= r + 4; k++) {
        if (inputBoxRows.has(k)) break;
        const rawNext = rows[k];
        const trimmedNext = rawNext.trim();
        if (!trimmedNext) break;
        if (/^\s*(?:[·•|]\s*)?You:/i.test(rawNext)) break;
        if (/^\s*(?:[>⎿┃▸▾▶▼●◆✦]|(?:Agent|Gemini|Jarvis|Assistant):)/i.test(rawNext)) break;
        if (BORDER_LINE_RE.test(trimmedNext)) break;

        const nextTermIdx = trimmedNext.search(LIVE_BAR_SUFFIX_RE);
        if (nextTermIdx >= 0) {
          const tail = trimmedNext.slice(0, nextTermIdx).replace(/[·•\s]+$/g, '').trim();
          if (tail) parts.push(tail);
          blockRows.push(k);
          footerFlag = true;
          break;
        }
        if (isChromeLine(rawNext)) break;

        const prevRow = rows[k - 1];
        const prevTrimmed = prevRow.trim();
        const leadingSpaces = rawNext.match(/^(\s*)/)[1].length;
        const nearWrapWidth = prevRow.length >= Math.min(cols - 20, 58);
        const alignedToYou = youTextCol >= 4 && leadingSpaces >= youTextCol - 1;
        const prevUnfinished = !/[.!?…]["')»]?$/.test(prevTrimmed);
        const nextLower = /^[a-zà-öø-ÿ0-9,;)]/.test(trimmedNext);
        if (nearWrapWidth || alignedToYou || (prevUnfinished && nextLower)) {
          parts.push(trimmedNext);
          blockRows.push(k);
        } else {
          break;
        }
      }
    }

    const joined = parts.filter(Boolean).join(' ').replace(/\s+/g, ' ').replace(/[·•\s]+$/g, '').trim();
    if (joined) {
      youBlocks.push({ text: joined, startRow: r, rows: blockRows, isFooterBar: footerFlag });
      for (const br of blockRows) userCaptionRowSet.add(br);
    }
  }

  const activeYou = youBlocks.length ? youBlocks[youBlocks.length - 1] : null;
  const userCaption = activeYou ? activeYou.text : null;
  const userCaptionStartRow = activeYou ? activeYou.startRow : -1;
  const userCaptionTouched = !activeYou
    ? false
    : (dirtySet === null || activeYou.rows.some((r) => dirtySet.has(r)));

  // Extract rendered assistant reply paragraphs from the conversation region after `Started voice chat`
  // and after the latest turn boundary (`You:` or history `> <prompt>`) preceding the reply.
  let sessionStartRow = 0;
  for (let r = 0; r < rows.length; r++) {
    if (/Started voice chat/i.test(rows[r])) sessionStartRow = r + 1;
  }

  const turnBoundaryRows = [];
  const candidateReplyRows = [];
  let inThoughtBlock = false;
  for (let r = sessionStartRow; r < rows.length; r++) {
    if (inputBoxRows.has(r)) continue;
    const rawLine = rows[r];
    if (userCaptionRowSet.has(r)) {
      inThoughtBlock = false;
      turnBoundaryRows.push(r);
      continue;
    }
    if (/^\s*>\s*\S/.test(rawLine)) {
      inThoughtBlock = false;
      turnBoundaryRows.push(r);
      // Skip contiguous 2-space-indented wrapped continuation lines of the submitted user prompt
      // (real `agy` always puts a blank row between a wrapped user prompt and the assistant reply).
      while (
        r + 1 < rows.length
        && !inputBoxRows.has(r + 1)
        && !userCaptionRowSet.has(r + 1)
        && /^\s{2,}\S/.test(rows[r + 1])
        && !isChromeLine(rows[r + 1])
        && !EXPLICIT_ASSISTANT_PREFIX_RE.test(rows[r + 1])
      ) {
        r += 1;
        turnBoundaryRows.push(r);
      }
      continue;
    }
    const rawTrimmed = rawLine.trim();
    if (!rawTrimmed) {
      inThoughtBlock = false;
      continue;
    }
    // Dimmed / italic / muted-gray rows are Thinker internal reasoning or tool chrome — never speech captions.
    if (Array.isArray(mutedRows) && mutedRows[r]) {
      inThoughtBlock = true;
      continue;
    }
    if (/^\s*(?:[▸▾▶▼]\s*)?(?:Thought|Thinking)\b/i.test(rawLine)) {
      inThoughtBlock = true;
      continue;
    }
    if (preVoiceLines && preVoiceLines.has(rawTrimmed)) continue;
    if (isChromeLine(rawLine)) continue;
    const explicitPrefix = rawLine.match(/^\s*(?:[●◆✦]\s+|(?:Agent|Gemini|Jarvis|Assistant):\s*)(.+)$/);
    const indented = /^\s{2,}\S/.test(rawLine);
    if (explicitPrefix) {
      inThoughtBlock = false;
    } else if (inThoughtBlock && indented) {
      continue;
    }
    if (!explicitPrefix && !indented) continue;
    const text = (explicitPrefix ? explicitPrefix[1] : rawLine).trim();
    if (!text || isChromeLine(text)) continue;
    if (preVoiceLines && preVoiceLines.has(text)) continue;
    candidateReplyRows.push({ row: r, raw: rawLine, text, explicit: Boolean(explicitPrefix) });
  }

  let agentBoundaryRow = -1;
  let agentBoundaryText = '';
  let scopedRows = candidateReplyRows;
  if (candidateReplyRows.length) {
    const lastReplyRow = candidateReplyRows[candidateReplyRows.length - 1].row;
    for (const br of turnBoundaryRows) {
      if (br < lastReplyRow) agentBoundaryRow = br;
    }
    if (agentBoundaryRow >= 0) {
      agentBoundaryText = normalizeBoundaryKey(rows[agentBoundaryRow]);
      scopedRows = candidateReplyRows.filter((item) => item.row > agentBoundaryRow);
    }
  }

  // Group consecutive soft-wrapped lines into clean paragraphs while keeping separate sentences/paragraphs intact.
  const rawParagraphs = [];
  let prevItem = null;
  for (const item of scopedRows) {
    if (!rawParagraphs.length) {
      rawParagraphs.push({ text: item.text, startRow: item.row, endRow: item.row });
      prevItem = item;
      continue;
    }
    const adjacent = item.row === prevItem.row + 1;
    const isListItem = /^[-*•]\s+|^\d+[.)]\s+/.test(item.text);
    const prevEndsSentence = /[.!?…:]["')»]?$/.test(prevItem.text);
    const prevShortLine = prevItem.raw.length < Math.min(cols - 22, 62);
    const currStartsLower = /^[a-zà-öø-ÿ]/.test(item.text);

    const isSoftWrap = adjacent && !item.explicit && !isListItem && !(prevEndsSentence && prevShortLine && !currStartsLower);
    if (isSoftWrap) {
      const last = rawParagraphs[rawParagraphs.length - 1];
      last.text = `${last.text} ${item.text}`.replace(/\s+/g, ' ').trim();
      last.endRow = item.row;
    } else {
      rawParagraphs.push({ text: item.text, startRow: item.row, endRow: item.row });
    }
    prevItem = item;
  }

  // Deduplicate repainted identical paragraphs and progressive Talker voice echoes of the Thinker's printed reply.
  const paragraphs = [];
  let prevParaEndRow = -1;
  for (const para of rawParagraphs) {
    if (paragraphs.length) {
      const prevNorm = looseNorm(paragraphs[paragraphs.length - 1]);
      const currNorm = looseNorm(para.text);
      if (currNorm && currNorm === prevNorm) {
        prevParaEndRow = para.endRow;
        continue;
      }
      if (currNorm && para.startRow > prevParaEndRow + 1 && (prevNorm.startsWith(currNorm) || isNearDuplicateParagraph(paragraphs[paragraphs.length - 1], para.text))) {
        prevParaEndRow = para.endRow;
        continue;
      }
    }
    paragraphs.push(para.text);
    prevParaEndRow = para.endRow;
  }

  const agentTouched = !scopedRows.length
    ? false
    : (dirtySet === null || scopedRows.some((it) => dirtySet.has(it.row) || dirtySet.has(it.row + 1)));

  const error = detectError(activeText) ?? (rawClean ? detectError(rawClean) : null);

  return {
    clean: screenText,
    activeText,
    promptReady,
    trustPrompt,
    bannerDismiss,
    voiceStarted,
    voiceStopped,
    halfDuplexConfirmed,
    fullDuplexConfirmed,
    voiceConfigUnavailable,
    volumeLevel,
    rawState,
    state,
    muted,
    userCaption,
    userCaptionStartRow,
    userCaptionTouched,
    agentBoundaryRow,
    agentBoundaryText,
    agentLines: paragraphs,
    agentTouched,
    toolBusy,
    hasSpinner: hasScreenSpinner,
    hasToolLine: hasScreenTool,
    error,
  };
}

// Process-wide tracking so no orphan `agy`/`python3` process or temp image dir can ever survive Node exit/SIGTERM.
// Track non-zero `agy` playback volume across volume-gated previews so an interrupted preview can never leave
// `~/.gemini/antigravity-cli/settings.json` stuck at `volume: 0`.
let lastKnownNonZeroVolume = 100;
let previewVolumeDirty = false;

function readSavedAgyVolume(envObj = process.env) {
  try {
    const home = envObj?.HOME || os.homedir();
    if (!home) return lastKnownNonZeroVolume;
    const raw = fs.readFileSync(path.join(home, '.gemini', 'antigravity-cli', 'settings.json'), 'utf8');
    const parsed = JSON.parse(raw);
    const vol = Number(parsed?.voice?.volume);
    if (Number.isFinite(vol) && vol > 0 && vol <= 100) {
      lastKnownNonZeroVolume = Math.round(vol);
      return lastKnownNonZeroVolume;
    }
  } catch {}
  return lastKnownNonZeroVolume;
}

function readSavedAgyDuplex(envObj = process.env) {
  try {
    const home = envObj?.HOME || os.homedir();
    if (!home) return true;
    const raw = fs.readFileSync(path.join(home, '.gemini', 'antigravity-cli', 'settings.json'), 'utf8');
    const parsed = JSON.parse(raw);
    if (typeof parsed?.voice?.fullDuplex === 'boolean') return parsed.voice.fullDuplex;
  } catch {}
  return true;
}

const activeRunners = new Set();
const tempDirs = new Set();
let exitHooked = false;

function killGroupSafe(pid, sig) {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return;
  try { process.kill(-pid, sig); } catch {}
  try { process.kill(pid, sig); } catch {}
}

function cleanupAllSync() {
  for (const r of [...activeRunners]) {
    activeRunners.delete(r);
    try { r.emergencyStop(); } catch {}
  }
  for (const dir of [...tempDirs]) {
    tempDirs.delete(dir);
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
}

function hookProcessCleanup() {
  if (exitHooked) return;
  exitHooked = true;
  process.on('exit', cleanupAllSync);
  for (const sig of ['SIGTERM', 'SIGINT']) {
    process.on(sig, cleanupAllSync);
  }
}

/**
 * Creates a Local Antigravity Gemini Live brain (`agy /voice live` in a real PTY) compatible with createLiveCall.
 * Options:
 *   emit(event)     - receives state / turn / caption / error events
 *   agy             - { bin, args } from resolveAgy() (optional; auto-resolved if omitted)
 *   cwd             - working directory for `agy` (defaults to ~/Jarvis or process.cwd())
 *   duplex          - boolean or () => boolean: full duplex interruptible voice (default true = Full Duplex; set false for Half Duplex)
 *   voice           - string or () => string: optional `/voice speaker <name>` voice ('' = default)
 *   system          - string or () => string (optional; kept for createLiveBrain parity)
 *   allowActions    - boolean or () => boolean: passes `--dangerously-skip-permissions` only when true
 *   uiLang          - 'pt-BR' | 'en' | () => string (also accepts defaultLang)
 *   pythonBin       - override path to python3 binary (for tests)
 *   spawnImpl       - override child_process.spawn (for unit tests without real PTY)
 *   env             - optional base environment object
 *   settleMs / cmdGapMs / promptTimeoutMs / voiceFallbackMs / connectTimeoutMs / stopGraceMs / killGraceMs
 */
export function createAntigravityLive({
  emit,
  agy,
  cwd,
  duplex = true,
  voice = '',
  system, // eslint-disable-line no-unused-vars
  contextSummary, // eslint-disable-line no-unused-vars
  allowActions = false,
  effort = 'low',
  model = '',
  speed = 1,
  resumeConversationId = '',
  useSettingsFlag = true,
  timeZone,
  uiLang,
  defaultLang = 'pt-BR',
  pool = null,
  warmHandle = null,
  rewarmDelayMs = DEFAULT_REWARM_DELAY_MS,
  pythonBin,
  spawnImpl = spawn,
  env,
  settleMs = 800,
  cmdGapMs = DEFAULT_CMD_GAP_MS,
  promptTimeoutMs = 4_000,
  voiceFallbackMs = 3_000,
  connectTimeoutMs = 15_000,
  primeAbortSettleMs = 350,
  stopGraceMs = 300,
  killGraceMs = 450,
  maxVoiceReconnects = 2,
} = {}) {
  let state = 'closed';
  let isMuted = false;
  let started = false;
  let stopped = false;
  let child = null;
  let agyPid = null;
  let teardownChild = null;
  let teardownAgyPid = null;
  let forceKillTimer = null;
  let phase = 'idle'; // idle | boot | configuring | waiting_config | aborting_prime | starting_live | live | stopping
  let trustAccepted = false;
  let voiceActive = false;
  let liveReady = false;
  let desiredDuplex = true;
  let settingsApplied = false;
  let duplexConfirmed = false;
  let speakerConfirmed = false;
  let configuredVoice = '';
  let voiceConfigUnavailable = false;
  let configRetries = 0;
  let configWaitTimer = null;
  let liveStartRetries = 0;
  let liveRetryTimer = null;
  let voiceReconnects = 0;
  let toolBusyNow = false;
  let finalizeTimer = null;
  let recentOutput = '';
  let stderrTail = '';
  let screen = createVtScreen(DEFAULT_ROWS, DEFAULT_COLS);

  // Caption & turn tracking (2D VT screen source-of-truth: zero cell-diff cutting, zero redraw duplication).
  let userTurnActive = false;
  let lastUserCaption = '';
  let lastUserCaptionRow = -1;
  let lastFinalizedUserCaption = '';
  let lastFinalizedUserRow = -1;
  let lastFinalizedUserAt = 0;
  let currentAgentText = '';
  let lastCommittedBoundaryText = '';
  let syncFlushTimer = null;
  let pendingSyncDirty = new Set();
  let pendingSyncRaw = '';
  const preVoiceLines = new Set();
  const committedAgentParagraphs = []; // paragraphs finalized in earlier turns/segments of this call
  const sentEchoes = []; // lines we typed into agy so we never echo them back as Jarvis captions

  // Pending images & notes while connecting or busy.
  let imgDir = null;
  let imgSeq = 0;
  const pendingImages = [];
  const pendingNotes = [];
  const timers = new Set();

  const langNow = () => (val(uiLang) ?? val(defaultLang) ?? 'pt-BR');
  const tzNow = () => resolveTimeZone(val(timeZone));
  const setTimer = (fn, ms) => {
    const t = setTimeout(() => { timers.delete(t); fn(); }, ms);
    t.unref?.();
    timers.add(t);
    return t;
  };
  const clearTimers = () => {
    for (const t of timers) clearTimeout(t);
    timers.clear();
    if (configWaitTimer) { clearTimeout(configWaitTimer); configWaitTimer = null; }
    if (liveRetryTimer) { clearTimeout(liveRetryTimer); liveRetryTimer = null; }
    if (syncFlushTimer) { clearTimeout(syncFlushTimer); syncFlushTimer = null; }
    if (finalizeTimer) { clearTimeout(finalizeTimer); finalizeTimer = null; }
  };

  const trackSentEcho = (line) => {
    const clean = String(line ?? '').trim();
    if (!clean) return;
    sentEchoes.push(clean);
    if (sentEchoes.length > 20) sentEchoes.shift();
  };

  const isSentEcho = (line) => {
    const t = line.trim();
    if (!t) return false;
    // Match exact sent echo, wrapped leading prefix of a long sent prompt, or text containing a temp shot path;
    // NEVER match an arbitrary trailing substring (e.g. "A capital do Brasil é Brasília." inside "Diga apenas: ...").
    return sentEchoes.some((s) => t === s || t.startsWith(s) || (t.length >= 16 && s.startsWith(t)));
  };

  const sendOp = (obj) => {
    if (!child || !child.stdin || child.stdin.destroyed || child.stdin.writableEnded) return false;
    try {
      child.stdin.write(`${JSON.stringify(obj)}\n`);
      return true;
    } catch { return false; }
  };

  const writePty = (data) => sendOp({ op: 'write', data });

  const setState = (next, extra = {}) => {
    if (stopped && next !== 'closed') return;
    const prev = state;
    const mutedChanged = typeof extra.muted === 'boolean' && extra.muted !== isMuted;
    if (typeof extra.muted === 'boolean') isMuted = extra.muted;
    if (next === prev && !mutedChanged) return;
    state = next;
    emit?.({ type: 'state', state: next, ...(typeof extra.muted === 'boolean' ? { muted: extra.muted } : {}) });
    if (next === 'listening') flushPending();
  };

  const finalizeUserCaption = () => {
    if (!userTurnActive) return;
    userTurnActive = false;
    if (lastUserCaption) {
      lastFinalizedUserCaption = lastUserCaption;
      lastFinalizedUserRow = lastUserCaptionRow;
      lastFinalizedUserAt = Date.now();
      emit?.({ type: 'caption', who: 'user', text: lastUserCaption, done: true });
    }
    lastUserCaption = '';
    lastUserCaptionRow = -1;
  };

  const finalizeAgentCaption = () => {
    if (finalizeTimer) { clearTimeout(finalizeTimer); finalizeTimer = null; }
    if (!currentAgentText) return;
    const final = currentAgentText;
    currentAgentText = '';
    for (const para of final.split('\n').map((x) => x.trim()).filter(Boolean)) {
      committedAgentParagraphs.push(para);
      if (committedAgentParagraphs.length > 60) committedAgentParagraphs.shift();
    }
    emit?.({ type: 'caption', who: 'jarvis', text: final, done: true });
  };

  const scheduleFinalizeAgent = () => {
    if (!currentAgentText || toolBusyNow) return;
    // Fast unit tests (cmdGapMs <= 20) finalize synchronously; real TUI debounces brief speaking<->listening flickers.
    const debounceMs = cmdGapMs <= 20 ? 0 : 350;
    if (debounceMs <= 0) {
      finalizeAgentCaption();
      return;
    }
    if (finalizeTimer) clearTimeout(finalizeTimer);
    finalizeTimer = setTimeout(() => {
      finalizeTimer = null;
      if (!stopped && !toolBusyNow && state === 'listening' && currentAgentText) {
        finalizeAgentCaption();
      }
    }, debounceMs);
    finalizeTimer.unref?.();
  };

  const cleanupImgDir = () => {
    if (!imgDir) return;
    const dir = imgDir;
    imgDir = null;
    tempDirs.delete(dir);
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  };

  const writeShotPrompt = (filePath) => {
    const text = langNow() === 'pt-BR'
      ? `${filePath} Veja esta captura de tela que acabei de destacar.`
      : `${filePath} Look at this screenshot I just highlighted.`;
    trackSentEcho(text);
    trackSentEcho(filePath);
    writePty(text);
    setTimer(() => { if (!stopped) writePty('\r'); }, Math.min(80, cmdGapMs));
  };

  const writeNoteText = (text) => {
    const clean = String(text ?? '').replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 500);
    if (!clean) return;
    trackSentEcho(clean);
    writePty(clean);
    setTimer(() => { if (!stopped) writePty('\r'); }, Math.min(80, cmdGapMs));
  };

  const flushPending = () => {
    if (stopped || !voiceActive) return;
    while (pendingImages.length) {
      const fp = pendingImages.shift();
      writeShotPrompt(fp);
    }
    if (state === 'listening') {
      while (pendingNotes.length) {
        const note = pendingNotes.shift();
        writeNoteText(note);
      }
    }
  };

  const triggerError = (reason, message) => {
    if (stopped) return;
    const msg = String(message ?? '').trim() || 'Antigravity Live stopped unexpectedly.';
    emit?.({ type: 'error', reason, message: msg });
    stop();
  };

  const sendSlashCmd = (cmd, onDone = null) => {
    if (stopped) return;
    writePty(KEY_CTRL_U);
    setTimer(() => {
      if (stopped) return;
      trackSentEcho(cmd);
      writePty(cmd);
      setTimer(() => {
        if (stopped) return;
        writePty('\r');
        if (onDone) setTimer(() => { if (!stopped) onDone(); }, cmdGapMs);
      }, cmdGapMs);
    }, cmdGapMs);
  };

  const triggerVoiceStart = () => {
    if (stopped || voiceActive) return;
    if (configWaitTimer) { clearTimeout(configWaitTimer); configWaitTimer = null; }
    phase = 'starting_live';
    writePty(KEY_F6);
    // Fallback: if F6 didn't start voice chat (e.g. a popup absorbed it), send Ctrl+U + `/voice live\r` once.
    setTimer(() => {
      if (!stopped && !voiceActive && phase === 'starting_live') {
        writePty(KEY_ESC);
        setTimer(() => {
          if (!stopped && !voiceActive && phase === 'starting_live') {
            sendSlashCmd('/voice live');
          }
        }, Math.min(100, cmdGapMs));
      }
    }, voiceFallbackMs);
  };

  const startLiveSequence = ({ retry = false, delayMs = settleMs } = {}) => {
    if (stopped || phase === 'starting_live' || phase === 'live') return;
    if (!retry && (phase === 'configuring' || phase === 'waiting_config')) return;
    if (configWaitTimer) { clearTimeout(configWaitTimer); configWaitTimer = null; }
    phase = 'configuring';
    voiceConfigUnavailable = false;

    const steps = [];
    const pushSlash = (cmd) => {
      steps.push(() => writePty(KEY_CTRL_U));
      steps.push(() => { trackSentEcho(cmd); writePty(cmd); });
      steps.push(() => writePty('\r'));
    };
    // Dismiss any startup notice banner (`esc to dismiss`) safely once prompt is ready.
    if (!retry) steps.push(() => writePty(KEY_ESC));

    if (previewVolumeDirty) {
      pushSlash(`/voice volume ${lastKnownNonZeroVolume}`);
    }

    desiredDuplex = val(duplex) !== false;
    configuredVoice = normalizeAgyVoice(val(voice));
    if (settingsApplied) {
      duplexConfirmed = true;
      speakerConfirmed = true;
    } else {
      if (!(retry && duplexConfirmed)) {
        pushSlash(desiredDuplex ? '/voice duplex on' : '/voice duplex off');
      }
      if (configuredVoice && !(retry && speakerConfirmed)) {
        pushSlash(`/voice speaker ${configuredVoice}`);
      }
    }

    const effectiveDelay = (!retry && settingsApplied && !previewVolumeDirty)
      ? Math.min(delayMs, 120)
      : delayMs;

    const finishConfig = () => {
      if (stopped || voiceActive) return;
      const needsDuplexProof = !duplexConfirmed;
      if (!needsDuplexProof && !voiceConfigUnavailable) {
        triggerVoiceStart();
        return;
      }
      phase = 'waiting_config';
      const confirmWaitMs = Math.min(550, Math.max(25, cmdGapMs * 3));
      configWaitTimer = setTimeout(() => {
        configWaitTimer = null;
        if (stopped || voiceActive || phase !== 'waiting_config') return;
        if ((!duplexConfirmed || voiceConfigUnavailable) && configRetries < 2) {
          configRetries += 1;
          const retryDelay = voiceConfigUnavailable
            ? Math.min(800, Math.max(25, cmdGapMs * 4))
            : Math.min(350, Math.max(20, cmdGapMs * 2));
          phase = 'retrying';
          startLiveSequence({ retry: true, delayMs: retryDelay });
          return;
        }
        triggerVoiceStart();
      }, confirmWaitMs);
      configWaitTimer.unref?.();
    };

    const runStep = (idx) => {
      if (stopped) return;
      if (idx < steps.length) {
        steps[idx]();
        setTimer(() => runStep(idx + 1), cmdGapMs);
      } else {
        finishConfig();
      }
    };
    setTimer(() => runStep(0), effectiveDelay);
  };

  const processScreen = (dirtyRows, rawChunk) => {
    if (stopped) return;
    const screenLines = screen.lines();
    const parsed = parseAgyScreen(screenLines, rawChunk, {
      dirtyRows,
      cols: screen.cols,
      preVoiceLines: liveReady ? preVoiceLines : null,
      mutedRows: screen.rowMuted(),
    });
    if (parsed.activeText) {
      recentOutput = (recentOutput + '\n' + parsed.activeText).slice(-4000);
    }

    // Record all lines seen before Live is ready so full-screen TUI repaints of startup warnings never leak as captions.
    if (!liveReady) {
      for (const l of screenLines) {
        addPreVoiceLine(preVoiceLines, l);
      }
    }

    // 1. Fatal error text inside TUI.
    if (parsed.error) {
      return triggerError(parsed.error.reason, parsed.error.message);
    }

    // While aborting an in-flight pre-voice priming turn (Esc sent, waiting primeAbortSettleMs before F6),
    // ignore trailing pre-voice spinner/text frames so they never prematurely flip voiceActive/liveReady.
    if (phase === 'aborting_prime') {
      return;
    }

    // 2. Startup workspace trust prompt (`Do you trust the contents of this project?`).
    if (phase === 'boot' && parsed.trustPrompt && !trustAccepted) {
      trustAccepted = true;
      writePty('\r');
      return;
    }

    // 3. Track voice config confirmations (Half/Full duplex, speaker, volume) & retry signals.
    if (desiredDuplex === false && parsed.halfDuplexConfirmed) duplexConfirmed = true;
    else if (desiredDuplex === true && parsed.fullDuplexConfirmed) duplexConfirmed = true;
    if (configuredVoice && new RegExp(`Voice(?: set to| is already|:)\\s+${configuredVoice}\\b`, 'i').test(parsed.activeText)) {
      speakerConfirmed = true;
    }
    if (parsed.volumeLevel && parsed.volumeLevel > 0) {
      previewVolumeDirty = false;
      lastKnownNonZeroVolume = parsed.volumeLevel;
    }
    if ((phase === 'configuring' || phase === 'waiting_config') && parsed.voiceConfigUnavailable) {
      voiceConfigUnavailable = true;
    }
    if (phase === 'waiting_config' && duplexConfirmed && !voiceConfigUnavailable) {
      triggerVoiceStart();
    } else if (phase === 'starting_live' && !voiceActive && parsed.voiceConfigUnavailable && liveStartRetries < 4 && !liveRetryTimer) {
      liveStartRetries += 1;
      liveRetryTimer = setTimer(() => {
        liveRetryTimer = null;
        if (!stopped && !voiceActive && phase === 'starting_live') {
          writePty(KEY_F6);
        }
      }, Math.min(450, Math.max(25, cmdGapMs * 3)));
    }

    // 4. Startup prompt readiness -> configure duplex/voice -> F6.
    if (phase === 'boot' && (parsed.promptReady || parsed.bannerDismiss)) {
      startLiveSequence();
    }

    // 4b. Voice started / stopped markers.
    if (parsed.voiceStarted) {
      voiceActive = true;
      phase = 'live';
    }
    if (parsed.voiceStopped) {
      if (voiceActive && phase !== 'stopping') {
        finalizeUserCaption();
        finalizeAgentCaption();
        if (voiceReconnects < maxVoiceReconnects) {
          voiceReconnects += 1;
          voiceActive = false;
          toolBusyNow = false;
          phase = 'starting_live';
          setState('connecting');
          const backoffMs = cmdGapMs <= 20 ? Math.max(10, cmdGapMs * 2) : Math.min(1500, 600 * voiceReconnects);
          setTimer(() => {
            if (!stopped && !voiceActive && phase === 'starting_live') {
              writePty(KEY_F6);
            }
          }, backoffMs);
          return;
        }
        return triggerError('dropped', 'Antigravity voice chat ended.');
      }
      return;
    }

    // 5. User speech caption (`You: ...`, full 2D grid row + wrapped continuation) & `turn` event.
    if (parsed.userCaption && parsed.userCaptionTouched) {
      voiceActive = true;
      liveReady = true;
      phase = 'live';
      const txt = parsed.userCaption;
      const txtNorm = looseNorm(txt);
      const prevFinalNorm = looseNorm(lastFinalizedUserCaption);
      const isNewTurnBelow = parsed.userCaptionStartRow > lastFinalizedUserRow && lastFinalizedUserRow >= 0;
      // Ignore post-finalization ASR drift / prefix redraws of the exact same utterance so we don't inflate turns.
      const isEchoOfJustFinalized = !userTurnActive && prevFinalNorm && (
        txtNorm === prevFinalNorm
        || (!isNewTurnBelow && (prevFinalNorm.startsWith(txtNorm) || txtNorm.startsWith(prevFinalNorm)))
        || (Date.now() - lastFinalizedUserAt < 1800 && (prevFinalNorm.includes(txtNorm) || txtNorm.includes(prevFinalNorm)))
      );
      if (txt !== lastUserCaption && !isEchoOfJustFinalized) {
        if (!userTurnActive) {
          finalizeAgentCaption();
          userTurnActive = true;
          lastFinalizedUserCaption = '';
          lastFinalizedUserRow = -1;
          emit?.({ type: 'turn' });
        }
        lastUserCaption = txt;
        lastUserCaptionRow = parsed.userCaptionStartRow;
        emit?.({ type: 'caption', who: 'user', text: txt, done: false });
      }
    } else if (!parsed.userCaption && !userTurnActive && lastFinalizedUserCaption) {
      // Transient footer-bar `You:` cleared after finalization -> allow same short phrase in next turn.
      lastFinalizedUserCaption = '';
      lastFinalizedUserRow = -1;
    }

    // 6. State transitions (`connecting` | `listening` | `thinking` | `speaking` | muted).
    toolBusyNow = Boolean(parsed.toolBusy);
    if (parsed.state) {
      if (!(parsed.state === 'connecting' && liveReady && parsed.rawState !== 'reconnecting')) {
        if (parsed.state !== 'connecting') {
          voiceActive = true;
          liveReady = true;
          voiceReconnects = 0;
          phase = 'live';
        }
        if (parsed.state === 'thinking' || parsed.state === 'speaking') {
          if (finalizeTimer) { clearTimeout(finalizeTimer); finalizeTimer = null; }
          finalizeUserCaption();
        }
        if (parsed.state === 'listening' && !toolBusyNow && (state === 'speaking' || state === 'thinking' || currentAgentText)) {
          scheduleFinalizeAgent();
        }
        setState(parsed.state, parsed.muted !== null ? { muted: parsed.muted } : {});
      }
    }

    // 7. Assistant reply paragraphs from 2D VT screen (zero cell-diff cuts, zero redraw duplication).
    if (liveReady && parsed.agentTouched && parsed.agentLines.length) {
      if (parsed.agentBoundaryText && parsed.agentBoundaryText !== lastCommittedBoundaryText) {
        // Only reset dedup history when the normalized boundary text genuinely changed (ignoring 1 Hz Live clock ticks).
        if (!lastCommittedBoundaryText || !parsed.agentBoundaryText.startsWith(lastCommittedBoundaryText)) {
          committedAgentParagraphs.length = 0;
        }
        lastCommittedBoundaryText = parsed.agentBoundaryText;
      }
      let turnParas = parsed.agentLines.filter((line) => !preVoiceLines.has(line) && !isSentEcho(line));
      turnParas = stripCommittedPrefix(turnParas, committedAgentParagraphs);
      const deduped = [];
      for (const para of turnParas) {
        if (deduped.length && (looseNorm(deduped[deduped.length - 1]) === looseNorm(para) || isNearDuplicateParagraph(deduped[deduped.length - 1], para))) continue;
        deduped.push(para);
      }
      const renderedTurn = deduped.join('\n');
      if (renderedTurn) {
        if (finalizeTimer) { clearTimeout(finalizeTimer); finalizeTimer = null; }
        finalizeUserCaption();
        const merged = mergeAgentTurnText(currentAgentText, renderedTurn);
        if (merged && merged !== currentAgentText) {
          currentAgentText = merged;
          emit?.({ type: 'caption', who: 'jarvis', text: currentAgentText, done: false });
        }
      }
    }
  };

  const handleChunk = (rawChunk) => {
    if (stopped) return;
    screen.write(rawChunk);
    for (const r of screen.dirtyRows()) pendingSyncDirty.add(r);
    pendingSyncRaw = pendingSyncRaw ? `${pendingSyncRaw}${rawChunk}` : String(rawChunk ?? '');
    if (screen.inSyncUpdate) {
      // Wait for synchronized output end (`\x1b[?2026l`) so we never parse a half-scrolled frame.
      if (!syncFlushTimer) {
        syncFlushTimer = setTimeout(() => {
          syncFlushTimer = null;
          if (stopped) return;
          const dirty = [...pendingSyncDirty];
          const raw = pendingSyncRaw;
          pendingSyncDirty = new Set();
          pendingSyncRaw = '';
          processScreen(dirty, raw);
        }, 40);
        syncFlushTimer.unref?.();
      }
      return;
    }
    if (syncFlushTimer) { clearTimeout(syncFlushTimer); syncFlushTimer = null; }
    const dirty = [...pendingSyncDirty];
    const raw = pendingSyncRaw;
    pendingSyncDirty = new Set();
    pendingSyncRaw = '';
    processScreen(dirty, raw);
  };

  const runnerHandle = {
    emergencyStop() {
      const c = child ?? teardownChild;
      const ap = agyPid ?? teardownAgyPid;
      child = null;
      agyPid = null;
      teardownChild = null;
      teardownAgyPid = null;
      clearTimeout(forceKillTimer);
      forceKillTimer = null;
      clearTimers();
      try { c?.stdin?.write('{"op":"stop"}\n'); } catch {}
      try { c?.stdin?.end(); } catch {}
      if (ap) killGroupSafe(ap, 'SIGTERM');
      try { c?.kill('SIGTERM'); } catch {}
      cleanupImgDir();
    },
  };

  let claimedWarm = false;
  let adoptedPrimed = false;

  async function start() {
    if (started || stopped) return;
    started = true;
    phase = 'boot';
    setState('connecting');

    const resolvedAgy = val(agy) ?? resolveAgy(env ?? process.env);
    const bin = resolvedAgy?.bin || 'agy';
    const preArgs = Array.isArray(resolvedAgy?.args) ? resolvedAgy.args : [];
    const allow = !!val(allowActions);
    const dup = val(duplex) !== false;
    const chosenVoice = normalizeAgyVoice(val(voice));
    const eff = val(effort);
    const mod = typeof val(model) === 'string' ? val(model).trim() : '';
    const spd = Number(val(speed)) || 1;
    const resumeId = typeof val(resumeConversationId) === 'string' ? val(resumeConversationId).trim() : '';
    const useSet = Boolean(val(useSettingsFlag));
    const built = buildAgyLiveArgs(preArgs, {
      duplex: dup,
      voice: chosenVoice,
      allowActions: allow,
      effort: eff,
      model: mod,
      speed: spd,
      resumeConversationId: resumeId,
      useSettingsFlag: useSet,
    });
    const agyArgs = built.args;
    settingsApplied = built.settingsApplied;

    const py = resolvePython(pythonBin);
    const tz = tzNow();
    const childEnv = buildPtyEnv(env ?? process.env, bin, langNow(), process.platform, tz);
    const workdir = val(cwd) || process.cwd();

    hookProcessCleanup();

    // Try adopting a pre-warmed standby PTY (already past startup, trust, banner, duplex & speaker).
    const adopted = warmHandle ?? pool?.claim?.({
      agy: resolvedAgy,
      cwd: workdir,
      duplex: dup,
      voice: chosenVoice,
      allowActions: allow,
      effort: eff,
      model: mod,
      speed: spd,
      resumeConversationId: resumeId,
      useSettingsFlag: useSet,
      uiLang: langNow(),
      timeZone: tz,
    }) ?? null;

    if (adopted?.child) {
      claimedWarm = true;
      adoptedPrimed = Boolean(adopted.ready && adopted.primed);
      child = adopted.child;
      agyPid = adopted.agyPid ?? null;
      trustAccepted = !!adopted.trustAccepted;
      if (typeof adopted.config?.settingsApplied === 'boolean') {
        settingsApplied = adopted.config.settingsApplied;
      }
      recentOutput = adopted.recentOutput ?? '';
      stderrTail = adopted.stderrTail ?? '';
      if (adopted.screenState) {
        screen = createVtScreen(DEFAULT_ROWS, DEFAULT_COLS, adopted.screenState);
      } else if (adopted.screen?.cloneState) {
        screen = createVtScreen(DEFAULT_ROWS, DEFAULT_COLS, adopted.screen.cloneState());
      }
      if (adopted.preVoiceLines) {
        for (const l of adopted.preVoiceLines) {
          addPreVoiceLine(preVoiceLines, l, { force: true });
        }
      }
    } else {
      try {
        child = spawnImpl(py, ['-u', '-c', PTY_RUNNER_PY, bin, ...agyArgs], {
          cwd: workdir,
          env: childEnv,
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
        });
      } catch (err) {
        return triggerError('agy', err?.message || String(err));
      }
    }

    activeRunners.add(runnerHandle);
    child.stdin?.on?.('error', () => {});
    child.stdout?.setEncoding?.('utf8');
    child.stdout?.on?.('data', (chunk) => handleChunk(chunk));

    child.stderr?.setEncoding?.('utf8');
    child.stderr?.on?.('data', (chunk) => {
      const s = String(chunk ?? '');
      const m = s.match(/__JARVIS_PTY_PID__:(\d+)/);
      if (m) agyPid = Number(m[1]);
      const cleaned = s.replace(/__JARVIS_PTY_PID__:\d+\s*/g, '');
      if (cleaned) stderrTail = (stderrTail + cleaned).slice(-2000);
    });

    child.on?.('error', (err) => {
      activeRunners.delete(runnerHandle);
      if (stopped) return;
      triggerError('agy', err?.code === 'ENOENT' ? 'Python 3 or Antigravity CLI (agy) was not found.' : (err?.message || String(err)));
    });

    child.on?.('close', (code, sig) => {
      activeRunners.delete(runnerHandle);
      clearTimeout(forceKillTimer);
      forceKillTimer = null;
      child = null;
      agyPid = null;
      teardownChild = null;
      teardownAgyPid = null;
      if (stopped) return;
      const combined = `${stderrTail}\n${recentOutput}`;
      const classified = detectError(combined);
      if (classified) return triggerError(classified.reason, classified.message);
      const reason = voiceActive ? 'dropped' : 'agy';
      const detail = stderrTail.trim() || `Antigravity exited (${sig ?? code ?? 'unknown'}).`;
      triggerError(reason, detail);
    });

    if (adopted?.ready) {
      // Standby PTY is already booted, configured (and primed if PT-BR): restore volume only if an
      // interrupted preview left it at 0, then press F6 immediately for near-instant Live!
      if (previewVolumeDirty) {
        sendSlashCmd(`/voice volume ${lastKnownNonZeroVolume}`, () => triggerVoiceStart());
      } else {
        triggerVoiceStart();
      }
    } else if (adopted?.wasPriming || adopted?.phase === 'priming') {
      // Critical race guard: standby PTY was claimed while the pre-voice priming turn was still generating.
      // Cancel in-flight generation with Esc once, wait primeAbortSettleMs, snapshot screen lines into
      // preVoiceLines, and ONLY THEN press F6 so `voice_unprompted_reply` ("Entendido.") can never fire!
      phase = 'aborting_prime';
      writePty(KEY_ESC);
      if (adopted.primeSubmitted === false) {
        writePty(KEY_CTRL_U);
      }
      setTimer(() => {
        if (stopped || voiceActive) return;
        for (const l of screen.lines()) {
          addPreVoiceLine(preVoiceLines, l, { force: true });
        }
        if (previewVolumeDirty) {
          sendSlashCmd(`/voice volume ${lastKnownNonZeroVolume}`, () => triggerVoiceStart());
        } else {
          triggerVoiceStart();
        }
      }, primeAbortSettleMs);
    } else if (adopted?.phase === 'configuring' || adopted?.phase === 'waiting_config' || adopted?.phase === 'retrying') {
      startLiveSequence();
    } else {
      // Fallbacks so startup can never hang silently.
      setTimer(() => {
        if (!stopped && phase === 'boot') startLiveSequence();
      }, promptTimeoutMs);
    }

    setTimer(() => {
      if (!stopped && !voiceActive) {
        const err = detectError(recentOutput + '\n' + stderrTail);
        triggerError(err?.reason ?? 'agy', err?.message ?? 'Timed out waiting for Antigravity Live to connect.');
      }
    }, connectTimeoutMs);
  }

  function stop({ rewarm = true } = {}) {
    if (stopped) return;
    stopped = true;
    phase = 'stopping';
    clearTimers();
    pendingImages.length = 0;
    pendingNotes.length = 0;
    finalizeUserCaption();
    finalizeAgentCaption();

    const c = child;
    const ap = agyPid;
    if (c) {
      teardownChild = c;
      teardownAgyPid = ap;
      // 1. Politely hang up Gemini Live inside `agy` with F7.
      try { c.stdin?.write(`${JSON.stringify({ op: 'write', data: KEY_F7 })}\n`); } catch {}

      const finishKill = () => {
        try { c.stdin?.write(`${JSON.stringify({ op: 'write', data: KEY_EOF2 })}\n`); } catch {}
        try { c.stdin?.write('{"op":"stop"}\n'); } catch {}
        try { c.stdin?.end(); } catch {}
        try { c.kill('SIGTERM'); } catch {}
        const pidNow = ap ?? teardownAgyPid;
        if (pidNow) killGroupSafe(pidNow, 'SIGTERM');

        forceKillTimer = setTimeout(() => {
          forceKillTimer = null;
          activeRunners.delete(runnerHandle);
          teardownChild = null;
          const finalPid = ap ?? teardownAgyPid;
          teardownAgyPid = null;
          try { if (c.exitCode === null && c.signalCode === null) c.kill('SIGKILL'); } catch {}
          if (finalPid) killGroupSafe(finalPid, 'SIGKILL');
        }, killGraceMs);
        forceKillTimer.unref?.();
      };

      if (stopGraceMs > 0) {
        const grace = setTimeout(finishKill, stopGraceMs);
        grace.unref?.();
      } else {
        finishKill();
      }
    } else {
      activeRunners.delete(runnerHandle);
    }

    child = null;
    agyPid = null;
    cleanupImgDir();
    state = 'closed';
    isMuted = false;
    emit?.({ type: 'state', state: 'closed' });
    if (rewarm && pool?.scheduleWarm) {
      pool.scheduleWarm(rewarmDelayMs);
    }
  }

  function pushImage(data, mimeType = 'image/png') {
    if (stopped || !data) return;
    try {
      if (!imgDir) {
        imgDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-agy-live-img-'));
        try { fs.chmodSync(imgDir, 0o700); } catch {}
        tempDirs.add(imgDir);
      }
      const ext = IMAGE_EXT[String(mimeType ?? '').toLowerCase()] ?? '.png';
      const filePath = path.join(imgDir, `shot-${++imgSeq}${ext}`);
      const buf = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'base64');
      fs.writeFileSync(filePath, buf, { mode: 0o600 });
      if (voiceActive && state !== 'connecting') writeShotPrompt(filePath);
      else pendingImages.push(filePath);
    } catch (err) {
      console.error('[agy-live] pushImage failed:', err?.message ?? err);
    }
  }

  function pushNote(text) {
    if (stopped) return;
    const clean = String(text ?? '').trim();
    if (!clean) return;
    if (voiceActive && state === 'listening') writeNoteText(clean);
    else pendingNotes.push(clean);
  }

  function toggleMute() {
    if (stopped || !child) return false;
    return writePty(KEY_F6);
  }

  function resize(rows, cols) {
    if (stopped || !child) return false;
    screen.resize(rows, cols);
    return sendOp({ op: 'resize', rows, cols });
  }

  return {
    handlesAudio: true,
    get state() { return state; },
    get muted() { return isMuted; },
    get usedWarm() { return claimedWarm; },
    get primed() { return adoptedPrimed; },
    quiet: () => state === 'listening' && !toolBusyNow && !finalizeTimer,
    start,
    stop,
    pushAudio() {}, // agy owns CoreAudio mic & speaker directly
    pushImage,
    pushNote,
    news: pushNote,
    toggleMute,
    resize,
  };
}

/**
 * Warm standby PTY buffer for instant Antigravity Gemini Live start.
 * Pre-boots 1 idle interactive `agy` PTY past startup, workspace trust, `Esc` banner dismiss,
 * `/voice duplex`, and `/voice speaker`, holding ZERO microphone access until `claim()` is called.
 * Automatically recycles on config changes and cleans up synchronously on exit/SIGTERM (0 orphan PIDs).
 */
export function createAntigravityLivePool({
  agy,
  cwd,
  duplex = true,
  voice = '',
  contextSummary = '',
  prime = true,
  allowActions = false,
  effort = 'low',
  model = '',
  speed = 1,
  resumeConversationId = '',
  useSettingsFlag = true,
  now = () => new Date(),
  timeZone,
  uiLang,
  defaultLang = 'pt-BR',
  enabled = true,
  pythonBin,
  spawnImpl = spawn,
  env,
  onStatus,
  // When `--settings` applies duplex + speaker at spawn time, configureSlot only needs a brief settle to dismiss banners
  // and immediately start priming; when falling back to `/voice` slash commands, wait ~800ms for Live auth.
  settleMs = 800,
  cmdGapMs = DEFAULT_CMD_GAP_MS,
  promptTimeoutMs = 4_000,
  readySettleMs = 200,
  primeSettleMs = 250,
  primeMaxMs = 12_000,
  killGraceMs = 450,
  rewarmDelayMs = DEFAULT_REWARM_DELAY_MS,
} = {}) {
  let status = 'cold'; // 'cold' | 'warming' | 'ready'
  let disposed = false;
  let slot = null;
  let rewarmTimer = null;

  const setStatus = (next) => {
    if (next === status) return;
    status = next;
    try { onStatus?.(next); } catch {}
  };

  const buildSpec = (overrides = {}) => {
    const resolvedAgy = overrides.agy ?? val(agy) ?? resolveAgy(env ?? process.env);
    const bin = resolvedAgy?.bin || 'agy';
    const preArgs = Array.isArray(resolvedAgy?.args) ? resolvedAgy.args : [];
    const allow = typeof overrides.allowActions === 'boolean' ? overrides.allowActions : !!val(allowActions);
    const workdir = overrides.cwd ?? val(cwd) ?? process.cwd();
    const dup = typeof overrides.duplex === 'boolean' ? overrides.duplex : val(duplex) !== false;
    const chosenVoice = normalizeAgyVoice(overrides.voice !== undefined ? overrides.voice : val(voice));
    const lang = overrides.uiLang ?? val(uiLang) ?? val(defaultLang) ?? 'pt-BR';
    const eff = overrides.effort !== undefined ? overrides.effort : val(effort);
    const mod = typeof (overrides.model !== undefined ? overrides.model : val(model)) === 'string'
      ? String(overrides.model !== undefined ? overrides.model : val(model)).trim()
      : '';
    const spd = Number(overrides.speed !== undefined ? overrides.speed : val(speed)) || 1;
    const resumeId = typeof (overrides.resumeConversationId !== undefined ? overrides.resumeConversationId : val(resumeConversationId)) === 'string'
      ? String(overrides.resumeConversationId !== undefined ? overrides.resumeConversationId : val(resumeConversationId)).trim()
      : '';
    const useSet = overrides.useSettingsFlag !== undefined ? Boolean(overrides.useSettingsFlag) : Boolean(val(useSettingsFlag));
    const currentNow = overrides.now !== undefined ? overrides.now : val(now);
    const tz = resolveTimeZone(overrides.timeZone !== undefined ? overrides.timeZone : val(timeZone));
    const dateKey = localDateKey(currentNow ?? new Date(), tz);
    const { args: agyArgs, settingsApplied } = buildAgyLiveArgs(preArgs, {
      duplex: dup,
      voice: chosenVoice,
      allowActions: allow,
      effort: eff,
      model: mod,
      speed: spd,
      resumeConversationId: resumeId,
      useSettingsFlag: useSet,
    });
    const fingerprint = JSON.stringify({ bin, agyArgs, workdir, dup, chosenVoice, allow, lang, tz, dateKey, model: mod, speed: spd, resumeId });
    return { bin, agyArgs, settingsApplied, workdir, dup, chosenVoice, allow, lang, tz, dateKey, model: mod, speed: spd, resumeId, fingerprint };
  };

  const clearRewarm = () => {
    if (rewarmTimer) {
      clearTimeout(rewarmTimer);
      rewarmTimer = null;
    }
  };

  const detachSlotListeners = (s) => {
    for (const t of s.timers) clearTimeout(t);
    s.timers.clear();
    s.readyTimer = null;
    s.primeSettleTimer = null;
    s.primeMaxTimer = null;
    if (s.child) {
      s.child.stdout?.off?.('data', s.onData);
      s.child.stdout?.removeListener?.('data', s.onData);
      s.child.stderr?.off?.('data', s.onStderr);
      s.child.stderr?.removeListener?.('data', s.onStderr);
      s.child.off?.('error', s.onError);
      s.child.removeListener?.('error', s.onError);
      s.child.off?.('close', s.onClose);
      s.child.removeListener?.('close', s.onClose);
    }
  };

  const teardownSlot = (s) => {
    if (!s || s.tornDown) return;
    s.tornDown = true;
    detachSlotListeners(s);
    const c = s.child;
    const ap = s.agyPid;
    s.child = null;
    s.agyPid = null;
    if (!c) {
      activeRunners.delete(s.runnerHandle);
      return;
    }
    s.teardownChild = c;
    s.teardownAgyPid = ap;
    const onDone = () => {
      activeRunners.delete(s.runnerHandle);
      clearTimeout(s.forceKillTimer);
      s.forceKillTimer = null;
      s.teardownChild = null;
      s.teardownAgyPid = null;
    };
    c.once?.('close', onDone);
    try { c.stdin?.write(`${JSON.stringify({ op: 'write', data: KEY_EOF2 })}\n`); } catch {}
    try { c.stdin?.write('{"op":"stop"}\n'); } catch {}
    try { c.stdin?.end(); } catch {}
    try { c.kill('SIGTERM'); } catch {}
    if (ap) killGroupSafe(ap, 'SIGTERM');
    s.forceKillTimer = setTimeout(() => {
      s.forceKillTimer = null;
      const finalPid = ap ?? s.teardownAgyPid;
      s.teardownChild = null;
      s.teardownAgyPid = null;
      activeRunners.delete(s.runnerHandle);
      try { if (c.exitCode === null && c.signalCode === null) c.kill('SIGKILL'); } catch {}
      if (finalPid) killGroupSafe(finalPid, 'SIGKILL');
    }, killGraceMs);
    s.forceKillTimer.unref?.();
  };

  const writeSlotPty = (s, data) => {
    if (!s.child || !s.child.stdin || s.child.stdin.destroyed || s.child.stdin.writableEnded) return false;
    try {
      s.child.stdin.write(`${JSON.stringify({ op: 'write', data })}\n`);
      return true;
    } catch { return false; }
  };

  const addSlotTimer = (s, fn, ms) => {
    const t = setTimeout(() => { s.timers.delete(t); fn(); }, ms);
    t.unref?.();
    s.timers.add(t);
    return t;
  };

  const clearPrimeTimers = (s) => {
    if (s.primeSettleTimer) {
      clearTimeout(s.primeSettleTimer);
      s.timers.delete(s.primeSettleTimer);
      s.primeSettleTimer = null;
    }
    if (s.primeMaxTimer) {
      clearTimeout(s.primeMaxTimer);
      s.timers.delete(s.primeMaxTimer);
      s.primeMaxTimer = null;
    }
  };

  const finishPriming = (s) => {
    if (s.tornDown || slot !== s || s.phase !== 'priming') return;
    clearPrimeTimers(s);
    for (const l of s.screen.lines()) {
      addPreVoiceLine(s.preVoiceLines, l, { force: true });
    }
    s.primed = true;
    s.phase = 'ready';
    setStatus('ready');
  };

  const startPriming = (s, primeText) => {
    if (s.tornDown || slot !== s) return;
    clearPrimeTimers(s);
    s.phase = 'priming';
    s.primed = false;
    s.primePromptText = primeText;
    s.primeSubmitted = false;
    s.primeReplySeen = false;
    s.primeLastReplyText = '';
    s.primeBaselineLines = new Set(
      s.screen.lines().map((l) => l.trim()).filter(Boolean),
    );
    writeSlotPty(s, KEY_CTRL_U);
    addSlotTimer(s, () => {
      if (s.tornDown || slot !== s || s.phase !== 'priming') return;
      writeSlotPty(s, primeText);
      addSlotTimer(s, () => {
        if (s.tornDown || slot !== s || s.phase !== 'priming') return;
        s.primeSubmitted = true;
        writeSlotPty(s, '\r');
        s.primeMaxTimer = addSlotTimer(s, () => {
          s.primeMaxTimer = null;
          if (s.tornDown || slot !== s || s.phase !== 'priming') return;
          if (!s.primeReplySeen) writeSlotPty(s, KEY_ESC);
          finishPriming(s);
        }, primeMaxMs);
      }, cmdGapMs);
    }, cmdGapMs);
  };

  const onConfigSettled = (s) => {
    if (s.tornDown || slot !== s || s.phase !== 'waiting_config') return;
    if (s.readyTimer) { clearTimeout(s.readyTimer); s.timers.delete(s.readyTimer); s.readyTimer = null; }
    const primeText = (val(prime) && !s.config.resumeId)
      ? buildLivePrimingPrompt({
        uiLang: s.config.lang,
        contextSummary: val(contextSummary),
        now: val(now) ?? new Date(),
        timeZone: s.config.tz,
        speed: s.config.speed,
      })
      : '';
    if (!primeText) {
      s.primed = false;
      s.phase = 'ready';
      setStatus('ready');
      return;
    }
    startPriming(s, primeText);
  };

  const configureSlot = (s, { delayMs = settleMs, retry = false } = {}) => {
    if (s.tornDown || slot !== s || (s.phase !== 'boot' && s.phase !== 'retrying')) return;
    s.phase = 'configuring';
    s.liveUnavailableSeen = false;
    if (s.readyTimer) { clearTimeout(s.readyTimer); s.timers.delete(s.readyTimer); s.readyTimer = null; }
    if (s.config.settingsApplied) {
      s.duplexConfirmed = true;
      s.speakerConfirmed = true;
    }
    const steps = [];
    const pushSlotSlash = (cmd) => {
      steps.push(() => writeSlotPty(s, KEY_CTRL_U));
      steps.push(() => writeSlotPty(s, cmd));
      steps.push(() => writeSlotPty(s, '\r'));
    };
    if (!retry) steps.push(() => writeSlotPty(s, KEY_ESC));
    if (previewVolumeDirty) {
      pushSlotSlash(`/voice volume ${lastKnownNonZeroVolume}`);
    }
    if (!s.config.settingsApplied) {
      if (!(retry && s.duplexConfirmed)) {
        pushSlotSlash(s.config.dup ? '/voice duplex on' : '/voice duplex off');
      }
      if (s.config.chosenVoice && !(retry && s.speakerConfirmed)) {
        pushSlotSlash(`/voice speaker ${s.config.chosenVoice}`);
      }
    }
    const effectiveDelay = (!retry && s.config.settingsApplied && !previewVolumeDirty)
      ? Math.min(delayMs, 120)
      : delayMs;
    const runStep = (idx) => {
      if (s.tornDown || slot !== s) return;
      if (idx < steps.length) {
        steps[idx]();
        addSlotTimer(s, () => runStep(idx + 1), cmdGapMs);
      } else {
        s.phase = 'waiting_config';
        if (s.config.settingsApplied && !previewVolumeDirty) {
          onConfigSettled(s);
          return;
        }
        s.readyTimer = addSlotTimer(s, () => {
          s.readyTimer = null;
          if (s.tornDown || slot !== s || s.phase !== 'waiting_config') return;
          const needsDuplexRetry = !s.duplexConfirmed;
          if ((s.liveUnavailableSeen || needsDuplexRetry) && s.configRetries < 2) {
            s.configRetries += 1;
            s.phase = 'retrying';
            const nextDelay = s.liveUnavailableSeen
              ? Math.min(900, Math.max(25, cmdGapMs * 4))
              : Math.min(350, Math.max(20, cmdGapMs * 2));
            configureSlot(s, { delayMs: nextDelay, retry: true });
            return;
          }
          onConfigSettled(s);
        }, readySettleMs);
      }
    };
    addSlotTimer(s, () => runStep(0), effectiveDelay);
  };

  function warm() {
    if (disposed) return false;
    clearRewarm();
    if (!val(enabled)) {
      if (slot) {
        const old = slot;
        slot = null;
        teardownSlot(old);
      }
      setStatus('cold');
      return false;
    }

    const spec = buildSpec();
    if (slot) {
      const alive = slot.child && slot.child.exitCode === null && slot.child.signalCode === null && !slot.child.killed;
      if (alive && slot.fingerprint === spec.fingerprint) return true;
      const old = slot;
      slot = null;
      teardownSlot(old);
      setStatus('cold');
    }

    const py = resolvePython(pythonBin);
    const childEnv = buildPtyEnv(env ?? process.env, spec.bin, spec.lang, process.platform, spec.tz);
    hookProcessCleanup();

    // Fast path: when `--settings` already applied duplex + speaker (and volume isn't dirty), pass the priming
    // prompt directly via `-i <primeText>` so `agy` runs the priming turn immediately on boot (saving ~2.5s vs
    // waiting for `? for shortcuts` + typing into the TUI input box, while keeping `fingerprint` context-invariant!).
    const initialPrimeText = (spec.settingsApplied && !previewVolumeDirty && val(prime) && !spec.resumeId)
      ? buildLivePrimingPrompt({
        uiLang: spec.lang,
        contextSummary: val(contextSummary),
        now: val(now) ?? new Date(),
        timeZone: spec.tz,
        speed: spec.speed,
      })
      : '';
    const spawnArgs = initialPrimeText ? [...spec.agyArgs, '-i', initialPrimeText] : spec.agyArgs;

    let child;
    try {
      child = spawnImpl(py, ['-u', '-c', PTY_RUNNER_PY, spec.bin, ...spawnArgs], {
        cwd: spec.workdir,
        env: childEnv,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch {
      setStatus('cold');
      return false;
    }

    const s = {
      child,
      agyPid: null,
      teardownChild: null,
      teardownAgyPid: null,
      forceKillTimer: null,
      tornDown: false,
      fingerprint: spec.fingerprint,
      config: spec,
      phase: initialPrimeText ? 'priming' : 'boot',
      primed: false,
      primePromptText: initialPrimeText,
      primeSubmitted: Boolean(initialPrimeText),
      primeReplySeen: false,
      primeLastReplyText: '',
      primeBaselineLines: initialPrimeText ? new Set() : null,
      primeSettleTimer: null,
      primeMaxTimer: null,
      trustAccepted: false,
      duplexConfirmed: Boolean(spec.settingsApplied),
      speakerConfirmed: Boolean(spec.settingsApplied),
      liveUnavailableSeen: false,
      configRetries: 0,
      readyTimer: null,
      screen: createVtScreen(DEFAULT_ROWS, DEFAULT_COLS),
      preVoiceLines: new Set(),
      recentOutput: '',
      stderrTail: '',
      timers: new Set(),
      onData: null,
      onStderr: null,
      onError: null,
      onClose: null,
      runnerHandle: null,
    };

    s.runnerHandle = {
      emergencyStop() {
        const c = s.child ?? s.teardownChild;
        const ap = s.agyPid ?? s.teardownAgyPid;
        s.child = null;
        s.agyPid = null;
        s.teardownChild = null;
        s.teardownAgyPid = null;
        clearTimeout(s.forceKillTimer);
        s.forceKillTimer = null;
        for (const t of s.timers) clearTimeout(t);
        s.timers.clear();
        try { c?.stdin?.write('{"op":"stop"}\n'); } catch {}
        try { c?.stdin?.end(); } catch {}
        if (ap) killGroupSafe(ap, 'SIGTERM');
        try { c?.kill('SIGTERM'); } catch {}
      },
    };

    s.onData = (chunk) => {
      if (s.tornDown || slot !== s) return;
      s.screen.write(chunk);
      const screenLines = s.screen.lines();
      const dirtyRows = s.screen.dirtyRows();
      const parsed = parseAgyScreen(screenLines, chunk, { dirtyRows, cols: s.screen.cols, mutedRows: s.screen.rowMuted() });
      if (parsed.activeText) {
        s.recentOutput = (s.recentOutput + '\n' + parsed.activeText).slice(-4000);
      }
      for (const l of screenLines) {
        addPreVoiceLine(s.preVoiceLines, l);
      }
      if (parsed.error) {
        slot = null;
        teardownSlot(s);
        setStatus('cold');
        return;
      }
      if ((s.phase === 'boot' || s.phase === 'priming') && parsed.trustPrompt && !s.trustAccepted) {
        s.trustAccepted = true;
        writeSlotPty(s, '\r');
        return;
      }
      if (s.config.dup === false && parsed.halfDuplexConfirmed) s.duplexConfirmed = true;
      else if (s.config.dup === true && parsed.fullDuplexConfirmed) s.duplexConfirmed = true;
      if (s.config.chosenVoice && new RegExp(`Voice(?: set to| is already|:)\\s+${s.config.chosenVoice}\\b`, 'i').test(parsed.activeText)) {
        s.speakerConfirmed = true;
      }
      if (parsed.volumeLevel && parsed.volumeLevel > 0) {
        previewVolumeDirty = false;
        lastKnownNonZeroVolume = parsed.volumeLevel;
      }
      if (s.phase === 'boot' && (parsed.promptReady || parsed.bannerDismiss)) {
        configureSlot(s);
      } else if ((s.phase === 'configuring' || s.phase === 'waiting_config') && parsed.voiceConfigUnavailable) {
        s.liveUnavailableSeen = true;
      } else if (
        s.phase === 'waiting_config'
        && s.duplexConfirmed
        && (!s.config.chosenVoice || s.speakerConfirmed)
        && !s.liveUnavailableSeen
      ) {
        onConfigSettled(s);
      } else if (s.phase === 'priming' && s.primeSubmitted) {
        const primeCheck = analyzePrimingScreen(screenLines, dirtyRows, {
          promptText: s.primePromptText,
          baselineLines: s.primeBaselineLines,
        });
        if (primeCheck.replySeen) s.primeReplySeen = true;
        if (primeCheck.hasActiveSpinner) {
          if (s.primeSettleTimer) {
            clearTimeout(s.primeSettleTimer);
            s.timers.delete(s.primeSettleTimer);
            s.primeSettleTimer = null;
          }
        } else if (s.primeReplySeen) {
          const textChanged = primeCheck.replyText && primeCheck.replyText !== s.primeLastReplyText;
          if (!s.primeSettleTimer || textChanged) {
            if (primeCheck.replyText) s.primeLastReplyText = primeCheck.replyText;
            if (s.primeSettleTimer) {
              clearTimeout(s.primeSettleTimer);
              s.timers.delete(s.primeSettleTimer);
              s.primeSettleTimer = null;
            }
            s.primeSettleTimer = addSlotTimer(s, () => {
              s.primeSettleTimer = null;
              finishPriming(s);
            }, primeSettleMs);
          }
        }
      }
    };

    s.onStderr = (chunk) => {
      const text = String(chunk ?? '');
      const m = text.match(/__JARVIS_PTY_PID__:(\d+)/);
      if (m) s.agyPid = Number(m[1]);
      const cleaned = text.replace(/__JARVIS_PTY_PID__:\d+\s*/g, '');
      if (cleaned) s.stderrTail = (s.stderrTail + cleaned).slice(-2000);
    };

    s.onError = () => {
      activeRunners.delete(s.runnerHandle);
      if (slot === s) {
        slot = null;
        for (const t of s.timers) clearTimeout(t);
        s.timers.clear();
        setStatus('cold');
      }
    };

    s.onClose = () => {
      activeRunners.delete(s.runnerHandle);
      clearTimeout(s.forceKillTimer);
      s.forceKillTimer = null;
      if (slot === s) {
        slot = null;
        for (const t of s.timers) clearTimeout(t);
        s.timers.clear();
        setStatus('cold');
      }
    };

    slot = s;
    activeRunners.add(s.runnerHandle);
    child.stdin?.on?.('error', () => {});
    child.stdout?.setEncoding?.('utf8');
    child.stdout?.on?.('data', s.onData);
    child.stderr?.setEncoding?.('utf8');
    child.stderr?.on?.('data', s.onStderr);
    child.on?.('error', s.onError);
    child.on?.('close', s.onClose);

    if (initialPrimeText) {
      s.primeMaxTimer = addSlotTimer(s, () => {
        s.primeMaxTimer = null;
        if (s.tornDown || slot !== s || s.phase !== 'priming') return;
        if (!s.primeReplySeen) writeSlotPty(s, KEY_ESC);
        finishPriming(s);
      }, primeMaxMs);
    } else {
      addSlotTimer(s, () => {
        if (!s.tornDown && slot === s && s.phase === 'boot') configureSlot(s);
      }, promptTimeoutMs);
    }

    setStatus('warming');
    return true;
  }

  function claim(overrides = {}) {
    clearRewarm();
    if (disposed || !slot) return null;
    const s = slot;
    const alive = s.child && s.child.exitCode === null && s.child.signalCode === null && !s.child.killed;
    if (!alive) {
      slot = null;
      teardownSlot(s);
      setStatus('cold');
      return null;
    }

    if (overrides.skipPriming && s.phase === 'priming') {
      return null;
    }

    const expected = buildSpec(overrides);
    const compatible = overrides.allowAnyVoice
      ? (s.config.bin === expected.bin && s.config.workdir === expected.workdir && (!s.config.allow || expected.allow))
      : (s.fingerprint === expected.fingerprint);

    if (!compatible) {
      if (!overrides.allowAnyVoice) {
        slot = null;
        teardownSlot(s);
        setStatus('cold');
      }
      return null;
    }

    for (const l of s.screen.lines()) {
      addPreVoiceLine(s.preVoiceLines, l, { force: true });
    }

    slot = null;
    detachSlotListeners(s);
    activeRunners.delete(s.runnerHandle);
    setStatus('cold');

    const wasPriming = s.phase === 'priming';
    return {
      child: s.child,
      agyPid: s.agyPid,
      phase: s.phase,
      ready: s.phase === 'ready',
      primed: s.phase === 'ready' && !!s.primed,
      wasPriming,
      primeSubmitted: !!s.primeSubmitted,
      trustAccepted: s.trustAccepted,
      duplexConfirmed: !!s.duplexConfirmed,
      speakerConfirmed: !!s.speakerConfirmed,
      screenState: s.screen.cloneState(),
      preVoiceLines: s.preVoiceLines,
      recentOutput: s.recentOutput,
      stderrTail: s.stderrTail,
      config: s.config,
    };
  }

  function scheduleWarm(delayMs = rewarmDelayMs) {
    if (disposed) return;
    clearRewarm();
    if (!val(enabled)) return;
    if (delayMs <= 0) {
      warm();
      return;
    }
    rewarmTimer = setTimeout(() => {
      rewarmTimer = null;
      warm();
    }, delayMs);
    rewarmTimer.unref?.();
  }

  function invalidate({ rewarm = true } = {}) {
    clearRewarm();
    if (slot) {
      const old = slot;
      slot = null;
      teardownSlot(old);
    }
    setStatus('cold');
    if (rewarm && !disposed && val(enabled)) warm();
  }

  function sync() {
    if (disposed) return false;
    if (!val(enabled)) {
      invalidate({ rewarm: false });
      return false;
    }
    return warm();
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    clearRewarm();
    if (slot) {
      const old = slot;
      slot = null;
      teardownSlot(old);
    }
    setStatus('cold');
  }

  return {
    warm,
    sync,
    claim,
    invalidate,
    scheduleWarm,
    dispose,
    stop: dispose,
    warmStatus: () => status,
    status: () => status,
  };
}

/**
 * Plays a short 1-turn real Google Gemini Live voice preview via interactive `agy` for any of the 9
 * Antigravity Live voices (`Fola`, `Arlo`, `Cleo`, `Finn`, `Gero`, `Lora`, `Neno`, `Olin`, `Tari`).
 * Mutes the mic during preview so room noise never interrupts playback, auto-hangs up cleanly once
 * spoken, and supports instant cancellation with 0 overlapping voices and 0 orphan processes.
 */
export function previewAntigravityVoice({
  voice = 'Fola',
  uiLang = 'pt-BR',
  timeZone,
  duplex,
  agy,
  cwd,
  pool = null,
  pythonBin,
  spawnImpl = spawn,
  env,
  onStatus = () => {},
  settleMs = 1_100,
  cmdGapMs = DEFAULT_CMD_GAP_MS,
  speakerSettleMs = 700,
  promptTimeoutMs = 4_000,
  voiceFallbackMs = 2_500,
  afterReplyMs = 4_800,
  maxPreviewMs = 22_000,
  stopGraceMs = 200,
  killGraceMs = 400,
  rewarmDelayMs = DEFAULT_REWARM_DELAY_MS,
} = {}) {
  const chosen = normalizeAgyVoice(voice) || 'Fola';
  const lang = val(uiLang) === 'en' ? 'en' : 'pt-BR';
  const samplePrompt = lang === 'pt-BR'
    ? `Diga apenas em português, sem comentar: Olá, eu sou o Jarvis, com a voz ${chosen}.`
    : `Say only this sentence, no commentary: Hello, I am Jarvis, with the ${chosen} voice.`;

  // Volume-gate the Talker's initial 1s acknowledgment filler (which agy's Talker often speaks in English while
  // delegating a typed prompt to the Thinker): set `/voice volume 0` before Live starts, ignore the filler, and
  // restore `/voice volume <restoreVol>` the instant the Thinker prints the target PT-BR/EN preview sentence
  // (~1.0-1.4s before the Talker speaks it out loud). Always restore volume (and fullDuplex if user had it on)
  // on teardown/cancel/error so `~/.gemini/antigravity-cli/settings.json` never drifts out of sync!
  const restoreVol = readSavedAgyVolume(env ?? process.env);
  let restoreDuplexOn = duplex !== undefined ? val(duplex) !== false : readSavedAgyDuplex(env ?? process.env);
  const promptPrefix = lang === 'pt-BR' ? 'diga apenas' : 'say only this';
  const fillerRe = /\b(?:see (?:the|that) message|message you (?:just )?shared|looking into it|take a look|vejo a mensagem|vi a mensagem|verificando os detalhes|enviou no chat)\b/i;
  const targetRe = lang === 'pt-BR'
    ? new RegExp(`ol[áa],?\\s+eu\\s+sou|eu\\s+sou\\s+o\\s+jarvis|\\bjarvis\\b|\\bvoz\\s+${chosen}\\b`, 'i')
    : new RegExp(`hello,?\\s+i(?:'m|\\s+am)|i(?:'m|\\s+am)\\s+jarvis|\\bjarvis\\b|\\b${chosen}\\s+voice\\b`, 'i');

  let done = false;
  let cancelled = false;
  let phase = 'boot'; // boot | configuring | waiting_speaker | starting_live | listening | playing | stopping
  let child = null;
  let agyPid = null;
  let teardownChild = null;
  let teardownAgyPid = null;
  let forceKillTimer = null;
  let finishTimer = null;
  let maxPreviewTimer = null;
  let configWaitTimer = null;
  let unmuteFallbackTimer = null;
  let trustAccepted = false;
  let voiceActive = false;
  let promptSent = false;
  let promptReadyForReply = false;
  let playing = false;
  let sawSpeaking = false;
  let volumeMuted = false;
  let volumeRestored = false;
  let volumeRestoreConfirmed = false;
  let volumeZeroConfirmed = false;
  let speakerConfirmed = false;
  let duplexConfirmed = false;
  let duplexForcedOff = false;
  let voiceConfigUnavailable = false;
  let configRetries = 0;
  let liveStartRetries = 0;
  let targetAccText = '';
  let recentOutput = '';
  let stderrTail = '';
  let screen = createVtScreen(DEFAULT_ROWS, DEFAULT_COLS);
  const preVoiceLines = new Set();
  const timers = new Set();

  let resolveDone;
  const promise = new Promise((r) => { resolveDone = r; });

  const addTimer = (fn, ms) => {
    const t = setTimeout(() => { timers.delete(t); fn(); }, ms);
    t.unref?.();
    timers.add(t);
    return t;
  };
  const clearTimers = () => {
    for (const t of timers) clearTimeout(t);
    timers.clear();
    if (finishTimer) { clearTimeout(finishTimer); finishTimer = null; }
    if (maxPreviewTimer) { clearTimeout(maxPreviewTimer); maxPreviewTimer = null; }
    if (configWaitTimer) { clearTimeout(configWaitTimer); configWaitTimer = null; }
    if (unmuteFallbackTimer) { clearTimeout(unmuteFallbackTimer); unmuteFallbackTimer = null; }
  };

  const writePty = (data) => {
    if (!child || !child.stdin || child.stdin.destroyed || child.stdin.writableEnded) return false;
    try {
      child.stdin.write(`${JSON.stringify({ op: 'write', data })}\n`);
      return true;
    } catch { return false; }
  };

  const sendSlashCmd = (cmd) => {
    if (done) return;
    const gap = cmdGapMs <= 20 ? Math.max(1, cmdGapMs) : Math.max(220, cmdGapMs);
    writePty(KEY_CTRL_U);
    addTimer(() => {
      if (done) return;
      writePty(cmd);
      addTimer(() => {
        if (!done) writePty('\r');
      }, gap);
    }, gap);
  };

  const restoreVolumeNow = () => {
    if (!volumeMuted || volumeRestored) return false;
    volumeRestored = true;
    if (unmuteFallbackTimer) { clearTimeout(unmuteFallbackTimer); unmuteFallbackTimer = null; }
    const sendVol = () => {
      if (done || volumeRestoreConfirmed) return;
      sendSlashCmd(`/voice volume ${restoreVol}`);
    };
    sendVol();
    // Retry once if `agy` didn't confirm `Volume: <N>%` promptly (e.g. TUI redraw swallowed Enter).
    if (cmdGapMs > 20) {
      addTimer(() => {
        if (!done && !volumeRestoreConfirmed) sendVol();
      }, 800);
    }
    return true;
  };

  const runnerHandle = {
    emergencyStop() {
      const c = child ?? teardownChild;
      const ap = agyPid ?? teardownAgyPid;
      child = null;
      agyPid = null;
      teardownChild = null;
      teardownAgyPid = null;
      clearTimeout(forceKillTimer);
      forceKillTimer = null;
      clearTimers();
      if (c && volumeMuted && !volumeRestored) {
        volumeRestored = true;
        try { c.stdin?.write(`${JSON.stringify({ op: 'write', data: KEY_CTRL_U })}\n`); } catch {}
        try { c.stdin?.write(`${JSON.stringify({ op: 'write', data: `/voice volume ${restoreVol}\r` })}\n`); } catch {}
      }
      if (c && duplexForcedOff && restoreDuplexOn) {
        duplexForcedOff = false;
        try { c.stdin?.write(`${JSON.stringify({ op: 'write', data: KEY_CTRL_U })}\n`); } catch {}
        try { c.stdin?.write(`${JSON.stringify({ op: 'write', data: '/voice duplex on\r' })}\n`); } catch {}
      }
      try { c?.stdin?.write('{"op":"stop"}\n'); } catch {}
      try { c?.stdin?.end(); } catch {}
      if (ap) killGroupSafe(ap, 'SIGTERM');
      try { c?.kill('SIGTERM'); } catch {}
    },
  };

  const teardown = ({ status = 'done', error = null, isCancel = false } = {}) => {
    if (done) return;
    done = true;
    if (isCancel) cancelled = true;
    phase = 'stopping';
    clearTimers();

    const c = child;
    const ap = agyPid;
    child = null;
    agyPid = null;

    if (c) {
      teardownChild = c;
      teardownAgyPid = ap;
      const needsVolumeRestore = volumeMuted && !volumeRestoreConfirmed;
      const needsDuplexRestore = duplexForcedOff && restoreDuplexOn;
      const restoreCmds = [];
      if (needsVolumeRestore) {
        volumeRestored = true;
        previewVolumeDirty = false;
        restoreCmds.push(`/voice volume ${restoreVol}`);
      }
      if (needsDuplexRestore) {
        duplexForcedOff = false;
        restoreCmds.push('/voice duplex on');
      }

      const rawSend = (data) => {
        try { c.stdin?.write(`${JSON.stringify({ op: 'write', data })}\n`); } catch {}
      };

      let restoreDurationMs = 0;
      if (restoreCmds.length) {
        const teardownSteps = [];
        for (const cmd of restoreCmds) {
          teardownSteps.push(() => rawSend(KEY_CTRL_U));
          teardownSteps.push(() => rawSend(cmd));
          teardownSteps.push(() => rawSend('\r'));
        }
        teardownSteps.push(() => rawSend(KEY_F7));

        if (stopGraceMs > 0) {
          const stepGap = Math.max(220, Math.min(260, cmdGapMs));
          teardownSteps.forEach((fn, idx) => {
            if (idx === 0) fn();
            else {
              const tStep = setTimeout(fn, idx * stepGap);
              tStep.unref?.();
            }
          });
          restoreDurationMs = teardownSteps.length * stepGap + 180;
        } else {
          for (const fn of teardownSteps) fn();
        }
      } else {
        rawSend(KEY_F7);
      }

      const finishKill = () => {
        try { c.stdin?.write(`${JSON.stringify({ op: 'write', data: KEY_EOF2 })}\n`); } catch {}
        try { c.stdin?.write('{"op":"stop"}\n'); } catch {}
        try { c.stdin?.end(); } catch {}
        try { c.kill('SIGTERM'); } catch {}
        const pidNow = ap ?? teardownAgyPid;
        if (pidNow) killGroupSafe(pidNow, 'SIGTERM');
        forceKillTimer = setTimeout(() => {
          forceKillTimer = null;
          activeRunners.delete(runnerHandle);
          teardownChild = null;
          const finalPid = ap ?? teardownAgyPid;
          teardownAgyPid = null;
          try { if (c.exitCode === null && c.signalCode === null) c.kill('SIGKILL'); } catch {}
          if (finalPid) killGroupSafe(finalPid, 'SIGKILL');
        }, killGraceMs);
        forceKillTimer.unref?.();
      };

      // Give `agy` a brief beat to persist restored volume/duplex even on cancel (skipped if stopGraceMs === 0).
      const graceMs = restoreCmds.length
        ? (stopGraceMs > 0 ? Math.max(stopGraceMs, restoreDurationMs) : 0)
        : (!isCancel && stopGraceMs > 0 ? stopGraceMs : 0);
      if (graceMs > 0) {
        const grace = setTimeout(finishKill, graceMs);
        grace.unref?.();
      } else {
        finishKill();
      }
    } else {
      activeRunners.delete(runnerHandle);
    }

    if (!cancelled) {
      try { onStatus(status, error ?? undefined); } catch {}
    }
    if (pool?.scheduleWarm) pool.scheduleWarm(rewarmDelayMs);
    resolveDone({ ok: status === 'done' && !cancelled, cancelled, voice: chosen, error });
  };

  const armFinish = (ms = afterReplyMs) => {
    if (done) return;
    if (finishTimer) clearTimeout(finishTimer);
    finishTimer = setTimeout(() => {
      finishTimer = null;
      teardown({ status: 'done' });
    }, ms);
  };

  const startLive = () => {
    if (done || phase === 'starting_live' || voiceActive) return;
    if (configWaitTimer) { clearTimeout(configWaitTimer); configWaitTimer = null; }
    phase = 'starting_live';
    writePty(KEY_F6);
    addTimer(() => {
      if (!done && !voiceActive && phase === 'starting_live') {
        writePty(KEY_ESC);
        addTimer(() => {
          if (!done && !voiceActive && phase === 'starting_live') {
            sendSlashCmd('/voice live');
          }
        }, Math.min(100, cmdGapMs));
      }
    }, voiceFallbackMs);
  };

  const configureAndStart = ({
    skipEsc = false,
    skipDuplex = false,
    skipSpeaker = false,
    retry = false,
    delayMs = settleMs,
  } = {}) => {
    if (done || phase === 'starting_live' || voiceActive) return;
    if (!retry && (phase === 'configuring' || phase === 'waiting_speaker')) return;
    if (configWaitTimer) { clearTimeout(configWaitTimer); configWaitTimer = null; }
    phase = 'configuring';
    voiceConfigUnavailable = false;
    const steps = [];
    const pushPreviewSlash = (cmd, beforeWrite = null) => {
      steps.push(() => writePty(KEY_CTRL_U));
      steps.push(() => { beforeWrite?.(); writePty(cmd); });
      steps.push(() => writePty('\r'));
    };
    if (!skipEsc && !retry) steps.push(() => writePty(KEY_ESC));
    if (!skipDuplex && !(retry && duplexConfirmed)) {
      pushPreviewSlash('/voice duplex off', () => { duplexForcedOff = true; });
    }
    if (!skipSpeaker && !(retry && speakerConfirmed)) {
      pushPreviewSlash(`/voice speaker ${chosen}`);
    }
    if (!(retry && volumeZeroConfirmed)) {
      pushPreviewSlash('/voice volume 0', () => {
        volumeMuted = true;
        volumeRestored = false;
        previewVolumeDirty = true;
      });
    }

    const runStep = (idx) => {
      if (done) return;
      if (idx < steps.length) {
        steps[idx]();
        addTimer(() => runStep(idx + 1), cmdGapMs);
      } else {
        phase = 'waiting_speaker';
        configWaitTimer = setTimeout(() => {
          configWaitTimer = null;
          if (done || phase !== 'waiting_speaker') return;
          if (voiceConfigUnavailable && configRetries < 2) {
            configRetries += 1;
            const retryDelay = Math.min(900, Math.max(25, cmdGapMs * 4));
            configureAndStart({ skipEsc: true, retry: true, delayMs: retryDelay });
            return;
          }
          startLive();
        }, speakerSettleMs);
        configWaitTimer.unref?.();
      }
    };
    addTimer(() => runStep(0), delayMs);
  };

  const beginPlayingTarget = () => {
    if (done) return;
    if (maxPreviewTimer) { clearTimeout(maxPreviewTimer); maxPreviewTimer = null; }
    restoreVolumeNow();
    if (!playing) {
      playing = true;
      phase = 'playing';
      try { onStatus('playing'); } catch {}
    }
    armFinish(afterReplyMs);
  };

  const sendSamplePrompt = () => {
    if (done || promptSent) return;
    promptSent = true;
    phase = 'listening';
    // Mute the microphone immediately so room noise cannot interrupt or contaminate the voice preview.
    writePty(KEY_F6);
    addTimer(() => {
      if (done) return;
      writePty(KEY_CTRL_U);
      addTimer(() => {
        if (done) return;
        writePty(samplePrompt);
        addTimer(() => {
          if (!done) {
            writePty('\r');
            // Wait until after the prompt echo finishes rendering before watching for Thinker's reply,
            // so typing `/voice volume <restoreVol>` can NEVER collide with the input box!
            const echoSettleMs = cmdGapMs <= 20 ? 0 : 400;
            const armReplyWatch = () => {
              if (done) return;
              promptReadyForReply = true;
              // Safety fallback: if Thinker responds with unexpected wording, unmute well after the 1-2.5s Talker filler.
              const fallbackMs = Math.min(11_000, Math.max(300, Math.floor(maxPreviewMs * 0.5)));
              unmuteFallbackTimer = setTimeout(() => {
                unmuteFallbackTimer = null;
                if (!done && volumeMuted && !volumeRestored) {
                  beginPlayingTarget();
                }
              }, fallbackMs);
              unmuteFallbackTimer.unref?.();
            };
            if (echoSettleMs > 0) addTimer(armReplyWatch, echoSettleMs);
            else armReplyWatch();
          }
        }, Math.min(90, cmdGapMs));
      }, Math.min(60, cmdGapMs));
    }, Math.min(160, cmdGapMs));
  };

  const extractTargetLines = (parsed) => {
    const out = [];
    const seen = new Set();
    // Only inspect parsed.agentLines (indented/prefixed assistant output), never the raw `>` input box!
    for (const raw of parsed.agentLines) {
      const l = String(raw ?? '').trim();
      if (!l || seen.has(l)) continue;
      if (preVoiceLines.has(l)) continue;
      if (/^[>⎿┃]/.test(l)) continue;
      const lower = l.toLowerCase();
      if (
        lower.includes(promptPrefix)
        || lower.includes('sem comentar')
        || lower.includes('no commentary')
        || lower.includes('sem usar ferramentas')
        || lower.includes('without using any tools')
      ) continue;
      if (isChromeLine(l)) continue;
      if (fillerRe.test(l)) continue;
      seen.add(l);
      out.push(l);
    }
    return out;
  };

  const handleChunk = (rawChunk) => {
    if (done) return;
    screen.write(rawChunk);
    const screenLines = screen.lines();
    const parsed = parseAgyScreen(screenLines, rawChunk, {
      dirtyRows: screen.dirtyRows(),
      cols: screen.cols,
      preVoiceLines: voiceActive ? preVoiceLines : null,
      mutedRows: screen.rowMuted(),
    });
    if (parsed.activeText) {
      recentOutput = (recentOutput + '\n' + parsed.activeText).slice(-4000);
    }

    if (!voiceActive) {
      for (const l of screenLines) {
        const t = l.trim();
        if (t && preVoiceLines.size < 400) preVoiceLines.add(t);
      }
    }

    if (parsed.error) {
      return teardown({ status: 'error', error: parsed.error.message });
    }

    if (phase === 'boot' && parsed.trustPrompt && !trustAccepted) {
      trustAccepted = true;
      writePty('\r');
      return;
    }

    if (parsed.halfDuplexConfirmed) duplexConfirmed = true;
    if (new RegExp(`Voice(?: set to| is already|:)\\s+${chosen}\\b`, 'i').test(parsed.activeText)) speakerConfirmed = true;
    if (parsed.volumeLevel === 0) volumeZeroConfirmed = true;
    else if (parsed.volumeLevel && parsed.volumeLevel > 0) {
      volumeRestoreConfirmed = true;
      previewVolumeDirty = false;
      lastKnownNonZeroVolume = parsed.volumeLevel;
    }
    if ((phase === 'configuring' || phase === 'waiting_speaker') && parsed.voiceConfigUnavailable) {
      voiceConfigUnavailable = true;
    }

    if (phase === 'boot' && (parsed.promptReady || parsed.bannerDismiss)) {
      configureAndStart();
    }

    if (phase === 'waiting_speaker' && speakerConfirmed && volumeZeroConfirmed && !voiceConfigUnavailable) {
      if (configWaitTimer) { clearTimeout(configWaitTimer); configWaitTimer = null; }
      addTimer(() => startLive(), Math.min(120, cmdGapMs));
    } else if (phase === 'starting_live' && !voiceActive && parsed.voiceConfigUnavailable && liveStartRetries < 2) {
      liveStartRetries += 1;
      addTimer(() => {
        if (!done && !voiceActive && phase === 'starting_live') {
          sendSlashCmd('/voice live');
        }
      }, Math.min(800, Math.max(25, cmdGapMs * 4)));
    }

    if (parsed.voiceStarted) {
      voiceActive = true;
    }

    if (parsed.state === 'listening' && !promptSent) {
      voiceActive = true;
      sendSamplePrompt();
      return;
    }

    if (promptReadyForReply) {
      // Detect the Thinker's actual PT-BR/EN target preview output (ignoring any silenced Talker filler!).
      // Once triggered, do NOT re-arm finishTimer on 1Hz TUI clock repaints of the same line.
      if (!playing) {
        const candidateLines = extractTargetLines(parsed);
        if (candidateLines.length) {
          targetAccText = `${targetAccText} ${candidateLines.join(' ')}`.slice(-400);
          const matched = candidateLines.some((l) => targetRe.test(l)) || targetRe.test(targetAccText);
          if (matched) {
            beginPlayingTarget();
            return;
          }
        }
      }

      // Only react to `speaking` / `listening` transitions AFTER volume is restored for the real preview sentence
      // (so the silenced Talker filler at Volume 0% never triggers `playing` or premature hangup!).
      if (!volumeMuted || volumeRestored) {
        if (parsed.state === 'speaking') {
          sawSpeaking = true;
          if (!playing) {
            playing = true;
            phase = 'playing';
            try { onStatus('playing'); } catch {}
            armFinish(afterReplyMs);
          }
          return;
        }

        if (sawSpeaking && parsed.state === 'listening') {
          armFinish(500);
        }
      }
    }
  };

  try { onStatus('loading'); } catch {}

  const resolvedAgy = val(agy) ?? resolveAgy(env ?? process.env);
  const bin = resolvedAgy?.bin || 'agy';
  const preArgs = Array.isArray(resolvedAgy?.args) ? resolvedAgy.args : [];
  const coldArgs = [...preArgs, ...(preArgs.includes('--effort') ? [] : ['--effort', 'low'])];
  const workdir = val(cwd) || process.cwd();
  const py = resolvePython(pythonBin);
  const tz = resolveTimeZone(val(timeZone));
  const childEnv = buildPtyEnv(env ?? process.env, bin, lang, process.platform, tz);

  hookProcessCleanup();

  // Only adopt a read-only warm standby PTY (never inherit `--dangerously-skip-permissions` into a voice preview,
  // and never adopt a slot currently mid-priming — cold-spawn `--effort low` with Volume 0% cleanly instead).
  const adopted = pool?.claim?.({
    allowAnyVoice: true,
    allowActions: false,
    skipPriming: true,
    agy: resolvedAgy,
    cwd: workdir,
    timeZone: tz,
  }) ?? null;

  if (adopted?.child) {
    child = adopted.child;
    agyPid = adopted.agyPid ?? null;
    trustAccepted = !!adopted.trustAccepted;
    duplexConfirmed = !!adopted.duplexConfirmed && adopted.config?.dup === false;
    speakerConfirmed = !!adopted.speakerConfirmed && adopted.config?.chosenVoice === chosen;
    if (duplex === undefined && typeof adopted.config?.dup === 'boolean') restoreDuplexOn = adopted.config.dup;
    recentOutput = adopted.recentOutput ?? '';
    stderrTail = adopted.stderrTail ?? '';
    if (adopted.screenState) {
      screen = createVtScreen(DEFAULT_ROWS, DEFAULT_COLS, adopted.screenState);
    } else if (adopted.screen?.cloneState) {
      screen = createVtScreen(DEFAULT_ROWS, DEFAULT_COLS, adopted.screen.cloneState());
    }
    if (adopted.preVoiceLines) {
      for (const l of adopted.preVoiceLines) {
        if (preVoiceLines.size < 400) preVoiceLines.add(l);
      }
    }
  } else {
    try {
      child = spawnImpl(py, ['-u', '-c', PTY_RUNNER_PY, bin, ...coldArgs], {
        cwd: workdir,
        env: childEnv,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (err) {
      teardown({ status: 'error', error: err?.message || String(err) });
      return { cancel: () => teardown({ isCancel: true }), promise, voice: chosen };
    }
  }

  activeRunners.add(runnerHandle);
  child.stdin?.on?.('error', () => {});
  child.stdout?.setEncoding?.('utf8');
  child.stdout?.on?.('data', handleChunk);

  child.stderr?.setEncoding?.('utf8');
  child.stderr?.on?.('data', (chunk) => {
    const text = String(chunk ?? '');
    const m = text.match(/__JARVIS_PTY_PID__:(\d+)/);
    if (m) agyPid = Number(m[1]);
    const cleaned = text.replace(/__JARVIS_PTY_PID__:\d+\s*/g, '');
    if (cleaned) stderrTail = (stderrTail + cleaned).slice(-2000);
  });

  child.on?.('error', (err) => {
    activeRunners.delete(runnerHandle);
    teardown({ status: 'error', error: err?.code === 'ENOENT' ? 'Antigravity CLI (agy) was not found.' : (err?.message || String(err)) });
  });

  child.on?.('close', (code, sig) => {
    activeRunners.delete(runnerHandle);
    clearTimeout(forceKillTimer);
    forceKillTimer = null;
    teardownChild = null;
    teardownAgyPid = null;
    if (done) return;
    const classified = detectError(`${stderrTail}\n${recentOutput}`);
    teardown({ status: playing ? 'done' : 'error', error: playing ? null : (classified?.message || `Antigravity exited (${sig ?? code ?? 'unknown'}).`) });
  });

  if (adopted?.ready) {
    // Always run `/voice volume 0` before Live starts (skipping redundant duplex/speaker when already confirmed).
    configureAndStart({
      skipEsc: true,
      skipDuplex: duplexConfirmed,
      skipSpeaker: speakerConfirmed,
      delayMs: Math.min(80, cmdGapMs),
    });
  } else if (adopted?.phase === 'configuring' || adopted?.phase === 'waiting_config' || adopted?.phase === 'retrying') {
    configureAndStart({ delayMs: Math.min(120, settleMs) });
  } else {
    addTimer(() => {
      if (!done && phase === 'boot') configureAndStart();
    }, promptTimeoutMs);
  }

  maxPreviewTimer = setTimeout(() => {
    maxPreviewTimer = null;
    if (!done) {
      teardown({
        status: playing || promptSent ? 'done' : 'error',
        error: playing || promptSent ? null : 'Timed out waiting for voice preview.',
      });
    }
  }, maxPreviewMs);
  maxPreviewTimer.unref?.();

  return {
    voice: chosen,
    cancel: () => teardown({ isCancel: true }),
    promise,
  };
}
