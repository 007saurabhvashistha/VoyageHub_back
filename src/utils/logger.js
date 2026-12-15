const LEVELS = { debug: 10, info: 20, warn: 30, error: 40, silent: 100 };

// Fields that must never reach logs (credentials, tokens, personal data).
const REDACTED_KEYS = /^(pass|password|secret|token|authorization|cookie|signature|apikey|email|phone|guests?)$|(password|secret|token|apikey|encryptionkey|email|phone|guestnames?)$/i;

function redact(value, depth = 0) {
  if (value === null || typeof value !== 'object' || depth > 4) return value;
  if (value instanceof Error) return { name: value.name, message: value.message, code: value.code, stack: value.stack };
  if (Array.isArray(value)) return value.map((item) => redact(item, depth + 1));
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, REDACTED_KEYS.test(key) ? '[redacted]' : redact(item, depth + 1)]));
}

/**
 * Minimal structured JSON logger. One line per event so log collectors can parse it;
 * sensitive-looking fields are redacted before writing.
 */
export function createLogger({ level = process.env.LOG_LEVEL ?? 'info', write = (line) => process.stdout.write(`${line}\n`) } = {}) {
  const threshold = LEVELS[level] ?? LEVELS.info;
  const emit = (eventLevel, message, fields = {}) => {
    if (LEVELS[eventLevel] < threshold) return;
    write(JSON.stringify({ time: new Date().toISOString(), level: eventLevel, message, ...redact(fields) }));
  };
  return {
    debug: (message, fields) => emit('debug', message, fields),
    info: (message, fields) => emit('info', message, fields),
    warn: (message, fields) => emit('warn', message, fields),
    error: (message, fields) => emit('error', message, fields),
  };
}

export const logger = createLogger();
