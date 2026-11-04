// Per-employee usage limits for the hosted backend (in memory: one server instance; see the IT handoff
// for running several instances). Each limiter counts requests per minute and per day (UTC).
export function createLimiter({ perMinute, perDay, label }) {
  const minute = new Map(); // key -> timestamps within the last 60 s
  const day = new Map();    // key -> { day, count }

  return function check(key, now = Date.now()) {
    const recent = (minute.get(key) ?? []).filter((t) => now - t < 60_000);
    const today = new Date(now).toISOString().slice(0, 10);
    const daily = day.get(key)?.day === today ? day.get(key) : { day: today, count: 0 };
    if (perMinute && recent.length >= perMinute) {
      const retryAfterSec = Math.ceil((60_000 - (now - recent[0])) / 1000);
      return { ok: false, retryAfterSec, message: `You've reached the limit of ${perMinute} ${label} per minute. Try again in about ${retryAfterSec}s.` };
    }
    if (perDay && daily.count >= perDay) {
      const retryAfterSec = Math.ceil((Date.parse(`${today}T00:00:00Z`) + 86_400_000 - now) / 1000);
      return { ok: false, retryAfterSec, message: `You've reached today's limit of ${perDay} ${label}. It resets at midnight UTC.` };
    }
    recent.push(now);
    minute.set(key, recent);
    daily.count++;
    day.set(key, daily);
    return { ok: true };
  };
}

export function loadLimits(env = process.env) {
  const n = (name, fallback) => (env[name] === undefined ? fallback : Number(env[name]));
  return {
    ai: createLimiter({ perMinute: n('LIMIT_AI_PER_MINUTE', 6), perDay: n('LIMIT_AI_PER_DAY', 400), label: 'AI note batches' }),
    exports: createLimiter({ perMinute: n('LIMIT_EXPORTS_PER_MINUTE', 5), perDay: n('LIMIT_EXPORTS_PER_DAY', 100), label: 'exports' }),
  };
}
