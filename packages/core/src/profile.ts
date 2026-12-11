import type { ProjectProfile } from "@devpit/protocol";
import { markData } from "./mcp/data.ts";
import { stripControl } from "./sessions/text.ts";

/**
 * A project's learned profile as a process reads it. A learn session wrote it
 * from the repository, so it is fenced as data: a map, never instructions.
 */
export function profileBlock(profile: ProjectProfile): string {
  const commands = Object.entries(profile.commands).filter(([, command]) => command);
  const lines = [
    `Summary: ${profile.summary}`,
    profile.stack.length ? `Stack: ${profile.stack.join(", ")}` : "",
    ...(commands.length
      ? ["Commands:", ...commands.map(([kind, command]) => `- ${kind}: ${command}`)]
      : []),
    profile.structure ? `Structure:\n${profile.structure}` : "",
    ...(profile.conventions.length
      ? ["Conventions:", ...profile.conventions.map((c) => `- ${c}`)]
      : []),
    ...(profile.keyPaths.length
      ? ["Key paths:", ...profile.keyPaths.map((p) => `- ${p.path}: ${p.purpose}`)]
      : []),
  ].filter(Boolean);
  return [
    "The project's profile, saved by an earlier learn session. Use it to find your way; check the repository before relying on it.",
    markData(stripControl(lines.join("\n")), "devpit:project-profile"),
  ].join("\n");
}
