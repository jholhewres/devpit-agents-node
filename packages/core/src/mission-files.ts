import { constants } from "node:fs";
import { lstat, open, readlink } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { type NanobotAgent, nanobotMission } from "@devpit/protocol";
import { type AllowList, tryCanonical } from "./allowlist.ts";
import { maskTold } from "./mask.ts";
import { markData } from "./mcp/data.ts";
import { RunRefused } from "./run-tools.ts";
import { inScope, OUTSIDE_SCOPE } from "./scope.ts";
import { secretName } from "./sessions/secret-names.ts";

const FILE_BYTES = 16 * 1024;
const TOTAL_CHARS = 24_000;

function refuse(): never {
  throw new RunRefused("not_allowed", "The selected mission documents cannot be read.");
}

/** Check the open file before reading it. A link inside the project is refused too. */
async function document(path: string): Promise<string> {
  if (tryCanonical(path) !== path) refuse();
  const expected = await lstat(path);
  if (!expected.isFile() || expected.nlink !== 1) refuse();
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (
      !info.isFile() ||
      info.nlink !== 1 ||
      info.dev !== expected.dev ||
      info.ino !== expected.ino ||
      info.size < 1 ||
      info.size > FILE_BYTES ||
      tryCanonical(path) !== path
    )
      refuse();
    // O_NOFOLLOW alone covers only the last component. Check the actual opened path on Linux.
    if (process.platform === "linux" && (await readlink(`/proc/self/fd/${file.fd}`)) !== path)
      refuse();
    const bytes = Buffer.alloc(info.size + 1);
    const { bytesRead } = await file.read(bytes);
    if (bytesRead !== info.size) refuse();
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, bytesRead));
    if (!text.trim() || /(?![\t\r\n])\p{Cc}/u.test(text) || maskTold(text, "whole") === undefined)
      refuse();
    return text;
  } finally {
    await file.close();
  }
}

/** Read only the selected project documents, never a skill's other files or references. */
export async function missionFiles(
  mission: NonNullable<NanobotAgent["mission"]>,
  scope: NanobotAgent["scope"],
  allowList?: Pick<AllowList, "check">,
): Promise<string> {
  // The protocol limits both the count and the relative names, including the two skill paths.
  const files = nanobotMission.shape.files.safeParse(mission.files);
  if (!files.success) refuse();
  if (!files.data.length) return "";
  const { project, projectId } = mission;
  if (!project || !projectId || project.id !== projectId || !allowList) refuse();
  const { folder } = project;
  if (
    !folder ||
    !isAbsolute(folder) ||
    folder === "/" ||
    folder === homedir() ||
    folder.includes("/.")
  )
    refuse();
  const allowed = allowList.check(folder);
  if (!allowed.ok || allowed.path !== folder || secretName(folder)) refuse();
  if (!inScope(scope, folder))
    throw new RunRefused(OUTSIDE_SCOPE, "The mission project is outside this agent's scope.");

  const documents = [];
  for (const name of files.data) {
    if (
      name.split("/").some(secretName) ||
      secretName(name.slice(0, name.lastIndexOf("."))) ||
      maskTold(name, "whole") === undefined
    )
      refuse();
    const text = await document(join(folder, name)).catch(refuse);
    documents.push({ name, text });
  }
  // Claude Code would attach files mentioned by @path, even without a read tool.
  const data = markData(JSON.stringify(documents).replaceAll("@", "\\u0040"), "mission documents");
  if (data.length > TOTAL_CHARS) refuse();
  return data;
}
