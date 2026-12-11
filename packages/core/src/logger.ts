export type LogFields = Record<string, string | number | boolean | undefined>;

/** Where the node writes what happens. Callers never pass tokens or secrets in fields. */
export type Logger = {
  debug(message: string, fields?: LogFields): void;
  info(message: string, fields?: LogFields): void;
  warn(message: string, fields?: LogFields): void;
  error(message: string, fields?: LogFields): void;
};

export const silentLogger: Logger = {
  debug() {},
  info() {},
  warn() {},
  error() {},
};

const LEVELS = ["debug", "info", "warn", "error"] as const;
type Level = (typeof LEVELS)[number];

/** One line per event on stderr, for the user service's journal. */
export function streamLogger(
  write: (line: string) => void = (line) => process.stderr.write(`${line}\n`),
  min: Level = "info",
): Logger {
  const at = LEVELS.indexOf(min);
  const log = (level: Level) => (message: string, fields?: LogFields) => {
    if (LEVELS.indexOf(level) < at) return;
    const extra = fields
      ? Object.entries(fields)
          .filter(([, v]) => v !== undefined)
          .map(([k, v]) => ` ${k}=${JSON.stringify(v)}`)
          .join("")
      : "";
    write(`${new Date().toISOString()} ${level} ${message}${extra}`);
  };
  return { debug: log("debug"), info: log("info"), warn: log("warn"), error: log("error") };
}
