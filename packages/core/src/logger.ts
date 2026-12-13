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

/** What a terminal would act on, or would not show: told as its code. JSON leaves most of it as it is. */
const plain = (text: string) =>
  text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, (c) =>
    [...Array(c.length).keys()]
      .map((i) => `\\u${c.charCodeAt(i).toString(16).padStart(4, "0")}`)
      .join(""),
  );

/**
 * One line per event on stderr, for the user service's journal. `min` may be
 * asked for at each line, for a node whose log turns closer while it runs.
 */
export function streamLogger(
  write: (line: string) => void = (line) => process.stderr.write(`${line}\n`),
  min: Level | (() => Level) = "info",
): Logger {
  const log = (level: Level) => (message: string, fields?: LogFields) => {
    if (LEVELS.indexOf(level) < LEVELS.indexOf(typeof min === "function" ? min() : min)) return;
    const extra = fields
      ? Object.entries(fields)
          .filter(([, v]) => v !== undefined)
          .map(([k, v]) => ` ${k}=${JSON.stringify(v)}`)
          .join("")
      : "";
    write(`${new Date().toISOString()} ${level} ${plain(`${message}${extra}`)}`);
  };
  return { debug: log("debug"), info: log("info"), warn: log("warn"), error: log("error") };
}
