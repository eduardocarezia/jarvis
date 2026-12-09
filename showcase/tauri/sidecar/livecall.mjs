// A Live call as Jarvis runs it: the glue between the Live brain (livebrain.mjs) and the rest of the app. A tap of the
// talk chord opens or hangs up the call (toggle), the helper's mic frames go in (pcm), her voice goes to the overlay's
// player as speech chunks, cutting in stops it at once, captions become bubbles (yours in the listening bubble, hers
// as a reply in the agent stream, the same one Classic uses), and the tool tags show as in Classic. A failure hangs up
// and shows one card offering Classic. Overlay messages (through ui):
//   {kind:'live', state, hint}  connecting | listening | thinking | closed; hint: the listening bubble's words
//   {kind:'live', heard}        what they're saying, so far
//   {kind:'live', turn:true}    she's answering: the listening bubble makes way for her reply
// The helper hears {type:'live_capture', on} (through send) to start and stop the call's mic.
import { toolLog } from './safety.mjs';
import { sidecarT } from './i18n.mjs';

const ERROR_KEYS = new Set(['key', 'quota', 'network', 'dropped', 'mic', 'mic_permission']);
const ERRORS = {
  agy: {
    en: "Antigravity Live couldn't start. Make sure the Antigravity CLI (agy) is signed in, or switch to Classic.",
    'pt-BR': 'Não consegui iniciar o Antigravity Live. Verifique se o Antigravity CLI (agy) está conectado ou mude para o Clássico.',
  },
};
export const liveErrorText = (reason, lang = 'en') => {
  if (Object.prototype.hasOwnProperty.call(ERRORS, reason)) {
    return ERRORS[reason][lang === 'en' ? 'en' : 'pt-BR'];
  }
  return sidecarT(lang, `live.err.${ERROR_KEYS.has(reason) ? reason : 'dropped'}`);
};
export const SWITCH_TO_CLASSIC = 'Switch to Classic';
// ponytail: how long held draw marks wait for her voice before drawing anyway (a walkthrough step waiting for a click
// gets no voice until after it). A guess: needs a calibration pass on a real call, with a real mic and speakers.
export const DRAW_HOLD_MS = 5000;
// ponytail: cutting in on her locally (story 10). Mic loudness (RMS, fraction of full scale) held this long while her
// reply plays stops it before Gemini's `interrupted` arrives. When RNNoise neural VAD is present (`pcm(data, vad)`),
// require `vad >= vadThreshold` held for `vadHoldMs` so background mic noise never falsely interrupts speech.
export const CUT_IN = { rms: 0.04, minSpeechRms: 0.008, holdMs: 150, vadThreshold: 0.65, vadHoldMs: 220, minActiveRatio: 0.35 };
// Acoustic tail after scheduled playback ends before opening mic gate back up in Half-Duplex / echo guard.
export const ECHO_TAIL_MS = 280;
// Pre-connect audio ring buffer: while the Live session connects, capture denoised PCM up to this window and flush
// it into the session the moment it reaches `listening` so opening words are never clipped.
export const PREBUFFER_MAX_MS = 3000;
// Smart Live idle auto-hangup choices in seconds (0 = off).
export const LIVE_IDLE_CHOICES = [0, 30, 45, 60, 120];
export const DEFAULT_LIVE_IDLE_SECS = 45;
// After a hang-up the wake word waits until her voice sent so far has had time to play, plus this long, so her goodbye
// ("Very good, Jarvis signing off") can't open a new call.
export const WAKE_SETTLE_MS = 1000;
// A hung-up call gets a memory pass only when he said at least this many characters in it.
export const MIN_LEARN_CHARS = 20;

// Maps text to a diacritic/case/punctuation-insensitive skeleton plus the UTF-16 end index of each skeleton char.
function buildLooseCaptionMap(str) {
  const chars = [];
  const ends = [];
  let prevSpace = true;
  for (let i = 0; i < str.length;) {
    const cp = str.codePointAt(i);
    const step = cp > 0xffff ? 2 : 1;
    const raw = str.slice(i, i + step);
    const endIdx = i + step;
    i = endIdx;
    if (/\s/.test(raw)) {
      if (!prevSpace) {
        chars.push(' ');
        ends.push(endIdx);
        prevSpace = true;
      }
      continue;
    }
    const base = raw.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
    for (let j = 0; j < base.length; j++) {
      const c = base[j];
      if (/[\p{L}\p{N}]/u.test(c)) {
        chars.push(c);
        ends.push(endIdx);
        prevSpace = false;
      }
    }
  }
  while (chars.length && chars[chars.length - 1] === ' ') {
    chars.pop();
    ends.pop();
  }
  return { norm: chars.join(''), ends };
}

/**
 * Computes the safe append-only suffix to stream into the overlay bubble when `next` updates `shown`.
 * - Exact prefix extensions emit `next.slice(shown.length)`.
 * - Minor accent/punctuation/reflow revisions emit ONLY the newly added suffix (never re-emitting already-shown words).
 * - Transient shorter/partial redraws are ignored so `shown` is never corrupted.
 */
export function nextAgentCaptionDelta(shown, next) {
  const s = String(shown ?? '');
  const n = String(next ?? '');
  if (!n || n === s) return { delta: '', nextShown: s };
  if (!s) return { delta: n, nextShown: n };
  if (n.startsWith(s)) return { delta: n.slice(s.length), nextShown: n };
  if (s.startsWith(n)) return { delta: '', nextShown: s };

  const sm = buildLooseCaptionMap(s);
  const nm = buildLooseCaptionMap(n);
  if (!sm.norm) return { delta: n, nextShown: n };
  if (!nm.norm || nm.norm.length < sm.norm.length) return { delta: '', nextShown: s };

  let endPos = -1;
  if (nm.norm.startsWith(sm.norm)) {
    endPos = nm.ends[sm.norm.length - 1];
  } else if (sm.norm.length >= 6) {
    const matchAt = nm.norm.indexOf(sm.norm);
    if (matchAt >= 0) endPos = nm.ends[matchAt + sm.norm.length - 1];
  }
  if (endPos < 0) return { delta: '', nextShown: s };

  let delta = n.slice(endPos);
  if (/[.,!?;:…]["')»]?$/.test(s.trimEnd())) {
    delta = delta.replace(/^[.,!?;:…]+/, '');
  }
  if (/\s$/.test(s) && /^\s/.test(delta)) {
    delta = delta.replace(/^[ \t]+/, '');
  }
  return { delta, nextShown: delta || nm.norm.length >= sm.norm.length ? n : s };
}

// RMS of a base64 16 kHz s16le mono frame, as a fraction of full scale, and its length in ms.
const frameLevel = (data) => {
  const b = Buffer.from(data, 'base64'), n = b.length >> 1;
  let sum = 0;
  for (let i = 0; i < n; i++) { const v = b.readInt16LE(i * 2) / 32768; sum += v * v; }
  return { rms: n ? Math.sqrt(sum / n) : 0, ms: n / 16 };
};

/**
 * makeBrain(emit): a Live brain for one call (async: the key is looked up first). ask: the app's yes/no card.
 * toClassic: switches the voice mode to Classic. anim(name): a tool's tag, as Classic shows it. hangUpHint: how to hang
 * up, for the listening bubble (a value or a function). newTurn: each of their turns in the call starts a new request,
 * the way Classic starts one per message (per-turn Allows, freshness and the hold after send_agent). onEnd(messages,
 * why): at hang-up, what was said in the call as conversation messages (brain.mjs transcript's shape: his words, hers,
 * the tools and what they returned), for the memory pass Classic runs when a conversation ends; only when he said
 * enough (MIN_LEARN_CHARS), and never when the app quits.
 */
export function createLiveCall({
  makeBrain,
  ui,
  send,
  ask,
  toClassic,
  anim = () => null,
  hangUpHint = '',
  uiLang = 'en',
  newTurn = () => {},
  log = () => {},
  inkStarted = () => {},
  onEnd = () => {},
  onIdleHangUp = () => {},
  holdMs = DRAW_HOLD_MS,
  cutIn = CUT_IN,
  duplex = true,
  vadThreshold = null,
  prebufferMaxMs = PREBUFFER_MAX_MS,
  idleSecs = 0,
  liveSpeed = 1,
  now = Date.now,
}) {
  const lang = () => (typeof uiLang === 'function' ? uiLang() : uiLang) || 'en';
  const isDuplex = () => (typeof duplex === 'function' ? duplex() : duplex) !== false;
  const currentSpeed = () => {
    const raw = Number(typeof liveSpeed === 'function' ? liveSpeed() : liveSpeed);
    return Number.isFinite(raw) && raw >= 1 && raw <= 2.25 ? raw : 1;
  };
  const currentVadThreshold = () => {
    const raw = typeof vadThreshold === 'function' ? vadThreshold() : vadThreshold;
    return typeof raw === 'number' && Number.isFinite(raw) ? raw : (cutIn.vadThreshold ?? 0.65);
  };
  let brain = null, call = 0, capturing = false, opening = false;
  let ready = false, pending = [], pendingNotes = []; // ready: the call is up; pending: crops/notes waiting for it
  let prebuffer = [], prebufferMs = 0; // ring buffer of pre-connect PCM frames (up to prebufferMaxMs)
  let idleTimer = null; // smart idle auto-hangup timer (active only while quiet in listening)
  let turn = null; // her reply on screen: { shown, speech }
  let lastShownAgent = ''; // prevents a late `caption(done:true)` after `state:listening` from re-opening and duplicating the reply
  let request; // the request their turn started (newTurn's), for the log
  let speechId = null; // the reply audio playing now
  let playEnd = 0, wakeAfter = 0; // when her voice received so far ends playing; no wake opens a call before wakeAfter
  let cutId = null, loudMs = 0; // cutId: the reply he cut in on (its late audio is dropped); loudMs: how long he's been loud
  const silenceFor = (base64Pcm) => Buffer.alloc(Buffer.byteLength(base64Pcm, 'base64')).toString('base64');
  // draw in the call: its lines are said by her after the tool answers, so its overlay segments are held here (by
  // tool call id) and released when her voice after that answer starts. answered: the answer went out.
  const held = new Map(); // id → { segs: [ui message], answered, timer }
  // The call's words, for the memory pass at hang-up. A caption is the whole turn so far; kept: how much of it is in
  // messages already (a tool call keeps his words up to it, so his turn comes before the tool it led to).
  let messages = [], words = { user: { text: '', kept: 0 }, jarvis: { text: '', kept: 0 } };
  const clearIdle = () => { if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; } };
  const armIdle = () => {
    clearIdle();
    const secs = Number(typeof idleSecs === 'function' ? idleSecs() : idleSecs) || 0;
    if (secs <= 0 || !brain || !ready || !brain.quiet()) return;
    idleTimer = setTimeout(() => {
      idleTimer = null;
      if (!brain || !ready || !brain.quiet()) return;
      hangUp('idle');
      try { onIdleHangUp(); } catch {}
    }, secs * 1000);
    idleTimer.unref?.();
  };
  const clearPrebuffer = () => { prebuffer = []; prebufferMs = 0; };
  const keep = (who) => {
    const w = words[who], t = w.text.slice(w.kept).trim();
    w.kept = w.text.length;
    if (t) messages.push(who === 'user' ? { role: 'user', content: t } : { role: 'assistant', content: [{ type: 'text', text: t }] });
  };
  const keepAll = () => { keep('user'); keep('jarvis'); };
  const turnDone = (who) => { keep(who); words[who] = { text: '', kept: 0 }; };
  const release = (id, voiced) => {
    const h = held.get(id);
    if (!h) return;
    held.delete(id); clearTimeout(h.timer);
    for (const m of h.segs) ui(voiced ? m : { ...m, e: { ...m.e, beats: m.e.beats.map((b) => ({ ...b, voiced: false })) } });
  };
  const flushDraws = () => { for (const id of [...held.keys()]) release(id, false); };
  const holdTimer = (id) => { const h = held.get(id); clearTimeout(h.timer); h.timer = setTimeout(() => release(id, false), holdMs); };

  const capture = (on) => { if (capturing !== on) { capturing = on; send({ type: 'live_capture', on }); } };
  const startTurn = () => {
    if (turn) return;
    turn = { shown: '', speech: speechId };
    ui({ kind: 'live', turn: true });
    ui({ kind: 'agent', e: { type: 'start' } });
  };
  const endTurn = () => {
    if (!turn) return;
    if (turn.shown) lastShownAgent = turn.shown;
    ui({ kind: 'agent', e: { type: 'done', speech: turn.speech ?? undefined } });
    turn = null;
  };
  const closed = () => {
    clearIdle();
    flushDraws();
    ready = false; pending = []; pendingNotes = [];
    clearPrebuffer();
    capture(false);
    ui({ kind: 'speech', stop: true });
    endTurn();
    lastShownAgent = '';
    speechId = null;
    loudMs = 0;
    ui({ kind: 'live', state: 'closed' });
  };

  function onEvent(me, e) {
    if (me !== call) return; // a call already hung up
    switch (e.type) {
      case 'turn':
        clearIdle();
        lastShownAgent = '';
        stats.turns++;
        request = newTurn();
        return;
      case 'state':
        if (e.state === 'closed') return; // closed() runs once, from hangUp or the error
        if (e.state === 'connecting') {
          clearIdle();
          if (brain && !brain.handlesAudio) capture(true);
        }
        if (e.state !== 'connecting') {
          ready = true;
          for (const [d, m] of pending.splice(0)) brain?.pushImage(d, m);
        }
        if (e.state === 'listening') {
          if (brain && !brain.handlesAudio) {
            capture(true);
            if (prebuffer.length) {
              const frames = prebuffer.splice(0);
              prebufferMs = 0;
              // Trim leading pure-silence frames when neural VAD confirmed no speech, so opening the socket doesn't burst noise.
              let firstIdx = 0;
              while (firstIdx < frames.length && frames[firstIdx].silent) firstIdx++;
              for (let i = firstIdx; i < frames.length; i++) brain.pushAudio(frames[i].data);
            }
          }
          if (pendingNotes.length) {
            for (const note of pendingNotes.splice(0)) brain?.news(note);
          }
          flushDraws();
          if (turn && !speechId) endTurn();
          armIdle();
        } else {
          clearIdle();
        }
        if (e.state !== 'speaking') ui({ kind: 'live', state: e.state, hint: e.state === 'listening' ? `${sidecarT(lang(), 'live.listening')} ${typeof hangUpHint === 'function' ? hangUpHint() : hangUpHint}`.trim() : e.state === 'connecting' ? sidecarT(lang(), 'live.connecting') : undefined });
        return;
      case 'audio':
        clearIdle();
        stats.voice++;
        if (e.id === cutId) return;
        for (const [id, h] of [...held]) if (h.answered) release(id, true);
        if (!turn && speechId !== e.id) lastShownAgent = '';
        speechId = e.id;
        {
          const spd = currentSpeed();
          playEnd = Math.max(playEnd, now()) + ((Buffer.byteLength(e.pcm ?? '', 'base64') / 2 / (e.rate || 24000)) * 1000) / spd;
          if (turn) turn.speech ??= e.id;
          ui({ kind: 'speech', id: e.id, rate: e.rate, pcm: e.pcm, ...(spd > 1.01 ? { speed: spd } : {}) });
        }
        return;
      case 'audioEnd':
        flushDraws();
        ui({ kind: 'speech', id: e.id, end: true });
        if (speechId === e.id) speechId = null;
        if (brain?.quiet()) armIdle();
        return;
      case 'interrupted':
        clearIdle();
        turnDone('jarvis'); // her half-said reply
        flushDraws();
        ui({ kind: 'speech', stop: true });
        speechId = null;
        endTurn();
        lastShownAgent = '';
        if (brain?.quiet()) armIdle();
        return;
      case 'caption': {
        clearIdle();
        const who = e.who === 'user' ? 'user' : 'jarvis';
        const nextText = String(e.text ?? '');
        // Guard against transient shorter partial redraws shrinking recorded words.
        if (nextText.length >= words[who].text.length || !words[who].text.startsWith(nextText)) {
          words[who].text = nextText;
        }
        if (e.done) turnDone(who);
        if (who === 'user') {
          const userText = e.done ? nextText : words.user.text;
          stats.heard = Math.max(stats.heard, userText.length);
          if (!e.done && userText) ui({ kind: 'live', heard: userText });
          return;
        }
        let baseShown = turn ? turn.shown : '';
        if (!turn && lastShownAgent) {
          const prevNorm = buildLooseCaptionMap(lastShownAgent).norm;
          const nextNorm = buildLooseCaptionMap(nextText).norm;
          if (!nextNorm || nextNorm === prevNorm || prevNorm.startsWith(nextNorm)) {
            return;
          }
          if (nextNorm.startsWith(prevNorm)) {
            baseShown = lastShownAgent;
          } else {
            lastShownAgent = '';
          }
        }
        startTurn();
        const { delta, nextShown } = nextAgentCaptionDelta(baseShown, nextText);
        if (delta) ui({ kind: 'agent', e: { type: 'text', text: delta } });
        turn.shown = nextShown;
        lastShownAgent = nextShown;
        if (e.done) endTurn();
        return;
      }
      case 'tool':
        clearIdle();
        log('tool', toolLog({ turn: request, id: e.id, name: e.name, args: e.args }));
        keepAll();
        messages.push({ role: 'assistant', content: [{ type: 'tool_call', name: e.name, args: e.args }] });
        startTurn();
        ui({ kind: 'agent', e: { type: 'tool', id: e.id, anim: anim(e.name) } });
        return;
      case 'toolEnd':
        messages.push({ role: 'tool', content: [{ content: String(e.output ?? ''), isError: !e.ok }] });
        // Cancelled or failed: what it held never draws (a cancelled drawing is taken off the overlay).
        if (held.has(e.id)) { if (e.ok) { held.get(e.id).answered = true; holdTimer(e.id); } else { clearTimeout(held.get(e.id).timer); held.delete(e.id); } }
        ui({ kind: 'agent', e: { type: 'tool_end', id: e.id, isError: !e.ok } });
        return;
      case 'error':
        fail(e.reason, e.message);
    }
  }

  // A call still being made: dropped before it opens (whatever it makes is stopped), and its crops with it.
  const dropOpening = () => { clearIdle(); opening = false; call++; pending = []; pendingNotes = []; clearPrebuffer(); capture(false); ui({ kind: 'live', state: 'closed' }); };

  // What each call heard, for the log (no words, only counts and levels): mic seconds and level, Gemini's turns,
  // how many characters it transcribed from him, and how many chunks of her voice came back.
  const newStats = () => ({ ms: 0, sq: 0, peak: 0, turns: 0, heard: 0, voice: 0 });
  let stats = newStats();
  const callStats = () => ({ micSecs: +(stats.ms / 1000).toFixed(1), micRms: +(stats.ms ? Math.sqrt(stats.sq / stats.ms) : 0).toFixed(4),
    micPeak: +stats.peak.toFixed(4), turns: stats.turns, heardChars: stats.heard, voiceChunks: stats.voice });

  function hangUp(why = 'tap') {
    if (opening) { dropOpening(); return true; }
    if (!brain) return false;
    const b = brain;
    brain = null; call++;
    b.stop();
    wakeAfter = Math.max(now(), playEnd) + WAKE_SETTLE_MS;
    closed();
    log('live_end', { why, ...callStats() });
    keepAll();
    const said = messages; messages = [];
    // Quitting cuts a pass off at exit (maybe after forgetting a fact, before adding its replacement); a call where he
    // said under ~20 characters ("Hey", "Stop") has nothing to learn.
    const heard = said.filter((m) => m.role === 'user').reduce((n, m) => n + m.content.length, 0);
    if (why !== 'quit' && heard >= MIN_LEARN_CHARS) {
      try { Promise.resolve(onEnd(said, why)).catch((err) => console.error('[live] memory pass', err?.message)); } catch (err) { console.error('[live] memory pass', err?.message); }
    }
    return true;
  }

  async function fail(reason, message) {
    if (brain) { hangUp(reason); log('live_error', { reason, message: String(message ?? '').slice(0, 200) }); }
    const l = lang();
    const yes = await ask({ placeholder: liveErrorText(reason, l), choices: [sidecarT(l, 'live.switchToClassic'), sidecarT(l, 'live.notNow')] });
    if (yes) toClassic();
  }

  return {
    get open() { return !!brain || opening; },
    /** Whether a wake word may open a call now: none is open, and her last voice has had time to play out. */
    wakeOk() { return !brain && !opening && now() >= wakeAfter; },
    /** Opens the call, or hangs up the open one. */
    async toggle() {
      if (brain) return hangUp('tap');
      if (opening) return hangUp('tap');
      const me = ++call;
      opening = true;
      ui({ kind: 'live', state: 'connecting', hint: sidecarT(lang(), 'live.connecting') });
      let b;
      try { b = await makeBrain((e) => onEvent(me, e)); } catch (err) {
        if (me !== call) return;
        dropOpening();
        return fail('network', err?.message);
      }
      if (me !== call) return b.stop(); // hung up (a mode switch, sleep) while it was being made
      opening = false;
      brain = b;
      stats = newStats();
      messages = []; words = { user: { text: '', kept: 0 }, jarvis: { text: '', kept: 0 } };
      log('live_start', {});
      await b.start();
    },
    hangUp,
    /** A problem outside the call itself (the helper's mic): hang up and show the card. */
    fail,
    pcm(data, vad, active) {
      const hasVad = typeof vad === 'number' && Number.isFinite(vad);
      const hasActive = typeof active === 'number' && Number.isFinite(active);
      // Pre-connect ring buffer: hold incoming denoised PCM while connecting (non-handlesAudio brains) so opening words are never lost.
      if (opening || (brain && !brain.handlesAudio && !ready)) {
        const { rms, ms } = frameLevel(data);
        const silent = hasVad && vad < 0.15 && rms < 0.002;
        prebuffer.push({ data, ms, silent });
        prebufferMs += ms;
        while (prebufferMs > prebufferMaxMs && prebuffer.length > 1) {
          prebufferMs -= prebuffer.shift().ms;
        }
        return;
      }
      if (!brain || brain.handlesAudio) return;
      const { rms, ms } = frameLevel(data);
      stats.ms += ms; stats.sq += rms * rms * ms; stats.peak = Math.max(stats.peak, rms);
      const thresh = currentVadThreshold();
      const minActive = cutIn.minActiveRatio ?? 0.35;
      const minSpeechRms = cutIn.minSpeechRms ?? 0.008;
      const activeOk = !hasActive || active >= minActive;
      const speechDetected = hasVad
        ? (vad >= thresh && activeOk && rms >= minSpeechRms)
        : (rms >= cutIn.rms);

      // Playback-aware echo/barge-in gate: Jarvis's voice plays in WKWebView (separate process from jarvis-voice),
      // so speaker output can leak into the mic. Gate non-barge-in audio while playing to stop false server interrupts.
      const playingNow = !!speechId || now() < playEnd + ECHO_TAIL_MS;
      const duplexOn = isDuplex();
      if (playingNow && !duplexOn) {
        // Half-Duplex: mute mic upstream while Jarvis speaks so neither speaker echo nor ambient noise can cut in.
        loudMs = 0;
        brain.pushAudio(silenceFor(data));
        return;
      }
      if (playingNow && !speechDetected) {
        // Full-Duplex while Jarvis is speaking: suppress quiet/low-VAD/non-sustained frames to block speaker echo.
        loudMs = 0;
        brain.pushAudio(silenceFor(data));
        return;
      }

      brain.pushAudio(data);
      if (hasVad && vad >= thresh && activeOk && brain.quiet()) armIdle();
      if (!speechId) { loudMs = 0; return; }
      if (hasVad) {
        loudMs = speechDetected ? loudMs + ms : 0;
        if (loudMs < (cutIn.vadHoldMs ?? 220)) return;
      } else {
        loudMs = rms >= cutIn.rms ? loudMs + ms : 0;
        if (loudMs < cutIn.holdMs) return;
      }
      // He's talking over her: stop her now; Gemini's `interrupted` follows and ends the turn.
      loudMs = 0; cutId = speechId; speechId = null;
      ui({ kind: 'speech', stop: true });
    },
    pushImage(data, mimeType) { brain?.pushImage(data, mimeType); if (brain?.quiet()) armIdle(); },
    /** A crop for the call: straight in when it is up, held until it is listening while it connects, and it opens a call when there is none. */
    async look(data, mimeType) {
      pending.push([data, mimeType]);
      if (!brain && !opening) await this.toggle();
      if (brain && ready) {
        for (const [d, m] of pending.splice(0)) brain.pushImage(d, m);
        if (brain.quiet()) armIdle();
      }
    },
    /** Queues a text prompt/note into the open or connecting call (flushed immediately once listening). */
    pushNote(text) {
      const clean = String(text ?? '').trim();
      if (!clean || (!brain && !opening)) return false;
      if (brain && ready) {
        brain.news(clean);
        clearIdle();
      } else {
        pendingNotes.push(clean);
      }
      return true;
    },
    /** Opens a call if none is open and delivers a spoken/detected question straight into it once listening. */
    async ask(text) {
      const clean = String(text ?? '').trim();
      if (!clean) return false;
      pendingNotes.push(clean);
      if (!brain && !opening) await this.toggle();
      if (brain && ready) {
        for (const note of pendingNotes.splice(0)) brain.news(note);
        clearIdle();
      }
      return true;
    },
    /** Re-arms or cancels the idle auto-hangup timer (e.g. after changing config.liveIdleSecs). */
    refreshIdle() { if (brain && ready && brain.quiet()) armIdle(); else clearIdle(); },
    /** draw's speak() while the call is open: the line is said by her after the tool answers ('later'). */
    say: () => (brain ? 'later' : false),
    /**
     * draw's overlay messages while the call is open: a segment is held until her voice for it (true: held). The tool
     * is told it started, so it answers and she can say the lines.
     */
    holdDraw(m) {
      if (!brain || m?.kind !== 'agent' || m.e?.type !== 'draw') return false;
      const { id, seg } = m.e;
      if (!held.has(id)) held.set(id, { segs: [], answered: false, timer: null });
      held.get(id).segs.push(m);
      holdTimer(id);
      setImmediate(() => inkStarted(id, seg)); // after draw starts waiting for it
      return true;
    },
    /** Busy: a call is open and something is going on in it (she's talking or thinking, or a tool runs). */
    busy: () => !!brain && !brain.quiet(),
    /** A background agent's news for the open call; false when there's no call to take it. */
    news(text) { if (!brain) return false; brain.news(text); clearIdle(); return true; },
  };
}

/**
 * Holding the highlight keys (⌃⌘) in Live (the voice helper's live_open): open the call right away, so she listens
 * while the circle is drawn. quiet runs first, to stop a Classic reply. An open call is left as it is (a hold never
 * hangs up). True: a call was opened.
 */
export async function openForHighlight(call, { quiet = () => {} } = {}) {
  if (call.open) { heldOpen.delete(call); return false; }
  heldOpen.add(call);
  quiet();
  await call.toggle();
  return true;
}

// The calls the latest highlight hold opened (openForHighlight), so a shortcut caught later hangs up only those.
const heldOpen = new WeakSet();

/**
 * The highlight hold was a shortcut after all (a slow ⌃⌘Q, a ⌃⌘-click; the voice helper's live_cancel): hang up the
 * call that hold opened, even while it's still connecting. A call that was already open is left alone. True: hung up.
 */
export function cancelHighlightOpen(call) {
  if (!heldOpen.has(call)) return false;
  heldOpen.delete(call);
  return call.hangUp('shortcut');
}

/**
 * A circle drawn with the highlight keys in a call (the voice helper's live_look): the circled shot goes in as a look, the
 * same as ⌃⌥A's crop, so it opens a call when there is none. prepare/read/remove: the file steps (sidekick passes
 * fitImage and node:fs); the file is the helper's temp shot and is removed either way. quiet: run before a call opens,
 * to stop a Classic reply still streaming or speaking. False: no area to look at.
 */
export async function lookAtArea(call, area, { prepare = async () => {}, read, remove = () => {}, quiet = () => {} }) {
  const file = area?.file;
  if (typeof file !== 'string' || !file) return false;
  try {
    if (!call.open) quiet(); // opening a call: stop a Classic reply first, the same as a tap of the talk chord
    await prepare(file);
    await call.look(await read(file), 'image/png');
    return true;
  } finally { remove(file); }
}
