import { arch, hostname, platform } from "node:os";

export function nodeOs(): "linux" | "darwin" | "windows" {
  const p = platform();
  if (p === "linux" || p === "darwin") return p;
  if (p === "win32") return "windows";
  throw new Error(`Unsupported platform: ${p} (use Linux, macOS or Windows)`);
}

export function nodeArch(): "x64" | "arm64" {
  const a = arch();
  if (a === "x64" || a === "arm64") return a;
  throw new Error(`Unsupported architecture: ${a}`);
}

/** A default node name from the hostname, cut to what the protocol accepts. */
export function defaultName(): string {
  return hostname().trim().slice(0, 64) || "node";
}
