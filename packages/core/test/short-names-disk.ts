/**
 * A disk as Windows may show it in WSL, over a real folder: each of `SHORT`
 * opens by a second name that the folder does not list. Run by
 * short-names.test.ts in a process of its own, since it stands in for `node:fs`.
 */
import { mock } from "bun:test";
import * as now from "node:fs";

// Copied: what is imported follows the stand-in.
const real = { ...now };
const [folder = "", type = "", lost = ""] = process.argv.slice(2);
const SHORT: Record<string, string> = {
  "ENV~1": ".env",
  "SECRET~1": "secrets",
  "NOTES~1.MD": "notes-of-mine.md",
};
const opened = (path: unknown) =>
  typeof path === "string"
    ? path
        .split("/")
        .map((name) => SHORT[name] ?? name)
        .join("/")
    : path;
const fs = { ...real };
// biome-ignore lint/suspicious/noExplicitAny: stands in for overloaded functions
const over = fs as any;
for (const name of ["readFileSync", "readlinkSync", "readdirSync", "realpathSync"] as const) {
  const was = real[name] as (...args: unknown[]) => unknown;
  over[name] = (path: unknown, ...rest: unknown[]) => was(opened(path), ...rest);
}
let asked = 0;
over.lstatSync = (path: string, options?: object) => {
  const found = real.lstatSync(opened(path) as string, options as { bigint: true });
  // A disk that gives a file another number each time it is asked.
  if (lost && found && (options as { bigint?: boolean })?.bigint) found.ino = BigInt(++asked);
  return found;
};
over.statfsSync = () => ({ type: Number(type) });
mock.module("node:fs", () => ({ ...fs, default: fs }));

const { guard } = await import("../src/sessions/guard.ts");
const { tryCanonical } = await import("../src/canonical.ts");
const said = (file: string) => {
  const is = guard({
    level: "ask",
    folder,
    cwd: folder,
    tool: "Read",
    toolInput: { file_path: `${folder}/${file}` },
  });
  return is ? (is.rule ?? is.decision) : "unasked";
};
console.log(
  JSON.stringify({
    said: Object.fromEntries(
      [".env", "ENV~1", "SECRET~1/prod.yml", "NOTES~1.MD", "draft~1.md", "a.md"].map((f) => [
        f,
        said(f),
      ]),
    ),
    real: tryCanonical(`${folder}/SECRET~1/prod.yml`)?.slice(folder.length),
  }),
);
