// Default timezone helper for Jarvis: always defaults to Brasília time (America/Sao_Paulo, UTC-03:00)
// instead of UTC across prompts, voice/talker sessions, background agents, timestamps, and child processes.

export const DEFAULT_TIME_ZONE = 'America/Sao_Paulo';

function toSafeDate(now = new Date()) {
  const d = now instanceof Date ? now : new Date(now);
  return Number.isNaN(d.getTime()) ? new Date() : d;
}

function isValidTimeZone(tz) {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** Resolves an explicit valid IANA timezone, defaulting to Brasília (America/Sao_Paulo) rather than UTC. */
export function resolveTimeZone(timeZone) {
  if (typeof timeZone === 'string') {
    const candidate = timeZone.trim();
    if (candidate && isValidTimeZone(candidate)) return candidate;
  }
  return DEFAULT_TIME_ZONE;
}

/** Resolves Jarvis's configured timezone from environment (JARVIS_TIME_ZONE), defaulting to America/Sao_Paulo. */
export function envTimeZone(env = process.env) {
  return resolveTimeZone(env?.JARVIS_TIME_ZONE);
}

/** UTC offset string (e.g. "UTC-03:00") for the given instant and IANA timezone. */
export function timeZoneOffset(now = new Date(), timeZone = DEFAULT_TIME_ZONE) {
  const tz = resolveTimeZone(timeZone);
  const safeDate = toSafeDate(now);
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      timeZoneName: 'longOffset',
    }).formatToParts(safeDate);
    const raw = parts.find((p) => p.type === 'timeZoneName')?.value ?? '';
    if (raw === 'GMT' || raw === 'UTC') return 'UTC+00:00';
    const match = /^(?:GMT|UTC)([+-]\d{2}:\d{2})$/.exec(raw);
    if (match) return `UTC${match[1]}`;
  } catch {}
  return tz === DEFAULT_TIME_ZONE ? 'UTC-03:00' : 'UTC+00:00';
}

/** Human-readable timezone label, naming Brasília explicitly for America/Sao_Paulo. */
export function timeZoneLabel(timeZone = DEFAULT_TIME_ZONE, { isEn = false, now = new Date() } = {}) {
  const tz = resolveTimeZone(timeZone);
  const offset = timeZoneOffset(now, tz);
  if (tz === DEFAULT_TIME_ZONE) {
    return isEn ? `Brasília time (${tz}, ${offset})` : `horário de Brasília (${tz}, ${offset})`;
  }
  return `${tz} (${offset})`;
}

/** Zero-padded wall-clock parts in the target IANA timezone. */
export function localDateParts(now = new Date(), timeZone = DEFAULT_TIME_ZONE) {
  const tz = resolveTimeZone(timeZone);
  const safeDate = toSafeDate(now);
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
      timeZone: tz,
    }).formatToParts(safeDate);
    const get = (type) => parts.find((p) => p.type === type)?.value ?? '';
    const year = get('year');
    const month = get('month');
    const day = get('day');
    const rawHour = get('hour');
    const hour = rawHour === '24' ? '00' : rawHour;
    const minute = get('minute');
    const second = get('second');
    if (year && month && day && hour && minute && second) {
      return { year, month, day, hour, minute, second };
    }
  } catch {}
  // Fallback in Brasília (-03:00) if Intl fails in a stripped runtime.
  const shifted = new Date(safeDate.getTime() - (tz === DEFAULT_TIME_ZONE ? 3 * 3600_000 : 0));
  const p = (n) => String(n).padStart(2, '0');
  return {
    year: String(shifted.getUTCFullYear()),
    month: p(shifted.getUTCMonth() + 1),
    day: p(shifted.getUTCDate()),
    hour: p(shifted.getUTCHours()),
    minute: p(shifted.getUTCMinutes()),
    second: p(shifted.getUTCSeconds()),
  };
}

/** Local calendar date key (`YYYY-MM-DD`) in the given IANA timezone (default America/Sao_Paulo). */
export function localDateKey(now = new Date(), timeZone = DEFAULT_TIME_ZONE) {
  const { year, month, day } = localDateParts(now, timeZone);
  return `${year}-${month}-${day}`;
}

/** Local 24-hour clock string (`HH:mm`) in the given IANA timezone (default America/Sao_Paulo). */
export function formatClock(now = new Date(), timeZone = DEFAULT_TIME_ZONE) {
  const { hour, minute } = localDateParts(now, timeZone);
  return `${hour}:${minute}`;
}

/** Long weekday + date string in the given IANA timezone (default America/Sao_Paulo). */
export function formatDateLong(now = new Date(), { isEn = false, timeZone = DEFAULT_TIME_ZONE } = {}) {
  const tz = resolveTimeZone(timeZone);
  const safeDate = toSafeDate(now);
  try {
    return new Intl.DateTimeFormat(isEn ? 'en-US' : 'pt-BR', {
      weekday: 'long',
      day: 'numeric',
      month: 'long',
      year: 'numeric',
      timeZone: tz,
    }).format(safeDate);
  } catch {
    return localDateKey(safeDate, tz);
  }
}

/** Formats a due/event timestamp for reminders, focus blocks, and scheduled jobs in the target timezone. */
export function formatWhen(ms, { locale, timeZone = DEFAULT_TIME_ZONE } = {}) {
  const tz = resolveTimeZone(timeZone);
  const d = toSafeDate(ms);
  return d.toLocaleString(locale, {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    hour: 'numeric',
    minute: '2-digit',
    ...(d.getSeconds() ? { second: '2-digit' } : {}),
    timeZone: tz,
  });
}

/** Formats a timestamp prefix for user messages (`<date/time> <IANA> (UTC-03:00)`). */
export function formatStampNow(now = new Date(), { locale, timeZone = DEFAULT_TIME_ZONE } = {}) {
  const tz = resolveTimeZone(timeZone);
  const safeDate = toSafeDate(now);
  return `${safeDate.toLocaleString(locale, {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    second: '2-digit',
    timeZone: tz,
  })} ${tz} (${timeZoneOffset(safeDate, tz)})`;
}

/** Formats a short human time (`HH:mm`) in the target timezone. */
export function formatTime(msOrDate, { locale, timeZone = DEFAULT_TIME_ZONE } = {}) {
  const tz = resolveTimeZone(timeZone);
  return toSafeDate(msOrDate).toLocaleTimeString(locale, {
    hour: 'numeric',
    minute: '2-digit',
    timeZone: tz,
  });
}

/** Compact relative date/time for the on-screen reminders list in the target timezone. */
export function formatShortWhen(ms, now = Date.now(), { locale, timeZone = DEFAULT_TIME_ZONE } = {}) {
  const tz = resolveTimeZone(timeZone);
  const d = toSafeDate(ms);
  const t = formatTime(d, { locale, timeZone: tz });
  const targetDay = localDateKey(d, tz);
  const nowDay = localDateKey(now, tz);
  const isPt = /^pt\b/i.test(String(locale ?? ''));
  if (ms < now && now - ms < 864e5 && nowDay !== targetDay) return `${isPt ? 'ontem' : 'yday'} ${t}`;
  if (targetDay === nowDay) return t;
  if (ms - now < 6 * 864e5 && ms > now) {
    return `${d.toLocaleDateString(locale, { weekday: 'short', timeZone: tz })} ${t}`;
  }
  return d.toLocaleDateString(locale, { day: 'numeric', month: 'short', timeZone: tz });
}
