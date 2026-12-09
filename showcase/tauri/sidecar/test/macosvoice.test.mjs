// Unit + live macOS tests for macosvoice.mjs: voice list parsing & PT-BR ranking, default voice selection,
// RIFF/WAVE chunk scanning (skipping JUNK/FLLR padding chunks), cue stripping, sequential sentence synthesis,
// temp file cleanup, abort killing active `say`, and real `/usr/bin/say` synthesis on macOS. Run: npm test
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DEFAULT_CHUNK_BYTES,
  ELOQUENCE_VOICES,
  FALLBACK_VOICES,
  MACOS_RATE,
  MacosVoice,
  SAY_BIN,
  defaultMacosVoice,
  isEloquenceVoice,
  listMacosVoices,
  parseMacosVoices,
  parseWavPcm,
  plainMacosText,
  trimPcmSilence,
} from '../macosvoice.mjs';

// Helper: builds a valid RIFF/WAVE buffer with arbitrary extra chunks (JUNK, FLLR) before `data`.
function buildWav({ rate = 24000, channels = 1, bitsPerSample = 16, audioFormat = 1, pcm = Buffer.from([0x10, 0x20, 0x30, 0x40]), extraChunks = [] } = {}) {
  const chunk = (id, body) => {
    const hdr = Buffer.alloc(8);
    hdr.write(id, 0, 4, 'ascii');
    hdr.writeUInt32LE(body.length, 4);
    const pad = body.length & 1 ? Buffer.from([0]) : Buffer.alloc(0);
    return Buffer.concat([hdr, body, pad]);
  };
  const blockAlign = channels * (bitsPerSample / 8);
  const fmt = Buffer.alloc(16);
  fmt.writeUInt16LE(audioFormat, 0);
  fmt.writeUInt16LE(channels, 2);
  fmt.writeUInt32LE(rate, 4);
  fmt.writeUInt32LE(rate * blockAlign, 8);
  fmt.writeUInt16LE(blockAlign, 12);
  fmt.writeUInt16LE(bitsPerSample, 14);

  const body = Buffer.concat([
    Buffer.from('WAVE', 'ascii'),
    ...extraChunks.map(([id, data]) => chunk(id, data)),
    chunk('fmt ', fmt),
    chunk('FLLR', Buffer.alloc(4008, 0xaa)), // matches macOS `say` FLLR padding
    chunk('data', pcm),
  ]);
  const riff = Buffer.alloc(8);
  riff.write('RIFF', 0, 4, 'ascii');
  riff.writeUInt32LE(body.length, 4);
  return Buffer.concat([riff, body]);
}

// ---------- 1. parseMacosVoices, Eloquence filtering & ranking ----------
{
  assert.equal(DEFAULT_CHUNK_BYTES, 96000, 'default chunk is 2.0 s @ 24 kHz 16-bit mono');
  assert.equal(((DEFAULT_CHUNK_BYTES / 2) * 44100) % 24000, 0, 'default chunk resamples cleanly to 44.1 kHz without fractional sample drift');
  assert.ok(ELOQUENCE_VOICES.has('shelley') && ELOQUENCE_VOICES.has('eddy') && ELOQUENCE_VOICES.has('rocko'));
  assert.equal(isEloquenceVoice('Shelley (Português (Brasil))'), true);
  assert.equal(isEloquenceVoice('Eddy (Portuguese (Brazil))'), true);
  assert.equal(isEloquenceVoice('Luciana'), false);
  assert.equal(isEloquenceVoice('Luciana (Aprimorada)'), false);

  const sample = [
    'Albert              en_US    # Hello! My name is Albert.',
    'Bad News            en_US    # Hello! My name is Bad News.',
    'Bells               en_US    # Hello! My name is Bells.',
    'Daniel              en_GB    # Hello! My name is Daniel.',
    'Eddy (Inglês (EUA)) en_US    # Hello! My name is Eddy.',
    'Eddy (Português (Brasil)) pt_BR    # Olá, meu nome é Eddy.',
    'Flo (Português (Brasil)) pt_BR    # Olá, meu nome é Flo.',
    'Grandma (Português (Brasil)) pt_BR    # Olá, meu nome é Grandma.',
    'Joana               pt_PT    # Olá! Chamo-me Joana.',
    'Luciana             pt_BR    # Olá, meu nome é Luciana.',
    'Reed (Português (Brasil)) pt_BR    # Olá, meu nome é Reed.',
    'Rocko (Português (Brasil)) pt_BR   # Olá, meu nome é Rocko.',
    'Samantha            en_US    # Hello! My name is Samantha.',
    'Sandy (Português (Brasil)) pt_BR    # Olá, meu nome é Sandy.',
    'Shelley (Português (Brasil)) pt_BR    # Olá, meu nome é Shelley.',
    'Zarvox              en_US    # Hello! My name is Zarvox.',
  ].join('\n');

  const voices = parseMacosVoices(sample);
  assert.deepEqual(voices.map((v) => v.id), [
    'Luciana',
    'Joana',
    'Samantha',
    'Daniel',
  ], 'natural PT-BR/PT-PT/EN voices ranked first and robotic Eloquence + novelty voices filtered out');
  assert.equal(voices[0].name, 'Luciana (pt-BR)');
  assert.ok(!voices.some((v) => isEloquenceVoice(v.id)), 'Eloquence voices omitted when natural voices exist');
  assert.ok(!voices.some((v) => ['Bells', 'Zarvox', 'Bad News', 'Albert'].includes(v.id)), 'novelty voices filtered out');

  // Enhanced / Premium PT-BR voices rank above compact Luciana.
  const enhancedSample = [
    'Luciana             pt_BR    # Olá',
    'Luciana (Aprimorada) pt_BR   # Olá',
    'Shelley (Português (Brasil)) pt_BR # Olá',
    'Samantha            en_US    # Hello',
  ].join('\n');
  assert.deepEqual(parseMacosVoices(enhancedSample).map((v) => v.id), [
    'Luciana (Aprimorada)',
    'Luciana',
    'Samantha',
  ]);

  // Fallback: if ONLY Eloquence voices exist on a minimal system, still returns them rather than an empty list.
  const eloquenceOnly = [
    'Shelley (Português (Brasil)) pt_BR # Olá',
    'Eddy (Português (Brasil)) pt_BR    # Olá',
  ].join('\n');
  const eqVoices = parseMacosVoices(eloquenceOnly);
  assert.equal(eqVoices.length, 2, 'falls back to Eloquence only when no natural voices exist');
  assert.equal(eqVoices[0].name, 'Eddy (Português (Brasil))', 'does not duplicate locale when already in parentheses');
}

// ---------- 2. listMacosVoices & defaultMacosVoice ----------
{
  assert.deepEqual(listMacosVoices({ platform: 'linux' }), [], 'non-macOS returns empty');
  assert.deepEqual(listMacosVoices({ platform: 'win32' }), [], 'Windows returns empty');
  const fb = listMacosVoices({ platform: 'darwin', execSyncImpl: () => { throw new Error('boom'); } });
  assert.deepEqual(fb, FALLBACK_VOICES, 'falls back to static list if say -v ? fails on macOS');

  const voices = parseMacosVoices('Daniel en_GB # Hi\nSamantha en_US # Hi\nLuciana pt_BR # Olá\nEddy (Português (Brasil)) pt_BR # Olá\n');
  assert.equal(defaultMacosVoice('pt-BR', voices), 'Luciana');
  assert.equal(defaultMacosVoice('en', voices), 'Samantha');
  assert.equal(defaultMacosVoice('pt-BR', [{ id: 'Eddy (Português (Brasil))', locale: 'pt_BR' }, { id: 'Samantha', locale: 'en_US' }]), 'Eddy (Português (Brasil))');
  assert.equal(defaultMacosVoice('en', [{ id: 'Luciana', locale: 'pt_BR' }, { id: 'Daniel', locale: 'en_GB' }]), 'Daniel');
}

// ---------- 3. plainMacosText ----------
{
  assert.equal(plainMacosText('[warm] Olá, **Eduardo**! [chuckling] Tudo `certo`?'), 'Olá, Eduardo! Tudo certo?');
  assert.equal(plainMacosText('[sighing]   '), '');
}

// ---------- 4. parseWavPcm & trimPcmSilence ----------
{
  const payload = Buffer.from(new Int16Array([1000, -1000, 2000, -2000, 3000, -3000]).buffer);
  const wav = buildWav({ rate: 24000, pcm: payload, extraChunks: [['JUNK', Buffer.alloc(28, 0x55)], ['ODD1', Buffer.from([1, 2, 3])]] });
  const parsed = parseWavPcm(wav);
  assert.equal(parsed.rate, 24000);
  assert.equal(parsed.channels, 1);
  assert.equal(parsed.bitsPerSample, 16);
  assert.deepEqual(parsed.pcm, payload, 'skips JUNK, odd-sized chunk, and 4008-byte FLLR chunk to extract exact PCM data');

  // Stereo WAV is downmixed to clean 16-bit mono PCM.
  const stereoPayload = Buffer.from(new Int16Array([1000, 3000, -2000, -4000]).buffer);
  const stereoParsed = parseWavPcm(buildWav({ rate: 24000, channels: 2, pcm: stereoPayload }));
  assert.equal(stereoParsed.channels, 1);
  assert.deepEqual([...new Int16Array(stereoParsed.pcm.buffer, stereoParsed.pcm.byteOffset, stereoParsed.pcm.byteLength / 2)], [2000, -3000]);

  assert.throws(() => parseWavPcm(buildWav({ audioFormat: 3 })), /Unsupported WAVE format/);
  assert.throws(() => parseWavPcm(buildWav({ bitsPerSample: 24 })), /Unsupported WAVE format/);
  assert.throws(() => parseWavPcm(Buffer.from('NOT_A_WAV')), /Invalid WAVE/);
  assert.throws(() => parseWavPcm(Buffer.from('RIFF\x04\x00\x00\x00WAVE')), /no data chunk/);

  const padded = Buffer.from(new Int16Array([...Array(2000).fill(0), 5000, -5000, ...Array(2000).fill(0)]).buffer);
  const trimmed = trimPcmSilence(padded, 1000); // 30 samples kept each side
  assert.equal(trimmed.length / 2, 30 + 2 + 30);
}

// ---------- 5. MacosVoice mocked sequential synthesis, cleanup & abort ----------
{
  const calls = [];
  const samplePcm = Buffer.from(new Int16Array([4000, -4000, 5000, -5000]).buffer);
  const fakeExec = (bin, args, opts, cb) => {
    const outIdx = args.indexOf('-o');
    const outPath = args[outIdx + 1];
    calls.push({ bin, args, outPath });
    const child = new EventEmitter();
    child.killed = null;
    child.kill = (sig) => { child.killed = sig; };
    fs.writeFileSync(outPath, buildWav({ rate: 24000, pcm: samplePcm }));
    setTimeout(() => cb(null), 5);
    return child;
  };

  const chunks = [];
  let ended = false;
  const errors = [];
  await new Promise((resolve) => {
    const v = new MacosVoice({
      voice: 'Luciana',
      execFileImpl: fakeExec,
      chunkBytes: 4,
      trim: false,
      onAudio: (pcm, rate) => chunks.push({ pcm: Buffer.from(pcm), rate }),
      onEnd: () => { ended = true; resolve(); },
      onError: (e) => { errors.push(e); resolve(); },
    }).open();
    v.say('[warm] Primeira frase.');
    v.say('[excited]   '); // cue-only ignored
    v.say('Segunda frase.');
    v.end();
  });

  assert.equal(ended, true);
  assert.deepEqual(errors, []);
  assert.equal(calls.length, 2, 'two real sentences synthesized sequentially');
  assert.equal(calls[0].bin, SAY_BIN);
  assert.deepEqual(calls[0].args.slice(0, 4), ['-v', 'Luciana', '--file-format=WAVE', `--data-format=LEI16@${MACOS_RATE}`]);
  assert.equal(calls[0].args.at(-2), '--');
  assert.equal(calls[0].args.at(-1), 'Primeira frase.');
  assert.equal(calls[1].args.at(-1), 'Segunda frase.');
  assert.equal(chunks.length, 4, '8-byte PCM split into two 4-byte chunks per sentence');
  assert.ok(chunks.every((c) => c.rate === 24000));
  assert.deepEqual(Buffer.concat(chunks.slice(0, 2).map((c) => c.pcm)), samplePcm);
  assert.equal(fs.existsSync(calls[0].outPath), false, 'temp wav 1 deleted');
  assert.equal(fs.existsSync(calls[1].outPath), false, 'temp wav 2 deleted');

  // Passing a robotic Eloquence voice automatically falls back to natural default voice (Luciana).
  const autoVoice = new MacosVoice({ voice: 'Shelley (Português (Brasil))', execFileImpl: fakeExec });
  assert.equal(autoVoice.voice, 'Luciana', 'MacosVoice upgrades robotic Shelley to natural Luciana');
  assert.equal(autoVoice.chunkBytes, DEFAULT_CHUNK_BYTES, 'MacosVoice defaults to 44.1kHz-aligned 96000-byte chunks');
}

// Abort kills active say child, deletes temp wav, and emits no late audio/error/end.
{
  let capturedChild = null;
  let capturedCb = null;
  let capturedPath = null;
  const slowExec = (bin, args, opts, cb) => {
    capturedPath = args[args.indexOf('-o') + 1];
    fs.writeFileSync(capturedPath, 'partial');
    capturedCb = cb;
    capturedChild = { killed: [], kill(sig) { this.killed.push(sig); } };
    return capturedChild;
  };
  let lateEvents = 0;
  const v = new MacosVoice({
    voice: 'Luciana',
    execFileImpl: slowExec,
    onAudio: () => { lateEvents++; },
    onEnd: () => { lateEvents++; },
    onError: () => { lateEvents++; },
  }).open();
  v.say('Frase longa.');
  v.say('Segunda frase nunca inicia.');
  v.abort();
  assert.deepEqual(capturedChild.killed, ['SIGTERM'], 'abort sends SIGTERM to active say child');
  assert.equal(fs.existsSync(capturedPath), false, 'temp wav cleaned up on abort');
  capturedCb(new Error('killed'));
  assert.equal(lateEvents, 0, 'no callbacks fired after abort');
}

// ---------- 6. Live macOS `/usr/bin/say` smoke test (on macOS only) ----------
if (process.platform === 'darwin' && fs.existsSync(SAY_BIN)) {
  const voices = listMacosVoices();
  assert.ok(voices.length > 0, 'real macOS lists installed voices');
  const voice = defaultMacosVoice('pt-BR', voices);
  const beforeTmp = new Set(fs.readdirSync(os.tmpdir()).filter((f) => f.startsWith('jarvis-say-')));

  const got = [];
  let gotRate = 0;
  let err = null;
  await new Promise((resolve) => {
    const v = new MacosVoice({
      voice,
      onAudio: (pcm, rate) => { got.push(Buffer.from(pcm)); gotRate = rate; },
      onEnd: () => resolve(),
      onError: (e) => { err = e; resolve(); },
    }).open();
    v.say('[warm] Tudo pronto no Antigravity local.');
    v.end();
  });

  assert.equal(err, null, `real macOS say succeeded: ${err?.message}`);
  const totalBytes = Buffer.concat(got).byteLength;
  assert.equal(gotRate, 24000, 'real output is 24 kHz');
  assert.ok(totalBytes > 4000, `real PCM audio received (${totalBytes} bytes)`);
  assert.equal(totalBytes % 2, 0, 'whole 16-bit PCM samples');

  const afterTmp = fs.readdirSync(os.tmpdir()).filter((f) => f.startsWith('jarvis-say-') && !beforeTmp.has(f));
  assert.deepEqual(afterTmp, [], 'no leftover jarvis-say-*.wav temp files');
}

console.log('macosvoice tests: passed');
