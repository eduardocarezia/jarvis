// Default Brasília timezone (America/Sao_Paulo, UTC-03:00) tests across timezone.mjs, livebrain.mjs,
// antigravity-live.mjs, and agents.mjs — proving UTC is never used by default even when process.env.TZ === 'UTC'.
// Run: npm test
import assert from 'node:assert/strict';
import {
  DEFAULT_TIME_ZONE,
  envTimeZone,
  formatClock,
  formatDateLong,
  formatShortWhen,
  formatStampNow,
  formatTime,
  formatWhen,
  localDateKey,
  localDateParts,
  resolveTimeZone,
  timeZoneLabel,
  timeZoneOffset,
} from '../timezone.mjs';
import {
  DEFAULT_TIME_ZONE as LIVE_DEFAULT_TIME_ZONE,
  buildLivePrimingPrompt,
  buildPtyEnv,
  createAntigravityLivePool,
  localDateKey as liveLocalDateKey,
} from '../antigravity-live.mjs';
import { createLiveBrain, liveGuidance } from '../livebrain.mjs';
import { agentSystem, clockOf, dayOf } from '../agents.mjs';

const prevTz = process.env.TZ;
process.env.TZ = 'UTC';

try {
  // 2026-12-08T01:30:00Z is still 2026-12-07 22:30:00 in America/Sao_Paulo (UTC-03:00).
  const lateBrt = new Date('2026-12-08T01:30:00Z');
  const noonBrt = new Date('2026-12-07T15:00:00Z');

  // ---------- 1. timezone.mjs core helpers ----------
  assert.equal(DEFAULT_TIME_ZONE, 'America/Sao_Paulo');
  assert.equal(LIVE_DEFAULT_TIME_ZONE, 'America/Sao_Paulo');
  assert.equal(resolveTimeZone(), 'America/Sao_Paulo');
  assert.equal(resolveTimeZone(''), 'America/Sao_Paulo');
  assert.equal(resolveTimeZone('   '), 'America/Sao_Paulo');
  assert.equal(resolveTimeZone('Invalid/Zone'), 'America/Sao_Paulo');
  assert.equal(resolveTimeZone('America/New_York'), 'America/New_York');

  assert.equal(envTimeZone({ TZ: 'UTC' }), 'America/Sao_Paulo', 'ignores process TZ=UTC and defaults to Brasília');
  assert.equal(envTimeZone({ JARVIS_TIME_ZONE: 'Europe/Lisbon' }), 'Europe/Lisbon');
  assert.equal(envTimeZone({ JARVIS_TIME_ZONE: 'Not/Real' }), 'America/Sao_Paulo');

  assert.equal(timeZoneOffset(lateBrt), 'UTC-03:00');
  assert.equal(timeZoneOffset(lateBrt, 'UTC'), 'UTC+00:00');
  assert.equal(timeZoneOffset(lateBrt, 'America/New_York'), 'UTC-05:00');

  assert.equal(timeZoneLabel(undefined, { isEn: true, now: lateBrt }), 'Brasília time (America/Sao_Paulo, UTC-03:00)');
  assert.equal(timeZoneLabel(undefined, { isEn: false, now: lateBrt }), 'horário de Brasília (America/Sao_Paulo, UTC-03:00)');
  assert.equal(timeZoneLabel('America/New_York', { isEn: true, now: lateBrt }), 'America/New_York (UTC-05:00)');

  assert.deepEqual(localDateParts(lateBrt), {
    year: '2026',
    month: '12',
    day: '07',
    hour: '22',
    minute: '30',
    second: '00',
  });
  assert.equal(localDateKey(lateBrt), '2026-12-07');
  assert.equal(liveLocalDateKey(lateBrt), '2026-12-07');
  assert.equal(localDateKey(lateBrt, 'UTC'), '2026-12-08');
  assert.equal(formatClock(lateBrt), '22:30');
  assert.equal(formatClock(lateBrt, 'UTC'), '01:30');

  assert.equal(formatDateLong(lateBrt, { isEn: false }), 'segunda-feira, 7 de dezembro de 2026');
  assert.equal(formatDateLong(lateBrt, { isEn: true }), 'Monday, December 7, 2026');
  assert.equal(formatDateLong(lateBrt, { isEn: true, timeZone: 'UTC' }), 'Tuesday, December 8, 2026');

  const whenStr = formatWhen(lateBrt.getTime(), { locale: 'en-US' });
  assert.match(whenStr, /Dec 7|7 Dec/, 'formatWhen stays on Dec 7 in Brasília time');
  assert.match(whenStr, /10:30\s*PM|22:30/, 'formatWhen shows 22:30 / 10:30 PM BRT, not 01:30 UTC');

  const stamp = formatStampNow(lateBrt, { locale: 'en-US' });
  assert.ok(stamp.endsWith('America/Sao_Paulo (UTC-03:00)'), `stamp ends with Brasília TZ: ${stamp}`);
  assert.match(stamp, /10:30:00\s*PM|22:30:00/);

  const timeStr = formatTime(lateBrt, { locale: 'en-US' });
  assert.match(timeStr, /10:30\s*PM|22:30/);

  // Same BRT day (Dec 7 22:30 vs Dec 7 12:00 BRT) -> time only, not weekday/date (even though lateBrt is Dec 8 in UTC).
  const shortSameDay = formatShortWhen(lateBrt.getTime(), noonBrt.getTime(), { locale: 'en-US' });
  assert.match(shortSameDay, /^(?:10:30\s*PM|22:30)$/i);

  // ---------- 2. livebrain.mjs ----------
  {
    const ptGuide = liveGuidance('pt-BR');
    assert.match(ptGuide, /Brazilian Portuguese/);
    assert.match(ptGuide, /Always report dates and times in Brasília time \(America\/Sao_Paulo, UTC-03:00\), never UTC\./);

    const enGuide = liveGuidance('en');
    assert.match(enGuide, /If you're not sure, use English\./);
    assert.match(enGuide, /Always report dates and times in Brasília time \(America\/Sao_Paulo, UTC-03:00\), never UTC\./);

    const nyGuide = liveGuidance('en', 'America/New_York');
    assert.match(nyGuide, /Always report dates and times in America\/New_York \(UTC-0[45]:00\), never UTC\./);
    assert.equal(nyGuide.includes('Brasília'), false);

    const calls = [];
    const connect = async (params) => {
      const s = {
        params,
        sendRealtimeInput() {},
        sendClientContent() {},
        sendToolResponse() {},
        close() {},
      };
      calls.push(s);
      return s;
    };
    const brain = createLiveBrain({
      connect,
      emit: () => {},
      key: 'k',
      tools: [],
      system: () => 'You are Jarvis.',
      defaultLang: 'pt-BR',
    });
    await brain.start();
    assert.match(
      calls[0].params.config.systemInstruction,
      /Brasília time \(America\/Sao_Paulo, UTC-03:00\), never UTC/,
      'createLiveBrain defaults systemInstruction timezone to Brasília even under TZ=UTC',
    );
    brain.stop();
  }

  // ---------- 3. antigravity-live.mjs ----------
  {
    const ptPrime = buildLivePrimingPrompt({ uiLang: 'pt-BR', now: lateBrt });
    assert.ok(ptPrime.length <= 1100);
    assert.equal(/[\r\n\x00-\x1f\x7f]/.test(ptPrime), false);
    assert.ok(ptPrime.includes('Hoje é segunda-feira, 7 de dezembro de 2026 (fuso America/Sao_Paulo, horário de Brasília, UTC-03:00).'));
    assert.ok(ptPrime.includes('horário de Brasília (UTC-03:00, nunca UTC)'));
    assert.ok(ptPrime.includes('relógio local em America/Sao_Paulo'));

    const enPrime = buildLivePrimingPrompt({ uiLang: 'en', now: lateBrt });
    assert.ok(enPrime.length <= 1100);
    assert.equal(/[\r\n\x00-\x1f\x7f]/.test(enPrime), false);
    assert.ok(enPrime.includes('Today is Monday, December 7, 2026 (timezone America/Sao_Paulo, Brasília time, UTC-03:00).'));
    assert.ok(enPrime.includes('Brasília time (UTC-03:00, never UTC)'));
    assert.ok(enPrime.includes('local clock in America/Sao_Paulo'));

    const ptyEnv = buildPtyEnv({ HOME: '/tmp', TZ: 'UTC' }, '/usr/local/bin/agy', 'pt-BR');
    assert.equal(ptyEnv.TZ, 'America/Sao_Paulo', 'buildPtyEnv overrides inherited TZ=UTC with America/Sao_Paulo');

    // Warm pool fingerprint includes tz and recycles cleanly when tz changes.
    const spawned = [];
    const spawnImpl = (_cmd, args, opts) => {
      const child = {
        exitCode: null,
        signalCode: null,
        killed: false,
        stdin: { destroyed: false, writableEnded: false, write() {}, end() {}, on() {} },
        stdout: { setEncoding() {}, on() {}, off() {}, removeListener() {} },
        stderr: { setEncoding() {}, on() {}, off() {}, removeListener() {} },
        on() {},
        once() {},
        off() {},
        removeListener() {},
        kill() { child.killed = true; },
      };
      spawned.push({ args, opts, child });
      return child;
    };
    let tzVal = 'America/Sao_Paulo';
    const pool = createAntigravityLivePool({
      agy: { bin: '/usr/local/bin/agy', args: [] },
      cwd: '/tmp',
      now: () => lateBrt,
      timeZone: () => tzVal,
      pythonBin: '/usr/bin/python3',
      spawnImpl,
      env: { HOME: '/tmp', TZ: 'UTC' },
    });
    pool.warm();
    assert.equal(spawned.length, 1);
    assert.equal(spawned[0].opts.env.TZ, 'America/Sao_Paulo');
    assert.ok(spawned[0].args.some((a) => a.includes('7 de dezembro de 2026') && a.includes('UTC-03:00')));
    // Changing timeZone recycles the pool slot even for the same instant.
    tzVal = 'America/New_York';
    pool.sync();
    assert.equal(spawned.length, 2, 'changing timeZone invalidates pool fingerprint');
    assert.equal(spawned[1].opts.env.TZ, 'America/New_York');
    pool.dispose();
  }

  // ---------- 4. agents.mjs ----------
  {
    assert.equal(dayOf(lateBrt), '2026-12-07');
    assert.equal(clockOf(lateBrt), '22:30');

    const stdPrompt = agentSystem('researcher', { dir: '/tmp/job', userName: 'Eduardo', now: lateBrt, native: false });
    assert.ok(stdPrompt.includes('Monday, December 7, 2026'), 'standard agentSystem formats date in Brasília time');
    assert.ok(stdPrompt.includes('Brasília time (America/Sao_Paulo, UTC-03:00)'));
    assert.ok(stdPrompt.includes('never UTC'));

    const nativePrompt = agentSystem('maker', { dir: '/tmp/job', userName: 'Eduardo', now: lateBrt, native: true });
    assert.ok(nativePrompt.includes('Monday, December 7, 2026'), 'native agentSystem formats date in Brasília time');
    assert.ok(nativePrompt.includes('Brasília time (America/Sao_Paulo, UTC-03:00)'));
    assert.ok(nativePrompt.includes('never UTC'));
  }

  // Yesterday relative prefix adapts to locale: "ontem" in pt-BR, "yday" in en-US.
  const prevDayBrt = new Date('2026-12-06T17:00:00Z'); // 14:00 BRT on Dec 6 (22h before noonBrt)
  assert.match(formatShortWhen(prevDayBrt.getTime(), noonBrt.getTime(), { locale: 'pt-BR' }), /^ontem /);
  assert.match(formatShortWhen(prevDayBrt.getTime(), noonBrt.getTime(), { locale: 'en-US' }), /^yday /);

  console.log('timezone tests: passed');
} finally {
  if (prevTz === undefined) delete process.env.TZ;
  else process.env.TZ = prevTz;
}
