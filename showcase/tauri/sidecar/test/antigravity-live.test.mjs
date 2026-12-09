// Tests for Local Antigravity interactive Gemini Live engine (antigravity-live.mjs), Live provider selection
// (voicemode.mjs), handlesAudio integration (livecall.mjs), real Python 3 PTY runner teardown, and sidekick wiring.
// Run: npm test
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { PassThrough } from 'node:stream';
import {
  AGY_LIVE_VOICES,
  DEFAULT_REWARM_DELAY_MS,
  buildAgyLiveArgs,
  buildLivePrimingPrompt,
  buildPtyEnv,
  createAntigravityLive,
  createAntigravityLivePool,
  createVtScreen,
  localDateKey,
  mergeAgentTurnText,
  normalizeAgyVoice,
  parseAgyScreen,
  parseAgyTuiChunk,
  previewAntigravityVoice,
  resolvePython,
  stripAnsi,
} from '../antigravity-live.mjs';
import { createLiveCall, liveErrorText } from '../livecall.mjs';
import {
  DEFAULT_LIVE_PROVIDER,
  LIVE_PROVIDERS,
  liveProviderOf,
  setLiveProvider,
} from '../voicemode.mjs';

const until = async (fn, ms = 3000) => {
  const t0 = Date.now();
  while (!fn()) {
    if (Date.now() - t0 > ms) throw new Error('timed out waiting for condition');
    await new Promise((r) => setTimeout(r, 10));
  }
};

function makeFakeSpawn() {
  const spawned = [];
  const spawnImpl = (cmd, args, opts) => {
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.exitCode = null;
    child.signalCode = null;
    child.killed = false;
    child.signals = [];
    child.ops = [];
    child.rawWrites = [];

    let buf = '';
    child.stdin.setEncoding('utf8');
    child.stdin.on('data', (chunk) => {
      buf += chunk;
      for (let idx; (idx = buf.indexOf('\n')) >= 0;) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        try {
          const op = JSON.parse(line);
          child.ops.push(op);
          if (op.op === 'write') child.rawWrites.push(op.data);
        } catch {
          child.rawWrites.push(line);
        }
      }
    });

    child.kill = (sig = 'SIGTERM') => {
      child.signals.push(sig);
      child.killed = true;
      return true;
    };
    child.finish = (code = 0, sig = null) => {
      child.exitCode = code;
      child.signalCode = sig;
      child.emit('close', code, sig);
    };

    spawned.push({ cmd, args, opts, child });
    return child;
  };
  return { spawnImpl, spawned };
}

// ---------- 1. stripAnsi & parseAgyTuiChunk ----------
{
  const raw = '\x1b[2J\x1b[1;1H\x1b[32m  ● Live 00:01 · listening · f6 mute · f7 hang up\x1b[0m\r  ⎿  🎤 Started voice chat · 7:44PM';
  const stripped = stripAnsi(raw);
  assert.ok(stripped.includes('● Live 00:01 · listening · f6 mute · f7 hang up'), 'CR does not erase prior line');
  assert.ok(stripped.includes('Started voice chat'), 'preserves segment after CR');
  assert.ok(!/\x1b/.test(stripped), 'no ANSI escape codes remain');
}

{
  // Normal startup splash with "You are currently not signed in. ⣷ Signing in..." must NOT trigger an auth error.
  const splash = parseAgyTuiChunk('Welcome to the Antigravity CLI. You are currently not signed in.\r\n ⣷  Signing in...');
  assert.equal(splash.error, null, 'normal sign-in splash is not an error');
  assert.equal(splash.promptReady, false, 'not prompt-ready while still signing in');

  // Trust prompt detection.
  const trust = parseAgyTuiChunk('Accessing workspace:\r\n/Users/me/Jarvis\r\nDo you trust the contents of this project?\r\n> Yes, I trust this folder\r\n  No, exit');
  assert.equal(trust.trustPrompt, true);
  assert.equal(trust.promptReady, false);

  // Banner + prompt detection.
  const ready = parseAgyTuiChunk('┃ Auto is now the default agent mode\r\n┃ esc to dismiss\r\n────\r\n>\r\n? for shortcutsauto · Gemini 4 Neon · high\r\n  Press up to edit queued messages                                     auto · Gemini 4 Neon · high');
  assert.equal(ready.bannerDismiss, true);
  assert.equal(ready.promptReady, true);
  assert.deepEqual(ready.agentLines, [], 'banner and chrome do not leak into agentLines');
}

{
  // Live state parsing: starting, listening, thinking, speaking, muted (both full bar and partial diffs).
  const pStart = parseAgyTuiChunk('  ⎿  🎤 Started voice chat · 7:44PM\r\n  ● Live 00:00 · starting · f6 mute · f7 hang up');
  assert.equal(pStart.voiceStarted, true);
  assert.equal(pStart.state, 'connecting');
  assert.equal(pStart.rawState, 'starting');

  const pListen = parseAgyTuiChunk('listening · f6 mute · f7 hang up');
  assert.equal(pListen.state, 'listening');
  assert.equal(pListen.muted, false);

  const pYou = parseAgyTuiChunk('· You: Ficou bonzinho. · f6 mute · f7 hang up');
  assert.equal(pYou.userCaption, 'Ficou bonzinho.');

  const pThink = parseAgyTuiChunk('⢿  Generating...');
  assert.equal(pThink.state, 'thinking');

  const pSpeak = parseAgyTuiChunk('  ● Live 00:05 · speaking · f6 mute · f7 hang up\r\n  Olá! Tudo ótimo por aqui.');
  assert.equal(pSpeak.state, 'speaking');
  assert.deepEqual(pSpeak.agentLines, ['Olá! Tudo ótimo por aqui.']);

  const pMute = parseAgyTuiChunk('  ● Live 00:07 · muted · f6 unmute · esc hang up');
  assert.equal(pMute.rawState, 'muted');
  assert.equal(pMute.state, 'listening');
  assert.equal(pMute.muted, true);

  const pStop = parseAgyTuiChunk('> /voice\r\n  ⎿  🎤 Stopped voice chat · 00:08');
  assert.equal(pStop.voiceStopped, true);
  assert.deepEqual(pStop.agentLines, []);

  const pReconn = parseAgyTuiChunk('  ● Live 00:12 · reconnecting · f7 hang up');
  assert.equal(pReconn.rawState, 'reconnecting');
  assert.equal(pReconn.state, 'connecting');

  // Half/Full duplex confirmation, unavailability detection & volume level parsing.
  const pHalf = parseAgyTuiChunk('  ⎿  Half duplex: the microphone is muted while the agent speaks.');
  assert.equal(pHalf.halfDuplexConfirmed, true);
  assert.equal(pHalf.fullDuplexConfirmed, false);
  assert.deepEqual(pHalf.agentLines, []);

  const pFull = parseAgyTuiChunk('  ⎿  Full duplex: you can interrupt the agent while it speaks. Use headphones, or it will hear itself.');
  assert.equal(pFull.fullDuplexConfirmed, true);
  assert.equal(pFull.halfDuplexConfirmed, false);

  const pUnavail1 = parseAgyTuiChunk("  ⎿  Live mode isn't available in this session.");
  assert.equal(pUnavail1.voiceConfigUnavailable, true);
  assert.deepEqual(pUnavail1.agentLines, []);

  const pUnavail2 = parseAgyTuiChunk('  ⎿  Unknown /voice option "duplex".');
  assert.equal(pUnavail2.voiceConfigUnavailable, true);

  const pVol0 = parseAgyTuiChunk('  ⎿  Volume: 0%.');
  assert.equal(pVol0.volumeLevel, 0);
  assert.deepEqual(pVol0.agentLines, []);

  const pVol100 = parseAgyTuiChunk('  ⎿  Volume: 100%.');
  assert.equal(pVol100.volumeLevel, 100);
  assert.deepEqual(pVol100.agentLines, []);
}

{
  // buildPtyEnv enforces pt_BR.UTF-8 when uiLang === 'pt-BR' (overriding en_US.UTF-8), defaults to en_US.UTF-8 for 'en',
  // and always sets TZ to America/Sao_Paulo by default (overriding any inherited TZ=UTC).
  const ptEnv = buildPtyEnv({ HOME: '/tmp', LANG: 'en_US.UTF-8', TZ: 'UTC', AGY_FOO: 'x' }, '/usr/local/bin/agy', 'pt-BR');
  assert.equal(ptEnv.LANG, 'pt_BR.UTF-8');
  assert.equal(ptEnv.LC_ALL, 'pt_BR.UTF-8');
  assert.equal(ptEnv.TZ, 'America/Sao_Paulo');
  assert.equal('AGY_FOO' in ptEnv, false);

  const enEnv = buildPtyEnv({ HOME: '/tmp', TZ: 'UTC' }, '/usr/local/bin/agy', 'en');
  assert.equal(enEnv.LANG, 'en_US.UTF-8');
  assert.equal(enEnv.LC_ALL, undefined);
  assert.equal(enEnv.TZ, 'America/Sao_Paulo');

  const explicitTzEnv = buildPtyEnv({ HOME: '/tmp', TZ: 'UTC' }, '/usr/local/bin/agy', 'en', process.platform, 'America/New_York');
  assert.equal(explicitTzEnv.TZ, 'America/New_York');
}

{
  // Error classification.
  assert.equal(parseAgyTuiChunk('Error: Microphone permission denied by macOS').error?.reason, 'mic_permission');
  assert.equal(parseAgyTuiChunk('Error: 429 RESOURCE_EXHAUSTED quota exceeded').error?.reason, 'quota');
  assert.equal(parseAgyTuiChunk('Error: ECONNREFUSED could not connect to host').error?.reason, 'network');
  assert.equal(parseAgyTuiChunk('Error: Authentication failed (401 Unauthorized)').error?.reason, 'agy');
}

{
  // Voice normalization.
  assert.deepEqual(AGY_LIVE_VOICES, ['Fola', 'Arlo', 'Cleo', 'Finn', 'Gero', 'Lora', 'Neno', 'Olin', 'Tari']);
  assert.equal(normalizeAgyVoice('fola'), 'Fola');
  assert.equal(normalizeAgyVoice('  TARI '), 'Tari');
  assert.equal(normalizeAgyVoice(''), '');
  assert.equal(normalizeAgyVoice('UnknownVoice'), '');
}

// ---------- 2. createAntigravityLive full lifecycle with fake PTY ----------
{
  const { spawnImpl, spawned } = makeFakeSpawn();
  const events = [];
  const brain = createAntigravityLive({
    emit: (e) => events.push(e),
    agy: { bin: '/usr/local/bin/agy', args: [] },
    cwd: '/tmp',
    duplex: true,
    voice: 'Arlo',
    allowActions: () => true,
    uiLang: 'pt-BR',
    pythonBin: '/usr/bin/python3',
    spawnImpl,
    env: {
      HOME: '/tmp',
      PATH: '/usr/bin:/bin',
      ANTIGRAVITY_SESSION: 'strip-me',
      AGY_NESTED: '1',
      JETSKI_TOKEN: 'secret',
      KEEP_ME: 'yes',
    },
    settleMs: 5,
    cmdGapMs: 5,
    promptTimeoutMs: 500,
    voiceFallbackMs: 500,
    connectTimeoutMs: 2000,
    stopGraceMs: 10,
    killGraceMs: 20,
  });

  assert.equal(brain.handlesAudio, true, 'handlesAudio is true so livecall skips live_capture');
  await brain.start();

  assert.equal(spawned.length, 1);
  const { cmd, args, opts, child } = spawned[0];
  assert.equal(cmd, '/usr/bin/python3');
  assert.equal(args[0], '-u');
  assert.equal(args[1], '-c');
  assert.equal(args[3], '/usr/local/bin/agy');
  assert.ok(args.includes('--dangerously-skip-permissions'), 'passes skip-permissions when allowActions is true');
  assert.ok(args.includes('--effort') && args[args.indexOf('--effort') + 1] === 'low', 'passes --effort low for fast realtime Live');
  const sIdx = args.indexOf('--settings');
  assert.ok(sIdx >= 0, 'passes session-only --settings at spawn time');
  assert.deepEqual(JSON.parse(args[sIdx + 1]), { voice: { fullDuplex: true, voice: 'Arlo' } }, 'applies fullDuplex + voice via --settings');
  assert.equal(opts.env.TERM, 'xterm-256color');
  assert.equal(opts.env.LANG, 'pt_BR.UTF-8', 'sets LANG=pt_BR.UTF-8 when uiLang is pt-BR');
  assert.equal(opts.env.LC_ALL, 'pt_BR.UTF-8', 'sets LC_ALL=pt_BR.UTF-8 when uiLang is pt-BR');
  assert.equal(opts.env.KEEP_ME, 'yes');
  assert.equal('ANTIGRAVITY_SESSION' in opts.env, false, 'strips ANTIGRAVITY_*');
  assert.equal('AGY_NESTED' in opts.env, false, 'strips AGY_*');
  assert.equal('JETSKI_TOKEN' in opts.env, false, 'strips JETSKI_*');
  assert.deepEqual(events[0], { type: 'state', state: 'connecting' });

  // 1) Workspace trust prompt -> sends Enter (\r)
  child.stdout.write('Do you trust the contents of this project?\r\n> Yes, I trust this folder\r\n');
  await until(() => child.rawWrites.includes('\r'));

  // 2) Ready prompt -> skips slow /voice slash commands (already applied via --settings!), sends Esc + F6 immediately
  child.stdout.write('  Pre-voice scrollback line must never leak\r\n┃ esc to dismiss\r\n? for shortcuts\r\n');
  await until(() => child.rawWrites.includes('\x1b[17~'));
  assert.ok(child.rawWrites.includes('\x1b'), 'dismisses startup banner with Esc');
  assert.equal(child.rawWrites.includes('/voice duplex on'), false, 'skips /voice duplex on when --settings already applied it');
  assert.equal(child.rawWrites.includes('/voice speaker Arlo'), false, 'skips /voice speaker when --settings already applied it');
  assert.equal(events.filter((e) => e.type === 'caption').length, 0, 'startup scrollback did not emit captions');

  // 3) Voice starts -> listening (including a full-screen repaint of pre-voice scrollback that must NOT leak!)
  child.stdout.write('  Pre-voice scrollback line must never leak\r\n  ⎿  🎤 Started voice chat · 7:45PM\r\n  ● Live 00:00 · starting · f6 mute · f7 hang up\r\n');
  child.stdout.write('  Pre-voice scrollback line must never leak\r\n  ● Live 00:01 · listening · f6 mute · f7 hang up\r\n');
  assert.equal(brain.state, 'listening');
  assert.equal(brain.quiet(), true);
  assert.equal(events.filter((e) => e.type === 'caption').length, 0, 'repainted startup scrollback never emits captions');

  // 3b) Regression: timer-tick / scrollback repaints of `Started voice chat` or `starting` after `listening` must NEVER regress state to `connecting`!
  const statesBeforeTick = events.filter((e) => e.type === 'state').length;
  child.stdout.write('  ⎿  🎤 Started voice chat · 7:45PM\r\n\r\n2 \r\n');
  child.stdout.write('  ● Live 00:00 · starting · f6 mute · f7 hang up\r\n');
  assert.equal(brain.state, 'listening', 'scrollback repaint of Started voice chat / starting keeps state=listening');
  assert.equal(events.filter((e) => e.type === 'state').length, statesBeforeTick, 'no spurious connecting event emitted');

  // 3c) Genuine `reconnecting` DOES transition to `connecting`, then back to `listening`.
  child.stdout.write('  ● Live 00:02 · reconnecting · f7 hang up\r\n');
  assert.equal(brain.state, 'connecting', 'explicit reconnecting transitions state to connecting');
  child.stdout.write('  ● Live 00:02 · listening · f6 mute · f7 hang up\r\n');
  assert.equal(brain.state, 'listening');

  // 4) User speaks (with duplicate TUI redraws) -> single turn, deduped captions
  child.stdout.write('· You: Oi Jarvis · f6 mute · f7 hang up\r\n');
  child.stdout.write('· You: Oi Jarvis · f6 mute · f7 hang up\r\n'); // exact duplicate redraw
  child.stdout.write('· You: Oi Jarvis, tudo bem? · f6 mute · f7 hang up\r\n');
  assert.equal(events.filter((e) => e.type === 'turn').length, 1, 'exactly one turn emitted');
  assert.deepEqual(
    events.filter((e) => e.type === 'caption' && e.who === 'user'),
    [
      { type: 'caption', who: 'user', text: 'Oi Jarvis', done: false },
      { type: 'caption', who: 'user', text: 'Oi Jarvis, tudo bem?', done: false },
    ],
  );

  // 5) Thinking -> finalizes user caption; Speaking -> emits deduped Jarvis captions
  child.stdout.write('  ● Live 00:03 · thinking · f6 mute · f7 hang up\r\n');
  assert.equal(brain.quiet(), false);
  assert.deepEqual(events.filter((e) => e.type === 'caption' && e.who === 'user').at(-1), {
    type: 'caption', who: 'user', text: 'Oi Jarvis, tudo bem?', done: true,
  });

  // Queue a note while thinking/speaking — should wait until listening!
  const writesBeforeNote = child.rawWrites.length;
  brain.news('Agente terminou o relatório.');
  assert.equal(child.rawWrites.length, writesBeforeNote, 'note is queued while not quiet');

  child.stdout.write('  ● Live 00:04 · speaking · f6 mute · f7 hang up\r\n  Tudo ótimo por aqui!\r\n');
  child.stdout.write('  ● Live 00:05 · speaking · f6 mute · f7 hang up\r\n  Tudo ótimo por aqui!\r\n'); // redraw dupe
  child.stdout.write('  Como posso ajudar?\r\n');
  const jarvisCaps = events.filter((e) => e.type === 'caption' && e.who === 'jarvis');
  assert.deepEqual(jarvisCaps, [
    { type: 'caption', who: 'jarvis', text: 'Tudo ótimo por aqui!', done: false },
    { type: 'caption', who: 'jarvis', text: 'Tudo ótimo por aqui!\nComo posso ajudar?', done: false },
  ]);

  // 6) Back to listening -> finalizes Jarvis caption and flushes queued note!
  child.stdout.write('  ● Live 00:06 · listening · f6 mute · f7 hang up\r\n');
  assert.deepEqual(events.filter((e) => e.type === 'caption' && e.who === 'jarvis').at(-1), {
    type: 'caption', who: 'jarvis', text: 'Tudo ótimo por aqui!\nComo posso ajudar?', done: true,
  });
  await until(() => child.rawWrites.some((w) => w.includes('Agente terminou o relatório.')));

  // 7) pushImage creates 0o700 dir + 0o600 file and types pt-BR prompt with exact path
  brain.pushImage(Buffer.from([0x89, 0x50, 0x4e, 0x47]), 'image/png');
  const imgPrompt = child.rawWrites.find((w) => w.includes('jarvis-agy-live-img-') && w.includes('Veja esta captura de tela'));
  assert.ok(imgPrompt, 'typed pt-BR screenshot prompt with temp path');
  const imgPath = imgPrompt.split(' ')[0];
  const imgDir = imgPath.slice(0, imgPath.lastIndexOf('/'));
  assert.equal(fs.existsSync(imgPath), true, 'temp image file exists while call is active');
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(imgDir).mode & 0o777, 0o700, 'temp dir permissions are 0700');
    assert.equal(fs.statSync(imgPath).mode & 0o777, 0o600, 'temp file permissions are 0600');
  }

  // 8) toggleMute sends F6
  const f6Before = child.rawWrites.filter((w) => w === '\x1b[17~').length;
  brain.toggleMute();
  assert.equal(child.rawWrites.filter((w) => w === '\x1b[17~').length, f6Before + 1);
  child.stdout.write('  ● Live 00:07 · muted · f6 unmute · esc hang up\r\n');
  assert.equal(brain.muted, true);

  // 9) stop() sends F7, cleans temp dir immediately, then Ctrl+D Ctrl+D + stop + SIGTERM, emits closed once
  brain.stop();
  brain.stop(); // idempotent
  assert.equal(brain.state, 'closed');
  assert.equal(fs.existsSync(imgDir), false, 'temp image dir removed on stop()');
  assert.ok(child.rawWrites.includes('\x1b[18~'), 'sent F7 to hang up voice cleanly');
  await until(() => child.ops.some((o) => o.op === 'stop') && child.signals.includes('SIGTERM'));
  assert.ok(child.rawWrites.includes('\x04\x04'), 'sent Ctrl+D Ctrl+D after grace');
  assert.equal(events.filter((e) => e.type === 'state' && e.state === 'closed').length, 1, 'closed emitted once');
  child.finish(0, null);
}

// ---------- 3. Default duplex=true (--settings fast path + /voice fallback confirmation & retry) ----------
{
  const { spawnImpl, spawned } = makeFakeSpawn();
  // 3a) Fast path (default useSettingsFlag=true): merges caller `--settings '{"voice":{"volume":0}}'` with fullDuplex:true + --effort low!
  const fastBrain = createAntigravityLive({
    emit: () => {},
    agy: { bin: '/usr/local/bin/agy', args: ['--settings', '{"voice":{"volume":0}}'] },
    allowActions: false,
    pythonBin: '/usr/bin/python3',
    spawnImpl,
    settleMs: 5,
    cmdGapMs: 5,
    stopGraceMs: 0,
    killGraceMs: 10,
  });
  await fastBrain.start();
  const { args: fastArgs, child: fastChild } = spawned[0];
  assert.equal(fastArgs.includes('--dangerously-skip-permissions'), false, 'omits skip-permissions when allowActions is false');
  assert.ok(fastArgs.includes('--effort') && fastArgs[fastArgs.indexOf('--effort') + 1] === 'low', 'adds --effort low');
  assert.deepEqual(
    JSON.parse(fastArgs[fastArgs.indexOf('--settings') + 1]),
    { voice: { volume: 0, fullDuplex: true } },
    'merges caller --settings volume:0 with default fullDuplex:true without clobbering',
  );
  fastChild.stdout.write('? for shortcuts\r\n');
  await until(() => fastChild.rawWrites.includes('\x1b[17~'));
  assert.equal(fastChild.rawWrites.some((w) => w.startsWith('/voice ')), false, 'fast path skips /voice slash commands completely');
  // If Live auth wasn't ready yet on cold start -> retries F6 cleanly!
  fastChild.stdout.write("  ⎿  Live mode isn't available in this session.\r\n");
  await until(() => fastChild.rawWrites.filter((w) => w === '\x1b[17~').length >= 2);
  fastBrain.stop();
  fastChild.finish(0, null);

  // 3b) Slash-command fallback (useSettingsFlag=false) with omitted duplex -> defaults to Full Duplex (true),
  // confirms `Full duplex:` and retries `/voice duplex on` before F6!
  const brain = createAntigravityLive({
    emit: () => {},
    agy: { bin: '/usr/local/bin/agy', args: [] },
    // Intentionally omit `duplex` to prove createAntigravityLive defaults to Full Duplex (true)!
    useSettingsFlag: false,
    allowActions: false,
    pythonBin: '/usr/bin/python3',
    spawnImpl,
    settleMs: 5,
    cmdGapMs: 5,
    stopGraceMs: 0,
    killGraceMs: 10,
  });
  await brain.start();
  const { args, child } = spawned[1];
  assert.equal(args.includes('--settings'), false, 'omits --settings when useSettingsFlag is false');
  child.stdout.write('? for shortcuts\r\n');
  await until(() => child.rawWrites.includes('/voice duplex on'));
  assert.equal(child.rawWrites.includes('/voice duplex off'), false, 'defaults to /voice duplex on (Full Duplex)');
  assert.equal(child.rawWrites.some((w) => w.startsWith('/voice speaker')), false, 'does not send /voice speaker when voice is empty');

  // First attempt hits "Live mode isn't available in this session." -> MUST retry /voice duplex on BEFORE F6!
  assert.equal(child.rawWrites.includes('\x1b[17~'), false, 'waits for Full duplex confirmation before pressing F6');
  child.stdout.write("  ⎿  Live mode isn't available in this session.\r\n");
  await until(() => child.rawWrites.filter((w) => w === '/voice duplex on').length >= 2);
  assert.equal(child.rawWrites.includes('\x1b[17~'), false, 'still has not pressed F6 before retry confirms Full duplex');
  child.stdout.write('  ⎿  Full duplex: you can interrupt the agent while it speaks. Use headphones, or it will hear itself.\r\n');
  await until(() => child.rawWrites.includes('\x1b[17~'));
  brain.stop();
  child.finish(0, null);

  // 3c) Explicit duplex: false in fallback mode still enforces Half Duplex, retries on unavailability, and confirms Half duplex before F6!
  const halfBrain = createAntigravityLive({
    emit: () => {},
    agy: { bin: '/usr/local/bin/agy', args: [] },
    duplex: false,
    useSettingsFlag: false,
    allowActions: false,
    pythonBin: '/usr/bin/python3',
    spawnImpl,
    settleMs: 5,
    cmdGapMs: 5,
    stopGraceMs: 0,
    killGraceMs: 10,
  });
  await halfBrain.start();
  const halfChild = spawned[2].child;
  halfChild.stdout.write('? for shortcuts\r\n');
  await until(() => halfChild.rawWrites.includes('/voice duplex off'));
  assert.equal(halfChild.rawWrites.includes('/voice duplex on'), false, 'respects explicit duplex: false');
  assert.equal(halfChild.rawWrites.includes('\x1b[17~'), false, 'waits for Half duplex confirmation before pressing F6');
  halfChild.stdout.write("  ⎿  Live mode isn't available in this session.\r\n");
  await until(() => halfChild.rawWrites.filter((w) => w === '/voice duplex off').length >= 2);
  halfChild.stdout.write('  ⎿  Half duplex: the microphone is muted while the agent speaks.\r\n');
  await until(() => halfChild.rawWrites.includes('\x1b[17~'));
  halfBrain.stop();
  halfChild.finish(0, null);
}

// ---------- 3b. Pool defaults to duplex=true (--settings fast path + /voice fallback retry) ----------
{
  const { spawnImpl, spawned } = makeFakeSpawn();
  // Fast path pool with omitted duplex -> spawns with --effort low + --settings fullDuplex:true & skips slash commands!
  const fastPool = createAntigravityLivePool({
    agy: { bin: '/usr/local/bin/agy', args: [] },
    cwd: '/tmp',
    prime: false,
    pythonBin: '/usr/bin/python3',
    spawnImpl,
    settleMs: 5,
    cmdGapMs: 5,
    readySettleMs: 15,
    killGraceMs: 15,
  });
  fastPool.warm();
  const fastChild = spawned[0].child;
  assert.ok(spawned[0].args.includes('--effort') && spawned[0].args[spawned[0].args.indexOf('--effort') + 1] === 'low', 'pool passes --effort low');
  assert.deepEqual(
    JSON.parse(spawned[0].args[spawned[0].args.indexOf('--settings') + 1]),
    { voice: { fullDuplex: true } },
    'pool defaults --settings fullDuplex:true',
  );
  fastChild.stdout.write('? for shortcuts\r\n');
  await until(() => fastPool.warmStatus() === 'ready');
  assert.equal(fastChild.rawWrites.some((w) => w.startsWith('/voice ')), false, 'fast pool skips /voice slash commands');
  fastPool.dispose();
  fastChild.finish(0, null);

  // Fallback pool (useSettingsFlag=false) with omitted duplex -> retries /voice duplex on & confirms Full duplex!
  const pool = createAntigravityLivePool({
    agy: { bin: '/usr/local/bin/agy', args: [] },
    cwd: '/tmp',
    // Intentionally omit `duplex` to prove pool defaults to Full Duplex (true)!
    useSettingsFlag: false,
    prime: false,
    pythonBin: '/usr/bin/python3',
    spawnImpl,
    settleMs: 5,
    cmdGapMs: 5,
    readySettleMs: 25,
    killGraceMs: 15,
  });
  pool.warm();
  const child = spawned[1].child;
  child.stdout.write('? for shortcuts\r\n');
  await until(() => child.rawWrites.includes('/voice duplex on'));
  assert.equal(child.rawWrites.includes('/voice duplex off'), false, 'pool defaults to /voice duplex on');
  child.stdout.write('  ⎿  Unknown /voice option "duplex".\r\n');
  await until(() => child.rawWrites.filter((w) => w === '/voice duplex on').length >= 2);
  assert.equal(pool.warmStatus(), 'warming', 'pool does not mark ready while retrying Full duplex');
  child.stdout.write('  ⎿  Full duplex: you can interrupt the agent while it speaks.\r\n');
  await until(() => pool.warmStatus() === 'ready');
  pool.dispose();
  child.finish(0, null);

  // Explicit duplex: false in fallback pool retries /voice duplex off and confirms Half duplex.
  const halfPool = createAntigravityLivePool({
    agy: { bin: '/usr/local/bin/agy', args: [] },
    cwd: '/tmp',
    duplex: false,
    useSettingsFlag: false,
    prime: false,
    pythonBin: '/usr/bin/python3',
    spawnImpl,
    settleMs: 5,
    cmdGapMs: 5,
    readySettleMs: 25,
    killGraceMs: 15,
  });
  halfPool.warm();
  const halfChild = spawned[2].child;
  halfChild.stdout.write('? for shortcuts\r\n');
  await until(() => halfChild.rawWrites.includes('/voice duplex off'));
  assert.equal(halfChild.rawWrites.includes('/voice duplex on'), false, 'pool respects explicit duplex: false');
  halfChild.stdout.write('  ⎿  Unknown /voice option "duplex".\r\n');
  await until(() => halfChild.rawWrites.filter((w) => w === '/voice duplex off').length >= 2);
  assert.equal(halfPool.warmStatus(), 'warming', 'pool does not mark ready while retrying Half duplex');
  halfChild.stdout.write('  ⎿  Half duplex: the microphone is muted while the agent speaks.\r\n');
  await until(() => halfPool.warmStatus() === 'ready');
  halfPool.dispose();
  halfChild.finish(0, null);
}

// ---------- 4. Unexpected exit emits error ----------
{
  const { spawnImpl, spawned } = makeFakeSpawn();
  const events = [];
  const brain = createAntigravityLive({
    emit: (e) => events.push(e),
    agy: { bin: '/usr/local/bin/agy', args: [] },
    pythonBin: '/usr/bin/python3',
    spawnImpl,
    settleMs: 5,
    cmdGapMs: 5,
    stopGraceMs: 0,
    killGraceMs: 10,
  });
  await brain.start();
  spawned[0].child.stderr.write('Error: Authentication failed (401)\n');
  spawned[0].child.finish(1, null);
  const err = events.find((e) => e.type === 'error');
  assert.equal(err?.reason, 'agy');
  assert.equal(events.at(-1)?.state, 'closed');
}

// ---------- 5. voicemode.mjs liveProvider resolution ----------
{
  assert.deepEqual(LIVE_PROVIDERS, ['antigravity', 'apikey']);
  assert.equal(DEFAULT_LIVE_PROVIDER, 'antigravity');
  // Explicit config wins
  assert.equal(liveProviderOf({ liveProvider: 'antigravity' }, { hasAgy: true, hasGeminiKey: true }), 'antigravity');
  assert.equal(liveProviderOf({ liveProvider: 'apikey' }, { hasAgy: true, hasGeminiKey: false }), 'apikey');
  // Auto resolution: Gemini key wins if saved and no explicit pick; else antigravity when agy is ready; else apikey
  assert.equal(liveProviderOf({}, { hasAgy: true, hasGeminiKey: true }), 'apikey');
  assert.equal(liveProviderOf({}, { hasAgy: true, hasGeminiKey: false }), 'antigravity');
  assert.equal(liveProviderOf({}, { hasAgy: false, hasGeminiKey: false }), 'apikey');
  assert.equal(liveProviderOf({ liveProvider: 'bogus' }, { hasAgy: true, hasGeminiKey: false }), 'antigravity');

  const cfg = {};
  assert.equal(setLiveProvider(cfg, 'antigravity'), true);
  assert.equal(cfg.liveProvider, 'antigravity');
  assert.equal(setLiveProvider(cfg, 'apikey'), true);
  assert.equal(cfg.liveProvider, 'apikey');
  assert.equal(setLiveProvider(cfg, 'nope'), false);
  assert.equal(cfg.liveProvider, 'apikey');
}

// ---------- 6. livecall.mjs with handlesAudio: true brain ----------
{
  const { spawnImpl, spawned } = makeFakeSpawn();
  const uis = [], sends = [];
  let pushedAudio = 0;
  const call = createLiveCall({
    makeBrain: async (emit) => {
      const b = createAntigravityLive({
        emit,
        agy: { bin: '/usr/local/bin/agy', args: [] },
        uiLang: 'en',
        pythonBin: '/usr/bin/python3',
        spawnImpl,
        settleMs: 5,
        cmdGapMs: 5,
        stopGraceMs: 0,
        killGraceMs: 10,
      });
      const origPushAudio = b.pushAudio;
      b.pushAudio = (...a) => { pushedAudio++; return origPushAudio(...a); };
      return b;
    },
    ui: (m) => uis.push(m),
    send: (m) => sends.push(m),
    ask: async () => null,
    toClassic: () => {},
    hangUpHint: 'tap ⌃⌥ to hang up',
    uiLang: 'en',
  });

  await call.toggle();
  const child = spawned[0].child;
  child.stdout.write('? for shortcuts\r\n');
  await until(() => child.rawWrites.includes('\x1b[17~'));
  child.stdout.write('  ⎿  🎤 Started voice chat · 7:45PM\r\n  ● Live 00:01 · listening · f6 mute · f7 hang up\r\n');

  assert.equal(call.open, true);
  assert.deepEqual(sends.filter((m) => m.type === 'live_capture'), [], 'NEVER sends live_capture when brain.handlesAudio is true');
  assert.ok(uis.filter((m) => m.kind === 'live' && m.state === 'connecting').every((m) => m.hint === 'Live · Connecting…'), 'connecting state always preserves Live · Connecting… hint');
  assert.ok(uis.some((m) => m.kind === 'live' && m.state === 'listening'));

  // Incoming PCM frames are ignored when handlesAudio is true.
  call.pcm(Buffer.alloc(320).toString('base64'));
  assert.equal(pushedAudio, 0, 'pcm frames are ignored when handlesAudio is true');

  // User + Jarvis captions flow through livecall to overlay bubbles.
  child.stdout.write('· You: Hello Jarvis · f6 mute · f7 hang up\r\n');
  assert.ok(uis.some((m) => m.kind === 'live' && m.heard === 'Hello Jarvis'));
  child.stdout.write('  ● Live 00:03 · speaking · f6 mute · f7 hang up\r\n  Hello! Ready to help.\r\n');
  child.stdout.write('  ● Live 00:04 · listening · f6 mute · f7 hang up\r\n');
  const agentTexts = uis.filter((m) => m.kind === 'agent' && m.e.type === 'text').map((m) => m.e.text).join('');
  assert.equal(agentTexts, 'Hello! Ready to help.');

  // Error strings for 'agy' in both en and pt-BR.
  assert.match(liveErrorText('agy', 'en'), /Antigravity Live/i);
  assert.match(liveErrorText('agy', 'pt-BR'), /Antigravity Live/i);

  // Hang up cleanly — still zero live_capture messages.
  await call.toggle();
  assert.equal(call.open, false);
  assert.deepEqual(sends.filter((m) => m.type === 'live_capture'), []);
  assert.equal(uis.filter((m) => m.kind === 'live').at(-1).state, 'closed');
  child.finish(0, null);
}

// ---------- 7. Real Python 3 PTY runner smoke test (zero orphans!) ----------
if (process.platform !== 'win32' && fs.existsSync('/usr/bin/python3')) {
  const os = await import('node:os');
  const path = await import('node:path');
  const pidFile = path.join(os.tmpdir(), `jarvis-pty-test-${process.pid}-${Date.now()}.pid`);
  const events = [];
  const live = createAntigravityLive({
    emit: (e) => events.push(e),
    agy: {
      bin: '/bin/sh',
      args: [
        '-c',
        `echo $$ > "${pidFile}"; echo "? for shortcuts"; echo "  ● Live 00:01 · listening · f6 mute · f7 hang up"; exec sleep 30`,
      ],
    },
    cwd: '/tmp',
    prime: false,
    pythonBin: resolvePython(),
    env: { HOME: process.env.HOME || '/tmp', PATH: '/usr/bin:/bin:/usr/sbin:/sbin' },
    settleMs: 20,
    cmdGapMs: 20,
    stopGraceMs: 40,
    killGraceMs: 120,
  });

  try {
    await live.start();
    await until(() => live.state === 'listening' && fs.existsSync(pidFile), 4000);
    const spawnedPid = Number(fs.readFileSync(pidFile, 'utf8').trim());
    assert.ok(Number.isInteger(spawnedPid) && spawnedPid > 0, 'real PTY child PID recorded');
    assert.equal(live.state, 'listening', 'real Python 3 PTY runner streams TUI output cleanly');
    live.stop();
    assert.equal(live.state, 'closed');
    await until(() => {
      try { process.kill(spawnedPid, 0); return false; } catch (e) { return e.code === 'ESRCH'; }
    }, 3000);
  } finally {
    try { fs.unlinkSync(pidFile); } catch {}
  }
}

// ---------- 8. Warm standby PTY pool (createAntigravityLivePool) ----------
{
  const { spawnImpl, spawned } = makeFakeSpawn();
  let duplexVal = false;
  let voiceVal = 'Cleo';
  let allowVal = false;
  let langVal = 'pt-BR';
  let enabledVal = true;
  const statuses = [];

  const pool = createAntigravityLivePool({
    agy: { bin: '/usr/local/bin/agy', args: [] },
    cwd: '/tmp',
    duplex: () => duplexVal,
    voice: () => voiceVal,
    allowActions: () => allowVal,
    uiLang: () => langVal,
    enabled: () => enabledVal,
    prime: false,
    pythonBin: '/usr/bin/python3',
    spawnImpl,
    onStatus: (s) => statuses.push(s),
    settleMs: 5,
    cmdGapMs: 5,
    readySettleMs: 10,
    promptTimeoutMs: 500,
    killGraceMs: 15,
    rewarmDelayMs: 25,
  });

  assert.equal(pool.warmStatus(), 'cold');
  assert.equal(pool.warm(), true);
  assert.equal(pool.warmStatus(), 'warming');
  assert.equal(spawned.length, 1);

  const warm1 = spawned[0].child;
  warm1.stdout.write('Do you trust the contents of this project?\r\n> Yes, I trust this folder\r\n');
  await until(() => warm1.rawWrites.includes('\r'));
  warm1.stdout.write('┃ esc to dismiss\r\n? for shortcuts\r\n');
  await until(() => pool.warmStatus() === 'ready');

  assert.ok(warm1.rawWrites.includes('\x1b'), 'warm PTY dismisses banner');
  assert.deepEqual(
    JSON.parse(spawned[0].args[spawned[0].args.indexOf('--settings') + 1]),
    { voice: { fullDuplex: false, voice: 'Cleo' } },
    'warm PTY applies duplex off + speaker Cleo via --settings',
  );
  assert.equal(warm1.rawWrites.includes('\x1b[17~'), false, 'warm PTY NEVER presses F6 (zero mic access while standby)');

  // Claiming warm PTY inside createAntigravityLive reuses the SAME child (no 2nd spawn!) and immediately presses F6.
  const events = [];
  const brain = createAntigravityLive({
    emit: (e) => events.push(e),
    agy: { bin: '/usr/local/bin/agy', args: [] },
    cwd: '/tmp',
    duplex: () => duplexVal,
    voice: () => voiceVal,
    allowActions: () => allowVal,
    uiLang: () => langVal,
    pool,
    rewarmDelayMs: 25,
    pythonBin: '/usr/bin/python3',
    spawnImpl,
    settleMs: 5,
    cmdGapMs: 5,
    stopGraceMs: 0,
    killGraceMs: 15,
  });

  await brain.start();
  assert.equal(brain.usedWarm, true, 'adopted warm standby PTY');
  assert.equal(spawned.length, 1, 'no second process spawned when claiming warm PTY');
  assert.equal(pool.warmStatus(), 'cold', 'pool transitions to cold once claimed');
  assert.ok(warm1.rawWrites.includes('\x1b[17~'), 'immediately pressed F6 on claimed warm PTY');

  warm1.stdout.write('  ● Live 00:01 · listening · f6 mute · f7 hang up\r\n');
  assert.equal(brain.state, 'listening');

  // Stopping the active call tears down warm1 and schedules automatic re-warm of a fresh standby PTY.
  brain.stop();
  warm1.finish(0, null);
  await until(() => spawned.length === 2, 1000);
  const warm2 = spawned[1].child;
  warm2.stdout.write('? for shortcuts\r\n');
  await until(() => pool.warmStatus() === 'ready');

  // Changing config (voice) invalidates warm2 (sends stop + SIGTERM) and warms warm3 with new voice!
  voiceVal = 'Arlo';
  pool.sync();
  assert.ok(warm2.ops.some((o) => o.op === 'stop') && warm2.signals.includes('SIGTERM'), 'config change tears down stale standby PTY');
  warm2.finish(0, null);
  assert.equal(spawned.length, 3, 'spawns fresh standby PTY for updated config');
  const warm3 = spawned[2].child;
  warm3.stdout.write('? for shortcuts\r\n');
  await until(() => pool.warmStatus() === 'ready');
  assert.deepEqual(
    JSON.parse(spawned[2].args[spawned[2].args.indexOf('--settings') + 1]),
    { voice: { fullDuplex: false, voice: 'Arlo' } },
    're-warmed PTY uses updated voice via --settings',
  );

  // Disposing pool cleanly kills warm3 with zero orphans.
  pool.dispose();
  assert.equal(pool.warmStatus(), 'cold');
  assert.ok(warm3.ops.some((o) => o.op === 'stop') && warm3.signals.includes('SIGTERM'), 'dispose stops standby PTY');
  warm3.finish(0, null);
  assert.ok(statuses.includes('warming') && statuses.includes('ready') && statuses.at(-1) === 'cold');
}

// ---------- 9. Real Python 3 PTY pool dispose smoke test (zero orphans!) ----------
if (process.platform !== 'win32' && fs.existsSync('/usr/bin/python3')) {
  const os = await import('node:os');
  const path = await import('node:path');
  const pidFile = path.join(os.tmpdir(), `jarvis-pool-test-${process.pid}-${Date.now()}.pid`);
  const pool = createAntigravityLivePool({
    agy: {
      bin: '/bin/sh',
      args: ['-c', `echo $$ > "${pidFile}"; echo "? for shortcuts"; exec sleep 30`],
    },
    cwd: '/tmp',
    prime: false,
    pythonBin: resolvePython(),
    env: { HOME: process.env.HOME || '/tmp', PATH: '/usr/bin:/bin:/usr/sbin:/sbin' },
    settleMs: 15,
    cmdGapMs: 15,
    readySettleMs: 25,
    killGraceMs: 120,
  });
  try {
    pool.warm();
    await until(() => pool.warmStatus() === 'ready' && fs.existsSync(pidFile), 4000);
    const standbyPid = Number(fs.readFileSync(pidFile, 'utf8').trim());
    assert.ok(Number.isInteger(standbyPid) && standbyPid > 0, 'real standby PTY PID recorded');
    pool.dispose();
    assert.equal(pool.warmStatus(), 'cold');
    await until(() => {
      try { process.kill(standbyPid, 0); return false; } catch (e) { return e.code === 'ESRCH'; }
    }, 3000);
  } finally {
    try { fs.unlinkSync(pidFile); } catch {}
  }
}

// ---------- 10. Antigravity voice preview: PT-BR volume-gated filler suppression & instant cancel ----------
{
  const { spawnImpl, spawned } = makeFakeSpawn();
  const states = [];
  const p = previewAntigravityVoice({
    voice: 'Cleo',
    uiLang: 'pt-BR',
    agy: { bin: '/usr/local/bin/agy', args: [] },
    cwd: '/tmp',
    env: { HOME: '/nonexistent-jarvis-test-home', PATH: '/usr/bin:/bin', LANG: 'en_US.UTF-8' },
    pythonBin: '/usr/bin/python3',
    spawnImpl,
    onStatus: (s) => states.push(s),
    settleMs: 5,
    cmdGapMs: 5,
    speakerSettleMs: 30,
    afterReplyMs: 35,
    maxPreviewMs: 4000,
    stopGraceMs: 0,
    killGraceMs: 15,
  });
  assert.equal(states[0], 'loading');
  assert.ok(spawned[0].args.includes('--effort') && spawned[0].args.includes('low'), 'cold preview spawns agy with --effort low');
  assert.equal(spawned[0].opts.env.LANG, 'pt_BR.UTF-8', 'preview env sets LANG=pt_BR.UTF-8');
  assert.equal(spawned[0].opts.env.LC_ALL, 'pt_BR.UTF-8', 'preview env sets LC_ALL=pt_BR.UTF-8');

  const child = spawned[0].child;
  child.stdout.write('? for shortcuts\r\n');
  await until(() => child.rawWrites.includes('/voice volume 0'));
  assert.ok(child.rawWrites.includes('/voice duplex off'), 'preview forces Half duplex');
  assert.ok(child.rawWrites.includes('/voice speaker Cleo'), 'preview sets speaker Cleo');
  child.stdout.write('  ⎿  Half duplex: the microphone is muted while the agent speaks.\r\n  ⎿  Voice set to Cleo.\r\n  ⎿  Volume: 0%.\r\n');
  await until(() => child.rawWrites.includes('\x1b[17~'));
  child.stdout.write('  ● Live 00:01 · listening · f6 mute · f7 hang up\r\n');
  await until(() => child.rawWrites.some((w) => w.includes('voz Cleo')));
  // Input-box redraw BEFORE Enter must NEVER trigger early `/voice volume 100` collision!
  child.stdout.write('Olá, eu sou o Jarvis, com a voz Cleo.\r\n');
  assert.equal(child.rawWrites.some((w) => w.startsWith('/voice volume 100')), false, 'unindented input echo never triggers early volume restore');

  // Simulate agy's Talker speaking the English acknowledgment filler while Volume is 0%:
  // preview MUST ignore it (stay 'loading', keep volume 0, and NOT hang up early!).
  child.stdout.write('> Diga apenas em português, sem comentar: Olá, eu sou o Jarvis, com a voz Cleo.\r\n');
  child.stdout.write("  ● Live 00:02 · speaking · f6 mute · f7 hang up\r\n  I see the message you just shared, and I'm looking into it right now.\r\n");
  await new Promise((r) => setTimeout(r, 60));
  assert.deepEqual(states, ['loading'], 'silenced English Talker filler does NOT trigger playing or early hangup');
  assert.equal(child.rawWrites.some((w) => w.startsWith('/voice volume 100')), false, 'keeps volume at 0 during Talker filler');

  // Now Thinker outputs the PT-BR preview sentence -> preview immediately restores volume 100 and emits playing!
  child.stdout.write('  Olá, eu sou\r\n  o Jarvis, com a voz Cleo.\r\n');
  await until(() => child.rawWrites.includes('/voice volume 100'));
  child.stdout.write('  ⎿  Volume: 100%.\r\n');
  const res = await p.promise;
  assert.equal(res.ok, true);
  assert.deepEqual(states, ['loading', 'playing', 'done']);
  assert.ok(child.rawWrites.includes('/voice duplex on'), 'preview restores /voice duplex on by default when duplex is omitted');
  assert.ok(child.rawWrites.includes('\x1b[18~'), 'preview hangs up with F7');
  assert.ok(child.ops.some((o) => o.op === 'stop'), 'preview stops PTY cleanly');
  child.finish(0, null);

  // Instant cancel BEFORE volume mute stops immediately without emitting late done/error.
  const states2 = [];
  const p2 = previewAntigravityVoice({
    voice: 'Tari',
    uiLang: 'en',
    agy: { bin: '/usr/local/bin/agy', args: [] },
    cwd: '/tmp',
    env: { HOME: '/nonexistent-jarvis-test-home', PATH: '/usr/bin:/bin' },
    pythonBin: '/usr/bin/python3',
    spawnImpl,
    onStatus: (s) => states2.push(s),
    settleMs: 5,
    cmdGapMs: 5,
    stopGraceMs: 0,
    killGraceMs: 15,
  });
  p2.cancel();
  const res2 = await p2.promise;
  assert.equal(res2.cancelled, true);
  assert.deepEqual(states2, ['loading'], 'cancelled preview emits no trailing done/error');
  assert.ok(spawned[1].child.signals.includes('SIGTERM'));
  spawned[1].child.finish(0, null);

  // Cancel AFTER `/voice volume 0` MUST restore `/voice volume 100` before hangup/teardown!
  const states3 = [];
  const p3 = previewAntigravityVoice({
    voice: 'Arlo',
    uiLang: 'pt-BR',
    agy: { bin: '/usr/local/bin/agy', args: [] },
    cwd: '/tmp',
    env: { HOME: '/nonexistent-jarvis-test-home', PATH: '/usr/bin:/bin' },
    pythonBin: '/usr/bin/python3',
    spawnImpl,
    onStatus: (s) => states3.push(s),
    settleMs: 5,
    cmdGapMs: 5,
    stopGraceMs: 0,
    killGraceMs: 15,
  });
  const child3 = spawned[2].child;
  child3.stdout.write('? for shortcuts\r\n');
  await until(() => child3.rawWrites.includes('/voice volume 0'));
  p3.cancel();
  const res3 = await p3.promise;
  assert.equal(res3.cancelled, true);
  assert.deepEqual(states3, ['loading']);
  assert.ok(child3.rawWrites.some((w) => w.includes('/voice volume 100')), 'cancel restores volume 100 if volume was muted');
  assert.ok(child3.rawWrites.includes('/voice duplex on'), 'cancel restores /voice duplex on by default when duplex is omitted');
  assert.ok(child3.signals.includes('SIGTERM'));
  child3.finish(0, null);

  // Explicit duplex: false in preview respects Half Duplex and does NOT send /voice duplex on on teardown!
  const p4 = previewAntigravityVoice({
    voice: 'Arlo',
    uiLang: 'pt-BR',
    duplex: false,
    agy: { bin: '/usr/local/bin/agy', args: [] },
    cwd: '/tmp',
    env: { HOME: '/nonexistent-jarvis-test-home', PATH: '/usr/bin:/bin' },
    pythonBin: '/usr/bin/python3',
    spawnImpl,
    settleMs: 5,
    cmdGapMs: 5,
    stopGraceMs: 0,
    killGraceMs: 15,
  });
  const child4 = spawned[3].child;
  child4.stdout.write('? for shortcuts\r\n');
  await until(() => child4.rawWrites.includes('/voice volume 0'));
  p4.cancel();
  await p4.promise;
  assert.equal(child4.rawWrites.includes('/voice duplex on'), false, 'explicit duplex: false never sends /voice duplex on on teardown');
  child4.finish(0, null);
}

// ---------- 11. Static wiring assertions in sidekick.mjs ----------
{
  const side = fs.readFileSync(new URL('../sidekick.mjs', import.meta.url), 'utf8');
  assert.match(side, /import \{[^}]*AGY_LIVE_VOICES[^}]*DEFAULT_REWARM_DELAY_MS[^}]*createAntigravityLive[^}]*createAntigravityLivePool[^}]*normalizeAgyVoice[^}]*previewAntigravityVoice[^}]*\} from '\.\/antigravity-live\.mjs';/);
  assert.match(side, /import \{ antigravityContextSummary, antigravitySkillsForList, formatAntigravityPrompt, loadAntigravityContext, readAntigravityMcpsForImport, readAntigravitySkill \} from '\.\/antigravity-context\.mjs';/);
  assert.match(side, /liveProvider: null,/);
  assert.match(side, /liveDuplex: false,/);
  assert.match(side, /liveDuplexHalfDefaultV2/);
  assert.match(side, /liveDuplex: config\.liveDuplex === true/);
  assert.match(side, /rewarmDelayMs: DEFAULT_REWARM_DELAY_MS/);
  assert.match(side, /agyLivePool\.scheduleWarm\(DEFAULT_REWARM_DELAY_MS\)/);
  assert.match(side, /const fastAgy = !!agyState\.ok/);
  assert.match(side, /secondBrainBlock\(brain\(\)\)/);
  assert.match(side, /liveAgyVoice: '',/);
  assert.match(side, /rnnoise: true,/);
  assert.match(side, /rnnoiseThreshold: 0\.65,/);
  assert.match(side, /liveIdleSecs: DEFAULT_LIVE_IDLE_SECS,/);
  assert.match(side, /wakeQuestion: true,/);
  assert.match(side, /antigravityContext: true,/);
  assert.match(side, /m\.type === 'ob_live_antigravity'/);
  assert.match(side, /m\.type === 'ob_live_provider'/);
  assert.match(side, /m\.type === 'ob_liveduplex'/);
  assert.match(side, /m\.type === 'ob_live_agy_voice'/);
  assert.match(side, /m\.type === 'ob_preview_voice'/);
  assert.match(side, /id === 'liveprov:antigravity' \|\| id === 'liveprov:apikey'/);
  assert.match(side, /id === 'liveduplex'/);
  assert.match(side, /id\.startsWith\('liveagyvoice:'\)/);
  assert.match(side, /id === 'rnnoise'/);
  assert.match(side, /id\.startsWith\('rnnoisethresh:'\)/);
  assert.match(side, /id\.startsWith\('liveidle:'\)/);
  assert.match(side, /id === 'wakequestion'/);
  assert.match(side, /id === 'setup:restart'/);
  assert.match(side, /id === 'agy:context_toggle'/);
  assert.match(side, /id === 'agy:context_sync'/);
  assert.match(side, /id === 'agy:import_mcps'/);
  assert.match(side, /id\.startsWith\('preview:agy:'\)/);
  assert.match(side, /id\.startsWith\('preview:gemini:'\)/);
  assert.match(side, /id\.startsWith\('preview:macos:'\)/);
  assert.match(side, /liveBuffer: agyLivePool\.warmStatus\(\)/);
  assert.match(side, /const agyLivePool = createAntigravityLivePool\(\{[\s\S]*?contextSummary:\s*agyLiveContextSummary,/);
}

// ---------- 12. 2D VT100/ANSI screen buffer (createVtScreen) & parseAgyScreen ----------
{
  // Full VT100/xterm/ultraviolet sequence coverage: CUP/HVP, CUU/CUD/CUF/CUB/CNL/CPL/CHA/VPA,
  // ED/EL/ECH/DCH/ICH/IL/DL/SU/SD/DECSTBM/REP, save/restore cursor, alt-screen, sync update,
  // SGR, OSC, DCS/APC, PT-BR accents, wide emoji (`🎤`), split escapes, resize & cloneState.
  const scr = createVtScreen(10, 40);
  scr.write('\x1b[1;1HMain screen line 1');
  assert.equal(scr.lines()[0], 'Main screen line 1');
  assert.equal(scr.altScreen, false);

  // Enter alt-screen + synchronized output (`?1049h`, `?2026h`/`l`, `?25l`), SGR, OSC, APC/DCS.
  scr.write('\x1b[?1049h\x1b[?25l\x1b[?2026h\x1b]0;Antigravity\x07\x1b]8;;https://example.com\x1b\\');
  scr.write('\x1bPignored-dcs\x1b\\\x1b_ignored-apc\x1b\\\x1b^ignored-pm\x1b\\');
  assert.equal(scr.altScreen, true);
  assert.equal(scr.inSyncUpdate, true);
  assert.equal(scr.lines()[0], '', 'alt screen starts blank');

  // Cursor positioning + wide emoji (`🎤` width 2) + PT-BR accents + REP (`b`).
  scr.write('\x1b[2;3H\x1b[32m⎿  🎤 Olá, ação & coração!\x1b[0m');
  scr.write('\x1b[3;1H─\x1b[9b'); // 1 + 9 = 10 box chars
  scr.write('\x1b[?2026l');
  assert.equal(scr.inSyncUpdate, false);
  assert.equal(scr.lines()[1], '  ⎿  🎤 Olá, ação & coração!');
  assert.equal(scr.lines()[2], '──────────');

  // Relative moves (A/B/C/D/E/F/G/d), save/restore (`ESC 7/8`, `CSI s/u`), erase (`K`, `X`, `P`, `@`), `\b`, `\t`.
  scr.write('\x1b[5;1Habcdefg\x1b[3D\x1b[2X'); // cursor at col 4 -> erase 'e','f' -> 'abcd  g'
  assert.equal(scr.lines()[4], 'abcd  g');
  scr.write('\x1b[5;3H\x1b[2P'); // delete 'c','d' -> 'ab  g'
  assert.equal(scr.lines()[4], 'ab  g');
  scr.write('\x1b[5;3H\x1b[2@XY'); // insert 2 spaces then write XY -> 'abXY  g'
  assert.equal(scr.lines()[4], 'abXY  g');
  scr.write('\x1b[6;1H1234\b\b99\tZ');
  assert.equal(scr.lines()[5], '1299    Z');
  scr.write('\x1b[7;5H\x1b7A\x1b[8;1HB\x1b8C'); // save/restore ESC 7/8 overwrites 'A' with 'C'
  assert.equal(scr.lines()[6], '    C');
  assert.equal(scr.lines()[7], 'B');
  scr.write('\x1b[9;2H\x1b[sX\x1b[9;10HY\x1b[uZ'); // CSI s/u
  assert.equal(scr.lines()[8], ' Z       Y');

  // Scroll region (`DECSTBM`), SU/SD/IL/DL.
  const sc2 = createVtScreen(6, 20);
  sc2.write('\x1b[1;1HHeader\x1b[2;1HR1\x1b[3;1HR2\x1b[4;1HR3\x1b[5;1HR4\x1b[6;1HFooter');
  sc2.write('\x1b[2;5r\x1b[1S'); // scroll rows 2..5 up by 1
  assert.deepEqual(sc2.lines(), ['Header', 'R2', 'R3', 'R4', '', 'Footer']);
  sc2.write('\x1b[1T'); // scroll rows 2..5 down by 1
  assert.deepEqual(sc2.lines(), ['Header', '', 'R2', 'R3', 'R4', 'Footer']);
  sc2.write('\x1b[3;1H\x1b[1L'); // insert 1 line at row 3
  assert.deepEqual(sc2.lines(), ['Header', '', '', 'R2', 'R3', 'Footer']);
  sc2.write('\x1b[3;1H\x1b[1M'); // delete 1 line at row 3
  assert.deepEqual(sc2.lines(), ['Header', '', 'R2', 'R3', '', 'Footer']);

  // Split escape sequence & UTF-8 Buffer split across chunk boundaries (`é` = 0xC3 0xA9).
  const sc3 = createVtScreen(15, 80);
  sc3.write('\x1b[10;1H· You: Qual a capital do ');
  sc3.write('\x1b[10;');
  sc3.write('26HBrasil?');
  assert.equal(sc3.lines()[9], '· You: Qual a capital do Brasil?');
  sc3.write('\x1b[11;1H  Bras');
  sc3.write(Buffer.from([0xc3]));
  sc3.write(Buffer.from([0xad]));
  sc3.write('lia.');
  assert.equal(sc3.lines()[10], '  Brasília.');

  // cloneState & resize & snapshot + leave alt-screen restores main screen cleanly.
  const cloned = createVtScreen(10, 40, scr.cloneState());
  assert.deepEqual(cloned.snapshot().lines, scr.snapshot().lines);
  cloned.resize(6, 20);
  assert.equal(cloned.rows, 6);
  assert.equal(cloned.cols, 20);
  scr.write('\x1b[?1049l');
  assert.equal(scr.altScreen, false);
  assert.equal(scr.lines()[0], 'Main screen line 1', 'leaving alt-screen restores main screen');

  // mergeAgentTurnText: zero duplication on accent revision, scroll overlap, and transient truncation.
  assert.equal(mergeAgentTurnText('A capital do Brasil e Brasilia.', 'A capital do Brasil é Brasília.'), 'A capital do Brasil é Brasília.');
  assert.equal(mergeAgentTurnText('A capital do Brasil é Brasília.', 'A capital do'), 'A capital do Brasil é Brasília.');
  assert.equal(mergeAgentTurnText('P1.\nP2.\nP3.', 'P2.\nP3.\nP4.'), 'P1.\nP2.\nP3.\nP4.');
}

// ---------- 13. Real `charmbracelet/ultraviolet` cell-diff caption fidelity (0 cuts, 0 duplicates!) ----------
{
  const { spawnImpl, spawned } = makeFakeSpawn();
  const events = [];
  const uis = [];
  const call = createLiveCall({
    makeBrain: async (emit) => createAntigravityLive({
      emit: (e) => { events.push(e); emit(e); },
      agy: { bin: '/usr/local/bin/agy', args: [] },
      cwd: '/tmp',
      duplex: false,
      useSettingsFlag: false,
      voice: 'Finn',
      uiLang: 'pt-BR',
      pythonBin: '/usr/bin/python3',
      spawnImpl,
      settleMs: 5,
      cmdGapMs: 5,
      stopGraceMs: 0,
      killGraceMs: 15,
    }),
    ui: (m) => uis.push(m),
    send: () => {},
    ask: async () => null,
    toClassic: () => {},
    uiLang: 'pt-BR',
  });

  await call.toggle();
  const child = spawned[0].child;

  // Boot + Half Duplex + Speaker confirmation -> verify Ctrl+U (`\x15`) clears line before EVERY `/voice ...` command!
  child.stdout.write('\x1b[?1049h\x1b[40;1H? for shortcuts\x1b[K');
  await until(() => child.rawWrites.includes('/voice speaker Finn'));
  const duplexIdx = child.rawWrites.indexOf('/voice duplex off');
  const speakerIdx = child.rawWrites.indexOf('/voice speaker Finn');
  assert.equal(child.rawWrites[duplexIdx - 1], '\x15', 'sends Ctrl+U line clear before /voice duplex off');
  assert.equal(child.rawWrites[speakerIdx - 1], '\x15', 'sends Ctrl+U line clear before /voice speaker Finn');

  child.stdout.write('\x1b[5;1H  ⎿  Half duplex: the microphone is muted while the agent speaks.\x1b[6;1H  ⎿  Voice set to Finn.');
  await until(() => child.rawWrites.includes('\x1b[17~'));

  // Voice starts & transitions to listening in alt-screen.
  child.stdout.write('\x1b[?2026h\x1b[8;1H  ⎿  🎤 Started voice chat · 1:40AM\x1b[38;1H  ● Live 00:01 · Finn · listening · f6 mute · f7 hang up\x1b[?2026l');
  assert.equal(call.open, true);

  // Frame 1 + Frame 2 (split escape sequence, NO `You:` repeated!) -> full 25-char "Qual a capital do Brasil?"!
  child.stdout.write('\x1b[10;1H· You: Qual a capital do ');
  child.stdout.write('\x1b[10;');
  child.stdout.write('26HBrasil?');
  const userCaps = events.filter((e) => e.type === 'caption' && e.who === 'user');
  assert.equal(userCaps.at(-1)?.text, 'Qual a capital do Brasil?');
  assert.equal(userCaps.at(-1)?.text.length, 25, '0 characters dropped on cell-diff You: patch');
  assert.equal(events.filter((e) => e.type === 'turn').length, 1);

  // Frame 3–5: multi-row cursor-patched Jarvis reply interleaved with Live bar + `▸ Thought for 1s` on SAME chunk,
  // followed by word-wrap reflow + accent correction (`e` -> `é`, `Brasilia.` -> `Brasília.`) + Talker echo row!
  child.stdout.write(
    '\x1b[?2026h'
    + '\x1b[11;1H  ▸ Thought for 1s\x1b[K'
    + '\x1b[12;1H  A capital do Brasil e\x1b[K'
    + '\x1b[13;1H  Brasilia.\x1b[K'
    + '\x1b[38;1H  ● Live · Finn · speaking · f6 mute · f7 hang up\x1b[K'
    + '\x1b[?2026l',
  );
  // Reflow onto single row + accent fix + erase row 13!
  child.stdout.write(
    '\x1b[?2026h'
    + '\x1b[12;1H  A capital do Brasil é Brasília.\x1b[K'
    + '\x1b[13;1H\x1b[K'
    + '\x1b[38;1H  ● Live 00:04 · Finn · speaking · f6 mute · f7 hang up\x1b[K'
    + '\x1b[?2026l',
  );
  // Talker echoes the same sentence on Row 14 (separated by blank Row 13) -> must NOT duplicate!
  child.stdout.write('\x1b[14;1H  A capital do Brasil\x1b[K');
  child.stdout.write('\x1b[14;1H  A capital do Brasil é Brasília.\x1b[K');
  // Return to listening -> finalizes caption!
  child.stdout.write('\x1b[38;1H  ● Live 00:05 · Finn · listening · f6 mute · f7 hang up\x1b[K');

  const finalJarvisCaps = events.filter((e) => e.type === 'caption' && e.who === 'jarvis' && e.done);
  assert.equal(finalJarvisCaps.length, 1, 'exactly one finalized Jarvis caption (0 Talker echo dupes)');
  assert.equal(finalJarvisCaps[0].text, 'A capital do Brasil é Brasília.', 'exact accented reply with 0 cuts and 0 repeats');
  assert.equal(finalJarvisCaps[0].text.includes('Thought for'), false, 'Thought chrome never leaks');

  // Verify overlay stream had ZERO duplicated text!
  const overlayAgentText = uis.filter((m) => m.kind === 'agent' && m.e.type === 'text').map((m) => m.e.text).join('');
  assert.equal(overlayAgentText.match(/capital/gi)?.length, 1, 'overlay bubble never repeats reply words');
  assert.ok(overlayAgentText.includes('Brasilia.') || overlayAgentText.includes('Brasília.'), 'overlay bubble preserves full sentence tail');

  // Verify pushNote("Diga apenas: A capital do Brasil é Brasília.") does NOT swallow Jarvis's reply via isSentEcho!
  call.pushNote('Diga apenas: A capital do Brasil é Brasília.');
  child.stdout.write(
    '\x1b[?2026h'
    + '\x1b[16;1H> Diga apenas: A capital do Brasil é Brasília.\x1b[K'
    + '\x1b[18;1H  A capital do Brasil é Brasília.\x1b[K'
    + '\x1b[38;1H  ● Live 00:08 · Finn · speaking · f6 mute · f7 hang up\x1b[K'
    + '\x1b[?2026l',
  );
  child.stdout.write('\x1b[38;1H  ● Live 00:09 · Finn · listening · f6 mute · f7 hang up\x1b[K');
  const secondFinal = events.filter((e) => e.type === 'caption' && e.who === 'jarvis' && e.done);
  assert.equal(secondFinal.length, 2, 'reply matching suffix of pushNote is NOT swallowed by isSentEcho');
  assert.equal(secondFinal[1].text, 'A capital do Brasil é Brasília.');

  call.hangUp('test');
  child.finish(0, null);
}

// ---------- 14. Pool VT screen handoff, wrapped You:, Ctrl+U slash guards & preview duplex restore ----------
{
  const { spawnImpl, spawned } = makeFakeSpawn();
  const pool = createAntigravityLivePool({
    agy: { bin: '/usr/local/bin/agy', args: [] },
    cwd: '/tmp',
    duplex: false,
    useSettingsFlag: false,
    voice: 'Fola',
    prime: false,
    pythonBin: '/usr/bin/python3',
    spawnImpl,
    settleMs: 5,
    cmdGapMs: 5,
    readySettleMs: 15,
    killGraceMs: 15,
  });
  pool.warm();
  const warmChild = spawned[0].child;
  warmChild.stdout.write('\x1b[?1049h\x1b[2;1H  Pre-voice warning line\x1b[40;1H? for shortcuts');
  await until(() => warmChild.rawWrites.includes('/voice speaker Fola'));
  assert.equal(warmChild.rawWrites[warmChild.rawWrites.indexOf('/voice duplex off') - 1], '\x15', 'pool sends Ctrl+U before /voice duplex off');
  assert.equal(warmChild.rawWrites[warmChild.rawWrites.indexOf('/voice speaker Fola') - 1], '\x15', 'pool sends Ctrl+U before /voice speaker');
  warmChild.stdout.write('\x1b[4;1H  ⎿  Half duplex: the microphone is muted while the agent speaks.\x1b[5;1H  ⎿  Voice set to Fola.');
  await until(() => pool.warmStatus() === 'ready');

  // Claim warm slot -> VT screen state hands off seamlessly (already in alt-screen with pre-voice warning!).
  const events = [];
  const brain = createAntigravityLive({
    emit: (e) => events.push(e),
    agy: { bin: '/usr/local/bin/agy', args: [] },
    cwd: '/tmp',
    duplex: false,
    useSettingsFlag: false,
    voice: 'Fola',
    pool,
    pythonBin: '/usr/bin/python3',
    spawnImpl,
    settleMs: 5,
    cmdGapMs: 5,
    stopGraceMs: 0,
    killGraceMs: 15,
  });
  await brain.start();
  assert.equal(brain.usedWarm, true);
  warmChild.stdout.write('\x1b[6;1H  ⎿  🎤 Started voice chat · 2:00AM\x1b[38;1H  ● Live 00:01 · listening · f6 mute · f7 hang up');
  // Wrapped two-row `You:` caption patched on row 2 without repeating `You:`!
  warmChild.stdout.write('\x1b[10;1H  · You: Qual a capital do Brasil e qual a maior cidade do país no momento');
  warmChild.stdout.write('\x1b[11;10Hatualmente?');
  const wrappedUser = events.filter((e) => e.type === 'caption' && e.who === 'user').at(-1);
  assert.equal(wrappedUser?.text, 'Qual a capital do Brasil e qual a maior cidade do país no momento atualmente?');
  brain.stop({ rewarm: false });
  warmChild.finish(0, null);
  pool.dispose();

  // previewAntigravityVoice: sends Ctrl+U before `/voice ...` commands AND restores `/voice duplex on` when user had duplex=true!
  const p = previewAntigravityVoice({
    voice: 'Cleo',
    uiLang: 'pt-BR',
    duplex: true,
    agy: { bin: '/usr/local/bin/agy', args: [] },
    cwd: '/tmp',
    env: { HOME: '/nonexistent-jarvis-test-home', PATH: '/usr/bin:/bin' },
    pythonBin: '/usr/bin/python3',
    spawnImpl,
    settleMs: 5,
    cmdGapMs: 5,
    speakerSettleMs: 25,
    afterReplyMs: 25,
    stopGraceMs: 0,
    killGraceMs: 15,
  });
  const pChild = spawned[1].child;
  pChild.stdout.write('? for shortcuts\r\n');
  await until(() => pChild.rawWrites.includes('/voice volume 0'));
  assert.equal(pChild.rawWrites[pChild.rawWrites.indexOf('/voice duplex off') - 1], '\x15', 'preview sends Ctrl+U before /voice duplex off');
  assert.equal(pChild.rawWrites[pChild.rawWrites.indexOf('/voice speaker Cleo') - 1], '\x15', 'preview sends Ctrl+U before /voice speaker');
  assert.equal(pChild.rawWrites[pChild.rawWrites.indexOf('/voice volume 0') - 1], '\x15', 'preview sends Ctrl+U before /voice volume 0');
  p.cancel();
  await p.promise;
  assert.ok(pChild.rawWrites.includes('/voice duplex on'), 'preview restores /voice duplex on when user duplex=true');
  assert.equal(pChild.rawWrites[pChild.rawWrites.indexOf('/voice duplex on') - 1], '\x15', 'preview sends Ctrl+U before /voice duplex on');
  pChild.finish(0, null);
}

// ---------- 15. buildAgyLiveArgs, localDateKey, DEFAULT_REWARM_DELAY_MS & buildLivePrimingPrompt ----------
{
  assert.equal(DEFAULT_REWARM_DELAY_MS, 150, 'instant rewarm delay is 150ms');

  // buildAgyLiveArgs: --effort low + --settings merging without clobbering caller settings (e.g. volume: 0).
  const b1 = buildAgyLiveArgs([], { duplex: true, voice: 'Finn' });
  assert.equal(b1.settingsApplied, true);
  assert.deepEqual(b1.args, ['--effort', 'low', '--settings', '{"voice":{"fullDuplex":true,"voice":"Finn"}}']);

  const b2 = buildAgyLiveArgs(['--settings', '{"voice":{"volume":0},"colorScheme":"dark"}'], { duplex: false, voice: 'Cleo', allowActions: true });
  assert.equal(b2.settingsApplied, true);
  assert.ok(b2.args.includes('--dangerously-skip-permissions'));
  assert.ok(b2.args.includes('--effort') && b2.args[b2.args.indexOf('--effort') + 1] === 'low');
  assert.deepEqual(JSON.parse(b2.args[b2.args.indexOf('--settings') + 1]), {
    voice: { volume: 0, fullDuplex: false, voice: 'Cleo' },
    colorScheme: 'dark',
  });

  const b3 = buildAgyLiveArgs(['--effort', 'medium'], { duplex: true, useSettingsFlag: false });
  assert.equal(b3.settingsApplied, false);
  assert.deepEqual(b3.args, ['--effort', 'medium'], 'preserves caller --effort and omits --settings when disabled');

  // localDateKey defaults to America/Sao_Paulo across midnight boundary even when timeZone is omitted.
  const day1 = new Date('2026-12-07T15:00:00Z'); // 12:00 BRT -> Mon Dec 7 2026
  const day2 = new Date('2026-12-08T03:05:00Z'); // 00:05 BRT -> Tue Dec 8 2026
  const lateBrt = new Date('2026-12-08T01:30:00Z'); // 22:30 BRT on Dec 7 (already Dec 8 in UTC)
  assert.equal(localDateKey(day1, 'America/Sao_Paulo'), '2026-12-07');
  assert.equal(localDateKey(day2, 'America/Sao_Paulo'), '2026-12-08');
  assert.equal(localDateKey(lateBrt), '2026-12-07', 'omitted timeZone defaults to America/Sao_Paulo, not UTC');

  const ptDefault = buildLivePrimingPrompt({ uiLang: 'pt-BR', now: day1 });
  assert.ok(ptDefault.length > 100 && ptDefault.length <= 1100, 'PT-BR prompt fits <= 1100 chars');
  assert.equal(/[\r\n\x00-\x1f\x7f]/.test(ptDefault), false, 'PT-BR prompt is strictly single-line with no control chars');
  assert.ok(ptDefault.includes('100% em português do Brasil'), 'enforces 100% PT-BR');
  assert.ok(ptDefault.includes("I'll") && ptDefault.includes('To explore') && ptDefault.includes('I see'), 'bans English handoff fillers');
  assert.ok(ptDefault.includes('sem inventar buscas desnecessárias'), 'prevents unnecessary handoffs on simple questions');
  assert.ok(ptDefault.includes('Hoje é segunda-feira, 7 de dezembro de 2026 (fuso America/Sao_Paulo, horário de Brasília, UTC-03:00).'), 'defaults to PT-BR Brasília date, weekday & offset when timeZone is omitted');
  assert.ok(ptDefault.includes('Use sempre esta data e o horário de Brasília (UTC-03:00, nunca UTC) ao responder sobre data ou hora; se perguntarem a hora exata agora, verifique rapidamente no relógio local em America/Sao_Paulo.'), 'injects PT-BR Brasília date/clock rule');
  assert.ok(ptDefault.endsWith('Confirme respondendo apenas: Entendido.'), 'ends with Entendido confirmation instruction');

  const dirtyCtx = `Linha 1\r\nLinha 2\t\x1b[31mjarvis_route_antigravity\x1b[0m ${'x'.repeat(500)}`;
  const ptWithCtx = buildLivePrimingPrompt({ uiLang: 'pt-BR', contextSummary: dirtyCtx, now: day1, timeZone: 'America/Sao_Paulo' });
  assert.ok(ptWithCtx.length <= 1100, 'PT-BR prompt with long context stays <= 1100 chars');
  assert.equal(/[\r\n\x00-\x1f\x7f]/.test(ptWithCtx), false, 'sanitizes CR/LF/tabs/control chars from contextSummary');
  assert.ok(ptWithCtx.includes('Linha 1 Linha 2'), 'collapses newlines to single spaces');
  assert.ok(ptWithCtx.includes('jarvis_route_antigravity'), 'preserves routing context');
  assert.ok(ptWithCtx.includes('Hoje é segunda-feira, 7 de dezembro de 2026 (fuso America/Sao_Paulo, horário de Brasília, UTC-03:00).'), 'preserves real Brasília date even with long context');
  assert.ok(ptWithCtx.endsWith('Confirme respondendo apenas: Entendido.'), 'preserves closing instruction after truncation');

  assert.equal(buildLivePrimingPrompt({ uiLang: 'en', now: null }), '', 'EN with empty contextSummary and now:null skips priming');
  assert.equal(buildLivePrimingPrompt({ uiLang: 'en', contextSummary: '   \r\n\t  ', now: null }), '', 'EN with whitespace contextSummary and now:null skips priming');

  const enDate = buildLivePrimingPrompt({ uiLang: 'en', now: day1 });
  assert.ok(enDate.includes('Today is Monday, December 7, 2026 (timezone America/Sao_Paulo, Brasília time, UTC-03:00).'), 'EN priming defaults to Brasília date, weekday & offset');
  assert.ok(enDate.includes('Always use this date and Brasília time (UTC-03:00, never UTC) when answering about date or time; if asked for the exact current time, quickly check the local clock in America/Sao_Paulo.'), 'EN priming injects Brasília never-UTC rule');
  assert.ok(enDate.endsWith('Reply only: Understood.'), 'EN date prompt ends with Understood confirmation');

  const enWithCtx = buildLivePrimingPrompt({ uiLang: 'en', contextSummary: 'Jarvis MCP:\nuse jarvis_route_antigravity\nand jarvis_self_improve.', now: day1, timeZone: 'America/Sao_Paulo' });
  assert.ok(enWithCtx.length > 20 && enWithCtx.length <= 1100, 'EN with context returns compact prompt <= 1100 chars');
  assert.equal(/[\r\n\x00-\x1f\x7f]/.test(enWithCtx), false, 'EN prompt is single-line');
  assert.ok(enWithCtx.includes('Today is Monday, December 7, 2026 (timezone America/Sao_Paulo, Brasília time, UTC-03:00).'));
  assert.ok(enWithCtx.includes('jarvis_route_antigravity') && enWithCtx.includes('jarvis_self_improve'));
  assert.ok(enWithCtx.endsWith('Reply only: Understood.'), 'EN prompt ends with Understood confirmation');

  const enOtherTz = buildLivePrimingPrompt({ uiLang: 'en', now: day1, timeZone: 'America/New_York' });
  assert.ok(enOtherTz.includes('(timezone America/New_York, UTC-05:00)'), 'non-Brasília explicit tz uses its own offset');
  assert.equal(enOtherTz.includes('Brasília'), false, 'non-Brasília explicit tz does not hardcode Brasília');
}

// ---------- 16. Pool background pre-voice priming (configuring -> priming -> ready) & zero caption leak ----------
{
  const { spawnImpl, spawned } = makeFakeSpawn();
  const statuses = [];
  const fixedNow = new Date('2026-12-07T15:00:00Z');
  const pool = createAntigravityLivePool({
    agy: { bin: '/usr/local/bin/agy', args: [] },
    cwd: '/tmp',
    duplex: true,
    voice: 'Finn',
    uiLang: 'pt-BR',
    now: () => fixedNow,
    timeZone: 'America/Sao_Paulo',
    contextSummary: 'Rotas MCP do Jarvis: jarvis_route_antigravity e jarvis_self_improve.',
    pythonBin: '/usr/bin/python3',
    spawnImpl,
    onStatus: (s) => statuses.push(s),
    settleMs: 5,
    cmdGapMs: 5,
    readySettleMs: 15,
    primeSettleMs: 35,
    primeMaxMs: 2500,
    killGraceMs: 15,
  });

  pool.warm();
  const child = spawned[0].child;
  assert.deepEqual(
    JSON.parse(spawned[0].args[spawned[0].args.indexOf('--settings') + 1]),
    { voice: { fullDuplex: true, voice: 'Finn' } },
    'primed warm slot applies fullDuplex:true + voice:Finn via --settings',
  );
  // Fast path passes the PT-BR + Today Date + contextSummary priming prompt via `-i <prime>` directly at spawn!
  const iFlagIdx = spawned[0].args.indexOf('-i');
  assert.ok(iFlagIdx >= 0, 'fast warm pool launches priming prompt via -i at spawn');
  const sentPrompt = spawned[0].args[iFlagIdx + 1];
  assert.ok(sentPrompt.includes('Instrução desta sessão de voz'), 'spawned -i priming prompt has PT-BR rule');
  assert.ok(sentPrompt.includes('Hoje é segunda-feira, 7 de dezembro de 2026 (fuso America/Sao_Paulo, horário de Brasília, UTC-03:00).'), 'priming prompt injects today date and Brasília timezone');
  assert.ok(sentPrompt.includes('jarvis_route_antigravity'), 'priming prompt carries contextSummary');
  assert.equal(pool.warmStatus(), 'warming', 'pool stays warming while priming is in flight');
  assert.equal(child.rawWrites.includes('\x1b[17~'), false, 'never presses F6 during priming');

  // Echo wrapped priming prompt (ending with wrapped "Entendido.") + TUI `└ Tip:` with NO spinner -> MUST stay warming!
  const splitAt = sentPrompt.lastIndexOf('Entendido.');
  child.stdout.write(
    `\x1b[6;1H> ${sentPrompt.slice(0, splitAt).trimEnd()}\r\n`
    + `  Entendido.\r\n`
    + `  └ Tip: Use @ to mention files and give the model more context.\r\n`,
  );
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(pool.warmStatus(), 'warming', 'wrapped prompt tail "Entendido." and Tip chrome never prematurely mark ready');

  // Assistant outputs "Entendido." on a clean row while spinner is still active below -> MUST still stay warming!
  child.stdout.write('\x1b[14;1H  Entendido.\x1b[K\x1b[35;1H  ⠙ Generating...\x1b[K');
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(pool.warmStatus(), 'warming', 'keeps warming while Braille spinner is active below reply');

  // Spinner clears -> after primeSettleMs of quiet, pool marks ready!
  child.stdout.write('\x1b[35;1H\x1b[K');
  await until(() => pool.warmStatus() === 'ready');
  assert.deepEqual(statuses, ['warming', 'ready']);

  // Adopt fully primed slot into createAntigravityLive -> presses F6 immediately with ZERO "Entendido" caption leak!
  const events = [];
  const brain = createAntigravityLive({
    emit: (e) => events.push(e),
    agy: { bin: '/usr/local/bin/agy', args: [] },
    cwd: '/tmp',
    duplex: true,
    voice: 'Finn',
    uiLang: 'pt-BR',
    pool,
    pythonBin: '/usr/bin/python3',
    spawnImpl,
    settleMs: 5,
    cmdGapMs: 5,
    stopGraceMs: 0,
    killGraceMs: 15,
  });

  await brain.start();
  assert.equal(brain.usedWarm, true, 'adopted primed warm slot');
  assert.equal(brain.primed, true, 'reports primed: true');
  assert.equal(spawned.length, 1, 'no extra process spawned');
  assert.ok(child.rawWrites.includes('\x1b[17~'), 'pressed F6 immediately on fully primed slot');

  // Even if TUI repaints pre-voice "Entendido." after voice starts, ZERO captions leak!
  child.stdout.write('\x1b[16;1H  ⎿  🎤 Started voice chat · 3:15AM\x1b[K\x1b[38;1H  ● Live 00:01 · Finn · listening · f6 mute · f7 hang up\x1b[K');
  child.stdout.write('\x1b[17;1H  Entendido.\x1b[K');
  assert.equal(events.filter((e) => e.type === 'caption').length, 0, 'ZERO leaked "Entendido." captions');

  // Genuine spoken answer still emits cleanly!
  child.stdout.write('\x1b[19;1H  · You: Qual a capital do Brasil?\x1b[K\x1b[38;1H  ● Live 00:02 · Finn · speaking · f6 mute · f7 hang up\x1b[K');
  child.stdout.write('\x1b[20;1H  A capital do Brasil é Brasília.\x1b[K');
  child.stdout.write('\x1b[38;1H  ● Live 00:04 · Finn · listening · f6 mute · f7 hang up\x1b[K');
  const jarvisFinal = events.filter((e) => e.type === 'caption' && e.who === 'jarvis' && e.done);
  assert.equal(jarvisFinal.length, 1);
  assert.equal(jarvisFinal[0].text, 'A capital do Brasil é Brasília.');

  brain.stop({ rewarm: false });
  child.finish(0, null);
  pool.dispose();
}

// ---------- 17. Mid-priming claim guard (Esc before F6) & preview skips priming slot ----------
{
  const { spawnImpl, spawned } = makeFakeSpawn();
  const pool = createAntigravityLivePool({
    agy: { bin: '/usr/local/bin/agy', args: [] },
    cwd: '/tmp',
    duplex: true,
    voice: 'Arlo',
    uiLang: 'pt-BR',
    pythonBin: '/usr/bin/python3',
    spawnImpl,
    settleMs: 5,
    cmdGapMs: 5,
    readySettleMs: 15,
    primeSettleMs: 80,
    primeMaxMs: 5000,
    killGraceMs: 15,
  });

  pool.warm();
  const poolChild = spawned[0].child;
  assert.ok(spawned[0].args.includes('-i'), 'mid-priming slot starts priming immediately via -i');
  poolChild.stdout.write('  ⠋ Generating...\r\n');
  assert.equal(pool.warmStatus(), 'warming', 'slot is currently mid-priming');

  // 1) previewAntigravityVoice MUST NOT adopt a slot currently in phase === 'priming' (cold-spawns cleanly instead).
  const preview = previewAntigravityVoice({
    voice: 'Cleo',
    uiLang: 'pt-BR',
    agy: { bin: '/usr/local/bin/agy', args: [] },
    cwd: '/tmp',
    env: { HOME: '/nonexistent-jarvis-test-home', PATH: '/usr/bin:/bin' },
    pool,
    pythonBin: '/usr/bin/python3',
    spawnImpl,
    settleMs: 5,
    cmdGapMs: 5,
    stopGraceMs: 0,
    killGraceMs: 15,
  });
  assert.equal(spawned.length, 2, 'preview cold-spawned instead of stealing priming slot');
  assert.equal(pool.warmStatus(), 'warming', 'priming slot stays untouched in pool');
  preview.cancel();
  await preview.promise;
  spawned[1].child.finish(0, null);

  // 2) Claiming mid-priming via createAntigravityLive hands over wasPriming: true -> sends Esc, waits primeAbortSettleMs, THEN presses F6!
  const writesBeforeClaim = poolChild.rawWrites.length;
  const events = [];
  const brain = createAntigravityLive({
    emit: (e) => events.push(e),
    agy: { bin: '/usr/local/bin/agy', args: [] },
    cwd: '/tmp',
    duplex: true,
    voice: 'Arlo',
    uiLang: 'pt-BR',
    pool,
    primeAbortSettleMs: 45,
    pythonBin: '/usr/bin/python3',
    spawnImpl,
    settleMs: 5,
    cmdGapMs: 5,
    stopGraceMs: 0,
    killGraceMs: 15,
  });

  await brain.start();
  assert.equal(brain.usedWarm, true, 'adopted mid-priming slot');
  assert.equal(brain.primed, false, 'mid-priming slot is marked primed: false');
  assert.equal(spawned.length, 2, 'no new process spawned when claiming mid-priming slot');

  const postClaimWrites = () => poolChild.rawWrites.slice(writesBeforeClaim);
  assert.equal(postClaimWrites()[0], '\x1b', 'immediately sends Esc to cancel in-flight priming generation');
  assert.equal(postClaimWrites().includes('\x1b[17~'), false, 'does NOT press F6 until primeAbortSettleMs elapses');

  // Trailing spinner & aborted reply arriving before primeAbortSettleMs must NEVER flip voiceActive or skip F6!
  poolChild.stdout.write('  ⠙ Generating...\r\n  Entendido.\r\n');
  assert.equal(brain.state, 'connecting', 'trailing pre-voice spinner during aborting_prime stays connecting');

  await until(() => postClaimWrites().includes('\x1b[17~'), 1000);
  const escPos = postClaimWrites().indexOf('\x1b');
  const f6Pos = postClaimWrites().indexOf('\x1b[17~');
  assert.ok(escPos >= 0 && f6Pos > escPos, 'Esc sent strictly before F6');

  // Once Live starts, the aborted "Entendido." was snapshotted into preVoiceLines -> 0 caption leak!
  poolChild.stdout.write('  ⎿  🎤 Started voice chat · 3:16AM\r\n  ● Live 00:01 · listening · f6 mute · f7 hang up\r\n');
  poolChild.stdout.write('  Entendido.\r\n');
  assert.equal(brain.state, 'listening');
  assert.equal(events.filter((e) => e.type === 'caption').length, 0, 'aborted priming text never leaks as caption');

  brain.stop({ rewarm: false });
  poolChild.finish(0, null);
  pool.dispose();
}

// ---------- 18. Pool fingerprint: ignores minor context changes, recycles on uiLang & midnight dateKey rollover ----------
{
  const { spawnImpl, spawned } = makeFakeSpawn();
  let langVal = 'en';
  let ctxVal = '';
  let nowVal = new Date('2026-12-07T23:55:00-03:00');
  const pool = createAntigravityLivePool({
    agy: { bin: '/usr/local/bin/agy', args: [] },
    cwd: '/tmp',
    duplex: true,
    voice: 'Fola',
    uiLang: () => langVal,
    contextSummary: () => ctxVal,
    now: () => nowVal,
    timeZone: 'America/Sao_Paulo',
    pythonBin: '/usr/bin/python3',
    spawnImpl,
    settleMs: 5,
    cmdGapMs: 5,
    readySettleMs: 15,
    primeSettleMs: 25,
    primeMaxMs: 2000,
    killGraceMs: 15,
  });

  pool.warm();
  const enChild = spawned[0].child;
  assert.ok(spawned[0].args.some((a) => a.includes('Today is Monday, December 7, 2026')), 'EN slot launches with -i date priming');
  enChild.stdout.write('  Understood.\r\n');
  await until(() => pool.warmStatus() === 'ready');

  // Changing contextSummary alone must NOT tear down the warm pool!
  ctxVal = 'Updated minor memory note';
  pool.sync();
  assert.equal(spawned.length, 1, 'minor contextSummary change does NOT tear down warm pool');
  assert.equal(pool.warmStatus(), 'ready');

  // Changing uiLang DOES recycle the warm pool and runs PT-BR priming!
  langVal = 'pt-BR';
  pool.sync();
  assert.equal(spawned.length, 2, 'uiLang change recycles warm pool');
  assert.ok(enChild.signals.includes('SIGTERM'), 'old EN slot cleanly torn down');
  enChild.finish(0, null);

  const ptChild = spawned[1].child;
  assert.ok(spawned[1].args.some((a) => a.includes('Hoje é segunda-feira, 7 de dezembro de 2026')), 'PT-BR slot launches with -i PT-BR date priming');
  ptChild.stdout.write('  Entendido.\r\n');
  await until(() => pool.warmStatus() === 'ready');

  // Crossing midnight (local dateKey changes 2026-12-07 -> 2026-12-08) automatically recycles the warm pool!
  nowVal = new Date('2026-12-08T00:05:00-03:00');
  pool.sync();
  assert.equal(spawned.length, 3, 'crossing midnight recycles warm pool for the new calendar day');
  assert.ok(ptChild.signals.includes('SIGTERM'), 'yesterday slot cleanly torn down');
  ptChild.finish(0, null);

  const day2Child = spawned[2].child;
  assert.ok(spawned[2].args.some((a) => a.includes('Hoje é terça-feira, 8 de dezembro de 2026')), 'post-midnight slot primes with new calendar date');
  day2Child.stdout.write('  Entendido.\r\n');
  await until(() => pool.warmStatus() === 'ready');

  pool.dispose();
  day2Child.finish(0, null);
}

// ---------- 19. sidekick.mjs one-time liveDuplexDefaultFullV1 migration & manual persistence E2E ----------
{
  const { spawn } = await import('node:child_process');
  const net = await import('node:net');
  const path = await import('node:path');
  const { fileURLToPath } = await import('node:url');

  const SIDEKICK = fileURLToPath(new URL('../sidekick.mjs', import.meta.url));
  const tmpBase = fs.mkdtempSync(path.join('/tmp', 'j-dup-mig-'));
  const dataDir = path.join(tmpBase, 'd');
  const jarvisData = path.join(dataDir, 'Jarvis', 'Data');
  const sockPath = path.join(jarvisData, 'control.sock');
  const settingsPath = path.join(jarvisData, 'settings.json');
  fs.mkdirSync(jarvisData, { recursive: true });
  // Seed legacy Wave 8/9 settings forced to Half Duplex (false) without liveDuplexDefaultFullV1.
  fs.writeFileSync(settingsPath, JSON.stringify({
    uiLang: 'pt-BR',
    voiceMode: 'classic',
    liveDuplex: false,
    liveDuplexDefaultV2: true,
    liveDuplexPickerV1: true,
    onboarded: true,
  }));

  const env = { ...process.env, HOME: tmpBase, USERPROFILE: tmpBase, JARVIS_DATA_DIR: dataDir };
  for (const k of Object.keys(env)) if (/_API_KEY$|^JARVIS_HANDS$|^JARVIS_AGENT$/.test(k)) delete env[k];

  const bootSidekick = () => {
    const child = spawn(process.execPath, [SIDEKICK], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    const out = [], waiters = [];
    let buf = '', err = '';
    child.stderr.on('data', (d) => { err += d; });
    child.stdout.on('data', (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1);
        let m; try { m = JSON.parse(line); } catch { continue; }
        out.push(m);
        for (const w of [...waiters]) if (w.pred(m)) { waiters.splice(waiters.indexOf(w), 1); w.res(m); }
      }
    });
    const send = (m) => child.stdin.write(`${JSON.stringify(m)}\n`);
    const next = (pred, what, from = out.length, ms = 15000) => {
      const seen = out.slice(from).find(pred);
      if (seen) return Promise.resolve(seen);
      return new Promise((res, rej) => {
        const t = setTimeout(() => rej(new Error(`timed out waiting for ${what}\nstderr:\n${err.slice(-2000)}`)), ms);
        waiters.push({ pred, res: (m) => { clearTimeout(t); res(m); } });
      });
    };
    const rpc = (method, params = {}, id = 1) => new Promise((res, rej) => {
      const s = net.createConnection(sockPath);
      let rbuf = '';
      const timer = setTimeout(() => { s.destroy(); rej(new Error(`rpc timeout: ${method}`)); }, 5000);
      s.setEncoding('utf8');
      s.on('error', (e) => { clearTimeout(timer); rej(e); });
      s.on('connect', () => s.write(`${JSON.stringify({ id, method, params })}\n`));
      s.on('data', (chunk) => {
        rbuf += chunk;
        const idx = rbuf.indexOf('\n');
        if (idx >= 0) {
          clearTimeout(timer);
          s.end();
          try { res(JSON.parse(rbuf.slice(0, idx))); } catch (e) { rej(e); }
        }
      });
    });
    const close = async () => {
      child.stdin.end();
      await new Promise((r) => (child.exitCode != null ? r() : child.once('exit', r)));
    };
    return { child, out, send, next, rpc, close };
  };

  try {
    // Boot 1: migrates legacy liveDuplex: true -> false + sets liveDuplexHalfDefaultV2: true!
    fs.writeFileSync(settingsPath, JSON.stringify({ ...JSON.parse(fs.readFileSync(settingsPath, 'utf8')), liveDuplex: true, liveDuplexDefaultFullV1: true }, null, 2));
    const b1 = bootSidekick();
    try {
      await b1.next((m) => m.type === 'menu', 'boot 1 startup menu', 0);
      await until(() => fs.existsSync(sockPath), 10000);
      const st1 = await b1.rpc('status', {}, 'mig-1');
      assert.equal(st1.ok, true);
      assert.equal(st1.result.liveDuplex, false, 'Boot 1 control.sock status reports migrated liveDuplex: false');

      await until(() => {
        try {
          const s = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
          return s.liveDuplex === false && s.liveDuplexHalfDefaultV2 === true;
        } catch { return false; }
      }, 5000);
      const saved1 = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
      assert.equal(saved1.liveDuplex, false, 'Boot 1 persists migrated liveDuplex: false');
      assert.equal(saved1.liveDuplexHalfDefaultV2, true, 'Boot 1 persists liveDuplexHalfDefaultV2: true');

      // panel_open & ob_hello report liveDuplex: false.
      let from = b1.out.length;
      b1.send({ type: 'panel_open' });
      const p1 = await b1.next((m) => m.type === 'panel' && m.msg?.kind === 'state', 'boot 1 panel state', from);
      assert.equal(p1.msg.state.liveDuplex, false, 'panelState exposes liveDuplex: false');

      from = b1.out.length;
      b1.send({ type: 'ob_hello' });
      const ob1 = await b1.next((m) => m.type === 'onboard' && m.msg?.kind === 'state', 'boot 1 ob state', from);
      assert.equal(ob1.msg.liveDuplex, false, 'obState exposes liveDuplex: false');

      // Manual liveduplex:on persists liveDuplex: true cleanly.
      from = b1.out.length;
      b1.send({ type: 'menu', id: 'liveduplex:on' });
      const pOn = await b1.next((m) => m.type === 'panel' && m.msg?.kind === 'state' && m.msg.state.liveDuplex === true, 'liveduplex:on panel state', from);
      assert.equal(pOn.msg.state.liveDuplex, true);
      await until(() => {
        try {
          const s = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
          return s.liveDuplex === true && s.liveDuplexHalfDefaultV2 === true;
        } catch { return false; }
      }, 5000);
      const savedOn = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
      assert.equal(savedOn.liveDuplex, true, 'liveduplex:on persists liveDuplex: true');
      assert.equal(savedOn.liveDuplexHalfDefaultV2, true, 'liveduplex:on keeps liveDuplexHalfDefaultV2: true');
    } finally {
      await b1.close();
    }

    // Boot 2: preserves user's manual liveDuplex: true choice!
    const b2 = bootSidekick();
    try {
      await b2.next((m) => m.type === 'menu', 'boot 2 startup menu', 0);
      await until(() => fs.existsSync(sockPath), 10000);
      const st2 = await b2.rpc('status', {}, 'mig-2');
      assert.equal(st2.ok, true);
      assert.equal(st2.result.liveDuplex, true, 'Boot 2 preserves manual liveDuplex: true');
      const saved2 = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
      assert.equal(saved2.liveDuplex, true, 'Boot 2 keeps liveDuplex: true on disk');

      // Manual liveduplex:off switches back to false.
      let from = b2.out.length;
      b2.send({ type: 'menu', id: 'liveduplex:off' });
      await b2.next((m) => m.type === 'menu', 'liveduplex:off menu', from);
      const st3 = await b2.rpc('status', {}, 'mig-3');
      assert.equal(st3.result.liveDuplex, false, 'liveduplex:off switches back to liveDuplex: false');
    } finally {
      await b2.close();
    }
  } finally {
    try { fs.rmSync(tmpBase, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch {}
  }
}

// ---------- 16. Regression: 1Hz Live timer tick dedup, toolBusy quiet() guard & auto-reconnect on voiceStopped ----------
{
  const events = [];
  const { spawnImpl, spawned } = makeFakeSpawn();
  const brain = createAntigravityLive({
    emit: (e) => events.push(e),
    agy: { bin: '/mock/agy', args: [] },
    duplex: false,
    uiLang: 'en',
    pythonBin: '/usr/bin/python3',
    spawnImpl,
    settleMs: 5,
    cmdGapMs: 5,
    promptTimeoutMs: 20,
    voiceFallbackMs: 200,
    connectTimeoutMs: 2000,
    stopGraceMs: 0,
    killGraceMs: 20,
    maxVoiceReconnects: 2,
  });
  await brain.start();
  const child = spawned[0].child;
  child.stdout.write('\x1b[1;1HAntigravity CLI 1.5.25\r\n? for shortcuts\r\n');
  await until(() => child.rawWrites.includes('\x1b[17~'));
  child.stdout.write('\x1b[3;1H  ⎿  🎤 Started voice chat\r\n');
  child.stdout.write('\x1b[4;1H  ● Live 00:01 · listening · f6 mute · f7 hang up\r\n');
  await until(() => brain.state === 'listening');

  // Turn 1: user speaks, agent answers, then 1 Hz Live bar clock ticks 00:05 -> 00:06!
  child.stdout.write('\x1b[5;1H  ● Live 00:05 · You: qual a capital do Brasil · f6 mute · f7 hang up\r\n');
  child.stdout.write('\x1b[6;1H  ● Live 00:05 · speaking · f6 mute · f7 hang up\r\n');
  child.stdout.write('\x1b[7;1H  A capital do Brasil é Brasília.\r\n');
  child.stdout.write('\x1b[6;1H  ● Live 00:05 · listening · f6 mute · f7 hang up\r\n');
  const captionsBeforeTick = events.filter((e) => e.type === 'caption' && e.who === 'jarvis').length;
  // Clock tick changes 00:05 -> 00:06 on the boundary row and repaints row 7: must NOT re-emit duplicate reply!
  child.stdout.write('\x1b[5;1H  ● Live 00:06 · You: qual a capital do Brasil · f6 mute · f7 hang up\r\n');
  child.stdout.write('\x1b[7;1H  A capital do Brasil é Brasília.\r\n');
  const captionsAfterTick = events.filter((e) => e.type === 'caption' && e.who === 'jarvis').length;
  assert.equal(captionsAfterTick, captionsBeforeTick, '1 Hz Live timer tick does not wipe dedup or duplicate reply');

  // Tool activity row keeps quiet() === false so idle auto-hangup never kills mid-tool!
  child.stdout.write('\x1b[8;1H  ▸ Calling jarvis_screenshot\r\n');
  assert.equal(brain.quiet(), false, 'active tool line keeps quiet() false');

  // Unexpected `Stopped voice chat` triggers automatic KEY_F6 reconnect instead of immediate dropped error!
  const f6Before = child.rawWrites.filter((w) => w === '\x1b[17~').length;
  child.stdout.write('\x1b[9;1H  ⎿  🎤 Stopped voice chat · 00:10\r\n');
  assert.equal(events.some((e) => e.type === 'error'), false, 'does not fail immediately on first unexpected voiceStopped');
  await until(() => child.rawWrites.filter((w) => w === '\x1b[17~').length > f6Before, 500);
  child.stdout.write('\x1b[10;1H  ⎿  🎤 Started voice chat\r\n');
  child.stdout.write('\x1b[11;1H  ● Live 00:01 · listening · f6 mute · f7 hang up\r\n');
  assert.equal(brain.state, 'listening', 'recovered cleanly after auto-reconnect');

  brain.stop();
  child.finish(0, null);
}

// ---------------------------------------------------------------------------
// 26. Thought leak regression (dim/italic/muted SGR + tool summaries) & Live speed priming
// ---------------------------------------------------------------------------
{
  const vt = createVtScreen(20, 120);
  vt.write(
    '\x1b[1;1H  ⎿  🎤 Started voice chat\r\n'
    + '\x1b[2;1H  ● Live 00:04 · You: redimensiona a tela do Antigravity · f6 mute · f7 hang up\r\n'
    + '\x1b[3;1H  ● Ajustarei as dimensões da janela do Antigravity agora mesmo.\r\n'
    + '\x1b[4;1H  \x1b[2;3mRequest lacks dimensions and target position for the interface scaling.\x1b[0m\r\n'
    + '\x1b[5;1H  \x1b[38;5;244mEnumerating active application windows to inspect current bounds...\x1b[0m\r\n'
    + '\x1b[6;1H  \x1b[38;5;149m●\x1b[0m Explored 1 file (jarvis_list_windows.json) \x1b[38;5;110m(ctrl+o to expand)\x1b[0m\r\n'
    + '\x1b[7;1H  ▸ Thought for 3s\r\n'
    + '\x1b[8;1H    Unstyled indented thought continuation that must stay hidden.\r\n'
    + '\x1b[10;1H  ● Live 00:05 · speaking · f6 mute · f7 hang up\r\n',
  );
  const muted = vt.rowMuted();
  assert.equal(muted[2], false, 'normal reply row is not muted');
  assert.equal(muted[3], true, 'dim+italic thought row is marked muted');
  assert.equal(muted[4], true, 'muted gray 256-color thought row is marked muted');
  const parsed = parseAgyScreen(vt.lines(), '', { cols: vt.cols, mutedRows: muted });
  assert.deepEqual(parsed.agentLines, ['Ajustarei as dimensões da janela do Antigravity agora mesmo.'], 'only real reply reaches caption — zero Thought or tool-summary leak');
  assert.doesNotMatch(parsed.agentLines.join('\n'), /Request lacks|Enumerating|Explored 1 file|ctrl\+o|Unstyled indented/i);

  // Live speed priming stays within MAX_PRIME_PROMPT_CHARS and injects pace cue when speed > 1.
  const primeFastPt = buildLivePrimingPrompt({ uiLang: 'pt-BR', speed: 1.5, contextSummary: 'MCP Jarvis: jarvis_window.' });
  assert.ok(primeFastPt.length <= 1100, `fast PT priming stays <= 1100 chars (got ${primeFastPt.length})`);
  assert.match(primeFastPt, /1\.5x/);
  const primeNormalPt = buildLivePrimingPrompt({ uiLang: 'pt-BR', speed: 1, contextSummary: 'MCP Jarvis: jarvis_window.' });
  assert.doesNotMatch(primeNormalPt, /ritmo acelerado/);

  // buildAgyLiveArgs applies native `voice.playbackSpeed`, `--model gemini-4-hydrogen-low` without conflicting `--effort`, and `--conversation` when resuming.
  const builtFast = buildAgyLiveArgs([], { duplex: false, voice: 'Neno', allowActions: true, effort: 'low', model: 'gemini-4-hydrogen-low', speed: 1.5, resumeConversationId: 'c8491450-58f3-462f-bcac-3220d002ae5f' });
  assert.ok(builtFast.args.includes('--model') && builtFast.args[builtFast.args.indexOf('--model') + 1] === 'gemini-4-hydrogen-low');
  assert.equal(builtFast.args.includes('--effort'), false, 'omits --effort when model already encodes effort suffix');
  assert.ok(builtFast.args.includes('--conversation') && builtFast.args[builtFast.args.indexOf('--conversation') + 1] === 'c8491450-58f3-462f-bcac-3220d002ae5f');
  const fastSettings = JSON.parse(builtFast.args[builtFast.args.indexOf('--settings') + 1]);
  assert.deepEqual(fastSettings, { voice: { fullDuplex: false, voice: 'Neno', playbackSpeed: 1.5 } });

  // Full PT-BR priming with compact MCP summary stays below 1100 chars with ZERO truncation (`…`).
  const fullPtPrime = buildLivePrimingPrompt({
    uiLang: 'pt-BR',
    speed: 1.75,
    contextSummary: 'MCP Jarvis: jarvis_screenshot (já traz windowText; responda direto sem read_file), jarvis_window (mover/redimensionar/lado a lado/maximizar), jarvis_act_in_app (steps:[{do,id|text}]), jarvis_open, jarvis_draw, jarvis_send_agent (operator), jarvis_route_antigravity, jarvis_self_improve(action:"start",request).',
  });
  assert.ok(fullPtPrime.length <= 1100, `full PT priming <= 1100 chars (got ${fullPtPrime.length})`);
  assert.equal(fullPtPrime.includes('…'), false, 'priming does not truncate jarvis_self_improve');
  assert.match(fullPtPrime, /jarvis_self_improve/);
}

console.log('antigravity-live tests: passed');
