/**
 * Structured logger.
 *
 * Everything goes to stderr. On the stdio transport, stdout is the MCP channel:
 * one stray console.log there corrupts the protocol stream and the client
 * disconnects with a parse error that looks nothing like its cause.
 */

type Level = 'debug' | 'info' | 'warn' | 'error';

const ORDER: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40 };

function threshold(): number {
  const configured = (process.env.LOG_LEVEL ?? 'info').toLowerCase() as Level;
  return ORDER[configured] ?? ORDER.info;
}

function emit(level: Level, message: string, context?: Record<string, unknown>): void {
  if (ORDER[level] < threshold()) return;
  const line = {
    severity: level.toUpperCase(),
    message,
    ...(context ? { context } : {}),
  };
  process.stderr.write(`${JSON.stringify(line)}\n`);
}

export const logger = {
  debug: (m: string, c?: Record<string, unknown>) => emit('debug', m, c),
  info: (m: string, c?: Record<string, unknown>) => emit('info', m, c),
  warn: (m: string, c?: Record<string, unknown>) => emit('warn', m, c),
  error: (m: string, c?: Record<string, unknown>) => emit('error', m, c),
};
