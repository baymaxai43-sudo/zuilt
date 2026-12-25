/**
 * @zuilt/logger — structured JSON logger with secret redaction.
 *
 * One JSON object per line: { time, level, msg, service, ...bindings, ...fields }.
 * All fields and the message pass through `redact` before they are written.
 * Zero runtime dependencies so it is safe in the Next.js server, the worker and scripts.
 */
import { redact, redactString } from './redact';

export { redact, redactString, isSensitiveKey, REDACTED } from './redact';

export const LOG_LEVELS = ['trace', 'debug', 'info', 'warn', 'error', 'fatal', 'silent'] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];

const LEVEL_VALUES: Record<LogLevel, number> = {
  trace: 10,
  debug: 20,
  info: 30,
  warn: 40,
  error: 50,
  fatal: 60,
  silent: Infinity,
};

export type LogFields = Record<string, unknown>;

export type LogSink = (line: string, level: Exclude<LogLevel, 'silent'>) => void;

export interface LoggerOptions {
  level?: LogLevel;
  /** Static fields added to every line, e.g. { service: 'web' }. */
  bindings?: LogFields;
  /** Where lines are written. Defaults to stdout (stderr for error/fatal). */
  sink?: LogSink;
  /** Clock override for tests. */
  now?: () => Date;
}

export interface Logger {
  readonly level: LogLevel;
  trace(msg: string, fields?: LogFields): void;
  debug(msg: string, fields?: LogFields): void;
  info(msg: string, fields?: LogFields): void;
  warn(msg: string, fields?: LogFields): void;
  error(msg: string, fields?: LogFields): void;
  fatal(msg: string, fields?: LogFields): void;
  child(bindings: LogFields): Logger;
  isLevelEnabled(level: LogLevel): boolean;
}

export function isLogLevel(value: unknown): value is LogLevel {
  return typeof value === 'string' && (LOG_LEVELS as readonly string[]).includes(value);
}

const defaultSink: LogSink = (line, level) => {
  if (level === 'error' || level === 'fatal') process.stderr.write(`${line}\n`);
  else process.stdout.write(`${line}\n`);
};

export function createLogger(options: LoggerOptions = {}): Logger {
  const level: LogLevel = options.level ?? 'info';
  const bindings = options.bindings ?? {};
  const sink = options.sink ?? defaultSink;
  const now = options.now ?? (() => new Date());
  const threshold = LEVEL_VALUES[level];

  const write = (lvl: Exclude<LogLevel, 'silent'>, msg: string, fields?: LogFields) => {
    if (LEVEL_VALUES[lvl] < threshold) return;
    const merged = redact({ ...bindings, ...(fields ?? {}) }) as LogFields;
    // `err` is the conventional key for errors; also accept `error`.
    const record = {
      time: now().toISOString(),
      level: lvl,
      msg: redactString(msg),
      ...merged,
    };
    let line: string;
    try {
      line = JSON.stringify(record);
    } catch {
      line = JSON.stringify({
        time: record.time,
        level: lvl,
        msg: record.msg,
        logError: 'unserializable fields',
      });
    }
    sink(line, lvl);
  };

  return {
    level,
    trace: (msg, fields) => write('trace', msg, fields),
    debug: (msg, fields) => write('debug', msg, fields),
    info: (msg, fields) => write('info', msg, fields),
    warn: (msg, fields) => write('warn', msg, fields),
    error: (msg, fields) => write('error', msg, fields),
    fatal: (msg, fields) => write('fatal', msg, fields),
    child: (childBindings) =>
      createLogger({ level, sink, now, bindings: { ...bindings, ...childBindings } }),
    isLevelEnabled: (lvl) => LEVEL_VALUES[lvl] >= threshold && lvl !== 'silent',
  };
}
