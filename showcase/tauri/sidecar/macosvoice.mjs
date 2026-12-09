// Zero-cost, zero-key native macOS TTS using `/usr/bin/say`.
// Synthesizes each sentence to a temporary 24 kHz 16-bit mono WAVE file, scans RIFF chunks properly to find the
// `data` payload (macOS `say` writes JUNK/FLLR padding chunks before `data`), trims leading/trailing silence,
// streams PCM chunks through `onAudio(pcm, rate)`, deletes the temp file, and kills active `say` on `abort()`.
import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const MACOS_RATE = 24000;
export const SAY_BIN = '/usr/bin/say';
export const SENTENCE_TIMEOUT_MS = 30_000;
// 96,000 bytes = 48,000 samples @ 24 kHz 16-bit mono = 2.0 s = exactly 88,200.0 samples @ 44.1 kHz.
// Landing on an exact 44.1 kHz integer sample boundary prevents WebKit AudioBufferSourceNode resampling
// clicks/stutters between chunks, and keeps typical short sentences inside a single seamless audio buffer.
export const DEFAULT_CHUNK_BYTES = 96000;

// Apple's legacy Eloquence formant synthesizers sound robotic/choppy compared to natural/Enhanced/Premium voices.
export const ELOQUENCE_VOICES = new Set([
  'eddy', 'flo', 'grandma', 'grandpa', 'reed', 'rocko', 'sandy', 'shelley',
]);

// Fallback list when `say -v '?'` is unavailable on macOS (natural voices only, no robotic Eloquence voices).
export const FALLBACK_VOICES = [
  { id: 'Luciana', name: 'Luciana (pt-BR)', locale: 'pt_BR' },
  { id: 'Joana', name: 'Joana (pt-PT)', locale: 'pt_PT' },
  { id: 'Samantha', name: 'Samantha (en-US)', locale: 'en_US' },
  { id: 'Daniel', name: 'Daniel (en-GB)', locale: 'en_GB' },
  { id: 'Karen', name: 'Karen (en-AU)', locale: 'en_AU' },
  { id: 'Moira', name: 'Moira (en-IE)', locale: 'en_IE' },
  { id: 'Tessa', name: 'Tessa (en-ZA)', locale: 'en_ZA' },
];

const PT_BR_ORDER = ['luciana', 'fernanda', 'felipe'];
const EN_ORDER = ['samantha', 'daniel', 'karen', 'moira', 'tessa', 'rishi', 'alex', 'nicky', 'aaron', 'martha', 'arthur'];
const NOVELTY = new Set([
  'albert', 'bad news', 'bahh', 'bells', 'boing', 'bubbles', 'cellos', 'fred', 'good news',
  'grandma', 'grandpa', 'jester', 'junior', 'kathy', 'organ', 'ralph', 'rocko', 'superstar',
  'trinoids', 'whisper', 'wobble', 'zarvox',
]);

const baseVoiceName = (id) => String(id ?? '').replace(/\s*\(.*\)\s*$/, '').trim().toLowerCase();
const qualityTier = (id) => (/\((?:premium|neural|siri)\)/i.test(String(id ?? '')) ? 0 : /\((?:enhanced|aprimorad[ao])\)/i.test(String(id ?? '')) ? 1 : 2);
const formatVoiceLabel = (id, locale) => (id.includes('(') ? id : `${id} (${locale.replace('_', '-')})`);

/** True when `id` is one of Apple's legacy robotic Eloquence voices (Shelley, Eddy, Sandy, Reed, Flo, Rocko, Grandma, Grandpa). */
export const isEloquenceVoice = (id) => ELOQUENCE_VOICES.has(baseVoiceName(id));

/** Parses `say -v '?'` stdout and ranks natural Brazilian Portuguese voices first (Luciana/Enhanced/Premium), followed by top natural English voices, filtering out novelty & robotic Eloquence voices. */
export function parseMacosVoices(stdout) {
  const parsed = [];
  const seen = new Set();
  for (const raw of String(stdout ?? '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const m = /^(.+?)\s+([a-z]{2,3}[_-][A-Za-z0-9]{2,4}(?:[_-][A-Za-z0-9]+)?)\s+#/.exec(line);
    if (!m) continue;
    const id = m[1].trim();
    const locale = m[2].trim().replace('-', '_');
    if (!id || seen.has(id)) continue;
    seen.add(id);
    parsed.push({ id, name: formatVoiceLabel(id, locale), locale });
  }
  if (!parsed.length) return [];

  const ptBr = [];
  const ptBrEloq = [];
  const ptOther = [];
  const en = [];
  for (const v of parsed) {
    const base = baseVoiceName(v.id);
    if (NOVELTY.has(base)) continue;
    if (v.locale === 'pt_BR') {
      if (ELOQUENCE_VOICES.has(base)) ptBrEloq.push(v);
      else ptBr.push(v);
    } else if (v.locale.startsWith('pt_')) {
      if (ELOQUENCE_VOICES.has(base)) continue;
      ptOther.push(v);
    } else if (v.locale.startsWith('en_')) {
      if (ELOQUENCE_VOICES.has(base)) continue;
      if (EN_ORDER.includes(base)) en.push(v);
    }
  }

  const rankBy = (list, order) => list.sort((a, b) => {
    const ia = order.indexOf(baseVoiceName(a.id));
    const ib = order.indexOf(baseVoiceName(b.id));
    const ra = ia >= 0 ? ia : order.length;
    const rb = ib >= 0 ? ib : order.length;
    if (ra !== rb) return ra - rb;
    const qa = qualityTier(a.id);
    const qb = qualityTier(b.id);
    if (qa !== qb) return qa - qb;
    return a.id.localeCompare(b.id);
  });

  // Only include robotic Eloquence pt-BR voices if no natural pt-BR voice is installed at all.
  const ptBrPicked = ptBr.length ? ptBr : ptBrEloq;
  rankBy(ptBrPicked, PT_BR_ORDER);
  ptOther.sort((a, b) => qualityTier(a.id) - qualityTier(b.id) || a.id.localeCompare(b.id));
  rankBy(en, EN_ORDER);

  // Keep English concise: prefer highest-quality primary voices, capped so the dropdown stays clean.
  const enTop = [];
  const enBases = new Set();
  for (const v of en) {
    const base = baseVoiceName(v.id);
    if (enBases.has(base)) continue;
    enBases.add(base);
    enTop.push(v);
    if (enTop.length >= 10) break;
  }

  const out = [...ptBrPicked, ...ptOther, ...enTop];
  return out.length ? out : parsed.slice(0, 20);
}

let cachedVoices = null;

/** Installed macOS `say` voices (ranked natural PT-BR first, then top natural English). Cached after first lookup on macOS. */
export function listMacosVoices({ execSyncImpl = execFileSync, platform = process.platform, bin = SAY_BIN, force = false } = {}) {
  if (platform !== 'darwin') return [];
  const useCache = execSyncImpl === execFileSync && bin === SAY_BIN && platform === process.platform;
  if (useCache && !force && cachedVoices) return cachedVoices;
  let voices = [];
  try {
    const stdout = execSyncImpl(bin, ['-v', '?'], { encoding: 'utf8', timeout: 5000, windowsHide: true });
    voices = parseMacosVoices(stdout);
  } catch {
    voices = [];
  }
  const result = voices.length ? voices : FALLBACK_VOICES.map((v) => ({ ...v }));
  if (useCache) cachedVoices = result;
  return result;
}

/** Picks the best natural default macOS voice for `uiLang` ('pt-BR' → Luciana / natural pt_BR; 'en' → Samantha / Daniel / natural en_*). */
export function defaultMacosVoice(uiLang = 'pt-BR', voices = listMacosVoices()) {
  const list = Array.isArray(voices) && voices.length ? voices : FALLBACK_VOICES;
  const natural = list.filter((v) => !isEloquenceVoice(v.id));
  if (uiLang === 'pt-BR') {
    return (
      natural.find((v) => baseVoiceName(v.id) === 'luciana' && v.locale === 'pt_BR')?.id
      ?? natural.find((v) => v.id === 'Luciana')?.id
      ?? natural.find((v) => v.locale === 'pt_BR')?.id
      ?? natural.find((v) => v.locale?.startsWith('pt_'))?.id
      ?? list.find((v) => v.locale === 'pt_BR')?.id
      ?? list.find((v) => v.locale?.startsWith('pt_'))?.id
      ?? natural[0]?.id
      ?? list[0]?.id
      ?? 'Luciana'
    );
  }
  return (
    natural.find((v) => baseVoiceName(v.id) === 'samantha')?.id
    ?? natural.find((v) => baseVoiceName(v.id) === 'daniel')?.id
    ?? natural.find((v) => v.locale?.startsWith('en_'))?.id
    ?? list.find((v) => v.locale?.startsWith('en_'))?.id
    ?? natural[0]?.id
    ?? list[0]?.id
    ?? 'Samantha'
  );
}

/** Strips `[mood]` voice cues and cleans whitespace so `/usr/bin/say` never reads bracketed cues aloud. */
export function plainMacosText(text) {
  return String(text ?? '')
    .replace(/\[[^\]]*\]/g, ' ')
    .replace(/[`*_~]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Parses a RIFF/WAVE buffer by walking chunks (skipping JUNK, FLLR, LIST, etc. that macOS `say` emits before `data`).
 * Validates PCM format/bit-depth and downmixes multi-channel audio to mono so WebAudio `voice-out.js` always receives
 * clean 16-bit mono PCM at the declared `rate`.
 * Returns `{ pcm: Buffer, rate: number, channels: 1, bitsPerSample: 16 }`.
 */
export function parseWavPcm(buf) {
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  if (b.length < 12 || b.toString('ascii', 0, 4) !== 'RIFF' || b.toString('ascii', 8, 12) !== 'WAVE') {
    throw new Error('Invalid WAVE output from macOS say');
  }
  let audioFormat = 1;
  let channels = 1;
  let rate = MACOS_RATE;
  let bitsPerSample = 16;
  let offset = 12;
  while (offset + 8 <= b.length) {
    const id = b.toString('ascii', offset, offset + 4);
    const size = b.readUInt32LE(offset + 4);
    const bodyStart = offset + 8;
    const bodyEnd = Math.min(b.length, bodyStart + size);
    if (id === 'fmt ' && bodyEnd - bodyStart >= 16) {
      audioFormat = b.readUInt16LE(bodyStart);
      channels = b.readUInt16LE(bodyStart + 2) || 1;
      rate = b.readUInt32LE(bodyStart + 4) || MACOS_RATE;
      bitsPerSample = b.readUInt16LE(bodyStart + 14) || 16;
    } else if (id === 'data') {
      if (audioFormat !== 1 || bitsPerSample !== 16) {
        throw new Error(`Unsupported WAVE format from macOS say (format=${audioFormat}, bits=${bitsPerSample})`);
      }
      const frameBytes = channels * 2;
      const frames = Math.floor((bodyEnd - bodyStart) / frameBytes);
      if (channels === 1) {
        const evenLen = frames * 2;
        return { pcm: b.subarray(bodyStart, bodyStart + evenLen), rate, channels: 1, bitsPerSample: 16 };
      }
      const mono = Buffer.allocUnsafe(frames * 2);
      for (let i = 0; i < frames; i++) {
        let sum = 0;
        const base = bodyStart + i * frameBytes;
        for (let ch = 0; ch < channels; ch++) sum += b.readInt16LE(base + ch * 2);
        mono.writeInt16LE(Math.round(sum / channels), i * 2);
      }
      return { pcm: mono, rate, channels: 1, bitsPerSample: 16 };
    }
    // RIFF chunks are padded to an even byte boundary.
    offset = bodyStart + size + (size & 1);
  }
  throw new Error('WAVE output has no data chunk');
}

/** Trims leading and trailing near-silence (leaving a small pad + gentle 3 ms fade) so consecutive sentences flow smoothly without clicks. */
export function trimPcmSilence(pcm, rate = MACOS_RATE) {
  const evenLen = pcm.byteLength & ~1;
  if (evenLen < 2) return Buffer.alloc(0);
  const samples = new Int16Array(pcm.buffer.slice(pcm.byteOffset, pcm.byteOffset + evenLen));
  const loud = 350;
  const pad = Math.round(rate * 0.03);
  let a = 0;
  let b = samples.length - 1;
  while (a < samples.length && Math.abs(samples[a]) < loud) a++;
  if (a === samples.length) return Buffer.from(samples.buffer);
  while (b > a && Math.abs(samples[b]) < loud) b--;
  const out = samples.slice(Math.max(0, a - pad), Math.min(samples.length, b + 1 + pad));
  const fade = Math.min(Math.round(rate * 0.003), Math.floor(out.length / 4));
  for (let i = 0; i < fade; i++) {
    const g = i / fade;
    out[i] = Math.round(out[i] * g);
    out[out.length - 1 - i] = Math.round(out[out.length - 1 - i] * g);
  }
  return Buffer.from(out.buffer);
}

const activeFiles = new Set();
const activeChildren = new Set();
let exitHooked = false;
function hookExit() {
  if (exitHooked) return;
  exitHooked = true;
  process.on('exit', () => {
    for (const c of activeChildren) { try { c.kill('SIGKILL'); } catch {} }
    for (const f of activeFiles) { try { fs.unlinkSync(f); } catch {} }
  });
}

let tmpSeq = 0;
const safeVoice = (v) => {
  const s = String(v ?? '').trim();
  if (!s || s.startsWith('-') || /[\x00-\x1f\x7f]/.test(s) || s.length > 120) return null;
  return s;
};

/**
 * Local macOS TTS session matching GeminiVoice / StudioVoice:
 * open(), say(text), end(), abort(), onAudio(pcm, rate), onEnd(), onError(err).
 */
export class MacosVoice {
  constructor({
    voice = null,
    rate = MACOS_RATE,
    bin = SAY_BIN,
    execFileImpl = execFile,
    onAudio,
    onEnd,
    onError,
    sentenceTimeout = SENTENCE_TIMEOUT_MS,
    chunkBytes = DEFAULT_CHUNK_BYTES,
    trim = true,
  } = {}) {
    const picked = safeVoice(voice);
    this.voice = (picked && !isEloquenceVoice(picked)) ? picked : defaultMacosVoice();
    this.rate = rate;
    this.bin = bin;
    this.execFileImpl = execFileImpl;
    this.onAudio = onAudio;
    this.onEnd = onEnd;
    this.onError = onError;
    this.sentenceTimeout = sentenceTimeout;
    this.chunkBytes = Math.max(2, chunkBytes & ~1);
    this.trim = trim;
    this.queue = [];
    this.state = 'new'; // new → open → done
    this.ending = false;
    this.busy = false;
    this.heard = false;
    this.child = null;
    this.tmpWav = null;
  }

  open() {
    if (this.state !== 'new') return this;
    this.state = 'open';
    return this;
  }

  say(text) {
    if (this.state === 'done' || this.ending) return;
    const clean = plainMacosText(text);
    if (!clean) return;
    if (this.state === 'new') this.open();
    this.queue.push(clean);
    this.pump();
  }

  end() {
    if (this.state === 'done' || this.ending) return;
    this.ending = true;
    if (!this.busy && !this.queue.length) {
      this.finish();
      return;
    }
    this.pump();
  }

  abort() {
    if (this.state === 'done') return;
    this.state = 'done';
    this.queue.length = 0;
    const c = this.child;
    this.child = null;
    if (c) {
      activeChildren.delete(c);
      try { c.kill('SIGTERM'); } catch {}
      const t = setTimeout(() => { try { c.kill('SIGKILL'); } catch {} }, 500);
      t.unref?.();
    }
    const f = this.tmpWav;
    this.tmpWav = null;
    if (f) {
      activeFiles.delete(f);
      try { fs.unlinkSync(f); } catch {}
    }
  }

  pump() {
    if (this.state !== 'open' || this.busy) return;
    const text = this.queue.shift();
    if (text == null) {
      if (this.ending) this.finish();
      return;
    }
    this.busy = true;
    hookExit();
    const tmpWav = path.join(os.tmpdir(), `jarvis-say-${process.pid}-${++tmpSeq}-${Date.now()}.wav`);
    this.tmpWav = tmpWav;
    activeFiles.add(tmpWav);

    const args = [
      '-v', this.voice,
      '--file-format=WAVE',
      `--data-format=LEI16@${this.rate}`,
      '-o', tmpWav,
      '--', text,
    ];

    let child;
    try {
      child = this.execFileImpl(this.bin, args, { timeout: this.sentenceTimeout, windowsHide: true }, (err) => {
        if (child) activeChildren.delete(child);
        if (this.child === child) this.child = null;
        if (this.tmpWav === tmpWav) this.tmpWav = null;
        activeFiles.delete(tmpWav);

        const cleanup = () => { try { fs.unlinkSync(tmpWav); } catch {} };

        if (this.state === 'done') {
          cleanup();
          return;
        }
        if (err) {
          cleanup();
          const e = new Error(`macOS say failed: ${err.message || err}`);
          e.heard = this.heard;
          this.fail(e);
          return;
        }

        let buf;
        try {
          buf = fs.readFileSync(tmpWav);
        } catch (readErr) {
          cleanup();
          const e = new Error(`macOS say output unreadable: ${readErr.message || readErr}`);
          e.heard = this.heard;
          this.fail(e);
          return;
        } finally {
          cleanup();
        }

        let parsed;
        try {
          parsed = parseWavPcm(buf);
        } catch (parseErr) {
          parseErr.heard = this.heard;
          this.fail(parseErr);
          return;
        }

        const pcm = this.trim ? trimPcmSilence(parsed.pcm, parsed.rate) : parsed.pcm;
        if (pcm.byteLength >= 2) {
          this.heard = true;
          for (let i = 0; i < pcm.byteLength; i += this.chunkBytes) {
            if (this.state === 'done') return;
            const end = Math.min(pcm.byteLength, i + this.chunkBytes);
            const slice = pcm.subarray(i, end);
            if (slice.byteLength >= 2) this.onAudio?.(slice, parsed.rate);
          }
        }
        this.busy = false;
        this.pump();
      });
    } catch (spawnErr) {
      activeFiles.delete(tmpWav);
      if (this.tmpWav === tmpWav) this.tmpWav = null;
      try { fs.unlinkSync(tmpWav); } catch {}
      spawnErr.heard = this.heard;
      this.fail(spawnErr);
      return;
    }

    if (child) {
      this.child = child;
      activeChildren.add(child);
    }
  }

  finish() {
    if (this.state === 'done') return;
    this.state = 'done';
    this.queue.length = 0;
    this.onEnd?.();
  }

  fail(err) {
    if (this.state === 'done') return;
    this.state = 'done';
    this.queue.length = 0;
    this.onError?.(err);
  }
}
