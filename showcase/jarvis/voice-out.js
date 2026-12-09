// Plays spoken replies: 16-bit mono PCM chunks from the brain (Fish Audio), scheduled back to back so a
// reply plays without gaps or clicks. A new reply's id replaces the old one at once; "stop" fades out fast.
// level() is the live loudness, for the body to move with the voice.
(() => {
  const R = window.Jarvis;
  const LEAD = 0.12; // cushion before a reply's first chunk, so the next chunk is never late
  // Linux (WebKitGTK, #80): a chunk that comes just after the audio ran out (a stream in bursts, or an audio clock
  // running ahead over Bluetooth) restarts it behind a cushion that doubles each time, so the rest join up. Longer
  // pauses (a tool running) don't count; it eases back after a reply with none late. Elsewhere it stays LEAD.
  const ADAPT = !!window.JARVIS_LINUX, MAX_LEAD = 1, JITTER = 0.5;
  let lead = LEAD, late = false;
  let ac = null, out = null, meter = null, buf = null, id = null, endAt = 0, live = [], lv = 0;
  // How fast the voice talks (characters a second), learned from each whole reply: its audio length against how much
  // text it said. Drawings pace their marks to it (ink.js).
  let rate = 15, secs = 0;
  // Replies that are over: their end arrived, or they were stopped or replaced (auto-listen waits for this).
  const over = new Set();
  // The feelings in a reply (speech.mjs cueFeel): [where it starts in characters, feeling], from the brain ahead of the
  // audio. Placed in time by how much of the reply has played (pauses for tools don't count) and how fast it talks.
  const feels = new Map();
  let sched = []; // the reply's chunks: [start, duration]
  const isOver = (x) => { over.add(x); if (over.size > 20) over.delete(over.values().next().value); };

  const ctx = () => {
    if (!ac) {
      // Fish sends 44.1 kHz; a context at the same rate avoids resampling every chunk (older WebKit can't set it).
      // Gemini's 24 kHz chunks say their own rate and are resampled as they play.
      try { ac = new AudioContext({ sampleRate: 44100, latencyHint: 'interactive' }); } catch { ac = new AudioContext({ latencyHint: 'interactive' }); }
      out = ac.createGain();
      meter = ac.createAnalyser(); meter.fftSize = 512; buf = new Float32Array(meter.fftSize);
      out.connect(meter); meter.connect(ac.destination);
    }
    if (ac.state !== 'running') ac.resume().catch(() => {});
    return ac;
  };

  // Pitch-preserving WSOLA time-stretch for mono Float32 PCM (`speed > 1.01`, e.g. 1.25x..2x).
  // Uses a 20 ms Hann window with 50% overlap and normalized cross-correlation search (±4 ms)
  // so accelerated Live voice keeps its natural vocal pitch without chipmunk distortion.
  const timeScale = (input, rate, speed) => {
    const spd = Math.min(2.25, Math.max(1, Number(speed) || 1));
    if (spd <= 1.01 || input.length < 512) return input;
    const win = Math.max(256, Math.min(Math.round(rate * 0.022), input.length >> 1)) & ~1;
    const hopOut = win >> 1;
    const hopIn = hopOut * spd;
    const search = Math.max(32, Math.round(rate * 0.004));
    const outLen = Math.max(hopOut, Math.ceil(input.length / spd));
    const out = new Float32Array(outLen);
    const norm = new Float32Array(outLen);
    const hann = new Float32Array(win);
    for (let i = 0; i < win; i++) hann[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / (win - 1)));

    // Seed first frame directly.
    const firstEnd = Math.min(win, input.length, outLen);
    for (let i = 0; i < firstEnd; i++) {
      const w = hann[i];
      out[i] += input[i] * w;
      norm[i] += w;
    }

    let inPos = hopIn;
    let outPos = hopOut;
    let prevIn = 0;
    while (outPos + hopOut <= outLen && Math.round(inPos) + win <= input.length) {
      const target = Math.round(inPos);
      // Natural continuation reference from the previous placed window.
      const ref = Math.min(prevIn + hopOut, input.length - hopOut);
      const lo = Math.max(0, target - search);
      const hi = Math.min(input.length - win, target + search);
      let best = target;
      let bestScore = -Infinity;
      for (let cand = lo; cand <= hi; cand += 2) {
        let dot = 0, eA = 1e-6, eB = 1e-6;
        for (let k = 0; k < hopOut; k += 2) {
          const a = input[ref + k];
          const b = input[cand + k];
          dot += a * b;
          eA += a * a;
          eB += b * b;
        }
        const score = dot / Math.sqrt(eA * eB);
        if (score > bestScore) { bestScore = score; best = cand; }
      }
      const len = Math.min(win, outLen - outPos, input.length - best);
      for (let i = 0; i < len; i++) {
        const w = hann[i];
        out[outPos + i] += input[best + i] * w;
        norm[outPos + i] += w;
      }
      prevIn = best;
      inPos += hopIn;
      outPos += hopOut;
    }
    for (let i = 0; i < outLen; i++) {
      if (norm[i] > 1e-4) out[i] /= norm[i];
    }
    return out;
  };

  const pcm = (b64, rate, speed = 1) => {
    const raw = atob(b64), n = raw.length >> 1, f = new Float32Array(n);
    for (let i = 0; i < n; i++) { let v = raw.charCodeAt(2 * i) | (raw.charCodeAt(2 * i + 1) << 8); if (v > 32767) v -= 65536; f[i] = v / 32768; }
    const samples = speed > 1.01 ? timeScale(f, rate, speed) : f;
    const b = ac.createBuffer(1, Math.max(1, samples.length), rate);
    b.getChannelData(0).set(samples);
    return b;
  };

  const stop = () => {
    if (id) isOver(id);
    id = null; endAt = 0;
    if (!ac || !live.length) return;
    const t = ac.currentTime, old = live; live = [];
    out.gain.cancelScheduledValues(t); out.gain.setValueAtTime(out.gain.value, t); out.gain.linearRampToValueAtTime(0, t + 0.04);
    for (const s of old) { try { s.stop(t + 0.05); } catch { /* not started */ } }
  };

  const play = (m) => {
    const a = ctx();
    if (m.id !== id) { stop(); id = m.id; secs = 0; sched = []; if (!late) lead = Math.max(LEAD, lead * 0.75); late = false; }
    const b = pcm(m.pcm, m.rate || 44100, m.speed || 1), s = a.createBufferSource();
    s.buffer = b; s.connect(out);
    const now = a.currentTime;
    // A new reply fades in over 30 ms (a replaced reply's tail never plays at full level).
    if (!live.length) { out.gain.cancelScheduledValues(now); out.gain.setValueAtTime(0, now); out.gain.linearRampToValueAtTime(1, now + 0.03); }
    const gap = endAt ? now - endAt : 0; // > 0: what was queued has already played out
    let cushion = LEAD;
    if (ADAPT && gap > 0 && gap < JITTER) { late = true; lead = Math.min(MAX_LEAD, lead * 2); cushion = lead; }
    const at = Math.max(endAt, now + cushion);
    s.start(at); endAt = at + b.duration; secs += b.duration; sched.push([at, b.duration]);
    live.push(s);
    s.onended = () => { live = live.filter((x) => x !== s); };
  };

  R.voiceOut = {
    handle(m) {
      if (m.stop) return stop();
      if ('feel' in m) {
        if (!feels.has(m.id)) { feels.set(m.id, []); if (feels.size > 8) feels.delete(feels.keys().next().value); }
        feels.get(m.id).push([m.at ?? 0, m.feel]);
        return;
      }
      if (m.end) { // the last chunk is already scheduled
        isOver(m.id);
        if (m.id === id && m.chars > 20 && secs > 1) rate = Math.min(30, Math.max(8, rate * 0.6 + (m.chars / secs) * 0.4));
        return;
      }
      if (m.pcm) play(m);
    },
    playing: () => !!ac && ac.state === 'running' && live.length > 0 && ac.currentTime < endAt + 0.05,
    cps: () => rate,
    // The feeling in what's being said right now (null: none, or nothing playing).
    feel() {
      const list = feels.get(id);
      if (!list || !this.playing()) return null;
      const t = ac.currentTime;
      let played = 0;
      for (const [s, d] of sched) { if (t <= s) break; played += Math.min(d, t - s); }
      const at = played * rate;
      let f = null;
      for (const [c, x] of list) { if (c > at) break; f = x; }
      return f;
    },
    lead: () => lead,
    // That reply has nothing left to play: its end arrived (or it was stopped), and nothing is still sounding.
    finished(rid) { return !this.playing() && (!rid || over.has(rid)); },
    // Smoothed RMS, roughly 0 (quiet) to 1 (loud speech).
    level() {
      if (!this.playing()) return (lv = 0);
      meter.getFloatTimeDomainData(buf);
      let sum = 0;
      for (let i = 0; i < buf.length; i++) sum += buf[i] * buf[i];
      const v = Math.min(1, Math.sqrt(sum / buf.length) * 4);
      return (lv += (v - lv) * (v > lv ? 0.5 : 0.15));
    },
    // The voice itself as it plays: the analyser's latest window of samples (-1..1), or null when silent. Shared
    // buffer, read it before the next call. For drawing a true waveform of what's being said (notch.js).
    samples() {
      if (!this.playing()) return null;
      meter.getFloatTimeDomainData(buf);
      return buf;
    },
    stop,
    // Make the audio context ahead of the first reply (host.js calls it when a request starts), so the first
    // chunk doesn't pay for creating it.
    warm() { try { ctx(); } catch { /* no audio */ } },
  };
})();
