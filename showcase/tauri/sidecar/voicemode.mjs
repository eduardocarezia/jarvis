// Voice mode: how Jarvis talks. 'classic' is on-device speech-to-text, the text brain, then text-to-speech; 'live' is a
// Gemini Live call (speech to speech). Stored in config as voiceMode; read at startup, flipped from Settings.
export const VOICE_MODES = ['classic', 'live'];
export const DEFAULT_VOICE_MODE = 'classic';
export const DEFAULT_LIVE_MODEL = 'gemini-3.8-live';

// Live provider: 'antigravity' runs local interactive `agy /voice live` (Google AI Ultra, $0 API);
// 'apikey' connects directly to Gemini Live API using a Google AI Studio key.
export const LIVE_PROVIDERS = ['antigravity', 'apikey'];
export const DEFAULT_LIVE_PROVIDER = 'antigravity';

// The active mode: anything but 'live' (a missing field, a hand-edit gone wrong) is Classic.
export const voiceModeOf = (config) => (config?.voiceMode === 'live' ? 'live' : DEFAULT_VOICE_MODE);

// Sets the mode; false (nothing changed) for a value that is not a mode.
export function setVoiceMode(config, mode) {
  if (!VOICE_MODES.includes(mode)) return false;
  config.voiceMode = mode;
  return true;
}

// Active Live provider: respects explicit config.liveProvider; otherwise 'apikey' when the user saved a Gemini API
// key and didn't explicitly pick antigravity, or 'antigravity' when local `agy` is available.
export function liveProviderOf(config, { hasAgy = false, hasGeminiKey = false } = {}) {
  if (LIVE_PROVIDERS.includes(config?.liveProvider)) return config.liveProvider;
  if (hasGeminiKey) return 'apikey';
  if (hasAgy) return 'antigravity';
  return 'apikey';
}

// Sets the Live provider; false (nothing changed) for an unsupported value.
export function setLiveProvider(config, provider) {
  if (!config || typeof config !== 'object' || !LIVE_PROVIDERS.includes(provider)) return false;
  config.liveProvider = provider;
  return true;
}

// The Gemini Live voice: the one in config, else the Gemini voice the current look speaks in (closest to Jarvis today).
export const liveVoiceOf = (config, lookVoice) => config?.liveVoice || lookVoice;

// Picks the Live voice (setup's reply step in Live); false (nothing changed) for a name not in the prebuilt list.
export function setLiveVoice(config, voice, voices) {
  if (!voices.some((v) => v.id === voice)) return false;
  config.liveVoice = voice;
  return true;
}

// Live speech / response speed multiplier (1x normal up to 2x fast).
export const LIVE_SPEED_CHOICES = [1, 1.25, 1.5, 1.75, 2];
export const DEFAULT_LIVE_SPEED = 1;

export function normalizeLiveSpeed(raw) {
  const n = Number(raw);
  if (!Number.isFinite(n)) return DEFAULT_LIVE_SPEED;
  let best = DEFAULT_LIVE_SPEED;
  let bestDist = Infinity;
  for (const c of LIVE_SPEED_CHOICES) {
    const d = Math.abs(n - c);
    if (d < bestDist) { bestDist = d; best = c; }
  }
  return best;
}

export function setLiveSpeed(config, speed) {
  if (!config || typeof config !== 'object') return false;
  const n = Number(speed);
  if (!Number.isFinite(n) || !LIVE_SPEED_CHOICES.includes(n)) return false;
  config.liveSpeed = n;
  return true;
}
